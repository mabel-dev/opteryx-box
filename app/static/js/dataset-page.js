/* dataset-page.js — the live parts of a generated /datasets/ page.
 *
 * The page itself (scripts/build_dataset_pages.py) is complete without
 * this: description, SQL and columns are all plain HTML for crawlers. This
 * adds the first ten rows, the row count and last-update time, the catalog's
 * description (the source's attribution), and a "Run it here" button on each
 * example — all through anonymous OData (explore.js).
 */
(function () {
  "use strict";
  var X = window.OpteryxExplore;
  var dataEl = document.getElementById("dataset-page-data");
  if (!X || !dataEl) return;
  var data;
  try {
    data = JSON.parse(dataEl.textContent);
  } catch (e) {
    return;
  }

  // Preview: the first rows.
  var previewEl = document.querySelector("[data-preview]");
  if (previewEl) {
    var preview = X.fetchRows(data.path, data.preview);
    preview
      .then(function (res) {
        if (res.rows.length) X.renderTable(previewEl, res.rows, data.previewColumns);
        else X.renderError(previewEl, "This table is empty right now.");
      })
      .catch(function (err) {
        X.renderError(previewEl, "Couldn't load rows just now: " + (err && err.message ? err.message : "network error") + ".");
      });
    // When the data last changed: asked once the preview has answered, since
    // its response usually says (see explore.js fetchLastModified); a view's
    // doesn't, and then this costs its own $metadata request.
    preview
      .catch(function () {})
      .then(function () {
        return X.fetchLastModified(data.path);
      })
      .then(function (ms) {
        if (!ms) return;
        var updated = document.querySelector("[data-updated]");
        updated.textContent = X.relativeTime(ms);
        updated.title = new Date(ms).toUTCString();
        document.querySelector("[data-fact-updated]").hidden = false;
      });
    // The count is a separate, cheap request so the preview never waits on it.
    fetch(X.ODATA_BASE + "/" + data.path + "?$count=true&$top=0", {
      headers: { Accept: "application/json" },
    })
      .then(function (r) {
        return r.json();
      })
      .then(function (body) {
        var n = body && body["@odata.count"];
        if (typeof n === "number") {
          document.querySelector("[data-rows]").textContent = n.toLocaleString("en-GB");
          document.querySelector("[data-fact-rows]").hidden = false;
          var explore = document.querySelector("[data-explore]");
          if (explore) explore.textContent = "Explore all " + n.toLocaleString("en-GB") + " rows";
        }
      })
      .catch(function () {
        /* the fact just stays hidden */
      });
  }

  // The catalog's description, the source's attribution: read live, so a
  // change made with COMMENT ON TABLE shows without rebuilding the page.
  var aboutEl = document.querySelector("[data-about]");
  if (aboutEl) {
    X.fetchDescription(data.path).then(function (text) {
      if (!text) return;
      aboutEl.innerHTML = X.renderDescription(text);
      aboutEl.hidden = false;
    });
  }

  // Explore preview: a few facets counted live through OData, each value a
  // link into Explore with that filter on. The facets are picked per dataset
  // (EXPLORE_PANELS in scripts/build_dataset_pages.py); Explore's own URL
  // format carries the filters (f=[type, column, value, op]).
  var panel = data.explore;
  if (panel && document.querySelector("[data-xp]")) {
    var exploreBase = "/studio/explore.html?dataset=" + encodeURIComponent(data.dataset);
    var timed = panel.time ? "&time=" + encodeURIComponent(panel.time) + "&p=all" : "";
    var fParam = function (a) {
      return "&f=" + encodeURIComponent(JSON.stringify(a));
    };
    var odGroup = function (by, f, pre) {
      var agg = f.sum ? f.sum + " with sum as n" : "$count as n";
      return (pre ? pre + "/" : "") + "groupby((" + by + "),aggregate(" + agg + "))";
    };
    var failed = function (el) {
      el.className = "xp-body xp-loading";
      el.textContent = "Couldn't count just now.";
    };
    (panel.facets || []).forEach(function (f, i) {
      var el = document.querySelector('[data-xp-facet="' + i + '"]');
      if (!el) return;
      var req;
      if (f.bins) {
        var lo = f.bins[0],
          hi = f.bins[1],
          step = f.bins[2];
        var expr = step < 1 ? "floor(" + f.col + " mul " + Math.round(1 / step) + ")" : "floor(" + f.col + " div " + step + ")";
        req = X.fetchRows(data.path, { $apply: odGroup("b", f, "compute(" + expr + " as b)") }).then(function (res) {
          var nb = Math.round((hi - lo) / step);
          var counts = new Array(nb).fill(0),
            nulls = 0;
          res.rows.forEach(function (r) {
            if (r.b === null) return (nulls += Number(r.n));
            var k = Math.min(nb - 1, Math.max(0, Math.round(r.b - lo / step)));
            counts[k] += Number(r.n);
          });
          var rows = counts.map(function (n, k) {
            var a = +(lo + k * step).toFixed(6),
              b = +(lo + (k + 1) * step).toFixed(6);
            return {
              label: fmtNum(String(a)) + "–" + fmtNum(String(b)),
              n: n,
              href: exploreBase + timed + fParam(["cmp", f.col, a, ">="]) + fParam(["cmp", f.col, b, k === nb - 1 ? "<=" : "<"]),
            };
          });
          // Empty bands at either end say nothing: start and stop where the values do.
          while (rows.length && !rows[0].n) rows.shift();
          while (rows.length && !rows[rows.length - 1].n) rows.pop();
          if (nulls) rows.push({ label: "(none)", isNull: true, n: nulls, href: exploreBase + timed + fParam(["inc", f.col, null]) });
          return rows;
        });
      } else {
        var params = { $apply: odGroup(f.col, f, f.nonnull ? "filter(" + f.col + " ne null)" : ""), $orderby: "n desc," + f.col, $top: String(f.top) };
        req = X.fetchRows(data.path, params).then(function (res) {
          var rows = res.rows.map(function (r) {
            var v = r[f.col];
            return {
              label: v === null ? "(none)" : String(v) + (f.labels && f.labels[String(v)] ? " " + f.labels[String(v)] : ""),
              isNull: v === null,
              v: v,
              n: Number(r.n) || 0,
              href: exploreBase + timed + fParam(["inc", f.col, v]),
            };
          });
          // A rating scale reads in its own order, worst first.
          var ranked = rows.every(function (r) {
            return r.isNull || RATING[String(r.v).toLowerCase()] !== undefined;
          });
          if (ranked && rows.length > 1)
            rows.sort(function (a, b) {
              return (b.isNull ? -1 : RATING[String(b.v).toLowerCase()]) - (a.isNull ? -1 : RATING[String(a.v).toLowerCase()]);
            });
          return rows;
        });
      }
      req.then(function (rows) {
        renderFacet(el, rows, f.sum ? f.sumLabel : "rows");
      }, function () {
        failed(el);
      });
    });
    var h = panel.hist;
    var hel = h && document.querySelector("[data-xp-hist]");
    if (hel) {
      var apply =
        h.grain === "value"
          ? odGroup(h.col, h)
          : h.grain === "month"
            ? odGroup("y,m", h, "compute(year(" + h.col + ") as y,month(" + h.col + ") as m)")
            : odGroup("y", h, "compute(year(" + h.col + ") as y)");
      X.fetchRows(data.path, { $apply: apply })
        .then(function (res) {
          var by = {},
            keys = [];
          res.rows.forEach(function (r) {
            var y = h.grain === "value" ? r[h.col] : r.y;
            if (y === null || y === undefined) return;
            var k = h.grain === "month" ? y * 12 + (r.m - 1) : y;
            by[k] = (by[k] || 0) + Number(r.n);
            keys.push(k);
          });
          if (!keys.length) return failed(hel);
          var first = Math.min.apply(null, keys),
            last = Math.max.apply(null, keys);
          if (h.since) first = Math.max(first, h.grain === "month" ? h.since * 12 : h.since);
          var bars = [];
          for (var k = first; k <= last; k++) bars.push(k);
          var label = function (k) {
            return h.grain === "month" ? MONTHS[k % 12] + " " + Math.floor(k / 12) : String(k);
          };
          var iso = function (y, m) {
            return y + "-" + (m < 9 ? "0" : "") + (m + 1) + "-01T00:00:00Z";
          };
          var href = function (k) {
            if (h.grain === "value") return exploreBase + timed + fParam(["inc", h.col, k]);
            var t = "&time=" + encodeURIComponent(h.col);
            if (h.grain === "month") {
              var y = Math.floor(k / 12),
                m = k % 12;
              return exploreBase + t + "&from=" + iso(y, m) + "&to=" + (m === 11 ? iso(y + 1, 0) : iso(y, m + 1));
            }
            return exploreBase + t + "&from=" + iso(k, 0) + "&to=" + iso(k + 1, 0);
          };
          var unit = h.sum ? h.sumLabel : "rows";
          var max = Math.max.apply(
            null,
            bars.map(function (k) {
              return by[k] || 0;
            })
          );
          hel.className = "xp-body";
          hel.innerHTML =
            '<div class="xp-hist">' +
            bars
              .map(function (k) {
                var n = by[k] || 0;
                var tip = label(k) + ": " + n.toLocaleString("en-GB") + " " + unit;
                return '<a href="' + esc(href(k)) + '" data-tip="' + esc(tip) + '" aria-label="' + esc(tip) + '"><i style="height:' + (max ? (100 * n) / max : 0).toFixed(1) + '%"></i></a>';
              })
              .join("") +
            '</div><div class="xp-axis"><span>' +
            esc(label(first)) +
            "</span><span>" +
            esc(label(last)) +
            '</span></div><div class="xp-tip" data-xp-tip>Hover a bar; click to explore it.</div>';
          var tipEl = hel.querySelector("[data-xp-tip]");
          hel.querySelectorAll("[data-tip]").forEach(function (a) {
            var show = function () {
              tipEl.textContent = a.getAttribute("data-tip");
            };
            a.addEventListener("mouseenter", show);
            a.addEventListener("focus", show);
          });
        })
        .catch(function () {
          failed(hel);
        });
    }
  }
  var RATING = { critical: 5, "very high": 4.5, high: 4, medium: 3, moderate: 3, low: 2, "very low": 1.5, info: 1, informational: 1, none: 0 };
  var MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  function esc(str) {
    return String(str).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function shortNum(n) {
    if (n >= 1e6) return (n / 1e6).toFixed(n >= 1e7 ? 0 : 1) + "M";
    if (n >= 1e3) return (n / 1e3).toFixed(n >= 1e4 ? 0 : 1) + "k";
    return String(n);
  }
  function renderFacet(el, rows, unit) {
    if (!rows.length) {
      el.className = "xp-body xp-loading";
      el.textContent = "No values.";
      return;
    }
    var max = Math.max.apply(
      null,
      rows.map(function (r) {
        return r.n;
      })
    );
    el.className = "xp-body";
    el.innerHTML = rows
      .map(function (r) {
        return (
          '<a class="xp-row" href="' +
          esc(r.href) +
          '" title="' +
          esc(r.label + ": " + r.n.toLocaleString("en-GB") + " " + unit) +
          '"><span class="xp-name' +
          (r.isNull ? " null" : "") +
          '">' +
          esc(r.label) +
          '</span><span class="xp-bar"><i style="width:' +
          (max ? (100 * r.n) / max : 0).toFixed(1) +
          '%"></i></span><span class="xp-n">' +
          shortNum(r.n) +
          "</span></a>"
        );
      })
      .join("");
  }

  // Schema: a Contents column from the statistics in the dataset's own
  // $metadata (the service-wide document the page is built from has none).
  // Live, so nothing on the page goes stale; without it the table still
  // has every column's name and type.
  var columnsEl = document.querySelector("[data-columns]");
  if (columnsEl && window.DOMParser) {
    fetch(X.ODATA_BASE + "/" + data.path + "/$metadata", { headers: { Accept: "application/xml" } })
      .then(function (r) {
        return r.ok ? r.text() : null;
      })
      .then(function (xml) {
        if (!xml) return;
        var doc = new DOMParser().parseFromString(xml, "application/xml");
        Array.prototype.forEach.call(doc.getElementsByTagNameNS("*", "Annotation"), function (a) {
          if (a.getAttribute("Term") === "Custom.Snapshot.TotalRecords") rowsHint = Number(a.getAttribute("Int")) || 0;
        });
        Array.prototype.forEach.call(doc.getElementsByTagNameNS("*", "PropertyRef"), function (r) {
          keyCols[r.getAttribute("Name")] = true;
        });
        var described = 0;
        var rows = columnsEl.querySelectorAll("tr[data-col]");
        var props = {};
        Array.prototype.forEach.call(doc.getElementsByTagNameNS("*", "Property"), function (p) {
          props[p.getAttribute("Name")] = p;
        });
        var cells = [];
        rows.forEach(function (tr) {
          var name = tr.getAttribute("data-col");
          var text = describeColumn(props[name], tr.children[1].textContent, keyCols[name]);
          if (text) described++;
          cells.push([tr, text]);
        });
        if (!described) return;
        var th = document.createElement("th");
        th.textContent = "Contents";
        columnsEl.querySelector("thead tr").appendChild(th);
        cells.forEach(function (c) {
          var td = document.createElement("td");
          td.className = "ds-contents";
          td.textContent = c[1];
          c[0].appendChild(td);
        });
      })
      .catch(function () {
        /* the table keeps its two columns */
      });
  }

  var CONTENT_NAMES = { cve: "CVE IDs", cwe: "CWE IDs", url: "URLs", email: "email addresses", uuid: "UUIDs", ip: "IP addresses" };
  function stats(prop) {
    var out = {};
    Array.prototype.forEach.call(prop.getElementsByTagNameNS("*", "Annotation"), function (a) {
      var term = a.getAttribute("Term") || "";
      if (term.indexOf("Custom.Statistics.") !== 0 || a.parentNode !== prop) return;
      var v = a.getAttribute("String");
      if (v === null) v = a.getAttribute("Int");
      if (v === null) v = a.getAttribute("Decimal");
      if (v === null) v = a.getAttribute("Float");
      if (v === null) v = a.getAttribute("Date");
      if (v === null) v = a.getAttribute("DateTimeOffset");
      out[term.slice(18)] = v;
    });
    return out;
  }
  // Epoch numbers in $metadata: microseconds for timestamps, ms or days otherwise.
  function asDate(v) {
    if (v === null || v === undefined) return null;
    if (!/^-?\d+(\.\d+)?$/.test(v)) {
      var t = Date.parse(v);
      return isNaN(t) ? null : new Date(t);
    }
    var n = Number(v);
    var a = Math.abs(n);
    var ms = a > 1e14 ? n / 1000 : a > 1e11 ? n : n * 86400000;
    return new Date(ms);
  }
  function fmtNum(v) {
    var n = Number(v);
    if (Math.abs(n) >= 100) return Math.round(n).toLocaleString("en-GB");
    return String(+n.toFixed(Math.abs(n) >= 1 ? 2 : 4));
  }
  function describeColumn(prop, type, isKey) {
    if (!prop) return "";
    var s = stats(prop);
    var parts = [];
    var nulls = Number(s.NullCount || 0);
    var distinct = Number(s.DistinctValueCount || s.DistinctValueCountEstimate || 0);
    var listy = Number(s.ListShare || 0) >= 0.1;
    var ct = Number(s.ContentTypeShare || 0) >= 0.9 && CONTENT_NAMES[s.ContentType];
    if (ct) parts.push((listy ? "lists of " : "") + ct);
    else if (listy) parts.push("often a list");
    var t = String(type).toUpperCase();
    if (s.Min !== undefined && s.Max !== undefined) {
      if (/DATE|TIME/.test(t)) {
        var lo = asDate(s.Min),
          hi = asDate(s.Max);
        if (lo && hi) parts.push(lo.toISOString().slice(0, 10) + " to " + hi.toISOString().slice(0, 10));
      } else if (/INT|FLOAT|DOUBLE|DECIMAL|NUMERIC/.test(t)) {
        parts.push(fmtNum(s.Min) + " to " + fmtNum(s.Max));
      }
    }
    if (distinct) {
      if (/BOOL/.test(t)) {
        /* true/false says it all */
      } else if (isKey && rowsHint && distinct >= rowsHint * 0.95) {
        // The OData key alone proves nothing (a view's falls back to its first
        // column); a declared key the distinct estimate agrees with does.
        parts.push("unique");
      }
      else if (nulls === 0 && !listy && /CHAR|STRING|INT/.test(t) && rowsHint && distinct >= rowsHint * (s.DistinctValueCount === undefined ? 0.95 : 1)) {
        // An estimate a few percent short of the row count is a key, not a near miss.
        parts.push(s.DistinctValueCount === undefined ? "unique, or nearly" : "unique");
      }
      else if (distinct <= 30) parts.push(distinct + (distinct === 1 ? " value" : " values"));
      else if (!/DATE|TIME/.test(t)) parts.push((s.DistinctValueCount === undefined ? "~" : "") + distinct.toLocaleString("en-GB") + " values");
    }
    if (nulls && rowsHint) {
      var pct = (100 * nulls) / rowsHint;
      parts.push((pct < 1 ? "<1" : Math.round(pct)) + "% empty");
    }
    return parts.join(" · ");
  }
  var rowsHint = 0;
  var keyCols = {};

  // Spreadsheet section: Copy buttons beside the feed URL and Sheets formula.
  document.querySelectorAll("[data-copy]").forEach(function (btn) {
    var input = btn.parentNode.querySelector("input");
    if (!input) return;
    input.addEventListener("focus", function () {
      input.select();
    });
    btn.addEventListener("click", function () {
      var done = function () {
        btn.textContent = "Copied";
        setTimeout(function () {
          btn.textContent = "Copy";
        }, 1500);
      };
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(input.value).then(done, function () {
          input.focus();
        });
      } else {
        input.focus();
      }
    });
  });

  // Examples: a Run button per question, shown only now that it can work.
  document.querySelectorAll("[data-run]").forEach(function (btn) {
    var i = Number(btn.getAttribute("data-run"));
    var def = data.examples[i];
    if (!def) return;
    var resultEl = document.querySelector('[data-result="' + i + '"]');
    var metaEl = document.querySelector('[data-meta="' + i + '"]');
    btn.hidden = false;
    btn.addEventListener("click", function () {
      btn.disabled = true;
      btn.textContent = "Running…";
      metaEl.textContent = "";
      X.run(
        {
          path: data.path,
          params: def.params,
          render: def.render,
          label: def.label,
          value: def.value,
          columns: def.columns,
          ariaLabel: def.question,
        },
        resultEl,
      )
        .then(function (res) {
          metaEl.textContent = res.rows.length + (res.rows.length === 1 ? " row" : " rows") + " · " + res.ms + " ms";
        })
        .catch(function () {
          /* explore.js already put the message in the result */
        })
        .finally(function () {
          btn.disabled = false;
          btn.textContent = "Run again";
        });
    });
  });
})();
