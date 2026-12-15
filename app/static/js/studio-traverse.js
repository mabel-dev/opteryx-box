/* studio-traverse.js — Traverse (static/studio/traverse.html).
 *
 * Walk a property graph from one vertex, one relationship at a time. Opened
 * from a graph row's menu in the dataset tree as
 * /studio/traverse.html?graph=ws.coll.name. Release spec:
 * TRAVERSE-DESIGN-SPEC.md; design record: GRAPH-RESULTS-DESIGN.md (phase 3).
 *
 * How a visit works:
 *   1. The graph's name reads as its structure (OData): labels, element
 *      tables, keys, properties and how edges join.
 *   2. Every read after that is OData too, on the element tables: no SQL job
 *      runs, nothing is polled, and public graphs can be walked signed out.
 *      Find filters one label's table; choosing a vertex starts a walk.
 *      Selecting a vertex counts its neighbours ($count on each edge table,
 *      sent together); Add reads 25 far keys from the edge table in key order
 *      ($orderby/$top/$skip, so "Add 25 more" is the next page), then those
 *      vertices (`in (...)`). Each step's SQL equivalent (GRAPH_TABLE) is kept
 *      for the footer and Open as SQL.
 *   3. The walk is a list of steps, and it is the link (?trail=). The canvas
 *      is always the result of steps 1..current: clicking an earlier step
 *      rewinds (later steps wait as redo until a new step replaces them).
 *      Every read is cached for the visit, so rewinding is free.
 *   4. The drawing is SVG, laid out here (traverse-graph.js): "by step" puts
 *      each expansion in a ring round the vertex it came from, with the walk
 *      itself reading left to right.
 *
 * Nothing here writes Studio history: Open as SQL hands the last statement to
 * the editor.
 */
(function () {
    "use strict";

    var T = window.OpteryxTraverse;
    var CFG = window.OPTERYX_CONFIG || {};
    var ODATA_BASE = CFG.ODATA_BASE_URL || "https://odata.opteryx.app/api/v4";
    var PARAMS = new URLSearchParams(window.location.search);
    var IS_DEV = PARAMS.get("dev") === "1";
    var SVGNS = "http://www.w3.org/2000/svg";
    var REDUCED = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    var NAMES_OFF_AT = 400; // past this many drawn vertices, names switch off (spec §8)

    // Per-graph settings the graph's metadata doesn't hold yet (spec §12 Q2,
    // §8 empty start): the label Find opens on, the order labels take colours
    // in, and a few vertices to start from. Anything not listed falls back to
    // the defaults: last label used, colours by first appearance, no examples.
    var HINTS = {
        "public.security.threat_graph": {
            label: "ThreatGroup",
            colours: ["Technique", "Software", "ThreatGroup", "Mitigation", "Campaign"],
            examples: [
                { label: "ThreatGroup", key: ["G0007"], name: "APT28" },
                { label: "ThreatGroup", key: ["G0032"], name: "Lazarus Group" },
                { label: "Software", key: ["S0154"], name: "Cobalt Strike" },
                { label: "Technique", key: ["T1566"], name: "Phishing" },
            ],
        },
        "public.geopolitics.borders": {
            label: "Country",
            examples: [
                { label: "Country", key: ["DEU"], name: "Germany" },
                { label: "Country", key: ["FRA"], name: "France" },
                { label: "Country", key: ["CHN"], name: "China" },
                { label: "Country", key: ["BRA"], name: "Brazil" },
            ],
        },
    };

    var $ = function (id) {
        return document.getElementById(id);
    };

    // ------------------------------------------------------------------ plumbing

    function toLogin() {
        if (IS_DEV) return;
        try {
            if (window.OpteryxReturnTo) window.OpteryxReturnTo.remember(window.location.pathname + window.location.search);
        } catch (e) {
            /* ignore */
        }
        window.location.href = "/login.html";
    }

    function token() {
        try {
            return TokenManager.getInstance().getAccessToken() || "";
        } catch (e) {
            return "";
        }
    }

    function authFetch(url, opts) {
        var headers = Object.assign({}, (opts && opts.headers) || {});
        var t = token();
        if (t) headers.Authorization = "Bearer " + t;
        return fetch(url, Object.assign({}, opts || {}, { headers: headers }));
    }

    function esc(s) {
        return String(s).replace(/[&<>"']/g, function (c) {
            return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
        });
    }
    function fmtN(n) {
        return Number(n).toLocaleString("en-GB");
    }
    function plural(n, one, many) {
        return fmtN(n) + " " + (n === 1 ? one : many || one + "s");
    }
    function store(key, value) {
        try {
            if (value === undefined) return localStorage.getItem(key);
            localStorage.setItem(key, value);
        } catch (e) {
            /* storage blocked */
        }
        return null;
    }

    var PENDING = 0;
    function track(p) {
        PENDING++;
        $("progress").classList.add("on");
        var done = function () {
            PENDING = Math.max(0, PENDING - 1);
            if (!PENDING) $("progress").classList.remove("on");
        };
        p.then(done, done);
        return p;
    }

    // One line under the header (spec §8): errors, and the odd notice. The
    // canvas keeps its last good state.
    function showBanner(err, info) {
        var msg = err && err.message ? err.message : String(err || "Something went wrong.");
        var b = $("banner");
        b.className = "t-banner" + (info ? " info" : "");
        b.innerHTML = esc(msg) + (err && err.signIn ? ' <a href="/login.html" id="banner-login">Sign in</a>' : "") + (err && err.action ? ' <button class="t-link" id="banner-act">' + esc(err.action) + "</button>" : "");
        b.title = msg;
        b.hidden = false;
        var a = $("banner-login");
        if (a)
            a.addEventListener("click", function (e) {
                e.preventDefault();
                toLogin();
            });
        var act = $("banner-act");
        if (act && err.onAction) act.addEventListener("click", err.onAction);
    }
    function clearBanner() {
        $("banner").hidden = true;
    }
    function say(text) {
        $("live").textContent = text;
    }
    function copyText(text, btn, done) {
        var finish = function (label) {
            if (!btn) return;
            var was = btn.dataset.label || btn.textContent;
            btn.dataset.label = was;
            btn.textContent = label;
            setTimeout(function () {
                btn.textContent = btn.dataset.label;
            }, 1400);
        };
        if (!navigator.clipboard) return finish("Couldn't copy");
        navigator.clipboard.writeText(text).then(
            function () {
                finish(done || "Copied");
            },
            function () {
                finish("Couldn't copy");
            },
        );
    }

    // ------------------------------------------------------------------ reads

    // Every read is an OData GET (one or two a step, answered at once; no job
    // to poll), sent with the person's token when there is one, so public
    // graphs can be walked signed out. Each step's SQL equivalent is kept
    // beside it: the footer shows it and Open as SQL hands it to the editor.
    // Every answer is cached for the visit: rewinding, redoing and rebuilding
    // a walk cost nothing.
    var RESULT_CACHE = new Map();
    var QUERY_LOG = []; // [{kind, url, sql}] in the order first read
    var LAST_SQL = "";
    var MAX_PAGES = 20; // nextLink pages followed for one read

    // GET one request, following nextLink. Resolves {value, count}.
    function odataGet(req, kind, sql) {
        if (sql && kind !== "count") setLastSql(sql);
        var url = T.odataUrl(ODATA_BASE, req);
        if (RESULT_CACHE.has(url)) return RESULT_CACHE.get(url);
        QUERY_LOG.push({ kind: kind, url: url, sql: sql || "" });
        renderStats();
        var p = (async function () {
            var value = [];
            var count = null;
            var next = url;
            for (var page = 0; next && page < MAX_PAGES; page++) {
                var resp = await authFetch(next, { headers: { Accept: "application/json" } });
                var body = null;
                try {
                    body = await resp.json();
                } catch (e) {
                    body = null;
                }
                if (!resp.ok) {
                    var msg = (body && body.error && (body.error.message || body.error.code)) || "the read failed (" + resp.status + ")";
                    var err = new Error(msg);
                    err.status = resp.status;
                    if (resp.status === 401 || resp.status === 403) {
                        if (token() && resp.status === 401) toLogin();
                        err = new Error(token() ? "You can't read this graph's tables." : "Sign in to walk " + GRAPH + ": its tables aren't public.");
                        err.status = resp.status;
                        err.signIn = !token();
                    }
                    throw err;
                }
                if (count === null && body && typeof body["@odata.count"] === "number") count = body["@odata.count"];
                value = value.concat((body && body.value) || []);
                next = body && body["@odata.nextLink"];
                if (req.params && typeof req.params.$top === "number" && value.length >= req.params.$top) next = null;
            }
            return { value: value, count: count };
        })();
        p.catch(function () {
            RESULT_CACHE.delete(url);
            QUERY_LOG = QUERY_LOG.filter(function (q) {
                return q.url !== url;
            });
            renderStats();
        });
        RESULT_CACHE.set(url, p);
        return track(p);
    }

    function rowsOf(label, records) {
        var v = MODEL.vertices[label];
        return records.map(function (rec) {
            return T.rowFromRecord(v, rec);
        });
    }

    // Vertex rows (by property name) for these keys, in the keys' order.
    async function readVertices(label, keys, kind, sql) {
        if (!keys.length) return [];
        var answers = await Promise.all(
            T.odataVertices(MODEL, label, keys).map(function (req) {
                return odataGet(req, kind, sql);
            }),
        );
        var records = [];
        answers.forEach(function (a) {
            records = records.concat(a.value);
        });
        return T.rowsInKeyOrder(MODEL, label, keys, records);
    }

    function readVertex(label, key) {
        return readVertices(label, [key], "vertex", T.vertexSql(MODEL, label, key));
    }

    // One page of neighbours: the far keys from the edge table, then those
    // vertices. Resolves {rows, more}.
    async function readNeighbours(vertex, edge, dir, opts) {
        var sql = T.expandSql(GRAPH, MODEL, vertex, edge, dir, opts);
        var otherLabel = dir === "out" ? edge.destination : edge.source;
        var page = await odataGet(T.odataEdgePage(MODEL, vertex, edge, dir, opts), "edges", sql);
        var keys = T.edgePageKeys(MODEL, edge, dir, page.value);
        var more = page.value.length > opts.limit;
        keys = keys.slice(0, opts.limit);
        return { rows: await readVertices(otherLabel, keys, "vertices", sql), more: more };
    }

    // Find: by name, or the exact key. A key column that isn't text refuses
    // the string comparison; then the search is by name alone.
    async function readFind(label, text) {
        var sql = T.findSql(MODEL, label, text);
        try {
            return rowsOf(label, (await odataGet(T.odataFind(MODEL, label, text), "find", sql)).value);
        } catch (err) {
            if (err.status !== 400) throw err;
            return rowsOf(label, (await odataGet(T.odataFind(MODEL, label, text, { keyMatch: false }), "find", sql)).value);
        }
    }

    function setLastSql(sql) {
        LAST_SQL = sql;
        $("last-sql").textContent = sql.replace(/\s+/g, " ");
        $("last-sql").title = sql;
        $("copy-sql").disabled = false;
    }

    // ------------------------------------------------------------------ state

    var GRAPH = (PARAMS.get("graph") || "").trim().toLowerCase();
    var HINT = HINTS[GRAPH] || {};
    var MODEL = null;
    var G = T.createGraph();
    var STEPS = []; // the walk, redo included
    var CUR = -1; // the last step on the canvas
    var STEP_INFO = []; // per applied step: {from, ids, added, otherLabel}
    var FOUND_ROWS = {}; // label|key -> the row Find returned, so a rebuild needn't read it again
    var HIDDEN = {}; // label -> hidden
    var SELECTED = null;
    var HOVER = null;
    var LIT = {}; // vertices lit by "All N shown"
    var PINNED = {}; // id -> [x, y] (layout space), dragged by hand
    var PROMOTED = {}; // ids taken out of a "+N more" group
    var LAYOUT_MODE = { step: 1, force: 1, hier: 1 }[PARAMS.get("layout")] ? PARAMS.get("layout") : "step";
    var NAMES = { auto: 1, all: 1, none: 1 }[PARAMS.get("names")] ? PARAMS.get("names") : "auto";
    var VIEW = PARAMS.get("view") === "table" ? "table" : PARAMS.get("view") === "graph" ? "graph" : window.innerWidth < 600 ? "table" : "graph";
    var TAB = "neighbours";
    var LAYOUT = { pos: {}, angle: {}, groups: [], hidden: {} };
    var DISP = {}; // what is drawn now, layout space
    var CAM = { k: 1, tx: 0, ty: 0 };
    var DEGREES = new Map(); // vertex id -> Promise of {edge|dir: n}
    var BUSY = {}; // vertex|edge|dir -> true while adding
    var LABEL_ORDER = [];
    var TABLE_SORT = { col: "step", dir: 1 };

    function labelOrderKey() {
        return "opteryx-traverse-colours:" + GRAPH;
    }
    function loadLabelOrder() {
        var stored = null;
        try {
            stored = JSON.parse(store(labelOrderKey()) || "null");
        } catch (e) {
            stored = null;
        }
        LABEL_ORDER = Array.isArray(stored) ? stored : (HINT.colours || []).slice();
    }
    function refreshLabelOrder() {
        var counts = {};
        G.vertices.forEach(function (v) {
            counts[v.label] = (counts[v.label] || 0) + 1;
        });
        var next = T.labelOrder(LABEL_ORDER, counts);
        if (next.length !== LABEL_ORDER.length) {
            LABEL_ORDER = next;
            store(labelOrderKey(), JSON.stringify(LABEL_ORDER));
        }
    }
    function styleOf(label) {
        var s = T.labelStyle(LABEL_ORDER, label);
        return { color: s.slot >= 0 ? "var(--t-l" + s.slot + ")" : "var(--t-lgrey)", shape: s.shape };
    }

    // A label's mark as inline SVG: a dot, or a shape for the grey labels.
    function markSvg(label, size) {
        var st = styleOf(label);
        size = size || 10;
        var h = size / 2;
        return '<svg class="t-shape" width="' + size + '" height="' + size + '" viewBox="' + -h + " " + -h + " " + size + " " + size + '" aria-hidden="true"><path d="' + shapePath(st.shape, h - 0.5) + '" fill="' + st.color + '"/></svg>';
    }
    function shapePath(shape, r) {
        var f = function (n) {
            return Math.round(n * 100) / 100;
        };
        if (shape === "square") {
            var s = r * 0.88;
            return "M" + f(-s) + " " + f(-s) + "H" + f(s) + "V" + f(s) + "H" + f(-s) + "Z";
        }
        if (shape === "diamond") return "M0 " + f(-r * 1.15) + "L" + f(r * 1.15) + " 0L0 " + f(r * 1.15) + "L" + f(-r * 1.15) + " 0Z";
        if (shape === "triangle") return "M0 " + f(-r * 1.15) + "L" + f(r * 1.1) + " " + f(r * 0.8) + "H" + f(-r * 1.1) + "Z";
        if (shape === "triangle-down") return "M0 " + f(r * 1.15) + "L" + f(r * 1.1) + " " + f(-r * 0.8) + "H" + f(-r * 1.1) + "Z";
        return "M" + f(-r) + " 0A" + f(r) + " " + f(r) + " 0 1 0 " + f(r) + " 0A" + f(r) + " " + f(r) + " 0 1 0 " + f(-r) + " 0Z";
    }

    // ------------------------------------------------------------------ the walk

    function findEdge(label, edgeLabel, dir) {
        return MODEL.edges.filter(function (x) {
            return x.label === edgeLabel && (dir === "out" ? x.source === label : x.destination === label);
        })[0];
    }

    function expandOpts(step) {
        return step.pick ? { limit: T.PICK_CAP, offset: 0 } : { limit: step.n || T.EXPAND_STEP, offset: step.at || 0 };
    }

    // Puts step i on the canvas. Statements are cached, so this is instant for
    // any step the visit has run before.
    async function applyStep(i) {
        var s = STEPS[i];
        if (s.find) {
            if (!MODEL.vertices[s.find] || !MODEL.vertices[s.find].traversable) throw new Error("This graph has no " + s.find + " to start from.");
            var fk = s.find + "|" + T.keyText(s.key);
            var row = FOUND_ROWS[fk];
            if (!row) {
                var rows = await readVertex(s.find, s.key);
                if (!rows.length) throw new Error("No " + s.find + " has the key " + s.key.join(" · ") + " any more.");
                row = rows[0];
                FOUND_ROWS[fk] = row;
            }
            var v = T.vertexFromRow(MODEL, s.find, row);
            var had = G.vertices.get(v.id);
            if (!had) {
                v.step = i;
                v.parent = null;
                T.addVertex(G, v);
            }
            STEP_INFO[i] = { from: v.id, ids: [v.id], added: had ? 0 : 1 };
            return STEP_INFO[i];
        }
        var from = G.vertices.get(T.vertexId(s.expand, s.key));
        var edge = findEdge(s.expand, s.edge, s.dir);
        if (!from || !edge) {
            STEP_INFO[i] = { from: from ? from.id : null, ids: [], added: 0, missing: true };
            return STEP_INFO[i];
        }
        var opts = expandOpts(s);
        var otherLabel = s.dir === "out" ? edge.destination : edge.source;
        // A pick names its vertices: read those, not the edge table.
        var result = s.pick
            ? { rows: await readVertices(otherLabel, s.pick, "vertices", T.expandSql(GRAPH, MODEL, from, edge, s.dir, opts)), more: false }
            : await readNeighbours(from, edge, s.dir, opts);
        var r = T.mergeExpansion(G, MODEL, from, edge, s.dir, result.rows, { limit: opts.limit, step: i, pick: s.pick, more: result.more });
        STEP_INFO[i] = { from: from.id, ids: r.ids, added: r.added, more: r.more, otherLabel: s.dir === "out" ? edge.destination : edge.source };
        return STEP_INFO[i];
    }

    // The canvas from scratch, for steps 0..upTo.
    async function rebuild(upTo) {
        G = T.createGraph();
        STEP_INFO = [];
        for (var i = 0; i <= upTo; i++) await applyStep(i);
        CUR = upTo;
    }

    // Adds a step after the current one, dropping any redo.
    async function pushStep(step) {
        var prev = { steps: STEPS.slice(), cur: CUR };
        STEPS = STEPS.slice(0, CUR + 1).concat([step]);
        try {
            await applyStep(STEPS.length - 1);
        } catch (err) {
            STEPS = prev.steps;
            STEP_INFO.length = prev.cur + 1;
            throw err;
        }
        CUR = STEPS.length - 1;
        afterWalkChange({ fresh: STEP_INFO[CUR].ids, parent: STEP_INFO[CUR].from });
    }

    async function goToStep(k) {
        if (k === CUR || k < 0 || k >= STEPS.length) return;
        clearBanner();
        try {
            if (k > CUR) {
                // Redo: apply forward from where the canvas is.
                var fresh = [];
                for (var i = CUR + 1; i <= k; i++) {
                    await applyStep(i);
                    fresh = fresh.concat(STEP_INFO[i].ids);
                }
                CUR = k;
                afterWalkChange({ fresh: fresh });
            } else {
                await rebuild(k);
                if (SELECTED && !G.vertices.has(SELECTED)) SELECTED = null;
                afterWalkChange({});
            }
            say("Back at step " + (k + 1) + ".");
        } catch (err) {
            showBanner(err);
        }
    }

    function startWalk(label, row) {
        var v = T.vertexFromRow(MODEL, label, row);
        FOUND_ROWS[label + "|" + T.keyText(v.key)] = row;
        STEPS = [{ find: label, key: v.key }];
        G = T.createGraph();
        STEP_INFO = [];
        PINNED = {};
        PROMOTED = {};
        LIT = {};
        DISP = {};
        CUR = -1;
        applyStep(0).then(function () {
            CUR = 0;
            SELECTED = v.id;
            afterWalkChange({ fresh: [v.id], fit: true });
            openInspector();
        }, showBanner);
    }

    // The vertices the walk passes through: the start and each expanded one.
    function trailIds() {
        var out = {};
        for (var i = 0; i <= CUR; i++) {
            var info = STEP_INFO[i];
            if (info && info.from) out[info.from] = true;
        }
        return out;
    }

    // Badges (spec §3.4): a find's number on its vertex; an expansion's on the
    // walk's edge when the walk went on through it, otherwise on the vertex
    // it expanded.
    function badges() {
        var onVertex = {};
        var onEdge = {};
        var trail = trailIds();
        for (var i = 0; i <= CUR; i++) {
            var s = STEPS[i];
            var info = STEP_INFO[i];
            if (!info || !info.from) continue;
            if (s.find) {
                (onVertex[info.from] = onVertex[info.from] || []).push(i + 1);
                continue;
            }
            var through = info.ids.filter(function (id) {
                var w = G.vertices.get(id);
                return trail[id] && w && w.parent === info.from && w.step === i;
            })[0];
            if (through) onEdge[through] = { n: i + 1, rel: s.edge };
            else (onVertex[info.from] = onVertex[info.from] || []).push(i + 1);
        }
        return { onVertex: onVertex, onEdge: onEdge };
    }

    function stepText(i) {
        var s = STEPS[i];
        var info = STEP_INFO[i];
        var name = function (label, key) {
            var v = G.vertices.get(T.vertexId(label, key));
            if (v) return v.name;
            var ex = (HINT.examples || []).filter(function (x) {
                return x.label === label && T.keyText(x.key) === T.keyText(key);
            })[0];
            return ex ? ex.name : key.join(" · ");
        };
        if (s.find) return { text: "Found " + name(s.find, s.key), sub: s.find };
        var arrow = s.dir === "out" ? s.edge + " →" : "← " + s.edge;
        if (!info || i > CUR) return { text: "Expand " + name(s.expand, s.key), sub: arrow };
        var other = info.otherLabel || "";
        var n = info.ids.length;
        return { text: "Expanded " + name(s.expand, s.key) + ": " + fmtN(n) + " " + T.labelNoun(other, n), sub: arrow };
    }

    function walkSummary() {
        if (CUR < 0) return "Graph: nothing on it yet.";
        var parts = [];
        for (var i = 0; i <= CUR; i++) {
            var s = STEPS[i];
            var info = STEP_INFO[i];
            if (s.find) parts.push(stepText(i).text.replace(/^Found /, ""));
            else if (info) parts.push("then " + fmtN(info.ids.length) + " " + T.labelNoun(info.otherLabel || "", info.ids.length) + " via " + s.edge);
        }
        return "Graph: " + parts.join(", ") + ".";
    }

    // ------------------------------------------------------------------ layout

    function vertexList() {
        var out = [];
        G.vertices.forEach(function (v) {
            out.push({ id: v.id, parent: v.parent || null, step: v.step === undefined ? null : v.step, name: v.name, label: v.label });
        });
        return out;
    }

    function computeLayout() {
        var vs = vertexList();
        var L;
        if (LAYOUT_MODE === "hier") L = T.layoutHierarchy(vs);
        else {
            L = T.layoutByStep(vs, { promoted: PROMOTED });
            if (LAYOUT_MODE === "force") {
                var links = [];
                G.edges.forEach(function (e) {
                    links.push(e);
                });
                var F = T.layoutForce(vs, links, L.pos, PINNED, vs.length > 300 ? 90 : 160);
                F.groups = [];
                F.hidden = {};
                L = F;
            }
        }
        Object.keys(PINNED).forEach(function (id) {
            if (L.pos[id]) L.pos[id] = PINNED[id].slice();
        });
        return L;
    }

    function isDrawn(v) {
        return !HIDDEN[v.label] && !LAYOUT.hidden[v.id];
    }

    // ------------------------------------------------------------------ camera

    function canvasSize() {
        var r = $("canvas-wrap").getBoundingClientRect();
        return { w: r.width, h: r.height };
    }
    function toScreen(p, cam) {
        cam = cam || CAM;
        return [p[0] * cam.k + cam.tx, p[1] * cam.k + cam.ty];
    }
    function fitCam(pos, ids) {
        var sz = canvasSize();
        var xs = [];
        var ys = [];
        (ids || Object.keys(pos)).forEach(function (id) {
            var p = pos[id];
            if (!p) return;
            xs.push(p[0]);
            ys.push(p[1]);
        });
        if (!xs.length) return { k: 1, tx: sz.w / 2, ty: sz.h / 2 };
        var minX = Math.min.apply(null, xs) - 40;
        var maxX = Math.max.apply(null, xs) + 170; // room for names on the right
        var minY = Math.min.apply(null, ys) - 50;
        var maxY = Math.max.apply(null, ys) + 50;
        var top = 64; // the controls
        var bottom = 56; // the legend
        var aw = Math.max(80, sz.w - 40);
        var ah = Math.max(80, sz.h - top - bottom);
        var k = Math.min(aw / (maxX - minX), ah / (maxY - minY), 1.4);
        k = Math.max(0.12, k);
        return { k: k, tx: 20 + (aw - (maxX - minX) * k) / 2 - minX * k, ty: top + (ah - (maxY - minY) * k) / 2 - minY * k };
    }
    function offScreen(pos, ids, cam) {
        var sz = canvasSize();
        return ids.some(function (id) {
            var p = pos[id];
            if (!p) return false;
            var s = toScreen(p, cam);
            return s[0] < 24 || s[1] < 60 || s[0] > sz.w - 24 || s[1] > sz.h - 50;
        });
    }

    // ------------------------------------------------------------------ drawing

    function svgEl(tag, attrs, parent) {
        var el = document.createElementNS(SVGNS, tag);
        Object.keys(attrs || {}).forEach(function (k) {
            el.setAttribute(k, attrs[k]);
        });
        if (parent) parent.appendChild(el);
        return el;
    }

    var NODE_EL = {}; // id -> <g>
    var EDGE_EL = []; // [{el, hit, link}]
    var TRAIL_EL = []; // [{el, name, from, to}]
    var BADGE_EL = []; // [{el, vertex, i} | {el, edge}]
    var ROLE = {}; // id -> {r, trail, start} | {r, group, label}
    var ANIM = null;

    function radiusOf(id) {
        var r = ROLE[id];
        return r ? r.r : 5;
    }

    // Builds the SVG for the current walk. Positions come after, from
    // applyPositions, so a tween only moves what is already there.
    function draw(fresh) {
        var freshSet = {};
        (fresh || []).forEach(function (id) {
            freshSet[id] = true;
        });
        var gE = $("g-edges");
        var gT = $("g-trail");
        var gN = $("g-nodes");
        var gB = $("g-badges");
        gE.textContent = "";
        gT.textContent = "";
        gN.textContent = "";
        gB.textContent = "";
        NODE_EL = {};
        EDGE_EL = [];
        TRAIL_EL = [];
        BADGE_EL = [];
        ROLE = {};
        var trail = trailIds();
        var start = STEP_INFO[0] && STEP_INFO[0].from;
        var bd = badges();

        // Trail edges: from each walked-through vertex's parent to it.
        var trailEdge = {};
        Object.keys(trail).forEach(function (id) {
            var v = G.vertices.get(id);
            if (!v || !v.parent || !v.via) return;
            var key = v.via.dir === "out" ? v.via.edge + "\u0001" + v.parent + "\u0001" + id : v.via.edge + "\u0001" + id + "\u0001" + v.parent;
            trailEdge[key] = { from: v.parent, to: id, rel: v.via.edge };
        });

        var d = T.drawable(G, HIDDEN);
        d.links.forEach(function (l) {
            var a = G.vertices.get(l.from);
            var b = G.vertices.get(l.to);
            if (!a || !b || !isDrawn(a) || !isDrawn(b)) return;
            var tkey = trailEdge[l.id] || trailEdge[l.label + "\u0001" + l.to + "\u0001" + l.from];
            if (tkey) {
                var path = svgEl("line", { class: "e-trail" }, gT);
                var name = svgEl("text", { class: "e-name" }, gT);
                name.textContent = tkey.rel;
                TRAIL_EL.push({ el: path, name: name, from: tkey.from, to: tkey.to });
                return;
            }
            var hit = svgEl("line", { class: "e-hit" }, gE);
            var line = svgEl("line", { class: "e" + (l.both ? " both" : "") }, gE);
            hit.addEventListener("pointerenter", function (ev) {
                line.classList.add("near");
                showTip(ev, '<span class="mono">' + esc(l.label) + "</span> · " + esc(a.name) + (l.both ? " ↔ " : " → ") + esc(b.name));
            });
            hit.addEventListener("pointermove", moveTip);
            hit.addEventListener("pointerleave", function () {
                if (!(SELECTED || HOVER) || !nearEdge(l)) line.classList.remove("near");
                hideTip();
            });
            EDGE_EL.push({ el: line, hit: hit, link: l });
        });
        LAYOUT.groups.forEach(function (g) {
            var p = G.vertices.get(g.parent);
            if (!p || HIDDEN[p.label]) return;
            var line = svgEl("line", { class: "e" }, gE);
            EDGE_EL.push({ el: line, link: { from: g.parent, to: g.id, group: true } });
        });

        // Vertices: walk first, then by step and name, which is also Tab order.
        var vs = [];
        G.vertices.forEach(function (v) {
            if (isDrawn(v)) vs.push(v);
        });
        vs.sort(function (a, b) {
            var ta = trail[a.id] ? 0 : 1;
            var tb = trail[b.id] ? 0 : 1;
            if (ta !== tb) return ta - tb;
            if ((a.step || 0) !== (b.step || 0)) return (a.step || 0) - (b.step || 0);
            return String(a.name).localeCompare(String(b.name));
        });
        vs.forEach(function (v) {
            var isTrail = !!trail[v.id];
            var r = v.id === start ? 15 : isTrail ? 11 : 5;
            ROLE[v.id] = { r: r, trail: isTrail, start: v.id === start };
            var st = styleOf(v.label);
            var g = svgEl("g", { class: "t-v" + (isTrail ? " trail" : "") + (freshSet[v.id] && !REDUCED ? " fresh" : ""), tabindex: "0", role: "button", "data-id": v.id, "aria-label": v.name + ", " + v.label }, gN);
            svgEl("circle", { class: "halo", r: r + 9 }, g);
            svgEl("circle", { class: "hit", r: Math.max(11, r + 3) }, g);
            svgEl("path", { class: "dot", d: shapePath(isTrail ? "circle" : st.shape, r), fill: st.color }, g);
            svgEl("circle", { class: "ring", r: r + 3.5 }, g);
            if (PINNED[v.id]) svgEl("path", { class: "pin", d: "M" + (r + 1) + " " + (-r - 5) + "l3 3l-1.2 1.2l-2.2-.4l-2 2l-.6-.6l2-2l-.4-2.2z" }, g);
            NODE_EL[v.id] = g;
            bindNode(g, v.id);
        });
        LAYOUT.groups.forEach(function (gr) {
            var p = G.vertices.get(gr.parent);
            if (!p || HIDDEN[p.label]) return;
            var first = G.vertices.get(gr.ids[0]);
            var st = styleOf(first ? first.label : p.label);
            var n = gr.ids.length;
            var label = "+" + fmtN(n) + " more" + (first ? " " + T.labelNoun(first.label, n) : "");
            var g = svgEl("g", { class: "t-v group", tabindex: "0", role: "button", "data-id": gr.id, "aria-label": label }, gN);
            svgEl("circle", { class: "hit", r: 16 }, g);
            svgEl("circle", { class: "dot", r: 12, style: "stroke:" + st.color }, g);
            var t = svgEl("text", { class: "nm", "text-anchor": "middle", dy: "0.35em", style: "font-size:10px;stroke-width:0" }, g);
            t.textContent = "+" + (n > 999 ? Math.round(n / 1000) + "k" : n);
            ROLE[gr.id] = { r: 12, group: gr, label: label };
            NODE_EL[gr.id] = g;
            g.addEventListener("click", function (ev) {
                ev.stopPropagation();
                openGroup(gr, g);
            });
            g.addEventListener("pointerdown", function (ev) {
                ev.stopPropagation();
            });
            g.addEventListener("keydown", function (ev) {
                if (ev.key === "Enter" || ev.key === " ") {
                    ev.preventDefault();
                    openGroup(gr, g);
                }
            });
        });

        // Badges
        Object.keys(bd.onVertex).forEach(function (id) {
            if (!NODE_EL[id]) return;
            bd.onVertex[id].forEach(function (n, i) {
                var g = svgEl("g", { class: "bd" }, gB);
                svgEl("circle", { r: 10 }, g);
                svgEl("text", {}, g).textContent = n;
                BADGE_EL.push({ el: g, vertex: id, i: i });
            });
        });
        Object.keys(bd.onEdge).forEach(function (child) {
            var te = TRAIL_EL.filter(function (t) {
                return t.to === child || t.from === child;
            })[0];
            if (!te) return;
            var g = svgEl("g", { class: "bd" }, gB);
            svgEl("circle", { r: 10 }, g);
            svgEl("text", {}, g).textContent = bd.onEdge[child].n;
            BADGE_EL.push({ el: g, edge: te });
        });

        markSelection();
        $("svg").setAttribute("aria-label", walkSummary());
    }

    function nearEdge(l) {
        return l.from === SELECTED || l.to === SELECTED || l.from === HOVER || l.to === HOVER;
    }

    function markSelection() {
        Object.keys(NODE_EL).forEach(function (id) {
            NODE_EL[id].classList.toggle("sel", id === SELECTED);
            NODE_EL[id].classList.toggle("lit", !!LIT[id] && id !== SELECTED);
        });
        var focusing = !!(SELECTED || HOVER);
        $("svg").classList.toggle("focusing", focusing);
        EDGE_EL.forEach(function (e) {
            e.el.classList.toggle("near", focusing && nearEdge(e.link));
        });
    }

    var DRAWN_SCREEN = {};

    // Moves everything to `pos` (layout space) under `cam`.
    function applyPositions(pos, cam) {
        var S = {};
        Object.keys(NODE_EL).forEach(function (id) {
            var p = pos[id];
            if (!p) {
                var gr = ROLE[id] && ROLE[id].group;
                if (gr) p = [gr.x, gr.y];
            }
            if (!p) return;
            var s = toScreen(p, cam);
            S[id] = s;
            NODE_EL[id].setAttribute("transform", "translate(" + s[0].toFixed(1) + "," + s[1].toFixed(1) + ")");
        });
        var seg = function (a, b, ra, rb) {
            var dx = b[0] - a[0];
            var dy = b[1] - a[1];
            var d = Math.sqrt(dx * dx + dy * dy) || 1;
            return [a[0] + (dx / d) * ra, a[1] + (dy / d) * ra, b[0] - (dx / d) * rb, b[1] - (dy / d) * rb];
        };
        var setLine = function (el, q) {
            el.setAttribute("x1", q[0].toFixed(1));
            el.setAttribute("y1", q[1].toFixed(1));
            el.setAttribute("x2", q[2].toFixed(1));
            el.setAttribute("y2", q[3].toFixed(1));
        };
        EDGE_EL.forEach(function (e) {
            var a = S[e.link.from];
            var b = S[e.link.to];
            if (!a || !b) return;
            var q = seg(a, b, radiusOf(e.link.from) + 1, radiusOf(e.link.to) + 2);
            setLine(e.el, q);
            if (e.hit) setLine(e.hit, q);
        });
        TRAIL_EL.forEach(function (t) {
            var a = S[t.from];
            var b = S[t.to];
            if (!a || !b) return;
            setLine(t.el, seg(a, b, radiusOf(t.from) + 2, radiusOf(t.to) + 4));
            t.mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
            t.name.setAttribute("x", t.mid[0].toFixed(1));
            t.name.setAttribute("y", (t.mid[1] - 18).toFixed(1));
        });
        BADGE_EL.forEach(function (b) {
            var at;
            if (b.vertex) {
                var s = S[b.vertex];
                if (!s) return;
                var r = radiusOf(b.vertex);
                at = [s[0] - r - 6 - b.i * 23, s[1] - r - 6];
            } else at = b.edge.mid;
            b.at = at;
            if (at) b.el.setAttribute("transform", "translate(" + at[0].toFixed(1) + "," + at[1].toFixed(1) + ")");
        });
        DRAWN_SCREEN = S;
    }

    // Moves from where things are to the new layout, in 300ms. New vertices
    // start at the vertex they came from.
    function settle(opts) {
        opts = opts || {};
        var target = LAYOUT.pos;
        var from = {};
        Object.keys(target).forEach(function (id) {
            if (DISP[id]) from[id] = DISP[id];
            else {
                var v = G.vertices.get(id);
                var parent = v && v.parent;
                from[id] = (parent && (DISP[parent] || target[parent])) || target[id];
            }
        });
        var visibleIds = Object.keys(NODE_EL).filter(function (id) {
            return target[id];
        });
        var toCam = CAM;
        if (opts.fit || !Object.keys(DISP).length) toCam = fitCam(target, visibleIds);
        else if (opts.fresh && opts.fresh.length && offScreen(target, opts.fresh.concat(opts.parent ? [opts.parent] : []), CAM)) toCam = fitCam(target, visibleIds);
        var fromCam = Object.assign({}, CAM);
        if (ANIM) cancelAnimationFrame(ANIM);
        clearNames();
        var t0 = performance.now();
        var dur = REDUCED ? 0 : 300;
        var frame = function (now) {
            var t = dur ? Math.min(1, (now - t0) / dur) : 1;
            var e = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
            var pos = {};
            Object.keys(target).forEach(function (id) {
                var a = from[id];
                var b = target[id];
                pos[id] = [a[0] + (b[0] - a[0]) * e, a[1] + (b[1] - a[1]) * e];
            });
            var cam = { k: fromCam.k + (toCam.k - fromCam.k) * e, tx: fromCam.tx + (toCam.tx - fromCam.tx) * e, ty: fromCam.ty + (toCam.ty - fromCam.ty) * e };
            applyPositions(pos, cam);
            if (t < 1) ANIM = requestAnimationFrame(frame);
            else {
                ANIM = null;
                DISP = target;
                CAM = toCam;
                placeNamesNow();
            }
        };
        ANIM = requestAnimationFrame(frame);
    }

    // ------------------------------------------------------------------ names

    function clearNames() {
        $("g-names").textContent = "";
    }

    var NAME_TIMER = null;
    function placeNames() {
        clearTimeout(NAME_TIMER);
        NAME_TIMER = setTimeout(placeNamesNow, 40);
    }

    function effectiveNames() {
        return Object.keys(NODE_EL).length > NAMES_OFF_AT && NAMES === "auto" ? "none" : NAMES;
    }

    // Spec §3.3: the walk, the selected vertex and the one under the pointer
    // are always named; the newest step's vertices next, if they fit; then
    // everything else, sparsely, wherever a name doesn't collide.
    function placeNamesNow() {
        if (ANIM || VIEW !== "graph") return;
        var S = DRAWN_SCREEN;
        var sz = canvasSize();
        var mode = effectiveNames();
        var items = [];
        var seen = {};
        var push = function (id, always, strong, full) {
            if (seen[id] || !S[id]) return;
            seen[id] = true;
            var role = ROLE[id] || {};
            var v = G.vertices.get(id);
            var text = role.group ? role.label : v ? v.name : "";
            if (!text) return;
            var ang = LAYOUT.angle[id];
            items.push({ id: id, x: S[id][0], y: S[id][1], r: radiusOf(id) + (role.trail ? 2 : 0), text: text, size: strong ? 13 : 12, weight: strong ? 600 : 400, always: always, full: full, angle: role.trail ? Math.PI / 2 : typeof ang === "number" ? ang : undefined });
        };
        if (SELECTED) push(SELECTED, true, true, true);
        if (HOVER) push(HOVER, true, !!(ROLE[HOVER] && ROLE[HOVER].trail), true);
        var active = document.activeElement && document.activeElement.getAttribute && document.activeElement.getAttribute("data-id");
        if (active) push(active, true, false, true);
        if (mode !== "none") {
            Object.keys(ROLE).forEach(function (id) {
                if (ROLE[id].trail) push(id, true, true, false);
            });
            Object.keys(ROLE).forEach(function (id) {
                if (ROLE[id].group) push(id, true, false, false);
            });
            var last = STEP_INFO[CUR];
            if (last)
                last.ids.forEach(function (id) {
                    push(id, false, false, false);
                });
            Object.keys(NODE_EL).forEach(function (id) {
                push(id, false, false, false);
            });
        }
        var obstacles = Object.keys(S).map(function (id) {
            return { id: id, x: S[id][0], y: S[id][1], r: radiusOf(id) };
        });
        BADGE_EL.forEach(function (b, i) {
            if (b.at) obstacles.push({ id: "badge" + i, x: b.at[0], y: b.at[1], r: 11 });
        });
        // A trail edge's relationship name is drawn already: keep names off it.
        TRAIL_EL.forEach(function (t, i) {
            if (!t.mid) return;
            var half = (String(t.name.textContent).length * 6.2) / 2;
            for (var x = -half; x <= half; x += 12) obstacles.push({ id: "rel" + i + ":" + x, x: t.mid[0] + x, y: t.mid[1] - 21, r: 7 });
        });
        var res = T.placeNames(items, obstacles, { pad: mode === "all" ? 4 : 8, width: sz.w, height: sz.h });
        var byId = {};
        items.forEach(function (it) {
            byId[it.id] = it;
        });
        var g = $("g-names");
        g.textContent = "";
        Object.keys(res.placed).forEach(function (id) {
            var p = res.placed[id];
            var strong = byId[id] && byId[id].weight >= 600;
            var t = svgEl("text", { class: "nm" + (strong ? " strong" : ""), "text-anchor": p.anchor }, g);
            var x = p.anchor === "start" ? p.box.x : p.anchor === "end" ? p.box.x + p.box.w : p.box.x + p.box.w / 2;
            p.lines.forEach(function (line, i) {
                var ts = svgEl("tspan", { x: x.toFixed(1), y: (p.box.y + p.box.lh * (i + 0.78)).toFixed(1) }, t);
                ts.textContent = line;
            });
        });
        var hint = $("hint");
        if (mode === "all" && res.skipped) hint.textContent = plural(res.skipped, "name") + " hidden so names don't overlap";
        else if (effectiveNames() !== NAMES) hint.textContent = "Names are off past " + NAMES_OFF_AT + " vertices: hover a dot, or use Table";
        else if (store("opteryx-traverse-hovered") || !G.vertices.size) hint.textContent = "";
        else hint.textContent = "Hover a dot to see its name";
    }

    // ------------------------------------------------------------------ pointer

    var TIP_ON = false;
    function showTip(ev, html) {
        var tip = $("tip");
        tip.innerHTML = html;
        tip.hidden = false;
        TIP_ON = true;
        moveTip(ev);
    }
    function moveTip(ev) {
        if (!TIP_ON) return;
        var r = $("canvas-wrap").getBoundingClientRect();
        var tip = $("tip");
        var x = ev.clientX - r.left + 12;
        if (x + tip.offsetWidth > r.width - 8) x = ev.clientX - r.left - tip.offsetWidth - 12;
        tip.style.left = x + "px";
        tip.style.top = ev.clientY - r.top + 14 + "px";
    }
    function hideTip() {
        TIP_ON = false;
        $("tip").hidden = true;
    }

    var DRAG = null;
    function bindNode(g, id) {
        g.addEventListener("pointerenter", function () {
            HOVER = id;
            g.classList.add("hover");
            if (!store("opteryx-traverse-hovered")) store("opteryx-traverse-hovered", "1");
            markSelection();
            placeNames();
        });
        g.addEventListener("pointerleave", function () {
            if (HOVER === id) HOVER = null;
            g.classList.remove("hover");
            markSelection();
            placeNames();
        });
        g.addEventListener("focus", placeNames);
        g.addEventListener("blur", placeNames);
        g.addEventListener("keydown", function (ev) {
            if (ev.key === "Enter" || ev.key === " ") {
                ev.preventDefault();
                select(id, { open: true });
            }
        });
        g.addEventListener("pointerdown", function (ev) {
            if (ev.button !== 0) return;
            ev.stopPropagation();
            g.setPointerCapture(ev.pointerId);
            DRAG = { id: id, x: ev.clientX, y: ev.clientY, moved: false };
        });
        g.addEventListener("pointermove", function (ev) {
            if (!DRAG || DRAG.id !== id) return;
            if (!DRAG.moved && Math.hypot(ev.clientX - DRAG.x, ev.clientY - DRAG.y) < 4) return;
            DRAG.moved = true;
            var r = $("canvas-wrap").getBoundingClientRect();
            var p = [(ev.clientX - r.left - CAM.tx) / CAM.k, (ev.clientY - r.top - CAM.ty) / CAM.k];
            PINNED[id] = p;
            LAYOUT.pos[id] = p;
            DISP = LAYOUT.pos;
            clearNames();
            applyPositions(DISP, CAM);
        });
        g.addEventListener("pointerup", function () {
            if (!DRAG || DRAG.id !== id) return;
            var moved = DRAG.moved;
            DRAG = null;
            if (moved) {
                draw();
                applyPositions(DISP, CAM);
                placeNames();
            } else select(id, { open: true });
        });
    }

    (function bindCanvas() {
        var svg = $("svg");
        var pan = null;
        svg.addEventListener("pointerdown", function (ev) {
            if (ev.button !== 0) return;
            pan = { x: ev.clientX, y: ev.clientY, tx: CAM.tx, ty: CAM.ty, moved: false };
            svg.setPointerCapture(ev.pointerId);
        });
        svg.addEventListener("pointermove", function (ev) {
            if (!pan) return;
            var dx = ev.clientX - pan.x;
            var dy = ev.clientY - pan.y;
            if (!pan.moved && Math.hypot(dx, dy) < 4) return;
            if (!pan.moved) {
                pan.moved = true;
                svg.classList.add("panning");
                clearNames();
            }
            CAM = { k: CAM.k, tx: pan.tx + dx, ty: pan.ty + dy };
            applyPositions(DISP, CAM);
        });
        svg.addEventListener("pointerup", function () {
            if (!pan) return;
            if (pan.moved) placeNames();
            pan = null;
            svg.classList.remove("panning");
        });
        svg.addEventListener(
            "wheel",
            function (ev) {
                ev.preventDefault();
                var r = $("canvas-wrap").getBoundingClientRect();
                zoomAt(Math.exp(-ev.deltaY * (ev.ctrlKey ? 0.01 : 0.0015)), ev.clientX - r.left, ev.clientY - r.top);
            },
            { passive: false },
        );
        new ResizeObserver(function () {
            if (VIEW === "graph" && Object.keys(DISP).length) {
                applyPositions(DISP, CAM);
                placeNames();
            }
        }).observe($("canvas-wrap"));
    })();

    function zoomAt(f, x, y) {
        var k = Math.min(4, Math.max(0.12, CAM.k * f));
        f = k / CAM.k;
        CAM = { k: k, tx: x - (x - CAM.tx) * f, ty: y - (y - CAM.ty) * f };
        clearNames();
        applyPositions(DISP, CAM);
        placeNames();
    }
    function zoomBy(f) {
        var sz = canvasSize();
        zoomAt(f, sz.w / 2, sz.h / 2);
    }
    function fit() {
        CAM = fitCam(
            DISP,
            Object.keys(NODE_EL).filter(function (id) {
                return DISP[id];
            }),
        );
        clearNames();
        applyPositions(DISP, CAM);
        placeNames();
    }
    function centreOn(id) {
        var p = DISP[id];
        if (!p) return;
        var sz = canvasSize();
        CAM = { k: CAM.k, tx: sz.w / 2 - p[0] * CAM.k, ty: sz.h / 2 - p[1] * CAM.k };
        applyPositions(DISP, CAM);
        placeNames();
    }
    $("zoom-in").addEventListener("click", function () {
        zoomBy(1.3);
    });
    $("zoom-out").addEventListener("click", function () {
        zoomBy(1 / 1.3);
    });
    $("zoom-fit").addEventListener("click", fit);

    // ------------------------------------------------------------------ redraw

    // After the walk changes: colours, layout, drawing, panels, link.
    function afterWalkChange(opts) {
        opts = opts || {};
        refreshLabelOrder();
        LAYOUT = computeLayout();
        if (SELECTED && !G.vertices.has(SELECTED)) SELECTED = null;
        draw(opts.fresh);
        $("empty").hidden = G.vertices.size > 0;
        // The panel first: it changes the canvas's width, which the fit needs.
        if (SELECTED) openInspector();
        else closeInspector();
        if (VIEW === "graph") settle(opts);
        else renderTable();
        renderSide();
        renderLegend();
        renderStats();
        writeUrl();
        if (G.dropped) showBanner(new Error("The canvas holds " + fmtN(T.MAX_VERTICES) + " vertices: " + plural(G.dropped, "neighbour") + " left out. Table view lists what's here."), true);
        else if (Object.keys(NODE_EL).length > NAMES_OFF_AT && NAMES === "auto")
            showBanner(
                {
                    message: "Names are off at this size. Table view lists every vertex.",
                    action: "Show table",
                    onAction: function () {
                        setView("table");
                    },
                },
                true,
            );
    }

    // A change that keeps the walk but not the drawing: labels shown, layout.
    function redrawOnly(fit) {
        LAYOUT = computeLayout();
        draw();
        if (VIEW === "graph") settle({ fit: !!fit });
        else renderTable();
        renderSide();
        renderLegend();
    }

    function renderStats() {
        $("stats").textContent = plural(G.vertices.size, "vertex", "vertices") + " · " + plural(G.edges.size, "edge");
        $("queries-btn").textContent = plural(QUERY_LOG.length, "read");
    }

    function labelsInView() {
        var counts = {};
        G.vertices.forEach(function (v) {
            counts[v.label] = (counts[v.label] || 0) + 1;
        });
        return Object.keys(counts)
            .map(function (l) {
                return { label: l, n: counts[l] };
            })
            .sort(function (a, b) {
                var ia = LABEL_ORDER.indexOf(a.label);
                var ib = LABEL_ORDER.indexOf(b.label);
                return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || b.n - a.n;
            });
    }

    function renderLegend() {
        var labels = labelsInView().filter(function (l) {
            return !HIDDEN[l.label];
        });
        if (!labels.length) {
            $("legend").innerHTML = "";
            return;
        }
        $("legend").innerHTML =
            labels
                .map(function (l) {
                    return "<span>" + markSvg(l.label) + esc(l.label) + "</span>";
                })
                .join("") + (CUR > 0 ? '<span><i></i>Your path</span><span><i class="other"></i>Other edges</span>' : "");
    }

    // ------------------------------------------------------------------ left panel

    function renderSide() {
        var inView = labelsInView();
        $("view-count").textContent = plural(G.vertices.size, "vertex", "vertices");
        $("labels").innerHTML = inView
            .map(function (l) {
                return (
                    '<label class="t-lbl' + (HIDDEN[l.label] ? " off" : "") + '"><input type="checkbox" data-label="' + esc(l.label) + '"' + (HIDDEN[l.label] ? "" : " checked") + " />" +
                    markSvg(l.label) + '<span class="nm">' + esc(l.label) + '</span><span class="n">' + fmtN(l.n) + "</span></label>"
                );
            })
            .join("");
        var names = inView.map(function (l) {
            return l.label;
        });
        var rest = MODEL
            ? Object.keys(MODEL.vertices).filter(function (l) {
                  return names.indexOf(l) < 0;
              })
            : [];
        $("not-in-view").innerHTML = rest.length
            ? (inView.length ? "Not in view: " : "Nothing in view yet. Find a ") +
              rest
                  .map(function (l) {
                      return '<button class="t-link" data-findlabel="' + esc(l) + '" title="Find a ' + esc(l) + '">' + esc(l) + "</button>";
                  })
                  .join(", ") + (inView.length ? "" : ".")
            : "";
        renderTrail();
    }

    function renderTrail() {
        if (!STEPS.length) {
            $("trail").innerHTML = '<li class="empty">Each step you take is kept here, and in the link, so a walk can be shared and retraced.</li>';
            $("trail-note").hidden = true;
            return;
        }
        $("trail").innerHTML = STEPS.map(function (s, i) {
            var t = stepText(i);
            var cls = i === CUR ? "cur" : i > CUR ? "redo" : "";
            return (
                '<li class="' + cls + '"><button data-step="' + i + '"' + (i === CUR ? ' aria-current="step"' : "") + ">" +
                '<span class="t-badge">' + (i + 1) + "</span><span>" + esc(t.text) + (i > CUR ? '<span class="redo-tag">undone</span>' : "") +
                '<span class="sub">' + esc(t.sub) + "</span></span></button></li>"
            );
        }).join("");
        $("trail-note").hidden = STEPS.length < 2;
    }

    $("labels").addEventListener("change", function (e) {
        var l = e.target && e.target.dataset && e.target.dataset.label;
        if (!l) return;
        HIDDEN[l] = !e.target.checked;
        if (SELECTED && G.vertices.get(SELECTED) && HIDDEN[G.vertices.get(SELECTED).label]) select(null);
        redrawOnly(false);
        writeUrl();
    });
    $("not-in-view").addEventListener("click", function (e) {
        var b = e.target.closest("[data-findlabel]");
        if (!b) return;
        setFindLabel(b.dataset.findlabel);
        closeSidePanel();
        $("find-text").focus();
    });
    $("trail").addEventListener("click", function (e) {
        var b = e.target.closest("[data-step]");
        if (b) goToStep(Number(b.dataset.step));
    });

    // Below 1200px the left panel is an overlay opened from the rail.
    function toggleSidePanel(section) {
        var side = $("side");
        var open = !side.classList.contains("open") || side.dataset.section !== section;
        side.classList.toggle("open", open);
        side.dataset.section = section;
        if (open) $(section === "trail" ? "sec-trail" : "sec-view").scrollIntoView({ block: "start" });
    }
    function closeSidePanel() {
        $("side").classList.remove("open");
    }
    $("rail-view").addEventListener("click", function (e) {
        e.stopPropagation();
        toggleSidePanel("view");
    });
    $("rail-trail").addEventListener("click", function (e) {
        e.stopPropagation();
        toggleSidePanel("trail");
    });
    document.addEventListener("click", function (e) {
        if ($("side").classList.contains("open") && !$("side").contains(e.target)) closeSidePanel();
    });

    // ------------------------------------------------------------------ inspector

    function select(id, opts) {
        opts = opts || {};
        SELECTED = id;
        LIT = {};
        markSelection();
        placeNames();
        if (VIEW === "table") renderTable();
        if (!id) {
            closeInspector();
            writeUrl();
            return;
        }
        openInspector();
        if (opts.centre) centreOn(id);
        writeUrl();
    }

    function openInspector() {
        $("inspector").hidden = false;
        renderInspector();
    }
    function closeInspector() {
        $("inspector").hidden = true;
        $("inspector").classList.remove("full");
    }

    function degrees(vertex) {
        if (DEGREES.has(vertex.id)) return DEGREES.get(vertex.id);
        // One $count per relationship and direction, sent together. One that
        // fails (a table this person can't read) is left uncounted.
        var reqs = T.odataDegrees(MODEL, vertex);
        var sql = T.degreeSql(MODEL, vertex);
        var p = Promise.all(
            reqs.map(function (req) {
                return odataGet(req, "count", sql).then(
                    function (a) {
                        return a.count;
                    },
                    function (err) {
                        if (err && err.signIn) throw err;
                        return null;
                    },
                );
            }),
        ).then(function (counts) {
            var out = {};
            reqs.forEach(function (req, i) {
                if (typeof counts[i] === "number") out[req.edge + "|" + req.direction] = counts[i];
            });
            return out;
        });
        p.catch(function () {
            DEGREES.delete(vertex.id);
        });
        DEGREES.set(vertex.id, p);
        return p;
    }

    // The neighbours along a relationship that are on the canvas now.
    function neighboursAlong(v, rel, dir) {
        var out = [];
        G.edges.forEach(function (e) {
            if (e.label !== rel) return;
            if (dir === "out" && e.from === v.id) out.push(e.to);
            if (dir === "in" && e.to === v.id) out.push(e.from);
        });
        return out;
    }
    // Where the next page along a relationship starts: past every page taken.
    function fetchedAlong(v, rel, dir) {
        var n = 0;
        for (var i = 0; i <= CUR; i++) {
            var s = STEPS[i];
            if (!s.expand || s.pick || s.edge !== rel || s.dir !== dir || s.expand !== v.label || T.keyText(s.key) !== T.keyText(v.key)) continue;
            n = Math.max(n, (s.at || 0) + (s.n || T.EXPAND_STEP));
        }
        return n;
    }

    function fmtValue(v) {
        if (v === null || v === undefined) return null;
        if (typeof v === "number") return Number.isInteger(v) ? String(v) : String(Number(v.toPrecision(10)));
        if (typeof v === "object") return JSON.stringify(v);
        return String(v);
    }
    function jsonOf(v) {
        if (v && typeof v === "object") return v;
        if (typeof v === "string" && /^\s*[[{]/.test(v)) {
            try {
                return JSON.parse(v);
            } catch (e) {
                return null;
            }
        }
        return null;
    }

    var INSPECT_SEQ = 0;
    function renderInspector() {
        var v = SELECTED && G.vertices.get(SELECTED);
        if (!v) return closeInspector();
        var seq = ++INSPECT_SEQ;
        var hidProp = T.humanIdProp(MODEL, v.label);
        var hid = hidProp && v.props[hidProp] !== undefined && v.props[hidProp] !== null ? String(v.props[hidProp]) : "";
        var eid = T.elementId(MODEL, v);
        var st = styleOf(v.label);
        $("inspector").innerHTML =
            '<button class="t-grab" id="insp-grab" aria-label="Resize panel"></button>' +
            '<div class="t-insp-top"><div class="t-insp-head"><h2 id="insp-title">' + esc(v.name) + "</h2>" +
            '<button class="t-icon" id="insp-close" aria-label="Close panel" title="Close (Esc)"><svg width="12" height="12" viewBox="0 0 14 14" aria-hidden="true"><path d="M3 3l8 8M11 3l-8 8" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg></button></div>' +
            '<div class="t-insp-meta"><span class="t-chip" style="background:color-mix(in srgb, ' + st.color + ' 12%, var(--t-surface))">' + markSvg(v.label) + esc(v.label) + "</span>" +
            (hid ? '<span class="t-hid">' + esc(hid) + "</span>" : "") +
            '<button class="t-btn xs" id="copy-key" title="' + esc(eid) + '">Copy key</button></div></div>' +
            '<div class="t-tabs" role="tablist"><button role="tab" id="tab-nb" aria-selected="' + (TAB === "neighbours") + '" aria-controls="tabpanel">Neighbours</button><button role="tab" id="tab-pr" aria-selected="' + (TAB === "properties") + '" aria-controls="tabpanel">Properties</button></div>' +
            '<div class="t-tabpanel" id="tabpanel" role="tabpanel"></div>';
        $("insp-close").addEventListener("click", function () {
            select(null);
        });
        $("copy-key").addEventListener("click", function () {
            copyText(eid, $("copy-key"), "Key copied");
        });
        $("insp-grab").addEventListener("click", function () {
            $("inspector").classList.toggle("full");
        });
        $("tab-nb").addEventListener("click", function () {
            TAB = "neighbours";
            renderInspector();
        });
        $("tab-pr").addEventListener("click", function () {
            TAB = "properties";
            renderInspector();
        });
        if (TAB === "properties") return renderProperties(v);
        $("tabpanel").innerHTML = '<p class="t-none">Counting neighbours…</p>';
        degrees(v).then(
            function (counts) {
                if (seq === INSPECT_SEQ) renderNeighbours(v, counts);
            },
            function (err) {
                if (seq === INSPECT_SEQ) $("tabpanel").innerHTML = '<p class="t-none">Couldn’t count neighbours: ' + esc(err.message || err) + "</p>";
                if (err && err.signIn) showBanner(err);
            },
        );
    }

    function renderProperties(v) {
        var keys = Object.keys(v.props);
        $("tabpanel").innerHTML =
            '<dl class="t-props">' +
            keys
                .map(function (k, i) {
                    var raw = v.props[k];
                    var s = fmtValue(raw);
                    var body;
                    if (s === null) body = '<dd class="null">null</dd>';
                    else if (/^https?:\/\/\S+$/.test(s)) body = '<dd><a href="' + esc(s) + '" target="_blank" rel="noopener">' + esc(s) + "</a></dd>";
                    else if (jsonOf(raw)) body = '<dd><button class="t-link" data-json="' + i + '">View JSON</button></dd>';
                    else body = "<dd>" + esc(s) + "</dd>";
                    return (
                        '<div class="t-prop"><dt>' + esc(k) + "</dt>" + body +
                        (s === null ? "" : '<button class="cp" data-copy="' + i + '" title="Copy value" aria-label="Copy ' + esc(k) + '"><svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><rect x="5" y="5" width="9" height="9" rx="1.5"/><path d="M11 5V3.5A1.5 1.5 0 009.5 2h-6A1.5 1.5 0 002 3.5v6A1.5 1.5 0 003.5 11H5"/></svg></button>') +
                        "</div>"
                    );
                })
                .join("") +
            "</dl>";
        $("tabpanel").onclick = function (e) {
            var c = e.target.closest("[data-copy]");
            if (c) copyText(fmtValue(v.props[keys[Number(c.dataset.copy)]]), null);
            var j = e.target.closest("[data-json]");
            if (j) {
                var k = keys[Number(j.dataset.json)];
                var text = JSON.stringify(jsonOf(v.props[k]), null, 2);
                showModal("<h2>" + esc(k) + "</h2>", '<pre class="t-pre">' + esc(text) + "</pre>", [
                    {
                        label: "Copy",
                        act: function (b) {
                            copyText(text, b);
                            return false;
                        },
                    },
                    { label: "Close", primary: true },
                ]);
            }
        };
    }

    function renderNeighbours(v, counts) {
        var rels = T.edgesOf(MODEL, v.label).map(function (x) {
            var n = counts[x.edge.label + "|" + x.direction];
            var other = x.direction === "out" ? x.edge.destination : x.edge.source;
            return { x: x, n: n, other: other, shown: neighboursAlong(v, x.edge.label, x.direction).length };
        });
        var none = rels.filter(function (r) {
            return r.n === 0;
        });
        var live = rels.filter(function (r) {
            return r.n !== 0;
        });
        var sorter = function (a, b) {
            return (b.shown > 0) - (a.shown > 0) || (b.n || 0) - (a.n || 0);
        };
        var row = function (r) {
            var rel = r.x.direction === "out" ? esc(r.x.edge.label) + " →" : "← " + esc(r.x.edge.label);
            var count = r.n === undefined ? "not counted" : r.shown ? fmtN(Math.min(r.shown, r.n)) + " of " + fmtN(r.n) + " shown" : fmtN(r.n);
            var key = v.id + "|" + r.x.edge.label + "|" + r.x.direction;
            var idx = rels.indexOf(r);
            var action;
            if (BUSY[key]) action = '<button class="t-btn sm" disabled><span class="spin"></span>Adding</button>';
            else if (r.n !== undefined && r.shown >= r.n) action = '<button class="t-btn sm tint" data-lit="' + idx + '" title="Light them up on the canvas">✓ All ' + fmtN(r.n) + " shown</button>";
            else {
                var remaining = r.n === undefined ? T.EXPAND_STEP + 1 : r.n - r.shown;
                if (remaining <= T.EXPAND_STEP) action = '<button class="t-btn sm" data-add="' + idx + '">Add ' + fmtN(remaining) + "</button>";
                else action = '<span class="t-split"><button class="t-btn sm" data-add="' + idx + '">Add ' + T.EXPAND_STEP + '</button><button class="t-btn sm" data-more="' + idx + '" aria-haspopup="true" aria-label="More ways to add">▾</button></span>';
            }
            return (
                '<div class="t-nb"><div class="t-nb-what"><div class="t-nb-rel">' + rel + "</div>" +
                '<div class="t-nb-sub">' + markSvg(r.other, 9) + esc(r.other) + " · " + esc(count) + "</div></div>" + action + "</div>"
            );
        };
        var incoming = live
            .filter(function (r) {
                return r.x.direction === "in";
            })
            .sort(sorter);
        var outgoing = live
            .filter(function (r) {
                return r.x.direction === "out";
            })
            .sort(sorter);
        var html = "";
        if (incoming.length) html += '<div class="t-grp">Incoming</div>' + incoming.map(row).join("");
        if (outgoing.length) html += '<div class="t-grp">Outgoing</div>' + outgoing.map(row).join("");
        if (!live.length && !none.length) html += '<p class="t-none">No relationship starts or ends at ' + esc(v.label) + ".</p>";
        if (none.length) {
            var names = none.map(function (r) {
                return "<code>" + esc(r.x.edge.label) + (r.x.direction === "out" ? " →" : " ←") + "</code>";
            });
            var list = names.length > 1 ? names.slice(0, -1).join(", ") + " or " + names[names.length - 1] : names[0];
            html += '<p class="t-none">No neighbours along ' + list + ".</p>";
        }
        $("tabpanel").innerHTML = html;
        $("tabpanel").onclick = function (e) {
            var a = e.target.closest("[data-add]");
            var m = e.target.closest("[data-more]");
            var l = e.target.closest("[data-lit]");
            if (a) {
                var r = rels[Number(a.dataset.add)];
                var remaining = r.n === undefined ? T.EXPAND_STEP : r.n - r.shown;
                addNeighbours(v, r, { n: Math.min(T.EXPAND_STEP, remaining) });
            } else if (m) {
                e.stopPropagation();
                var rr = rels[Number(m.dataset.more)];
                openMenu(m, [
                    {
                        label: "Add " + T.EXPAND_STEP + " more",
                        act: function () {
                            addNeighbours(v, rr, { n: T.EXPAND_STEP });
                        },
                    },
                    {
                        label: "Add all " + fmtN(rr.n),
                        act: function () {
                            addAll(v, rr);
                        },
                    },
                    {
                        label: "Pick…",
                        act: function () {
                            pickNeighbours(v, rr);
                        },
                    },
                ]);
            } else if (l) {
                var rl = rels[Number(l.dataset.lit)];
                LIT = {};
                neighboursAlong(v, rl.x.edge.label, rl.x.direction).forEach(function (id) {
                    LIT[id] = true;
                });
                markSelection();
                say(plural(Object.keys(LIT).length, "neighbour") + " lit on the canvas.");
            }
        };
    }

    async function addNeighbours(v, r, how) {
        var key = v.id + "|" + r.x.edge.label + "|" + r.x.direction;
        if (BUSY[key]) return;
        var step = { expand: v.label, key: v.key, edge: r.x.edge.label, dir: r.x.direction };
        if (how.pick) step.pick = how.pick;
        else {
            var at = how.all ? 0 : fetchedAlong(v, r.x.edge.label, r.x.direction);
            if (how.n !== T.EXPAND_STEP) step.n = how.n;
            if (at) step.at = at;
        }
        BUSY[key] = true;
        clearBanner();
        if (SELECTED === v.id && TAB === "neighbours") renderInspector();
        try {
            await pushStep(step);
            var info = STEP_INFO[CUR];
            say("Added " + fmtN(info.added) + " " + T.labelNoun(r.other, info.added) + ".");
        } catch (err) {
            showBanner(err);
        } finally {
            delete BUSY[key];
            if (SELECTED === v.id) renderInspector();
        }
    }

    function addAll(v, r) {
        var n = Math.min(r.n, T.PICK_CAP);
        var go = function () {
            addNeighbours(v, r, { n: n, all: true });
        };
        var capped = r.n > T.PICK_CAP ? " Traverse reads the first " + fmtN(T.PICK_CAP) + "." : "";
        if (r.n > T.CONFIRM_ALL)
            showModal(
                "<h2>Add all " + fmtN(r.n) + " " + esc(T.labelNoun(r.other, r.n)) + "?</h2>",
                "<p>That many dots are hard to read as a drawing; Table view lists them all." + capped + " The canvas holds " + fmtN(T.MAX_VERTICES) + " vertices.</p>",
                [{ label: "Cancel" }, { label: "Add " + fmtN(n), primary: true, act: go }],
            );
        else go();
    }

    function pickNeighbours(v, r) {
        showModal(
            "<h2>Pick " + esc(T.labelNoun(r.other, 2)) + "</h2>",
            '<input id="pick-search" placeholder="Filter by name or key" aria-label="Filter" style="width:100%;box-sizing:border-box;height:32px;padding:0 9px;border:1px solid var(--t-border);border-radius:5px;background:var(--t-surface);color:var(--t-strong)"/><div class="t-pick-list" id="pick-list"><p class="t-none">Reading ' + esc(T.labelNoun(r.other, 2)) + "…</p></div>",
            [
                { label: "Cancel" },
                {
                    label: "Add selected",
                    primary: true,
                    act: function () {
                        var keys = [];
                        $("pick-list").querySelectorAll("input:checked:not(:disabled)").forEach(function (cb) {
                            keys.push(JSON.parse(cb.value));
                        });
                        if (!keys.length) return false;
                        addNeighbours(v, r, { pick: keys });
                    },
                },
            ],
        );
        readNeighbours(v, r.x.edge, r.x.direction, { limit: T.PICK_CAP, offset: 0 }).then(
            function (page) {
                var rows = page.rows;
                var otherLabel = r.other;
                var hidProp = T.humanIdProp(MODEL, otherLabel);
                var items = rows.slice(0, T.PICK_CAP).map(function (row) {
                    return T.vertexFromRow(MODEL, otherLabel, row);
                });
                var paint = function () {
                    var list = $("pick-list");
                    if (!list) return;
                    var f = ($("pick-search") ? $("pick-search").value : "").toLowerCase();
                    list.innerHTML =
                        items
                            .filter(function (w) {
                                return !f || w.name.toLowerCase().indexOf(f) >= 0 || w.key.join(" ").toLowerCase().indexOf(f) >= 0;
                            })
                            .map(function (w) {
                                var on = G.vertices.has(w.id);
                                return '<label class="' + (on ? "on-canvas" : "") + '"><input type="checkbox" value="' + esc(T.keyText(w.key)) + '"' + (on ? " checked disabled" : "") + " />" + esc(w.name) + '<span class="k">' + esc(hidProp ? w.key.join(" · ") : "") + (on ? " · on canvas" : "") + "</span></label>";
                            })
                            .join("") || '<p class="t-none">Nothing matches.</p>';
                };
                paint();
                if ($("pick-search")) {
                    $("pick-search").addEventListener("input", paint);
                    $("pick-search").focus();
                }
            },
            function (err) {
                var list = $("pick-list");
                if (list) list.innerHTML = '<p class="t-none">Couldn’t read them: ' + esc(err.message || err) + "</p>";
            },
        );
    }

    function openGroup(gr, anchor) {
        var items = gr.ids
            .map(function (id) {
                return G.vertices.get(id);
            })
            .filter(Boolean)
            .sort(function (a, b) {
                return String(a.name).localeCompare(String(b.name));
            });
        openMenu(
            anchor,
            items.map(function (w) {
                return {
                    label: w.name,
                    act: function () {
                        PROMOTED[w.id] = true;
                        redrawOnly(false);
                        select(w.id, { open: true });
                    },
                };
            }),
            { search: "Find among " + fmtN(items.length) + "…" },
        );
    }

    // ------------------------------------------------------------------ table view

    function setView(view) {
        VIEW = view;
        var g = view === "graph";
        $("view-graph").setAttribute("aria-pressed", String(g));
        $("view-table").setAttribute("aria-pressed", String(!g));
        $("table").hidden = g;
        $("svg").style.visibility = g ? "" : "hidden";
        ["legend", "zoom", "layout-btn", "names-btn", "hint"].forEach(function (id) {
            $(id).style.display = g ? "" : "none";
        });
        if (!g) renderTable();
        else if (G.vertices.size) settle({ fit: !Object.keys(DISP).length });
        writeUrl();
    }
    $("view-graph").addEventListener("click", function () {
        setView("graph");
    });
    $("view-table").addEventListener("click", function () {
        setView("table");
    });

    function renderTable() {
        if (VIEW !== "table") return;
        var rows = [];
        G.vertices.forEach(function (v) {
            if (HIDDEN[v.label]) return;
            var parent = v.parent && G.vertices.get(v.parent);
            rows.push({
                v: v,
                name: v.name,
                label: v.label,
                step: (v.step === null || v.step === undefined ? 0 : v.step) + 1,
                via: v.via ? (v.via.dir === "out" ? v.via.edge + " →" : "← " + v.via.edge) + (parent ? " from " + parent.name : "") : "",
                key: v.key.join(" · "),
            });
        });
        var c = TABLE_SORT.col;
        rows.sort(function (a, b) {
            var x = a[c];
            var y = b[c];
            var r = typeof x === "number" ? x - y : String(x).localeCompare(String(y));
            return r * TABLE_SORT.dir || String(a.name).localeCompare(String(b.name));
        });
        var cols = [
            ["name", "Name"],
            ["label", "Label"],
            ["step", "Step added"],
            ["via", "Via relationship"],
            ["key", "Key"],
        ];
        $("table").innerHTML =
            '<table class="t-table"><thead><tr>' +
            cols
                .map(function (col) {
                    var sorted = TABLE_SORT.col === col[0];
                    return '<th aria-sort="' + (sorted ? (TABLE_SORT.dir > 0 ? "ascending" : "descending") : "none") + '"><button data-sort="' + col[0] + '">' + col[1] + (sorted ? (TABLE_SORT.dir > 0 ? " ↑" : " ↓") : "") + "</button></th>";
                })
                .join("") +
            "</tr></thead><tbody>" +
            (rows.length
                ? rows
                      .map(function (r) {
                          return '<tr data-id="' + esc(r.v.id) + '" tabindex="0" class="' + (r.v.id === SELECTED ? "sel" : "") + '"><td>' + esc(r.name) + '</td><td><span class="lb">' + markSvg(r.label) + esc(r.label) + "</span></td><td>" + r.step + '</td><td class="mono">' + esc(r.via) + '</td><td class="mono">' + esc(r.key) + "</td></tr>";
                      })
                      .join("")
                : '<tr><td colspan="5" style="color:var(--t-muted)">Nothing on the canvas yet.</td></tr>') +
            "</tbody></table>";
    }
    $("table").addEventListener("click", function (e) {
        var s = e.target.closest("[data-sort]");
        if (s) {
            TABLE_SORT = { col: s.dataset.sort, dir: TABLE_SORT.col === s.dataset.sort ? -TABLE_SORT.dir : 1 };
            return renderTable();
        }
        var tr = e.target.closest("tr[data-id]");
        if (tr) select(tr.dataset.id, { open: true });
    });
    $("table").addEventListener("keydown", function (e) {
        var tr = e.target.closest("tr[data-id]");
        if (tr && e.key === "Enter") select(tr.dataset.id, { open: true });
    });

    // ------------------------------------------------------------------ menus, modal

    var POP_ANCHOR = null;
    function closePop() {
        $("pop").hidden = true;
        if (POP_ANCHOR && POP_ANCHOR.setAttribute) POP_ANCHOR.setAttribute("aria-expanded", "false");
        POP_ANCHOR = null;
    }
    // items: [{label, html, act, checked, current, disabled, sub, mono, sep}]
    function openMenu(anchor, items, opts) {
        opts = opts || {};
        if (!$("pop").hidden && POP_ANCHOR === anchor) return closePop();
        closePop();
        POP_ANCHOR = anchor;
        if (anchor.setAttribute) anchor.setAttribute("aria-expanded", "true");
        var pop = $("pop");
        var paint = function (f) {
            f = (f || "").toLowerCase();
            var html = "";
            items.forEach(function (it, i) {
                if (it.sep) {
                    if (!f) html += "<hr/>";
                    return;
                }
                if (f && String(it.label).toLowerCase().indexOf(f) < 0) return;
                html +=
                    '<button class="mi' + (it.mono ? " mono" : "") + '" role="menuitem" data-i="' + i + '"' + (it.disabled ? " disabled" : "") + (it.current ? ' aria-current="true"' : "") + ">" +
                    (opts.checks ? '<span class="ck">' + (it.checked ? "✓" : "") + "</span>" : "") + (it.html || esc(it.label)) + (it.sub ? '<span class="k">' + esc(it.sub) + "</span>" : "") + "</button>";
            });
            $("pop-items").innerHTML = html || '<div class="m">Nothing matches.</div>';
        };
        pop.innerHTML = (opts.search ? '<input id="pop-search" placeholder="' + esc(opts.search) + '" aria-label="Filter"/>' : "") + '<div id="pop-items" role="menu"></div>';
        paint("");
        pop.hidden = false;
        var r = anchor.getBoundingClientRect();
        var left = Math.min(r.left, window.innerWidth - pop.offsetWidth - 8);
        var top = r.bottom + 6;
        if (top + pop.offsetHeight > window.innerHeight - 8) top = Math.max(8, r.top - pop.offsetHeight - 6);
        pop.style.left = Math.max(8, left) + "px";
        pop.style.top = top + "px";
        $("pop-items").onclick = function (e) {
            var b = e.target.closest("[data-i]");
            if (!b) return;
            var it = items[Number(b.dataset.i)];
            closePop();
            if (it && it.act) it.act();
        };
        $("pop-items").onkeydown = function (e) {
            if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
            e.preventDefault();
            var all = Array.prototype.slice.call($("pop-items").querySelectorAll("[data-i]:not(:disabled)"));
            var i = all.indexOf(document.activeElement);
            var next = all[(i + (e.key === "ArrowDown" ? 1 : -1) + all.length) % all.length];
            if (next) next.focus();
        };
        if (opts.search) {
            $("pop-search").addEventListener("input", function (e) {
                paint(e.target.value);
            });
            $("pop-search").addEventListener("keydown", function (e) {
                if (e.key === "Enter") {
                    var first = $("pop-items").querySelector("[data-i]:not(:disabled)");
                    if (first) first.click();
                } else if (e.key === "ArrowDown") {
                    e.preventDefault();
                    var f = $("pop-items").querySelector("[data-i]:not(:disabled)");
                    if (f) f.focus();
                }
            });
            $("pop-search").focus();
        } else {
            var first = $("pop-items").querySelector("[data-i]:not(:disabled)");
            if (first) first.focus();
        }
    }
    document.addEventListener("click", function (e) {
        if (!$("pop").hidden && !$("pop").contains(e.target) && !(POP_ANCHOR && POP_ANCHOR.contains && POP_ANCHOR.contains(e.target))) closePop();
    });
    window.addEventListener("resize", closePop);

    var MODAL_RETURN = null;
    // buttons: [{label, primary, act(btn) -> false keeps it open}]
    function showModal(headHtml, bodyHtml, buttons) {
        MODAL_RETURN = document.activeElement;
        buttons = buttons || [];
        var m = $("modal");
        m.innerHTML =
            '<div class="t-modal-head">' + headHtml + '<button class="t-icon" data-close aria-label="Close"><svg width="12" height="12" viewBox="0 0 14 14" aria-hidden="true"><path d="M3 3l8 8M11 3l-8 8" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg></button></div>' +
            '<div class="t-modal-body">' + bodyHtml + "</div>" +
            (buttons.length
                ? '<div class="t-modal-foot">' +
                  buttons
                      .map(function (b, i) {
                          return '<button class="t-btn' + (b.primary ? " primary" : "") + '" data-b="' + i + '">' + esc(b.label) + "</button>";
                      })
                      .join("") +
                  "</div>"
                : "");
        var h = m.querySelector("h2");
        if (h) {
            h.id = "modal-title";
            m.setAttribute("aria-labelledby", "modal-title");
        }
        $("scrim").hidden = false;
        m.onclick = function (e) {
            if (e.target.closest("[data-close]")) return closeModal();
            var b = e.target.closest("[data-b]");
            if (!b) return;
            var def = buttons[Number(b.dataset.b)];
            if (def.act && def.act(b) === false) return;
            closeModal();
        };
        var focus = m.querySelector(".t-btn.primary") || m.querySelector("[data-close]");
        if (focus) focus.focus();
    }
    function closeModal() {
        $("scrim").hidden = true;
        $("modal").innerHTML = "";
        if (MODAL_RETURN && MODAL_RETURN.focus) MODAL_RETURN.focus();
    }
    $("scrim").addEventListener("click", function (e) {
        if (e.target === $("scrim")) closeModal();
    });

    // ------------------------------------------------------------------ canvas menus

    var LAYOUT_NAMES = { step: "by step", force: "force", hier: "hierarchy" };
    function renderControls() {
        $("layout-btn").textContent = "Layout: " + LAYOUT_NAMES[LAYOUT_MODE] + " ▾";
        $("names-btn").textContent = "Names: " + NAMES + " ▾";
    }
    $("layout-btn").addEventListener("click", function (e) {
        e.stopPropagation();
        var pick = function (mode) {
            return function () {
                LAYOUT_MODE = mode;
                renderControls();
                redrawOnly(true);
                writeUrl();
            };
        };
        openMenu(
            $("layout-btn"),
            [
                { label: "By step", sub: "the walk, left to right", checked: LAYOUT_MODE === "step", act: pick("step") },
                { label: "Force", sub: "clusters", checked: LAYOUT_MODE === "force", act: pick("force") },
                { label: "Hierarchy", sub: "steps as columns", checked: LAYOUT_MODE === "hier", act: pick("hier") },
                { sep: true },
                {
                    label: "Reset layout",
                    disabled: !Object.keys(PINNED).length && !Object.keys(PROMOTED).length,
                    act: function () {
                        PINNED = {};
                        PROMOTED = {};
                        redrawOnly(true);
                    },
                },
            ],
            { checks: true },
        );
    });
    $("names-btn").addEventListener("click", function (e) {
        e.stopPropagation();
        var pick = function (mode) {
            return function () {
                NAMES = mode;
                renderControls();
                placeNamesNow();
                writeUrl();
            };
        };
        openMenu(
            $("names-btn"),
            [
                { label: "Auto", sub: "the walk, and what fits", checked: NAMES === "auto", act: pick("auto") },
                { label: "All", sub: "every one that fits", checked: NAMES === "all", act: pick("all") },
                { label: "None", sub: "hover to see a name", checked: NAMES === "none", act: pick("none") },
            ],
            { checks: true },
        );
    });

    // ------------------------------------------------------------------ find

    var FIND_LABEL = null;
    var FIND_SEQ = 0;
    var FIND_ROWS = [];
    var FIND_ON = 0;
    var FIND_TIMER = null;

    function setFindLabel(label) {
        if (!MODEL || !MODEL.vertices[label] || !MODEL.vertices[label].traversable) return;
        FIND_LABEL = label;
        store("opteryx-traverse-label:" + GRAPH, label);
        $("find-label-name").textContent = label;
        $("find-dot").innerHTML = markSvg(label);
        $("find-dot").style.background = "none";
        $("find-dot").style.width = "auto";
        $("find-dot").style.height = "auto";
        FIND_ROWS = [];
        if ($("find-text").value.trim()) runFind();
    }

    $("find-label").addEventListener("click", function (e) {
        e.stopPropagation();
        if (!MODEL) return;
        openMenu(
            $("find-label"),
            Object.keys(MODEL.vertices).map(function (l) {
                var v = MODEL.vertices[l];
                return {
                    label: l,
                    html: markSvg(l) + esc(l),
                    sub: v.traversable ? "" : "no key property",
                    disabled: !v.traversable,
                    current: l === FIND_LABEL,
                    act: function () {
                        setFindLabel(l);
                        $("find-text").focus();
                    },
                };
            }),
        );
    });

    function closeFind() {
        $("find-list").hidden = true;
        $("find-text").setAttribute("aria-expanded", "false");
        $("find-text").removeAttribute("aria-activedescendant");
    }

    function paintFind(state) {
        var list = $("find-list");
        list.hidden = false;
        $("find-text").setAttribute("aria-expanded", "true");
        if (state === "busy") {
            list.innerHTML = '<div class="m">Searching ' + esc(T.labelNoun(FIND_LABEL, 2)) + "…</div>";
            return;
        }
        if (!FIND_ROWS.length) {
            list.innerHTML = '<div class="m">No ' + esc(FIND_LABEL) + " matches.</div>";
            return;
        }
        var hidProp = T.humanIdProp(MODEL, FIND_LABEL);
        list.innerHTML =
            '<div class="grp">' + esc(FIND_LABEL) + "</div>" +
            FIND_ROWS.map(function (row, i) {
                var v = T.vertexFromRow(MODEL, FIND_LABEL, row);
                var on = G.vertices.has(v.id);
                return (
                    '<button role="option" id="find-opt-' + i + '" aria-selected="' + (i === FIND_ON) + '" data-i="' + i + '" class="' + (i === FIND_ON ? "on" : "") + '">' +
                    markSvg(FIND_LABEL) + esc(v.name) + '<span class="k">' + esc(hidProp ? v.key.join(" · ") : "") + (on ? (hidProp ? " · " : "") + "on canvas" : "") + "</span></button>"
                );
            }).join("");
        $("find-text").setAttribute("aria-activedescendant", "find-opt-" + FIND_ON);
        list.querySelectorAll("button").forEach(function (b) {
            b.addEventListener("mousedown", function (e) {
                e.preventDefault();
                pick(Number(b.dataset.i));
            });
        });
    }

    function runFind() {
        var text = $("find-text").value.trim();
        if (!FIND_LABEL || !text) return closeFind();
        var seq = ++FIND_SEQ;
        paintFind("busy");
        clearBanner();
        readFind(FIND_LABEL, text).then(
            function (rows) {
                if (seq !== FIND_SEQ) return;
                FIND_ROWS = rows;
                FIND_ON = 0;
                paintFind();
            },
            function (err) {
                if (seq !== FIND_SEQ) return;
                closeFind();
                showBanner(err);
            },
        );
    }

    // Spec §6: a vertex on the canvas is selected and centred; any other
    // starts a new walk, asking first if the current one has gone anywhere.
    function pick(i) {
        var row = FIND_ROWS[i];
        if (!row) return;
        var label = FIND_LABEL;
        var v = T.vertexFromRow(MODEL, label, row);
        closeFind();
        $("find-text").value = "";
        $("find-text").blur();
        chooseStart(label, row, v);
    }

    function chooseStart(label, row, v) {
        if (G.vertices.has(v.id)) {
            select(v.id, { open: true, centre: VIEW === "graph" });
            return;
        }
        var go = function () {
            if (CUR >= 1) history.pushState(null, "", window.location.href);
            startWalk(label, row);
        };
        if (CUR >= 1) showModal("<h2>Start a new walk from " + esc(v.name) + "?</h2>", "<p>Your current walk stays in history: Back returns to it.</p>", [{ label: "Cancel" }, { label: "Start new walk", primary: true, act: go }]);
        else go();
    }

    $("find-text").addEventListener("input", function () {
        clearTimeout(FIND_TIMER);
        FIND_TIMER = setTimeout(runFind, 300);
    });
    $("find-text").addEventListener("focus", function () {
        if (FIND_ROWS.length && $("find-text").value.trim()) paintFind();
    });
    $("find-text").addEventListener("blur", function () {
        setTimeout(closeFind, 120);
    });
    $("find-text").addEventListener("keydown", function (e) {
        if (e.key === "Enter") {
            e.preventDefault();
            if (!$("find-list").hidden && FIND_ROWS.length) pick(FIND_ON);
            else {
                clearTimeout(FIND_TIMER);
                runFind();
            }
        } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            if ($("find-list").hidden || !FIND_ROWS.length) return;
            e.preventDefault();
            FIND_ON = (FIND_ON + (e.key === "ArrowDown" ? 1 : -1) + FIND_ROWS.length) % FIND_ROWS.length;
            paintFind();
        } else if (e.key === "Escape") {
            closeFind();
            $("find-text").blur();
        }
    });

    function renderExamples() {
        var ex = (HINT.examples || []).filter(function (x) {
            return MODEL && MODEL.vertices[x.label];
        });
        $("examples").innerHTML = ex
            .map(function (x, i) {
                return '<button class="t-btn sm" data-ex="' + i + '">' + markSvg(x.label) + esc(x.name) + "</button>";
            })
            .join("");
        $("empty-text").textContent = ex.length ? "Search above by name or key, or start from one of these:" : "Search above by name or key. Then add its neighbours, one relationship at a time.";
        $("examples").onclick = function (e) {
            var b = e.target.closest("[data-ex]");
            if (!b) return;
            var x = ex[Number(b.dataset.ex)];
            b.disabled = true;
            readVertex(x.label, x.key).then(
                function (rows) {
                    b.disabled = false;
                    if (!rows.length) return showBanner(new Error(x.name + " isn't in this graph any more."));
                    startWalk(x.label, rows[0]);
                },
                function (err) {
                    b.disabled = false;
                    showBanner(err);
                },
            );
        };
    }

    // ------------------------------------------------------------------ header, footer

    function openInEditor(sql) {
        if (!sql) return;
        try {
            sessionStorage.setItem("opteryx_editor_handoff", sql);
        } catch (e) {
            /* storage blocked */
        }
        var p = new URLSearchParams();
        ["dev", "debug"].forEach(function (flag) {
            if (PARAMS.get(flag)) p.set(flag, PARAMS.get(flag));
        });
        var qs = p.toString();
        window.location.href = "/studio/" + (qs ? "?" + qs : "");
    }
    $("open-sql").addEventListener("click", function () {
        openInEditor(LAST_SQL);
    });
    $("copy-link").addEventListener("click", function () {
        writeUrl();
        copyText(window.location.href, $("copy-link"), "Link copied");
    });
    $("clear-btn").addEventListener("click", function () {
        if (CUR >= 1) history.pushState(null, "", window.location.href);
        STEPS = [];
        CUR = -1;
        G = T.createGraph();
        STEP_INFO = [];
        PINNED = {};
        PROMOTED = {};
        LIT = {};
        DISP = {};
        SELECTED = null;
        afterWalkChange({});
        clearBanner();
        $("find-text").focus();
    });
    $("copy-sql").addEventListener("click", function () {
        copyText(LAST_SQL, $("copy-sql"));
    });
    $("last-sql").addEventListener("click", function () {
        if (!LAST_SQL) return;
        showModal("<h2>Last statement</h2>", '<pre class="t-pre">' + esc(LAST_SQL) + "</pre>", [
            {
                label: "Copy",
                act: function (b) {
                    copyText(LAST_SQL, b);
                    return false;
                },
            },
            {
                label: "Open as SQL",
                primary: true,
                act: function () {
                    openInEditor(LAST_SQL);
                },
            },
        ]);
    });
    var KIND_NAMES = { find: "Find", edges: "Neighbours' keys", vertices: "Neighbours", count: "Count neighbours", vertex: "Read a vertex" };
    // A URL as people read it: the query options decoded.
    function readableUrl(url) {
        try {
            return decodeURIComponent(url.replace(ODATA_BASE.replace(/\/$/, ""), ""));
        } catch (e) {
            return url;
        }
    }
    $("queries-btn").addEventListener("click", function () {
        if (!QUERY_LOG.length) return;
        showModal(
            "<h2>" + plural(QUERY_LOG.length, "read") + " this visit</h2>",
            '<p class="t-q-note">Traverse reads through OData. Open as SQL hands over the statement each step means.</p>' +
                QUERY_LOG.map(function (q, i) {
                    return (
                        '<div class="t-q"><div class="t-q-head"><span>' + (i + 1) + ". " + esc(KIND_NAMES[q.kind] || "Read") + '</span><span class="t-spacer"></span>' +
                        '<button class="t-btn xs" data-qcopy="' + i + '">Copy URL</button>' +
                        (q.sql ? '<button class="t-btn xs" data-qopen="' + i + '">Open as SQL</button>' : "") +
                        '</div><pre class="t-pre">GET ' + esc(readableUrl(q.url)) + "</pre></div>"
                    );
                }).join(""),
            [{ label: "Close", primary: true }],
        );
        $("modal").querySelector(".t-modal-body").addEventListener("click", function (e) {
            var c = e.target.closest("[data-qcopy]");
            if (c) copyText(QUERY_LOG[Number(c.dataset.qcopy)].url, c);
            var o = e.target.closest("[data-qopen]");
            if (o) openInEditor(QUERY_LOG[Number(o.dataset.qopen)].sql);
        });
    });

    // graph picker: the property graphs this person can read
    var GRAPHS = null;
    function openGraphPicker() {
        var go = function (g) {
            return function () {
                var p = new URLSearchParams();
                p.set("graph", g);
                ["dev", "debug"].forEach(function (flag) {
                    if (PARAMS.get(flag)) p.set(flag, PARAMS.get(flag));
                });
                window.location.href = window.location.pathname + "?" + p.toString();
            };
        };
        var show = function () {
            openMenu(
                $("graph-btn"),
                GRAPHS.length
                    ? GRAPHS.map(function (g) {
                          return { label: g, mono: true, current: g === GRAPH, act: go(g) };
                      })
                    : [{ label: "You can't read any property graph yet.", disabled: true }],
                { search: "Find a graph…" },
            );
        };
        if (GRAPHS) return show();
        authFetch(ODATA_BASE + "/", { headers: { Accept: "application/json" } })
            .then(function (resp) {
                return resp.json();
            })
            .then(function (body) {
                GRAPHS = (body.value || [])
                    .filter(function (it) {
                        return it && typeof it.name === "string" && it.source === "PropertyGraph";
                    })
                    .map(function (it) {
                        return it.name.toLowerCase();
                    })
                    .sort();
                show();
            })
            .catch(function () {
                showBanner(new Error("Couldn't read the list of graphs."));
            });
    }
    $("graph-btn").addEventListener("click", function (e) {
        e.stopPropagation();
        openGraphPicker();
    });

    // ------------------------------------------------------------------ keyboard

    function typing() {
        var a = document.activeElement;
        return a && (/^(INPUT|SELECT|TEXTAREA)$/.test(a.tagName) || a.isContentEditable);
    }
    function showShortcuts() {
        var keys = [
            ["/", "Find a vertex"],
            ["Tab", "Move between vertices, the walk first"],
            ["Enter", "Select the focused vertex"],
            ["E", "Add from the first relationship"],
            ["Backspace", "Go back one step"],
            ["F", "Fit the drawing"],
            ["+ / −", "Zoom in, out"],
            ["Esc", "Close a menu or the panel"],
            ["?", "These shortcuts"],
        ];
        showModal(
            "<h2>Keyboard shortcuts</h2>",
            '<dl class="t-keys">' +
                keys
                    .map(function (k) {
                        return "<dt><kbd>" + esc(k[0]) + "</kbd></dt><dd>" + esc(k[1]) + "</dd>";
                    })
                    .join("") +
                "</dl>",
            [{ label: "Close", primary: true }],
        );
    }
    document.addEventListener("keydown", function (e) {
        if (e.key === "Escape") {
            if (!$("scrim").hidden) return closeModal();
            if (!$("pop").hidden) return closePop();
            if ($("side").classList.contains("open")) return closeSidePanel();
            if (SELECTED && !typing()) return select(null);
            return;
        }
        if (typing() || e.metaKey || e.ctrlKey || e.altKey || !$("scrim").hidden) return;
        if (e.key === "/") {
            e.preventDefault();
            $("find-text").focus();
        } else if (e.key === "?") {
            e.preventDefault();
            showShortcuts();
        } else if (e.key === "Backspace") {
            if (CUR > 0) {
                e.preventDefault();
                goToStep(CUR - 1);
            }
        } else if (e.key === "f" || e.key === "F") {
            if (VIEW === "graph") fit();
        } else if (e.key === "+" || e.key === "=") {
            zoomBy(1.3);
        } else if (e.key === "-" || e.key === "_") {
            zoomBy(1 / 1.3);
        } else if (e.key === "e" || e.key === "E") {
            var first = $("inspector").hidden ? null : $("inspector").querySelector("[data-add], [data-more]");
            if (first) {
                e.preventDefault();
                first.click();
            }
        }
    });

    // ------------------------------------------------------------------ URL

    function writeUrl() {
        var p = new URLSearchParams();
        if (GRAPH) p.set("graph", GRAPH);
        var walk = STEPS.slice(0, CUR + 1);
        if (walk.length) p.set("trail", T.encodeTrail(walk));
        var sv = SELECTED && G.vertices.get(SELECTED);
        if (sv) p.set("sel", T.encodeTrail([{ find: sv.label, key: sv.key }]));
        if (LAYOUT_MODE !== "step") p.set("layout", LAYOUT_MODE);
        if (NAMES !== "auto") p.set("names", NAMES);
        if (VIEW === "table") p.set("view", "table");
        var hidden = Object.keys(HIDDEN).filter(function (l) {
            return HIDDEN[l];
        });
        if (hidden.length) p.set("hide", hidden.join(","));
        ["dev", "debug"].forEach(function (flag) {
            if (PARAMS.get(flag)) p.set(flag, PARAMS.get(flag));
        });
        history.replaceState(null, "", window.location.pathname + "?" + p.toString());
    }

    // Back returns to a walk left by Start over or a new Find: the page reads it again.
    window.addEventListener("popstate", function () {
        window.location.reload();
    });

    // ------------------------------------------------------------------ start

    async function start() {
        renderControls();
        setView(VIEW);
        renderTrail();
        renderStats();
        if (!GRAPH) {
            $("empty-title").textContent = "Choose a graph";
            $("empty-text").textContent = "Pick a property graph to walk from the list above.";
            $("find-text").disabled = true;
            openGraphPicker();
            return;
        }
        $("graph-name").textContent = GRAPH;
        document.title = "Traverse " + GRAPH + " — Opteryx";
        var parts = GRAPH.split(".");
        if (parts.length !== 3) {
            showBanner(new Error("A graph is named workspace.collection.name; “" + GRAPH + "” isn't."));
            return;
        }
        try {
            await window.opteryxSessionReady;
        } catch (e) {
            /* never rejects */
        }
        var rows;
        try {
            rows = await track(window.OpteryxPropertyGraph.fetchStructure(ODATA_BASE + "/" + parts.map(encodeURIComponent).join("/"), authFetch));
        } catch (err) {
            showBanner(new Error("Couldn't read " + GRAPH + "'s structure: " + (err && err.message ? err.message : "the read failed") + "."));
            return;
        }
        MODEL = T.parseStructure(rows);
        var labels = Object.keys(MODEL.vertices);
        if (!labels.length) {
            showBanner(new Error(GRAPH + " has no vertex tables to walk."));
            return;
        }
        loadLabelOrder();
        (PARAMS.get("hide") || "").split(",").forEach(function (l) {
            if (MODEL.vertices[l]) HIDDEN[l] = true;
        });
        var pref = store("opteryx-traverse-label:" + GRAPH);
        var firstOk = labels.filter(function (l) {
            return MODEL.vertices[l].traversable;
        })[0];
        var startLabel = [pref, HINT.label, firstOk].filter(function (l) {
            return l && MODEL.vertices[l] && MODEL.vertices[l].traversable;
        })[0];
        if (startLabel) setFindLabel(startLabel);
        renderExamples();
        renderSide();
        var steps = T.decodeTrail(PARAMS.get("trail"));
        if (steps.length) {
            STEPS = steps;
            try {
                await rebuild(steps.length - 1);
            } catch (err) {
                showBanner(err);
                STEPS = STEPS.slice(0, STEP_INFO.length);
                CUR = STEPS.length - 1;
            }
            var sel = T.decodeTrail(PARAMS.get("sel"))[0];
            var selId = sel && T.vertexId(sel.find, sel.key);
            SELECTED = selId && G.vertices.has(selId) ? selId : STEP_INFO[CUR] ? STEP_INFO[CUR].from : null;
            afterWalkChange({ fit: true });
        } else {
            $("find-text").focus();
        }
    }

    start();
})();
