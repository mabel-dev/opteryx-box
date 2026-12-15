/* traverse-graph.js — the editor-free half of Traverse (static/studio/traverse.html).
 *
 * Traverse explores a property graph by its data: find a vertex, then expand
 * its neighbours one edge label at a time. Design record:
 * GRAPH-RESULTS-DESIGN.md (phase 3). This file holds what needs no page:
 * reading a graph's structure, writing the SQL each step runs, merging the
 * rows that come back into one graph, and the trail that reproduces a view.
 *
 * Identity. Until gqlparser's ELEMENT_ID ships, a vertex is its label plus the
 * values of its KEY columns (a label belongs to one table, so that is exact),
 * and an edge is its label plus its two ends. That needs every key column of a
 * vertex to be one of its properties, because a pattern can only read
 * properties; a label whose key isn't is listed but can't be traversed.
 *
 * Queries. Finding a vertex is plain SQL on its table, because a GRAPH_TABLE
 * pattern has no LIKE. Expanding is GRAPH_TABLE, so the SQL shown is the
 * graph question being asked. Counting a vertex's edges reads the edge tables
 * directly: one statement, and no vertex table is scanned for it.
 *
 * Drawing. The layouts, the placement of names and the label styles are here
 * too, as plain functions of positions and text, so they can be tested without
 * a browser (tests/traverse-graph.test.mjs). Release spec:
 * TRAVERSE-DESIGN-SPEC.md.
 *
 * Exposes window.OpteryxTraverse.
 */
(function (global) {
    "use strict";

    var FIND_LIMIT = 20;
    var EXPAND_STEP = 25; // what one Add adds (spec §3.2)
    var CONFIRM_ALL = 200; // Add all asks first above this
    var PICK_CAP = 1000; // the most neighbours Pick lists
    var RING_MAX = 60; // past this a ring collapses into "+N more"
    var MAX_VERTICES = 500;
    var DISPLAY_NAMES = ["name", "title", "label", "display_name", "full_name"];

    // ---------------------------------------------------------------- structure

    function splitList(text) {
        return String(text || "")
            .split(",")
            .map(function (s) {
                return s.trim();
            })
            .filter(Boolean);
    }

    function unquote(name) {
        var s = String(name).trim();
        if ((s[0] === '"' && s[s.length - 1] === '"') || (s[0] === "`" && s[s.length - 1] === "`")) {
            return s.slice(1, -1);
        }
        return s;
    }

    // "col AS name, other" -> [{name, column}]
    function parseProperties(text) {
        return splitList(text).map(function (item) {
            var m = item.match(/^(.+?)\s+AS\s+(.+)$/i);
            var column = unquote(m ? m[1] : item);
            return { name: unquote(m ? m[2] : item), column: column };
        });
    }

    function pickDisplay(props, keyProps) {
        for (var i = 0; i < DISPLAY_NAMES.length; i++) {
            for (var j = 0; j < props.length; j++) {
                if (props[j].name.toLowerCase() === DISPLAY_NAMES[i]) return props[j].name;
            }
        }
        if (keyProps.length === 1 && keyProps[0]) return keyProps[0];
        return props.length ? props[0].name : null;
    }

    /**
     * The graph a set of structure rows describes. Included graphs' rows are
     * part of `rows` already (OpteryxPropertyGraph.fetchStructure reads them).
     *   vertices: { <label>: { label, element, table, keyColumns, props,
     *               keyProps, display, traversable } }
     *   edges:    [ { label, element, table, source, destination,
     *               sourceKey, sourceRefs, destinationKey, destinationRefs,
     *               props } ]   (source/destination are vertex LABELS)
     */
    function parseStructure(rows) {
        var vertices = {};
        var byElement = {};
        (rows || []).forEach(function (r) {
            if (r.element_kind !== "vertex") return;
            var props = parseProperties(r.properties);
            var keyColumns = splitList(r.key_columns).map(unquote);
            var keyProps = keyColumns.map(function (col) {
                var p = props.filter(function (q) {
                    return q.column.toLowerCase() === col.toLowerCase();
                })[0];
                return p ? p.name : null;
            });
            var v = {
                label: r.label,
                element: r.element_name,
                table: r.table_name,
                keyColumns: keyColumns,
                props: props,
                keyProps: keyProps,
                display: pickDisplay(props, keyProps),
                traversable: keyColumns.length > 0 && keyProps.every(Boolean),
            };
            vertices[r.label] = v;
            byElement[String(r.element_name).toLowerCase()] = v;
        });
        var edges = [];
        (rows || []).forEach(function (r) {
            if (r.element_kind !== "edge") return;
            var s = byElement[String(r.source_vertex || "").toLowerCase()];
            var d = byElement[String(r.destination_vertex || "").toLowerCase()];
            if (!s || !d) return;
            edges.push({
                label: r.label,
                element: r.element_name,
                table: r.table_name,
                source: s.label,
                destination: d.label,
                sourceKey: splitList(r.source_key).map(unquote),
                sourceRefs: splitList(r.source_references).map(unquote),
                destinationKey: splitList(r.destination_key).map(unquote),
                destinationRefs: splitList(r.destination_references).map(unquote),
                props: parseProperties(r.properties),
            });
        });
        return { vertices: vertices, edges: edges };
    }

    /** The edges a vertex of `label` can be expanded along: [{edge, direction}]. */
    function edgesOf(model, label) {
        var out = [];
        model.edges.forEach(function (e) {
            if (e.source === label) out.push({ edge: e, direction: "out" });
            if (e.destination === label) out.push({ edge: e, direction: "in" });
        });
        return out;
    }

    // ---------------------------------------------------------------- SQL

    var SQL_WORD = /^[a-z_][a-z0-9_]*$/;
    var SQL_RESERVED = /^(all|and|any|array|as|asc|between|by|case|cast|check|column|create|cross|date|default|desc|distinct|drop|else|end|except|exists|false|from|full|group|having|in|inner|insert|interval|intersect|into|is|join|key|left|like|ilike|limit|natural|not|null|offset|on|or|order|outer|primary|references|right|select|set|table|then|time|timestamp|to|true|union|unique|update|user|using|value|values|when|where|with)$/i;

    /** A SQL identifier: bare when it can be, double-quoted otherwise. */
    function sqlName(name) {
        var s = String(name);
        return SQL_WORD.test(s) && !SQL_RESERVED.test(s) ? s : '"' + s.replace(/"/g, '""') + '"';
    }

    /** A GQL name (inside GRAPH_TABLE): GQL quotes with accents, never double quotes. */
    function gqlName(name) {
        var s = String(name);
        return /^[A-Za-z_][A-Za-z0-9_]*$/.test(s) ? s : "`" + s.replace(/`/g, "``") + "`";
    }

    /** A literal for a value read back from a result: the type it came with. */
    function literal(v) {
        if (v === null || v === undefined) return "NULL";
        if (typeof v === "boolean") return v ? "TRUE" : "FALSE";
        if (typeof v === "number" && isFinite(v)) return String(v);
        return "'" + String(v).replace(/'/g, "''") + "'";
    }

    function tableName(qualified) {
        return String(qualified)
            .split(".")
            .map(function (part) {
                return sqlName(unquote(part));
            })
            .join(".");
    }

    /**
     * Plain SQL that finds vertices of `label` whose display property contains
     * `text` (case ignored) or whose key is exactly `text`. Every property comes
     * back, under its property name, so the inspector has them without a second read.
     */
    function findSql(model, label, text) {
        var v = model.vertices[label];
        if (!v) throw new Error("The graph has no label " + label + ".");
        var t = String(text || "").trim();
        var displayCol = columnOf(v, v.display);
        var cols = v.props.map(function (p) {
            return sqlName(p.column) + (p.column === p.name ? "" : " AS " + sqlName(p.name));
        });
        var where = [];
        if (t) {
            where.push("CAST(" + sqlName(displayCol) + " AS VARCHAR) ILIKE " + literal("%" + t + "%"));
            if (v.keyColumns.length === 1 && v.keyColumns[0] !== displayCol) {
                where.push("CAST(" + sqlName(v.keyColumns[0]) + " AS VARCHAR) = " + literal(t));
            }
        }
        return (
            "SELECT " + (cols.length ? cols.join(", ") : "*") +
            "\nFROM " + tableName(v.table) +
            (where.length ? "\nWHERE " + where.join(" OR ") : "") +
            "\nORDER BY " + sqlName(displayCol) +
            "\nLIMIT " + FIND_LIMIT
        );
    }

    /** Plain SQL that reads one vertex of `label` by its key: a link's trail starts here. */
    function vertexSql(model, label, key) {
        var v = model.vertices[label];
        if (!v) throw new Error("The graph has no label " + label + ".");
        var cols = v.props.map(function (p) {
            return sqlName(p.column) + (p.column === p.name ? "" : " AS " + sqlName(p.name));
        });
        var where = v.keyColumns.map(function (col, i) {
            return sqlName(col) + " = " + literal(key[i]);
        });
        return "SELECT " + (cols.length ? cols.join(", ") : "*") + "\nFROM " + tableName(v.table) + "\nWHERE " + where.join(" AND ") + "\nLIMIT 1";
    }

    /**
     * What ELEMENT_ID(v) will return for this vertex once the engine has it
     * (gqlparser 0.0.6): each part prefixed by its length in bytes.
     */
    function elementId(model, vertex) {
        var v = model.vertices[vertex.label];
        if (!v) return "";
        var bytes = function (s) {
            return new TextEncoder().encode(s).length;
        };
        var out = bytes(v.element) + ":" + v.element + ":";
        vertex.key.forEach(function (k, i) {
            var s = String(k);
            out += i < vertex.key.length - 1 ? bytes(s) + ":" + s + ":" : s;
        });
        return out;
    }

    function columnOf(v, propName) {
        var p = v.props.filter(function (q) {
            return q.name === propName;
        })[0];
        return p ? p.column : v.keyColumns[0];
    }

    function keyPredicate(variable, v, key) {
        return v.keyProps
            .map(function (prop, i) {
                return variable + "." + gqlName(prop) + " = " + literal(key[i]);
            })
            .join(" AND ");
    }

    /**
     * GRAPH_TABLE that reads the neighbours of one vertex along one edge label
     * in one direction, every property of each. Ordered by key so pages are
     * stable: opts.limit rows from opts.offset, plus one more so the page knows
     * there are more without counting.
     */
    function expandSql(graph, model, vertex, edge, direction, opts) {
        opts = opts || {};
        var limit = opts.limit || EXPAND_STEP;
        var offset = opts.offset || 0;
        var v = model.vertices[vertex.label];
        var otherLabel = direction === "out" ? edge.destination : edge.source;
        var w = model.vertices[otherLabel];
        if (!v || !w) throw new Error("This graph has no " + (v ? otherLabel : vertex.label) + " label.");
        if (!v.traversable || !w.traversable) {
            throw new Error((v.traversable ? otherLabel : vertex.label) + "'s key isn't one of its properties, so it can't be followed.");
        }
        var start = "(v:" + gqlName(v.label) + " WHERE " + keyPredicate("v", v, vertex.key) + ")";
        var hop = direction === "out" ? "-[:" + gqlName(edge.label) + "]->" : "<-[:" + gqlName(edge.label) + "]-";
        var columns = w.props.map(function (p) {
            return "w." + gqlName(p.name) + " AS " + gqlName(p.name);
        });
        return (
            "SELECT *\nFROM GRAPH_TABLE (" + graph +
            "\n  MATCH " + start + hop + "(w:" + gqlName(w.label) + ")" +
            "\n  COLUMNS (" + columns.join(", ") + "))" +
            "\nORDER BY " + w.keyProps.map(sqlName).join(", ") +
            "\nLIMIT " + (limit + 1) + (offset ? " OFFSET " + offset : "")
        );
    }

    /**
     * One statement counting a vertex's edges per edge label and direction,
     * read from the edge tables themselves. Rows: {edge, direction, n}. An edge
     * whose references name a column the vertex doesn't expose is left out.
     */
    function degreeSql(model, vertex) {
        var v = model.vertices[vertex.label];
        var values = vertexValuesByColumn(v, vertex);
        var parts = [];
        edgesOf(model, vertex.label).forEach(function (x) {
            var e = x.edge;
            var keys = x.direction === "out" ? e.sourceKey : e.destinationKey;
            var refs = x.direction === "out" ? e.sourceRefs : e.destinationRefs;
            var preds = [];
            for (var i = 0; i < keys.length; i++) {
                var ref = String(refs[i] || "").toLowerCase();
                if (!(ref in values)) return;
                preds.push(sqlName(keys[i]) + " = " + literal(values[ref]));
            }
            if (!preds.length) return;
            parts.push(
                "SELECT " + literal(e.label) + " AS edge, " + literal(x.direction) + " AS direction, COUNT(*) AS n FROM " +
                    tableName(e.table) + " WHERE " + preds.join(" AND "),
            );
        });
        return parts.length ? parts.join("\nUNION ALL\n") : null;
    }

    function vertexValuesByColumn(v, vertex) {
        var out = {};
        v.props.forEach(function (p) {
            if (vertex.props && p.name in vertex.props) out[p.column.toLowerCase()] = vertex.props[p.name];
        });
        v.keyColumns.forEach(function (col, i) {
            out[col.toLowerCase()] = vertex.key[i];
        });
        return out;
    }

    // ---------------------------------------------------------------- OData

    // Traverse reads through OData, not SQL jobs: each step is one or two GETs
    // that answer at once, with nothing to poll, and public graphs can be
    // walked signed out. The SQL builders above stay: they are what each step
    // means, and Open as SQL hands that statement to the editor.
    //
    // A request is {path, params}: `path` is ws/coll/table under the OData
    // base, `params` the system query options. odataUrl joins them.

    var ODATA_CHUNK = 100; // keys per `in (...)`, to keep URLs short

    function odataPath(qualified) {
        return String(qualified)
            .split(".")
            .map(function (part) {
                return encodeURIComponent(unquote(part));
            })
            .join("/");
    }

    function odataLiteral(v) {
        if (v === null || v === undefined) return "null";
        if (typeof v === "boolean") return v ? "true" : "false";
        if (typeof v === "number" && isFinite(v)) return String(v);
        return "'" + String(v).replace(/'/g, "''") + "'";
    }

    /** base + path + query, with %20 for spaces (not "+") and the $ options kept readable. */
    function odataUrl(base, req) {
        var q = Object.keys(req.params || {})
            .map(function (k) {
                return k + "=" + encodeURIComponent(String(req.params[k])).replace(/%2C/g, ",").replace(/%24/g, "$");
            })
            .join("&");
        return String(base).replace(/\/$/, "") + "/" + req.path + (q ? "?" + q : "");
    }

    function selectOf(v) {
        return v.props
            .map(function (p) {
                return p.column;
            })
            .join(",");
    }

    /** An OData record as a row keyed by property name, as SQL with AS would return it. */
    function rowFromRecord(v, rec) {
        var lower = {};
        Object.keys(rec || {}).forEach(function (k) {
            lower[k.toLowerCase()] = rec[k];
        });
        var row = {};
        v.props.forEach(function (p) {
            var val = p.column in (rec || {}) ? rec[p.column] : lower[p.column.toLowerCase()];
            row[p.name] = val === undefined ? null : val;
        });
        return row;
    }

    function keyFilter(columns, keys) {
        if (columns.length === 1) {
            if (keys.length === 1) return columns[0] + " eq " + odataLiteral(keys[0][0]);
            return (
                columns[0] + " in (" +
                keys
                    .map(function (k) {
                        return odataLiteral(k[0]);
                    })
                    .join(",") + ")"
            );
        }
        return keys
            .map(function (k) {
                return (
                    "(" +
                    columns
                        .map(function (c, i) {
                            return c + " eq " + odataLiteral(k[i]);
                        })
                        .join(" and ") + ")"
                );
            })
            .join(" or ");
    }

    /**
     * Find: display property contains `text` (case ignored) or the key is
     * exactly `text`. opts.keyMatch false leaves the key out, for a key column
     * that isn't text (the service refuses comparing it to a string).
     */
    function odataFind(model, label, text, opts) {
        var v = model.vertices[label];
        if (!v) throw new Error("The graph has no label " + label + ".");
        var t = String(text || "").trim();
        var displayCol = columnOf(v, v.display);
        var where = [];
        if (t) {
            where.push("contains(tolower(" + displayCol + ")," + odataLiteral(t.toLowerCase()) + ")");
            if ((!opts || opts.keyMatch !== false) && v.keyColumns.length === 1 && v.keyColumns[0] !== displayCol) {
                where.push(v.keyColumns[0] + " eq " + odataLiteral(t));
            }
        }
        var params = { $select: selectOf(v), $orderby: displayCol, $top: FIND_LIMIT };
        if (where.length) params.$filter = where.join(" or ");
        return { path: odataPath(v.table), params: params };
    }

    /** The vertices of `label` with these keys, ODATA_CHUNK keys a request. */
    function odataVertices(model, label, keys) {
        var v = model.vertices[label];
        if (!v) throw new Error("The graph has no label " + label + ".");
        var out = [];
        for (var i = 0; i < keys.length; i += ODATA_CHUNK) {
            var chunk = keys.slice(i, i + ODATA_CHUNK);
            out.push({ path: odataPath(v.table), params: { $select: selectOf(v), $filter: keyFilter(v.keyColumns, chunk), $top: chunk.length } });
        }
        return out;
    }

    // The filter on an edge table that pins one end to `vertex`, or null when
    // the edge references a column the vertex doesn't carry.
    function edgeEndFilter(model, vertex, edge, direction) {
        var v = model.vertices[vertex.label];
        var values = vertexValuesByColumn(v, vertex);
        var keys = direction === "out" ? edge.sourceKey : edge.destinationKey;
        var refs = direction === "out" ? edge.sourceRefs : edge.destinationRefs;
        var preds = [];
        for (var i = 0; i < keys.length; i++) {
            var ref = String(refs[i] || "").toLowerCase();
            if (!(ref in values)) return null;
            preds.push(keys[i] + " eq " + odataLiteral(values[ref]));
        }
        return preds.length ? preds.join(" and ") : null;
    }

    // The edge table's columns that hold the far vertex's key, in the order of
    // that vertex's key columns; null when the references don't cover its key.
    function farKeyColumns(model, edge, direction) {
        var w = model.vertices[direction === "out" ? edge.destination : edge.source];
        var keys = direction === "out" ? edge.destinationKey : edge.sourceKey;
        var refs = (direction === "out" ? edge.destinationRefs : edge.sourceRefs).map(function (r) {
            return String(r).toLowerCase();
        });
        var cols = w.keyColumns.map(function (kc) {
            var i = refs.indexOf(kc.toLowerCase());
            return i < 0 ? null : keys[i];
        });
        return cols.every(Boolean) ? cols : null;
    }

    /**
     * Counting a vertex's neighbours: one `$count` request per edge label and
     * direction, sent together. [{edge, direction, path, params}]
     */
    function odataDegrees(model, vertex) {
        var out = [];
        edgesOf(model, vertex.label).forEach(function (x) {
            var f = edgeEndFilter(model, vertex, x.edge, x.direction);
            if (!f) return;
            out.push({ edge: x.edge.label, direction: x.direction, path: odataPath(x.edge.table), params: { $filter: f, $count: "true", $top: 0 } });
        });
        return out;
    }

    /**
     * One page of a vertex's neighbours' keys along an edge, from the edge
     * table, in key order: opts.limit from opts.offset, plus one to tell
     * whether there are more. Read the vertices with odataVertices and
     * edgePageKeys. Throws when the edge can't be followed this way.
     */
    function odataEdgePage(model, vertex, edge, direction, opts) {
        opts = opts || {};
        var limit = opts.limit || EXPAND_STEP;
        var f = edgeEndFilter(model, vertex, edge, direction);
        var far = farKeyColumns(model, edge, direction);
        if (!f || !far) throw new Error(edge.label + " joins on columns the vertices don't expose, so it can't be followed.");
        var params = { $select: far.join(","), $filter: f, $orderby: far.join(","), $top: limit + 1 };
        if (opts.offset) params.$skip = opts.offset;
        return { path: odataPath(edge.table), params: params };
    }

    /** The far keys an edge page returned, in order, each once. */
    function edgePageKeys(model, edge, direction, records) {
        var far = farKeyColumns(model, edge, direction);
        var seen = {};
        var out = [];
        (records || []).forEach(function (rec) {
            var lower = {};
            Object.keys(rec).forEach(function (k) {
                lower[k.toLowerCase()] = rec[k];
            });
            var key = far.map(function (c) {
                return c in rec ? rec[c] : lower[c.toLowerCase()];
            });
            var t = keyText(key);
            if (seen[t]) return;
            seen[t] = true;
            out.push(key);
        });
        return out;
    }

    /** Vertex rows (by property name) put in the order of `keys`; keys with no vertex are dropped. */
    function rowsInKeyOrder(model, label, keys, records) {
        var v = model.vertices[label];
        var byKey = {};
        (records || []).forEach(function (rec) {
            var row = rowFromRecord(v, rec);
            byKey[keyText(vertexFromRow(model, label, row).key)] = row;
        });
        var out = [];
        keys.forEach(function (k) {
            var row = byKey[keyText(k)];
            if (row) out.push(row);
        });
        return out;
    }

    // ---------------------------------------------------------------- the graph

    function vertexId(label, key) {
        return label + "\u0001" + JSON.stringify(key);
    }

    /** A key as one string, for sets of keys. */
    function keyText(key) {
        return JSON.stringify(key);
    }

    /** A vertex object from a result row of `label` (properties by property name). */
    function vertexFromRow(model, label, row) {
        var v = model.vertices[label];
        var key = v.keyProps.map(function (p) {
            return row[p];
        });
        var shown = v.display && row[v.display] !== null && row[v.display] !== undefined ? row[v.display] : key.join(" · ");
        return { id: vertexId(label, key), label: label, key: key, name: String(shown), props: row };
    }

    function createGraph() {
        return { vertices: new Map(), edges: new Map(), dropped: 0 };
    }

    /** Adds a vertex; returns the one kept (an existing one is updated with any new properties). */
    function addVertex(g, vertex) {
        var have = g.vertices.get(vertex.id);
        if (have) {
            Object.keys(vertex.props || {}).forEach(function (k) {
                if (!(k in have.props)) have.props[k] = vertex.props[k];
            });
            return have;
        }
        if (g.vertices.size >= MAX_VERTICES) {
            g.dropped++;
            return null;
        }
        g.vertices.set(vertex.id, vertex);
        return vertex;
    }

    function addEdge(g, label, fromId, toId, step) {
        var id = label + "\u0001" + fromId + "\u0001" + toId;
        if (!g.edges.has(id)) g.edges.set(id, { id: id, label: label, from: fromId, to: toId, step: step === undefined ? null : step });
        return g.edges.get(id);
    }

    /**
     * Merges the rows an expansion returned. opts: {limit, step, pick, more}. With
     * `pick` (a list of keys) only those rows are kept; otherwise the first
     * `limit`. A vertex new to the drawing remembers the step that added it and
     * the vertex it was reached from. Returns {added, more, ids}: how many
     * vertices are new, whether the edge has more past this page, and every
     * neighbour this step reached (new or not).
     */
    function mergeExpansion(g, model, vertex, edge, direction, rows, opts) {
        opts = opts || {};
        var limit = opts.limit || EXPAND_STEP;
        var otherLabel = direction === "out" ? edge.destination : edge.source;
        var picked = null;
        if (opts.pick) {
            picked = {};
            opts.pick.forEach(function (k) {
                picked[keyText(k)] = true;
            });
        }
        var more = opts.more !== undefined ? !!opts.more : !picked && rows.length > limit;
        var take = picked ? rows : rows.slice(0, limit);
        var added = 0;
        var ids = [];
        take.forEach(function (row) {
            var w = vertexFromRow(model, otherLabel, row);
            if (picked && !picked[keyText(w.key)]) return;
            var isNew = !g.vertices.has(w.id);
            if (isNew) {
                w.step = opts.step === undefined ? null : opts.step;
                w.parent = vertex.id;
                w.via = { edge: edge.label, dir: direction };
            }
            var kept = addVertex(g, w);
            if (!kept) return;
            if (isNew) added++;
            ids.push(kept.id);
            if (direction === "out") addEdge(g, edge.label, vertex.id, kept.id, opts.step);
            else addEdge(g, edge.label, kept.id, vertex.id, opts.step);
        });
        return { added: added, more: more, ids: ids };
    }

    /**
     * What to draw: the vertices and links, with links stored both ways merged
     * into one two-headed link (a border is stored from each side).
     */
    function drawable(g, hiddenLabels) {
        hiddenLabels = hiddenLabels || {};
        var vertices = [];
        g.vertices.forEach(function (v) {
            if (!hiddenLabels[v.label]) vertices.push(v);
        });
        var shown = {};
        vertices.forEach(function (v) {
            shown[v.id] = true;
        });
        var links = [];
        var seen = {};
        g.edges.forEach(function (e) {
            if (!shown[e.from] || !shown[e.to]) return;
            var back = e.label + "\u0001" + e.to + "\u0001" + e.from;
            if (seen[back]) {
                seen[back].both = true;
                return;
            }
            var link = { id: e.id, label: e.label, from: e.from, to: e.to, both: false };
            seen[e.id] = link;
            links.push(link);
        });
        return { vertices: vertices, links: links };
    }

    // ---------------------------------------------------------------- the trail

    /**
     * The steps that rebuild a view, for the URL. A step is
     *   {find: label, key: [...]}                          a vertex added by search
     *   {expand: label, key: [...], edge: E, dir: "out"|"in", n, at, pick}
     * where n is how many it added (default 25), at the offset of that page,
     * and pick the keys chosen by hand instead of a page.
     * Encoded as base64url JSON so a link carries it whole.
     */
    function encodeTrail(steps) {
        var json = JSON.stringify(steps || []);
        var bytes = new TextEncoder().encode(json);
        var bin = "";
        bytes.forEach(function (b) {
            bin += String.fromCharCode(b);
        });
        return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    }

    function decodeTrail(text) {
        if (!text) return [];
        try {
            var b64 = String(text).replace(/-/g, "+").replace(/_/g, "/");
            while (b64.length % 4) b64 += "=";
            var bin = atob(b64);
            var bytes = new Uint8Array(bin.length);
            for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
            var steps = JSON.parse(new TextDecoder().decode(bytes));
            return Array.isArray(steps)
                ? steps.filter(function (s) {
                      if (!s || !Array.isArray(s.key)) return false;
                      if (typeof s.find === "string") return true;
                      if (typeof s.expand !== "string" || typeof s.edge !== "string" || (s.dir !== "out" && s.dir !== "in")) return false;
                      if (s.n !== undefined && !(s.n > 0 && s.n <= PICK_CAP)) return false;
                      if (s.at !== undefined && !(s.at >= 0)) return false;
                      return s.pick === undefined || (Array.isArray(s.pick) && s.pick.every(Array.isArray));
                  })
                : [];
        } catch (e) {
            return [];
        }
    }

    // ---------------------------------------------------------------- words

    /** "ThreatGroup", 3 -> "threat groups"; 1 -> "threat group". */
    function labelNoun(label, n) {
        var words = String(label)
            .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
            .replace(/[_-]+/g, " ")
            .toLowerCase()
            .split(" ");
        if (n !== 1) {
            var last = words[words.length - 1];
            if (/[^aeiou]y$/.test(last)) last = last.slice(0, -1) + "ies";
            else if (/(s|x|z|ch|sh)$/.test(last)) last += "es";
            else last += "s";
            words[words.length - 1] = last;
        }
        return words.join(" ");
    }

    /**
     * The short id a vertex is known by, when the graph has one: the key, when
     * it is a single property that isn't also the name shown (attack_id T1036.005
     * for a technique named "Masquerading"). Returns the property name or null.
     */
    function humanIdProp(model, label) {
        var v = model.vertices[label];
        if (!v || v.keyProps.length !== 1 || !v.keyProps[0]) return null;
        return v.keyProps[0] === v.display ? null : v.keyProps[0];
    }

    // ---------------------------------------------------------------- label styles

    var SLOTS = 5; // label colours; a sixth label is grey with a shape (spec §3.5)
    var SHAPES = ["square", "diamond", "triangle", "triangle-down"];

    /**
     * The order labels take colour slots in, kept per graph so a label keeps its
     * colour across visits. `stored` is the order kept so far; labels new to it
     * are appended, the one with most vertices on the canvas first.
     */
    function labelOrder(stored, counts) {
        var order = (stored || []).slice();
        var fresh = Object.keys(counts || {})
            .filter(function (l) {
                return counts[l] > 0 && order.indexOf(l) < 0;
            })
            .sort(function (a, b) {
                return counts[b] - counts[a] || (a < b ? -1 : a > b ? 1 : 0);
            });
        return order.concat(fresh);
    }

    /** {slot: 0..4 or -1 (grey), shape} for a label in an order. */
    function labelStyle(order, label) {
        var i = (order || []).indexOf(label);
        if (i < 0) return { slot: -1, shape: "circle" };
        if (i < SLOTS) return { slot: i, shape: "circle" };
        return { slot: -1, shape: SHAPES[(i - SLOTS) % SHAPES.length] };
    }

    // ---------------------------------------------------------------- layouts

    // vertices: [{id, parent, step, name}] -> {children, roots}, children ordered
    // by the step that added them, then by name.
    function forest(vertices) {
        var byId = {};
        vertices.forEach(function (v) {
            byId[v.id] = v;
        });
        var children = {};
        var roots = [];
        vertices.forEach(function (v) {
            if (v.parent && byId[v.parent] && v.parent !== v.id) (children[v.parent] = children[v.parent] || []).push(v);
            else roots.push(v);
        });
        var cmp = function (a, b) {
            var sa = a.step === null || a.step === undefined ? -1 : a.step;
            var sb = b.step === null || b.step === undefined ? -1 : b.step;
            if (sa !== sb) return sa - sb;
            var na = String(a.name || "").toLowerCase();
            var nb = String(b.name || "").toLowerCase();
            return na < nb ? -1 : na > nb ? 1 : 0;
        };
        Object.keys(children).forEach(function (k) {
            children[k].sort(cmp);
        });
        roots.sort(cmp);
        return { children: children, roots: roots };
    }

    var GAP = 0.6; // radians left open in a ring where the path enters and leaves

    // Angles around a ring for m items, skipping a gap where the path continues
    // (to the right, angle 0) and where it came in (from the left, angle pi).
    function ringAngles(m, gapRight, gapLeft) {
        var h = GAP / 2;
        var arcs;
        if (gapRight && gapLeft) arcs = [[h, Math.PI - h], [Math.PI + h, 2 * Math.PI - h]];
        else if (gapRight) arcs = [[h, 2 * Math.PI - h]];
        else if (gapLeft) arcs = [[Math.PI + h, 3 * Math.PI - h]];
        else arcs = [[-Math.PI / 2, (3 * Math.PI) / 2]];
        var total = arcs.reduce(function (n, a) {
            return n + a[1] - a[0];
        }, 0);
        var out = [];
        for (var i = 0; i < m; i++) {
            var t = ((i + 0.5) / m) * total;
            for (var j = 0; j < arcs.length; j++) {
                var len = arcs[j][1] - arcs[j][0];
                if (t <= len || j === arcs.length - 1) {
                    out.push(arcs[j][0] + Math.min(t, len));
                    break;
                }
                t -= len;
            }
        }
        return out;
    }

    function ringRadius(m) {
        if (m <= 0) return 0;
        return Math.max(80, (m * 17) / (2 * Math.PI - GAP));
    }

    /**
     * Spec §3.1 "by step". The first vertex of the walk sits at the origin; each
     * vertex's neighbours make a ring round it; a neighbour the walk continues
     * from is pulled out of the ring to the right, so the path reads left to
     * right. A ring past RING_MAX shows RING_MAX - 1 and one "+N more" group
     * (opts.promoted keeps chosen ones out of the group).
     * Returns {pos: {id: [x, y]}, angle: {id: radians from its parent},
     * groups: [{id, parent, ids, x, y}], hidden: {id: true}}.
     */
    function layoutByStep(vertices, opts) {
        opts = opts || {};
        var promoted = opts.promoted || {};
        var f = forest(vertices);
        var pos = {};
        var angle = {};
        var groups = [];
        var hidden = {};
        var info = {};

        function measure(v) {
            var kids = f.children[v.id] || [];
            var conts = kids.filter(function (k) {
                return (f.children[k.id] || []).length > 0;
            });
            var leaves = kids.filter(function (k) {
                return conts.indexOf(k) < 0;
            });
            var shown = leaves;
            var rest = [];
            if (leaves.length > RING_MAX) {
                var keep = leaves.filter(function (k) {
                    return promoted[k.id];
                });
                var others = leaves.filter(function (k) {
                    return !promoted[k.id];
                });
                var room = Math.max(0, RING_MAX - 1 - keep.length);
                shown = others.slice(0, room).concat(keep);
                rest = others.slice(room);
            }
            var slots = shown.length + (rest.length ? 1 : 0);
            var r = ringRadius(slots);
            conts.forEach(measure);
            var stack = conts.reduce(function (n, c) {
                return n + 2 * info[c.id].vext;
            }, 0) + 50 * Math.max(0, conts.length - 1);
            info[v.id] = { conts: conts, shown: shown, rest: rest, r: r, vext: Math.max(r + 30, stack / 2, 40) };
        }

        function place(v, x, y, isRoot) {
            pos[v.id] = [x, y];
            var it = info[v.id];
            var slots = it.shown.length + (it.rest.length ? 1 : 0);
            var angles = ringAngles(slots, it.conts.length > 0, !isRoot);
            it.shown.forEach(function (k, i) {
                pos[k.id] = [x + Math.cos(angles[i]) * it.r, y + Math.sin(angles[i]) * it.r];
                angle[k.id] = angles[i];
            });
            if (it.rest.length) {
                var a = angles[slots - 1];
                var g = { id: "group:" + v.id, parent: v.id, ids: it.rest.map(function (k) { return k.id; }), x: x + Math.cos(a) * it.r, y: y + Math.sin(a) * it.r, angle: a };
                groups.push(g);
                it.rest.forEach(function (k) {
                    hidden[k.id] = true;
                    pos[k.id] = [g.x, g.y];
                });
            }
            if (!it.conts.length) return;
            var maxR = it.conts.reduce(function (n, c) {
                return Math.max(n, info[c.id].r);
            }, 0);
            var dx = Math.max(it.r + maxR + 90, 170);
            var total = it.conts.reduce(function (n, c) {
                return n + 2 * info[c.id].vext;
            }, 0) + 50 * (it.conts.length - 1);
            var cy = y - total / 2;
            it.conts.forEach(function (c) {
                var h = info[c.id].vext;
                angle[c.id] = Math.atan2(cy + h - y, dx);
                place(c, x + dx, cy + h, false);
                cy += 2 * h + 50;
            });
        }

        var y0 = 0;
        f.roots.forEach(function (root) {
            measure(root);
            place(root, 0, y0, true);
            y0 += 2 * info[root.id].vext + 140;
        });
        return { pos: pos, angle: angle, groups: groups, hidden: hidden };
    }

    /** Spec §3.1 "Hierarchy": each depth of the walk is a column, read left to right. */
    function layoutHierarchy(vertices) {
        var f = forest(vertices);
        var pos = {};
        var row = 0;
        var COL = 250;
        var ROW = 26;
        function place(v, depth) {
            var kids = f.children[v.id] || [];
            if (!kids.length) {
                pos[v.id] = [depth * COL, row * ROW];
                row++;
                return pos[v.id][1];
            }
            var ys = kids.map(function (k) {
                return place(k, depth + 1);
            });
            var y = (ys[0] + ys[ys.length - 1]) / 2;
            pos[v.id] = [depth * COL, y];
            return y;
        }
        f.roots.forEach(function (r) {
            place(r, 0);
            row += 2;
        });
        return { pos: pos, angle: {}, groups: [], hidden: {} };
    }

    /**
     * Spec §3.1 "Force", for seeing clusters: a plain spring simulation started
     * from `init` positions, run to rest before drawing. Pinned vertices stay put.
     */
    function layoutForce(vertices, links, init, pinned, iterations) {
        pinned = pinned || {};
        var n = vertices.length;
        var idx = {};
        var x = new Float64Array(n);
        var y = new Float64Array(n);
        vertices.forEach(function (v, i) {
            idx[v.id] = i;
            var p = pinned[v.id] || (init && init[v.id]) || [Math.cos(i) * 50 * Math.sqrt(i + 1), Math.sin(i) * 50 * Math.sqrt(i + 1)];
            x[i] = p[0];
            y[i] = p[1];
        });
        var springs = [];
        links.forEach(function (l) {
            if (l.from in idx && l.to in idx && l.from !== l.to) springs.push([idx[l.from], idx[l.to]]);
        });
        var iters = iterations || 160;
        for (var it = 0; it < iters; it++) {
            var cool = 1 - it / iters;
            var fx = new Float64Array(n);
            var fy = new Float64Array(n);
            for (var i = 0; i < n; i++) {
                for (var j = i + 1; j < n; j++) {
                    var dx = x[i] - x[j];
                    var dy = y[i] - y[j];
                    var d2 = dx * dx + dy * dy + 0.01;
                    if (d2 > 160000) continue;
                    var f = 1800 / d2;
                    var d = Math.sqrt(d2);
                    fx[i] += (dx / d) * f;
                    fy[i] += (dy / d) * f;
                    fx[j] -= (dx / d) * f;
                    fy[j] -= (dy / d) * f;
                }
            }
            springs.forEach(function (s) {
                var dx = x[s[1]] - x[s[0]];
                var dy = y[s[1]] - y[s[0]];
                var d = Math.sqrt(dx * dx + dy * dy) || 0.01;
                var f = (d - 90) * 0.06;
                fx[s[0]] += (dx / d) * f;
                fy[s[0]] += (dy / d) * f;
                fx[s[1]] -= (dx / d) * f;
                fy[s[1]] -= (dy / d) * f;
            });
            for (var k = 0; k < n; k++) {
                if (pinned[vertices[k].id]) continue;
                fx[k] -= x[k] * 0.004;
                fy[k] -= y[k] * 0.004;
                var m = Math.sqrt(fx[k] * fx[k] + fy[k] * fy[k]);
                var cap = 18 * cool + 1;
                if (m > cap) {
                    fx[k] *= cap / m;
                    fy[k] *= cap / m;
                }
                x[k] += fx[k];
                y[k] += fy[k];
            }
        }
        var pos = {};
        vertices.forEach(function (v, i) {
            pos[v.id] = [x[i], y[i]];
        });
        return { pos: pos, angle: {}, groups: [], hidden: {} };
    }

    // ---------------------------------------------------------------- names

    var NAME_CHARS = 24; // a line of a name, before it wraps

    /** A name as at most two lines (or all it needs, with full). */
    function nameLines(text, full) {
        var s = String(text);
        if (s.length <= NAME_CHARS) return [s];
        var words = s.split(" ");
        // Two even lines when they fit, the longer one first.
        var best = null;
        for (var b = 1; b < words.length; b++) {
            var l1 = words.slice(0, b).join(" ");
            var l2 = words.slice(b).join(" ");
            var worst = Math.max(l1.length, l2.length);
            if (worst <= NAME_CHARS + 2 && (!best || worst <= best.worst)) best = { worst: worst, lines: [l1, l2] };
        }
        if (best) return best.lines;
        var lines = [];
        var line = "";
        words.forEach(function (w) {
            if (!line) line = w;
            else if ((line + " " + w).length <= NAME_CHARS) line += " " + w;
            else {
                lines.push(line);
                line = w;
            }
        });
        if (line) lines.push(line);
        lines = lines.reduce(function (out, l) {
            while (l.length > NAME_CHARS + 6) {
                out.push(l.slice(0, NAME_CHARS));
                l = l.slice(NAME_CHARS);
            }
            out.push(l);
            return out;
        }, []);
        if (full || lines.length <= 2) return lines;
        var second = lines.slice(1).join(" ");
        return [lines[0], second.length > NAME_CHARS ? second.slice(0, NAME_CHARS - 1).replace(/\s+$/, "") + "…" : second];
    }

    function nameBox(item, lines, px, py, ax, ay) {
        var cw = item.size * (item.weight >= 600 ? 0.6 : 0.55);
        var w = lines.reduce(function (n, l) {
            return Math.max(n, l.length * cw);
        }, 0);
        var lh = item.size * 1.25;
        var h = lines.length * lh;
        var x0 = ax === "start" ? px : ax === "end" ? px - w : px - w / 2;
        var y0 = ay === "top" ? py : ay === "bottom" ? py - h : py - h / 2;
        return { x: x0, y: y0, w: w, h: h, lh: lh };
    }

    function overlaps(a, b, pad) {
        return a.x < b.x + b.w + pad && b.x < a.x + a.w + pad && a.y < b.y + b.h + pad && b.y < a.y + a.h + pad;
    }

    /**
     * Where each name goes, greedily, in screen coordinates (spec §3.3).
     * items, most important first: {id, x, y, r, text, size, weight, always,
     * full, angle}. An item marked `always` is placed even if it must overlap;
     * the rest are skipped when every spot is taken. Obstacles are the drawn
     * dots ({x, y, r}). Returns {placed: {id: {box, lines, anchor}}, skipped}.
     */
    function placeNames(items, obstacles, opts) {
        opts = opts || {};
        var pad = opts.pad === undefined ? 4 : opts.pad;
        var boxes = [];
        var placed = {};
        var skipped = 0;
        var dots = (obstacles || []).map(function (o) {
            return { id: o.id, b: { x: o.x - o.r - 1, y: o.y - o.r - 1, w: 2 * o.r + 2, h: 2 * o.r + 2 } };
        });
        items.forEach(function (it) {
            var lines = nameLines(it.text, it.full);
            var gap = it.r + 5;
            var cands = [];
            if (typeof it.angle === "number") {
                var c = Math.cos(it.angle);
                var sn = Math.sin(it.angle);
                cands.push([it.x + c * gap, it.y + sn * gap, c > 0.35 ? "start" : c < -0.35 ? "end" : "middle", sn > 0.35 ? "top" : sn < -0.35 ? "bottom" : "middle"]);
            }
            cands.push([it.x + gap, it.y, "start", "middle"]);
            cands.push([it.x, it.y + gap, "middle", "top"]);
            cands.push([it.x - gap, it.y, "end", "middle"]);
            cands.push([it.x, it.y - gap, "middle", "bottom"]);
            var chosen = null;
            for (var i = 0; i < cands.length && !chosen; i++) {
                var b = nameBox(it, lines, cands[i][0], cands[i][1], cands[i][2], cands[i][3]);
                if (opts.width && !it.always && (b.x < 0 || b.y < 0 || b.x + b.w > opts.width || b.y + b.h > opts.height)) continue;
                var clash = boxes.some(function (o) {
                    return overlaps(b, o, pad);
                }) || dots.some(function (d) {
                    return d.id !== it.id && overlaps(b, d.b, 0);
                });
                if (!clash) chosen = { box: b, lines: lines, anchor: cands[i][2] };
            }
            if (!chosen && it.always) {
                var c0 = cands[0];
                chosen = { box: nameBox(it, lines, c0[0], c0[1], c0[2], c0[3]), lines: lines, anchor: c0[2] };
            }
            if (chosen) {
                placed[it.id] = chosen;
                boxes.push(chosen.box);
            } else skipped++;
        });
        return { placed: placed, skipped: skipped };
    }

        global.OpteryxTraverse = {
        FIND_LIMIT: FIND_LIMIT,
        EXPAND_STEP: EXPAND_STEP,
        CONFIRM_ALL: CONFIRM_ALL,
        PICK_CAP: PICK_CAP,
        RING_MAX: RING_MAX,
        SLOTS: SLOTS,
        keyText: keyText,
        labelNoun: labelNoun,
        humanIdProp: humanIdProp,
        labelOrder: labelOrder,
        labelStyle: labelStyle,
        forest: forest,
        ringAngles: ringAngles,
        layoutByStep: layoutByStep,
        layoutHierarchy: layoutHierarchy,
        layoutForce: layoutForce,
        nameLines: nameLines,
        placeNames: placeNames,
        MAX_VERTICES: MAX_VERTICES,
        parseProperties: parseProperties,
        parseStructure: parseStructure,
        edgesOf: edgesOf,
        sqlName: sqlName,
        gqlName: gqlName,
        literal: literal,
        findSql: findSql,
        vertexSql: vertexSql,
        elementId: elementId,
        expandSql: expandSql,
        degreeSql: degreeSql,
        odataUrl: odataUrl,
        odataFind: odataFind,
        odataVertices: odataVertices,
        odataDegrees: odataDegrees,
        odataEdgePage: odataEdgePage,
        edgePageKeys: edgePageKeys,
        rowFromRecord: rowFromRecord,
        rowsInKeyOrder: rowsInKeyOrder,
        vertexId: vertexId,
        vertexFromRow: vertexFromRow,
        createGraph: createGraph,
        addVertex: addVertex,
        addEdge: addEdge,
        mergeExpansion: mergeExpansion,
        drawable: drawable,
        encodeTrail: encodeTrail,
        decodeTrail: decodeTrail,
    };
})(window);
