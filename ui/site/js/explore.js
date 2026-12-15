/* explore.js — live, signed-out queries for the marketing pages.
 *
 * The landing page's hero card and the /datasets/ pages run real queries
 * against `public` without anyone signing in. OData is the only
 * anonymous way in (jobs refuses callers with no identity), so each query is
 * written twice: the SQL that's shown — and that "Open in Studio" hands to
 * the editor — and the OData request that actually fetches the rows here.
 * The two must return the same rows; when you change one, change the other.
 *
 * Nothing here needs a token, and nothing is sent but the OData request.
 */
(function () {
  "use strict";

  var ODATA_BASE = "https://odata.opteryx.app/api/v4";

  // path -> Promise of the dataset's last commit time (ms) or null. Filled by
  // whichever answers first: a row response's header, or a $metadata fetch.
  var lastModifiedByPath = {};

  function headerMs(resp) {
    var ms = Number(resp.headers.get("X-Dataset-LastModified"));
    return isFinite(ms) && ms > 0 ? ms : null;
  }

  // GET public/<collection>/<table> with OData params. Resolves to the rows,
  // the round-trip time as the browser saw it, and the dataset's last commit
  // time when the service sends it (X-Dataset-LastModified is CORS-exposed).
  // A time that comes back here is remembered for fetchLastModified, so a
  // caller that asks for it after the rows costs no second request.
  function fetchRows(path, params) {
    var url = ODATA_BASE + "/" + path;
    var qs = new URLSearchParams(params || {}).toString();
    if (qs) url += "?" + qs;
    var started = performance.now();
    return fetch(url, { headers: { Accept: "application/json" } }).then(function (resp) {
      return resp.json().then(function (body) {
        var ms = Math.round(performance.now() - started);
        if (!resp.ok) {
          var msg = body && body.error && body.error.message;
          throw new Error(msg || "The query service answered " + resp.status + ".");
        }
        var lastModified = headerMs(resp);
        if (lastModified) lastModifiedByPath[path] = Promise.resolve(lastModified);
        return {
          rows: Array.isArray(body.value) ? body.value : [],
          ms: ms,
          lastModified: lastModified,
        };
      });
    });
  }

  function esc(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  var KEYWORDS = /^(SELECT|FROM|WHERE|AND|OR|NOT|GROUP|BY|ORDER|LIMIT|AS|DESC|ASC|TRUE|FALSE|NULL|IS|IN|LIKE|ILIKE|JOIN|ON|LEFT|INNER|HAVING|DISTINCT|WITH|CASE|WHEN|THEN|ELSE|END|OFFSET)$/i;

  // Enough highlighting for a few short read-only statements: keywords,
  // function names, numbers and quoted strings. Classes match the landing
  // page's .hq-sql spans (k, f, n).
  function highlightSql(sql) {
    return String(sql).replace(
      /('(?:[^']|'')*')|(\b\d+(?:\.\d+)?\b)|([A-Za-z_][A-Za-z0-9_]*)(\s*\()?|([^'A-Za-z0-9_]+)/g,
      function (m, str, num, word, paren, other) {
        if (str) return '<span class="n">' + esc(str) + "</span>";
        if (num) return '<span class="n">' + esc(num) + "</span>";
        if (word) {
          if (paren) return '<span class="f">' + esc(word) + "</span>" + esc(paren);
          if (KEYWORDS.test(word)) return '<span class="k">' + esc(word) + "</span>";
          return esc(word);
        }
        return esc(other);
      },
    );
  }

  function formatValue(v) {
    if (v === null || v === undefined) return "null";
    if (typeof v === "number") {
      if (Number.isInteger(v)) return v.toLocaleString("en-GB");
      return Number(v.toPrecision(6)).toLocaleString("en-GB", { maximumFractionDigits: 5 });
    }
    if (typeof v === "boolean") return v ? "true" : "false";
    var s = String(v);
    // ISO timestamps at midnight read better as the date they are.
    var m = s.match(/^(\d{4}-\d{2}-\d{2})T00:00:00(?:\.0+)?(?:Z|\+00:00)?$/);
    return m ? m[1] : s;
  }

  // Horizontal bars, label on the left and value at the tip — the same
  // shape as the hero card's original artwork, so the live result lands in
  // the space the static one held.
  function renderBars(container, rows, labelKey, valueKey, opts) {
    opts = opts || {};
    var W = 666;
    var pitch = 21;
    var barH = 14;
    var longest = rows.reduce(function (n, r) {
      return Math.max(n, formatValue(r[labelKey]).length);
    }, 4);
    // Labels are 14px mono (~8.6 units a character), or 20px on phones,
    // where explore.css enlarges them because the whole SVG scales down by
    // about half. The margin keeps the first letter off the left edge.
    var phone = window.matchMedia && window.matchMedia("(max-width: 480px)").matches;
    var charW = phone ? 12.4 : 8.6;
    var labelW = Math.min(phone ? 300 : 240, Math.max(60, longest * charW + 12));
    var x0 = labelW + 10;
    var maxV = rows.reduce(function (n, r) {
      return Math.max(n, Number(r[valueKey]) || 0);
    }, 0) || 1;
    var valueRoom = phone ? 100 : 70;
    var span = W - x0 - valueRoom;
    var H = rows.length * pitch + 4;
    var bars = "";
    var labels = "";
    var values = "";
    rows.forEach(function (r, i) {
      var v = Number(r[valueKey]) || 0;
      var w = Math.max(1, (v / maxV) * span);
      var y = 6 + i * pitch;
      bars +=
        '<rect x="' + x0 + '" y="' + y + '" width="' + w.toFixed(1) + '" height="' + barH + '"' +
        (i === 0 ? ' class="xq-peak"' : "") + "/>";
      labels += '<text x="' + labelW + '" y="' + (y + 11) + '">' + esc(formatValue(r[labelKey])) + "</text>";
      values += '<text x="' + (x0 + w + 8).toFixed(1) + '" y="' + (y + 11) + '">' + esc(formatValue(v)) + "</text>";
    });
    var label = opts.ariaLabel || valueKey + " by " + labelKey;
    container.innerHTML =
      '<svg class="xq-bars" viewBox="0 0 ' + W + " " + H + '" role="img" aria-label="' + esc(label) + '">' +
      '<g class="xq-bar-rects">' + bars + "</g>" +
      '<g class="xq-bar-labels">' + labels + "</g>" +
      '<g class="xq-bar-values">' + values + "</g>" +
      "</svg>";
  }

  // A CVE ID anywhere in a result opens what we know about it: the CVE
  // fieldnote (fieldnotes.opteryx.app/public/cve), which reads the same data.
  var CVE_FIELDNOTE = "https://fieldnotes.opteryx.app/public/cve?id=";
  function cveFieldnoteHref(column, value) {
    if (column !== "cve_id" || typeof value !== "string") return null;
    return /^CVE-\d{4}-\d{4,7}$/.test(value) ? CVE_FIELDNOTE + encodeURIComponent(value) : null;
  }

  // opts.newTab: CVE links open a new tab (the landing page's hero card,
  // so a curious click doesn't take the visitor off the pitch).
  function renderTable(container, rows, columns, opts) {
    var target = opts && opts.newTab ? ' target="_blank" rel="noopener"' : "";
    var cols = columns && columns.length ? columns : rows.length ? Object.keys(rows[0]) : [];
    var head = "<tr>" + cols.map(function (c) { return "<th>" + esc(c) + "</th>"; }).join("") + "</tr>";
    var body = rows
      .map(function (r) {
        return (
          "<tr>" +
          cols
            .map(function (c) {
              var full = formatValue(r[c]);
              var shown = full.length > 90 ? full.slice(0, 88) + "…" : full;
              var numeric = typeof r[c] === "number" ? ' class="num"' : "";
              var title = shown !== full ? ' title="' + esc(full) + '"' : "";
              var cve = cveFieldnoteHref(c, r[c]);
              if (cve) return "<td" + numeric + title + '><a href="' + esc(cve) + '"' + target + ">" + esc(shown) + "</a></td>";
              return "<td" + numeric + title + ">" + esc(shown) + "</td>";
            })
            .join("") +
          "</tr>"
        );
      })
      .join("");
    container.innerHTML =
      '<div class="xq-table-wrap"><table class="xq-table"><thead>' + head + "</thead><tbody>" + body + "</tbody></table></div>";
  }

  function renderError(container, message) {
    container.innerHTML = '<p class="xq-error">' + esc(message) + "</p>";
  }

  // Studio's own chart-config shape (see saveChartConfig in sql_ide.js),
  // base64url JSON on ?chart=.
  function encodeChart(config) {
    var bytes = new TextEncoder().encode(JSON.stringify(config));
    var bin = "";
    bytes.forEach(function (b) { bin += String.fromCharCode(b); });
    return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }

  // Opens the statement in Studio's editor, unrun. A signed-out visitor
  // signs in first and comes back to it (return-to.js).
  function studioLink(sql, chart) {
    var params = new URLSearchParams();
    params.set("query", sql);
    if (chart) params.set("chart", encodeChart(chart));
    return "/studio/?" + params.toString();
  }

  // Runs one query definition into a result element and reports back.
  //   def: { path, params, render: "bars"|"table", label, value, columns, ariaLabel }
  function run(def, resultEl) {
    resultEl.setAttribute("aria-busy", "true");
    return fetchRows(def.path, def.params)
      .then(function (res) {
        if (!res.rows.length) {
          renderError(resultEl, "No rows came back.");
        } else if (def.render === "bars") {
          renderBars(resultEl, res.rows, def.label, def.value, { ariaLabel: def.ariaLabel });
        } else {
          renderTable(resultEl, res.rows, def.columns, { newTab: !!def.newTab });
        }
        return res;
      })
      .catch(function (err) {
        renderError(resultEl, "Couldn't run this just now: " + (err && err.message ? err.message : "network error") + ".");
        throw err;
      })
      .finally(function () {
        resultEl.removeAttribute("aria-busy");
      });
  }

  // When the dataset last changed (epoch milliseconds of the snapshot), or
  // null. Ask AFTER fetchRows: a row response from a table carries the time
  // in X-Dataset-LastModified and it's already remembered, so this resolves
  // at once. Otherwise (a view, or an OData build that predates the header)
  // it falls back to the per-dataset $metadata, which says the same thing
  // but costs about a second because column statistics come with it.
  //
  // One answer per path per page load: the landing page's picks re-run the
  // same few datasets, and a snapshot doesn't move while someone clicks.
  // A failed lookup isn't kept, so the next pick tries again.
  function fetchLastModified(path) {
    if (!lastModifiedByPath[path]) {
      var pending = loadLastModified(path).then(function (ms) {
        if (ms === null && lastModifiedByPath[path] === pending) delete lastModifiedByPath[path];
        return ms;
      });
      lastModifiedByPath[path] = pending;
    }
    return lastModifiedByPath[path];
  }

  function loadLastModified(path) {
    return fetchMetadata(path).then(function (m) {
      return m ? m.lastModified : null;
    });
  }

  // A dataset's own $metadata: free (no query, no billing), but slow-ish,
  // so one request per path per page load serves the last-update time and
  // the description alike. Null when it can't be read; a failure isn't kept.
  var metadataByPath = {};
  function fetchMetadata(path) {
    if (!metadataByPath[path]) {
      metadataByPath[path] = fetch(ODATA_BASE + "/" + path + "/$metadata", {
        headers: { Accept: "application/xml" },
      })
        .then(function (resp) {
          if (!resp.ok) return null;
          return resp.text().then(function (text) {
            return { lastModified: headerMs(resp), xml: text };
          });
        })
        .catch(function () {
          return null;
        })
        .then(function (m) {
          if (!m) delete metadataByPath[path];
          return m;
        });
    }
    return metadataByPath[path];
  }

  // The dataset's description from the catalog (Custom.Description on its
  // EntitySet, not a column's), where a loader puts the source's
  // attribution. Markdown, written by whoever loaded the data: render it
  // with renderDescription, never as HTML. Null when there is none.
  function fetchDescription(path) {
    return fetchMetadata(path).then(function (m) {
      if (!m) return null;
      var doc = new DOMParser().parseFromString(m.xml, "application/xml");
      var sets = doc.getElementsByTagNameNS("*", "EntitySet");
      for (var i = 0; i < sets.length; i++) {
        var anns = sets[i].getElementsByTagNameNS("*", "Annotation");
        for (var j = 0; j < anns.length; j++) {
          if (anns[j].parentNode === sets[i] && anns[j].getAttribute("Term") === "Custom.Description") {
            var text = (anns[j].getAttribute("String") || "").trim();
            if (text) return text;
          }
        }
      }
      return null;
    });
  }

  // The markdown subset documented at /docs/core-concepts/markdown-in-descriptions
  // (bold, italic, code, links, headings, lists, fenced code), as Studio's
  // Explore renders it (js/studio-explore.js mdInline/mdBlocks), ported since
  // these pages load neither. Everything is escaped before any markup goes
  // in. Bare URLs are links too ("Data from NASA (https://…)").
  function mdUrl(u) {
    // Trailing punctuation is the sentence's, and so is a ")" or "]" the
    // URL didn't open: "(https://x.org/)".
    for (;;) {
      if (/[.,;:!?]$/.test(u)) u = u.slice(0, -1);
      else if (/\)$/.test(u) && u.split(")").length > u.split("(").length) u = u.slice(0, -1);
      else if (/\]$/.test(u) && u.split("]").length > u.split("[").length) u = u.slice(0, -1);
      else break;
    }
    return u;
  }
  function mdEmph(h) {
    return h
      .replace(/\*\*(.+?)\*\*|__(.+?)__/g, function (m, x, y) {
        return "<strong>" + (x || y) + "</strong>";
      })
      .replace(/(^|[^*\w])\*(?!\s)([^*]+?)\*|(^|[^_\w])_(?!\s)([^_]+?)_(?!\w)/g, function (m, p1, x, p2, y) {
        return (p1 || p2 || "") + "<em>" + (x || y) + "</em>";
      });
  }
  function mdInline(raw) {
    // Code spans and links come out first, as placeholders, so nothing in
    // them is read as emphasis or as another link.
    var held = [];
    var hold = function (h) {
      held.push(h);
      return "\u0000" + (held.length - 1) + "\u0000";
    };
    var a = function (url, text) {
      return '<a href="' + url + '" target="_blank" rel="noopener">' + text + "</a>";
    };
    var out = esc(String(raw).replace(/\u0000/g, ""))
      .replace(/`([^`]+)`/g, function (m, c) {
        return hold("<code>" + c + "</code>");
      })
      .replace(/\[([^\]]+)\]\((https?:\/\/[^\s]+?|mailto:[^\s)]+)\)(?![^\s(]*\))/g, function (m, t, u) {
        return hold(a(u, mdEmph(t)));
      })
      .replace(/https?:\/\/[^\s<>"]+/g, function (u) {
        var url = mdUrl(u.replace(/&#39;.*$/, ""));
        return hold(a(url, url)) + u.slice(url.length);
      });
    out = mdEmph(out);
    for (var i = 0; i < 4 && out.indexOf("\u0000") >= 0; i++)
      out = out.replace(/\u0000(\d+)\u0000/g, function (m, n) {
        return held[n];
      });
    return out;
  }
  function mdBlocks(text) {
    var html = "";
    var para = [];
    var list = null;
    var flushPara = function () {
      if (para.length) html += "<p>" + mdInline(para.join(" ")) + "</p>";
      para = [];
    };
    var flushList = function () {
      if (!list) return;
      var tag = list.ordered ? "ol" : "ul";
      html +=
        "<" +
        tag +
        ">" +
        list.items
          .map(function (it) {
            return "<li>" + mdInline(it) + "</li>";
          })
          .join("") +
        "</" +
        tag +
        ">";
      list = null;
    };
    text.split("\n").forEach(function (line) {
      var h = line.match(/^\s{0,3}#{1,6}\s+(.*)$/);
      var li = line.match(/^\s*[-*+]\s+(.*)$/);
      var ol = line.match(/^\s*\d+[.)]\s+(.*)$/);
      if (/^\s*$/.test(line)) {
        flushPara();
        flushList();
      } else if (h) {
        flushPara();
        flushList();
        html += '<p class="ds-about-h">' + mdInline(h[1]) + "</p>";
      } else if (li || ol) {
        flushPara();
        if (!list || list.ordered !== !!ol) {
          flushList();
          list = { ordered: !!ol, items: [] };
        }
        list.items.push((li || ol)[1]);
      } else {
        flushList();
        para.push(line.trim());
      }
    });
    flushPara();
    flushList();
    return html;
  }
  function renderDescription(text) {
    var html = "";
    var fence = /```[\w-]*[ \t]*\n?([\s\S]*?)(?:```|$)/g;
    var last = 0;
    var m;
    text = String(text).replace(/\r\n?/g, "\n");
    while ((m = fence.exec(text)) !== null) {
      if (m.index > last) html += mdBlocks(text.slice(last, m.index));
      html += "<pre>" + esc(m[1].replace(/\n+$/, "")) + "</pre>";
      last = fence.lastIndex;
      if (m[0] === "") fence.lastIndex++;
    }
    if (last < text.length) html += mdBlocks(text.slice(last));
    return html;
  }

  // Accepts epoch milliseconds (what the OData headers carry) or an ISO date.
  function relativeTime(when) {
    var t = typeof when === "number" || /^\d+$/.test(String(when)) ? Number(when) : Date.parse(when);
    if (isNaN(t)) return "";
    var mins = Math.round((Date.now() - t) / 60000);
    if (mins < 2) return "just now";
    if (mins < 90) return mins + " min ago";
    var hours = Math.round(mins / 60);
    if (hours < 36) return hours + " h ago";
    return Math.round(hours / 24) + " days ago";
  }

  window.OpteryxExplore = {
    ODATA_BASE: ODATA_BASE,
    fetchRows: fetchRows,
    highlightSql: highlightSql,
    renderBars: renderBars,
    renderTable: renderTable,
    renderError: renderError,
    studioLink: studioLink,
    run: run,
    formatValue: formatValue,
    relativeTime: relativeTime,
    fetchLastModified: fetchLastModified,
    fetchDescription: fetchDescription,
    renderDescription: renderDescription,
    esc: esc,
  };
})();
