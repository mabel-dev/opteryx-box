/* studio-explore.js — the Explore page (static/studio/explore.html).
 *
 * A faceted explorer for one table or view, opened from the dataset tree's
 * row menu (or manage-dataset) as /studio/explore.html?dataset=ws.coll.name.
 * Design record: EXPLORE-DESIGN.md (§13: the Dec 9 2026 redesign). The
 * mockup it first grew from is static/studio/explore.preview.html.
 *
 * How a visit works:
 *   1. $metadata (free: no query, no billing) gives column types, the key and
 *      the snapshot id: ?version= (current, previous, a tag, an id) resolved
 *      to one snapshot, which every later read is pinned to.
 *   2. $metadata's statistics give each column's distinct count, null
 *      count, min/max and list shape. Whatever they lack is profiled from a
 *      sample of rows read through OData (so it works signed out); only a
 *      dataset OData can't describe falls back to a SQL profiling query.
 *      Cached in localStorage by snapshot, so a dataset is profiled once per
 *      commit per browser.
 *   3. The profile picks the layout: value / list / range facets, the time
 *      column, the table's columns, and the columns with a known meaning (an
 *      HTTP status, an outcome, a method, a duration, a path).
 *   4. Every change of view sends the rows, histogram and facet reads
 *      together, as OData requests in parallel. Each facet applies every
 *      filter except its own. Results are cached by request for the visit,
 *      so going back to a view is free.
 *
 * Nothing here writes Studio history. "Open as SQL" hands the rows query
 * to the editor through the same sessionStorage handoff workflows.js uses.
 *
 * Billing: these are ordinary reads, billed as such (decided 2026-12-08):
 * at least 10 MB per dataset each, so the page says how many a view costs.
 * That is also why nothing polls: new rows are counted only when asked.
 */
(function () {
    "use strict";

    // ------------------------------------------------------------------
    // Config and plumbing
    // ------------------------------------------------------------------
    var CFG = window.OPTERYX_CONFIG || {};
    var JOBS_BASE = CFG.JOBS_BASE_URL || "https://jobs.opteryx.app";
    var ODATA_BASE = CFG.ODATA_BASE_URL || "https://odata.opteryx.app/api/v4";
    var PARAMS = new URLSearchParams(window.location.search);
    var IS_DEV = PARAMS.get("dev") === "1";
    var DAY = 86400000;
    var HOUR = 3600000;
    var MIN = 60000;
    var NULLKEY = "\u0000";
    var POLL_TIMEOUT_MS = 120000;
    var PROFILE_TTL_MS = 6 * 60 * 60 * 1000; // only when there is no snapshot id
    var QUOTA = { values: 5, list: 2, range: 2 };
    var PAGE = 100; // rows in the table's first read
    var MORE = 500; // rows each further read adds, as the reader scrolls
    var MORE_AT = 0.7; // read more once this share of what's loaded is scrolled past
    var FACET_TOP = 25; // values a facet query returns
    var FACET_SHOWN = 6; // values shown before "Show all"
    var DOWNLOAD_CAP = 10000;
    var SPLIT_MAX = 5; // groups in a split histogram, then "Other"
    var SPLIT_ELIGIBLE = 12; // a facet splits the histogram up to this many values

    var $ = function (id) {
        return document.getElementById(id);
    };

    function toLogin() {
        if (IS_DEV) return;
        try {
            if (window.OpteryxReturnTo) window.OpteryxReturnTo.remember(window.location.pathname + window.location.search);
        } catch (e) {
            /* ignore */
        }
        window.location.href = "/login.html";
    }

    // A signed-out visitor is anonymous, not a session that ended: their
    // 401s never redirect, the page says to sign in instead.
    var jobsApi = new APIAdapter("jobs", {
        baseURL: JOBS_BASE,
        unauthorizedHandler: function () {
            if (token()) toLogin();
        },
    });

    function token() {
        try {
            return TokenManager.getInstance().getAccessToken() || "";
        } catch (e) {
            return "";
        }
    }
    // Headers for an OData read: no Authorization at all when signed out,
    // so the service sees an anonymous caller, not a blank bearer token.
    function authHeaders(accept) {
        var h = {};
        var t = token();
        if (t) h.Authorization = "Bearer " + t;
        if (accept) h.Accept = accept;
        return h;
    }
    function signInError(msg) {
        var e = new Error(msg);
        e.status = 401;
        e.signIn = true;
        return e;
    }
    // A 401 after one refresh: a signed-in session has ended (go to login);
    // an anonymous visitor just can't read this (say so, stay here).
    async function fetchAuthed(url, accept) {
        var resp;
        for (var attempt = 0; attempt < 2; attempt++) {
            resp = await fetch(url, { headers: authHeaders(accept) });
            if (resp.status !== 401 || attempt || !token()) break;
            try {
                await TokenManager.getInstance().requestRefresh();
            } catch (e) {
                break;
            }
        }
        if (resp.status === 401) {
            if (token()) {
                toLogin();
                throw new Error("Your session has ended.");
            }
            throw signInError("Sign in to read " + DATASET + ".");
        }
        return resp;
    }

    function esc(s) {
        return String(s).replace(/[&<>"']/g, function (c) {
            return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
        });
    }
    function fmtN(n) {
        return Number(n).toLocaleString("en-GB");
    }
    var MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    var MONTH = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
    var WDAY = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
    var THIS_YEAR = new Date().getUTCFullYear();
    function pad(n) {
        return n < 10 ? "0" + n : "" + n;
    }
    function pad3(n) {
        return n < 10 ? "00" + n : n < 100 ? "0" + n : "" + n;
    }
    function hm(d) {
        return pad(d.getUTCHours()) + ":" + pad(d.getUTCMinutes());
    }
    function hms(ms, withMs) {
        var d = new Date(ms);
        return hm(d) + ":" + pad(d.getUTCSeconds()) + (withMs ? "." + pad3(d.getUTCMilliseconds()) : "");
    }
    function dayMon(ms, year) {
        var d = new Date(ms);
        return d.getUTCDate() + " " + MON[d.getUTCMonth()] + (year || d.getUTCFullYear() !== THIS_YEAR ? " " + d.getUTCFullYear() : "");
    }
    // "9 Dec, 15:47 UTC"
    function fmtWhen(ms) {
        return dayMon(ms) + ", " + hm(new Date(ms)) + " UTC";
    }
    // "9 Dec 2026, 15:47:04 UTC"
    function fmtFull(ms) {
        return dayMon(ms, true) + ", " + hms(ms, ms % 1000 !== 0) + " UTC";
    }
    // "9 Dec 15:47" — grid cells for timestamps that aren't the time column
    function fmtTs(ms) {
        return dayMon(ms) + " " + hm(new Date(ms));
    }
    function fmtDate(ms) {
        return dayMon(ms, true);
    }
    function fmtMonth(ms) {
        var d = new Date(ms);
        return MON[d.getUTCMonth()] + " " + d.getUTCFullYear();
    }
    function dayHeading(ms) {
        var d = new Date(ms);
        // "Wednesday 9 December": sentence case, like every other label.
        return WDAY[d.getUTCDay()] + " " + d.getUTCDate() + " " + MONTH[d.getUTCMonth()] + (d.getUTCFullYear() !== THIS_YEAR ? " " + d.getUTCFullYear() : "");
    }
    function isoZ(ms) {
        return new Date(ms).toISOString().replace(".000Z", "Z");
    }
    function isoDate(ms) {
        return new Date(ms).toISOString().slice(0, 10);
    }
    function fmtNum(v) {
        return Number.isInteger(Number(v)) ? String(Number(v)) : String(+Number(v).toFixed(2));
    }
    function key(v) {
        return v === null || v === undefined ? NULLKEY : String(v);
    }
    // NULLKEY can't sit in an attribute (the parser turns U+0000 into
    // U+FFFD), so values travel through the DOM as "~null".
    function attrV(v) {
        return v === NULLKEY ? "~null" : v;
    }
    function fromAttr(s) {
        return s === "~null" ? NULLKEY : s;
    }
    function parseTime(v, kind) {
        if (v === null || v === undefined) return null;
        var t = Date.parse(kind === "date" ? String(v).slice(0, 10) + "T00:00:00Z" : v);
        return isNaN(t) ? null : t;
    }
    function plural(n, one, many) {
        return fmtN(n) + " " + (n === 1 ? one : many || one + "s");
    }

    // ------------------------------------------------------------------
    // SQL building
    // ------------------------------------------------------------------
    var RESERVED = /^(all|and|any|array|as|asc|between|by|case|cast|check|column|create|cross|date|default|desc|distinct|drop|else|end|except|exists|false|from|full|group|having|in|inner|insert|interval|intersect|into|is|join|key|left|like|ilike|limit|natural|not|null|offset|on|or|order|outer|primary|references|right|select|set|table|then|time|timestamp|to|true|union|unique|update|user|using|value|values|when|where|with)$/i;
    function qi(name) {
        return /^[a-z_][a-z0-9_]*$/.test(name) && !RESERVED.test(name) ? name : '"' + String(name).replace(/"/g, '""') + '"';
    }
    function lit(v) {
        return "'" + String(v).replace(/'/g, "''") + "'";
    }

    // ------------------------------------------------------------------
    // Progress: a thin bar under the query bar while anything is in flight
    // ------------------------------------------------------------------
    var PENDING = 0;
    function track(p) {
        PENDING++;
        $("progress").classList.add("on");
        function done() {
            PENDING = Math.max(0, PENDING - 1);
            if (!PENDING) $("progress").classList.remove("on");
        }
        p.then(done, done);
        return p;
    }

    // ------------------------------------------------------------------
    // Jobs API: submit, then long-poll results (same protocol as Studio)
    // ------------------------------------------------------------------
    var RESULT_CACHE = new Map(); // sql or url -> Promise
    var queriesRun = 0;

    function runQuery(sql) {
        if (JOB) return Promise.reject(new Error("SQL can't read a job's results; Explore reads them through OData."));
        // The jobs service needs an identity; anonymous reads go through OData only.
        if (!token()) return Promise.reject(signInError("Sign in to profile " + DATASET + ": Explore can't read it anonymously yet."));
        if (RESULT_CACHE.has(sql)) return RESULT_CACHE.get(sql);
        var p = (async function () {
            queriesRun++;
            var job = await jobsApi.post("/api/v1/jobs", {
                sql_text: sql,
                client_info: { application_name: "opteryx-explore" },
            });
            var handle = job && job.execution_id;
            if (!handle) throw new Error("The query was not accepted.");
            var started = Date.now();
            var seen = null;
            while (Date.now() - started < POLL_TIMEOUT_MS) {
                var opts = { num_rows: 1000, offset: 0, wait: 20 };
                if (seen) opts.seen = seen;
                var resp = await jobsApi.get("/api/v1/jobs/" + encodeURIComponent(handle) + "/results", null, opts);
                if (resp && typeof resp.status === "string") {
                    if (resp.status === "FAILED" || resp.status === "CANCELLED") {
                        throw new Error(resp.error_message || "The query " + resp.status.toLowerCase() + ".");
                    }
                    seen = resp.status;
                    continue;
                }
                var cols = (resp && Array.isArray(resp.data) && resp.data) || [];
                var n = cols.reduce(function (m, c) {
                    return Math.max(m, (c.values || []).length);
                }, 0);
                var rows = [];
                for (var i = 0; i < n; i++) {
                    var o = {};
                    cols.forEach(function (c) {
                        o[c.name] = c.values && i < c.values.length ? c.values[i] : null;
                    });
                    rows.push(o);
                }
                return {
                    columns: cols.map(function (c) {
                        return { name: c.name, type: c.type };
                    }),
                    rows: rows,
                };
            }
            throw new Error("The query took longer than two minutes.");
        })();
        p.catch(function () {
            RESULT_CACHE.delete(sql); // a failure is not cached: retrying should retry
        });
        RESULT_CACHE.set(sql, p);
        return track(p);
    }

    // ------------------------------------------------------------------
    // OData: what each view runs. Reads go straight to odata.opteryx with
    // the session's token and run in parallel; the jobs queue runs one
    // person's statements one after another. Jobs keeps the profiling query
    // (OData has no COUNT(DISTINCT)), and the SQL below stays the record of
    // each view: it is what "Open as SQL" writes and what the query list
    // shows.
    // ------------------------------------------------------------------
    var USE_ODATA = false; // set once $metadata answers for this dataset
    var OD_PAGE = 100000; // the service's $top ceiling

    // The dataset's OData path. Reads are pinned to the snapshot the visit
    // resolved (dataset@<id>); `label` overrides that ("" for the unpinned
    // current version, which is what the new-rows check reads).
    function odPath(label) {
        if (JOB) return ODATA_BASE + "/job/" + encodeURIComponent(JOB);
        var at = label === undefined ? SNAPSHOT || VERSION : label;
        return ODATA_BASE + "/" + [WS, COLL].map(encodeURIComponent).join("/") + "/" + encodeURIComponent(NAME) + (at ? "@" + encodeURIComponent(at) : "");
    }
    // The SQL for the same pin. A snapshot id is a number and a tag is a
    // string literal; quoting an id would name a tag nobody registered.
    function versionClause(v) {
        if (!v) return "";
        if (v === "previous") return " VERSION AS OF PREVIOUS";
        if (/^\d+$/.test(String(v))) return " VERSION AS OF " + v;
        return " VERSION AS OF '" + String(v).replace(/'/g, "''") + "'";
    }
    function setRef() {
        if (JOB) return;
        REF = REF_BASE + versionClause(SNAPSHOT || VERSION);
    }
    async function odFetch(url) {
        var resp = await fetchAuthed(url, "application/json");
        var body = null;
        try {
            body = await resp.json();
        } catch (e) {
            /* not JSON */
        }
        if (!resp.ok) {
            var msg = body && body.error && body.error.message;
            throw new Error(msg || "the read failed (HTTP " + resp.status + ")");
        }
        return body || {};
    }
    // params: OData query options. Resolves to {rows, count}. Follows
    // nextLink for grouped results the service pages, a few pages at most.
    function runOData(params) {
        var qs = new URLSearchParams();
        Object.keys(params).forEach(function (k) {
            if (params[k] !== null && params[k] !== undefined && params[k] !== "") qs.set(k, params[k]);
        });
        var url = odPath() + "?" + qs.toString();
        if (RESULT_CACHE.has(url)) return RESULT_CACHE.get(url);
        var p = (async function () {
            queriesRun++;
            var body = await odFetch(url);
            var rows = (body.value || []).slice();
            var count = body["@odata.count"];
            for (var page = 0; body["@odata.nextLink"] && params.$top === undefined && page < 5; page++) {
                body = await odFetch(new URL(body["@odata.nextLink"], ODATA_BASE).href);
                rows = rows.concat(body.value || []);
            }
            return { rows: rows, count: count };
        })();
        p.catch(function () {
            RESULT_CACHE.delete(url);
        });
        RESULT_CACHE.set(url, p);
        return track(p);
    }
    // A view request: OData when the dataset has it, else the same view's
    // SQL through jobs.
    // OData has no quoting for identifiers, so a column named like an
    // unaliased aggregate (COUNT(*)) can't be named in a query option.
    // A view that names one reads through SQL, which quotes it.
    var OD_IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
    function odNamesOk(od) {
        var bad = COLS.filter(function (c) {
            return !OD_IDENT.test(c.name);
        });
        if (!bad.length) return true;
        return !Object.keys(od).some(function (k) {
            var v = String(od[k] || "");
            return bad.some(function (c) {
                return v.indexOf(c.name) >= 0;
            });
        });
    }
    function runView(q) {
        if (q.rows) return Promise.resolve({ rows: q.rows }); // answered by $metadata: no read
        if (USE_ODATA && q.od && odNamesOk(q.od))
            return runOData(q.od).then(
                q.map ||
                    function (r) {
                        return r;
                    },
            );
        return q.sqlMap ? runQuery(q.sql).then(q.sqlMap) : runQuery(q.sql);
    }
    function stripMeta(rows) {
        return rows.map(function (row) {
            var o = {};
            Object.keys(row).forEach(function (k) {
                if (k.charAt(0) !== "@") o[k] = row[k];
            });
            return o;
        });
    }

    function errText(err) {
        if (!err) return "something went wrong";
        if (err.body && err.body.detail) return typeof err.body.detail === "string" ? err.body.detail : JSON.stringify(err.body.detail);
        return err.message || String(err);
    }

    // ------------------------------------------------------------------
    // The dataset
    // ------------------------------------------------------------------
    // ?job=<handle> explores a finished job's results instead of a dataset:
    // the same page, reading odata's /job/{handle}, which answers $metadata and
    // the OData query options like a dataset's row route. There is no SQL for
    // it (a job's results are readable only through odata) and no versions: a
    // result is written once.
    var JOB = (function () {
        var j = (PARAMS.get("job") || "").trim();
        return /^[A-Za-z0-9_-]{8,80}$/.test(j) ? j : "";
    })();
    var DATASET = JOB || (PARAMS.get("dataset") || "").trim().toLowerCase();
    var PARTS = DATASET.split(".");
    var WS = PARTS[0],
        COLL = PARTS[1],
        NAME = PARTS.slice(2).join(".");
    // The version asked for, as manage-dataset's picker names one: "" for
    // current, "previous", a tag, or a snapshot id. The visit resolves it
    // to one snapshot id ($metadata's X-Dataset-Snapshot-Id) and every read
    // after that is pinned to that id, so a commit landing mid-visit
    // can't change the answers under the filters.
    var VERSION = (function () {
        var v = (PARAMS.get("version") || "").trim();
        return v.toLowerCase() === "current" ? "" : v.toLowerCase() === "previous" ? "previous" : v;
    })();
    var REF_BASE = ""; // the dataset as SQL, unpinned
    var REF = ""; // the dataset as SQL, pinned to SNAPSHOT
    var KEY = null; // key column, if $metadata named one
    var SNAPSHOT = null; // the snapshot every read is pinned to
    var SNAP_TS = null; // the snapshot's own time, when the service says
    var TAGS = []; // [{name, snapshotId}] from $metadata's Custom.Tags
    var HAS_PREVIOUS = true; // false once $metadata says this is the first snapshot
    // $metadata's statistics for this snapshot: { n: TotalRecords or null,
    // cols: { name: { term: value } } } with each Custom.Statistics.* term
    // under its short name. Null when $metadata didn't answer.
    var META = null;
    var ABOUT = null; // the dataset's description from $metadata (Custom.Description)
    var COLS = []; // [{name, kind:'string'|'number'|'bool'|'date'|'timestamp'|'other', type}]
    var COL = {};
    var PROFILE = []; // per column: decision etc. (see decide())
    var TOTAL = 0;
    var FACETS = []; // every facet candidate, ranked; FIELDS says which show
    var FIELDS = []; // facet columns shown in the Fields panel
    var TIMECOLS = [];
    var TIME = null;
    var MIN_TS = 0,
        MAX_TS = 0;
    var SEARCH = []; // string columns free text searches
    var DEFAULT_COLS = [];
    var RANKED_COLS = []; // the columns worth showing, best first; DEFAULT_COLS is the first nine
    var LABEL = null;
    // Columns with a known meaning; each null when the dataset has none.
    var ROLE = { status: null, outcome: null, method: null, duration: null, durUnit: "ms", path: null };
    var NOUN = "rows";

    function kindOf(type) {
        var t = String(type || "").toUpperCase();
        if (/^(VARCHAR|NVARCHAR|STRING|TEXT|CHAR)/.test(t)) return "string";
        if (/^BOOL/.test(t)) return "bool";
        if (/^DATE$/.test(t) || t === "DATE32") return "date";
        if (/^TIMESTAMP/.test(t) || t === "DATETIME") return "timestamp";
        if (/^(INT|UINT|FLOAT|DOUBLE|DECIMAL|NUMERIC|REAL|SMALLINT|BIGINT|TINYINT)/.test(t)) return "number";
        return "other";
    }
    // A VARCHAR of ISO 8601 times ("2026-12-14T00:34:47.918959+00:00") is
    // a time column a loader didn't type. $metadata's statistics say so
    // without reading a row: both bounds start like a date and every value
    // is a date's length or a timestamp's. loadProfile then reads its
    // bounds through a cast, and a column whose values don't cast (the
    // cast gives null) has no range, so it offers no time chart.
    var ISO_PREFIX = /^(1[89]|2\d)\d\d-[01]\d/;
    function isoText(st) {
        var lo = Number(st.MinLength),
            hi = Number(st.MaxLength);
        return ISO_PREFIX.test(st.MinPrefix || "") && ISO_PREFIX.test(st.MaxPrefix || "") && lo >= 10 && hi <= 35 && !st.ContentType;
    }
    // The time column in a query: an ISO text column through a cast.
    function odT(col) {
        return COL[col] && COL[col].iso ? "cast(" + col + ",Edm.DateTimeOffset)" : col;
    }
    function sqlT(col) {
        return COL[col] && COL[col].iso ? "CAST(" + qi(col) + " AS TIMESTAMP)" : qi(col);
    }
    var EDM = {
        "Edm.String": "VARCHAR",
        "Edm.Boolean": "BOOLEAN",
        "Edm.Date": "DATE",
        "Edm.DateTimeOffset": "TIMESTAMP",
        "Edm.Double": "DOUBLE",
        "Edm.Single": "DOUBLE",
        "Edm.Decimal": "DECIMAL",
        "Edm.Int64": "INT64",
        "Edm.Int32": "INT32",
        "Edm.Int16": "INT16",
        "Edm.Byte": "INT8",
    };

    // $metadata for the version asked for (by its label: previous, a tag, an
    // id), which is what resolves that label to the snapshot id the rest of
    // the visit pins to. Columns come from this document too, since a
    // version's schema is its own.
    async function fetchMetadata() {
        var url = odPath(VERSION) + "/$metadata";
        var resp = await fetchAuthed(url);
        if (!resp.ok) {
            var e2 = new Error(
                resp.status === 404
                    ? VERSION
                        ? DATASET + " has no version " + (VERSION === "previous" ? "before the current one" : "‘" + VERSION + "’") + ", or you can't read it."
                        : "There is no dataset called " + DATASET + ", or you can't read it."
                    : JOB && resp.status === 409
                      ? "This job hasn't finished, or it finished without results."
                      : JOB && resp.status === 410
                        ? "These results have expired."
                        : "Couldn't read the dataset's columns (HTTP " + resp.status + ").",
            );
            e2.status = resp.status;
            e2.noVersion = resp.status === 404 && !!VERSION;
            throw e2;
        }
        SNAPSHOT = resp.headers.get("X-Dataset-Snapshot-Id") || null;
        var ts = resp.headers.get("X-Dataset-Snapshot-Timestamp") || resp.headers.get("Last-Modified");
        var tsn = ts ? (/^\d+$/.test(ts) ? Number(ts) : Date.parse(ts)) : NaN;
        SNAP_TS = isNaN(tsn) ? null : tsn;
        var doc = new DOMParser().parseFromString(await resp.text(), "application/xml");
        META = { n: null, cols: {} };
        Array.prototype.forEach.call(doc.getElementsByTagNameNS("*", "Annotation"), function (a) {
            var term = a.getAttribute("Term");
            if (term === "Custom.Snapshot.TotalRecords" && /^\d+$/.test(a.getAttribute("Int") || "")) META.n = Number(a.getAttribute("Int"));
            // The dataset's own description (on the EntitySet, not a column's):
            // where a loader puts the source's attribution, so it is shown.
            if (term === "Custom.Description" && a.parentNode && a.parentNode.localName === "EntitySet") ABOUT = (a.getAttribute("String") || "").trim() || null;
            if (term === "Custom.Tags" && window.readODataTagRecords) TAGS = window.readODataTagRecords(a);
            // Only the current snapshot's place in the history says whether
            // anything precedes current: an older one's says nothing of it.
            else if (!VERSION && term === "Custom.Snapshot.SequenceNumber" && a.getAttribute("Int") === "1") HAS_PREVIOUS = false;
        });
        var kr = doc.getElementsByTagNameNS("*", "PropertyRef")[0];
        KEY = kr ? kr.getAttribute("Name") : null;
        COLS = Array.prototype.map.call(doc.getElementsByTagNameNS("*", "Property"), function (p) {
            var orig = null;
            var st = {};
            Array.prototype.forEach.call(p.getElementsByTagNameNS("*", "Annotation"), function (a) {
                var term = a.getAttribute("Term") || "";
                if (term === "Custom.OriginalType") orig = a.getAttribute("String");
                else if (term === "Custom.Statistics.Distribution") {
                    // Counts in equal-width bins over [Min, Max]; see facetFromMeta.
                    var d = Array.prototype.map.call(a.getElementsByTagNameNS("*", "Int"), function (x) {
                        return Number(x.textContent);
                    });
                    if (
                        d.length &&
                        d.every(function (v) {
                            return isFinite(v) && v >= 0;
                        })
                    )
                        st.Distribution = d;
                } else if (term.indexOf("Custom.Statistics.") === 0) {
                    var v = a.getAttribute("Int");
                    if (v === null) v = a.getAttribute("Decimal");
                    if (v === null) v = a.getAttribute("String");
                    if (v !== null) st[term.slice(18)] = v;
                }
            });
            META.cols[p.getAttribute("Name")] = st;
            var type = orig || EDM[p.getAttribute("Type")] || p.getAttribute("Type");
            var kind = kindOf(type);
            // Text that holds ISO times is read as a timestamp (see isoText).
            if (kind === "string" && isoText(st)) return { name: p.getAttribute("Name"), type: type, kind: "timestamp", iso: true };
            return { name: p.getAttribute("Name"), type: type, kind: kind };
        });
    }

    // Fallback when OData can't describe it: one row tells us the types.
    async function columnsFromQuery() {
        var r = await runQuery("SELECT *\nFROM " + REF + "\nLIMIT 1");
        COLS = r.columns.map(function (c) {
            return { name: c.name, type: c.type, kind: kindOf(c.type) };
        });
    }

    // ------------------------------------------------------------------
    // Profiling: one query, plus one per candidate list column
    // ------------------------------------------------------------------
    function profileSql(only) {
        var sel = ["COUNT(*) AS n"];
        COLS.forEach(function (c, i) {
            if (c.kind === "other") return;
            if (only && only.indexOf(c.name) < 0) return;
            var q = qi(c.name);
            sel.push("COUNT(" + q + ") AS nn_" + i);
            if (c.kind === "string" || c.kind === "number" || c.kind === "bool") sel.push("COUNT(DISTINCT " + q + ") AS d_" + i);
            if (c.kind === "string") {
                sel.push("MAX(LENGTH(" + q + ")) AS ml_" + i);
                sel.push("SUM(CASE WHEN " + q + " LIKE '%,%' THEN 1 ELSE 0 END) AS cm_" + i);
            }
            if (c.kind === "number" || c.kind === "date" || c.kind === "timestamp") {
                sel.push("MIN(" + q + ") AS lo_" + i);
                sel.push("MAX(" + q + ") AS hi_" + i);
            }
        });
        return "SELECT " + sel.join(",\n  ") + "\nFROM " + REF;
    }

    function listSql(col) {
        return "SELECT COUNT(DISTINCT element) AS d, AVG(LENGTH(element)) AS al, COUNT(*) AS n\nFROM " + REF + " CROSS JOIN UNNEST(SPLIT(" + qi(col) + ", ',')) AS element";
    }

    // One entry per snapshot, so stepping between versions doesn't profile
    // each again; pruneProfiles() keeps the newest few per dataset.
    var PROFILE_KEEP = 4;
    function cacheKey() {
        return "opteryx_explore_profile:" + DATASET + (SNAPSHOT ? "@" + SNAPSHOT : "");
    }
    function pruneProfiles() {
        try {
            var prefix = "opteryx_explore_profile:" + DATASET;
            var mine = [];
            for (var i = 0; i < localStorage.length; i++) {
                var k = localStorage.key(i);
                if (k === prefix || (k && k.indexOf(prefix + "@") === 0)) {
                    var e = JSON.parse(localStorage.getItem(k) || "null");
                    mine.push({ k: k, at: (e && e.at) || 0 });
                }
            }
            mine.sort(function (a, b) {
                return b.at - a.at;
            });
            mine.slice(PROFILE_KEEP).forEach(function (m) {
                localStorage.removeItem(m.k);
            });
        } catch (e) {
            /* ignore */
        }
    }

    // A column's profile from $metadata, in the shape profileSql's row gives
    // (see loadProfile), or null when $metadata lacks something the layout
    // needs -- then the SQL profile answers for that column. `n` is the
    // snapshot's TotalRecords. Distinct counts that are estimates carry
    // `approx`. A text column needs ListShare, which is only sent once every
    // file holding values was profiled (EXPLORE-DESIGN.md §13): without it
    // the comma share is unknown. `listCheck` asks for the element query: a
    // comma list whose estimated distinct elements fall where the estimate's
    // spread can't settle the ≤ 1000 rule.
    var LIST_BAND = [600, 1600];
    var OPAQUE_TYPES = ["uuid", "mac", "ghsa"];
    // The calendar OData and ISO 8601 can write: 0001-01-01 to 9999-12-31.
    var MIN_MS = -62135596800000,
        MAX_MS = 253402300799999;
    function statsFromMeta(c, st, n) {
        if (!st || n === null || n === undefined) return null;
        var int = function (k) {
            return /^\d+$/.test(st[k] || "") ? Number(st[k]) : null;
        };
        var nulls = int("NullCount");
        if (nulls === null) return null;
        var s = { nn: Math.max(0, n - nulls) };
        // Text bounds aren't times: read them through the cast.
        if (c.iso) {
            s.boundsCheck = true;
            return s;
        }
        if (c.kind === "string" || c.kind === "number" || c.kind === "bool") {
            var exact = int("DistinctValueCount");
            var est = int("DistinctValueCountEstimate");
            if (exact === null && est === null) return null;
            s.d = exact !== null ? exact : Math.min(est, s.nn);
            if (exact === null) s.approx = true;
        }
        if (c.kind === "string") {
            s.ml = int("MaxLength");
            if (s.ml === null || st.ListShare === undefined) return null;
            s.cm = 0;
            if (st.ContentType) s.ctype = st.ContentType;
            if (st.ListDelimiter === "comma") {
                var en = int("ListElementCount");
                var ed = int("ListElementDistinctValueCount");
                var edEst = ed === null ? int("ListElementDistinctValueCountEstimate") : null;
                var al = Number(st.ListElementAverageLength);
                s.cm = s.nn; // a list column: listed for the element query when needed
                if (en === null || (ed === null && edEst === null) || !isFinite(al)) s.listCheck = true;
                else {
                    s.elem = { d: ed !== null ? ed : edEst, al: al, n: en };
                    if (ed === null) {
                        s.elem.approx = true;
                        if (edEst >= LIST_BAND[0] && edEst <= LIST_BAND[1]) s.listCheck = true;
                    }
                }
            }
            // A tab list (ListDelimiter "tab") stays a plain text column:
            // Explore splits and matches on commas only.
        }
        if (c.kind === "number" || c.kind === "date" || c.kind === "timestamp") {
            var lo = st.Min,
                hi = st.Max;
            if (lo === undefined || hi === undefined || !isFinite(Number(lo)) || !isFinite(Number(hi))) return null;
            // Bounds are the manifest's ordinal encoding: TIMESTAMP is
            // microseconds since the epoch, DATE a day number, numbers their
            // value (see boundDecoderFor in sql_ide.js).
            if (c.kind === "timestamp" || c.kind === "date") {
                var per = c.kind === "timestamp" ? 0.001 : 86400000;
                var loMs = Number(lo) * per,
                    hiMs = Number(hi) * per;
                // A bound past year 9999 (or before year 1) is a bad
                // statistic, not data: OData can't even spell it in a
                // $filter. Keep the rest and read the bounds from the rows
                // (boundsCheck, see loadProfile).
                if (!(loMs >= MIN_MS && hiMs <= MAX_MS && hiMs >= loMs)) s.boundsCheck = true;
                else if (c.kind === "timestamp") {
                    s.lo = new Date(loMs).toISOString();
                    s.hi = new Date(hiMs).toISOString();
                } else {
                    s.lo = new Date(loMs).toISOString().slice(0, 10);
                    s.hi = new Date(hiMs).toISOString().slice(0, 10);
                }
            } else {
                s.lo = Number(lo);
                s.hi = Number(hi);
            }
        }
        return s;
    }

    // ------------------------------------------------------------------
    // Client sampling: what $metadata doesn't say, read from the first
    // SAMPLE_ROWS rows. When the sample holds every row the profile is
    // exact; otherwise counts are scaled to the dataset and marked approx
    // (bounds and lengths stay the sample's own).
    // ------------------------------------------------------------------
    var SAMPLE_ROWS = 10000;
    // Wide datasets (ClickBench's hits has 105 columns, several of them long
    // strings) would make 10k rows a multi-hundred-MB read that times out, so
    // the sample is budgeted in cells, not just rows.
    var SAMPLE_CELLS = 200000;
    var SAMPLE_MIN_ROWS = 500;
    async function sampleRows(names, n) {
        var cap = Math.max(SAMPLE_MIN_ROWS, Math.min(SAMPLE_ROWS, Math.floor(SAMPLE_CELLS / Math.max(1, names.length))));
        var od = { $top: String(cap) };
        // A name OData can't spell (see OD_IDENT) means reading every column.
        if (
            names.every(function (x) {
                return OD_IDENT.test(x);
            })
        )
            od.$select = names.join(",");
        if (n === null) od.$count = "true";
        var r = await runOData(od);
        var total = n !== null ? n : r.count !== undefined && r.count !== null ? Number(r.count) : r.rows.length;
        var full = r.rows.length >= total || r.rows.length < cap;
        if (full) total = r.rows.length;
        return { rows: r.rows, n: total, full: full, scale: r.rows.length ? total / r.rows.length : 1 };
    }
    function sampleValues(name, sp) {
        return sp.rows
            .map(function (row) {
                return row[name];
            })
            .filter(function (v) {
                return v !== null && v !== undefined;
            });
    }
    // The same shape profileSql's row gives (see loadProfile).
    function profileFromSample(c, sp) {
        var vals = sampleValues(c.name, sp);
        var scale = sp.full ? 1 : sp.scale;
        var s = { nn: Math.min(sp.n, Math.round(vals.length * scale)) };
        if (!sp.full) s.approx = true;
        if (c.kind === "string" || c.kind === "number" || c.kind === "bool") {
            var d = new Set(vals.map(String)).size;
            // All distinct in the sample: likely unique, so as many as rows.
            s.d = !sp.full && d === vals.length ? s.nn : d;
        }
        if (c.kind === "string") {
            s.ml = 0;
            var cm = 0;
            vals.forEach(function (v) {
                var t = String(v);
                if (t.length > s.ml) s.ml = t.length;
                if (t.indexOf(",") >= 0) cm++;
            });
            s.cm = Math.round(cm * scale);
        }
        if (c.kind === "number" || c.kind === "date" || c.kind === "timestamp") {
            var lo = null,
                hi = null;
            vals.forEach(function (v) {
                var k = c.kind === "number" ? Number(v) : parseTime(v, c.kind);
                if (k === null || isNaN(k)) return;
                if (lo === null || k < lo.k) lo = { k: k, v: v };
                if (hi === null || k > hi.k) hi = { k: k, v: v };
            });
            if (lo) {
                if (c.kind === "number") {
                    s.lo = lo.k;
                    s.hi = hi.k;
                } else if (c.kind === "date") {
                    s.lo = isoDate(lo.k);
                    s.hi = isoDate(hi.k);
                } else {
                    s.lo = new Date(lo.k).toISOString();
                    s.hi = new Date(hi.k).toISOString();
                }
            }
        }
        return s;
    }
    // listSql's answer for a comma list, from the sample.
    function elementsFromSample(name, sp) {
        var vals = sampleValues(name, sp);
        if (!vals.length) return null;
        var seen = new Set();
        var count = 0,
            len = 0;
        vals.forEach(function (v) {
            String(v)
                .split(",")
                .forEach(function (el) {
                    seen.add(el);
                    count++;
                    len += el.length;
                });
        });
        var e = { d: seen.size, al: len / count, n: Math.round(count * (sp.full ? 1 : sp.scale)) };
        if (!sp.full) e.approx = true;
        return e;
    }

    async function loadProfile() {
        try {
            var cached = JSON.parse(localStorage.getItem(cacheKey()) || "null");
            if (
                cached &&
                cached.v === 3 &&
                ((SNAPSHOT && cached.snap === SNAPSHOT) || (!SNAPSHOT && !cached.snap && Date.now() - cached.at < PROFILE_TTL_MS)) &&
                JSON.stringify(cached.cols) ===
                    JSON.stringify(
                        COLS.map(function (c) {
                            return c.name + ":" + c.type + (c.iso ? ":iso" : "");
                        }),
                    )
            )
                return cached.raw;
        } catch (e) {
            /* ignore a bad cache entry */
        }
        // $metadata first; the SQL profile only for what it can't answer.
        var n = META ? META.n : null;
        var raw = { n: n || 0, cols: {} };
        var missing = [];
        var candidates = [];
        var bounds = []; // time columns whose $metadata bounds can't be right
        COLS.forEach(function (c) {
            if (c.kind === "other") return;
            var s = META ? statsFromMeta(c, META.cols[c.name], n) : null;
            if (!s) return missing.push(c.name);
            raw.cols[c.name] = s;
            if (s.listCheck) candidates.push(c.name);
            if (s.boundsCheck) bounds.push(c.name);
            delete s.listCheck;
            delete s.boundsCheck;
        });
        // Exact bounds in one aggregate, so a corrupt Max can't turn into a
        // year-121226 range (a sample's bounds would only be the sample's).
        // ISO text columns go in a read of their own, through the cast, so
        // one that won't cast costs no typed column its bounds.
        var groups = [
            bounds.filter(function (x) {
                return !COL[x].iso;
            }),
            bounds.filter(function (x) {
                return COL[x].iso;
            }),
        ];
        for (var gi = 0; gi < groups.length; gi++) {
            var grp = groups[gi];
            if (!grp.length) continue;
            var agg = USE_ODATA && grp.every(function (x) {
                return OD_IDENT.test(x);
            });
            var casts = grp
                .map(function (x, i) {
                    return COL[x].iso ? odT(x) + " as t_" + i : null;
                })
                .filter(Boolean);
            try {
                var br = agg
                    ? await runOData({
                          $apply:
                              (casts.length ? "compute(" + casts.join(",") + ")/" : "") +
                              "aggregate(" +
                              grp
                                  .map(function (x, i) {
                                      var e = COL[x].iso ? "t_" + i : x;
                                      return e + " with min as lo_" + i + "," + e + " with max as hi_" + i;
                                  })
                                  .join(",") +
                              ")",
                      })
                    : await runQuery(
                          "SELECT " +
                              grp
                                  .map(function (x, i) {
                                      return "MIN(" + sqlT(x) + ") AS lo_" + i + ", MAX(" + sqlT(x) + ") AS hi_" + i;
                                  })
                                  .join(",\n  ") +
                              "\nFROM " +
                              REF,
                      );
                var b0 = br.rows[0] || {};
                grp.forEach(function (x, i) {
                    var kind = COL[x].kind;
                    var lo = parseTime(b0["lo_" + i], kind),
                        hi = parseTime(b0["hi_" + i], kind);
                    if (lo === null || hi === null) return;
                    raw.cols[x].lo = kind === "date" ? isoDate(lo) : new Date(lo).toISOString();
                    raw.cols[x].hi = kind === "date" ? isoDate(hi) : new Date(hi).toISOString();
                });
            } catch (e) {
                /* no bounds then: the column offers no time range */
            }
        }
        if (USE_ODATA && (missing.length || candidates.length)) {
            // $metadata answered but lacks some statistics: profile those
            // columns from a sample read through OData, which works signed
            // out and doesn't wait on the jobs queue.
            var sp = await sampleRows(missing.concat(candidates), n);
            if (n === null) raw.n = sp.n;
            missing.forEach(function (name) {
                var s = profileFromSample(COL[name], sp);
                raw.cols[name] = s;
                if (COL[name].kind === "string" && s.nn && s.cm >= s.nn * 0.05 && candidates.indexOf(name) < 0) candidates.push(name);
            });
            candidates.forEach(function (name) {
                var e = elementsFromSample(name, sp);
                if (e) raw.cols[name].elem = e;
            });
        } else {
            if (missing.length) {
                var r = await runQuery(profileSql(n === null ? null : missing));
                var row = r.rows[0] || {};
                if (n === null) raw.n = row.n || 0;
                COLS.forEach(function (c, i) {
                    if (c.kind === "other" || missing.indexOf(c.name) < 0) return;
                    var s = { nn: row["nn_" + i] || 0, d: row["d_" + i], ml: row["ml_" + i], cm: row["cm_" + i], lo: row["lo_" + i], hi: row["hi_" + i] };
                    raw.cols[c.name] = s;
                    if (c.kind === "string" && s.nn && s.cm >= s.nn * 0.05) candidates.push(c.name);
                });
            }
            await Promise.all(
                candidates.map(function (name) {
                    return runQuery(listSql(name)).then(
                        function (lr) {
                            var x = lr.rows[0] || {};
                            raw.cols[name].elem = { d: x.d || 0, al: x.al || 0, n: x.n || 0 };
                        },
                        function () {
                            /* not a list then, unless $metadata said what it holds */
                        },
                    );
                }),
            );
        }
        try {
            localStorage.setItem(
                cacheKey(),
                JSON.stringify({
                    v: 3,
                    snap: SNAPSHOT || null,
                    at: Date.now(),
                    cols: COLS.map(function (c) {
                        return c.name + ":" + c.type + (c.iso ? ":iso" : "");
                    }),
                    raw: raw,
                }),
            );
            pruneProfiles();
        } catch (e) {
            /* storage full: profile again next visit */
        }
        return raw;
    }

    // An integer column of epoch time (a log table's ingest_ms, say) is a
    // time column, not a range facet. The name must suggest time, so an id
    // that happens to fall in the range is left alone; the unit comes from a
    // suffix (_s, _ms, _us, _ns) or else from where the values fall, each
    // unit's window being 2000-01-01 to 2100-01-01. Returns milliseconds per
    // unit, or 0.
    var EPOCH_NAME = /(^|_)(ts|time|timestamp|epoch|at|ms|millis|micros|nanos|us|ns|date|created|updated|modified|ingest|ingested|logged|seen)(_|$)/i;
    var EPOCH_UNITS = [
        [1000, 946684800, 4102444800, /(_s|_sec|_secs|_seconds|epoch)$/i],
        [1, 946684800e3, 4102444800e3, /(_ms|_millis|_milliseconds)$/i],
        [0.001, 946684800e6, 4102444800e6, /(_us|_micros|_microseconds)$/i],
        [0.000001, 946684800e9, 4102444800e9, /(_ns|_nanos|_nanoseconds)$/i],
    ];
    function epochScale(c, s) {
        if (c.kind !== "number" || !/INT/i.test(c.type) || !EPOCH_NAME.test(c.name)) return 0;
        var lo = Number(s.lo),
            hi = Number(s.hi);
        if (!(lo > 0) || !(hi >= lo)) return 0;
        var fits = EPOCH_UNITS.filter(function (u) {
            return lo >= u[1] && hi <= u[2];
        });
        var named = fits.filter(function (u) {
            return u[3].test(c.name);
        })[0];
        return (named || fits[0] || [0])[0];
    }

    // Columns with a known meaning, by name and shape. Each is optional:
    // a dataset without an HTTP status gets plain facets and plain cells.
    function findRoles() {
        ROLE = { status: null, outcome: null, method: null, duration: null, durUnit: "ms", path: null };
        COLS.forEach(function (c) {
            var p = pOf(c.name);
            var n = c.name;
            if (!ROLE.status && /(^|_)status(_code)?$|^http_status$|^status_code$/i.test(n) && (p.distinct || 0) <= 200) {
                if (c.kind === "number" && Number(p.lo) >= 100 && Number(p.hi) < 600) ROLE.status = n;
                else if (c.kind === "string" && p.maxLen === 3) ROLE.status = n;
            }
            if (!ROLE.outcome && c.kind === "string" && /(^|_)(outcome|result)$/i.test(n) && (p.distinct || 0) <= SPLIT_ELIGIBLE) ROLE.outcome = n;
            if (!ROLE.method && c.kind === "string" && /^(http_)?(method|verb)$/i.test(n) && (p.distinct || 0) <= 20) ROLE.method = n;
            if (!ROLE.duration && c.kind === "number" && !c.epoch && /(duration|latency|elapsed|took|response_time)/i.test(n)) {
                ROLE.duration = n;
                ROLE.durUnit = /(_us|_micros)$/i.test(n) ? "us" : /(_ns|_nanos)$/i.test(n) ? "ns" : /(_s|_sec|_secs|_seconds)$/i.test(n) ? "s" : "ms";
            }
            if (!ROLE.path && c.kind === "string" && /^(path|url|uri|route|endpoint|request_path)$/i.test(n)) ROLE.path = n;
        });
        // Failing a name, a column $metadata says holds URLs (one each, not a
        // list of them) is the path.
        if (!ROLE.path)
            COLS.forEach(function (c) {
                var p = pOf(c.name);
                if (!ROLE.path && p.ctype === "url" && !p.listy && p.decision === "search only" && (p.maxLen || 0) <= 200) ROLE.path = c.name;
            });
        NOUN = ROLE.status || /(events?|logs?|requests?)$/i.test(NAME) ? "events" : "rows";
    }

    // Turn statistics into the layout. Rules: EXPLORE-DESIGN.md §4.2.
    function decide(raw) {
        TOTAL = raw.n;
        var N = raw.n || 1;
        PROFILE = COLS.map(function (c) {
            var s = raw.cols[c.name];
            var p = { col: c.name };
            if (!s) {
                p.decision = "nothing";
                p.why = c.type + " is not explored";
                return p;
            }
            var nonNull = s.nn,
                distinct = s.d || 0;
            p.nullPct = Math.round((100 * (N - nonNull)) / N);
            p.distinct = distinct;
            p.approx = !!s.approx;
            p.ctype = s.ctype || null;
            p.listy = c.kind === "string" && !!nonNull && (s.cm || 0) >= nonNull * 0.05;
            var about = s.approx ? "~" : "";
            p.maxLen = s.ml || 0;
            p.lo = s.lo;
            p.hi = s.hi;
            if (c.kind === "date" || c.kind === "timestamp") {
                p.time = true;
                p.decision = "time column candidate";
                p.why = c.type;
                p.lo = parseTime(s.lo, c.kind);
                p.hi = parseTime(s.hi, c.kind);
                return p;
            }
            var ep = epochScale(c, s);
            delete c.epoch;
            if (ep) {
                c.epoch = ep;
                p.time = true;
                p.decision = "time column candidate";
                p.why = c.type + " of epoch " + { 1000: "seconds", 1: "milliseconds", 0.001: "microseconds", 0.000001: "nanoseconds" }[ep];
                p.lo = Number(s.lo) * ep;
                p.hi = Number(s.hi) * ep;
                return p;
            }
            if (!nonNull || distinct < 2) {
                p.decision = "nothing";
                p.why = distinct ? "one value" : "always null";
            } else if (c.kind === "string" && (p.ctype === "json" || OPAQUE_TYPES.indexOf(p.ctype) >= 0)) {
                // What $metadata says the values are (EXPLORE-DESIGN.md §13):
                // JSON is never a facet, and ids that mean nothing to read
                // stay out of the default columns.
                p.decision = "search only";
                p.opaque = p.ctype !== "json";
                p.why = p.ctype === "json" ? "JSON values" : p.ctype + " ids";
            } else if (c.kind === "bool") {
                p.decision = "facet";
                p.kind = "values";
                p.why = "BOOLEAN";
            } else if (c.kind === "number" && distinct > 20) {
                p.decision = "range facet";
                p.kind = "range";
                p.lo = Number(s.lo);
                p.hi = Number(s.hi);
                p.why = about + fmtN(distinct) + " numeric values: a range, not a list";
            } else if (c.kind === "string" && s.elem && s.elem.al <= 40 && s.elem.d <= 1000 && s.elem.n / Math.max(1, s.elem.d) >= 3) {
                p.decision = "list facet";
                p.kind = "list";
                p.distinct = s.elem.d;
                p.approx = !!s.elem.approx;
                p.why = "comma list; " + (s.elem.approx ? "~" : "") + fmtN(s.elem.d) + " distinct elements";
            } else if (distinct <= 1000 && nonNull / distinct >= 3) {
                p.decision = "facet";
                p.kind = "values";
                p.why = about + fmtN(distinct) + " values, ~" + Math.round(nonNull / distinct) + " rows each";
            } else {
                p.decision = c.kind === "string" ? "search only" : "nothing";
                p.why = distinct > 1000 || distinct > nonNull / 3 ? about + fmtN(distinct) + " values (near-unique)" : "too few rows per value";
            }
            return p;
        });
        findRoles();

        // Facets, ranked by how informative they are: how often the column
        // has a value, times how many ways it splits the rows — damped past a
        // hundred or so values, because a list that long is searched, not
        // scanned. The status and outcome columns lead whatever their score.
        var cand = PROFILE.filter(function (p) {
            return p.kind;
        }).map(function (p) {
            var d = p.distinct || 1;
            var f = { col: p.col, kind: p.kind, distinct: p.distinct, score: ((1 - p.nullPct / 100) * Math.log(d + 1)) / (1 + d / 100) };
            if (p.col === ROLE.status) f.score += 100;
            if (p.col === ROLE.outcome) f.score += 50;
            if (p.kind === "range") {
                f.lo = p.lo;
                f.hi = p.hi;
                f.w = (p.hi - p.lo) / 20 || 1;
            }
            return f;
        });
        // Quotas per kind decide which show by default; the rest are one
        // "+ Add field" away and cost nothing until added.
        var shown = [],
            extra = [];
        ["values", "list", "range"].forEach(function (k) {
            var ranked = cand
                .filter(function (f) {
                    return f.kind === k;
                })
                .sort(function (a, b) {
                    return b.score - a.score;
                });
            shown = shown.concat(ranked.slice(0, QUOTA[k]));
            extra = extra.concat(ranked.slice(QUOTA[k]));
        });
        extra.forEach(function (f) {
            f.extra = true;
            var p = pOf(f.col);
            p.decision = p.decision + ", under + Add field";
            p.why += "; less informative than those shown";
        });
        FACETS = shown.concat(extra);

        TIMECOLS = PROFILE.filter(function (p) {
            return p.time && p.lo !== null;
        }).map(function (p) {
            return p.col;
        });
        // The default: a typed time column before ISO text, and the key
        // (a run_id that happens to be a time) last. Otherwise table order.
        var rankT = function (p) {
            return (COL[p.col].iso ? 1 : 0) + (p.col === KEY ? 2 : 0);
        };
        var firstGood = PROFILE.filter(function (p) {
            return p.time && p.lo !== null && p.nullPct < 50;
        }).sort(function (a, b) {
            return rankT(a) - rankT(b);
        })[0];
        TIME = firstGood ? firstGood.col : null;
        SEARCH = COLS.filter(function (c) {
            return c.kind === "string";
        }).map(function (c) {
            return c.name;
        });

        var label = ROLE.path
            ? { col: ROLE.path }
            : PROFILE.filter(function (p) {
                  return p.decision === "search only" && p.col !== KEY && p.maxLen <= 200;
              })[0];
        LABEL = label ? label.col : null;
        var facetCols = shown.map(function (f) {
            return f.col;
        });
        var short = PROFILE.filter(function (p) {
            return !p.time && !p.opaque && p.decision !== "nothing" && (p.maxLen || 0) <= 60;
        }).map(function (p) {
            return p.col;
        });
        var chosen = [];
        [TIME, KEY, LABEL, ROLE.status, ROLE.method, ROLE.duration].concat(facetCols, short, TIMECOLS).forEach(function (c) {
            if (!c || !COL[c] || COL[c].kind === "other" || chosen.indexOf(c) >= 0) return;
            if (c === ROLE.outcome && ROLE.status) return; // folded into the status cell
            var p = pOf(c);
            if (p.opaque && c !== KEY) return;
            if (c === LABEL || (p.maxLen || 0) <= 120) chosen.push(c);
        });
        if (chosen.length < 6)
            COLS.forEach(function (c) {
                if (chosen.length < 9 && c.kind !== "other" && chosen.indexOf(c.name) < 0) chosen.push(c.name);
            });
        // Time, status and method lead; the rest keep the dataset's order.
        var lead = [TIME, ROLE.status, ROLE.method].filter(function (c) {
            return c && chosen.indexOf(c) >= 0;
        });
        var rest = COLS.map(function (c) {
            return c.name;
        }).filter(function (c) {
            return chosen.indexOf(c) >= 0 && lead.indexOf(c) < 0;
        });
        if (ROLE.duration && rest.indexOf(ROLE.duration) >= 0) rest = rest.filter((c) => c !== ROLE.duration).concat([ROLE.duration]);
        RANKED_COLS = lead.concat(rest);
        DEFAULT_COLS = RANKED_COLS.slice(0, 9);
    }
    function pOf(c) {
        for (var i = 0; i < PROFILE.length; i++) if (PROFILE[i].col === c) return PROFILE[i];
        return {};
    }
    function facetOf(col) {
        for (var i = 0; i < FACETS.length; i++) if (FACETS[i].col === col) return FACETS[i];
        return null;
    }
    function isList(col) {
        var f = facetOf(col);
        return !!f && f.kind === "list";
    }

    // ------------------------------------------------------------------
    // Fields shown: per dataset per browser, default the ranked facets.
    // ------------------------------------------------------------------
    function fieldsKey() {
        return "opteryx_explore_fields:" + DATASET;
    }
    function loadFields() {
        var saved = null;
        try {
            saved = JSON.parse(localStorage.getItem(fieldsKey()) || "null");
        } catch (e) {
            /* ignore */
        }
        var all = FACETS.map(function (f) {
            return f.col;
        });
        FIELDS = Array.isArray(saved)
            ? saved.filter(function (c) {
                  return all.indexOf(c) >= 0;
              })
            : FACETS.filter(function (f) {
                  return !f.extra;
              }).map(function (f) {
                  return f.col;
              });
        sortFields();
    }
    function sortFields() {
        var rank = function (c) {
            if (c === ROLE.status) return -2;
            if (c === ROLE.outcome) return -1;
            return FACETS.indexOf(facetOf(c));
        };
        FIELDS.sort(function (a, b) {
            return rank(a) - rank(b);
        });
    }
    function saveFields() {
        try {
            localStorage.setItem(fieldsKey(), JSON.stringify(FIELDS));
        } catch (e) {
            /* ignore */
        }
    }
    // A facet runs its query only when shown or holding a filter.
    function isActive(f) {
        return FIELDS.indexOf(f.col) >= 0 || filtersOn(f.col).length > 0;
    }

    // ------------------------------------------------------------------
    // State. FILT is every filter, in the order it was added, so chips
    // keep their order and Backspace removes the newest.
    //   {t:'inc', col, v}      value is (v may be NULLKEY)
    //   {t:'exc', col, v}      value is not
    //   {t:'cmp', col, op, v}  numeric comparison, op one of > >= < <=
    //   {t:'pre', col, v}      starts with
    //   {t:'cls', col, v}      HTTP status class, v like "4xx"
    //   {t:'range', col, v:[lo,hi]}  from a range facet
    // ------------------------------------------------------------------
    var S = {
        all: true,
        preset: "all",
        from: 0,
        to: 0,
        q: "",
        sort: null, // {col, dir}; null = newest first (or key order)
        split: null, // null = automatic; "" = none
        cols: null, // null = DEFAULT_COLS
        density: "compact",
        more: {},
        vsearch: {},
        closed: {},
        cur: -1, // selected row (keyboard and drawer)
        histOff: false,
        measure: null, // null = bars count rows; a numeric column = bars sum it
        log: false, // the histogram's y axis: linear or log
        base: null, // the range a histogram zoom came from, for "What's different?"
        diff: false, // the comparison panel is open
    };
    var FILT = [];
    try {
        S.density = localStorage.getItem("opteryx_explore_density") === "comfortable" ? "comfortable" : "compact";
        S.histOff = localStorage.getItem("opteryx_explore_hist_off") === "1";
    } catch (e) {
        /* ignore */
    }

    function filtersOn(col) {
        return FILT.filter(function (f) {
            return f.col === col;
        });
    }
    function sameFilter(a, b) {
        return a.t === b.t && a.col === b.col && JSON.stringify(a.v) === JSON.stringify(b.v) && (a.op || "") === (b.op || "");
    }
    function hasFilter(t, col, v) {
        return FILT.some(function (f) {
            return f.t === t && f.col === col && f.v === v;
        });
    }
    // Adding "is v" drops "is not v" and the other way round; a second
    // range or comparison on a column with the same operator replaces it.
    function addFilter(f) {
        FILT = FILT.filter(function (x) {
            if (x.col !== f.col) return true;
            if ((f.t === "inc" && x.t === "exc") || (f.t === "exc" && x.t === "inc")) return x.v !== f.v;
            if (f.t === "range" && x.t === "range") return false;
            if (f.t === "cmp" && x.t === "cmp") return x.op !== f.op;
            return !sameFilter(x, f);
        });
        FILT.push(f);
    }
    function removeWhere(pred) {
        FILT = FILT.filter(function (f) {
            return !pred(f);
        });
    }
    function toggleFilter(t, col, v) {
        if (hasFilter(t, col, v))
            removeWhere(function (f) {
                return f.t === t && f.col === col && f.v === v;
            });
        else addFilter({ t: t, col: col, v: v });
    }

    // ------------------------------------------------------------------
    // Conditions. Each facet's WHERE leaves out every filter on its own
    // column, so its other values stay selectable.
    // ------------------------------------------------------------------
    function epochLit(ms) {
        return String(Math.round(ms / COL[TIME].epoch));
    }
    function timeLit(ms) {
        if (COL[TIME].epoch) return epochLit(ms);
        return COL[TIME].kind === "date" ? "CAST(" + lit(isoDate(ms)) + " AS DATE)" : "CAST(" + lit(isoZ(ms)) + " AS TIMESTAMP)";
    }
    var NUMRE = /^-?\d+(\.\d+)?([eE][-+]?\d+)?$/;
    function valLit(col, v) {
        var k = COL[col].kind;
        if (k === "bool") return /^(true|1|yes)$/i.test(v) ? "true" : "false";
        if (k === "number" && NUMRE.test(v)) return v;
        return lit(v);
    }
    function clsRange(v) {
        var d = Number(String(v).charAt(0));
        return [d * 100, d * 100 + 100];
    }
    function colGroups(except) {
        var cols = [];
        FILT.forEach(function (f) {
            if (f.col !== except && cols.indexOf(f.col) < 0) cols.push(f.col);
        });
        return cols;
    }
    function sqlFor(col) {
        var c = qi(col),
            fs = filtersOn(col),
            out = [],
            pos = [],
            list = isList(col);
        var inc = [],
            incNull = false,
            exc = [],
            excNull = false;
        fs.forEach(function (f) {
            if (f.t === "inc") f.v === NULLKEY ? (incNull = true) : inc.push(f.v);
            if (f.t === "exc") f.v === NULLKEY ? (excNull = true) : exc.push(f.v);
        });
        if (list)
            inc.forEach(function (v) {
                pos.push(lit(v) + " = ANY(SPLIT(" + c + ", ','))");
            });
        else if (inc.length === 1) pos.push(c + " = " + valLit(col, inc[0]));
        else if (inc.length)
            pos.push(
                c +
                    " IN (" +
                    inc
                        .map(function (v) {
                            return valLit(col, v);
                        })
                        .join(", ") +
                    ")",
            );
        if (incNull) pos.push(c + " IS NULL");
        fs.forEach(function (f) {
            if (f.t === "cls") {
                if (COL[col].kind === "number") {
                    var r = clsRange(f.v);
                    pos.push("(" + c + " >= " + r[0] + " AND " + c + " < " + r[1] + ")");
                } else pos.push(c + " LIKE " + lit(f.v.charAt(0) + "%"));
            }
            if (f.t === "pre") pos.push(c + " LIKE " + lit(f.v + "%"));
        });
        if (pos.length) out.push(pos.length > 1 ? "(" + pos.join(" OR ") + ")" : pos[0]);
        if (excNull) out.push(c + " IS NOT NULL");
        if (list)
            exc.forEach(function (v) {
                out.push("(" + c + " IS NULL OR NOT (" + lit(v) + " = ANY(SPLIT(" + c + ", ','))))");
            });
        else if (exc.length) {
            var notIn =
                exc.length === 1
                    ? c + " <> " + valLit(col, exc[0])
                    : c +
                      " NOT IN (" +
                      exc
                          .map(function (v) {
                              return valLit(col, v);
                          })
                          .join(", ") +
                      ")";
            out.push(excNull ? notIn : "(" + c + " IS NULL OR " + notIn + ")");
        }
        fs.forEach(function (f) {
            if (f.t === "cmp") out.push(c + " " + f.op + " " + fmtNum(f.v));
            if (f.t === "range") out.push(c + " BETWEEN " + fmtNum(f.v[0]) + " AND " + fmtNum(f.v[1]));
        });
        return out;
    }
    function whereParts(except, noTime) {
        var w = [];
        if (TIME && !S.all && !noTime) {
            w.push(sqlT(TIME) + " >= " + timeLit(S.from));
            w.push(sqlT(TIME) + " < " + timeLit(S.to));
        }
        colGroups(except).forEach(function (col) {
            w = w.concat(sqlFor(col));
        });
        if (S.q && SEARCH.length) {
            var p = lit("%" + S.q + "%");
            w.push(
                "(" +
                    SEARCH.map(function (c) {
                        return qi(c) + " ILIKE " + p;
                    }).join(" OR ") +
                    ")",
            );
        }
        return w;
    }
    function whereSql(except, extra) {
        var w = whereParts(except);
        if (extra) w.push(extra);
        return w.length ? "\nWHERE " + w.join("\n  AND ") : "";
    }

    // ---- the same conditions in OData's $filter grammar ---------------------
    function odStr(v) {
        return "'" + String(v).replace(/'/g, "''") + "'";
    }
    function odTime(ms) {
        if (COL[TIME].epoch) return epochLit(ms);
        return COL[TIME].kind === "date" ? isoDate(ms) : isoZ(ms);
    }
    function odVal(col, v) {
        var k = COL[col].kind;
        if (k === "bool") return /^(true|1|yes)$/i.test(v) ? "true" : "false";
        if (k === "number" && NUMRE.test(v)) return v;
        return odStr(v);
    }
    function odNum(n) {
        return String(+Number(n).toPrecision(12));
    }
    // One element of a comma list, matched whole: ",a,b," contains ",b,".
    // Lists are written "a,b" or "a, b", so both spellings are tried.
    function odListHas(col, v) {
        var wrapped = "concat(concat(','," + col + "),',')";
        return "(contains(" + wrapped + "," + odStr("," + v + ",") + ") or contains(" + wrapped + "," + odStr(", " + v + ",") + "))";
    }
    var OD_OP = { ">": "gt", ">=": "ge", "<": "lt", "<=": "le" };
    function odFor(col) {
        var fs = filtersOn(col),
            out = [],
            pos = [],
            list = isList(col);
        var inc = [],
            incNull = false,
            exc = [],
            excNull = false;
        fs.forEach(function (f) {
            if (f.t === "inc") f.v === NULLKEY ? (incNull = true) : inc.push(f.v);
            if (f.t === "exc") f.v === NULLKEY ? (excNull = true) : exc.push(f.v);
        });
        if (list)
            inc.forEach(function (v) {
                pos.push(odListHas(col, v));
            });
        else if (inc.length === 1) pos.push(col + " eq " + odVal(col, inc[0]));
        else if (inc.length)
            pos.push(
                col +
                    " in (" +
                    inc
                        .map(function (v) {
                            return odVal(col, v);
                        })
                        .join(",") +
                    ")",
            );
        if (incNull) pos.push(col + " eq null");
        fs.forEach(function (f) {
            if (f.t === "cls") {
                if (COL[col].kind === "number") {
                    var r = clsRange(f.v);
                    pos.push("(" + col + " ge " + r[0] + " and " + col + " lt " + r[1] + ")");
                } else pos.push("startswith(" + col + "," + odStr(f.v.charAt(0)) + ")");
            }
            if (f.t === "pre") pos.push("startswith(" + col + "," + odStr(f.v) + ")");
        });
        if (pos.length) out.push(pos.length > 1 ? "(" + pos.join(" or ") + ")" : pos[0]);
        if (excNull) out.push(col + " ne null");
        if (list)
            exc.forEach(function (v) {
                out.push("(" + col + " eq null or not " + odListHas(col, v) + ")");
            });
        else if (exc.length) {
            var ne = exc
                .map(function (v) {
                    return col + " ne " + odVal(col, v);
                })
                .join(" and ");
            out.push(excNull ? "(" + ne + ")" : "(" + col + " eq null or (" + ne + "))");
        }
        fs.forEach(function (f) {
            if (f.t === "cmp") out.push(col + " " + OD_OP[f.op] + " " + odNum(f.v));
            if (f.t === "range") out.push(col + " ge " + odNum(f.v[0]) + " and " + col + " le " + odNum(f.v[1]));
        });
        return out;
    }
    function odFilterParts(except, noTime) {
        var w = [];
        if (TIME && !S.all && !noTime) {
            w.push(odT(TIME) + " ge " + odTime(S.from));
            w.push(odT(TIME) + " lt " + odTime(S.to));
        }
        colGroups(except).forEach(function (col) {
            w = w.concat(odFor(col));
        });
        if (S.q && SEARCH.length) {
            var q = odStr(S.q);
            w.push(
                "(" +
                    SEARCH.map(function (c) {
                        return "contains(tolower(" + c + ")," + q + ")";
                    }).join(" or ") +
                    ")",
            );
        }
        return w;
    }
    function odFilter(except, extra) {
        var w = odFilterParts(except);
        if (extra) w.push(extra);
        return w.join(" and ");
    }
    function odApplyFilter(except, extra) {
        var f = odFilter(except, extra);
        return f ? "filter(" + f + ")/" : "";
    }
    function sumN(rows) {
        return rows.reduce(function (m, x) {
            return m + Number(x.n || 0);
        }, 0);
    }

    // ------------------------------------------------------------------
    // Time column, range and buckets
    // ------------------------------------------------------------------
    function resetTime() {
        S.all = true;
        S.preset = "all";
        if (!TIME) return;
        var p = pOf(TIME);
        MIN_TS = p.lo;
        MAX_TS = p.hi;
        S.from = MIN_TS;
        S.to = MAX_TS + (COL[TIME].kind === "date" ? DAY : 1000);
    }
    // A time-ordered dataset opens on its last 30 days, ending at the
    // newest row, not on all of it: the count, histogram and field counts
    // each read every row in the window, so All on a long event log costs
    // a full scan per view. A dataset spanning 30 days or less opens on All.
    var DEFAULT_DAYS = 30;
    function defaultPreset() {
        if (!TIME) return "all";
        return MAX_TS - MIN_TS > DEFAULT_DAYS * DAY ? DEFAULT_DAYS : "all";
    }
    function defaultTime() {
        resetTime();
        if (TIME && defaultPreset() !== "all") setPreset(defaultPreset(), true);
    }
    function presetList() {
        if (!TIME) return [];
        var span = (MAX_TS - MIN_TS) / DAY;
        var base = [1, 7, 30, 90];
        if (span > 400) base.push(365);
        return base
            .filter(function (d) {
                return !(d === 1 && COL[TIME].kind === "date");
            })
            .concat(["all"]);
    }
    function presetLabel(d) {
        return { 1: "Last 24 hours", 7: "Last 7 days", 30: "Last 30 days", 90: "Last 90 days", 365: "Last year", 1825: "Last 5 years", all: "All time" }[d];
    }
    function viewChanged() {
        S.cur = -1;
        closeDrawer(true);
    }
    function setPreset(d, quiet) {
        if (!quiet) {
            S.base = null;
            S.diff = false;
        }
        if (d === "all") resetTime();
        else {
            S.all = false;
            S.preset = d;
            if (presetList().indexOf(d) >= 0) S.lastPreset = d;
            S.to = MAX_TS + (COL[TIME].kind === "date" ? DAY : 1000);
            S.from = S.to - d * DAY;
        }
        if (!quiet) {
            viewChanged();
            render();
        }
    }
    // zoom: the range was narrowed from the histogram, so the one it came
    // from is kept as the baseline "What's different?" compares against.
    // Any other change of range drops the baseline and closes the panel.
    function setRange(from, to, zoom) {
        var g = COL[TIME].kind === "date" ? DAY : 1000;
        // The panel closes whenever the window changes; the button stays
        // ready to compare the new window. A zoom made while the panel is
        // open on its how-to (no window yet) goes straight to the result.
        S.diff = !!(zoom && S.diff && !S.base);
        if (zoom) S.base = { from: S.from, to: S.to, all: S.all, preset: S.preset };
        else S.base = null;
        S.from = Math.floor(from / g) * g;
        S.to = Math.max(S.from + g, Math.ceil(to / g) * g);
        S.all = false;
        S.preset = null;
        viewChanged();
        render();
    }
    // Bucket size: the smallest step that gives at most 120 bars, so a
    // window shows 40–120 (DATE columns never go below a day).
    var STEPS = [
        { ms: MIN, base: "minute", label: "1 minute" },
        { ms: 5 * MIN, base: "minute", label: "5 minutes" },
        { ms: 15 * MIN, base: "minute", label: "15 minutes" },
        { ms: 30 * MIN, base: "minute", label: "30 minutes" },
        { ms: HOUR, base: "hour", label: "1 hour" },
        { ms: 3 * HOUR, base: "hour", label: "3 hours" },
        { ms: 6 * HOUR, base: "hour", label: "6 hours" },
        { ms: 12 * HOUR, base: "hour", label: "12 hours" },
        { ms: DAY, base: "day", label: "1 day" },
        { ms: 7 * DAY, base: "day", week: true, label: "1 week" },
        { ms: 30.44 * DAY, base: "month", month: true, label: "1 month" },
    ];
    function histStep() {
        var span = Math.max(1, S.to - S.from);
        var isDate = COL[TIME].kind === "date";
        for (var i = 0; i < STEPS.length; i++) {
            var s = STEPS[i];
            if (isDate && s.ms < DAY) continue;
            if (span / s.ms <= 120) return s;
        }
        return STEPS[STEPS.length - 1];
    }
    function bucketStart(ms, st) {
        if (st.month) {
            var dt = new Date(ms);
            return Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth(), 1);
        }
        if (st.week) {
            var d = Math.floor(ms / DAY);
            return (d - ((new Date(d * DAY).getUTCDay() + 6) % 7)) * DAY;
        }
        return Math.floor(ms / st.ms) * st.ms;
    }
    function bucketNext(ms, st) {
        if (st.month) {
            var dt = new Date(ms);
            return Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth() + 1, 1);
        }
        return ms + st.ms;
    }
    function bucketText(b, st) {
        if (st.month) return fmtMonth(b.t0);
        if (st.week) return "Week of " + fmtDate(b.t0);
        if (st.ms >= DAY) return WDAY[new Date(b.t0).getUTCDay()] + " " + fmtDate(b.t0);
        return dayMon(b.t0) + ", " + hm(new Date(b.t0)) + "–" + hm(new Date(b.t1)) + " UTC";
    }
    // The range control's one line: "27 Aug 18:15 → 9 Dec 15:47" (the
    // zone is printed beside it, muted).
    function rangeShort() {
        if (COL[TIME].kind === "date") return fmtDate(S.from) + " → " + fmtDate(S.to - DAY);
        var a = new Date(S.from),
            b = new Date(S.to);
        var yr = function (d) {
            return d.getUTCFullYear() === THIS_YEAR ? "" : " " + d.getUTCFullYear();
        };
        return a.getUTCDate() + " " + MON[a.getUTCMonth()] + yr(a) + " " + hm(a) + " → " + b.getUTCDate() + " " + MON[b.getUTCMonth()] + yr(b) + " " + hm(b);
    }
    function rangeText() {
        if (COL[TIME].kind === "date") return fmtDate(S.from) + " – " + fmtDate(S.to - DAY);
        var a = new Date(S.from),
            b = new Date(S.to);
        var sameYear = a.getUTCFullYear() === b.getUTCFullYear();
        return (
            a.getUTCDate() +
            " " +
            MON[a.getUTCMonth()] +
            (sameYear && a.getUTCFullYear() === THIS_YEAR ? "" : " " + a.getUTCFullYear()) +
            " " +
            hm(a) +
            " – " +
            b.getUTCDate() +
            " " +
            MON[b.getUTCMonth()] +
            (b.getUTCFullYear() === THIS_YEAR ? "" : " " + b.getUTCFullYear()) +
            " " +
            hm(b) +
            " UTC"
        );
    }
    function timeOf(row, col) {
        col = col || TIME;
        var v = row[col];
        if (v === null || v === undefined) return null;
        if (COL[col].epoch) return Number(v) * COL[col].epoch;
        return parseTime(v, COL[col].kind);
    }

    // ------------------------------------------------------------------
    // Split: which column stacks the histogram, and its colours
    // ------------------------------------------------------------------
    function splitOptions() {
        var opts = [];
        if (ROLE.outcome) opts.push(ROLE.outcome);
        if (ROLE.status) opts.push(ROLE.status);
        FACETS.forEach(function (f) {
            if (f.kind === "values" && (f.distinct || 0) <= SPLIT_ELIGIBLE && opts.indexOf(f.col) < 0) opts.push(f.col);
        });
        return opts;
    }
    function splitCol() {
        if (!TIME) return null;
        if (S.split === "") return null;
        var opts = splitOptions();
        if (S.split && opts.indexOf(S.split) >= 0) return S.split;
        return ROLE.outcome || ROLE.status || null;
    }
    // A word for an outcome-like value's class: ok, warn or bad.
    function outcomeClass(v) {
        var s = String(v === null || v === undefined ? "" : v).toLowerCase();
        if (/^(ok|success|succeeded|successful|pass|passed|done|completed|2xx)$/.test(s)) return "ok";
        if (/(server|fatal|critical|5xx|crash|panic)/.test(s) || /^(error|errored|failed|failure|fail)$/.test(s)) return "bad";
        if (/(client|warn|denied|forbidden|unauth|reject|4xx|timeout|throttl)/.test(s)) return "warn";
        return "";
    }
    function statusClass(v) {
        var n = parseInt(v, 10);
        return n >= 100 && n < 600 ? Math.floor(n / 100) : 0;
    }
    // The dot shown before a value in a facet, a cell or a legend.
    // Rating columns (a severity, a priority): every value one of a small
    // vocabulary, in any case. Recognised from the values the facet already
    // fetched -- no statistics needed, since such a column has few values --
    // then sorted by rank, not count, and coloured by it. Ranks run 0-5.
    var RATING_RANK = { critical: 5, high: 4, medium: 3, moderate: 3, low: 2, info: 1, informational: 1, none: 0 };
    // The severity scale (design spec §4a): plum, crimson, orange, mustard,
    // grey -- ordinal, and never red for critical, so "critical
    // vulnerability" doesn't read as "service down".
    var RATING_COLOR = {
        5: "var(--x-sev-5)",
        4: "var(--x-sev-4)",
        3: "var(--x-sev-3)",
        2: "var(--x-sev-2)",
        1: "var(--x-sev-0)",
        0: "var(--x-sev-0)",
    };
    var RATING_COLS = {}; // col -> true once its values read as a rating
    // Only a field declared a severity gets the scale. Datasets carry no
    // declaration yet, so the name declares it: severity, priority or
    // level (alone or as a suffix). privileges_required: HIGH stays plain.
    var SEVERITY_NAME = /(^|_)(severity|priority|level)$/i;
    function isSeverityCol(col) {
        return SEVERITY_NAME.test(col || "");
    }
    function ratingRank(v) {
        if (v === NULLKEY || v === null || v === undefined) return -1;
        var r = RATING_RANK[String(v).trim().toLowerCase()];
        return r === undefined ? null : r;
    }
    // True when every non-null value is a rating word and at least two
    // different ranks occur (one word alone says nothing about a scale).
    function isRatingScale(values) {
        var ranks = {};
        for (var i = 0; i < values.length; i++) {
            var r = ratingRank(values[i]);
            if (r === null) return false;
            if (r >= 0) ranks[r] = true;
        }
        return Object.keys(ranks).length >= 2;
    }
    function byRating(a, b) {
        return ratingRank(b) - ratingRank(a);
    }
    function dotClass(col, v) {
        if (v === NULLKEY || v === null || v === undefined) return "";
        if (RATING_COLS[col]) {
            var rr = ratingRank(v);
            return rr === null || rr < 0 ? "" : "r" + rr;
        }
        if (col === ROLE.status) {
            var c = statusClass(v);
            return c ? "c" + c : "";
        }
        if (col === ROLE.outcome) return outcomeClass(v);
        return "";
    }
    function humanWord(v) {
        return String(v).replace(/_/g, " ");
    }
    function nullLabel(col) {
        return "(no " + col + ")";
    }
    var CLASS_RANK = { ok: 0, "": 1, warn: 2, bad: 3 };
    // Turn per-bucket rows {t, g, n} into ordered groups with colours.
    function splitGroups(col, rows) {
        if (!col) return [{ key: "_all", label: "all", color: "var(--x-ok)" }];
        var tot = new Map();
        rows.forEach(function (r) {
            tot.set(r.g, (tot.get(r.g) || 0) + Number(r.n || 0));
        });
        var keys = Array.from(tot.keys());
        if (col === ROLE.status) {
            var cls = ["2xx", "3xx", "4xx", "5xx", "1xx"];
            keys.sort(function (a, b) {
                return cls.indexOf(a) - cls.indexOf(b);
            });
            return keys.map(function (k) {
                return { key: k, label: k === NULLKEY ? nullLabel(col) : k, color: { "2xx": "var(--x-ok)", "3xx": "var(--x-3xx)", "4xx": "var(--x-warn)", "5xx": "var(--x-bad)" }[k] || "var(--x-other)" };
            });
        }
        keys.sort(function (a, b) {
            return tot.get(b) - tot.get(a);
        });
        var top = keys.slice(0, SPLIT_MAX),
            other = keys.slice(SPLIT_MAX);
        var groups;
        if (col !== ROLE.status && col !== ROLE.outcome && isSeverityCol(col) && isRatingScale(top)) {
            RATING_COLS[col] = true;
            top.sort(byRating);
            groups = top.map(function (k) {
                var r = ratingRank(k);
                return { key: k, label: k === NULLKEY ? nullLabel(col) : k, color: r >= 0 ? RATING_COLOR[r] : "var(--x-other)" };
            });
        } else if (col === ROLE.outcome) {
            top.sort(function (a, b) {
                return CLASS_RANK[outcomeClass(a)] - CLASS_RANK[outcomeClass(b)];
            });
            groups = top.map(function (k, i) {
                var oc = outcomeClass(k);
                return { key: k, label: k === NULLKEY ? nullLabel(col) : humanWord(k), color: oc ? "var(--x-" + oc + ")" : "var(--x-cat-" + (i + 1) + ")" };
            });
        } else
            groups = top.map(function (k, i) {
                return { key: k, label: k === NULLKEY ? nullLabel(col) : k, color: k === NULLKEY ? "var(--x-other)" : "var(--x-cat-" + (i + 1) + ")" };
            });
        if (other.length) groups.push({ key: "_other", label: "Other", color: "var(--x-other)", members: other });
        return groups;
    }
    function groupOf(groups, g) {
        for (var i = 0; i < groups.length; i++) {
            if (groups[i].key === g) return i;
            if (groups[i].members && groups[i].members.indexOf(g) >= 0) return i;
        }
        return groups.length === 1 && groups[0].key === "_all" ? 0 : -1;
    }

    // ------------------------------------------------------------------
    // Views: each built as SQL (the record) and as an OData read (what runs)
    // ------------------------------------------------------------------
    function sortSpec() {
        if (S.sort && COL[S.sort.col]) return S.sort;
        if (TIME) return { col: TIME, dir: "desc" };
        if (KEY) return { col: KEY, dir: "asc" };
        return null;
    }
    function orderSql() {
        var s = sortSpec();
        return s ? qi(s.col) + " " + s.dir.toUpperCase() : "1";
    }
    function rowsSql(n) {
        return "SELECT *\nFROM " + REF + whereSql() + "\nORDER BY " + orderSql() + "\nLIMIT " + (n || PAGE);
    }
    // Pages grow: the first read is 100 rows, each further one 500 more
    // (100, 600, 1,100 ...). The service's $skip is not relied on.
    function rowsView(n, cols) {
        var s = sortSpec();
        return {
            sql: rowsSql(n),
            od: { $filter: odFilter(), $select: cols ? cols.join(",") : null, $orderby: s ? s.col + " " + s.dir : null, $top: String(n) },
            map: function (r) {
                return { rows: stripMeta(r.rows) };
            },
        };
    }
    function epochWidth(base) {
        var ms = base === "minute" ? MIN : base === "hour" ? HOUR : DAY;
        return Math.max(1, Math.round(ms / COL[TIME].epoch));
    }
    function histSql(st, sc) {
        var base = st.base === "month" ? "month" : st.base;
        var b = COL[TIME].epoch ? "FLOOR(" + qi(TIME) + " / " + epochWidth(st.base === "month" ? "day" : base) + ")" : "DATE_TRUNC('" + base + "', " + sqlT(TIME) + ")";
        var g = sc ? ", " + qi(sc) : "";
        var m = measureCol();
        return "SELECT " + b + " AS bucket" + (sc ? ", " + qi(sc) + " AS g" : "") + ", COUNT(*) AS n" + (m ? ", " + MEASURE_FN[measureFn()].sql + "(" + qi(m) + ") AS v" : "") + "\nFROM " + REF + whereSql() + "\nGROUP BY " + b + g + "\nORDER BY bucket";
    }
    // The histogram's bars count rows, or sum a numeric column. The count
    // is read either way: the total above the chart is a row count.
    function measureOptions() {
        return COLS.filter(function (c) {
            return c.kind === "number" && !c.epoch && c.name !== TIME && c.name !== ROLE.status && OD_IDENT.test(c.name);
        }).map(function (c) {
            return c.name;
        });
    }
    // The chart is "Show [field] · Summary [fn]": the field is the rows
    // (counted) or a numeric column, summarised per bar by count (rows
    // where it has a value), sum, average, min or max. S.measure is
    // "<fn>:<col>"; a bare column, from older links, is a sum.
    var MEASURE_FN = {
        count: { label: "count", sql: "COUNT", od: null, stack: true },
        sum: { label: "sum", sql: "SUM", od: "sum", stack: true },
        avg: { label: "average", sql: "AVG", od: "average", stack: false },
        min: { label: "min", sql: "MIN", od: "min", stack: false },
        max: { label: "max", sql: "MAX", od: "max", stack: false },
    };
    var MEASURE_RE = /^(count|sum|avg|min|max):/;
    function measureFn() {
        var m = String(S.measure || "").match(MEASURE_RE);
        return m ? m[1] : "sum";
    }
    function measureCol() {
        if (!TIME || !S.measure) return null;
        var c = String(S.measure).replace(MEASURE_RE, "");
        return measureOptions().indexOf(c) >= 0 ? c : null;
    }
    function measureLabel() {
        var m = measureCol();
        return m ? MEASURE_FN[measureFn()].label + " of " + m : "count of " + NOUN;
    }
    // Only a count or a sum adds up, so only those stack; an average, min
    // or max split draws one line per group instead.
    function measureStacks() {
        return !measureCol() || MEASURE_FN[measureFn()].stack;
    }
    function chartSplit() {
        return splitCol();
    }
    // OData has no count of non-null values: a count of a field reads the
    // rows where it has one, so its n is the measure.
    function odMeasureFilter() {
        var m = measureCol();
        return m && measureFn() === "count" ? "filter(" + m + " ne null)/" : "";
    }
    // A bucket's measure from a read: null when the bucket has no value
    // (a min over no rows); an OData count is its n (odMeasureFilter).
    function measureV(x) {
        if (x.v === undefined && measureCol() && measureFn() === "count") return Number(x.n || 0);
        return x.v === null || x.v === undefined ? null : Number(x.v);
    }
    function odAggregate() {
        var m = measureCol(),
            od = m ? MEASURE_FN[measureFn()].od : null;
        return "aggregate($count as n" + (od ? "," + m + " with " + od + " as v" : "") + ")";
    }
    function histView() {
        var st = histStep();
        var sc = chartSplit();
        var gkey = function (v) {
            if (sc && sc === ROLE.status) {
                var c = statusClass(v);
                return c ? c + "xx" : NULLKEY;
            }
            return key(v);
        };
        if (COL[TIME].epoch) {
            var w = epochWidth(st.base === "month" ? "day" : st.base);
            var conv = function (rows, gname) {
                return rows
                    .filter(function (x) {
                        return x.bin !== null && x.bin !== undefined;
                    })
                    .map(function (x) {
                        return { t: Number(x.bin) * w * COL[TIME].epoch, g: sc ? gkey(x[gname]) : "_all", n: Number(x.n || 0), v: measureV(x) };
                    });
            };
            return {
                sql: histSql(st, sc),
                sqlMap: function (r) {
                    return {
                        rows: conv(
                            r.rows.map(function (x) {
                                return { bin: x.bucket, g: x.g, n: x.n, v: x.v };
                            }),
                            "g",
                        ),
                    };
                },
                od: {
                    $apply: odApplyFilter() + odMeasureFilter() + "compute(floor(" + TIME + " div " + w + ") as bin)/groupby((bin" + (sc ? "," + sc : "") + ")," + odAggregate() + ")",
                    $top: String(OD_PAGE),
                },
                map: function (r) {
                    return { rows: conv(r.rows, sc) };
                },
            };
        }
        var parts = [
            ["year", "_y"],
            ["month", "_m"],
        ];
        if (st.base !== "month") parts.push(["day", "_d"]);
        if (st.base === "hour" || st.base === "minute") parts.push(["hour", "_h"]);
        if (st.base === "minute") parts.push(["minute", "_mi"]);
        return {
            sql: histSql(st, sc),
            sqlMap: function (r) {
                return {
                    rows: r.rows.map(function (x) {
                        return { t: parseTime(x.bucket, "timestamp"), g: sc ? gkey(x.g) : "_all", n: Number(x.n || 0), v: measureV(x) };
                    }),
                };
            },
            od: {
                $apply:
                    odApplyFilter() +
                    odMeasureFilter() +
                    "compute(" +
                    parts
                        .map(function (x) {
                            return x[0] + "(" + odT(TIME) + ") as " + x[1];
                        })
                        .join(",") +
                    ")/groupby((" +
                    parts
                        .map(function (x) {
                            return x[1];
                        })
                        .concat(sc ? [sc] : [])
                        .join(",") +
                    ")," +
                    odAggregate() +
                    ")",
                $top: String(OD_PAGE),
            },
            map: function (r) {
                return {
                    rows: r.rows
                        .filter(function (x) {
                            return x._y !== null && x._y !== undefined;
                        })
                        .map(function (x) {
                            return { t: Date.UTC(x._y, (x._m || 1) - 1, x._d || 1, x._h || 0, x._mi || 0), g: sc ? gkey(x[sc]) : "_all", n: Number(x.n || 0), v: measureV(x) };
                        }),
                };
            },
        };
    }
    function facetSql(f) {
        var c = qi(f.col);
        var vs = S.vsearch[f.col];
        if (f.kind === "list") {
            return "SELECT element, COUNT(*) AS n\nFROM " + REF + " CROSS JOIN UNNEST(SPLIT(COALESCE(" + c + ", ''), ',')) AS element" + whereSql(f.col, vs ? "element ILIKE " + lit("%" + vs + "%") : null) + "\nGROUP BY element\nORDER BY n DESC\nLIMIT " + FACET_TOP;
        }
        if (f.kind === "range") {
            var b = "FLOOR((" + c + " - " + fmtNum(f.lo) + ") / " + f.w + ")";
            return "SELECT " + b + " AS bin, COUNT(*) AS n\nFROM " + REF + whereSql(f.col) + "\nGROUP BY " + b + "\nORDER BY bin";
        }
        return "SELECT " + c + " AS value, COUNT(*) AS n\nFROM " + REF + whereSql(f.col, vs ? c + " ILIKE " + lit("%" + vs + "%") : null) + "\nGROUP BY " + c + "\nORDER BY n DESC\nLIMIT " + FACET_TOP;
    }
    // An unfiltered range facet, answered from $metadata's Distribution
    // instead of a read: rows in facetView's shape ({bin, n} with bin in
    // units of f.w, plus a null row), each carrying nb (the statistic's bin
    // count) and est, so rangeBody draws its bins rather than 20. Null when
    // anything but the facet's own filter applies (the statistic is the whole
    // snapshot), or when the facet's bounds are not the statistic's -- a
    // profile read from rows or SQL bins over other edges. The counts are
    // the catalog's re-bin of per-file histograms: estimates, exact in total.
    function facetFromMeta(f) {
        if (f.kind !== "range" || !USE_ODATA || odFilter(f.col)) return null;
        var st = META && META.cols[f.col];
        var d = st && st.Distribution;
        if (!d || Number(st.Min) !== f.lo || Number(st.Max) !== f.hi || !(f.hi > f.lo)) return null;
        var nb = d.length,
            per = 20 / nb;
        var rows = d.map(function (n, i) {
            return { bin: i * per, n: n, nb: nb, est: true };
        });
        if (/^\d+$/.test(st.NullCount || "") && Number(st.NullCount)) rows.push({ bin: null, n: Number(st.NullCount), nb: nb, est: true });
        return rows;
    }
    function facetView(f) {
        var vs = (S.vsearch[f.col] || "").toLowerCase();
        var col = f.col;
        if (f.kind === "range") {
            var fm = facetFromMeta(f);
            if (fm) return { sql: facetSql(f), rows: fm };
            return {
                sql: facetSql(f),
                od: {
                    $apply: odApplyFilter(col) + "compute(floor((" + col + " sub " + odNum(f.lo) + ") div " + odNum(f.w) + ") as bin)/groupby((bin),aggregate($count as n))",
                    $top: String(OD_PAGE),
                },
            };
        }
        if (f.kind === "list") {
            // No SPLIT in OData: count each distinct list, then split the
            // lists here and add their counts up per element. Exact.
            return {
                sql: facetSql(f),
                od: { $apply: odApplyFilter(col) + "groupby((" + col + "),aggregate($count as n))", $top: String(OD_PAGE) },
                map: function (r) {
                    var by = new Map();
                    r.rows.forEach(function (x) {
                        var v = x[col];
                        var els = v === null || v === undefined || v === "" ? [""] : String(v).split(",");
                        els.forEach(function (e) {
                            e = e.trim();
                            if (vs && e.toLowerCase().indexOf(vs) < 0) return;
                            by.set(e, (by.get(e) || 0) + Number(x.n || 0));
                        });
                    });
                    var rows = Array.from(by, function (kv) {
                        return { element: kv[0], n: kv[1] };
                    });
                    rows.sort(function (a, b) {
                        return b.n - a.n;
                    });
                    return { rows: rows.slice(0, FACET_TOP) };
                },
            };
        }
        var isStr = COL[col].kind === "string";
        var od = { $apply: odApplyFilter(col, vs && isStr ? "contains(tolower(" + col + ")," + odStr(vs) + ")" : null) + "groupby((" + col + "),aggregate($count as n))" };
        if (vs && !isStr) od.$top = String(OD_PAGE);
        else {
            od.$orderby = "n desc";
            od.$top = String(FACET_TOP);
        }
        return {
            sql: facetSql(f),
            od: od,
            map: function (r) {
                var rows = r.rows.map(function (x) {
                    return { value: x[col], n: x.n };
                });
                if (vs && !isStr)
                    rows = rows
                        .filter(function (x) {
                            return String(x.value).toLowerCase().indexOf(vs) >= 0;
                        })
                        .sort(function (a, b) {
                            return b.n - a.n;
                        })
                        .slice(0, FACET_TOP);
                return { rows: rows };
            },
        };
    }
    // A facet with every value returned and no filter of its own gives the
    // row count for free; otherwise (or with no time column) one COUNT(*).
    function countPlan() {
        if (TIME) return { from: "hist" };
        var free = FACETS.filter(function (f) {
            return isActive(f) && f.kind === "values" && f.distinct <= FACET_TOP && !filtersOn(f.col).length && !S.vsearch[f.col];
        })[0];
        if (free) return { from: "facet", col: free.col };
        return { from: "query", sql: "SELECT COUNT(*) AS n\nFROM " + REF + whereSql() };
    }
    function countView(sql) {
        return {
            sql: sql,
            od: { $filter: odFilter(), $count: "true", $top: "0" },
            map: function (r) {
                return { rows: [{ n: r.count || 0 }] };
            },
        };
    }

    function allQueries() {
        var Q = [{ label: "Rows", sql: rowsSql(LAST.rows ? Math.max(PAGE, LAST.rows.length) : PAGE) }];
        if (TIME) Q.push({ label: "Histogram" + (measureCol() ? ", " + measureLabel() : "") + (chartSplit() ? ", split by " + chartSplit() : "") + " (and the count)", sql: histView().sql });
        FACETS.filter(isActive).forEach(function (f) {
            if (facetFromMeta(f)) return; // drawn from $metadata, not run
            Q.push({ label: "Field: " + f.col + (f.kind === "values" ? "" : " (" + f.kind + ")"), sql: facetSql(f) });
        });
        var cp = countPlan();
        if (cp.from === "query") Q.push({ label: "Count", sql: cp.sql });
        return Q;
    }

    function hl(sql) {
        if (window.OpteryxSql && window.OpteryxSql.highlightHtml) return window.OpteryxSql.highlightHtml(sql);
        return esc(sql);
    }

    // ------------------------------------------------------------------
    // URL state: the whole view is a shareable link
    // ------------------------------------------------------------------
    function filterToken(f) {
        var v = f.v === NULLKEY ? "null" : f.v;
        if (f.t === "inc") return f.col + ":" + v;
        if (f.t === "exc") return f.col + ":!" + v;
        if (f.t === "cmp") return f.col + ":" + f.op + fmtNum(f.v);
        if (f.t === "pre") return f.col + ":" + v + "*";
        if (f.t === "cls") return f.col + ":" + v;
        if (f.t === "range") return f.col + ":" + fmtNum(f.v[0]) + ".." + fmtNum(f.v[1]);
        return "";
    }
    function writeUrl() {
        var p = new URLSearchParams();
        p.set(JOB ? "job" : "dataset", DATASET);
        if (VERSION) p.set("version", VERSION);
        ["dev", "debug"].forEach(function (flag) {
            if (PARAMS.get(flag)) p.set(flag, PARAMS.get(flag));
        });
        if (TIME) {
            p.set("time", TIME);
            if (S.preset !== null) {
                if (S.preset !== defaultPreset()) p.set("p", S.preset);
            } else if (!S.all) {
                p.set("from", isoZ(S.from));
                p.set("to", isoZ(S.to));
            }
        }
        FILT.forEach(function (f) {
            p.append("f", JSON.stringify([f.t, f.col, f.v === NULLKEY ? null : f.v, f.op || undefined]));
        });
        if (S.q) p.set("q", S.q);
        if (S.split !== null) p.set("split", S.split);
        if (S.measure) p.set("m", S.measure);
        if (S.log) p.set("scale", "log");
        // The range a zoom came from, so a link reopens What's different.
        if (S.base) {
            p.set("bf", S.base.all ? "all" : isoZ(S.base.from));
            if (!S.base.all) p.set("bt", isoZ(S.base.to));
            if (S.diff && S.base) p.set("diff", "1");
        }
        if (S.sort) p.set("sort", S.sort.col + ":" + S.sort.dir);
        if (S.cols) p.set("cols", S.cols.join(","));
        if (S.density !== "compact") p.set("density", S.density);
        var dr = DRAWER.row;
        if (dr) {
            if (keyIsUnique() && dr[KEY] !== null && dr[KEY] !== undefined) p.set("ev", String(dr[KEY]));
            else if (DRAWER.idx >= 0) p.set("evi", String(DRAWER.idx));
        }
        history.replaceState(null, "", "?" + p.toString());
    }
    var PENDING_EV = null;
    function readUrl() {
        var t = PARAMS.get("time");
        if (t === "") TIME = null;
        else if (t && TIMECOLS.indexOf(t) >= 0) TIME = t;
        resetTime();
        if (TIME) {
            var pr = PARAMS.get("p");
            var f = Date.parse(PARAMS.get("from") || ""),
                to = Date.parse(PARAMS.get("to") || "");
            if (pr === "all") resetTime();
            else if (pr && +pr) setPreset(+pr, true);
            else if (f && to && to > f) {
                S.all = false;
                S.preset = null;
                S.from = f;
                S.to = to;
            } else defaultTime();
        }
        FILT = [];
        PARAMS.getAll("f").forEach(function (s) {
            try {
                var a = JSON.parse(s);
                if (!Array.isArray(a) || !COL[a[1]]) return;
                var fl = { t: a[0], col: a[1], v: a[2] === null ? NULLKEY : a[2] };
                if (a[3]) fl.op = a[3];
                FILT.push(fl);
            } catch (e) {
                /* ignore a bad filter */
            }
        });
        // Links from before Dec 9 2026: f.<col>=v1|v2 and r.<col>=lo..hi
        PARAMS.forEach(function (v, k) {
            var c = k.slice(2);
            if (k.indexOf("f.") === 0 && COL[c])
                v.split("|").forEach(function (x) {
                    FILT.push({ t: "inc", col: c, v: x === "~null" ? NULLKEY : x });
                });
            if (k.indexOf("r.") === 0 && COL[c]) {
                var a = v.split("..").map(Number);
                if (a.length === 2 && !isNaN(a[0]) && !isNaN(a[1])) FILT.push({ t: "range", col: c, v: a });
            }
        });
        S.q = (PARAMS.get("q") || "").toLowerCase();
        $("q").value = S.q;
        if (PARAMS.has("split")) S.split = PARAMS.get("split");
        if (PARAMS.get("m") && COL[String(PARAMS.get("m")).replace(MEASURE_RE, "")]) S.measure = PARAMS.get("m");
        S.log = PARAMS.get("scale") === "log";
        if (TIME && PARAMS.get("bf")) {
            if (PARAMS.get("bf") === "all") {
                var keepT = { from: S.from, to: S.to, all: S.all, preset: S.preset };
                resetTime();
                S.base = { from: S.from, to: S.to, all: true, preset: "all" };
                Object.assign(S, keepT);
            } else {
                var bf = Date.parse(PARAMS.get("bf")),
                    bt = Date.parse(PARAMS.get("bt") || "");
                if (bf && bt && bt > bf) S.base = { from: bf, to: bt, all: false, preset: null };
            }
            S.diff = !!S.base && PARAMS.get("diff") === "1";
        }
        var so = (PARAMS.get("sort") || "").split(":");
        if (so[0] && COL[so[0]]) S.sort = { col: so[0], dir: so[1] === "asc" ? "asc" : "desc" };
        if (PARAMS.get("cols"))
            S.cols = PARAMS.get("cols")
                .split(",")
                .filter(function (c) {
                    return COL[c];
                });
        if (PARAMS.get("density")) S.density = PARAMS.get("density") === "comfortable" ? "comfortable" : "compact";
        if (PARAMS.get("ev") !== null) PENDING_EV = { key: PARAMS.get("ev") };
        else if (PARAMS.get("evi") !== null) PENDING_EV = { idx: +PARAMS.get("evi") };
    }

    // ------------------------------------------------------------------
    // Render. Each piece fills in as its read returns; a newer render (gen)
    // wins, so a slow answer to an old click never overwrites. The previous
    // numbers stay on screen at half opacity until then.
    // ------------------------------------------------------------------
    var gen = 0;
    var LAST = { facets: {}, hist: null, rows: null, more: false, count: null };
    var COUNT = null;

    function render() {
        var my = ++gen;
        recordRecent();
        hideBanner();
        renderBar();
        renderChips();
        writeUrl();
        renderToolbar();
        renderFacetsShell();
        $("rows").classList.add("is-loading");
        $("hist").classList.add("is-loading");
        $("count").classList.add("is-loading");

        var cp = countPlan();
        loadRows(my, PAGE);
        if (TIME) {
            runView(histView()).then(
                function (r) {
                    if (my !== gen) return;
                    $("hist").classList.remove("is-loading");
                    LAST.hist = r.rows;
                    renderHist();
                    setCount(sumN(r.rows));
                },
                function (err) {
                    if (my !== gen) return;
                    $("hist").classList.remove("is-loading");
                    $("hist-svg").innerHTML = "";
                    showBanner(err);
                },
            );
        } else renderHistShell();
        FACETS.filter(isActive).forEach(function (f) {
            runFacet(f, my, cp);
        });
        if (S.base && S.diff) runDiff();
        if (cp.from === "query") {
            runView(countView(cp.sql)).then(
                function (r) {
                    if (my === gen) setCount(Number((r.rows[0] || {}).n || 0));
                },
                function (err) {
                    if (my === gen) showBanner(err);
                },
            );
        }
    }
    // The rows are read in two steps. A table can have hundreds of columns
    // and the grid shows a handful, so the first read asks for just those (plus
    // what the grid and drawer title need), which is quick. The drawer wants
    // every field, so a second read of the same rows, with no $select, follows
    // and fills the rest in. Until it lands the drawer shows what it has and a
    // waiting note. A table whose grid already needs every column, or one
    // read through SQL, is read once, as before.
    // A table with fewer columns than this is read once, whole: there is little
    // to save. A wider one is read in two steps, the first holding this many of
    // its best columns (the ones the grid would show if it showed this many) so
    // that adding a few to the grid needs no new read. TBC: 20 is a first guess.
    var NARROW_AT = 20;
    var PARTIAL = new WeakSet(); // rows read without all their fields
    var FULL_TOK = 0;
    function narrowCols() {
        if (!USE_ODATA || COLS.length < NARROW_AT) return null;
        var want = visibleCols().slice();
        RANKED_COLS.slice(0, NARROW_AT).forEach(function (c) {
            if (COL[c] && want.indexOf(c) < 0) want.push(c);
        });
        var so = sortSpec();
        [so && so.col, KEY, TIME, LABEL, ROLE.status, ROLE.outcome, ROLE.method, ROLE.duration, ROLE.path].forEach(function (c) {
            if (c && COL[c] && want.indexOf(c) < 0) want.push(c);
        });
        if (want.length >= COLS.length) return null;
        if (
            !want.every(function (c) {
                return OD_IDENT.test(c);
            })
        )
            return null;
        return want;
    }
    // Fold the full rows into the ones on screen. The grid's rows are updated
    // in place (the drawer holds one of those objects) when every row is the
    // one it was; if anything differs, such as a table that changed between
    // the two reads, the full rows replace them. True when they replaced.
    function mergeFull(full) {
        var cur = LAST.rows || [];
        var same =
            full.length === cur.length &&
            cur.every(function (r, i) {
                return Object.keys(r).every(function (k) {
                    return String(r[k]) === String(full[i][k]);
                });
            });
        if (same) {
            cur.forEach(function (r, i) {
                Object.assign(r, full[i]);
                PARTIAL.delete(r);
            });
            return false;
        }
        var open = DRAWER.row;
        var at = open && DRAWER.idx >= 0 ? full.findIndex(function (r) { return sameRow(r, open); }) : -1;
        LAST.rows = full;
        if (at >= 0) {
            DRAWER.row = full[at];
            DRAWER.idx = at;
        }
        return true;
    }
    function refreshDrawerFields() {
        if (!DRAWER.row || DRAWER.tab === "around") return;
        var body = $("dw-body");
        var top = body ? body.scrollTop : 0;
        renderDrawer(false);
        body = $("dw-body");
        if (body) body.scrollTop = top;
    }
    function loadFullRows(my, n) {
        var tok = ++FULL_TOK;
        LAST.fullErr = null;
        runView(rowsView(n)).then(
            function (r) {
                if (my !== gen || tok !== FULL_TOK) return;
                if (mergeFull(r.rows)) {
                    renderRows(false);
                    renderToolbar();
                }
                refreshDrawerFields();
            },
            function (err) {
                if (my !== gen || tok !== FULL_TOK) return;
                LAST.fullErr = err || new Error("failed");
                refreshDrawerFields();
            },
        );
    }
    function loadRows(my, n) {
        var cols = narrowCols();
        return runView(rowsView(n, cols)).then(
            function (r) {
                if (my !== gen) return;
                $("rows").classList.remove("is-loading");
                var first = !LAST.rows || n === PAGE;
                LAST.rows = r.rows;
                LAST.more = r.rows.length >= n;
                LAST.fullErr = null;
                if (cols && r.rows.length) {
                    r.rows.forEach(function (x) {
                        PARTIAL.add(x);
                    });
                    FULL_TOK++; // an older full read no longer matches these rows
                }
                renderRows(first);
                renderToolbar();
                if (PENDING_EV) openPendingEvent();
                else if (DRAWER.row && DRAWER.idx >= 0) renderDrawer();
                if (cols && r.rows.length) loadFullRows(my, n);
            },
            function (err) {
                if (my !== gen) return;
                $("rows").classList.remove("is-loading");
                showBanner(err);
                if (!LAST.rows) $("rows").innerHTML = "";
            },
        );
    }
    function runFacet(f, my, cp) {
        var el = document.querySelector('.fc[data-col="' + CSS.escape(f.col) + '"] .fc-body');
        if (el) el.classList.add("is-loading");
        runView(facetView(f)).then(
            function (r) {
                if (my !== gen) return;
                LAST.facets[f.col] = r.rows;
                fillFacet(f, r.rows);
                if (!FILT.length && document.activeElement !== $("q")) renderPlaceholder();
                if (cp && cp.from === "facet" && cp.col === f.col) setCount(sumN(r.rows));
            },
            function (err) {
                if (my !== gen) return;
                var b = document.querySelector('.fc[data-col="' + CSS.escape(f.col) + '"] .fc-body');
                if (b) {
                    b.classList.remove("is-loading");
                    b.innerHTML = '<div class="fc-err">' + esc(errText(err)) + "</div>";
                }
            },
        );
    }
    function setCount(n) {
        COUNT = n;
        $("count").classList.remove("is-loading");
        $("count").textContent = fmtN(n);
        var sub = NOUN;
        if (TIME && !S.all && S.preset === defaultPreset()) sub += " in the last " + DEFAULT_DAYS + " days of data";
        if (TIME && LAST.hist) sub += " · 1 bar = " + histStep().label;
        $("count-sub").textContent = sub;
        renderToolbar();
    }

    function showBanner(err) {
        var b = $("banner");
        b.innerHTML = "<span>Couldn't load " + NOUN + ": " + esc(errText(err)) + ".</span>" + '<button class="x-link" data-retry="1">Retry</button>';
        b.hidden = false;
    }
    function hideBanner() {
        $("banner").hidden = true;
    }
    $("banner").addEventListener("click", function (e) {
        if (e.target.dataset.retry) render();
    });

    // ---- header and query bar ------------------------------------------------
    function renderBar() {
        $("time-ctl").hidden = !TIMECOLS.length;
        if (!TIMECOLS.length) return;
        // One control for the window, as in GCP: it reads "Last 7 days"
        // for a preset and the dates for anything else (a drag, typed
        // dates, a span around a time), which takes the tint and a Reset.
        var custom = !TIME ? false : !S.all && presetList().indexOf(S.preset) < 0 && S.preset !== 1825;
        var named = TIME && (S.all || presetLabel(S.preset));
        $("range-lbl").textContent = !TIME ? "No time column" : S.all ? presetLabel("all") : named ? presetLabel(S.preset) : rangeShort();
        $("range-zone").hidden = !TIME || S.all;
        $("range-zone").textContent = named && !S.all ? "· " + rangeShort() + " UTC" : "UTC";
        $("range-btn").classList.toggle("on", custom);
        $("range-btn").title = TIME ? rangeText() + " · by " + TIME + ". Choose dates or the time field." : "Choose a time field";
        $("range-reset").hidden = !custom;
    }

    // The description under the count. Data licences ask for attribution,
    // and loaders write it here, so it is never hidden: two lines, then a
    // More to show the rest. It is markdown: the subset documented at
    // /docs/core-concepts/markdown-in-descriptions (bold, italic, code,
    // links, headings, lists, fenced code), ported as notifications.js did,
    // since this page loads neither it nor sql_ide.js. Everything is escaped
    // before any markup is applied: whoever loaded the data wrote this text.
    // Bare URLs are links too ("Data from NASA (https://…)").
    function mdUrl(u) {
        // Trailing punctuation is the sentence's, and so is a ")" or "]"
        // the URL didn't open: "(https://x.org/)".
        for (;;) {
            if (/[.,;:!?]$/.test(u)) u = u.slice(0, -1);
            else if (/\)$/.test(u) && u.split(")").length > u.split("(").length) u = u.slice(0, -1);
            else if (/\]$/.test(u) && u.split("]").length > u.split("[").length) u = u.slice(0, -1);
            else break;
        }
        return u;
    }
    function mdInline(raw) {
        // Code spans and links come out first, as placeholders, so nothing
        // inside them is read as emphasis or as another link.
        var held = [];
        var hold = function (html) {
            held.push(html);
            return "\u0000" + (held.length - 1) + "\u0000";
        };
        // Emphasis applies inside a link's text as well as around it.
        var emph = function (h) {
            return h
                .replace(/\*\*(.+?)\*\*|__(.+?)__/g, function (m, x, y) {
                    return "<strong>" + (x || y) + "</strong>";
                })
                .replace(/(^|[^*\w])\*(?!\s)([^*]+?)\*|(^|[^_\w])_(?!\s)([^_]+?)_(?!\w)/g, function (m, p1, x, p2, y) {
                    return (p1 || p2 || "") + "<em>" + (x || y) + "</em>";
                });
        };
        var a = function (url, text) {
            return '<a href="' + url + '" target="_blank" rel="noopener noreferrer">' + text + "</a>";
        };
        var out = esc(String(raw).replace(/\u0000/g, ""))
            .replace(/`([^`]+)`/g, function (m, c) {
                return hold("<code>" + c + "</code>");
            })
            .replace(/\[([^\]]+)\]\((https?:\/\/[^\s]+?|mailto:[^\s)]+)\)(?![^\s(]*\))/g, function (m, t, u) {
                return hold(a(u, emph(t)));
            })
            .replace(/https?:\/\/[^\s<>"]+/g, function (u) {
                var url = mdUrl(u.replace(/&#39;.*$/, ""));
                return hold(a(url, url)) + u.slice(url.length);
            });
        out = emph(out);
        // Placeholders can nest (a code span in a link's text): resolve to a fixpoint.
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
            html += "<" + tag + ">" + list.items.map(function (it) {
                return "<li>" + mdInline(it) + "</li>";
            }).join("") + "</" + tag + ">";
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
                html += '<p class="x-about-h">' + mdInline(h[1]) + "</p>";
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
    function renderMd(text) {
        var html = "";
        var fence = /```[\w-]*[ \t]*\n?([\s\S]*?)(?:```|$)/g;
        var last = 0;
        var m;
        text = text.replace(/\r\n?/g, "\n");
        while ((m = fence.exec(text)) !== null) {
            if (m.index > last) html += mdBlocks(text.slice(last, m.index));
            html += "<pre>" + esc(m[1].replace(/\n+$/, "")) + "</pre>";
            last = fence.lastIndex;
            if (m[0] === "") fence.lastIndex++;
        }
        if (last < text.length) html += mdBlocks(text.slice(last));
        return html;
    }
    function renderAbout() {
        var el = $("about");
        el.hidden = !ABOUT;
        if (!ABOUT) return;
        $("about-text").innerHTML = renderMd(ABOUT);
        var more = $("about-more");
        el.classList.remove("open");
        more.hidden = $("about-text").scrollHeight <= $("about-text").clientHeight + 1;
        more.textContent = "More";
    }
    $("about-more").addEventListener("click", function () {
        var open = $("about").classList.toggle("open");
        this.textContent = open ? "Less" : "More";
        this.setAttribute("aria-expanded", open ? "true" : "false");
    });

    function renderSnapshot() {
        var s = $("snap");
        var when = SNAP_TS || (TIME ? MAX_TS : null);
        if (when) {
            s.textContent = "Snapshot " + fmtWhen(when);
            s.title = (SNAPSHOT ? "Snapshot " + SNAPSHOT + ". " : "") + (SNAP_TS ? "" : "The newest " + TIME + " in it.") + " Results are cached per snapshot.";
        } else if (SNAPSHOT) {
            s.textContent = "Snapshot " + SNAPSHOT.slice(0, 8);
            s.title = "Snapshot " + SNAPSHOT + ". Results are cached per snapshot.";
        }
        renderLive();
    }
    // New rows: one count of rows newer than the snapshot's latest time,
    // every 5 minutes while the tab is visible, and on demand. Each count
    // is a billed read (filtered on the time column, so files older than
    // the snapshot are skipped). Checking stops once new rows are found:
    // "N new · Load" reopens on the newest snapshot.
    var LIVE = { state: "idle", n: 0, at: 0, timer: null };
    var LIVE_EVERY = 5 * MIN;
    function hm2(ms) {
        var d = new Date(ms);
        return String(d.getUTCHours()).padStart(2, "0") + ":" + String(d.getUTCMinutes()).padStart(2, "0") + " UTC";
    }
    // Only on current: an older version doesn't get new rows, and the
    // picker is the way back to current from one.
    function liveOn() {
        return !!TIME && !VERSION && !JOB;
    }
    function renderLive() {
        var el = $("live");
        // An older version: no checking, a note and the way back instead.
        if (VERSION && !JOB) {
            el.hidden = false;
            el.className = "x-live old";
            el.title = "This is an older version of the dataset.";
            el.innerHTML =
                '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><circle cx="8" cy="8" r="6.2"/><path d="M8 4.8v3.6M8 11h.01"/></svg>Not the latest · <button class="x-link" data-live="current">Go to current</button>';
            return;
        }
        el.className = "x-live";
        el.hidden = !liveOn();
        if (!liveOn()) return;
        el.classList.toggle("new", LIVE.state === "new");
        var next = LIVE.at + LIVE_EVERY;
        var tip = (LIVE.at ? "Last checked " + hm2(LIVE.at) + ". " : "") + "Checks for newer " + NOUN + " every 5 minutes while this tab is open (one read each).";
        el.title = tip;
        if (LIVE.state === "new") {
            el.title = fmtN(LIVE.n) + " newer " + NOUN + " since this snapshot. Load reopens the view on the newest snapshot.";
            el.innerHTML = '<span class="dot"></span>Newer data · <button class="x-link" data-live="load">Load</button>';
        }
        else if (LIVE.state === "checking") el.innerHTML = '<span class="dot"></span>Checking…';
        else if (LIVE.state === "error") el.innerHTML = '<span class="dot"></span>Couldn’t check · <button class="x-link" data-live="check">Retry</button>';
        else el.innerHTML = '<span class="dot"></span>Up to date · <button class="x-link" data-live="check" title="Next automatic check ' + hm2(next) + '">Check again</button>';
    }
    function checkLive() {
        if (!liveOn() || LIVE.state === "checking" || LIVE.state === "new") return;
        LIVE.state = "checking";
        renderLive();
        var after = MAX_TS + (COL[TIME].kind === "date" ? DAY : 1);
        var url = { $filter: odT(TIME) + " ge " + odTime(after), $count: "true", $top: "0" };
        var p = USE_ODATA
            ? (function () {
                  // Unpinned: the question is what current holds now.
                  var u = odPath("") + "?" + new URLSearchParams(url).toString();
                  queriesRun++;
                  return odFetch(u).then(function (b) {
                      return Number(b["@odata.count"] || 0);
                  });
              })()
            : (function () {
                  var sql = "SELECT COUNT(*) AS n FROM " + REF_BASE + " WHERE " + sqlT(TIME) + " >= " + timeLit(after);
                  RESULT_CACHE.delete(sql); // each check asks afresh
                  return runQuery(sql);
              })().then(function (r) {
                  return Number((r.rows[0] || {}).n || 0);
              });
        p.then(
            function (n) {
                LIVE.state = n ? "new" : "none";
                LIVE.n = n;
                LIVE.at = Date.now();
                renderLive();
                scheduleLive();
            },
            function () {
                LIVE.state = "error";
                LIVE.at = Date.now();
                renderLive();
                scheduleLive();
            },
        );
    }
    function scheduleLive() {
        clearTimeout(LIVE.timer);
        LIVE.timer = null;
        if (!liveOn() || LIVE.state === "new" || document.hidden) return;
        var wait = Math.max(0, LIVE.at + LIVE_EVERY - Date.now());
        LIVE.timer = setTimeout(checkLive, wait);
    }
    function startLive() {
        if (!LIVE.at) LIVE.at = Date.now(); // the page just loaded: up to date now
        renderLive();
        scheduleLive();
    }
    // A hidden tab doesn't check; coming back checks at once if one is due.
    document.addEventListener("visibilitychange", scheduleLive);
    $("live").addEventListener("click", function (e) {
        var a = e.target.dataset.live;
        if (a === "current") switchVersion("");
        else if (a === "check") checkLive();
        else if (a === "load") {
            // A fresh visit to the same view: new snapshot, new profile.
            RESULT_CACHE.clear();
            writeUrl();
            window.location.reload();
        }
    });

    // ---- chips inside the search input ---------------------------------------
    function chipHtml(f, i) {
        var v = f.v === NULLKEY ? "null" : f.v;
        var body;
        if (f.t === "inc") body = '<span class="k">' + esc(f.col) + ":</span>" + esc(v);
        else if (f.t === "exc") body = '<span class="ne">≠</span> <span class="k">' + esc(f.col) + ":</span>" + esc(v);
        else if (f.t === "cmp") body = '<span class="k">' + esc(f.col) + ":</span>" + esc(f.op + fmtNum(f.v));
        else if (f.t === "pre") body = '<span class="k">' + esc(f.col) + ":</span>" + esc(v) + "*";
        else if (f.t === "cls") body = '<span class="k">' + esc(f.col) + ":</span>" + esc(v);
        else body = '<span class="k">' + esc(f.col) + ":</span>" + esc(fmtNum(f.v[0]) + "–" + fmtNum(f.v[1]));
        var title = filterToken(f);
        return '<span class="chip' + (f.t === "exc" ? " ex" : "") + (f.t === "range" ? "" : " editable") + '" data-chip="' + i + '" title="' + esc(title) + (f.t === "range" ? "" : " (click to edit)") + '"><span>' + body + '</span><button data-unchip="' + i + '" aria-label="Remove filter ' + esc(title) + '">×</button></span>';
    }
    function renderChips() {
        $("chips").innerHTML = FILT.map(chipHtml).join("");
        renderPlaceholder();
        renderFieldsBtn();
    }
    function renderPlaceholder() {
        var what = ROLE.path ? ROLE.path + "s" + (KEY ? " and ids" : "") : SEARCH.length ? "text" : "";
        $("q").placeholder = FILT.length ? "Add a filter or search…" : (what ? "Search " + what + ", or filter: " : "Filter: ") + examples();
    }
    function examples() {
        var ex = [];
        if (ROLE.status) ex.push(ROLE.status + ":4xx");
        FIELDS.forEach(function (c) {
            if (ex.length < 2 && c !== ROLE.status && c !== ROLE.outcome && c !== ROLE.path && isList(c) === false && COL[c].kind === "string" && (pOf(c).maxLen || 0) <= 16) {
                var vals = LAST.facets[c];
                var v = vals && vals[0] && vals[0].value;
                if (v && String(v).length < 14 && !/\s/.test(v)) ex.push(c + ":" + v);
            }
        });
        var num = ROLE.duration || (FACETS.filter((f) => f.kind === "range")[0] || {}).col;
        if (num) ex.push(num + ":>" + (ROLE.duration ? "500" : fmtNum(pOf(num).hi / 2)));
        return ex.slice(0, 3).join("  ") || "field:value";
    }
    // Clicking a chip's body takes it back into the box to edit: the filter
    // is removed and its field:value text is put in the box, value selected.
    // Ranges have no typed form, so they only offer the ×.
    function editChip(i) {
        var f = FILT[i];
        if (!f || f.t === "range") return false;
        // Whatever is still in the box (a chip edited a moment ago) becomes
        // filters first, so editing a second chip doesn't pile text up.
        if ($("q").value.trim()) {
            commitInput(true);
            i = FILT.indexOf(f);
            if (i < 0) return false;
        }
        var v = f.v === NULLKEY ? "null" : String(f.v);
        var q = $("q");
        var head = f.col + ":" + (f.t === "exc" ? "!" : f.t === "cmp" ? f.op : "");
        var val = f.t === "cmp" ? String(f.v) : /\s/.test(v) ? '"' + v + '"' : v;
        var tail = f.t === "pre" ? "*" : "";
        var pre = q.value.replace(/\s*$/, "");
        pre = pre ? pre + " " : "";
        FILT.splice(i, 1);
        viewChanged();
        render();
        q.value = pre + head + val + tail;
        q.focus();
        var start = pre.length + head.length;
        q.setSelectionRange(start, start + val.length);
        renderAc();
        return true;
    }
    $("chips").addEventListener("click", function (e) {
        var b = e.target.closest("[data-unchip]");
        if (!b) {
            var c = e.target.closest(".chip");
            if (c && c.dataset.chip !== undefined && editChip(+c.dataset.chip)) e.stopPropagation();
            return;
        }
        e.stopPropagation();
        FILT.splice(+b.dataset.unchip, 1);
        viewChanged();
        render();
        $("q").focus();
    });
    $("search").addEventListener("click", function (e) {
        if (e.target === $("search") || e.target.closest(".x-search-ico")) $("q").focus();
    });

    // ---- typed filters --------------------------------------------------------
    function resolveCol(name) {
        if (COL[name]) return name;
        var lower = name.toLowerCase();
        for (var i = 0; i < COLS.length; i++) if (COLS[i].name.toLowerCase() === lower) return COLS[i].name;
        return null;
    }
    // "field:value" in any of its forms → a filter, or null if not one.
    function parseToken(tok) {
        var m = /^([A-Za-z_][\w.]*):(.+)$/.exec(tok);
        if (!m) return null;
        var col = resolveCol(m[1]);
        if (!col) return null;
        var v = m[2].replace(/^"(.*)"$/, "$1");
        var kind = COL[col].kind;
        var cm = /^(>=|<=|>|<)(-?\d+(\.\d+)?)$/.exec(v);
        if (cm && (kind === "number" || kind === "string")) return { t: "cmp", col: col, op: cm[1], v: Number(cm[2]) };
        if (col === ROLE.status && /^[1-5]xx$/i.test(v)) return { t: "cls", col: col, v: v.toLowerCase() };
        var neg = v.charAt(0) === "!";
        if (neg) v = v.slice(1);
        if (!v) return null;
        if (!neg && v.length > 1 && v.slice(-1) === "*" && kind === "string") return { t: "pre", col: col, v: v.slice(0, -1) };
        if (/^(null|\(none\))$/i.test(v)) v = NULLKEY;
        else if (kind === "bool") v = /^(true|1|yes)$/i.test(v) ? "true" : "false";
        return { t: neg ? "exc" : "inc", col: col, v: v };
    }
    function tokens(text) {
        var out = [],
            re = /(\S+:"[^"]*"|"[^"]*"|\S+)/g,
            m;
        while ((m = re.exec(text))) out.push(m[1]);
        // "field: value" (a space after the colon) means "field:value" when
        // field is a real column; join the pair so it isn't read as free text.
        var joined = [];
        for (var i = 0; i < out.length; i++) {
            var t = out[i];
            if (i + 1 < out.length && /^[A-Za-z_][\w.]*:$/.test(t) && resolveCol(t.slice(0, -1))) {
                joined.push(t + out[i + 1]);
                i++;
            } else joined.push(t);
        }
        return joined;
    }
    // Commit every field:value token in the box as a chip; what is left is
    // free text, which searches every string column.
    function commitInput(final) {
        var text = $("q").value;
        var toks = tokens(text);
        var rest = [],
            added = 0;
        toks.forEach(function (t, i) {
            var last = i === toks.length - 1 && !/\s$/.test(text);
            var f = !final && last ? null : parseToken(t);
            if (f) {
                addFilter(f);
                added++;
            } else rest.push(t);
        });
        var free = rest.join(" ") + (!final && /\s$/.test(text) && rest.length ? " " : "");
        $("q").value = free;
        var q = rest
            .filter(function (t) {
                // A filter still being typed ("field:", "field:val") is not
                // a search: it waits for Enter or a space to become a chip.
                var fm = /^([A-Za-z_][\w.]*):/.exec(t);
                return !(fm && resolveCol(fm[1]));
            })
            .join(" ")
            .replace(/"/g, "")
            .trim()
            .toLowerCase();
        var changed = added || q !== S.q;
        S.q = q;
        if (changed) {
            viewChanged();
            render();
        }
        return added;
    }

    // ---- recent searches -------------------------------------------------------------
    // The filters and search text of the last few views of this dataset,
    // kept in this browser. Offered when the box is empty. A search typed
    // a word at a time is saved once: an entry that only extends the one
    // before it, a moment later, replaces it.
    var RECENT_MAX = 8;
    function recentKey() {
        return "opteryx_explore_recent:" + DATASET;
    }
    function searchLabel(filt, q) {
        return filt
            .map(filterToken)
            .concat(q ? [q] : [])
            .join(" ");
    }
    function readRecent() {
        try {
            var a = JSON.parse(localStorage.getItem(recentKey()) || "[]");
            return Array.isArray(a) ? a : [];
        } catch (e) {
            return [];
        }
    }
    function recordRecent() {
        if (!FILT.length && !S.q) return;
        var label = searchLabel(FILT, S.q);
        var list = readRecent().filter(function (r) {
            return r.label !== label;
        });
        var last = list[0];
        if (last && Date.now() - last.at < 30000 && (label.indexOf(last.label) === 0 || last.label.indexOf(label) === 0)) list.shift();
        list.unshift({
            label: label,
            q: S.q,
            f: FILT.map(function (f) {
                return [f.t, f.col, f.v === NULLKEY ? null : f.v, f.op || null];
            }),
            at: Date.now(),
        });
        try {
            localStorage.setItem(recentKey(), JSON.stringify(list.slice(0, RECENT_MAX)));
        } catch (e) {
            /* ignore */
        }
    }
    function applyRecent(r) {
        FILT = [];
        (r.f || []).forEach(function (a) {
            if (!COL[a[1]]) return;
            var f = { t: a[0], col: a[1], v: a[2] === null ? NULLKEY : a[2] };
            if (a[3]) f.op = a[3];
            FILT.push(f);
        });
        S.q = r.q || "";
        $("q").value = S.q;
        viewChanged();
        render();
    }

    // ---- autocomplete -----------------------------------------------------------
    var AC = { items: [], on: -1 };
    function currentToken() {
        var v = $("q").value;
        var caret = $("q").selectionStart || v.length;
        var before = v.slice(0, caret);
        var m = /(\S*)$/.exec(before);
        return { text: m[1], start: caret - m[1].length, end: caret };
    }
    // ---- starters: "Explore" in the empty search box's list ----------------------
    // Made from what this page has already read (the facets, the numeric
    // fields, the chart), so every dataset gets them, a user's own included,
    // and none goes stale: the spike is today's tallest bar, not a date
    // someone wrote down. At most four, and nothing that is already on.
    var IDEA_MAX = 4;
    var NOT_A_MEASURE = /(^|_)(id|key|code|num|number|no|year|month|week|day|hour|season|lat|lon|lng|latitude|longitude|zip|fips)$/i;
    var MEASURE_NAME = /(score|price|amount|cost|revenue|total|value|size|bytes|mass|magnitude|radius|distance|duration|latency|temperature|runs|yards|points)/i;
    function facetRows(col) {
        return (LAST.facets[col] || []).filter(function (r) {
            return r.value !== null && r.value !== undefined && r.value !== NULLKEY;
        });
    }
    function exploreIdeas() {
        var out = [];
        var chart = !!TIME && !S.histOff;
        var free = FACETS.filter(function (f) {
            return !f.extra && f.kind === "values" && !filtersOn(f.col).length && facetRows(f.col).length >= 2;
        });
        // 1. The tallest bar, when it stands well above the rest: zoom to it
        // with the comparison open, as a click on it and What's different do.
        if (chart && H.buckets.length >= 8) {
            var ns = H.buckets
                .map(function (b) {
                    return b.n;
                })
                .filter(function (n) {
                    return n > 0;
                })
                .sort(function (a, b) {
                    return a - b;
                });
            var med = ns[Math.floor(ns.length / 2)] || 0;
            var peak = H.buckets.reduce(function (a, b) {
                return !a || b.n > a.n ? b : a;
            }, null);
            if (peak && med && peak.n >= med * 3 && ns.length >= 5) {
                var st = histStep();
                out.push({
                    label: "What\u2019s different about " + bucketText(peak, st),
                    sub: fmtN(peak.n),
                    act: function () {
                        S.base = null;
                        S.diff = true;
                        setRange(peak.t0, peak.t1, true);
                        return "done";
                    },
                });
            }
        }
        // 2. The worst of a severity: only CRITICAL.
        var rc = free.find(function (f) {
            return RATING_COLS[f.col];
        });
        if (rc) {
            var worst = facetRows(rc.col)
                .slice()
                .sort(function (a, b) {
                    return ratingRank(b.value) - ratingRank(a.value);
                })[0];
            if (worst && ratingRank(worst.value) >= 4)
                out.push({
                    label: "Only " + worst.value + " " + rc.col,
                    sub: fmtN(worst.n),
                    act: function () {
                        addFilter({ t: "inc", col: rc.col, v: worst.value });
                    },
                });
        }
        // 3. A number summarised per group, and 4. a split of the count. The
        // split is a few groups: a severity first, then nearest four values
        // (a yes/no splits less than an attack vector does).
        var now = chartSplit();
        var splits = chart
            ? splitOptions()
                  .filter(function (c) {
                      return c !== now && !filtersOn(c).length;
                  })
                  .map(function (c) {
                      var p = pOf(c);
                      return { col: c, d: p.distinct || 99, rate: !!RATING_COLS[c] };
                  })
                  .filter(function (x) {
                      return x.d >= 2 && x.d <= 8;
                  })
                  .sort(function (a, b) {
                      return b.rate - a.rate || Math.abs(a.d - 4) - Math.abs(b.d - 4);
                  })
            : [];
        // Ids, codes and calendar parts are numbers nobody averages, and
        // a number with a handful of values is a category (quad_class 1-4).
        var nums = chart
            ? measureOptions().filter(function (c) {
                  return !NOT_A_MEASURE.test(c) && pOf(c).kind === "range";
              })
            : [];
        var m =
            (ROLE.duration && nums.indexOf(ROLE.duration) >= 0 && ROLE.duration) ||
            nums.find(function (c) {
                return MEASURE_NAME.test(c);
            }) ||
            nums[0];
        if (m && measureCol() !== m) {
            var by = splits[0] && splits[0].col;
            out.push({
                label: "Average " + m + (by ? " by " + by : " over time"),
                act: function () {
                    S.measure = "avg:" + m;
                    if (by) S.split = by;
                    return "chart";
                },
            });
            if (by) splits.shift();
        }
        if (splits[0]) {
            var sp = splits[0].col;
            out.push({
                label: "Split the chart by " + sp,
                act: function () {
                    S.split = sp;
                    return "chart";
                },
            });
        }
        // 5. A word that is most of the rows hides the rest: leave it out.
        // Words only: "leave out st_nrvc: 0" says nothing to a reader.
        var dom = null;
        free.forEach(function (f) {
            if (dom || RATING_COLS[f.col] || !COL[f.col] || COL[f.col].kind !== "string") return;
            var rs = facetRows(f.col);
            var all = sumN(LAST.facets[f.col] || []);
            var top = rs.reduce(function (a, b) {
                return !a || b.n > a.n ? b : a;
            }, null);
            if (top && /^[\d\s:.\/-]+$/.test(String(top.value))) return;
            if (top && all && top.n >= all * 0.6 && top.n < all) dom = { col: f.col, v: top.value, n: all - top.n };
        });
        if (dom)
            out.push({
                label: "Leave out " + dom.col + ": " + dom.v,
                sub: fmtN(dom.n),
                act: function () {
                    addFilter({ t: "exc", col: dom.col, v: dom.v });
                },
            });
        return out.slice(0, IDEA_MAX);
    }
    function applyIdea(idea) {
        var how = idea.act();
        $("q").blur();
        if (how === "done") return;
        if (how === "chart") {
            renderHistShell();
            rerunHist();
            return;
        }
        viewChanged();
        render();
    }
    function acItems() {
        var t = currentToken().text;
        var items = [];
        var m = /^([A-Za-z_][\w.]*):(!?)(.*)$/.exec(t);
        if (m && resolveCol(m[1])) {
            var col = resolveCol(m[1]),
                neg = m[2],
                pre = m[3].toLowerCase();
            if (col === ROLE.status)
                ["2xx", "3xx", "4xx", "5xx"].forEach(function (c) {
                    if (!neg && c.indexOf(pre) === 0) items.push({ kind: "Values", ins: col + ":" + c, label: col + ":" + c, commit: true });
                });
            (LAST.facets[col] || []).forEach(function (r) {
                var v = isList(col) ? r.element : r.value;
                var s = v === null || v === undefined ? "null" : String(v);
                if (s.toLowerCase().indexOf(pre) === 0 && items.length < 12) items.push({ kind: "Values", ins: col + ":" + neg + (/\s/.test(s) ? '"' + s + '"' : s), label: s, n: r.n, commit: true });
            });
            return items;
        }
        if (/:/.test(t)) return items;
        if (!$("q").value.trim()) {
            var now = searchLabel(FILT, S.q);
            readRecent()
                .filter(function (r) {
                    return r.label && r.label !== now;
                })
                .slice(0, 5)
                .forEach(function (r) {
                    items.push({ kind: "Recent", label: r.label, recent: r, score: -2 });
                });
            if (!t)
                exploreIdeas().forEach(function (x) {
                    items.push({ kind: "Explore", label: x.label, sub: x.sub, idea: x, score: -1 });
                });
        }
        var lt = t.toLowerCase();
        COLS.forEach(function (c) {
            if (c.kind === "other") return;
            var nm = c.name.toLowerCase();
            if (!lt || nm.indexOf(lt) >= 0) items.push({ kind: "Fields", ins: c.name + ":", label: c.name + ":", sub: c.type.toLowerCase(), commit: false, score: nm.indexOf(lt) === 0 ? 0 : 1 });
        });
        items.sort(function (a, b) {
            return a.score - b.score;
        });
        // The starters take room from the fields, not on top of them.
        var lead = items.filter(function (x) {
            return x.recent || x.idea;
        }).length;
        var ideas = items.some(function (x) {
            return x.idea;
        });
        return items.slice(0, lead + (ideas ? 4 : 8));
    }
    function renderAc() {
        var el = $("ac");
        if (document.activeElement !== $("q")) {
            el.hidden = true;
            return;
        }
        AC.items = acItems();
        if (AC.on >= AC.items.length) AC.on = AC.items.length - 1;
        var h = "",
            last = "";
        AC.items.forEach(function (it, i) {
            // A rule between the recent searches and what follows them.
            if (it.kind !== last) h += '<div class="ac-h' + (last === "Recent" || last === "Explore" ? " sep" : "") + '">' + it.kind + "</div>";
            last = it.kind;
            h +=
                '<div class="ac-i' +
                (it.idea ? " idea" : "") +
                (i === AC.on ? " on" : "") +
                '" role="option" data-ac="' +
                i +
                '" aria-selected="' +
                (i === AC.on) +
                '">' +
                esc(it.label) +
                (it.n !== undefined ? '<span class="n">' + fmtN(it.n) + "</span>" : it.sub ? '<span class="n">' + esc(it.sub) + "</span>" : "") +
                (it.recent ? '<button class="ac-x" data-ac-rm="' + i + '" tabindex="-1" aria-label="Remove ' + esc(it.label) + ' from recent searches" title="Remove from recent">\u00d7</button>' : "") +
                "</div>";
        });
        if (!$("q").value.trim())
            h +=
                '<div class="ac-help">Free text searches ' +
                (SEARCH.length ? "every text column" : "nothing here: no text columns") +
                ". Filters: <code>field:value</code> · <code>field:!value</code> exclude · <code>field:&gt;n</code> <code>field:&lt;n</code> · <code>field:prefix*</code>" +
                (ROLE.status ? " · <code>" + esc(ROLE.status) + ":4xx</code>" : "") +
                ". Enter adds them; Backspace removes the last.</div>";
        el.innerHTML = h;
        el.hidden = !h;
    }
    function acceptAc(i) {
        var it = AC.items[i];
        if (!it) return;
        if (it.recent) {
            AC.on = -1;
            applyRecent(it.recent);
            renderAc();
            return;
        }
        if (it.idea) {
            AC.on = -1;
            applyIdea(it.idea);
            return;
        }
        var tk = currentToken();
        var v = $("q").value;
        $("q").value = v.slice(0, tk.start) + it.ins + (it.commit ? " " : "") + v.slice(tk.end);
        var caret = tk.start + it.ins.length + (it.commit ? 1 : 0);
        $("q").setSelectionRange(caret, caret);
        AC.on = -1;
        if (it.commit) commitInput(false);
        renderAc();
    }
    function removeRecent(label) {
        try {
            localStorage.setItem(
                recentKey(),
                JSON.stringify(
                    readRecent().filter(function (r) {
                        return r.label !== label;
                    }),
                ),
            );
        } catch (e) {
            /* ignore */
        }
    }
    $("ac").addEventListener("mousedown", function (e) {
        // The × removes the entry and keeps the list open (and the box focused).
        var rm = e.target.closest("[data-ac-rm]");
        if (rm) {
            e.preventDefault();
            e.stopPropagation();
            var r = AC.items[+rm.dataset.acRm];
            if (r && r.recent) removeRecent(r.recent.label);
            renderAc();
            return;
        }
        var it = e.target.closest("[data-ac]");
        if (!it) return;
        e.preventDefault();
        acceptAc(+it.dataset.ac);
    });
    var qTimer;
    $("q").addEventListener("input", function () {
        AC.on = -1;
        renderAc();
        clearTimeout(qTimer);
        // A finished token (followed by a space) becomes a chip at once;
        // free text searches after a pause.
        if (/\s$/.test($("q").value) && tokens($("q").value).some(parseToken)) {
            commitInput(false);
            return;
        }
        qTimer = setTimeout(function () {
            commitInput(false);
        }, 450);
    });
    $("q").addEventListener("focus", renderAc);
    $("q").addEventListener("blur", function () {
        setTimeout(function () {
            $("ac").hidden = true;
        }, 120);
    });
    $("q").addEventListener("keydown", function (e) {
        var open = !$("ac").hidden && AC.items.length;
        if (e.key === "ArrowDown" && open) {
            e.preventDefault();
            AC.on = (AC.on + 1) % AC.items.length;
            renderAc();
        } else if (e.key === "ArrowUp" && open) {
            e.preventDefault();
            AC.on = AC.on <= 0 ? AC.items.length - 1 : AC.on - 1;
            renderAc();
        } else if (e.key === "Delete" && open && AC.items[AC.on] && AC.items[AC.on].recent) {
            // Delete on a highlighted recent search removes it, as the × does.
            e.preventDefault();
            removeRecent(AC.items[AC.on].recent.label);
            renderAc();
        } else if ((e.key === "Enter" || e.key === "Tab") && open && AC.on >= 0) {
            e.preventDefault();
            acceptAc(AC.on);
        } else if (e.key === "Enter") {
            e.preventDefault();
            clearTimeout(qTimer);
            commitInput(true);
            renderAc();
        } else if (e.key === "Backspace" && !$("q").value && FILT.length) {
            e.preventDefault();
            FILT.pop();
            viewChanged();
            render();
            renderAc();
        } else if (e.key === "Escape") {
            if (!$("ac").hidden) $("ac").hidden = true;
            else $("q").blur();
            e.stopPropagation();
        }
    });

    // ---- summary + histogram ----------------------------------------------------
    function renderHistShell() {
        $("hist").hidden = !TIME || S.histOff;
        $("hist-toggle").hidden = !TIME;
        $("hist-toggle").setAttribute("aria-expanded", String(!S.histOff));
        $("hist-toggle").title = S.histOff ? "Expand chart" : "Collapse chart";
        $("hist-toggle").setAttribute("aria-label", S.histOff ? "Expand chart" : "Collapse chart");
        var opts = splitOptions();
        $("split-wrap").hidden = !TIME || !opts.length;
        var sc = chartSplit();
        $("split-wrap").title = measureStacks() ? "" : "A " + MEASURE_FN[measureFn()].label + " doesn't add up, so a split draws one line per group";
        $("split").innerHTML =
            opts
                .map(function (c) {
                    return '<option value="' + esc(c) + '"' + (c === sc ? " selected" : "") + ">" + esc(c) + "</option>";
                })
                .join("") +
            '<option value=""' +
            (sc ? "" : " selected") +
            ">none</option>";
        var mopts = measureOptions();
        var mc = measureCol();
        $("measure-wrap").hidden = !TIME || !mopts.length;
        $("summary-wrap").hidden = !TIME || !mopts.length;
        $("measure").innerHTML =
            '<option value=""' +
            (mc ? "" : " selected") +
            ">" +
            esc(NOUN) +
            "</option>" +
            mopts
                .map(function (c) {
                    return '<option value="' + esc(c) + '"' + (c === mc ? " selected" : "") + ">" + esc(c) + "</option>";
                })
                .join("");
        // The rows can only be counted; a field takes any summary.
        $("summary-fn").disabled = !mc;
        $("summary-wrap").title = mc ? "" : "Rows are counted: show a numeric field to sum, average or take its min or max";
        $("summary-fn").innerHTML = Object.keys(MEASURE_FN)
            .map(function (fn) {
                return '<option value="' + fn + '"' + ((mc ? measureFn() : "count") === fn ? " selected" : "") + ">" + MEASURE_FN[fn].label + "</option>";
            })
            .join("");
        // A select is as wide as its longest option; these are sized to the
        // one showing (mono 12px), up to 220px, so the row stays one line.
        ["measure", "summary-fn", "split"].forEach(function (id) {
            var el = $(id),
                o = el.options[el.selectedIndex];
            el.style.width = Math.min(220, Math.ceil(38 + 7.3 * (o ? o.text.length : 4))) + "px";
        });
        $("scale").hidden = !TIME;
        $("scale")
            .querySelectorAll("button")
            .forEach(function (b) {
                b.setAttribute("aria-pressed", String((b.dataset.scale === "log") === S.log));
            });
        renderDiffBtn();
        if (!TIME) {
            $("legend").innerHTML = "";
            $("count-sub").textContent = NOUN;
        }
    }
    var H = { w: 0, h: 132, pad: { l: 52, r: 6, t: 8, b: 20 }, buckets: [], groups: [], cursor: -1 };
    function niceMax(v) {
        if (v <= 0) return 1;
        var e = Math.pow(10, Math.floor(Math.log10(v)));
        var f = v / e;
        var n = f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10;
        return n * e;
    }
    // A bar's value: a count, or a sum that may have decimals.
    function fmtVal(v) {
        return Number.isInteger(v) ? fmtN(v) : fmtNum(+v.toPrecision(6));
    }
    // Axis and meta numbers: 1.5k, 2.4M, 5G, 3T; past that, 1.8e19.
    function shortN(n) {
        if (n > 0 && n < 1) return String(+n.toPrecision(2));
        if (Math.abs(n) >= 1e15) return n.toExponential(1).replace("e+", "e");
        if (n >= 1e12) return +(n / 1e12).toFixed(1) + "T";
        if (n >= 1e9) return +(n / 1e9).toFixed(1) + "G";
        if (n >= 1e6) return +(n / 1e6).toFixed(1) + "M";
        if (n >= 1e4) return +(n / 1e3).toFixed(0) + "k";
        if (n >= 1e3) return +(n / 1e3).toFixed(1) + "k";
        return String(n);
    }
    // Ticks at day or month boundaries (hours inside a short window).
    function ticks(t0, t1, maxTicks) {
        var span = t1 - t0;
        var cands = [HOUR, 3 * HOUR, 6 * HOUR, 12 * HOUR, DAY, 2 * DAY, 7 * DAY, "m1", "m3", "m6", "y"];
        for (var i = 0; i < cands.length; i++) {
            var c = cands[i];
            var out = [];
            if (typeof c === "number") {
                if (span / c > maxTicks) continue;
                var start = Math.ceil(t0 / c) * c;
                if (c === 7 * DAY) {
                    var d = Math.ceil(t0 / DAY);
                    start = (d + ((8 - new Date(d * DAY).getUTCDay()) % 7)) * DAY;
                }
                for (var t = start; t < t1; t += c) out.push({ t: t, lbl: c < DAY ? (t % DAY === 0 ? dayMon(t) : hm(new Date(t))) : dayMon(t) });
                return out;
            }
            var stepM = c === "m1" ? 1 : c === "m3" ? 3 : c === "m6" ? 6 : 12;
            var months = span / (30.44 * DAY);
            if (months / stepM > maxTicks) continue;
            var dt = new Date(t0);
            var y = dt.getUTCFullYear(),
                m = dt.getUTCMonth() + 1;
            while (m % stepM !== 0 && stepM > 1) m++;
            if (stepM === 12) {
                y++;
                m = 0;
            }
            for (var k = 0; k < 400; k++) {
                var tt = Date.UTC(y, m, 1);
                if (tt >= t1) break;
                if (tt >= t0) {
                    var md = new Date(tt);
                    out.push({ t: tt, lbl: md.getUTCMonth() === 0 || stepM === 12 ? String(md.getUTCFullYear()) : MON[md.getUTCMonth()] });
                }
                m += stepM;
            }
            return out;
        }
        return [];
    }
    function renderHist() {
        renderHistShell();
        var rows = LAST.hist || [];
        var svg = $("hist-svg");
        var W = svg.clientWidth || 900;
        H.w = W;
        // Height comes from the CSS: 132px, or a 56px sparkline on phones,
        // which drops the axes.
        H.h = svg.clientHeight || 132;
        H.spark = H.h < 80;
        // The axis states the measure when it isn't a count, and says so
        // when the scale is log: a line of room above the plot for it.
        var note = [measureCol() ? measureLabel() : "", S.log ? "log scale" : ""].filter(Boolean).join(" · ");
        H.pad = H.spark ? { l: 0, r: 0, t: 2, b: 2 } : { l: 52, r: 6, t: note ? 20 : 8, b: 20 };
        var st = histStep();
        var sc = chartSplit();
        var groups = splitGroups(sc, rows);
        H.groups = groups;
        var buckets = [],
            idx = new Map();
        for (var t = bucketStart(S.from, st); t < S.to && buckets.length < 2000; t = bucketNext(t, st)) {
            idx.set(t, buckets.length);
            buckets.push({ t0: t, t1: bucketNext(t, st), n: 0, v: 0, by: groups.map(() => 0), gw: groups.map(() => 0), gn: groups.map(() => 0), gh: groups.map(() => false) });
        }
        if (!buckets.length) buckets.push({ t0: S.from, t1: S.to, n: 0, v: 0, by: groups.map(() => 0), gw: groups.map(() => 0), gn: groups.map(() => 0), gh: groups.map(() => false) });
        // b.n counts rows; b.v is what the bar shows (the count, or a sum).
        var mc = measureCol();
        var fn = mc ? measureFn() : "count";
        var avg = fn === "avg",
            ext = fn === "min" || fn === "max";
        // A split of a summary that doesn't add up: one line per group.
        var lines = !!sc && (avg || ext);
        H.measure = mc;
        H.lines = lines;
        rows.forEach(function (r) {
            if (r.t === null || isNaN(r.t)) return;
            var i = idx.get(bucketStart(r.t, st));
            if (i === undefined) return;
            var b = buckets[i];
            var gi = groupOf(groups, r.g);
            var val = mc ? r.v : r.n;
            b.n += r.n;
            if (val === null || val === undefined) return;
            // Several rows can fold into one bar (days into a week): sums
            // and counts add, averages combine weighted by their row
            // counts, and a min or max is the least or greatest.
            if (avg) {
                b.w = (b.w || 0) + val * r.n;
                b.wn = (b.wn || 0) + r.n;
                if (lines && gi >= 0) {
                    b.gw[gi] += val * r.n;
                    b.gn[gi] += r.n;
                }
            } else if (ext) {
                b.v = b.has ? Math[fn](b.v, val) : val;
                if (lines && gi >= 0) {
                    b.by[gi] = b.gh[gi] ? Math[fn](b.by[gi], val) : val;
                    b.gh[gi] = true;
                }
            } else {
                b.v += val;
                if (gi >= 0) b.by[gi] += val;
            }
            b.has = true;
        });
        if (avg || ext)
            buckets.forEach(function (b) {
                if (avg) b.v = b.wn ? b.w / b.wn : 0;
                // A group with no value in a bucket is a gap in its line.
                b.by = groups.map(function (g, gi) {
                    if (!lines) return b.v;
                    if (avg) return b.gn[gi] ? b.gw[gi] / b.gn[gi] : null;
                    return b.gh[gi] ? b.by[gi] : null;
                });
            });
        H.buckets = buckets;
        // Legend: always visible, in stacking order.
        $("legend").innerHTML = sc
            ? groups
                  .map(function (g) {
                      return '<span><i style="background:' + g.color + '"></i>' + esc(g.label) + "</span>";
                  })
                  .join("")
            : "";
        var n = buckets.length;
        var top = Math.max.apply(
            null,
            buckets.map(function (b) {
                return lines ? Math.max.apply(null, b.by.concat([0])) : b.v;
            }),
        );
        // Log: the axis runs to the next power of ten, and a bar's height
        // is log10(1 + value), so zero stays on the baseline and a bar of
        // 1 is still visible. Stacked segments keep their cumulative tops.
        var max = S.log ? Math.pow(10, Math.max(1, Math.ceil(Math.log10(Math.max(1, top) + 1e-9)))) : niceMax(top);
        var iw = W - H.pad.l - H.pad.r,
            ih = H.h - H.pad.t - H.pad.b,
            bw = iw / n;
        H.bw = bw;
        H.ih = ih;
        H.t = function (px) {
            var i = Math.max(0, Math.min(n - 1, Math.floor((px - H.pad.l) / bw)));
            var b = buckets[i];
            var frac = Math.max(0, Math.min(1, (px - H.pad.l) / bw - i));
            return b.t0 + frac * (b.t1 - b.t0);
        };
        H.indexAt = function (px) {
            var i = Math.floor((px - H.pad.l) / bw);
            return i >= 0 && i < n ? i : -1;
        };
        var y = S.log
            ? function (v) {
                  return H.pad.t + ih - (Math.log10(1 + Math.max(0, v)) / Math.log10(1 + max)) * ih;
              }
            : function (v) {
                  return H.pad.t + ih - (v / max) * ih;
              };
        // Gridlines and labels: halfway and the top, or (log) powers of ten,
        // thinned to at most four.
        var marks = [max * 0.5, max];
        if (S.log) {
            var k = Math.round(Math.log10(max)),
                every = Math.ceil(k / 4);
            marks = [];
            for (var e = k; e >= 0; e -= every) marks.unshift(Math.pow(10, e));
        }
        var s = H.spark ? "<g>" : '<g class="grid">';
        if (!H.spark) marks.forEach(function (v) {
            s += '<line x1="' + H.pad.l + '" x2="' + (W - H.pad.r) + '" y1="' + y(v) + '" y2="' + y(v) + '"/>';
        });
        s += '</g><g class="ax">';
        if (!H.spark) [0].concat(marks).forEach(function (v) {
            s += '<text x="' + (H.pad.l - 8) + '" y="' + (y(v) + 3.5) + '" text-anchor="end">' + shortN(v) + "</text>";
        });
        var tk = H.spark ? [] : ticks(buckets[0].t0, buckets[n - 1].t1, Math.max(2, Math.floor(iw / 80)));
        var span = buckets[n - 1].t1 - buckets[0].t0;
        tk.forEach(function (k) {
            var x = H.pad.l + ((k.t - buckets[0].t0) / span) * iw;
            if (x < H.pad.l + 10 || x > W - H.pad.r - 14) return;
            s += '<line x1="' + x + '" x2="' + x + '" y1="' + (H.pad.t + ih) + '" y2="' + (H.pad.t + ih + 4) + '" stroke="var(--x-base)"/>';
            s += '<text x="' + x + '" y="' + (H.h - 4) + '" text-anchor="middle">' + esc(k.lbl) + "</text>";
        });
        if (note && !H.spark) s += '<text class="ax-note" x="0" y="11">' + esc(note) + "</text>";
        s += '</g><rect class="cursor" id="h-cursor" y="' + H.pad.t + '" height="' + ih + '" width="0" x="0"/><g class="bars">';
        var gap = Math.min(2, bw * 0.25);
        // A sparse window (under ten bars with anything in them) draws bars
        // at most 24px wide, centred on their bucket, so one bar doesn't
        // become a block.
        var filled = buckets.filter(function (b) {
            return b.v;
        }).length;
        var maxW = filled < 10 ? 24 : Infinity;
        if (lines) {
            // One line per group through the bars' centres, broken where a
            // group has no value; a lone point gets a dot so it shows.
            groups.forEach(function (g, gi) {
                var d = "",
                    prev = false;
                buckets.forEach(function (b, i) {
                    var v = b.by[gi];
                    if (v === null || v === undefined) {
                        prev = false;
                        return;
                    }
                    var x = (H.pad.l + (i + 0.5) * bw).toFixed(2),
                        yy = y(v).toFixed(2);
                    var lone = !prev && (i === n - 1 || buckets[i + 1].by[gi] === null || buckets[i + 1].by[gi] === undefined);
                    if (lone) s += '<circle cx="' + x + '" cy="' + yy + '" r="2" fill="' + g.color + '"/>';
                    d += (prev ? "L" : "M") + x + " " + yy;
                    prev = true;
                });
                if (d) s += '<path d="' + d + '" fill="none" stroke="' + g.color + '" stroke-width="1.75" stroke-linejoin="round" stroke-linecap="round"/>';
            });
        } else buckets.forEach(function (b, i) {
            var w = Math.max(1, Math.min(maxW, bw - gap));
            var x = H.pad.l + i * bw + (bw - w) / 2;
            var acc = 0;
            b.by.forEach(function (c, gi) {
                if (!c) return;
                var y0 = y(acc),
                    y1 = y(acc + c);
                s += '<rect x="' + x.toFixed(2) + '" y="' + y1.toFixed(2) + '" width="' + w.toFixed(2) + '" height="' + Math.max(1, y0 - y1).toFixed(2) + '" fill="' + groups[gi].color + '"/>';
                acc += c;
            });
        });
        s += '</g><line class="base" x1="' + H.pad.l + '" x2="' + (W - H.pad.r) + '" y1="' + (H.pad.t + ih + 0.5) + '" y2="' + (H.pad.t + ih + 0.5) + '"/>';
        s += '<rect class="band" id="h-band" x="0" y="' + H.pad.t + '" width="0" height="' + ih + '" style="display:none"/>';
        svg.setAttribute("viewBox", "0 0 " + W + " " + H.h);
        svg.innerHTML = s;
        // A summary for screen readers.
        var peak = buckets.reduce(function (m, b) {
            return b.v > m.v ? b : m;
        }, buckets[0]);
        svg.setAttribute(
            "aria-label",
            "Histogram of " +
                fmtN(sumN(rows)) +
                " " +
                NOUN +
                (mc ? ", bars showing the " + measureLabel() : "") +
                (S.log ? " on a log scale" : "") +
                ", " +
                rangeText() +
                ", one bar per " +
                st.label.replace(/^1 /, "") +
                (peak && peak.v ? "; highest: " + bucketText(peak, st) + " with " + fmtVal(peak.v) : "") +
                ". Use the left and right arrow keys to read each bar; Enter zooms to it.",
        );
        H.cursor = -1;
    }
    function tipHtml(b) {
        var st = histStep();
        var h = '<div class="t-h">' + esc(bucketText(b, st)) + "</div>";
        // A count of a field is already a count of rows (with a value);
        // read through OData its n is only those rows, so no rows line.
        if (H.measure) h += '<div class="t-r">' + esc(measureLabel().charAt(0).toUpperCase() + measureLabel().slice(1)) + "<b>" + (b.has ? fmtVal(b.v) : "—") + "</b></div>" + (measureFn() === "count" ? "" : '<div class="t-r">' + esc(NOUN.charAt(0).toUpperCase() + NOUN.slice(1)) + "<b>" + fmtN(b.n) + "</b></div>");
        else h += '<div class="t-r">Total<b>' + fmtN(b.n) + "</b></div>";
        if (H.groups.length > 1 || (H.groups[0] && H.groups[0].key !== "_all"))
            for (var gi = H.groups.length - 1; gi >= 0; gi--) {
                var g = H.groups[gi];
                h += '<div class="t-r"><i class="dot" style="background:' + g.color + '"></i>' + esc(g.label) + "<b>" + (b.by[gi] === null || b.by[gi] === undefined ? "—" : fmtVal(b.by[gi])) + "</b></div>";
            }
        var first = false;
        try {
            first = !localStorage.getItem("opteryx_explore_hist_hint");
            if (first) localStorage.setItem("opteryx_explore_hist_hint", "1");
        } catch (e) {
            /* ignore */
        }
        if (first || !LAST.hist || !LAST.hist.length) h += '<div class="t-hint">Drag across the bars to narrow the window; click a bar to zoom to it.</div>';
        return h;
    }
    function showTip(i, clientX) {
        var b = H.buckets[i];
        var tip = $("tip");
        if (!b) {
            tip.hidden = true;
            $("h-cursor") && $("h-cursor").setAttribute("width", 0);
            return;
        }
        var cur = $("h-cursor");
        if (cur) {
            cur.setAttribute("x", H.pad.l + i * H.bw);
            cur.setAttribute("width", H.bw);
        }
        tip.innerHTML = tipHtml(b);
        tip.hidden = false;
        var hr = $("hist").getBoundingClientRect();
        var x = clientX !== undefined ? clientX - hr.left : ((H.pad.l + (i + 0.5) * H.bw) / H.w) * hr.width;
        var left = x + 14;
        if (left + tip.offsetWidth > hr.width) left = x - tip.offsetWidth - 14;
        tip.style.left = Math.max(0, left) + "px";
        $("hist-live").textContent = bucketText(b, histStep()) + ": " + (H.measure ? measureLabel() + " " + (b.has ? fmtVal(b.v) : "none") + (measureFn() === "count" ? "" : ", " + fmtN(b.n) + " " + NOUN) : fmtN(b.n) + " " + NOUN);
    }
    (function wireHist() {
        var svg = $("hist-svg"),
            drag = null;
        function px(e) {
            var r = svg.getBoundingClientRect();
            return ((e.clientX - r.left) / r.width) * H.w;
        }
        svg.addEventListener("mousedown", function (e) {
            if (!H.t) return;
            drag = { a: px(e), b: px(e) };
            e.preventDefault();
        });
        window.addEventListener("mousemove", function (e) {
            var band = $("h-band");
            if (drag && band) {
                drag.b = Math.max(H.pad.l, Math.min(H.w - H.pad.r, px(e)));
                band.style.display = "";
                band.setAttribute("x", Math.min(drag.a, drag.b));
                band.setAttribute("width", Math.abs(drag.b - drag.a));
                $("tip").hidden = true;
            }
        });
        window.addEventListener("mouseup", function () {
            if (!drag) return;
            var a = Math.min(drag.a, drag.b),
                b = Math.max(drag.a, drag.b);
            drag = null;
            if (b - a < 3) {
                var i = H.indexAt(a);
                if (i >= 0) setRange(H.buckets[i].t0, H.buckets[i].t1, true);
                return;
            }
            setRange(H.t(a), H.t(b), true);
        });
        svg.addEventListener("mousemove", function (e) {
            if (drag || !H.indexAt) return;
            showTip(H.indexAt(px(e)), e.clientX);
        });
        svg.addEventListener("mouseleave", function () {
            $("tip").hidden = true;
            var cur = $("h-cursor");
            if (cur) cur.setAttribute("width", 0);
        });
        svg.addEventListener("keydown", function (e) {
            if (!H.buckets.length) return;
            if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
                e.preventDefault();
                e.stopPropagation();
                var n = H.buckets.length;
                H.cursor = H.cursor < 0 ? (e.key === "ArrowRight" ? 0 : n - 1) : Math.max(0, Math.min(n - 1, H.cursor + (e.key === "ArrowRight" ? 1 : -1)));
                showTip(H.cursor);
            } else if (e.key === "Enter" && H.cursor >= 0) {
                e.preventDefault();
                var b = H.buckets[H.cursor];
                setRange(b.t0, b.t1, true);
            }
        });
        svg.addEventListener("blur", function () {
            $("tip").hidden = true;
        });
    })();
    // Re-read only the histogram (a new split or measure): the rows,
    // fields and count are unchanged.
    function rerunHist() {
        writeUrl();
        var my = gen;
        $("hist").classList.add("is-loading");
        runView(histView()).then(function (r) {
            if (my !== gen) return;
            $("hist").classList.remove("is-loading");
            LAST.hist = r.rows;
            renderHist();
        }, showBanner);
    }
    $("split").addEventListener("change", function (e) {
        S.split = e.target.value;
        rerunHist();
    });
    // Picking a field keeps the summary; the rows have only a count, so
    // a field picked from them starts as a sum.
    $("measure").addEventListener("change", function (e) {
        var c = e.target.value;
        S.measure = c ? (measureCol() ? measureFn() : "sum") + ":" + c : null;
        rerunHist();
    });
    $("summary-fn").addEventListener("change", function (e) {
        var c = measureCol();
        if (!c || !MEASURE_FN[e.target.value]) return;
        S.measure = e.target.value + ":" + c;
        rerunHist();
    });
    $("scale").addEventListener("click", function (e) {
        var b = e.target.closest("[data-scale]");
        if (!b || (b.dataset.scale === "log") === S.log) return;
        S.log = b.dataset.scale === "log";
        writeUrl();
        if (LAST.hist) renderHist();
        else renderHistShell();
    });
    // ---- what's different ------------------------------------------------------------
    // After a zoom from the histogram, compare the window with the rest of
    // the range it came from: for each value field shown, the share of rows
    // with each value inside the window and outside it. The rest is the
    // baseline less the window (a zoom is always inside its baseline), so
    // each field costs two reads, plus one count of the baseline.
    var DIFF = { gen: 0, res: null, err: null };
    var DIFF_FIELDS = 8; // value fields compared
    var DIFF_ROWS = 10; // differences listed
    var DIFF_MIN = 0.02; // smallest gap in share listed: two points
    function withRange(r, fn) {
        var keep = { from: S.from, to: S.to, all: S.all, preset: S.preset };
        S.from = r.from;
        S.to = r.to;
        S.all = r.all;
        S.preset = r.preset;
        try {
            return fn();
        } finally {
            Object.assign(S, keep);
        }
    }
    function baseText() {
        if (!S.base) return "";
        return S.base.all ? "all of it" : withRange(S.base, rangeText);
    }
    function diffFields() {
        // A field filtered on its own column, or narrowed by its value
        // search, would be counted over other rows than the totals.
        return FACETS.filter(function (f) {
            return isActive(f) && f.kind === "values" && !filtersOn(f.col).length && !S.vsearch[f.col];
        }).slice(0, DIFF_FIELDS);
    }
    function renderDiffBtn() {
        var b = $("diff-btn");
        b.hidden = !TIME;
        // Always clickable: until a zoom gives a window inside a wider
        // range, the panel opens on how to choose one.
        b.setAttribute("aria-pressed", String(!!S.diff));
        b.setAttribute("aria-expanded", String(!!S.diff));
        b.setAttribute("aria-controls", "diff");
        b.title = S.base ? "Compare this window with the rest of " + baseText() : "Compare a narrower window with the rest of the range";
        if (!S.diff) $("diff").hidden = true;
        else if (!S.base) renderDiff();
    }
    function runDiff() {
        if (!S.base || !S.diff) return;
        var my = ++DIFF.gen;
        DIFF.res = null;
        DIFF.err = null;
        renderDiff();
        var fields = diffFields();
        var countSql = "SELECT COUNT(*) AS n\nFROM " + REF + whereSql();
        var reads = [runView(countView(countSql)), runView(withRange(S.base, function () {
            return countView("SELECT COUNT(*) AS n\nFROM " + REF + whereSql());
        }))];
        fields.forEach(function (f) {
            reads.push(runView(facetView(f)));
            reads.push(
                runView(
                    withRange(S.base, function () {
                        return facetView(f);
                    }),
                ),
            );
        });
        Promise.all(reads).then(
            function (rs) {
                if (my !== DIFF.gen) return;
                var nWin = Number((rs[0].rows[0] || {}).n || 0),
                    nRest = Number((rs[1].rows[0] || {}).n || 0) - nWin;
                var out = [];
                fields.forEach(function (f, i) {
                    var win = rs[2 + 2 * i].rows,
                        base = rs[3 + 2 * i].rows;
                    // A list cut at FACET_TOP doesn't say a missing value
                    // has none, so such a value is left out.
                    var winAll = win.length < FACET_TOP,
                        baseAll = base.length < FACET_TOP;
                    var w = new Map(),
                        b = new Map();
                    win.forEach(function (r) {
                        w.set(key(r.value), Number(r.n || 0));
                    });
                    base.forEach(function (r) {
                        b.set(key(r.value), Number(r.n || 0));
                    });
                    new Set(Array.from(w.keys()).concat(Array.from(b.keys()))).forEach(function (v) {
                        var inW = w.has(v) ? w.get(v) : winAll ? 0 : null;
                        var inB = b.has(v) ? b.get(v) : baseAll ? inW : null;
                        if (inW === null || inB === null) return;
                        var rest = Math.max(0, inB - inW);
                        var pw = nWin ? inW / nWin : 0,
                            pr = nRest > 0 ? rest / nRest : 0;
                        out.push({ col: f.col, v: v, inW: inW, rest: rest, pw: pw, pr: pr, gap: pw - pr });
                    });
                });
                out = out
                    .filter(function (d) {
                        return Math.abs(d.gap) >= DIFF_MIN && d.inW + d.rest >= 3;
                    })
                    .sort(function (a, b) {
                        return Math.abs(b.gap) - Math.abs(a.gap);
                    })
                    .slice(0, DIFF_ROWS * 3);
                DIFF_MORE = false;
                DIFF.res = { rows: out, nWin: nWin, nRest: nRest, fields: fields.length };
                renderDiff();
            },
            function (err) {
                if (my !== DIFF.gen) return;
                DIFF.err = err;
                renderDiff();
            },
        );
    }
    function pct(p) {
        var x = p * 100;
        return (x > 0 && x < 1 ? "<1" : x < 10 ? +x.toFixed(1) : Math.round(x)) + "%";
    }
    var DIFF_SMALL = 20; // fewer rows than this on a side: a small sample
    var DIFF_CELL = 5; // fewer rows than this in a cell: show its count
    var DIFF_MORE = false;
    // One notation: percentage points with direction; the ratio is in the
    // row's tooltip.
    function pts(gap) {
        var x = Math.round(gap * 100);
        return (x > 0 ? "+" : x < 0 ? "−" : "") + Math.abs(x) + " pts";
    }
    function ratioText(d) {
        if (!d.pr) return "Only in this window";
        if (!d.pw) return "Absent from this window";
        var r = d.pw / d.pr;
        return (r >= 1 ? +r.toFixed(1) + "× as common" : +(1 / r).toFixed(1) + "× less common") + " in this window";
    }
    function renderDiff() {
        var el = $("diff");
        el.hidden = !S.diff;
        if (el.hidden) return;
        var close = '<span class="x-spacer"></span><button class="x-icon" data-diff-close="1" aria-label="Close the comparison" title="Close">' + '<svg width="12" height="12" viewBox="0 0 14 14" aria-hidden="true"><path d="M3 3l8 8M11 3l-8 8" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" /></svg></button>';
        if (!S.base) {
            el.innerHTML =
                '<div class="df-h"><span class="df-t">What’s different?</span>' +
                close +
                '</div><div class="df-how"><p>Pick a window to compare: <b>drag across the chart</b>, or <b>click a bar</b>.</p><p>This then lists the values that are more or less common inside that window than in the rest of ' +
                esc(S.all ? "the data" : rangeText()) +
                " — for a spike, what the spike is made of.</p></div>";
            return;
        }
        var r = DIFF.res;
        var h = '<div class="df-h"><span class="df-t">What’s different in this window</span><span class="df-sub">vs the rest of ' + esc(baseText()) + '</span><span class="x-spacer"></span><button class="x-icon" data-diff-close="1" aria-label="Close the comparison" title="Close">' + '<svg width="12" height="12" viewBox="0 0 14 14" aria-hidden="true"><path d="M3 3l8 8M11 3l-8 8" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" /></svg></button></div>';
        if (DIFF.err) h += '<div class="df-note">Couldn’t compare: ' + esc(errText(DIFF.err)) + ".</div>";
        else if (!r) h += '<div class="df-note is-loading">Comparing ' + plural(diffFields().length, "field") + "…</div>";
        else if (!r.fields) h += '<div class="df-note">No value fields to compare. Add one with + Add field.</div>';
        else if (!r.nWin) h += '<div class="df-note">No ' + esc(NOUN) + " in this window, so there is nothing to compare.</div>";
        else if (r.nRest <= 0) h += '<div class="df-note">Every ' + esc(NOUN.replace(/s$/, "")) + " in the range is in this window, so there is nothing to compare it with.</div>";
        else if (!r.rows.length) h += '<div class="df-note">No value of the ' + plural(r.fields, "field") + " shown differs by " + Math.round(DIFF_MIN * 100) + " pts or more between this window and the rest.</div>";
        else {
            var small = r.nWin < DIFF_SMALL || r.nRest < DIFF_SMALL;
            h += '<div class="df-legend"><span><i class="in"></i>this window · ' + fmtN(r.nWin) + '</span><span><i class="rest"></i>the rest · ' + fmtN(r.nRest) + "</span></div>";
            h += '<div class="df-cols" aria-hidden="true"><span></span><span></span><span>this window</span><span>the rest</span><span>difference</span></div>';
            h += '<div class="df-rows" role="list">';
            var shown = DIFF_MORE ? r.rows : r.rows.slice(0, DIFF_ROWS);
            var cell = function (p, n) {
                return pct(p) + (small || n < DIFF_CELL ? ' <span class="df-c">(' + fmtN(n) + ")</span>" : "");
            };
            shown.forEach(function (d, i) {
                var label = d.v === NULLKEY ? nullLabel(d.col) : d.v;
                var diff = !d.pw ? '<span class="df-abs">absent</span>' : !d.pr ? "only here" : pts(d.gap);
                h +=
                    '<button class="df-row" role="listitem" data-dcol="' +
                    esc(d.col) +
                    '" data-v="' +
                    esc(attrV(d.v)) +
                    '" title="' +
                    esc(ratioText(d)) +
                    ". Click to filter to " +
                    esc(d.col) +
                    " is " +
                    esc(label) +
                    "; ⇧-click to exclude it." +
                    '"><span class="df-k"><span class="df-f">' +
                    esc(d.col) +
                    '</span> <span class="df-v' +
                    (d.v === NULLKEY ? " nul" : "") +
                    '">' +
                    esc(label) +
                    '</span></span><span class="df-bars"><i class="in" style="width:' +
                    (d.pw * 100).toFixed(1) +
                    '%"></i><i class="rest" style="width:' +
                    (d.pr * 100).toFixed(1) +
                    '%"></i></span><span class="df-n">' +
                    cell(d.pw, d.inW) +
                    '</span><span class="df-n">' +
                    cell(d.pr, d.rest) +
                    '</span><span class="df-d' +
                    (i < 3 ? " top" : "") +
                    '">' +
                    diff +
                    "</span></button>";
            });
            h += "</div>";
            if (r.rows.length > DIFF_ROWS) h += '<button class="x-link df-more" data-diff-more="1">' + (DIFF_MORE ? "Show fewer" : "Show more (" + (r.rows.length - DIFF_ROWS) + ")") + "</button>";
            if (small) h += '<div class="df-note">Small sample — differences may be chance.</div>';
        }
        el.innerHTML = h;
    }
    $("diff-btn").addEventListener("click", function () {
        S.diff = !S.diff;
        writeUrl();
        renderDiffBtn();
        if (S.diff) runDiff();
        else DIFF.gen++;
    });
    $("diff").addEventListener("click", function (e) {
        if (e.target.closest("[data-diff-close]")) {
            S.diff = false;
            DIFF.gen++;
            renderDiffBtn();
            writeUrl();
            return;
        }
        if (e.target.closest("[data-diff-more]")) {
            DIFF_MORE = !DIFF_MORE;
            renderDiff();
            return;
        }
        var row = e.target.closest("[data-dcol]");
        if (!row) return;
        addFilter({ t: e.shiftKey ? "exc" : "inc", col: row.dataset.dcol, v: fromAttr(row.dataset.v) });
        viewChanged();
        render();
    });

    $("hist-toggle").addEventListener("click", function () {
        S.histOff = !S.histOff;
        try {
            localStorage.setItem("opteryx_explore_hist_off", S.histOff ? "1" : "0");
        } catch (e) {
            /* ignore */
        }
        renderHistShell();
        if (!S.histOff && LAST.hist) renderHist();
    });

    // ---- fields (facets) ----------------------------------------------------------
    function rangeHintSeen() {
        try {
            return localStorage.getItem("opteryx_explore_range_hint") === "1";
        } catch (e) {
            return true;
        }
    }
    function facetHtml(f) {
        var filtered = filtersOn(f.col).length > 0;
        var closed = !!S.closed[f.col];
        // A range's bounds, short when they're big (a u64 counter's max
        // is 20 digits), whole in the tooltip.
        var big = function (v) {
            return Math.abs(v) >= 1e6 ? shortN(v) : fmtNum(v);
        };
        var meta = f.kind === "range" ? big(f.lo) + "–" + big(f.hi) : plural(f.distinct || 0, "value");
        var h =
            '<section class="fc' +
            (closed ? " closed" : "") +
            '" data-col="' +
            esc(f.col) +
            '"><button class="fc-head" data-toggle="1" aria-expanded="' +
            !closed +
            '" title="' +
            esc(f.col) +
            '"><span class="fc-name">' +
            esc(f.col) +
            "</span>" +
            (f.kind !== "values" ? '<span class="fc-tag">' + f.kind + "</span>" : "") +
            '<span class="fc-meta"' +
            (f.kind === "range" ? ' title="' + esc(fmtNum(f.lo) + "–" + fmtNum(f.hi)) + '"' : "") +
            ">" +
            esc(meta) +
            "</span></button>";
        if (filtered) h += '<div style="margin-top:4px"><button class="x-link fc-clear" data-clear="' + esc(f.col) + '">Clear ' + esc(f.col) + "</button></div>";
        // One hint for range facets, under the title, until one is used.
        if (f.kind === "range" && !filtered && !rangeHintSeen()) h += '<div class="fc-hint">Drag across to filter a range.</div>';
        if (f.col === ROLE.status && COL[f.col]) {
            var p = pOf(f.col);
            var lo = COL[f.col].kind === "number" ? statusClass(p.lo) : 2,
                hi = COL[f.col].kind === "number" ? statusClass(p.hi) : 5;
            h += '<div class="fc-cls" role="group" aria-label="Status classes">';
            for (var c = Math.max(2, lo); c <= Math.min(5, hi); c++) {
                var on = hasFilter("cls", f.col, c + "xx");
                h += '<button class="c' + c + '" data-cls="' + c + 'xx" aria-pressed="' + on + '" title="Filter to ' + c + 'xx">' + c + "xx</button>";
            }
            h += "</div>";
        }
        if (f.kind !== "range" && S.more[f.col] && (f.distinct || 0) > 8)
            h += '<input class="fc-search" data-vs="' + esc(f.col) + '" placeholder="Search ' + plural(f.distinct, "value") + '…" value="' + esc(S.vsearch[f.col] || "") + '" aria-label="Search ' + esc(f.col) + ' values"/>';
        h += '<div class="fc-body is-loading">' + (LAST.facets[f.col] ? bodyFor(f, LAST.facets[f.col]) : '<div class="fc-note">Counting…</div>') + "</div></section>";
        return h;
    }
    function renderFacetsShell() {
        var ae = document.activeElement;
        var keepFocus = ae && ae.dataset ? ae.dataset.vs : null;
        var caret = keepFocus ? ae.selectionStart : 0;
        var shown = FACETS.filter(isActive);
        var order = function (f) {
            var i = FIELDS.indexOf(f.col);
            return i < 0 ? 1000 + FACETS.indexOf(f) : i;
        };
        shown.sort(function (a, b) {
            return order(a) - order(b);
        });
        var h = "";
        if (!FACETS.length) h += '<div class="fc"><div class="fc-note">No column qualifies as a field to filter by. Search and typed filters still work.</div></div>';
        else if (!shown.length) h += '<div class="fc"><div class="fc-note">No fields shown. Use + Add field.</div></div>';
        shown.forEach(function (f) {
            h += facetHtml(f);
        });
        h +=
            '<details class="why"><summary>Why these fields?</summary><table><tr><th>column</th><th>became</th><th>because</th></tr>' +
            PROFILE.map(function (p) {
                return "<tr><td>" + esc(p.col) + "</td><td>" + esc(p.decision) + "</td><td>" + esc(p.why) + (p.nullPct ? ", " + p.nullPct + "% null" : "") + "</td></tr>";
            }).join("") +
            '</table><p style="margin:8px 0 0">From one profiling query over the dataset, run once per snapshot and kept in this browser.</p></details>';
        $("facets").innerHTML = h;
        $("add-field").hidden = !FACETS.length;
        if (keepFocus) {
            var el = $("facets").querySelector('[data-vs="' + CSS.escape(keepFocus) + '"]');
            if (el) {
                el.focus();
                el.setSelectionRange(caret, caret);
            }
        }
    }
    function fillFacet(f, rows) {
        var sec = document.querySelector('.fc[data-col="' + CSS.escape(f.col) + '"]');
        if (!sec) return;
        var b = sec.querySelector(".fc-body");
        b.classList.remove("is-loading");
        b.innerHTML = bodyFor(f, rows);
        // One value and no filter: nothing to choose between, so it folds.
        if (S.closed[f.col] === undefined && rows.length === 1 && !filtersOn(f.col).length && f.kind !== "range") sec.classList.add("closed");
    }
    function bodyFor(f, rows) {
        return f.kind === "range" ? rangeBody(f, rows) : valuesBody(f, rows);
    }
    function valuesBody(f, rows) {
        var col = f.col;
        var marked = new Set();
        filtersOn(col).forEach(function (x) {
            if (x.t === "inc" || x.t === "exc") marked.add(x.v);
        });
        var entries = rows.map(function (r) {
            var v = f.kind === "list" ? r.element : r.value;
            if (f.kind === "list" && v === "") v = null;
            return [key(v), Number(r.n || 0)];
        });
        marked.forEach(function (v) {
            if (
                !entries.some(function (e) {
                    return e[0] === v;
                })
            )
                entries.push([v, 0]);
        });
        // Every value in hand (a facet returns up to FACET_TOP) and all of
        // them rating words: a rating column.
        if (
            f.kind === "values" &&
            col !== ROLE.status &&
            col !== ROLE.outcome &&
            isSeverityCol(col) &&
            (f.distinct || entries.length) <= FACET_TOP &&
            isRatingScale(
                entries.map(function (e) {
                    return e[0];
                }),
            )
        )
            RATING_COLS[col] = true;
        var rating = !!RATING_COLS[col];
        entries.sort(function (a, b) {
            var sa = marked.has(a[0]) ? 1 : 0,
                sb = marked.has(b[0]) ? 1 : 0;
            if (rating) return byRating(a[0], b[0]);
            if (sa !== sb) return sb - sa;
            return b[1] - a[1] || String(a[0]).localeCompare(String(b[0]));
        });
        var limit = S.more[col] ? FACET_TOP : FACET_SHOWN;
        var max = entries.reduce(function (m, e) {
            return Math.max(m, e[1]);
        }, 1);
        var h = "";
        entries.slice(0, Math.max(limit, marked.size)).forEach(function (e) {
            var v = e[0],
                n = e[1];
            var inc = hasFilter("inc", col, v),
                exc = hasFilter("exc", col, v);
            var shown = v === NULLKEY ? nullLabel(col) : v;
            var dc = dotClass(col, v);
            var dots = col === ROLE.status || col === ROLE.outcome || rating;
            h +=
                '<div class="fc-row' +
                (n === 0 ? " zero" : "") +
                (exc ? " ex" : "") +
                '"><label' +
                (String(shown).length > 22 ? ' title="' + esc(shown) + '"' : "") +
                '><input type="checkbox" data-col="' +
                esc(col) +
                '" data-v="' +
                esc(attrV(v)) +
                '"' +
                (inc ? " checked" : "") +
                ' aria-label="' +
                esc(col) +
                " is " +
                esc(shown) +
                '"/>' +
                (dots ? '<i class="dot ' + (dc || "none") + '"></i>' : "") +
                '<span class="v' +
                (v === NULLKEY ? " nul" : "") +
                '">' +
                esc(shown) +
                '</span></label><span class="fc-acts"><button data-inc="' +
                esc(attrV(v)) +
                '" data-col="' +
                esc(col) +
                '" aria-label="Filter to ' +
                esc(shown) +
                '" title="Filter to this">+</button><button class="minus" data-exc="' +
                esc(attrV(v)) +
                '" data-col="' +
                esc(col) +
                '" aria-label="Exclude ' +
                esc(shown) +
                '" title="Exclude this">−</button></span><span class="n">' +
                fmtN(n) +
                '</span><span class="fc-bar"><i style="width:' +
                ((n / max) * 100).toFixed(1) +
                '%"></i></span></div>';
        });
        var total = f.distinct || entries.length;
        if (!S.more[col] && entries.length > FACET_SHOWN) h += '<button class="x-link fc-more" data-more="' + esc(col) + '">Show all ' + fmtN(total) + "</button>";
        else if (S.more[col]) {
            if (total > FACET_TOP && !S.vsearch[col]) h += '<div class="fc-note">The ' + FACET_TOP + " most common of " + fmtN(total) + ". Search to find others.</div>";
            h += '<button class="x-link fc-more" data-more="' + esc(col) + '">Show fewer</button>';
        }
        if (!entries.length) h += '<div class="fc-note">No values match.</div>';
        return h;
    }
    function rangeBody(f, rows) {
        // 20 bins of f.w from a read; nb from $metadata's Distribution
        // (facetFromMeta), whose rows give bin in the same f.w units.
        var nb = (rows[0] && rows[0].nb) || 20,
            per = 20 / nb,
            est = !!(rows[0] && rows[0].est);
        var bins = new Array(nb).fill(0),
            nulls = 0;
        rows.forEach(function (r) {
            if (r.bin === null || r.bin === undefined) {
                nulls += Number(r.n || 0);
                return;
            }
            bins[Math.max(0, Math.min(nb - 1, Math.floor(Number(r.bin) / per + 1e-9)))] += Number(r.n || 0);
        });
        var max = Math.max.apply(null, bins.concat([1]));
        var rg = (
            filtersOn(f.col).filter(function (x) {
                return x.t === "range";
            })[0] || {}
        ).v;
        var s = '<div class="fc-range"><svg viewBox="0 0 200 48" preserveAspectRatio="none" data-range="' + esc(f.col) + '" role="img" aria-label="Distribution of ' + esc(f.col) + '; drag to choose a range">';
        var bx = 200 / nb;
        bins.forEach(function (c, i) {
            var lo = f.lo + i * per * f.w,
                hi = lo + per * f.w;
            var inR = !rg || (hi > rg[0] && lo < rg[1] + 1e-9);
            var bh = (c / max) * 44;
            s +=
                '<rect x="' +
                (i * bx + 0.5) +
                '" y="' +
                (46 - bh) +
                '" width="' +
                (bx - 1) +
                '" height="' +
                Math.max(c ? 1 : 0, bh) +
                '" opacity="' +
                (inR ? 1 : 0.35) +
                '"><title>' +
                fmtNum(lo) +
                "–" +
                fmtNum(hi) +
                ": " +
                (est ? "about " : "") +
                fmtN(c) +
                "</title></rect>";
        });
        s += '<line x1="0" x2="200" y1="46.5" y2="46.5" stroke="var(--x-base)"/></svg>';
        s += '<div class="fc-range-lbl' + (rg ? " on" : "") + '"><span>' + fmtNum(rg ? rg[0] : f.lo) + "</span><span>" + fmtNum(rg ? rg[1] : f.lo + 20 * f.w) + "</span></div>";
        if (nulls) s += '<div class="fc-note">' + plural(nulls, "row") + " with no value" + (rg ? ", left out by the range" : "") + "</div>";
        if (est) s += '<div class="fc-note">Estimated from the dataset\'s statistics until another field is filtered.</div>';
        return s + "</div>";
    }
    (function wireFacets() {
        var A = $("facets");
        A.addEventListener("change", function (e) {
            var t = e.target;
            if (t.type !== "checkbox") return;
            toggleFilter("inc", t.dataset.col, fromAttr(t.dataset.v));
            viewChanged();
            render();
        });
        var vsTimer = {};
        A.addEventListener("input", function (e) {
            var t = e.target;
            if (!t.dataset.vs) return;
            var col = t.dataset.vs;
            clearTimeout(vsTimer[col]);
            vsTimer[col] = setTimeout(function () {
                S.vsearch[col] = t.value.trim();
                var f = facetOf(col);
                if (f) runFacet(f, gen, null);
            }, 300);
        });
        A.addEventListener("click", function (e) {
            var t = e.target.closest("[data-more],[data-clear],[data-toggle],[data-inc],[data-exc],[data-cls]");
            if (!t) return;
            var sec = t.closest(".fc");
            var col = sec ? sec.dataset.col : null;
            if (t.dataset.more) {
                S.more[col] = !S.more[col];
                if (!S.more[col] && S.vsearch[col]) {
                    delete S.vsearch[col];
                    var fx = facetOf(col);
                    renderFacetsShell();
                    runFacet(fx, gen, null);
                    return;
                }
                renderFacetsShell();
                var f = facetOf(col);
                if (f && LAST.facets[col]) fillFacet(f, LAST.facets[col]);
                if (S.more[col]) {
                    var inp = A.querySelector('[data-vs="' + CSS.escape(col) + '"]');
                    if (inp) inp.focus();
                }
            } else if (t.dataset.clear) {
                removeWhere(function (x) {
                    return x.col === col;
                });
                viewChanged();
                render();
            } else if (t.dataset.toggle) {
                var nowClosed = !sec.classList.contains("closed");
                S.closed[col] = nowClosed;
                sec.classList.toggle("closed", nowClosed);
                t.setAttribute("aria-expanded", String(!nowClosed));
            } else if (t.dataset.inc !== undefined) {
                toggleFilter("inc", col, fromAttr(t.dataset.inc));
                viewChanged();
                render();
            } else if (t.dataset.exc !== undefined) {
                toggleFilter("exc", col, fromAttr(t.dataset.exc));
                viewChanged();
                render();
            } else if (t.dataset.cls) {
                toggleFilter("cls", col, t.dataset.cls);
                viewChanged();
                render();
            }
        });
        var rd = null;
        A.addEventListener("mousedown", function (e) {
            var svg = e.target.closest("svg[data-range]");
            if (!svg) return;
            var r = svg.getBoundingClientRect();
            rd = { col: svg.dataset.range, r: r, a: (e.clientX - r.left) / r.width };
            e.preventDefault();
        });
        window.addEventListener("mouseup", function (e) {
            if (!rd) return;
            var f = facetOf(rd.col);
            var b = Math.max(0, Math.min(1, (e.clientX - rd.r.left) / rd.r.width));
            var i0 = Math.floor(Math.min(rd.a, b) * 20),
                i1 = Math.ceil(Math.max(rd.a, b) * 20);
            if (i1 <= i0) i1 = i0 + 1;
            addFilter({ t: "range", col: rd.col, v: [+(f.lo + i0 * f.w).toFixed(6), +(f.lo + Math.min(20, i1) * f.w).toFixed(6)] });
            try {
                localStorage.setItem("opteryx_explore_range_hint", "1");
            } catch (er) {
                /* ignore */
            }
            rd = null;
            viewChanged();
            render();
        });
    })();

    // ---- results toolbar ------------------------------------------------------------
    function visibleCols() {
        var cols = (S.cols || DEFAULT_COLS).filter(function (c) {
            return COL[c];
        });
        return cols.length ? cols : DEFAULT_COLS;
    }
    var VIS = { a: 1, b: 0 };
    function renderToolbar() {
        var n = LAST.rows ? LAST.rows.length : 0;
        var total = COUNT;
        var so = sortSpec();
        var order = so ? (so.col === TIME ? (so.dir === "desc" ? "newest first" : "oldest first") : "by " + so.col + (so.dir === "desc" ? ", descending" : "")) : "";
        var h;
        if (!LAST.rows) h = "Loading…";
        else if (!n) h = "No " + NOUN + " match";
        else h = "Showing <b>" + fmtN(VIS.a) + "–" + fmtN(Math.max(VIS.a, VIS.b || Math.min(n, PAGE))) + "</b>" + (total !== null ? " of " + fmtN(total) : "") + (order ? ", " + order : "");
        $("showing").innerHTML = h;
        var cols = visibleCols();
        var all = COLS.filter(function (c) {
            return c.kind !== "other";
        }).length;
        $("cols-btn").textContent = "Columns (" + cols.length + " of " + all + ")";
        $("sql-btn").textContent = "SQL for this view (" + allQueries().length + " queries)";
        $("sql-btn").title = "What this view runs. Each read bills at least 10 MB for the dataset; views you have already seen this visit are free.";
        Array.prototype.forEach.call($("density").querySelectorAll("button"), function (b) {
            var on = b.dataset.density === S.density;
            b.classList.toggle("on", on);
            b.setAttribute("aria-pressed", String(on));
        });
        $("rows").classList.toggle("comfortable", S.density === "comfortable");
    }
    $("density").addEventListener("click", function (e) {
        var d = e.target.dataset.density;
        if (!d) return;
        S.density = d;
        try {
            localStorage.setItem("opteryx_explore_density", d);
        } catch (er) {
            /* ignore */
        }
        renderToolbar();
        writeUrl();
    });

    // ---- table --------------------------------------------------------------------
    var PREFIX = {}; // column -> muted common prefix (per dataset, from the first page)
    var PATHLIKE = {};
    var KEY_OPAQUE = null;
    function detectShapes(rows) {
        visibleCols()
            .concat(LABEL ? [LABEL] : [])
            .forEach(function (c) {
                if (!COL[c] || COL[c].kind !== "string" || PATHLIKE[c] !== undefined) return;
                var vals = rows
                    .map(function (r) {
                        return r[c];
                    })
                    .filter(function (v) {
                        return typeof v === "string" && v;
                    });
                if (vals.length < 5) return;
                var slash = vals.filter(function (v) {
                    return v.charAt(0) === "/" || /^https?:\/\//.test(v);
                }).length;
                PATHLIKE[c] = slash >= vals.length * 0.9;
                if (!PATHLIKE[c]) return;
                // Longest prefix ending in "/" shared by more than 90%.
                var best = "";
                var segs = vals[0].split("/");
                for (var k = 1; k < segs.length; k++) {
                    var cand = segs.slice(0, k).join("/") + "/";
                    var share = vals.filter(function (v) {
                        return v.indexOf(cand) === 0 && v.length > cand.length;
                    }).length;
                    if (share > vals.length * 0.9) best = cand;
                    else break;
                }
                PREFIX[c] = best.length > 1 ? best : "";
            });
        if (KEY_OPAQUE === null && KEY && rows.length) {
            var ks = rows
                .map(function (r) {
                    return r[KEY];
                })
                .filter(function (v) {
                    return v !== null && v !== undefined;
                });
            KEY_OPAQUE =
                ks.length > 0 &&
                ks.every(function (v) {
                    return /^[0-9a-f]{12,}$|^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(String(v));
                });
            // An opaque id (hex, a UUID) says nothing at a glance: it lives in
            // the drawer, not in the default columns.
            if (KEY_OPAQUE && TIME && DEFAULT_COLS.indexOf(KEY) >= 0) {
                DEFAULT_COLS = DEFAULT_COLS.filter(function (c) {
                    return c !== KEY;
                });
                COLS.some(function (c) {
                    if (DEFAULT_COLS.length >= 7) return true;
                    if (c.kind !== "other" && c.name !== ROLE.outcome && DEFAULT_COLS.indexOf(c.name) < 0 && !pOf(c.name).time && (pOf(c.name).maxLen || 0) <= 60) DEFAULT_COLS.push(c.name);
                    return false;
                });
            }
        }
    }

    // ---- values that are links ------------------------------------------------
    // The same rules as Studio's results grid (linkTokenHref in sql_ide.js):
    // a value counts only when it is wholly link tokens — a URL, or a
    // security id (CVE, CWE, CAPEC, GHSA) — so prose that mentions a link
    // stays text. Cells only look like links; clicking one opens the cell
    // menu, which carries the places it goes (the fieldnote, the remote
    // page) beside the filters. Each id regex admits only letters, digits
    // and dashes, so the built URLs are safe as they are; URLs must parse
    // as http(s), so `javascript:` and `data:` values never become links.
    var CVE_FIELDNOTE = "https://fieldnotes.opteryx.app/public/cve?id=";
    var ID_LINKS = [
        {
            re: /^CVE-\d{4}-\d{4,}$/i,
            go: function (t) {
                t = t.toUpperCase();
                return [
                    { label: "CVE fieldnote", href: CVE_FIELDNOTE + t },
                    { label: "NVD", href: "https://nvd.nist.gov/vuln/detail/" + t },
                ];
            },
        },
        {
            re: /^CWE-(\d+)$/i,
            go: function (t, m) {
                return [{ label: "MITRE CWE", href: "https://cwe.mitre.org/data/definitions/" + m[1] + ".html" }];
            },
        },
        {
            re: /^CAPEC-(\d+)$/i,
            go: function (t, m) {
                return [{ label: "MITRE CAPEC", href: "https://capec.mitre.org/data/definitions/" + m[1] + ".html" }];
            },
        },
        {
            // GitHub's alphabet for advisory ids omits look-alike characters.
            re: /^GHSA(?:-[23456789cfghjmpqrvwx]{4}){3}$/i,
            go: function (t) {
                return [{ label: "GitHub advisory", href: "https://github.com/advisories/GHSA" + t.slice(4).toLowerCase() }];
            },
        },
    ];
    // NVD's stand-ins for a CWE (no information / not in the list) sit in
    // `cwes` lists beside real ones: a known token, so the rest of the list
    // still links, but one with nowhere to go.
    var NO_LINK_RE = /^NVD-CWE-(?:noinfo|Other)$/i;
    var URL_TOKEN_RE = /^https?:\/\/[^\s<>"']+$/i;
    var LINK_HINT_RE = /http|\b(?:cve|cwe|capec|ghsa)-/i;
    // Where one token goes: a list of {label, href} — empty for an NVD
    // placeholder — or null when it isn't a link.
    function linkDests(token) {
        if (NO_LINK_RE.test(token)) return [];
        for (var j = 0; j < ID_LINKS.length; j++) {
            var m = ID_LINKS[j].re.exec(token);
            if (m) return ID_LINKS[j].go(token, m);
        }
        if (!URL_TOKEN_RE.test(token)) return null;
        try {
            var u = new URL(token);
            if (u.protocol !== "http:" && u.protocol !== "https:") return null;
            return [{ label: u.host, href: token }];
        } catch (e) {
            return null;
        }
    }
    // The tokens of a value that is wholly links, or null. A list arrives as
    // its JSON text or comma-separated, so brackets, quotes and commas are
    // separators; URLs can contain none of them (URL_TOKEN_RE).
    function linkTokens(s) {
        if (!s || s.length > 8000 || !LINK_HINT_RE.test(s)) return null;
        var toks = s.split(/[\s,\[\]"']+/).filter(Boolean);
        if (!toks.length) return null;
        var links = 0;
        for (var j = 0; j < toks.length; j++) {
            var d = linkDests(toks[j]);
            if (!d) return null;
            links += d.length;
        }
        return links ? toks : null;
    }
    function fmtDur(v) {
        var ms = Number(v) * { ms: 1, s: 1000, us: 0.001, ns: 0.000001 }[ROLE.durUnit];
        if (ms >= 1000) return +(ms / 1000).toFixed(ms >= 10000 ? 0 : 1) + " s";
        if (ms < 1 && ms > 0) return +ms.toFixed(2) + " ms";
        return fmtN(Math.round(ms)) + " ms";
    }
    function isWordCol(c) {
        if (c === KEY || c === ROLE.method || PATHLIKE[c]) return false;
        var p = pOf(c);
        return p.kind === "values" || p.kind === "list" || p.decision === "search only";
    }
    function statusHtml(row) {
        var v = row[ROLE.status];
        var c = statusClass(v);
        var word = "";
        if (c >= 4) {
            var oc = ROLE.outcome ? row[ROLE.outcome] : null;
            word = oc ? humanWord(oc) : c === 4 ? "client error" : "server error";
        }
        return '<span class="st' + (c ? " c" + c : "") + '"><i class="dot ' + (c ? "c" + c : "") + '"></i>' + esc(v) + (word ? ' <span class="w">' + esc(word) + "</span>" : "") + "</span>";
    }
    // Phones show each row as three lines (spec §6): the time and the
    // first marked value (status, or a declared severity); the identifying
    // value (the path, else the key, e.g. a CVE id); then up to three more.
    function mobileRoles() {
        var cols = visibleCols();
        var mark =
            ROLE.status ||
            cols.filter(function (c) {
                return isSeverityCol(c);
            })[0] ||
            null;
        var label = ROLE.path || (KEY && cols.indexOf(KEY) >= 0 ? KEY : LABEL);
        var rest = cols.filter(function (c) {
            return c !== TIME && c !== mark && c !== label;
        });
        return { mark: mark, label: label, rest: rest };
    }
    function mobileClass(c, i) {
        var M = mobileRoles();
        if ((i < 2 && c === TIME) || c === M.mark) return "";
        if (c === M.label) return " c-label";
        var r = M.rest.indexOf(c);
        return r >= 0 && r < 3 ? " c-rest" : " c-rest c-more";
    }
    function cellHtml(c, v, row, ctx, i) {
        var mc = mobileClass(c, i);
        if (v === null || v === undefined) return '<td class="nul' + mc + '" title="null">—</td>';
        var k = COL[c] ? COL[c].kind : "other";
        var cv = function (inner, title) {
            return '<span class="cv" data-c="' + esc(c) + '"' + (title ? ' title="' + esc(title) + '"' : "") + ">" + inner + "</span>";
        };
        if (c === TIME) {
            var t = timeOf(row);
            var txt = t === null ? esc(v) : ctx.grouped ? (COL[c].kind === "date" ? fmtDate(t) : hms(t, ctx.ms)) : COL[c].kind === "date" ? fmtDate(t) : fmtTs(t) + ":" + pad(new Date(t).getUTCSeconds()) + (ctx.ms ? "." + pad3(new Date(t).getUTCMilliseconds()) : "");
            return '<td class="mono' + mc + '" title="' + esc(t === null ? v : fmtFull(t)) + '">' + txt + "</td>";
        }
        if (c === ROLE.status) return '<td class="' + mc.trim() + '">' + cv(statusHtml(row)) + "</td>";
        if (c === ROLE.duration) return '<td class="num' + mc + '"><span class="' + (ctx.p95 !== null && Number(v) >= ctx.p95 ? "slow" : "") + '">' + fmtDur(v) + "</span></td>";
        if (k === "timestamp" || k === "date") {
            var d = parseTime(v, k);
            return '<td class="mono' + mc + '" title="' + esc(v) + '">' + (d === null ? esc(v) : k === "date" ? fmtDate(d) : fmtTs(d)) + "</td>";
        }
        if (k === "number" && COL[c].epoch) return '<td class="mono' + mc + '" title="' + esc(v) + '">' + fmtTs(Number(v) * COL[c].epoch) + "</td>";
        if (k === "number") return '<td class="num' + mc + '">' + cv(esc(fmtNum(v))) + "</td>";
        if (k === "bool") return '<td class="mono' + mc + '">' + cv(v ? "true" : "false") + "</td>";
        if (typeof v === "object") v = JSON.stringify(v);
        var s = String(v);
        // A CVSS vector: mono, cut to the column with an ellipsis, whole in
        // the tooltip (and spelt out in the drawer).
        if (isVector(s)) return '<td class="mono vec' + mc + '" title="' + esc(s) + '">' + cv(esc(s)) + "</td>";
        // A severity value: the scale's mark and the word exactly as stored.
        if (isSeverityCol(c) && ratingRank(s) !== null) return '<td class="' + mc.trim() + '">' + cv('<span class="sevv"><i class="dot r' + ratingRank(s) + '"></i>' + esc(s) + "</span>") + "</td>";
        var lk = linkTokens(s);
        if (lk) {
            // One menu per token, so a list cell filters on the element clicked.
            var one = lk.length === 1 && !isList(c);
            return (
                '<td class="mono' + mc + '" title="' + esc(s) + '">' +
                lk
                    .map(function (t) {
                        return '<span class="cv' + (linkDests(t).length ? " lk" : "") + '" data-c="' + esc(c) + '"' + (one ? "" : ' data-v="' + esc(t) + '"') + ">" + esc(t) + "</span>";
                    })
                    .join(", ") +
                "</td>"
            );
        }
        if (isList(c)) return '<td class="mono' + mc + '" title="' + esc(s) + '">' + esc(s.split(",").join(", ")) + "</td>";
        if (PATHLIKE[c]) {
            var pre = PREFIX[c] && s.indexOf(PREFIX[c]) === 0 ? PREFIX[c] : "";
            return '<td class="mono' + mc + '" title="' + esc(s) + '">' + cv((pre ? '<span class="pre">' + esc(pre) + "</span>" : "") + esc(s.slice(pre.length))) + "</td>";
        }
        var word = isWordCol(c) && s.length < 80;
        var oc = c === ROLE.outcome ? outcomeClass(s) : "";
        return '<td class="' + (word ? "word" : "mono") + mc + '" title="' + esc(s) + '">' + cv((oc ? '<span class="st ' + oc + '"><i class="dot ' + oc + '"></i>' : "") + esc(s) + (oc ? "</span>" : "")) + "</td>";
    }
    // The column's own name, as the dataset spells it: it is what filters
    // are typed with, and recasing it mangles acronyms (cve_id, cvss_v3).
    function headLabel(c) {
        return String(c);
    }
    function p95Of(rows) {
        if (!ROLE.duration) return null;
        var d = rows
            .map(function (r) {
                return Number(r[ROLE.duration]);
            })
            .filter(function (x) {
                return !isNaN(x) && x !== null;
            })
            .sort(function (a, b) {
                return a - b;
            });
        if (d.length < 20) return null;
        return d[Math.floor(d.length * 0.95)];
    }
    function renderRows(resetScroll) {
        var R = $("rows");
        var rows = LAST.rows || [];
        detectShapes(rows);
        if (!rows.length) {
            var acts = "";
            if (FILT.length || S.q) acts += '<button class="x-btn" data-empty="clear">Clear filters</button>';
            if (TIME && !S.all) acts += '<button class="x-btn" data-empty="widen">Widen to All</button>';
            R.innerHTML = '<div class="x-state"><h3>No ' + NOUN + " match these filters" + (TIME && !S.all ? " in this window" : "") + ".</h3>" + (acts ? '<div class="acts">' + acts + "</div>" : "") + "</div>";
            return;
        }
        var cols = visibleCols();
        var so = sortSpec();
        var grouped = !!(TIME && so && so.col === TIME && COL[TIME].kind !== "date" && cols[0] === TIME);
        // Milliseconds on every row of the page when any row has them, so
        // the times line up; none when the data is whole seconds.
        var ctx = {
            grouped: grouped,
            p95: p95Of(rows),
            ms: TIME
                ? rows.some(function (r) {
                      var t = timeOf(r);
                      return t !== null && t % 1000 !== 0;
                  })
                : false,
        };
        var h =
            '<table class="x-t"><thead><tr>' +
            cols
                .map(function (c) {
                    var sorted = so && so.col === c;
                    var num = c === ROLE.duration || (COL[c] && COL[c].kind === "number" && !COL[c].epoch);
                    var label = headLabel(c);
                    var unit = c === TIME && COL[c].kind !== "date" ? ' <span class="unit">UTC</span>' : "";
                    return (
                        '<th scope="col"' +
                        (num ? ' class="num"' : "") +
                        (sorted ? ' aria-sort="' + (so.dir === "desc" ? "descending" : "ascending") + '"' : "") +
                        '><button data-sort="' +
                        esc(c) +
                        '" title="' +
                        esc(c) +
                        " · sort" +
                        '">' +
                        esc(label) +
                        unit +
                        (sorted ? '<span class="arr" aria-hidden="true">' + (so.dir === "desc" ? "↓" : "↑") + "</span>" : "") +
                        "</button></th>"
                    );
                })
                .join("") +
            "</tr></thead><tbody>";
        var lastDay = null;
        rows.forEach(function (r, i) {
            if (grouped) {
                var t = timeOf(r);
                var day = t === null ? null : Math.floor(t / DAY);
                if (day !== lastDay && t !== null) {
                    h += '<tr class="grp"><td colspan="' + cols.length + '">' + dayHeading(t) + "</td></tr>";
                    lastDay = day;
                }
            }
            h +=
                '<tr class="r' +
                (i === S.cur ? " sel" : "") +
                '" data-i="' +
                i +
                '" tabindex="-1"' +
                (i === S.cur ? ' aria-selected="true"' : "") +
                ">" +
                cols
                    .map(function (c, ci) {
                        return cellHtml(c, r[c], r, ctx, ci);
                    })
                    .join("") +
                "</tr>";
        });
        h += "</tbody></table>";
        if (!LAST.more) h += '<div class="x-endnote">' + (rows.length > PAGE ? "That is every " + NOUN.replace(/s$/, "") + " in this view." : "") + "</div>";
        else h += '<div class="x-endnote" id="more-note">Scroll for more.</div>';
        R.innerHTML = h;
        if (resetScroll) R.scrollTop = 0;
        updateVisible();
    }
    // The toolbar's "Showing a–b" follows the scroll.
    function updateVisible() {
        var R = $("rows");
        var trs = R.querySelectorAll("tr.r");
        if (!trs.length) {
            VIS = { a: 1, b: 0 };
            return;
        }
        var top = R.scrollTop + (R.querySelector("thead") ? R.querySelector("thead").offsetHeight : 0),
            bot = R.scrollTop + R.clientHeight;
        var a = null,
            b = null;
        for (var i = 0; i < trs.length; i++) {
            var tr = trs[i];
            var y0 = tr.offsetTop,
                y1 = y0 + tr.offsetHeight;
            if (a === null && y1 > top) a = i;
            if (y0 < bot) b = i;
        }
        VIS = { a: (a || 0) + 1, b: (b === null ? trs.length - 1 : b) + 1 };
        renderToolbar();
    }
    var loadingMore = false;
    $("rows").addEventListener("scroll", function () {
        updateVisible();
        var R = $("rows");
        // Ahead of the reader: at 70% of what's loaded, not at the bottom.
        if (LAST.more && !loadingMore && R.scrollTop + R.clientHeight >= R.scrollHeight * MORE_AT) {
            loadingMore = true;
            var my = gen;
            var note = $("more-note");
            if (note) note.textContent = "Loading more…";
            loadRows(my, LAST.rows.length + MORE).then(function () {
                loadingMore = false;
                writeUrl();
            });
        }
    });
    $("rows").addEventListener("click", function (e) {
        var em = e.target.closest("[data-empty]");
        if (em) {
            if (em.dataset.empty === "clear") {
                FILT = [];
                S.q = "";
                $("q").value = "";
            } else resetTime();
            viewChanged();
            render();
            return;
        }
        var sb = e.target.closest("[data-sort]");
        if (sb) {
            var c = sb.dataset.sort;
            var cur = sortSpec();
            if (cur && cur.col === c) S.sort = { col: c, dir: cur.dir === "desc" ? "asc" : "desc" };
            else S.sort = { col: c, dir: c === TIME || (COL[c] && COL[c].kind === "number") ? "desc" : "asc" };
            if (TIME && S.sort.col === TIME && S.sort.dir === "desc") S.sort = null;
            viewChanged();
            render();
            return;
        }
        var tr = e.target.closest("tr.r");
        if (!tr) return;
        var i = +tr.dataset.i;
        var cv = e.target.closest(".cv");
        if (cv) {
            e.stopPropagation();
            selectRow(i, false);
            cellMenu(cv, cv.dataset.c, cv.dataset.v !== undefined ? cv.dataset.v : LAST.rows[i][cv.dataset.c], i);
            return;
        }
        openDrawerAt(i);
    });
    function selectRow(i, scroll) {
        S.cur = i;
        Array.prototype.forEach.call($("rows").querySelectorAll("tr.r.sel"), function (tr) {
            tr.classList.remove("sel");
            tr.removeAttribute("aria-selected");
        });
        var tr = $("rows").querySelector('tr.r[data-i="' + i + '"]');
        if (tr) {
            tr.classList.add("sel");
            tr.setAttribute("aria-selected", "true");
            if (scroll) tr.scrollIntoView({ block: "nearest" });
        }
    }
    function cellMenu(anchor, col, v, i) {
        var shown = v === null || v === undefined ? "null" : String(v);
        if (shown.length > 40) shown = shown.slice(0, 40) + "…";
        // Where the value goes, when it is a link (see linkTokens): the
        // fieldnote and the remote page for an id, the page for a URL.
        var go = "";
        var toks = v === null || v === undefined ? null : linkTokens(typeof v === "object" ? JSON.stringify(v) : String(v));
        if (toks)
            toks.slice(0, 6).forEach(function (t) {
                linkDests(t).forEach(function (d) {
                    go +=
                        '<a class="m-i" href="' + esc(d.href) + '" target="_blank" rel="noopener noreferrer nofollow">' + esc(d.label) +
                        '<span class="sub mono">' + esc(toks.length > 1 ? t : "") + ' ↗</span></a>';
                });
            });
        openPop(
            anchor,
            '<div class="m-h m-col">' +
                esc(col) +
                '</div><button class="m-i" data-act="inc">Filter to this<span class="sub mono">' +
                esc(shown) +
                '</span></button><button class="m-i" data-act="exc">Exclude this</button>' +
                (PATHLIKE[col] && v ? '<button class="m-i" data-act="pre">Filter to this path and below</button>' : "") +
                (go ? '<div class="m-sep"></div>' + go : "") +
                '<div class="m-sep"></div><button class="m-i" data-act="open">Open event</button>',
            function (act) {
                if (act === "open") return openDrawerAt(i);
                var val = v === null || v === undefined ? NULLKEY : COL[col].kind === "bool" ? String(!!v) : String(v);
                if (act === "pre") addFilter({ t: "pre", col: col, v: String(v) });
                else addFilter({ t: act, col: col, v: val });
                viewChanged();
                render();
            },
        );
    }

    // ---- event drawer --------------------------------------------------------------
    var DRAWER = { row: null, idx: -1, tab: "fields", around: null, opener: null };
    function keyIsUnique() {
        return !!KEY && (pOf(KEY).distinct || 0) >= TOTAL && TOTAL > 0;
    }
    function openDrawerAt(i) {
        if (!LAST.rows || !LAST.rows[i]) return;
        selectRow(i, true);
        DRAWER.row = LAST.rows[i];
        DRAWER.idx = i;
        DRAWER.around = null;
        DRAWER.opener = $("rows").querySelector('tr.r[data-i="' + i + '"]');
        renderDrawer(true);
        writeUrl();
    }
    function openDrawerRow(row) {
        DRAWER.row = row;
        DRAWER.idx = -1;
        renderDrawer(true);
        writeUrl();
    }
    function closeDrawer(quiet) {
        if (!DRAWER.row) return;
        DRAWER.row = null;
        DRAWER.idx = -1;
        $("drawer").hidden = true;
        if (!quiet) {
            writeUrl();
            var tr = DRAWER.opener && document.body.contains(DRAWER.opener) ? DRAWER.opener : $("rows").querySelector('tr.r[data-i="' + S.cur + '"]');
            if (tr) tr.focus();
        }
    }
    // A CVSS vector ("CVSS:3.1/AV:N/AC:L/..." or v2's "AV:N/AC:L/Au:N/...")
    // parsed into labelled parts for the drawer; null for anything else.
    var CVSS_METRIC = {
        AV: ["Attack vector", { N: "Network", A: "Adjacent", L: "Local", P: "Physical" }],
        AC: ["Attack complexity", { L: "Low", H: "High", M: "Medium" }],
        AT: ["Attack requirements", { N: "None", P: "Present" }],
        PR: ["Privileges required", { N: "None", L: "Low", H: "High" }],
        Au: ["Authentication", { N: "None", S: "Single", M: "Multiple" }],
        UI: ["User interaction", { N: "None", R: "Required", P: "Passive", A: "Active" }],
        S: ["Scope", { U: "Unchanged", C: "Changed" }],
        C: ["Confidentiality", { H: "High", L: "Low", N: "None", P: "Partial", C: "Complete" }],
        I: ["Integrity", { H: "High", L: "Low", N: "None", P: "Partial", C: "Complete" }],
        A: ["Availability", { H: "High", L: "Low", N: "None", P: "Partial", C: "Complete" }],
        VC: ["Confidentiality (system)", { H: "High", L: "Low", N: "None" }],
        VI: ["Integrity (system)", { H: "High", L: "Low", N: "None" }],
        VA: ["Availability (system)", { H: "High", L: "Low", N: "None" }],
        SC: ["Confidentiality (downstream)", { H: "High", L: "Low", N: "None" }],
        SI: ["Integrity (downstream)", { H: "High", L: "Low", N: "None" }],
        SA: ["Availability (downstream)", { H: "High", L: "Low", N: "None" }],
    };
    var CVSS_RE = /^(CVSS:\d\.\d\/)?(?:[A-Za-z]{1,3}:[A-Z])(?:\/[A-Za-z]{1,3}:[A-Z])+$/;
    function isVector(s) {
        return typeof s === "string" && s.length >= 12 && CVSS_RE.test(s);
    }
    function cvssParts(s) {
        if (!isVector(s)) return null;
        var out = [];
        s.replace(/^CVSS:\d\.\d\//, "")
            .split("/")
            .forEach(function (kv) {
                var p = kv.split(":"),
                    m = CVSS_METRIC[p[0]];
                if (m) out.push({ code: kv, label: m[0] + ": " + (m[1][p[1]] || p[1]) });
            });
        return out.length ? out : null;
    }
    // The drawer's mark line for a dataset with no status: its severity
    // (a declared severity field) and a score beside it.
    function severityLine(r) {
        var sc = COLS.filter(function (c) {
            return isSeverityCol(c.name) && ratingRank(r[c.name]) !== null && ratingRank(r[c.name]) >= 0;
        })[0];
        if (!sc) return "";
        var v = r[sc.name];
        var score = COLS.filter(function (c) {
            return c.kind === "number" && /(^|_)score$/i.test(c.name) && r[c.name] !== null && r[c.name] !== undefined;
        })[0];
        return '<span class="sevv"><i class="dot r' + ratingRank(v) + '"></i>' + esc(v) + (score ? ' <span class="dw-score">· ' + esc(score.name) + " " + esc(fmtNum(r[score.name])) + "</span>" : "") + "</span>";
    }
    function eventTitle(r) {
        if (ROLE.method && ROLE.path) return (r[ROLE.method] || "") + " " + (r[ROLE.path] || "");
        if (LABEL && r[LABEL] !== null && r[LABEL] !== undefined) return String(r[LABEL]);
        if (KEY && r[KEY] !== null) return String(r[KEY]);
        return "";
    }
    function renderDrawer(focus) {
        var r = DRAWER.row;
        var D = $("drawer");
        if (!r) {
            D.hidden = true;
            return;
        }
        var t = TIME ? timeOf(r) : null;
        var statusLine = "";
        if (ROLE.status && r[ROLE.status] !== null && r[ROLE.status] !== undefined) {
            var c = statusClass(r[ROLE.status]);
            var word = ROLE.outcome && r[ROLE.outcome] ? humanWord(r[ROLE.outcome]) : c >= 4 ? (c === 4 ? "client error" : "server error") : "";
            statusLine = '<span class="st' + (c ? " c" + c : "") + '"><i class="dot c' + c + '"></i>' + esc(r[ROLE.status]) + (word ? " " + esc(word) : "") + (ROLE.duration && r[ROLE.duration] !== null ? " · " + fmtDur(r[ROLE.duration]) : "") + "</span>";
        } else if (ROLE.outcome && r[ROLE.outcome]) {
            var oc = outcomeClass(r[ROLE.outcome]);
            statusLine = '<span class="st ' + oc + '"><i class="dot ' + oc + '"></i>' + esc(humanWord(r[ROLE.outcome])) + "</span>";
        } else statusLine = severityLine(r);
        var nav =
            DRAWER.idx >= 0
                ? '<div class="dw-nav"><button class="x-btn sm" data-dw="prev" aria-label="Previous event"' +
                  (DRAWER.idx <= 0 ? " disabled" : "") +
                  '>↑</button><button class="x-btn sm" data-dw="next" aria-label="Next event"' +
                  (DRAWER.idx >= LAST.rows.length - 1 && !LAST.more ? " disabled" : "") +
                  ">↓</button><span>" +
                  fmtN(DRAWER.idx + 1) +
                  " of " +
                  (COUNT !== null ? fmtN(COUNT) : fmtN(LAST.rows.length)) +
                  "</span></div>"
                : "";
        var tabs = [["fields", "Fields"], ["json", "JSON"]];
        if (TIME && t !== null) tabs.push(["around", "Around this event"]);
        if (!tabs.some((x) => x[0] === DRAWER.tab)) DRAWER.tab = "fields";
        var h =
            '<div class="dw-head"><h2 class="dw-when" tabindex="-1" id="dw-when">' +
            (NOUN === "events" ? "Event" : "Row") +
            (t !== null ? " · " + esc(fmtFull(t)) : "") +
            '</h2><div class="dw-title">' +
            esc(eventTitle(r)) +
            "</div>" +
            (statusLine ? '<div class="dw-status">' + statusLine + "</div>" : "") +
            nav +
            '<button class="x-icon" data-dw="close" aria-label="Close">' +
            '<svg width="12" height="12" viewBox="0 0 14 14" aria-hidden="true"><path d="M3 3l8 8M11 3l-8 8" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg></button></div>' +
            '<div class="dw-tabs" role="tablist">' +
            tabs
                .map(function (x) {
                    return '<button role="tab" data-tab="' + x[0] + '" aria-selected="' + (DRAWER.tab === x[0]) + '">' + x[1] + "</button>";
                })
                .join("") +
            '</div><div class="dw-body" id="dw-body" role="tabpanel">' +
            drawerBody(r) +
            '</div><div class="dw-foot">' +
            (TIME && t !== null ? '<button class="x-btn sm" data-dw="window">Show ±1 min around</button>' : "") +
            '<button class="x-btn sm" data-dw="copyjson"' + (PARTIAL.has(r) ? ' disabled title="Available once the other fields have loaded"' : "") + '>Copy as JSON</button><button class="x-btn sm" data-dw="copylink">Copy link</button>' +
            (keyIsUnique() ? '<button class="x-btn sm" data-dw="sql">Open as SQL</button>' : "") +
            "</div>";
        D.innerHTML = h;
        D.hidden = false;
        if (focus) $("dw-when").focus();
        if (DRAWER.tab === "around") loadAround();
    }
    // Shown while a row's other fields are still being read, or when that read failed.
    function pendingNote(r) {
        if (!PARTIAL.has(r)) return "";
        var missing = Math.max(0, COLS.length - Object.keys(r).length);
        if (LAST.fullErr)
            return '<div class="dw-pending" role="status">Couldn\'t load the other ' + missing + ' fields. <button class="x-btn sm" data-dw="retryfull">Retry</button></div>';
        return '<div class="dw-pending" role="status"><span class="dw-spin" aria-hidden="true"></span>Loading the other ' + missing + " fields…</div>";
    }
    function drawerBody(r) {
        if (DRAWER.tab === "json") return pendingNote(r) + '<div class="dw-json"><pre>' + esc(JSON.stringify(r, null, 2)) + "</pre></div>";
        if (DRAWER.tab === "around") return '<div class="dw-around" id="dw-around"><div class="note">Reading ' + NOUN + " from a minute either side…</div></div>";
        var h = pendingNote(r) + '<div class="dw-fields">';
        Object.keys(r).forEach(function (k) {
            var v = r[k];
            if (v !== null && typeof v === "object") v = JSON.stringify(v);
            var s = v === null || v === undefined ? null : String(v);
            if (s !== null && COL[k] && (COL[k].kind === "timestamp" || COL[k].epoch)) {
                var tt = COL[k].epoch ? Number(v) * COL[k].epoch : parseTime(v, "timestamp");
                if (tt !== null) s = new Date(tt).toISOString().replace("T", " ").replace(/(\.000)?Z$/, " UTC");
            }
            var prose = s !== null && s.length > 120 && s.indexOf(" ") > 0 && !/^https?:/.test(s);
            var filt = COL[k] && COL[k].kind !== "other" && !(COL[k].kind === "timestamp" || COL[k].kind === "date" || COL[k].epoch);
            var vk = v === null || v === undefined ? "~null" : String(v);
            // A severity value carries the scale's mark; a CVSS vector is
            // also spelt out, part by part.
            var shown = s === null ? "null" : esc(s);
            if (s !== null && isSeverityCol(k) && ratingRank(s) !== null && ratingRank(s) >= 0) shown = '<span class="sevv"><i class="dot r' + ratingRank(s) + '"></i>' + esc(s) + "</span>";
            var parts = s !== null ? cvssParts(s) : null;
            if (parts)
                shown +=
                    '<span class="dw-vec">' +
                    parts
                        .map(function (p) {
                            return '<span title="' + esc(p.code) + '">' + esc(p.label) + "</span>";
                        })
                        .join("") +
                    "</span>";
            h +=
                '<div class="k">' +
                esc(k) +
                '</div><div class="val' +
                (s === null ? " nul" : prose ? " prose" : "") +
                '">' +
                shown +
                '</div><div class="acts">' +
                (filt
                    ? '<button data-fin="' + esc(k) + '" data-v="' + esc(vk) + '" aria-label="Filter to ' + esc(k) + ' is this" title="Filter to this">+</button><button class="minus" data-fex="' + esc(k) + '" data-v="' + esc(vk) + '" aria-label="Exclude ' + esc(k) + ' is this" title="Exclude this">−</button>'
                    : "") +
                "</div>";
        });
        return h + "</div>";
    }
    function aroundView(t) {
        var lo = t - MIN,
            hi = t + MIN + 1;
        var tl = function (ms) {
            return COL[TIME].epoch ? epochLit(ms) : odTime(ms);
        };
        return {
            sql: "SELECT *\nFROM " + REF + "\nWHERE " + sqlT(TIME) + " >= " + timeLit(lo) + "\n  AND " + sqlT(TIME) + " < " + timeLit(hi) + "\nORDER BY " + qi(TIME) + "\nLIMIT 200",
            od: { $filter: odT(TIME) + " ge " + tl(lo) + " and " + odT(TIME) + " lt " + tl(hi), $orderby: TIME + " asc", $top: "200" },
            map: function (r) {
                return { rows: stripMeta(r.rows) };
            },
        };
    }
    function sameRow(a, b) {
        if (keyIsUnique()) return a[KEY] === b[KEY];
        return JSON.stringify(a) === JSON.stringify(b);
    }
    function loadAround() {
        var r = DRAWER.row;
        var t = timeOf(r);
        runView(aroundView(t)).then(
            function (res) {
                if (DRAWER.row !== r || DRAWER.tab !== "around") return;
                DRAWER.around = res.rows;
                var el = $("dw-around");
                if (!el) return;
                var h = '<div class="note">' + plural(res.rows.length, NOUN.replace(/s$/, ""), NOUN) + " within a minute either side" + (res.rows.length >= 200 ? " (the first 200)" : "") + ", ignoring the filters.</div>";
                res.rows.forEach(function (x, i) {
                    var me = sameRow(x, r);
                    var desc = "";
                    if (ROLE.status) desc += x[ROLE.status] + " ";
                    desc += eventTitle(x);
                    h += '<div class="ar' + (me ? " me" : "") + '" data-ar="' + i + '"' + (me ? ' aria-current="true"' : "") + '><span class="t">' + hms(timeOf(x), true).slice(0, 12) + '</span><span class="d">' + esc(desc) + "</span></div>";
                });
                el.innerHTML = h;
                var me = el.querySelector(".ar.me");
                if (me) me.scrollIntoView({ block: "center" });
            },
            function (err) {
                var el = $("dw-around");
                if (el) el.innerHTML = '<div class="note">Couldn’t read them: ' + esc(errText(err)) + "</div>";
            },
        );
    }
    function copyText(text, btn, done) {
        var p = navigator.clipboard && navigator.clipboard.writeText ? navigator.clipboard.writeText(text) : Promise.reject();
        p.then(
            function () {
                if (btn) {
                    var old = btn.innerHTML;
                    btn.textContent = done || "Copied";
                    setTimeout(function () {
                        btn.innerHTML = old;
                    }, 1400);
                }
            },
            function () {
                window.prompt("Copy:", text);
            },
        );
    }
    function moveDrawer(d) {
        if (DRAWER.idx < 0 || !LAST.rows) return;
        var ni = DRAWER.idx + d;
        if (ni < 0) return;
        if (ni >= LAST.rows.length) {
            if (!LAST.more || loadingMore) return;
            loadingMore = true;
            loadRows(gen, LAST.rows.length + MORE).then(function () {
                loadingMore = false;
                if (LAST.rows[ni]) openDrawerAt(ni);
            });
            return;
        }
        openDrawerAt(ni);
    }
    $("drawer").addEventListener("click", function (e) {
        var b = e.target.closest("[data-dw],[data-tab],[data-fin],[data-fex],[data-ar]");
        if (!b) return;
        var r = DRAWER.row;
        if (b.dataset.tab) {
            DRAWER.tab = b.dataset.tab;
            renderDrawer(false);
            var tb = $("drawer").querySelector('[data-tab="' + DRAWER.tab + '"]');
            if (tb) tb.focus();
            return;
        }
        if (b.dataset.fin || b.dataset.fex) {
            var col = b.dataset.fin || b.dataset.fex;
            addFilter({ t: b.dataset.fin ? "inc" : "exc", col: col, v: fromAttr(b.dataset.v) });
            viewChanged();
            render();
            return;
        }
        if (b.dataset.ar !== undefined && DRAWER.around) {
            var x = DRAWER.around[+b.dataset.ar];
            var idx = LAST.rows
                ? LAST.rows.findIndex(function (y) {
                      return sameRow(x, y);
                  })
                : -1;
            DRAWER.tab = "around";
            if (idx >= 0) openDrawerAt(idx);
            else openDrawerRow(x);
            return;
        }
        var a = b.dataset.dw;
        if (a === "close") closeDrawer();
        else if (a === "prev") moveDrawer(-1);
        else if (a === "next") moveDrawer(1);
        else if (a === "retryfull") {
            if (LAST.rows) loadFullRows(gen, LAST.rows.length);
            refreshDrawerFields();
        } else if (a === "copyjson") copyText(JSON.stringify(r, null, 2), b);
        else if (a === "copylink") {
            writeUrl();
            copyText(window.location.href, b, "Link copied");
        } else if (a === "window") {
            var t = timeOf(r);
            setRange(t - MIN, t + MIN);
        } else if (a === "sql") showSql("SELECT *\nFROM " + REF + "\nWHERE " + qi(KEY) + " = " + valLit(KEY, String(r[KEY])), "Open this " + (NOUN === "events" ? "event" : "row") + " as SQL");
    });
    // A link to one event: find it among the rows, else read it by its key.
    function openPendingEvent() {
        var pe = PENDING_EV;
        PENDING_EV = null;
        if (pe.idx !== undefined) {
            if (LAST.rows[pe.idx]) openDrawerAt(pe.idx);
            return;
        }
        if (!keyIsUnique()) return;
        var i = LAST.rows.findIndex(function (r) {
            return String(r[KEY]) === pe.key;
        });
        if (i >= 0) return openDrawerAt(i);
        runView({
            sql: "SELECT *\nFROM " + REF + "\nWHERE " + qi(KEY) + " = " + valLit(KEY, pe.key) + "\nLIMIT 1",
            od: { $filter: KEY + " eq " + odVal(KEY, pe.key), $top: "1" },
            map: function (r) {
                return { rows: stripMeta(r.rows) };
            },
        }).then(function (r) {
            if (r.rows[0]) openDrawerRow(r.rows[0]);
        });
    }

    // ---- popovers -------------------------------------------------------------------
    var POP = { anchor: null, onAct: null, onClose: null };
    function openPop(anchor, html, onAct, opts) {
        closePop();
        var p = $("pop");
        p.innerHTML = html;
        p.hidden = false;
        POP.anchor = anchor;
        POP.onAct = onAct;
        POP.onClose = opts && opts.onClose;
        if (anchor.setAttribute && anchor.hasAttribute("aria-expanded")) anchor.setAttribute("aria-expanded", "true");
        var r = anchor.getBoundingClientRect();
        var w = p.offsetWidth;
        var left = opts && opts.alignRight ? r.right - w : r.left;
        left = Math.max(8, Math.min(window.innerWidth - w - 8, left));
        var top = r.bottom + 4;
        if (top + p.offsetHeight > window.innerHeight - 8) top = Math.max(8, r.top - p.offsetHeight - 4);
        p.style.left = left + "px";
        p.style.top = top + "px";
        var first = p.querySelector("input.m-search, input, button, [tabindex]");
        if (first && !(opts && opts.noFocus)) first.focus();
    }
    function closePop() {
        var p = $("pop");
        if (p.hidden) return;
        p.hidden = true;
        if (POP.anchor && POP.anchor.hasAttribute && POP.anchor.hasAttribute("aria-expanded")) POP.anchor.setAttribute("aria-expanded", "false");
        if (POP.onClose) POP.onClose();
        POP = { anchor: null, onAct: null, onClose: null };
    }
    $("pop").addEventListener("click", function (e) {
        e.stopPropagation();
        var b = e.target.closest("[data-act]");
        if (!b || !POP.onAct) return;
        var fn = POP.onAct;
        var keep = fn(b.dataset.act, b, e);
        if (keep !== true) closePop();
    });
    document.addEventListener("click", function (e) {
        if ($("pop").hidden) return;
        if (POP.anchor && POP.anchor.contains && POP.anchor.contains(e.target)) return;
        closePop();
    });
    window.addEventListener("resize", closePop);

    // version picker: the same choices as manage-dataset's — current,
    // previous, the dataset's tags — plus the version the link asked for
    // when it is none of those (a snapshot id, as Manage's provenance links
    // and its own "linked" row pass one). Picking one reopens the view on
    // that version, filters kept.
    var TAG_SVG =
        '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7.5 7.5m-1 0a1 1 0 1 0 2 0a1 1 0 1 0 -2 0" /><path d="M3 6v5.172a2 2 0 0 0 .586 1.414l7.71 7.71a2.41 2.41 0 0 0 3.408 0l5.592 -5.592a2.41 2.41 0 0 0 0 -3.408l-7.71 -7.71a2 2 0 0 0 -1.414 -.586h-5.172a3 3 0 0 0 -3 3z" /></svg>';
    var HISTORY_SVG =
        '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20.971 11.278a9 9 0 1 0 -8.313 9.698" /><path d="M12 7v5l1.5 1.5" /><path d="M21.121 20.121a3 3 0 1 0 -4.242 0c.418 .419 1.125 1.045 2.121 1.879c1.051 -.89 1.759 -1.516 2.121 -1.879z" /><path d="M19 18v.01" /></svg>';
    function isTag(v) {
        return TAGS.some(function (t) {
            return t.name === v;
        });
    }
    // Lowercase and italic for the two positions (the SQL's own words),
    // as Manage prints them; a tag or an id is shown as itself.
    function versionLabel(v) {
        if (!v) return "Current";
        if (v === "previous") return "Previous";
        return v;
    }
    function isVirtual(v) {
        return !v || v === "previous";
    }
    function renderVersion() {
        var b = $("ver-btn");
        // Nothing to choose between for a view, or anything else the
        // service gives no snapshot for, unless a link asked for one.
        b.hidden = !SNAPSHOT && !VERSION;
        $("ver-icon").innerHTML = isTag(VERSION) ? TAG_SVG : HISTORY_SVG;
        // "Version: Current", or an older version by its time (a tag by
        // its name): what a reader wants is when, not which id.
        var lbl = $("ver-name");
        lbl.textContent = VERSION && !isTag(VERSION) && SNAP_TS ? dayMon(SNAP_TS) + ", " + hm(new Date(SNAP_TS)) : versionLabel(VERSION);
        b.title = "Version: " + versionLabel(VERSION) + (SNAPSHOT ? " (snapshot " + SNAPSHOT + ")" : "") + ". Every read is pinned to this snapshot.";
    }
    function switchVersion(v) {
        if (v === VERSION) return;
        VERSION = v;
        RESULT_CACHE.clear();
        try {
            writeUrl();
        } catch (e) {
            var p = new URLSearchParams(window.location.search);
            if (v) p.set("version", v);
            else p.delete("version");
            history.replaceState(null, "", "?" + p.toString());
        }
        window.location.reload();
    }
    $("ver-btn").addEventListener("click", function (e) {
        e.stopPropagation();
        if (!$("pop").hidden && POP.anchor === $("ver-btn")) return closePop();
        var row = function (v, label, opts) {
            var on = v === VERSION;
            return (
                '<button class="m-i m-ver" data-act="ver" data-ver="' +
                esc(v) +
                '"' +
                (on ? ' aria-current="true"' : "") +
                '><span class="m-ver-icon">' +
                (opts.tag ? TAG_SVG : HISTORY_SVG) +
                '</span><span class="m-ver-name' +
                (opts.virtual ? " virtual" : "") +
                (opts.mono ? " mono" : "") +
                '">' +
                esc(label) +
                "</span>" +
                (opts.pill ? '<span class="m-pill">' + esc(opts.pill) + "</span>" : opts.sub ? '<span class="sub">' + esc(opts.sub) + "</span>" : "") +
                "</button>"
            );
        };
        var h = '<div class="m-h">Version</div>';
        h += row("", "current", { virtual: true, pill: "default" });
        if (HAS_PREVIOUS || VERSION === "previous") h += row("previous", "previous", { virtual: true });
        if (VERSION && VERSION !== "previous" && !isTag(VERSION)) h += row(VERSION, VERSION, { mono: true, pill: "linked" });
        TAGS.forEach(function (t) {
            h += row(t.name, t.name, { tag: true, sub: t.snapshotId ? fmtWhen(t.snapshotId) : "" });
        });
        openPop($("ver-btn"), h, function (act, el) {
            if (act === "ver") switchVersion(el.dataset.ver);
        });
        $("pop").style.minWidth = "240px";
    });

    // dataset picker
    // Grouped by collection (workspace.collection), each row the dataset's
    // own name. Order: recently explored, then this dataset's collection,
    // then your own workspaces, then the shared public data, then
    // Opteryx's own (benchmarks, coverage) -- alphabetical put
    // opteryx.benchmarks above public.security, which is what visitors
    // come for.
    var DS_LIST = null,
        DS_BY = {};
    var DS_RECENT_KEY = "opteryx_explore_recent_datasets";
    function recentDatasets() {
        try {
            var v = JSON.parse(localStorage.getItem(DS_RECENT_KEY) || "[]");
            return Array.isArray(v) ? v.slice(0, 5) : [];
        } catch (e) {
            return [];
        }
    }
    // Called once a dataset has opened.
    function recordRecentDataset(name) {
        if (!name || JOB) return;
        try {
            var v = recentDatasets().filter(function (n) {
                return n !== name;
            });
            v.unshift(name);
            localStorage.setItem(DS_RECENT_KEY, JSON.stringify(v.slice(0, 6)));
        } catch (e) {
            /* ignore */
        }
    }
    // The datasets this visitor can read, from the OData service document
    // (the dataset tree's source too): tables, views and their kin.
    var DS_LOADING = null;
    function loadDatasets() {
        if (DS_LIST) return Promise.resolve(DS_LIST);
        if (DS_LOADING) return DS_LOADING;
        DS_LOADING = fetch(ODATA_BASE + "/", { headers: authHeaders("application/json") })
            .then(function (r) {
                if (!r.ok) throw new Error("HTTP " + r.status);
                return r.json();
            })
            .then(function (body) {
                DS_LIST = (body.value || [])
                    .filter(function (it) {
                        if (!it || typeof it.name !== "string") return false;
                        var parts = it.name.split(".");
                        // information_schema is catalog metadata, not data to explore
                        if (parts.length < 3 || parts[1].toLowerCase() === "information_schema") return false;
                        return /^(table|view|materializedview|virtual)$/i.test(it.source || "table");
                    })
                    .map(function (it) {
                        return { name: it.name.toLowerCase(), kind: String(it.source || "table").replace("MaterializedView", "materialized view").toLowerCase() };
                    })
                    .sort(function (a, b) {
                        return a.name.localeCompare(b.name);
                    });
                DS_BY = {};
                DS_LIST.forEach(function (d) {
                    DS_BY[d.name] = d;
                });
                return DS_LIST;
            });
        DS_LOADING.catch(function () {
            DS_LOADING = null;
        });
        return DS_LOADING;
    }
    function dsCollection(name) {
        return name.split(".").slice(0, 2).join(".");
    }
    function dsRank(coll) {
        var ws = coll.split(".")[0];
        if (coll === dsCollection(DATASET || "")) return 0;
        if (ws === "public") return 2;
        if (ws === "opteryx") return 3;
        return 1;
    }
    function dsGroups(items) {
        var by = new Map();
        items.forEach(function (d) {
            var k = dsCollection(d.name);
            if (!by.has(k)) by.set(k, []);
            by.get(k).push(d);
        });
        return Array.from(by.keys())
            .sort(function (a, b) {
                return dsRank(a) - dsRank(b) || a.localeCompare(b);
            })
            .map(function (k) {
                return { key: k, items: by.get(k) };
            });
    }
    function dsRow(d, full) {
        // The glyphs Studio's dataset tree uses, one per kind.
        var ic = { view: "view", "materialized view": "materialized-view", virtual: "virtual" }[d.kind] || "table";
        var short = full ? d.name : d.name.split(".").slice(2).join(".");
        return '<button class="m-i mono" data-act="ds" data-ds="' + esc(d.name) + '"' + (d.name === DATASET ? ' aria-current="true"' : "") + ' title="' + esc(d.name + " · " + d.kind) + '"><i class="ds-ic ds-ic-' + ic + '" aria-hidden="true"></i><span class="ds-n">' + esc(short) + '</span><span class="x-sr"> (' + esc(d.kind) + ")</span></button>";
    }
    $("ds-btn").addEventListener("click", function (e) {
        e.stopPropagation();
        if (!$("pop").hidden && POP.anchor === $("ds-btn")) return closePop();
        var paint = function (filter) {
            var list = $("pop").querySelector("#ds-list");
            if (!list) return;
            if (!DS_LIST) {
                list.innerHTML = '<div class="m-note">Reading the datasets you can read…</div>';
                return;
            }
            var f = (filter || "").toLowerCase();
            var items = DS_LIST.filter(function (d) {
                return !f || d.name.indexOf(f) >= 0;
            });
            if (!items.length) {
                list.innerHTML = '<div class="m-note">No dataset matches.</div>';
                return;
            }
            var h = "",
                shown = 0;
            // Recent first while browsing (a search reads the groups alone,
            // so the first match Enter picks is the best one).
            var recent = f
                ? []
                : recentDatasets().filter(function (n) {
                      return n !== DATASET && DS_BY[n];
                  });
            if (recent.length)
                h +=
                    '<div class="m-h ds-g">Recent</div>' +
                    recent
                        .map(function (n) {
                            return dsRow(DS_BY[n], true);
                        })
                        .join("");
            dsGroups(items).forEach(function (g) {
                if (shown >= 200) return;
                h += '<div class="m-h ds-g">' + esc(g.key) + "</div>";
                g.items.slice(0, 200 - shown).forEach(function (d) {
                    h += dsRow(d, false);
                    shown++;
                });
            });
            if (items.length > shown) h += '<div class="m-note">Type to narrow ' + fmtN(items.length) + " datasets.</div>";
            list.innerHTML = h;
        };
        openPop(
            $("ds-btn"),
            '<input class="m-search" id="ds-search" placeholder="Find a dataset…" aria-label="Find a dataset"/><div id="ds-list"></div>',
            function (act, b) {
                if (act !== "ds") return;
                var p = new URLSearchParams();
                p.set("dataset", b.dataset.ds);
                ["dev", "debug"].forEach(function (flag) {
                    if (PARAMS.get(flag)) p.set(flag, PARAMS.get(flag));
                });
                window.location.href = "/studio/explore.html?" + p.toString();
            },
        );
        $("pop").style.minWidth = "360px";
        $("ds-search").addEventListener("input", function (ev) {
            paint(ev.target.value);
        });
        $("ds-search").addEventListener("keydown", function (ev) {
            if (ev.key === "Enter") {
                var first = $("pop").querySelector("[data-ds]");
                if (first) first.click();
            }
        });
        paint("");
        if (!DS_LIST)
            loadDatasets().then(
                function () {
                    paint($("ds-search") ? $("ds-search").value : "");
                },
                function () {
                    var list = $("pop").querySelector("#ds-list");
                    if (list) list.innerHTML = '<div class="m-note">Couldn’t read the list of datasets.</div>';
                },
            );
    });

    // time range and column
    function toLocalInput(ms, kind) {
        var s = new Date(ms).toISOString();
        return kind === "date" ? s.slice(0, 10) : s.slice(0, 16);
    }
    // Spans either side of a point in time, for "Around a time".
    var AROUND = [
        [MIN, "1 minute"],
        [5 * MIN, "5 minutes"],
        [15 * MIN, "15 minutes"],
        [HOUR, "1 hour"],
        [6 * HOUR, "6 hours"],
        [DAY, "1 day"],
        [7 * DAY, "7 days"],
    ];
    var AROUND_LAST = 5 * MIN;
    var RANGE_MODE = "between"; // the custom window's last form: between | around
    // The range dropdown: the presets first, then dates either end, then a
    // span around one time (the open row's, when the drawer shows one).
    function openRangePop() {
        var kind = TIME ? COL[TIME].kind : "timestamp";
        var type = kind === "date" ? "date" : "datetime-local";
        var to = kind === "date" ? S.to - DAY : S.to;
        var presets = presetList();
        if (TIME && (MAX_TS - MIN_TS) / DAY > 2000) presets.splice(presets.length - 1, 0, 1825);
        var at = DRAWER.row && TIME ? timeOf(DRAWER.row) : null;
        if (at === null) at = Math.round((S.from + S.to) / 2);
        var spans = AROUND.filter(function (x) {
            return kind !== "date" || x[0] >= DAY;
        });
        if (!spans.some((x) => x[0] === AROUND_LAST)) AROUND_LAST = spans[0][0];
        // Top to bottom: the time field (when there is a choice), the
        // presets, then a custom window -- start and end, or a time and a
        // span either side -- picked with a toggle.
        var h =
            '<div class="m-form rg-form rg-col"' +
            (TIMECOLS.length === 1 && TIME ? " hidden" : "") +
            '><label>Time field<select id="rg-col">' +
            TIMECOLS.map(function (c) {
                return "<option" + (c === TIME ? " selected" : "") + ">" + esc(c) + "</option>";
            }).join("") +
            '<option value=""' +
            (TIME ? "" : " selected") +
            '>(none)</option></select></label></div>';
        if (TIME) {
            var around = RANGE_MODE === "around";
            h +=
                (TIMECOLS.length > 1 ? '<div class="m-sep"></div>' : "") +
                presets
                    .map(function (d) {
                        var on = d === "all" ? S.all : !S.all && S.preset === d;
                        return '<button class="m-i rg-pre" data-act="preset" data-d="' + d + '" aria-current="' + on + '">' + presetLabel(d) + "</button>";
                    })
                    .join("") +
                '<div class="m-sep"></div><div class="m-form rg-form">' +
                '<div class="x-seg sm rg-mode" role="group" aria-label="Custom window"><button data-act="mode" data-m="between" aria-pressed="' +
                !around +
                '">Start and end</button><button data-act="mode" data-m="around" aria-pressed="' +
                around +
                '">Around a time</button></div>' +
                '<div class="rg-two" data-pane="between"' +
                (around ? " hidden" : "") +
                '><label>From<input type="' +
                type +
                '" id="rg-from" value="' +
                toLocalInput(S.from, kind) +
                '"/></label><label>To<input type="' +
                type +
                '" id="rg-to" value="' +
                toLocalInput(to, kind) +
                '"/></label></div>' +
                '<div class="rg-two" data-pane="around"' +
                (around ? "" : " hidden") +
                '><label>Time' +
                (DRAWER.row ? " (the open " + esc(NOUN.replace(/s$/, "")) + ")" : "") +
                '<input type="' +
                type +
                '" id="rg-at" value="' +
                toLocalInput(at, kind) +
                '"/></label><label>Either side<select id="rg-pm">' +
                spans
                    .map(function (x) {
                        return '<option value="' + x[0] + '"' + (x[0] === AROUND_LAST ? " selected" : "") + ">± " + x[1] + "</option>";
                    })
                    .join("") +
                '</select></label></div><div class="row"><span class="rg-utc">Times are in UTC</span><button class="x-btn sm primary" data-act="apply">Apply</button></div></div>';
        }
        var parse = function (v) {
            return Date.parse(v + (kind === "date" ? "T00:00:00Z" : v.length === 16 ? ":00Z" : "Z"));
        };
        openPop($("range-btn"), '<div class="rg-pop">' + h + "</div>", function (act, b) {
            if (act === "preset") {
                setPreset(b.dataset.d === "all" ? "all" : +b.dataset.d);
                return;
            }
            if (act === "mode") {
                RANGE_MODE = b.dataset.m;
                $("pop")
                    .querySelectorAll(".rg-mode button")
                    .forEach(function (x) {
                        x.setAttribute("aria-pressed", String(x === b));
                    });
                $("pop")
                    .querySelectorAll("[data-pane]")
                    .forEach(function (x) {
                        x.hidden = x.dataset.pane !== RANGE_MODE;
                    });
                return true;
            }
            if (act === "apply" && RANGE_MODE === "around") {
                var c = parse($("rg-at").value),
                    pm = +$("rg-pm").value;
                if (isNaN(c) || !pm) return true;
                AROUND_LAST = pm;
                setRange(c - pm, c + pm);
                return;
            }
            if (act !== "apply") return;
            if (!TIME) return;
            var f = parse($("rg-from").value),
                t = parse($("rg-to").value);
            if (isNaN(f) || isNaN(t)) return true;
            if (kind === "date") t += DAY;
            if (t <= f) return true;
            setRange(f, t);
        });
        // The time field applies as soon as it's picked.
        $("rg-col").addEventListener("change", function (e) {
            var col = e.target.value || null;
            if (col === TIME) return;
            closePop();
            TIME = col;
            S.sort = null;
            if (S.cols && TIME && S.cols.indexOf(TIME) < 0) S.cols = [TIME].concat(S.cols);
            defaultTime();
            renderLive();
            scheduleLive();
            viewChanged();
            LAST.hist = null;
            render();
        });
    }
    $("range-btn").addEventListener("click", function (e) {
        e.stopPropagation();
        openRangePop();
    });
    // Reset returns to the preset in use before the window went custom.
    $("range-reset").addEventListener("click", function () {
        setPreset(S.lastPreset || defaultPreset());
    });

    // + Add field
    $("add-field").addEventListener("click", function (e) {
        e.stopPropagation();
        var h =
            '<div class="m-h">Fields to show</div>' +
            FACETS.map(function (f) {
                var on = FIELDS.indexOf(f.col) >= 0;
                return '<label class="m-i mono"><input type="checkbox" data-field="' + esc(f.col) + '"' + (on ? " checked" : "") + "/>" + esc(f.col) + '<span class="sub">' + (f.kind === "values" ? plural(f.distinct || 0, "value") : f.kind) + "</span></label>";
            }).join("") +
            '<div class="m-sep"></div><button class="m-i" data-act="reset">Back to the defaults</button>';
        openPop(
            $("add-field"),
            h,
            function (act) {
                if (act === "reset") {
                    try {
                        localStorage.removeItem(fieldsKey());
                    } catch (er) {
                        /* ignore */
                    }
                    loadFields();
                    renderFacetsShell();
                    render();
                }
            },
            { noFocus: false },
        );
    });
    function onFieldToggle(e) {
        var c = e.target.dataset.field;
        if (!c) return;
        if (e.target.checked && FIELDS.indexOf(c) < 0) FIELDS.push(c);
        if (!e.target.checked)
            FIELDS = FIELDS.filter(function (x) {
                return x !== c;
            });
        sortFields();
        saveFields();
        renderFacetsShell();
        var f = facetOf(c);
        if (e.target.checked && f) runFacet(f, gen, countPlan());
        renderToolbar();
    }
    $("pop").addEventListener("change", function (e) {
        if (e.target.dataset.col2 !== undefined) onColToggle(e);
        else if (e.target.dataset.field !== undefined) onFieldToggle(e);
    });

    // Columns: show, hide and drag to reorder
    function colsPopHtml() {
        var vis = visibleCols();
        var hidden = COLS.filter(function (c) {
            return c.kind !== "other" && vis.indexOf(c.name) < 0;
        }).map(function (c) {
            return c.name;
        });
        return (
            '<div class="m-h">Columns · drag to reorder</div>' +
            vis
                .map(function (c) {
                    return '<label class="m-i mono drag" draggable="true" data-colname="' + esc(c) + '"><input type="checkbox" data-col2="' + esc(c) + '" checked/>' + esc(c) + '<span class="grip" aria-hidden="true">⋮⋮</span></label>';
                })
                .join("") +
            (hidden.length ? '<div class="m-sep"></div>' : "") +
            hidden
                .map(function (c) {
                    return '<label class="m-i mono" data-colname="' + esc(c) + '"><input type="checkbox" data-col2="' + esc(c) + '"/>' + esc(c) + "</label>";
                })
                .join("") +
            '<div class="m-sep"></div><button class="m-i" data-act="cols-reset">Back to the defaults</button>'
        );
    }
    function onColToggle(e) {
        var c = e.target.dataset.col2;
        var vis = visibleCols().slice();
        if (e.target.checked && vis.indexOf(c) < 0) vis.push(c);
        if (!e.target.checked) vis = vis.filter((x) => x !== c);
        if (!vis.length) return;
        S.cols = vis;
        refreshCols();
    }
    // True when the rows on screen were read without a column the grid now shows.
    function missingVisibleCols() {
        var r = LAST.rows && LAST.rows[0];
        if (!r || !PARTIAL.has(r)) return false;
        return visibleCols().some(function (c) {
            return !(c in r);
        });
    }
    function refreshCols() {
        if (missingVisibleCols()) {
            // Read the rows again with this column in the first step; the
            // full read behind it is already cached by its URL.
            $("rows").classList.add("is-loading");
            loadRows(gen, LAST.rows.length);
        } else {
            renderRows(false);
        }
        renderToolbar();
        writeUrl();
        $("pop").innerHTML = colsPopHtml();
    }
    $("cols-btn").addEventListener("click", function (e) {
        e.stopPropagation();
        openPop(
            $("cols-btn"),
            colsPopHtml(),
            function (act) {
                if (act === "cols-reset") {
                    S.cols = null;
                    refreshCols();
                    return true;
                }
            },
            { alignRight: true, noFocus: true },
        );
    });
    (function wireDrag() {
        var src = null;
        var p = $("pop");
        p.addEventListener("dragstart", function (e) {
            var el = e.target.closest("[draggable][data-colname]");
            if (!el) return;
            src = el.dataset.colname;
            e.dataTransfer.effectAllowed = "move";
            try {
                e.dataTransfer.setData("text/plain", src);
            } catch (er) {
                /* ignore */
            }
        });
        p.addEventListener("dragover", function (e) {
            var el = e.target.closest("[draggable][data-colname]");
            if (!src || !el) return;
            e.preventDefault();
            Array.prototype.forEach.call(p.querySelectorAll(".over"), (x) => x.classList.remove("over"));
            el.classList.add("over");
        });
        p.addEventListener("drop", function (e) {
            var el = e.target.closest("[draggable][data-colname]");
            if (!src || !el) return;
            e.preventDefault();
            var vis = visibleCols().filter((x) => x !== src);
            vis.splice(vis.indexOf(el.dataset.colname), 0, src);
            S.cols = vis;
            src = null;
            refreshCols();
        });
        p.addEventListener("dragend", function () {
            src = null;
        });
    })();

    // Download: the current view, up to DOWNLOAD_CAP rows
    function csvCell(v) {
        if (v === null || v === undefined) return "";
        if (typeof v === "object") v = JSON.stringify(v);
        var s = String(v);
        return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    }
    function saveBlob(text, type, ext) {
        var a = document.createElement("a");
        a.href = URL.createObjectURL(new Blob([text], { type: type }));
        a.download = DATASET + "." + ext;
        document.body.appendChild(a);
        a.click();
        setTimeout(function () {
            URL.revokeObjectURL(a.href);
            a.remove();
        }, 1000);
    }
    $("download-btn").addEventListener("click", function (e) {
        e.stopPropagation();
        var n = COUNT === null ? DOWNLOAD_CAP : Math.min(COUNT, DOWNLOAD_CAP);
        openPop(
            $("download-btn"),
            '<div class="m-h">This view</div><button class="m-i" data-act="csv">CSV<span class="sub">' +
                fmtN(n) +
                ' rows</span></button><button class="m-i" data-act="json">JSON<span class="sub">' +
                fmtN(n) +
                ' rows</span></button><button class="m-i" data-act="parquet">Parquet…<span class="sub">via Open as SQL</span></button><div class="m-note">Downloads stop at ' +
                fmtN(DOWNLOAD_CAP) +
                " rows" +
                (COUNT !== null && COUNT > DOWNLOAD_CAP ? " (this view has " + fmtN(COUNT) + ")" : "") +
                ". For more, or for Parquet, open the view as SQL and export from Studio.</div>",
            function (act) {
                if (act === "parquet") return showSql(rowsSql(DOWNLOAD_CAP), "Open as SQL to export");
                var s = sortSpec();
                var q = USE_ODATA
                    ? runOData({ $filter: odFilter(), $orderby: s ? s.col + " " + s.dir : null, $top: String(DOWNLOAD_CAP) }).then(function (r) {
                          return stripMeta(r.rows);
                      })
                    : runQuery(rowsSql(DOWNLOAD_CAP)).then(function (r) {
                          return r.rows;
                      });
                q.then(function (rows) {
                    if (act === "json") return saveBlob(JSON.stringify(rows, null, 2), "application/json", "json");
                    var cols = COLS.map((c) => c.name);
                    var out = [cols.map(csvCell).join(",")];
                    rows.forEach(function (r) {
                        out.push(
                            cols
                                .map(function (c) {
                                    return csvCell(r[c]);
                                })
                                .join(","),
                        );
                    });
                    saveBlob(out.join("\n"), "text/csv", "csv");
                }, showBanner);
            },
            { alignRight: true },
        );
    });

    $("copy-link").addEventListener("click", function () {
        writeUrl();
        copyText(window.location.href, $("copy-link"), "Link copied");
    });

    // ---- Open as SQL, and the query list ------------------------------------------------
    function openInEditor(sql) {
        try {
            sessionStorage.setItem("opteryx_editor_handoff", sql);
        } catch (e) {
            /* storage blocked: Studio opens on its last query instead */
        }
        var p = new URLSearchParams();
        ["dev", "debug"].forEach(function (flag) {
            if (PARAMS.get(flag)) p.set(flag, PARAMS.get(flag));
        });
        var qs = p.toString();
        window.location.href = "/studio/" + (qs ? "?" + qs : "");
    }
    var PENDING_SQL = null;
    var MODAL_OPENER = null;
    function showModal(html) {
        MODAL_OPENER = document.activeElement;
        $("modal").innerHTML = html;
        $("scrim").classList.add("on");
        var f = $("modal").querySelector("[data-go],[data-close]");
        if (f) f.focus();
    }
    function hideModal() {
        if (!$("scrim").classList.contains("on")) return false;
        $("scrim").classList.remove("on");
        if (MODAL_OPENER && MODAL_OPENER.focus) MODAL_OPENER.focus();
        return true;
    }
    function showSql(sql, title) {
        if (JOB) return;
        PENDING_SQL = sql;
        showModal(
            "<h3>" +
                esc(title || "Open as SQL") +
                '</h3><p>This goes into the Studio editor; it does not run until you run it. Running it there adds an ordinary history item. Exploring here adds none.</p><pre class="sql">' +
                hl(sql) +
                '</pre><div class="foot"><button class="x-btn" data-close="1">Cancel</button><button class="x-btn primary" data-go="1">Open in Studio</button></div>',
        );
    }
    $("scrim").addEventListener("click", function (e) {
        var t = e.target;
        if (t === $("scrim") || t.dataset.close) hideModal();
        if (t.dataset.go && PENDING_SQL) openInEditor(PENDING_SQL);
        if (t.dataset.qcopy !== undefined) copyText(LIST_Q[+t.dataset.qcopy].sql, t);
        if (t.dataset.qopen !== undefined) openInEditor(LIST_Q[+t.dataset.qopen].sql);
    });
    $("open-sql").addEventListener("click", function () {
        if (!REF) return;
        showSql(rowsSql(LAST.rows ? Math.max(PAGE, LAST.rows.length) : PAGE));
    });
    var LIST_Q = [];
    $("sql-btn").addEventListener("click", function () {
        LIST_Q = allQueries();
        showModal(
            "<h3>SQL for this view (" +
                LIST_Q.length +
                " queries)</h3><p>Each field applies every filter except its own, so each needs its own WHERE and they cannot share one query. " +
                (USE_ODATA ? "They run as OData reads of the dataset, all at once, and are shown here as the SQL that returns the same rows. " : "") +
                "They are billed like any query: at least 10 MB for each dataset a query reads. Views you have already seen during this visit are not run again.</p>" +
                LIST_Q.map(function (q, i) {
                    return '<div class="q"><div class="q-h">' + esc(q.label) + '<span class="x-spacer"></span><button class="x-link" data-qcopy="' + i + '">Copy</button><button class="x-link" data-qopen="' + i + '">Open as SQL</button></div><pre class="sql">' + hl(q.sql) + "</pre></div>";
                }).join("") +
                '<div class="foot"><button class="x-btn primary" data-close="1">Close</button></div>',
        );
    });

    // ---- keyboard ------------------------------------------------------------------------
    function showKeys() {
        var k = [
            ["/", "Search or filter"],
            ["Esc", "Close the drawer, a menu or the search"],
            ["j  ↓", "Next row"],
            ["k  ↑", "Previous row"],
            ["Enter", "Open the selected row"],
            ["[  ]", "Previous / next time window"],
            ["?", "This list"],
        ];
        showModal(
            '<h3>Keyboard shortcuts</h3><table class="keys">' +
                k
                    .map(function (x) {
                        return (
                            "<tr><td>" +
                            x[0]
                                .split("  ")
                                .map(function (y) {
                                    return "<kbd>" + esc(y) + "</kbd>";
                                })
                                .join(" ") +
                            "</td><td>" +
                            esc(x[1]) +
                            "</td></tr>"
                        );
                    })
                    .join("") +
                '</table><div class="foot"><button class="x-btn primary" data-close="1">Close</button></div>',
        );
    }
    function typing(el) {
        return el && (el.tagName === "INPUT" || el.tagName === "SELECT" || el.tagName === "TEXTAREA" || el.isContentEditable);
    }
    function shiftWindow(d) {
        if (!TIME || S.all) return;
        var w = S.to - S.from;
        S.from += d * w;
        S.to += d * w;
        S.preset = null;
        viewChanged();
        render();
    }
    document.addEventListener("keydown", function (e) {
        if (e.key === "Escape") {
            if (!$("pop").hidden) return closePop();
            if (hideModal()) return;
            if (DRAWER.row) return closeDrawer();
            if ($("app").classList.contains("show-fields")) return toggleFields(false);
            if (typing(document.activeElement)) document.activeElement.blur();
            return;
        }
        if (typing(document.activeElement) || e.metaKey || e.ctrlKey || e.altKey) return;
        if ($("scrim").classList.contains("on")) return;
        if (document.activeElement === $("hist-svg") && (e.key === "ArrowLeft" || e.key === "ArrowRight" || e.key === "Enter")) return;
        var rows = LAST.rows || [];
        if (e.key === "/") {
            e.preventDefault();
            $("q").focus();
        } else if (e.key === "?") {
            e.preventDefault();
            showKeys();
        } else if ((e.key === "j" || e.key === "ArrowDown") && rows.length) {
            e.preventDefault();
            if (DRAWER.row && DRAWER.idx >= 0) return moveDrawer(1);
            selectRow(Math.min(rows.length - 1, S.cur + 1), true);
        } else if ((e.key === "k" || e.key === "ArrowUp") && rows.length) {
            e.preventDefault();
            if (DRAWER.row && DRAWER.idx >= 0) return moveDrawer(-1);
            selectRow(Math.max(0, S.cur - 1), true);
        } else if (e.key === "Enter" && S.cur >= 0 && rows[S.cur] && !(e.target.closest && e.target.closest("button,a,summary"))) {
            e.preventDefault();
            openDrawerAt(S.cur);
        } else if (e.key === "[") shiftWindow(-1);
        else if (e.key === "]") shiftWindow(1);
    });

    // ---- small screens: Fields as an overlay ------------------------------------------------
    function toggleFields(on) {
        $("app").classList.toggle("show-fields", on);
        $("fields-btn").setAttribute("aria-expanded", String(on));
        if (on) $("fields-close").focus();
        else $("fields-btn").focus();
    }
    $("fields-btn").addEventListener("click", function (e) {
        e.stopPropagation();
        toggleFields(!$("app").classList.contains("show-fields"));
    });
    $("fields-close").addEventListener("click", function () {
        toggleFields(false);
    });
    function renderFieldsBtn() {
        var n = FILT.length;
        $("fields-btn").textContent = "Fields" + (n ? " (" + n + ")" : "");
    }

    var resizeTimer;
    window.addEventListener("resize", function () {
        clearTimeout(resizeTimer);
        resizeTimer = setTimeout(function () {
            if (TIME && LAST.hist) renderHist();
            updateVisible();
        }, 120);
    });
    if (window.OpteryxReturnTo) window.OpteryxReturnTo.bindClose("close-btn");
    ["crumb-studio", "mark-link"].forEach(function (id) {
        $(id).addEventListener("click", function (e) {
            if (window.OpteryxReturnTo) {
                e.preventDefault();
                window.OpteryxReturnTo.closeToStudio();
            }
        });
    });

    // ---- the gallery: Explore with no dataset named ----------------------------
    // The shared collections, described, with the dataset to start from
    // first; then whatever else this visitor can read (their own
    // workspaces, signed in), then Opteryx's own. A link is all a card is:
    // explore.html?dataset=…, so it can be shared or opened in a new tab.
    var GALLERY = {
        "public.security": { title: "Security", blurb: "Vulnerabilities from NVD, the CISA list of known exploited ones, exploit likelihood (EPSS), GitHub advisories, and the CWE, CAPEC and ATT&CK catalogues.", start: ["nvd_vulnerabilities", "cisa_kev", "epss", "ghsa_advisories"] },
        "public.geopolitics": { title: "Geopolitics", blurb: "World events reported in the news, from GDELT, with countries and their borders.", start: ["gdelt_events", "countries"] },
        "public.astronomy": { title: "Astronomy", blurb: "Planets, moons and their orbits, exoplanets, and stars from the Hipparcos catalogue.", start: ["exoplanets", "stars", "planets"] },
        "public.sports": { title: "Sports", blurb: "Cricket matches with batting, bowling and over-by-over figures, and NFL games with weekly player and team stats.", start: ["cricket_matches", "nfl_games"] },
        "public.sales": { title: "Sales", blurb: "A small set of example orders and sales.", start: ["orders", "sales"] },
        "opteryx.benchmarks": { title: "Opteryx benchmarks", blurb: "The engine's own benchmark runs and their telemetry.", start: ["benchmark_runs"] },
        "opteryx.coverage": { title: "Opteryx test coverage", blurb: "The engine's test coverage, by file.", start: [] },
    };
    var GALLERY_ORDER = Object.keys(GALLERY);
    var GAL_MORE = {};
    function galleryHref(name) {
        var p = new URLSearchParams();
        p.set("dataset", name);
        ["dev", "debug"].forEach(function (flag) {
            if (PARAMS.get(flag)) p.set(flag, PARAMS.get(flag));
        });
        return "/studio/explore.html?" + p.toString();
    }
    function galleryLink(d, full) {
        var ic = { view: "view", "materialized view": "materialized-view", virtual: "virtual" }[d.kind] || "table";
        var name = full ? d.name : d.name.split(".").slice(2).join(".");
        return '<a class="g-ds" href="' + esc(galleryHref(d.name)) + '" title="' + esc(d.name + " · " + d.kind) + '"><i class="ds-ic ds-ic-' + ic + '" aria-hidden="true"></i><span>' + esc(name) + '</span><span class="x-sr"> (' + esc(d.kind) + ")</span></a>";
    }
    function renderGallery(filter) {
        var el = $("gallery");
        var f = (filter || "").trim().toLowerCase();
        var head =
            '<div class="g-head"><h1 id="gal-h">Explore a dataset</h1><p>Filter, chart and compare any table, with no SQL to write' +
            (token() ? "." : ", and nothing to sign up for.") +
            '</p><input class="g-search" id="gal-search" type="search" placeholder="Find a dataset…" aria-label="Find a dataset" value="' +
            esc(filter || "") +
            '"/></div>';
        if (!DS_LIST) {
            el.innerHTML = head + '<div class="g-note">Reading the datasets you can read…</div>';
            return;
        }
        var items = DS_LIST.filter(function (d) {
            return !f || d.name.indexOf(f) >= 0;
        });
        var h = head;
        var recent = f
            ? []
            : recentDatasets().filter(function (n) {
                  return DS_BY[n];
              });
        if (recent.length)
            h +=
                '<div class="g-recent"><span class="g-lbl">Recent</span>' +
                recent
                    .map(function (n) {
                        return galleryLink(DS_BY[n], true);
                    })
                    .join("") +
                "</div>";
        var groups = dsGroups(items).sort(function (a, b) {
            // the described collections in their order, then the rest as
            // the picker orders them (your own before Opteryx's)
            var ia = GALLERY_ORDER.indexOf(a.key),
                ib = GALLERY_ORDER.indexOf(b.key);
            var ra = ia >= 0 ? (a.key.indexOf("opteryx.") === 0 ? 2 : 1) : dsRank(a.key) === 3 ? 2 : 0,
                rb = ib >= 0 ? (b.key.indexOf("opteryx.") === 0 ? 2 : 1) : dsRank(b.key) === 3 ? 2 : 0;
            return ra - rb || (ia >= 0 && ib >= 0 ? ia - ib : a.key.localeCompare(b.key));
        });
        if (!groups.length) h += '<div class="g-note">No dataset matches “' + esc(filter) + "”.</div>";
        h += '<div class="g-grid">';
        groups.forEach(function (g) {
            var meta = GALLERY[g.key] || { title: g.key, blurb: "", start: [] };
            var start = meta.start || [];
            var ds = g.items.slice().sort(function (a, b) {
                var sa = start.indexOf(a.name.split(".").slice(2).join(".")),
                    sb = start.indexOf(b.name.split(".").slice(2).join("."));
                return (sa < 0 ? 99 : sa) - (sb < 0 ? 99 : sb) || a.name.localeCompare(b.name);
            });
            var cap = f || GAL_MORE[g.key] ? ds.length : 4;
            h +=
                '<section class="g-card"><h2>' +
                esc(meta.title) +
                '</h2><div class="g-path">' +
                esc(g.key) +
                "</div>" +
                (meta.blurb ? "<p>" + esc(meta.blurb) + "</p>" : "") +
                '<div class="g-list">' +
                ds
                    .slice(0, cap)
                    .map(function (d) {
                        return galleryLink(d, false);
                    })
                    .join("") +
                "</div>" +
                (ds.length > cap ? '<button class="x-link g-more" data-gmore="' + esc(g.key) + '">' + plural(ds.length - cap, "more dataset") + "</button>" : "") +
                "</section>";
        });
        el.innerHTML = h + "</div>";
    }
    function openGallery() {
        $("app").classList.add("is-gallery");
        $("gallery").hidden = false;
        $("ds-name").textContent = "Choose a dataset";
        document.title = "Explore — Opteryx";
        renderGallery("");
        loadDatasets().then(
            function () {
                renderGallery($("gal-search") ? $("gal-search").value : "");
            },
            function () {
                $("gallery").querySelector(".g-note").textContent = "Couldn’t read the list of datasets. Try reloading the page.";
            },
        );
        $("gallery").addEventListener("input", function (e) {
            if (e.target.id !== "gal-search") return;
            var at = e.target.selectionStart;
            renderGallery(e.target.value);
            var n = $("gal-search");
            n.focus();
            n.setSelectionRange(at, at);
        });
        $("gallery").addEventListener("keydown", function (e) {
            if (e.target.id === "gal-search" && e.key === "Enter") {
                var first = $("gallery").querySelector(".g-grid .g-ds");
                if (first) window.location.href = first.href;
            }
        });
        $("gallery").addEventListener("click", function (e) {
            var m = e.target.closest("[data-gmore]");
            if (!m) return;
            GAL_MORE[m.dataset.gmore] = true;
            renderGallery($("gal-search").value);
        });
    }

    function showState(title, detail) {
        $("rows").innerHTML = '<div class="x-state"><h3>' + esc(title) + "</h3>" + (detail ? "<p>" + esc(detail) + "</p>" : "") + "</div>";
    }

    // ------------------------------------------------------------------
    // Boot
    // ------------------------------------------------------------------
    async function boot() {
        if (!JOB && (!WS || !COLL || !NAME)) {
            openGallery();
            return;
        }
        if (JOB) {
            // Nothing here writes SQL: the buttons that would are not offered.
            $("open-sql").style.display = "none";
            $("sql-btn").style.display = "none";
        } else REF_BASE = [WS, COLL].concat(NAME.split(".")).map(qi).join(".");
        setRef();
        var title = JOB ? "Results " + JOB : DATASET;
        $("ds-name").textContent = title;
        document.title = title + " — Explore — Opteryx";
        showState(JOB ? "Reading the results" : "Reading the dataset", "Its columns and statistics, then a sample of rows for anything those don't cover (once per snapshot).");
        await window.opteryxSessionReady;
        try {
            try {
                await fetchMetadata();
                USE_ODATA = true;
            } catch (err) {
                if (JOB || err.status === 404 || err.signIn) throw err;
                await columnsFromQuery();
            }
            // Pinned from here on: every read names the resolved snapshot.
            setRef();
            renderVersion();
            COL = {};
            COLS.forEach(function (c) {
                COL[c.name] = c;
            });
            if (window.OpteryxReturnTo) window.OpteryxReturnTo.clear();
            var raw = await loadProfile();
            decide(raw);
            recordRecentDataset(DATASET);
            loadFields();
            readUrl();
            renderSnapshot();
            renderAbout();
            startLive();
            renderHistShell();
            render();
        } catch (err) {
            if (err.signIn) {
                showState("Sign in to explore " + DATASET, errText(err));
                $("rows").querySelector(".x-state").insertAdjacentHTML("beforeend", '<div class="acts"><button class="x-btn primary" data-signin>Sign in</button></div>');
            } else {
                showState("Couldn't open " + DATASET, errText(err));
                if (err.noVersion) $("rows").querySelector(".x-state").insertAdjacentHTML("beforeend", '<div class="acts"><button class="x-btn primary" data-version-current>Explore current</button></div>');
            }
            renderVersion();
        }
    }
    $("rows").addEventListener("click", function (e) {
        if (e.target.closest && e.target.closest("[data-signin]")) toLogin();
        if (e.target.closest && e.target.closest("[data-version-current]")) switchVersion("");
    });
    boot();
})();
