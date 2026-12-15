/* property-graph.js — draw a property graph's STRUCTURE.
 *
 * A property graph (SQL/PGQ) holds no rows of its own: its vertices and edges
 * are the rows of the tables it names. Reading the graph's own name through
 * OData returns its structure instead — one row per element table:
 *
 *   element_kind   'include' | 'vertex' | 'edge'
 *   element_name   the name edges use to refer to their vertices
 *   label, table_name, key_columns, properties
 *   source_vertex / destination_vertex   (edge rows only; element_name values)
 *   source_key, source_references, destination_key, destination_references
 *
 * A graph that INCLUDES others has one 'include' row per included graph, with
 * that graph's name in table_name and none of its element tables: those are
 * the included graph's own structure. fetchStructure reads them too, so the
 * rows it returns are the whole graph a pattern can be written against.
 *
 * This draws that: vertex tables as boxes, edge tables as labelled arrows
 * from source to destination. It never reads the tables themselves — the
 * diagram is the shape of the graph, not its contents.
 *
 * Exposes window.OpteryxPropertyGraph:
 *   fetchStructure(url, fetchFn) -> Promise<rows>
 *   render(container, rows)      draws into container (replaces its content)
 *   load(container, url, fetchFn) the two together, with loading/error text
 *   starterQuery(name, rows)   a GRAPH_TABLE statement written from the structure
 */
(function (global) {
  "use strict";

  var SVG = "http://www.w3.org/2000/svg";

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  /**
   * A graph's structure rows, with the element tables of every graph it
   * includes: its 'include' rows first, then the included graphs' rows in that
   * order (each carrying `included_from`), then its own - the order the engine
   * matches in. `url` ends in <workspace>/<collection>/<graph>, and an included
   * graph is read from the same service under its own name. One that cannot be
   * read fails the whole read, as a query over the graph would.
   */
  function fetchStructure(url, fetchFn) {
    return fetchRows(url, fetchFn).then(function (rows) {
      var includes = rows.filter(function (r) {
        return r.element_kind === "include";
      });
      if (!includes.length) return rows;
      return Promise.all(
        includes.map(function (include) {
          var path = String(include.table_name).split(".").map(encodeURIComponent).join("/");
          return fetchRows(url.replace(/[^/]+\/[^/]+\/[^/]+$/, path), fetchFn).then(
            function (theirs) {
              // An included graph cannot itself include; its own 'include' rows,
              // if it has gained any, are the engine's to refuse.
              return theirs
                .filter(function (r) {
                  return r.element_kind !== "include";
                })
                .map(function (r) {
                  return Object.assign({}, r, { included_from: include.table_name });
                });
            },
          );
        }),
      ).then(function (included) {
        var own = rows.filter(function (r) {
          return r.element_kind !== "include";
        });
        return includes.concat.apply(includes, included).concat(own);
      });
    });
  }

  function fetchRows(url, fetchFn) {
    var doFetch = fetchFn || global.fetch.bind(global);
    // Element tables are few; $top only guards against a pathological graph.
    var sep = url.indexOf("?") > -1 ? "&" : "?";
    return doFetch(url + sep + "$top=500", { headers: { Accept: "application/json" } }).then(
      function (resp) {
        return resp.json().then(function (body) {
          if (!resp.ok) {
            var msg = body && body.error && body.error.message;
            throw new Error(msg || "The query service answered " + resp.status + ".");
          }
          return Array.isArray(body && body.value) ? body.value : [];
        });
      },
    );
  }

  function el(name, attrs, parent) {
    var node = document.createElementNS(SVG, name);
    Object.keys(attrs || {}).forEach(function (k) {
      node.setAttribute(k, attrs[k]);
    });
    if (parent) parent.appendChild(node);
    return node;
  }

  // Shorten a label to fit a box: an ellipsis rather than overflow, with the
  // full text in the <title> the box carries.
  function fit(text, max) {
    text = String(text == null ? "" : text);
    return text.length > max ? text.slice(0, max - 1) + "…" : text;
  }

  function lastPart(tableName) {
    var parts = String(tableName || "").split(".");
    return parts[parts.length - 1];
  }

  function layout(vertices, width) {
    // One vertex: centred. Two: side by side. More: around a circle, which
    // keeps every pair of vertices visible to each other for the arrows.
    var n = vertices.length;
    // Narrower boxes where the panel is narrow, so neighbouring vertices keep
    // room between them for an edge and its label.
    var boxW = Math.round(Math.max(80, Math.min(112, width / (n >= 3 ? 3.3 : 2.8))));
    var boxH = 40;
    if (n === 1) {
      return { height: 150, boxW: boxW, boxH: boxH, at: [{ x: width / 2, y: 75 }] };
    }
    if (n === 2) {
      return {
        height: 150,
        boxW: boxW,
        boxH: boxH,
        at: [
          { x: width * 0.22 + 10, y: 75 },
          { x: width * 0.78 - 10, y: 75 },
        ],
      };
    }
    var radiusX = Math.max(60, width / 2 - boxW / 2 - 4);
    var radiusY = Math.max(70, Math.min(180, 34 * n));
    var height = radiusY * 2 + boxH + 40;
    var at = vertices.map(function (_v, i) {
      var angle = -Math.PI / 2 + (2 * Math.PI * i) / n;
      return {
        x: width / 2 + radiusX * Math.cos(angle),
        y: height / 2 + radiusY * Math.sin(angle),
      };
    });
    return { height: height, boxW: boxW, boxH: boxH, at: at };
  }

  // Where the line from a box's centre towards (tx, ty) leaves the box.
  function boxEdge(c, tx, ty, w, h) {
    var dx = tx - c.x;
    var dy = ty - c.y;
    if (dx === 0 && dy === 0) return { x: c.x, y: c.y };
    var sx = dx === 0 ? Infinity : w / 2 / Math.abs(dx);
    var sy = dy === 0 ? Infinity : h / 2 / Math.abs(dy);
    var s = Math.min(sx, sy);
    return { x: c.x + dx * s, y: c.y + dy * s };
  }

  function render(container, rows) {
    container.innerHTML = "";
    var vertices = rows.filter(function (r) {
      return r.element_kind === "vertex";
    });
    var edges = rows.filter(function (r) {
      return r.element_kind === "edge";
    });
    if (!vertices.length) {
      container.innerHTML =
        '<div class="pg-structure-empty">This graph names no vertex tables.</div>';
      return;
    }

    var width = Math.max(260, Math.min(container.clientWidth || 300, 640));
    var geo = layout(vertices, width);
    // Headroom above the top row: a self-loop and its label rise above the
    // box they leave from, and would otherwise be clipped by the panel.
    // The canvas is then cut to the boxes' real extent: three or five
    // vertices around an ellipse leave its bottom arc empty.
    var pad = 38;
    var top = Math.min.apply(null, geo.at.map(function (p) { return p.y; })) - geo.boxH / 2;
    var bottom = Math.max.apply(null, geo.at.map(function (p) { return p.y; })) + geo.boxH / 2;
    geo.at = geo.at.map(function (p) {
      return { x: p.x, y: p.y - top + pad };
    });
    geo.height = bottom - top + pad + 12;
    var index = {};
    vertices.forEach(function (v, i) {
      index[v.element_name] = i;
    });

    var svg = el("svg", {
      class: "pg-structure-svg",
      viewBox: "0 0 " + width + " " + geo.height,
      width: "100%",
      role: "img",
      "aria-label":
        vertices.length +
        " vertex table" +
        (vertices.length === 1 ? "" : "s") +
        ", " +
        edges.length +
        " edge table" +
        (edges.length === 1 ? "" : "s"),
    });
    var defs = el("defs", {}, svg);
    var marker = el(
      "marker",
      {
        id: "pg-arrow",
        viewBox: "0 0 10 10",
        refX: "9",
        refY: "5",
        markerWidth: "7",
        markerHeight: "7",
        orient: "auto-start-reverse",
      },
      defs,
    );
    el("path", { d: "M 0 0 L 10 5 L 0 10 z", class: "pg-arrowhead" }, marker);

    // Several edge tables can join the same two vertices (and one can loop a
    // vertex to itself), so each pair's edges fan out by curvature rather than
    // drawing on top of one another.
    var pairKey = function (e) {
      var si = index[e.source_vertex];
      var di = index[e.destination_vertex];
      return si < di ? si + ":" + di : di + ":" + si;
    };
    var pairCount = {};
    edges.forEach(function (e) {
      var k = pairKey(e);
      pairCount[k] = (pairCount[k] || 0) + 1;
    });
    var seen = {};
    var edgeLayer = el("g", { class: "pg-edges" }, svg);
    edges.forEach(function (e) {
      var si = index[e.source_vertex];
      var di = index[e.destination_vertex];
      if (si === undefined || di === undefined) return; // not drawable; listed below
      var a = geo.at[si];
      var b = geo.at[di];
      var key = si < di ? si + ":" + di : di + ":" + si;
      var nth = (seen[key] = (seen[key] || 0) + 1) - 1;
      var g = el("g", { class: "pg-edge" }, edgeLayer);
      el("title", {}, g).textContent =
        e.label +
        " (" +
        e.table_name +
        "): " +
        e.source_vertex +
        " → " +
        e.destination_vertex;
      var labelAt;
      var anchor = "middle";
      if (si === di) {
        // A loop over the box's top-right corner, one size larger per extra loop.
        var r = 16 + nth * 10;
        var x0 = a.x + geo.boxW / 2 - 14;
        var y0 = a.y - geo.boxH / 2;
        el(
          "path",
          {
            d:
              "M " + x0 + " " + y0 +
              " C " + (x0 + r * 2) + " " + (y0 - r * 2.2) + ", " +
              (x0 + r * 3) + " " + (y0 + r * 0.6) + ", " +
              (a.x + geo.boxW / 2) + " " + (a.y - geo.boxH / 2 + 12),
            class: "pg-edge-line",
            "marker-end": "url(#pg-arrow)",
          },
          g,
        );
        labelAt = { x: x0 + r * 1.9, y: y0 - r * 1.2 - 4 };
      } else {
        // Spread a pair's edges evenly either side of the straight line: one
        // edge is straight, two bow apart symmetrically, and so on.
        var bend = (nth - (pairCount[key] - 1) / 2) * 34;
        var mx = (a.x + b.x) / 2;
        var my = (a.y + b.y) / 2;
        var dx = b.x - a.x;
        var dy = b.y - a.y;
        var len = Math.sqrt(dx * dx + dy * dy) || 1;
        // Bend is measured from a fixed orientation of the pair, so A->B and
        // B->A edges fan to opposite sides instead of overlapping.
        var flip = si < di ? 1 : -1;
        var cx = mx + (-dy / len) * bend * flip;
        var cy = my + (dx / len) * bend * flip;
        var start = boxEdge(a, cx, cy, geo.boxW, geo.boxH);
        var end = boxEdge(b, cx, cy, geo.boxW + 4, geo.boxH + 4);
        el(
          "path",
          {
            d: "M " + start.x + " " + start.y + " Q " + cx + " " + cy + " " + end.x + " " + end.y,
            class: "pg-edge-line",
            "marker-end": "url(#pg-arrow)",
          },
          g,
        );
        labelAt = { x: (start.x + 2 * cx + end.x) / 4, y: (start.y + 2 * cy + end.y) / 4 - 4 };
        if (bend !== 0) {
          // A bowed edge's label sits on the OUTSIDE of its own curve, anchored
          // away from it, so two edges bowing apart carry their labels apart
          // instead of stacking them both over the middle.
          var side = bend > 0 ? 1 : -1;
          var nx = (-dy / len) * flip * side;
          var ny = (dx / len) * flip * side;
          labelAt = { x: labelAt.x + nx * 5, y: labelAt.y + 4 + ny * 5 + 4 };
          if (nx > 0.35) anchor = "start";
          else if (nx < -0.35) anchor = "end";
        }
      }
      var text = el(
        "text",
        { x: labelAt.x, y: labelAt.y, class: "pg-edge-label", "text-anchor": anchor },
        g,
      );
      text.textContent = fit(e.label, 18);
    });

    var vertexLayer = el("g", { class: "pg-vertices" }, svg);
    vertices.forEach(function (v, i) {
      var c = geo.at[i];
      var g = el("g", { class: "pg-vertex" }, vertexLayer);
      el("title", {}, g).textContent =
        v.label + " (" + v.table_name + ")" + (v.key_columns ? "\nKey: " + v.key_columns : "");
      el(
        "rect",
        {
          x: c.x - geo.boxW / 2,
          y: c.y - geo.boxH / 2,
          width: geo.boxW,
          height: geo.boxH,
          rx: 6,
          class: "pg-vertex-box",
        },
        g,
      );
      el("text", { x: c.x, y: c.y - 3, class: "pg-vertex-label", "text-anchor": "middle" }, g)
        .textContent = fit(v.label, 15);
      el("text", { x: c.x, y: c.y + 12, class: "pg-vertex-table", "text-anchor": "middle" }, g)
        .textContent = fit(lastPart(v.table_name), 18);
    });

    container.appendChild(svg);

    // The same structure as text: what a screen reader gets, what can be
    // selected and copied, and where an edge that could not be drawn still
    // appears.
    var html = '<dl class="pg-structure-list">';
    rows.forEach(function (r) {
      if (r.element_kind !== "include") return;
      html +=
        '<div class="pg-structure-item"><dt><span class="pg-kind">Includes</span> ' +
        '<span class="font-code">' +
        esc(r.table_name) +
        "</span></dt></div>";
    });
    vertices.forEach(function (v) {
      html +=
        '<div class="pg-structure-item"><dt><span class="pg-kind">Vertex</span> ' +
        esc(v.label) +
        '</dt><dd><span class="font-code">' +
        esc(v.table_name) +
        "</span>" +
        (v.key_columns ? " · key " + esc(v.key_columns) : "") +
        (v.properties ? '<div class="pg-props">' + esc(v.properties) + "</div>" : "") +
        "</dd></div>";
    });
    edges.forEach(function (e) {
      html +=
        '<div class="pg-structure-item"><dt><span class="pg-kind">Edge</span> ' +
        esc(e.label) +
        "</dt><dd>" +
        esc(e.source_vertex) +
        " → " +
        esc(e.destination_vertex) +
        ' via <span class="font-code">' +
        esc(e.table_name) +
        "</span>" +
        (e.properties ? '<div class="pg-props">' + esc(e.properties) + "</div>" : "") +
        "</dd></div>";
    });
    html += "</dl>";
    container.insertAdjacentHTML("beforeend", html);
  }

  function load(container, url, fetchFn) {
    container.innerHTML = '<div class="pg-structure-empty">Loading structure…</div>';
    return fetchStructure(url, fetchFn)
      .then(function (rows) {
        render(container, rows);
      })
      .catch(function (err) {
        console.warn("Failed to load property graph structure", url, err);
        container.innerHTML =
          '<div class="pg-structure-empty" title="' +
          esc(err && err.message) +
          "\">We couldn't load this graph's structure just now. Try again in a moment.</div>";
      });
  }

  // The property names a `properties` cell declares: `id, full_name AS name`
  // exposes `id` and `name` (what a pattern refers to), not the column behind them.
  function propertyNames(cell) {
    return String(cell || "")
      .split(",")
      .map(function (item) {
        var parts = item.trim().split(/\s+AS\s+/i);
        return parts[parts.length - 1].trim();
      })
      .filter(Boolean);
  }

  // The property a person most likely wants to see first: a name if the
  // element has one, otherwise whatever it lists first.
  function leadProperty(row) {
    var names = propertyNames(row && row.properties);
    for (var i = 0; i < names.length; i++) {
      if (names[i].toLowerCase() === "name") return names[i];
    }
    return names[0] || null;
  }

  function word(text) {
    return String(text || "")
      .toLowerCase()
      .replace(/[^a-z0-9_]+/g, "_")
      .replace(/^_+|_+$/g, "");
  }

  /**
   * A working `GRAPH_TABLE` query over a graph, written from its own structure.
   *
   * GRAPH_TABLE is SQL - a graph pattern in the FROM clause - so this goes into
   * the ordinary editor, and the reader edits it like any other statement. The
   * point of generating it is that nobody knows a graph's labels by heart: the
   * pattern follows the graph's first edge (or its first vertex, if it has no
   * edges) and returns a readable property from each end.
   *
   * A property must be named - the engine refuses a whole element or `*` in
   * COLUMNS - so an element with no properties is counted instead.
   */
  function starterQuery(graphName, rows) {
    rows = rows || [];
    var vertices = {};
    var firstVertex = null;
    var firstEdge = null;
    rows.forEach(function (r) {
      if (r.element_kind === "vertex") {
        vertices[r.element_name] = r;
        firstVertex = firstVertex || r;
      } else if (r.element_kind === "edge" && !firstEdge) {
        firstEdge = r;
      }
    });

    var match;
    var columns = [];
    var source = firstEdge && vertices[firstEdge.source_vertex];
    var destination = firstEdge && vertices[firstEdge.destination_vertex];
    if (source && destination) {
      match = "(a:" + source.label + ")-[:" + firstEdge.label + "]->(b:" + destination.label + ")";
      // Two ends with the same label (MANAGES: Person to Person) would both be
      // `person_name`, which the engine refuses; name them for their end instead.
      var same = word(source.label) === word(destination.label);
      [
        ["a", source, same ? "from" : word(source.label)],
        ["b", destination, same ? "to" : word(destination.label)],
      ].forEach(function (end) {
        var property = leadProperty(end[1]);
        if (property) columns.push(end[0] + "." + property + " AS " + end[2] + "_" + word(property));
      });
    } else if (firstVertex) {
      match = "(a:" + firstVertex.label + ")";
      propertyNames(firstVertex.properties)
        .slice(0, 4)
        .forEach(function (property) {
          columns.push("a." + property + " AS " + word(property));
        });
    } else {
      return null;
    }
    if (!columns.length) columns.push("COUNT(*) AS matches");

    return (
      "SELECT *\n" +
      "FROM GRAPH_TABLE (" + graphName + "\n" +
      "  MATCH " + match + "\n" +
      "  COLUMNS (" + columns.join(", ") + ")\n" +
      ")\n" +
      "LIMIT 50"
    );
  }

  // ── Completion inside GRAPH_TABLE ( ... ) ──────────────────────────────
  // The editor-free half: where the cursor is inside a GRAPH_TABLE, and what a
  // graph's structure offers there. sql_ide.js owns the Monaco side.
  //
  // The pattern is GQL (gqlparser's subset, which is what the engine lowers):
  //   MATCH (a:Person)-[:MANAGES]->(b:Person), (b)<-[:LEADS]-(t)
  //   [WHERE ...] [OPTIONAL MATCH ...] COLUMNS (a.name AS manager, ...)
  // Edges are only ever written full, `-[...]->` or `<-[...]-`, and every edge
  // has a declared direction in the graph - so where the cursor stands in a
  // path says which labels can go there, and that is most of the help.

  var IDENT = "[A-Za-z0-9_$]";

  // Index just past a quoted span or comment starting at `at`, or -1.
  function skipTrivia(text, at) {
    var span = triviaAt(text, at);
    return span ? span.end : -1;
  }

  // A quoted span or comment starting at `at`: { end, closed }, or null.
  // `closed` is false when it runs to the end of `text` - the cursor is in it.
  function triviaAt(text, at) {
    var c = text[at];
    if (c === "'" || c === '"' || c === "`") {
      var i = at + 1;
      while (i < text.length) {
        if (text[i] === c) {
          if (text[i + 1] === c) {
            i += 2;
            continue;
          }
          return { end: i + 1, closed: true };
        }
        i++;
      }
      return { end: text.length, closed: false };
    }
    if (text.startsWith("--", at)) {
      var eol = text.indexOf("\n", at);
      return eol < 0 ? { end: text.length, closed: false } : { end: eol, closed: true };
    }
    if (text.startsWith("/*", at)) {
      var end = text.indexOf("*/", at + 2);
      return end < 0 ? { end: text.length, closed: false } : { end: end + 2, closed: true };
    }
    return null;
  }

  // Where the innermost GRAPH_TABLE ( still open at the end of `text` begins
  // (the index just past its bracket), or -1 when the cursor is not inside one.
  function openGraphTable(text) {
    var stack = [];
    var i = 0;
    while (i < text.length) {
      var skipped = skipTrivia(text, i);
      if (skipped >= 0) {
        i = skipped;
        continue;
      }
      var c = text[i];
      if (c === "(") {
        stack.push({ at: i + 1, graphTable: /(^|[^A-Za-z0-9_$.])GRAPH_TABLE\s*$/i.test(text.slice(0, i)) });
      } else if (c === ")") {
        stack.pop();
      }
      i++;
    }
    for (var s = stack.length - 1; s >= 0; s--) {
      if (stack[s].graphTable) return stack[s].at;
    }
    return -1;
  }

  // First match of `pattern` (a sticky-free RegExp tested at each position)
  // outside quotes and comments, as an index into `text`, or -1.
  function findOutsideTrivia(text, pattern) {
    var i = 0;
    while (i < text.length) {
      var skipped = skipTrivia(text, i);
      if (skipped >= 0) {
        i = skipped;
        continue;
      }
      if (pattern.test(text.slice(i)) && (i === 0 || !new RegExp(IDENT).test(text[i - 1]))) return i;
      i++;
    }
    return -1;
  }

  // The bracket ( [ or { at `at`, closed: the index of its closer, or -1 when
  // it is still open at the end of `text`.
  function closeOf(text, at) {
    var depth = 0;
    var i = at;
    while (i < text.length) {
      var span = triviaAt(text, i);
      if (span) {
        if (!span.closed) return -1;
        i = span.end;
        continue;
      }
      var c = text[i];
      if (c === "(" || c === "[" || c === "{") depth++;
      else if (c === ")" || c === "]" || c === "}") {
        depth--;
        if (depth === 0) return i;
      }
      i++;
    }
    return -1;
  }

  // The word starting at `at`, when a word starts there.
  function wordAt(text, at) {
    if (at > 0 && /[A-Za-z0-9_$.]/.test(text[at - 1])) return null;
    var found = /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(text.slice(at, at + 128));
    return found ? found[0] : null;
  }

  // What is between an element's brackets: `a:Person WHERE a.age > 30`.
  function readElement(body, kind) {
    var head = /^\s*([A-Za-z_$][A-Za-z0-9_$]*)?\s*(?::\s*([A-Za-z_$][A-Za-z0-9_$]*))?/.exec(body);
    var variable = head[1] || null;
    if (variable && /^WHERE$/i.test(variable)) variable = null;
    return {
      kind: kind,
      variable: variable,
      label: head[2] || null,
      body: body,
      where: findOutsideTrivia(body, /^WHERE(?![A-Za-z0-9_$])/i) >= 0,
    };
  }

  /**
   * The pattern text (after GRAPH_TABLE's first MATCH, up to the cursor) read
   * as elements, and what the text ends in.
   *
   *   elements   { kind: "vertex"|"edge", variable, label, path, open,
   *                direction (edges: "forward" -[]->, "backward" <-[]-) }
   *              Two elements are adjacent when they are next to each other
   *              here and share a `path`.
   *   end        "element"    inside an element's brackets
   *              "match"      in a MATCH's path list, between elements
   *              "expression" in a WHERE (of the statement or an element) or COLUMNS
   *              "quantifier" inside `{m,n}`
   *              "done"       after COLUMNS (...)
   *              "trivia"     inside a string or comment
   *   last       the last thing read: "match", "comma", "vertex", "edge",
   *              "quantifier", "where"
   *   tail       the text after `last`
   *   whereAt    where the statement-level WHERE's condition starts, or -1
   */
  function scanPattern(pattern) {
    var elements = [];
    var path = 0;
    var clause = "match";
    var last = "match";
    var tailFrom = 0;
    var whereAt = -1;

    function finish(end) {
      return {
        elements: elements,
        end: end,
        path: path,
        last: last,
        tail: pattern.slice(tailFrom),
        whereAt: whereAt,
      };
    }

    var i = 0;
    while (i < pattern.length) {
      var span = triviaAt(pattern, i);
      if (span) {
        if (!span.closed) return finish("trivia");
        i = span.end;
        continue;
      }
      var c = pattern[i];
      if (clause === "match" && (c === "(" || c === "[")) {
        var close = closeOf(pattern, i);
        var element = readElement(pattern.slice(i + 1, close < 0 ? pattern.length : close), c === "(" ? "vertex" : "edge");
        element.path = path;
        element.open = close < 0;
        if (element.kind === "edge") {
          element.direction = /<-\s*$/.test(pattern.slice(0, i)) ? "backward" : "forward";
        }
        elements.push(element);
        if (close < 0) return finish(element.where ? "expression" : "element");
        i = close + 1;
        tailFrom = i;
        last = element.kind;
        continue;
      }
      if (c === "(" || c === "[" || c === "{") {
        var shut = closeOf(pattern, i);
        if (shut < 0) return finish(clause === "match" ? "quantifier" : "expression");
        i = shut + 1;
        if (clause === "match") {
          tailFrom = i;
          last = "quantifier";
        }
        continue;
      }
      if (c === "," && clause === "match") {
        path++;
        i++;
        tailFrom = i;
        last = "comma";
        continue;
      }
      var word = wordAt(pattern, i);
      if (word) {
        var upper = word.toUpperCase();
        if (upper === "MATCH") {
          clause = "match";
          path++;
          last = "match";
          tailFrom = i + word.length;
          whereAt = -1;
        } else if (upper === "WHERE" && clause === "match") {
          clause = "where";
          last = "where";
          whereAt = i + word.length;
        } else if (upper === "COLUMNS") {
          var paren = i + word.length;
          while (paren < pattern.length && /\s/.test(pattern[paren])) paren++;
          if (pattern[paren] === "(") {
            var columnsEnd = closeOf(pattern, paren);
            if (columnsEnd < 0) return finish("expression");
            clause = "done";
            i = columnsEnd + 1;
            continue;
          }
        }
        i += word.length;
        continue;
      }
      i++;
    }
    return finish(clause === "where" ? "expression" : clause);
  }

  // The element at `index`'s neighbour on the left in its path, as an index, or -1.
  function leftOf(elements, index, path) {
    var before = elements[index - 1];
    return before && before.path === path ? index - 1 : -1;
  }

  /**
   * Where the cursor is inside a GRAPH_TABLE, given the text before it.
   *
   * Returns null when the cursor is not inside one, or is somewhere this has
   * nothing to offer - the caller then completes as it would anywhere else in
   * SQL. Otherwise:
   *
   *   { at: "graph",      prefix }               naming the graph
   *   { at: "match",      graph, prefix }        the graph is named; MATCH is next
   *   { at: "vertex",     graph, prefix, parens, arrow, left }
   *                                              a vertex goes here: after MATCH, `(`,
   *                                              a comma, or an edge (`arrow` is the
   *                                              edge's closing arrow, still to write)
   *   { at: "label",      graph, prefix, element, left }   after `(a:` or `[e:`
   *   { at: "hop",        graph, prefix, from, clauses }   after a vertex: an edge
   *                                              and the vertex at its far end
   *   { at: "clause",     graph, prefix, where } a word after the pattern
   *   { at: "property",   graph, prefix, variable, label, element }   after `a.`
   *   { at: "expression", graph, prefix, clauses }   a word in WHERE or COLUMNS:
   *                                              the pattern's variables, offered
   *                                              alongside ordinary SQL completion
   *
   * Every context past "match" carries `elements` (see scanPattern): which
   * labels fit where depends on the graph, so completion resolves them.
   * `left` is the index in `elements` of the neighbour that constrains the
   * label, or -1. `prefix` is what has been typed of the thing being
   * completed, so the caller knows what to replace.
   */
  function graphTableContext(textBeforeCursor) {
    var from = openGraphTable(textBeforeCursor);
    if (from < 0) return null;
    var inner = textBeforeCursor.slice(from);

    var matchAt = findOutsideTrivia(inner, /^MATCH(?![A-Za-z0-9_$])/i);
    if (matchAt < 0) {
      var typed = inner.replace(/^\s+/, "");
      if (/^[A-Za-z0-9_$.]*$/.test(typed)) return { at: "graph", prefix: typed };
      var named = typed.match(/^([A-Za-z0-9_$.]+)\s+([A-Za-z]*)$/);
      if (named) return { at: "match", graph: named[1], prefix: named[2] };
      return null;
    }

    var graph = inner.slice(0, matchAt).trim();
    var pattern = inner.slice(matchAt + 5);
    var scan = scanPattern(pattern);
    var elements = scan.elements;
    var lastIndex = elements.length - 1;
    var lastElement = elements[lastIndex];
    function context(fields) {
      fields.graph = graph;
      fields.elements = elements;
      return fields;
    }

    if (scan.end === "element") {
      // `(a:Per` or `[:MAN` - a label, of a vertex or an edge by its bracket.
      var label = lastElement.body.match(new RegExp("^\\s*" + IDENT + "*\\s*:\\s*(" + IDENT + "*)$"));
      if (label) {
        lastElement.label = null; // half-typed: not a label to resolve from
        return context({
          at: "label",
          prefix: label[1],
          element: lastElement.kind,
          index: lastIndex,
          left: leftOf(elements, lastIndex, lastElement.path),
        });
      }
      // `(` with nothing in it yet: the whole `v:Label`.
      if (lastElement.kind === "vertex" && /^\s*$/.test(lastElement.body)) {
        return context({
          at: "vertex",
          prefix: "",
          parens: false,
          arrow: "",
          left: leftOf(elements, lastIndex, lastElement.path),
        });
      }
      return null; // naming a variable: nothing to offer
    }

    if (scan.end === "expression") {
      // `a.na` - a property of a variable the pattern binds.
      var property = pattern.match(new RegExp("(^|[^A-Za-z0-9_$.])([A-Za-z_$]" + IDENT + "*)\\.(" + IDENT + "*)$"));
      if (property) {
        var bound = elements.filter(function (e) {
          return e.variable === property[2];
        });
        var labelled = bound.filter(function (e) {
          return e.label;
        })[0];
        return context({
          at: "property",
          prefix: property[3],
          variable: property[2],
          label: labelled ? labelled.label : null,
          element: bound.length ? bound[0].kind : null,
        });
      }
      // A word, or nothing yet, where an expression is being written.
      var expressionWord = pattern.match(/(^|[^A-Za-z0-9_$.:@'"`])([A-Za-z_][A-Za-z0-9_$]*)?$/);
      if (!expressionWord) return null;
      var prefix = expressionWord[2] || "";
      // After the statement's own WHERE has a condition, the next clause may
      // start: COLUMNS, or another MATCH.
      var condition = scan.whereAt >= 0 ? pattern.slice(scan.whereAt, pattern.length - prefix.length) : "";
      return context({
        at: "expression",
        prefix: prefix,
        clauses: lastElement && !lastElement.open && scan.whereAt >= 0 && /\S/.test(condition) && prefix !== "",
      });
    }

    if (scan.end !== "match") return null;
    var tail = scan.tail;

    // After MATCH, OPTIONAL MATCH or a comma: a path starts with a vertex.
    if ((scan.last === "match" && /^\s+$/.test(tail)) || (scan.last === "comma" && /^\s*$/.test(tail))) {
      return context({ at: "vertex", prefix: "", parens: true, arrow: "", left: -1 });
    }

    // After an edge's bracket: its arrow, then the vertex at its far end.
    if (scan.last === "edge" || scan.last === "quantifier") {
      var edgeIndex = -1;
      for (var e = lastIndex; e >= 0; e--) {
        if (elements[e].kind === "edge") {
          edgeIndex = e;
          break;
        }
      }
      if (edgeIndex < 0 || elements[edgeIndex].path !== scan.path) return null;
      var arrow = elements[edgeIndex].direction === "forward" ? "->" : "-";
      if (scan.last === "quantifier") {
        return /^\s*$/.test(tail)
          ? context({ at: "vertex", prefix: "", parens: true, arrow: "", left: edgeIndex })
          : null;
      }
      var written = tail.match(/^\s*(-?>?)$/);
      if (written && arrow.indexOf(written[1]) === 0) {
        return context({ at: "vertex", prefix: written[1], parens: true, arrow: arrow, left: edgeIndex });
      }
      return null;
    }

    if (scan.last === "vertex") {
      // `(a:Person)-` - the edge out of it, and where that edge leads.
      var hop = tail.match(/^\s*(<-?|-)?$/);
      if (hop) {
        return context({ at: "hop", prefix: hop[1] || "", from: lastIndex, clauses: !hop[1] });
      }
      // `(a:Person) WH` - the clause after the pattern.
      var clauseWord = tail.match(/^\s*([A-Za-z]+)$/);
      if (clauseWord) return context({ at: "clause", prefix: clauseWord[1], where: false });
    }
    return null;
  }

  // ── What a graph's structure offers ────────────────────────────────────

  function sameName(a, b) {
    return String(a || "").toLowerCase() === String(b || "").toLowerCase();
  }

  function graphIndex(rows) {
    var vertices = [];
    var edges = [];
    var vertexByName = {};
    (rows || []).forEach(function (r) {
      if (r.element_kind === "vertex") {
        vertices.push(r);
        vertexByName[String(r.element_name).toLowerCase()] = r;
      } else if (r.element_kind === "edge") {
        edges.push(r);
      }
    });
    return {
      vertices: vertices,
      edges: edges,
      // A vertex element's label, by element name (what an edge's ends name).
      labelOf: function (elementName) {
        var v = vertexByName[String(elementName).toLowerCase()];
        return v ? v.label : elementName;
      },
    };
  }

  // In `(near)-[e]->(far)` the edge's source is near; in `(near)<-[e]-(far)`
  // its destination is. The end of edge row `e` on each side, as a label.
  function nearEnd(index, e, direction) {
    return index.labelOf(direction === "forward" ? e.source_vertex : e.destination_vertex);
  }
  function farEnd(index, e, direction) {
    return index.labelOf(direction === "forward" ? e.destination_vertex : e.source_vertex);
  }

  function distinct(names) {
    var seen = {};
    return names.filter(function (name) {
      var key = String(name).toLowerCase();
      if (seen[key]) return false;
      seen[key] = true;
      return true;
    });
  }

  /**
   * The label of each element of a pattern: the one written, else the one
   * its variable is written with elsewhere, else the one the graph allows by
   * its neighbours - `(m)-[:MANAGES]->(r)` binds both m and r to Person,
   * because MANAGES runs between people. gqlparser infers the same way, so
   * what this names is what the engine will read.
   */
  function resolveLabels(elements, rows) {
    var index = graphIndex(rows);
    var labels = elements.map(function (e) {
      return e.label || null;
    });
    function neighbour(i, step) {
      var j = i + step;
      return elements[j] && elements[j].path === elements[i].path ? j : -1;
    }
    for (var pass = 0; pass < 4; pass++) {
      var changed = false;
      var byVariable = {};
      elements.forEach(function (e, i) {
        if (e.variable && labels[i] && !byVariable[e.variable]) byVariable[e.variable] = labels[i];
      });
      elements.forEach(function (e, i) {
        if (labels[i]) return;
        var found = null;
        if (e.variable && byVariable[e.variable]) {
          found = [byVariable[e.variable]];
        } else if (e.kind === "vertex") {
          var sides = [];
          var left = neighbour(i, -1);
          var right = neighbour(i, 1);
          if (left >= 0 && labels[left]) {
            sides.push(
              index.edges
                .filter(function (r) {
                  return sameName(r.label, labels[left]);
                })
                .map(function (r) {
                  return farEnd(index, r, elements[left].direction);
                }),
            );
          }
          if (right >= 0 && labels[right]) {
            sides.push(
              index.edges
                .filter(function (r) {
                  return sameName(r.label, labels[right]);
                })
                .map(function (r) {
                  return nearEnd(index, r, elements[right].direction);
                }),
            );
          }
          if (sides.length) {
            found = distinct(sides[0]).filter(function (name) {
              return sides.every(function (side) {
                return side.some(function (other) {
                  return sameName(other, name);
                });
              });
            });
          }
        } else {
          var before = neighbour(i, -1);
          var after = neighbour(i, 1);
          found = distinct(
            index.edges
              .filter(function (r) {
                return (
                  (before < 0 || !labels[before] || sameName(nearEnd(index, r, e.direction), labels[before])) &&
                  (after < 0 || !labels[after] || sameName(farEnd(index, r, e.direction), labels[after]))
                );
              })
              .map(function (r) {
                return r.label;
              }),
          );
          if (!(before >= 0 && labels[before]) && !(after >= 0 && labels[after])) found = null;
        }
        if (found && found.length === 1) {
          labels[i] = found[0];
          changed = true;
        }
      });
      if (!changed) break;
    }
    return labels;
  }

  // A variable for a new element: the label's initial, unless the pattern
  // already uses it.
  function freshVariable(label, elements, taken) {
    var used = {};
    (elements || []).forEach(function (e) {
      if (e.variable) used[e.variable.toLowerCase()] = true;
    });
    (taken || []).forEach(function (name) {
      used[name] = true;
    });
    var base = (String(label || "").match(/[A-Za-z]/) || ["v"])[0].toLowerCase();
    if (!used[base]) return base;
    for (var n = 2; ; n++) {
      if (!used[base + n]) return base + n;
    }
  }

  function snippetText(text) {
    return String(text).replace(/[\\$}]/g, "\\$&");
  }

  function edgeDetail(index, r) {
    return index.labelOf(r.source_vertex) + " → " + index.labelOf(r.destination_vertex) + " · " + r.table_name;
  }

  function clauseItems(where, prefix) {
    var items = [
      { label: "COLUMNS", insertText: "COLUMNS ($0)", snippet: true, retrigger: true, kind: "keyword", detail: "What the pattern returns" },
    ];
    if (where) items.push({ label: "WHERE", insertText: "WHERE ", retrigger: true, kind: "keyword", detail: "Filter the matches" });
    items.push(
      { label: "MATCH", insertText: "MATCH ", retrigger: true, kind: "keyword", detail: "Another pattern, joined on shared variables" },
      { label: "OPTIONAL MATCH", insertText: "OPTIONAL MATCH ", retrigger: true, kind: "keyword", detail: "A pattern that may not match (left join)" },
    );
    var typed = String(prefix || "").toUpperCase();
    return items.filter(function (item) {
      return item.label.indexOf(typed) === 0;
    });
  }

  /**
   * What to offer at `context` (from graphTableContext), as items:
   *   { label, insertText, detail, kind, snippet?, retrigger?, filterText? }
   * `kind` is graph | keyword | label | property | variable | vertex | hop;
   * `snippet` means insertText is a snippet; `retrigger` means completion
   * should open again once it is in, because the next thing has a list too.
   *
   * `rows` is the graph's structure (unused for "graph", "match" and
   * "clause"); `graphs` is the names of the property graphs the catalog lists
   * (used only for "graph").
   */
  function graphTableCompletions(context, rows, graphs) {
    rows = rows || [];
    if (!context) return [];
    if (context.at === "graph") {
      return (graphs || []).map(function (name) {
        return {
          label: name,
          insertText: snippetText(name) + "\n  MATCH ",
          snippet: true,
          retrigger: true,
          kind: "graph",
          detail: "Property graph",
        };
      });
    }
    if (context.at === "match") {
      return [{ label: "MATCH", insertText: "MATCH ", retrigger: true, kind: "keyword", detail: "The pattern to find in the graph" }];
    }
    if (context.at === "clause") return clauseItems(!context.where, context.prefix);

    var index = graphIndex(rows);
    var elements = context.elements || [];
    var labels = resolveLabels(elements, rows);

    if (context.at === "expression") {
      var seen = {};
      var items = [];
      elements.forEach(function (e, i) {
        if (!e.variable || seen[e.variable]) return;
        seen[e.variable] = true;
        items.push({
          label: e.variable,
          insertText: e.variable + ".",
          retrigger: true,
          kind: "variable",
          detail: (labels[i] ? labels[i] + " · " : "") + (e.kind === "edge" ? "edge" : "vertex") + " in the pattern",
        });
      });
      return context.clauses ? items.concat(clauseItems(false, context.prefix)) : items;
    }

    if (context.at === "property") {
      var label = context.label;
      var kind = context.element;
      if (!label) {
        elements.forEach(function (e, i) {
          if (!label && e.variable === context.variable && labels[i]) {
            label = labels[i];
            kind = e.kind;
          }
        });
      }
      var out = [];
      if (!label) return out;
      rows.forEach(function (r) {
        if (r.element_kind !== kind || !sameName(r.label, label)) return;
        propertyNames(r.properties).forEach(function (name) {
          out.push({ label: name, insertText: name, kind: "property", detail: r.label + " · " + r.table_name });
        });
      });
      return out;
    }

    // The vertex labels that can stand where `left` (an edge) leads, or all.
    function vertexLabels(left) {
      var all = index.vertices.map(function (r) {
        return r.label;
      });
      if (left < 0 || !labels[left]) return all;
      var reached = distinct(
        index.edges
          .filter(function (r) {
            return sameName(r.label, labels[left]);
          })
          .map(function (r) {
            return farEnd(index, r, elements[left].direction);
          }),
      );
      return reached.length ? reached : all;
    }
    function tableOf(label) {
      var v = index.vertices.filter(function (r) {
        return sameName(r.label, label);
      })[0];
      return v ? v.table_name : "";
    }
    // The edges a vertex labelled `label` can be the near end of, written in
    // `direction`. With no label known, every edge.
    function edgesAt(label, direction) {
      if (!label) return index.edges;
      return index.edges.filter(function (r) {
        return sameName(nearEnd(index, r, direction), label);
      });
    }

    if (context.at === "vertex") {
      return vertexLabels(context.left).map(function (name) {
        var variable = freshVariable(name, elements);
        var element = "${1:" + variable + "}:" + snippetText(name);
        var shown = context.parens ? "(" + name + ")" : name;
        return {
          label: (context.arrow || "") + shown,
          insertText: (context.arrow || "") + (context.parens ? "(" + element + ")$0" : element),
          snippet: true,
          kind: "vertex",
          detail: tableOf(name),
          filterText: context.prefix + name,
        };
      });
    }

    if (context.at === "label") {
      if (context.element === "vertex") {
        return vertexLabels(context.left).map(function (name) {
          return { label: name, insertText: name, kind: "label", detail: tableOf(name) };
        });
      }
      var near = context.left >= 0 ? labels[context.left] : null;
      var direction = elements[context.index] ? elements[context.index].direction : "forward";
      var edges = edgesAt(near, direction);
      if (!edges.length) edges = index.edges;
      return distinctRows(edges).map(function (r) {
        return { label: r.label, insertText: r.label, kind: "label", detail: edgeDetail(index, r) };
      });
    }

    if (context.at === "hop") {
      var fromLabel = labels[context.from];
      var taken = [];
      var hops = [];
      [
        ["forward", "-[:", "]->"],
        ["backward", "<-[:", "]-"],
      ].forEach(function (way) {
        if (context.prefix.charAt(0) === "<" && way[0] === "forward") return;
        edgesAt(fromLabel, way[0]).forEach(function (r) {
          var far = farEnd(index, r, way[0]);
          var variable = freshVariable(far, elements, taken);
          hops.push({
            label: way[1] + r.label + way[2] + "(" + far + ")",
            insertText: way[1] + snippetText(r.label) + way[2] + "(${1:" + variable + "}:" + snippetText(far) + ")$0",
            snippet: true,
            kind: "hop",
            detail: edgeDetail(index, r),
            // What has been typed is all arrow; let every hop through it.
            filterText: context.prefix + r.label + " " + far,
          });
        });
      });
      return context.clauses ? hops.concat(clauseItems(true, "")) : hops;
    }
    return [];
  }

  // Edge rows with one entry per label: a label two edge tables share is one
  // thing to type.
  function distinctRows(rows) {
    var seen = {};
    return rows.filter(function (r) {
      var key = String(r.label).toLowerCase();
      if (seen[key]) return false;
      seen[key] = true;
      return true;
    });
  }

  /**
   * Graph structures, read once each. `read(graph)` returns a promise of the
   * graph's structure rows. A failed read is forgotten, so it is tried again
   * the next time that graph is asked for; a successful one never is.
   */
  function createStructureStore(read) {
    var loaded = {};
    var pending = {};
    return {
      get: function (graph) {
        return loaded[String(graph).toLowerCase()] || null;
      },
      load: function (graph) {
        var key = String(graph).toLowerCase();
        if (loaded[key]) return Promise.resolve(loaded[key]);
        if (!pending[key]) {
          pending[key] = Promise.resolve()
            .then(function () {
              return read(graph);
            })
            .then(
              function (rows) {
                delete pending[key];
                loaded[key] = rows || [];
                return loaded[key];
              },
              function () {
                delete pending[key];
                return [];
              },
            );
        }
        return pending[key];
      },
    };
  }

  global.OpteryxPropertyGraph = {
    fetchStructure: fetchStructure,
    render: render,
    load: load,
    starterQuery: starterQuery,
    graphTableContext: graphTableContext,
    graphTableCompletions: graphTableCompletions,
    createStructureStore: createStructureStore,
  };
})(window);
