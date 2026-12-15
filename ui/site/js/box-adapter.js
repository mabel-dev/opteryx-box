// opteryx-box: Studio's jobs protocol, answered in this tab.
//
// Copied into the built UI as /js/box-adapter.js by scripts/build_ui.py and
// loaded right after /config.js, before anything that makes a request.
//
// WHY THIS EXISTS. Studio is written against jobs.opteryx, which is asynchronous:
// submit a job, long-poll its status, then read its rows from odata in pages.
// That protocol needs the result stored somewhere between the request that runs
// it and the requests that read it -- which is exactly the state that stops a
// backend scaling out. The box's backend instead answers POST /api/v1/query with
// the whole result in one response. This file keeps that response in the tab
// that asked for it and answers Studio's follow-up calls from it, so Studio runs
// unmodified and the backend stores nothing.
//
// What it intercepts (everything else goes to the network untouched):
//
//   POST {JOBS}/api/v1/jobs                 runs /api/v1/query; returns a handle
//   GET  {JOBS}/api/v1/jobs/recent          this tab's runs, newest first
//   GET  {JOBS}/api/v1/jobs/{id}/status     from memory
//   GET  {JOBS}/api/v1/jobs/{id}/results    from memory (honours wait/num_rows)
//   POST {JOBS}/api/v1/jobs/{id}/cancel     abandons the request
//   GET  {ODATA}/job/{id}                   rows: $top, $skip, $orderby,
//                                           `__opteryx_row_number ge N`, and
//                                           $format=csv|jsonl downloads
//
// Results live as long as the tab. Reloading the page, or opening a shared link
// to an old run, finds nothing to read: the statement has to be run again.
(function () {
  "use strict";

  var config = window.OPTERYX_CONFIG || {};
  var JOBS = String(config.JOBS_BASE_URL || window.location.origin).replace(/\/$/, "");
  var ODATA = String(config.ODATA_BASE_URL || JOBS + "/odata/api/v4").replace(/\/$/, "");
  var MAX_WAIT_S = 20;
  var KEEP_RUNS = 50;

  var realFetch = window.fetch.bind(window);
  var runs = new Map(); // handle -> run, insertion order = submit order

  function json(body, status) {
    return new Response(JSON.stringify(body), {
      status: status || 200,
      headers: { "Content-Type": "application/json" },
    });
  }

  function notFound() {
    return json(
      {
        detail:
          "This result is no longer in this tab. Results are not stored: run the statement again.",
      },
      404,
    );
  }

  function headersOf(input, init) {
    var source = (init && init.headers) || (input instanceof Request ? input.headers : null);
    var out = {};
    if (!source) return out;
    if (typeof Headers !== "undefined" && source instanceof Headers) {
      source.forEach(function (value, key) { out[key] = value; });
    } else {
      Object.keys(source).forEach(function (key) { out[key] = source[key]; });
    }
    return out;
  }

  async function bodyOf(input, init) {
    if (init && init.body != null) return String(init.body);
    if (input instanceof Request) return await input.clone().text();
    return "";
  }

  function newHandle() {
    var bytes = new Uint8Array(12);
    crypto.getRandomValues(bytes);
    return "tab-" + Array.from(bytes, function (b) { return b.toString(16).padStart(2, "0"); }).join("");
  }

  function status(run) {
    return {
      execution_id: run.handle,
      status: run.status,
      started_at: run.started_at,
      finished_at: run.finished_at,
      results_url: run.status === "COMPLETED" ? "/api/v1/jobs/" + run.handle + "/results" : null,
      error_message: run.error_message,
      error_position: run.error_position,
    };
  }

  // One run: POST /api/v1/query, kept for the reads that follow.
  function submit(handle, payload, headers) {
    var controller = new AbortController();
    var now = new Date().toISOString();
    var run = {
      handle: handle,
      sql_text: payload.sql_text || "",
      status: "EXECUTING",
      created_at: now,
      started_at: now,
      finished_at: null,
      error_message: null,
      error_position: null,
      result: null,
      rows: null,
      controller: controller,
    };
    var sendHeaders = Object.assign({}, headers, { "Content-Type": "application/json" });
    run.done = realFetch(JOBS + "/api/v1/query", {
      method: "POST",
      headers: sendHeaders,
      body: JSON.stringify({ sql_text: payload.sql_text, parameters: payload.parameters || null }),
      signal: controller.signal,
    })
      .then(async function (response) {
        var body = null;
        try { body = await response.json(); } catch (e) { body = null; }
        if (run.status === "CANCELLED") return;
        run.finished_at = new Date().toISOString();
        if (!response.ok || !body) {
          run.status = "FAILED";
          run.error_message =
            (body && (body.detail || body.error_message)) ||
            "The query service answered " + response.status + ".";
          return;
        }
        run.result = body;
        run.status = body.status === "COMPLETED" ? "COMPLETED" : "FAILED";
        run.started_at = body.started_at || run.started_at;
        run.finished_at = body.finished_at || run.finished_at;
        run.error_message = body.error_message || null;
        run.error_position = body.error_position || null;
      })
      .catch(function (error) {
        if (run.status === "CANCELLED") return;
        run.status = "FAILED";
        run.finished_at = new Date().toISOString();
        run.error_message = "The query service could not be reached: " + (error && error.message);
      });
    runs.set(handle, run);
    // Bounded: each run holds its whole result.
    while (runs.size > KEEP_RUNS) runs.delete(runs.keys().next().value);
    return run;
  }

  function isDone(run) {
    return run.status !== "EXECUTING";
  }

  async function waitFor(run, seconds) {
    if (isDone(run) || !(seconds > 0)) return;
    var ms = Math.min(seconds, MAX_WAIT_S) * 1000;
    await Promise.race([run.done, new Promise(function (r) { setTimeout(r, ms); })]);
  }

  // The result as row objects, built once per run.
  function rowsOf(run) {
    if (run.rows) return run.rows;
    var data = (run.result && run.result.data) || [];
    var count = data.length ? (data[0].values || []).length : 0;
    var rows = new Array(count);
    for (var i = 0; i < count; i++) {
      var row = {};
      for (var c = 0; c < data.length; c++) row[data[c].name] = data[c].values[i];
      rows[i] = row;
    }
    run.rows = rows;
    return rows;
  }

  function envelope(run, numRows, offset) {
    var result = run.result || {};
    var data = (result.data || []).map(function (column) {
      var out = { name: column.name, type: column.type };
      // num_rows=0 means "everything but the rows": Studio reads those from odata.
      if (numRows > 0) out.values = (column.values || []).slice(offset, offset + numRows);
      return out;
    });
    var body = Object.assign({}, result, {
      execution_id: run.handle,
      has_trace: false,
      sensor_data: {},
      edges: [],
      data: data,
      next_page: null,
    });
    delete body.status; // a results body never has one; a 202 status body always does
    delete body.columns;
    return body;
  }

  function sortKey(value) {
    if (value === null || value === undefined) return [3, 0];
    if (typeof value === "number" || typeof value === "boolean") return [0, Number(value)];
    if (typeof value === "string") return [1, value];
    return [2, JSON.stringify(value)];
  }

  function compare(a, b) {
    var x = sortKey(a), y = sortKey(b);
    if (x[0] !== y[0]) return x[0] - y[0];
    return x[1] < y[1] ? -1 : x[1] > y[1] ? 1 : 0;
  }

  function csvCell(value) {
    if (value === null || value === undefined) return "";
    var text = typeof value === "object" ? JSON.stringify(value) : String(value);
    return /[",\r\n]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
  }

  function odataRows(run, params) {
    var rows = rowsOf(run);
    var columns = ((run.result && run.result.data) || []).map(function (c) { return c.name; });
    var unsupported = [];
    params.forEach(function (_, key) {
      if (key.charAt(0) === "$" && ["$top", "$skip", "$filter", "$orderby", "$format"].indexOf(key) === -1)
        unsupported.push(key);
    });
    if (unsupported.length)
      return json({ detail: "not supported here: " + unsupported.join(", ") }, 400);

    var format = params.get("$format");
    if (format === "csv" || format === "jsonl") {
      var text =
        format === "csv"
          ? [columns.map(csvCell).join(",")]
              .concat(rows.map(function (row) { return columns.map(function (c) { return csvCell(row[c]); }).join(","); }))
              .join("\r\n") + "\r\n"
          : rows.map(function (row) { return JSON.stringify(row); }).join("\n") + "\n";
      return new Response(text, {
        status: 200,
        headers: { "Content-Type": format === "csv" ? "text/csv" : "application/x-ndjson" },
      });
    }
    if (format)
      return json({ detail: "Download as " + format + " is not available: results are not stored. CSV and JSON are." }, 400);

    var skip = parseInt(params.get("$skip") || "0", 10) || 0;
    var filter = params.get("$filter");
    if (filter) {
      var match = /^\s*__opteryx_row_number\s+ge\s+(\d+)\s*$/.exec(filter);
      if (!match) return json({ detail: "$filter: only `__opteryx_row_number ge <n>` is supported here" }, 400);
      skip += parseInt(match[1], 10);
    }
    var top = params.has("$top") ? parseInt(params.get("$top"), 10) : 1000;
    var order = params.get("$orderby");
    var source = rows;
    if (order) {
      var parts = order.trim().split(/\s+/);
      var column = parts[0];
      var desc = (parts[1] || "").toLowerCase() === "desc";
      if (columns.indexOf(column) === -1) return json({ detail: "$orderby: no column named " + column }, 400);
      var present = rows.filter(function (r) { return r[column] !== null && r[column] !== undefined; });
      var missing = rows.filter(function (r) { return r[column] === null || r[column] === undefined; });
      present.sort(function (a, b) { return compare(a[column], b[column]); });
      if (desc) present.reverse();
      source = present.concat(missing); // nulls last either way
    }
    return json({ "@odata.context": ODATA + "/$metadata#job_" + run.handle, value: source.slice(skip, skip + top) });
  }

  async function handle(method, url, input, init) {
    // origin + pathname, not href minus search: `.../recent?` has an empty
    // search but keeps its `?` in href, and would match nothing.
    var path = url.origin + url.pathname;
    var params = url.searchParams;
    var match;

    if (path === JOBS + "/api/v1/jobs" && method === "POST") {
      var payload = {};
      try { payload = JSON.parse((await bodyOf(input, init)) || "{}"); } catch (e) { payload = {}; }
      if (!String(payload.sql_text || "").trim())
        return json({ detail: "sql_text cannot be empty" }, 400);
      var handleId = newHandle();
      var run = submit(handleId, payload, headersOf(input, init));
      return json(
        {
          execution_id: handleId,
          status: run.status,
          created_at: run.created_at,
          status_url: "/api/v1/jobs/" + handleId + "/status",
        },
        201,
      );
    }

    if (path === JOBS + "/api/v1/jobs/recent" && method === "GET") {
      var needle = (params.get("filter") || "").toLowerCase();
      var listed = Array.from(runs.values())
        .reverse()
        .filter(function (r) { return !needle || r.sql_text.toLowerCase().indexOf(needle) !== -1; })
        .map(function (r) {
          var result = r.result || {};
          return {
            execution_id: r.handle,
            created_at: r.created_at,
            started_at: r.started_at,
            finished_at: r.finished_at,
            updated_at: r.finished_at || r.started_at,
            sql_text: r.sql_text,
            status: r.status,
            submitted_by: result.submitted_by || null,
            columns: result.columns || null,
            total_rows: result.total_rows == null ? null : result.total_rows,
            total_size_estimate: result.total_size_estimate == null ? null : result.total_size_estimate,
          };
        });
      return json(listed);
    }

    if ((match = /\/api\/v1\/jobs\/([^/]+)\/(status|results|cancel)$/.exec(path)) && path.indexOf(JOBS + "/api/v1/jobs/") === 0) {
      var target = runs.get(decodeURIComponent(match[1]));
      if (!target) return notFound();
      var action = match[2];

      if (action === "cancel" && method === "POST") {
        var cancelled = !isDone(target);
        if (cancelled) {
          target.status = "CANCELLED";
          target.finished_at = new Date().toISOString();
          target.controller.abort();
        }
        return json({ execution_id: target.handle, cancelled: cancelled, status: target.status });
      }
      if (action === "status" && method === "GET") return json(status(target));
      if (action === "results" && method === "GET") {
        var seen = (params.get("seen") || "").toUpperCase();
        if (!(seen && seen !== target.status)) await waitFor(target, parseFloat(params.get("wait") || "0"));
        if (target.status !== "COMPLETED") return json(status(target), 202);
        var numRows = params.has("num_rows") ? parseInt(params.get("num_rows"), 10) : 1000;
        var offset = parseInt(params.get("offset") || "0", 10) || 0;
        return json(envelope(target, numRows, offset));
      }
      return json({ detail: "method not allowed" }, 405);
    }

    if ((match = /\/job\/([^/]+)$/.exec(path)) && path.indexOf(ODATA + "/job/") === 0 && method === "GET") {
      var read = runs.get(decodeURIComponent(match[1]));
      if (!read) return notFound();
      if (read.status !== "COMPLETED")
        return json({ detail: "the query is " + read.status + ", not COMPLETED" }, 409);
      return odataRows(read, params);
    }

    return null; // not ours
  }

  window.fetch = async function (input, init) {
    var raw = input instanceof Request ? input.url : String(input);
    var method = String((init && init.method) || (input instanceof Request ? input.method : "GET")).toUpperCase();
    var url;
    try { url = new URL(raw, window.location.href); } catch (e) { return realFetch(input, init); }
    var answer = await handle(method, url, input, init);
    return answer || realFetch(input, init);
  };
})();
