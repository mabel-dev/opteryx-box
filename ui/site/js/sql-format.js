/* sql-format.js — pretty-print and syntax-highlight a SQL string.
 *
 * Shared by manage-dataset.html's Definition panel and sql_ide.js's dataset
 * Details panel, which are two places showing the same thing: the SQL behind
 * a view. They had drifted to one formatted-and-highlighted copy and one
 * escaped-plain-text copy, which is how the same query ends up looking like
 * two different objects.
 *
 * Both passes work off ONE tokenizer rather than regexes over raw text. The
 * whole difficulty here is that a keyword inside a string literal is not a
 * keyword, and find-and-replace cannot tell the difference — `WHERE note =
 * 'select from'` is the case that breaks every shortcut.
 *
 * Deliberately NOT a full SQL formatter. It breaks before top-level clauses,
 * puts each select-list item on its own line, and breaks AND/OR in a
 * predicate. It does not reflow subqueries, align on tokens, or re-case
 * keywords: this renders SQL somebody else wrote, into a read-only panel, and
 * rewriting it into something they did not write is a bad trade.
 *
 * No dependencies, no module system — loaded with a plain <script> like every
 * other file here, and hangs one global off window.
 */
(function (global) {
    "use strict";

    /* Purple in the editor: the statement's shape. */
    var KEYWORDS = new Set(
        (
            "SELECT FROM WHERE GROUP BY HAVING ORDER LIMIT OFFSET WITH AS " +
            "DISTINCT CASE WHEN THEN ELSE END CREATE MATERIALIZED VIEW " +
            "TABLE INSERT INTO VALUES UPDATE SET DELETE UNION EXCEPT " +
            "INTERSECT ALL USING OVER PARTITION ASC DESC"
        ).split(" "),
    );

    /* Teal in the editor: things that combine or compare. */
    var OPERATORS = new Set(
        (
            "AND OR NOT IN LIKE ILIKE RLIKE BETWEEN IS NULL EXISTS JOIN " +
            "INNER LEFT RIGHT FULL OUTER CROSS ON ANY SOME"
        ).split(" "),
    );

    /* Clauses that start a new line, at bracket depth 0 only — breaking
       inside a subquery or a function call makes the shape harder to see,
       not easier. */
    var BREAK_BEFORE = new Set(
        (
            "FROM WHERE GROUP HAVING ORDER LIMIT OFFSET UNION EXCEPT " +
            "INTERSECT JOIN INNER LEFT RIGHT FULL CROSS"
        ).split(" "),
    );

    /* "INNER JOIN" is one clause, not two: breaking before JOIN as well as
       before its modifier strands the word INNER on a line of its own. */
    var JOIN_MODIFIERS = new Set("INNER LEFT RIGHT FULL CROSS OUTER".split(" "));

    /* Clauses whose comma-separated items each get a line. GROUP BY and
       ORDER BY are excluded on purpose — their lists are short, and one
       column per line makes them look more substantial than they are. */
    var LIST_CLAUSES = new Set(["SELECT"]);

    /* Clauses where AND/OR starts a new (indented) line. A predicate is the
       one place where the operators carry as much meaning as the operands. */
    var PREDICATE_CLAUSES = new Set(["WHERE", "HAVING", "ON"]);

    var INDENT = "    ";

    function tokenize(sql) {
        var tokens = [];
        var src = String(sql == null ? "" : sql);
        var i = 0;
        while (i < src.length) {
            var ch = src[i];
            if (ch === "-" && src[i + 1] === "-") {
                var lc = src.indexOf("\n", i);
                if (lc === -1) lc = src.length;
                tokens.push({ t: "com", v: src.slice(i, lc) });
                i = lc;
                continue;
            }
            if (ch === "/" && src[i + 1] === "*") {
                var bc = src.indexOf("*/", i + 2);
                bc = bc === -1 ? src.length : bc + 2;
                tokens.push({ t: "com", v: src.slice(i, bc) });
                i = bc;
                continue;
            }
            // Quoted: '' is a literal, "" is a quoted identifier. Doubling
            // the quote escapes it in both.
            if (ch === "'" || ch === '"') {
                var j = i + 1;
                while (j < src.length) {
                    if (src[j] === ch) {
                        if (src[j + 1] === ch) {
                            j += 2;
                            continue;
                        }
                        j += 1;
                        break;
                    }
                    j += 1;
                }
                tokens.push({ t: ch === "'" ? "str" : "id", v: src.slice(i, j) });
                i = j;
                continue;
            }
            if (/\s/.test(ch)) {
                var w = i;
                while (w < src.length && /\s/.test(src[w])) w += 1;
                tokens.push({ t: "ws", v: src.slice(i, w) });
                i = w;
                continue;
            }
            if (/[0-9]/.test(ch)) {
                var n = i;
                while (n < src.length && /[0-9._]/.test(src[n])) n += 1;
                tokens.push({ t: "num", v: src.slice(i, n) });
                i = n;
                continue;
            }
            if (/[A-Za-z_]/.test(ch)) {
                var k = i;
                while (k < src.length && /[A-Za-z0-9_.$]/.test(src[k])) k += 1;
                tokens.push({ t: "word", v: src.slice(i, k) });
                i = k;
                continue;
            }
            tokens.push({ t: "punct", v: ch });
            i += 1;
        }
        return tokens;
    }

    function format(sql) {
        var tokens = tokenize(sql);
        var out = "";
        var depth = 0;
        var atLineStart = true;
        var lastWord = "";
        var clause = "";

        function newline(indent) {
            out = out.replace(/[ ]+$/, "") + "\n" + (indent ? INDENT : "");
            atLineStart = true;
        }

        for (var i = 0; i < tokens.length; i++) {
            var tok = tokens[i];

            if (tok.t === "punct") {
                if (tok.v === "(") depth += 1;
                if (tok.v === ")") depth = Math.max(0, depth - 1);
                // One select-list item per line. Depth 0 only, so a function's
                // own arguments stay on the line with it.
                if (tok.v === "," && depth === 0 && LIST_CLAUSES.has(clause)) {
                    out += ",";
                    newline(true);
                    continue;
                }
            }

            if (tok.t === "ws") {
                // Collapse runs of whitespace. A newline the author put in
                // survives as a break; anything else becomes one space.
                if (atLineStart) continue;
                if (tok.v.indexOf("\n") > -1) {
                    newline(false);
                } else {
                    out += " ";
                }
                continue;
            }

            if (tok.t === "word") {
                var up = tok.v.toUpperCase();
                var continuesJoin =
                    up === "JOIN" && JOIN_MODIFIERS.has(lastWord);

                if (
                    depth === 0 &&
                    BREAK_BEFORE.has(up) &&
                    !continuesJoin &&
                    out.length &&
                    !atLineStart
                ) {
                    newline(false);
                } else if (
                    depth === 0 &&
                    (up === "AND" || up === "OR") &&
                    PREDICATE_CLAUSES.has(clause) &&
                    !atLineStart
                ) {
                    newline(true);
                }

                // Track the clause we're inside, so the two rules above know
                // whether a comma splits a list and whether AND starts a line.
                if (BREAK_BEFORE.has(up) || up === "SELECT" || up === "ON") {
                    clause = up === "BY" ? clause : up;
                }
                lastWord = up;

                out += tok.v;
                atLineStart = false;

                // The first select-list item goes on its own line too, so the
                // list reads as a list rather than as one item beside SELECT.
                if (up === "SELECT" && depth === 0) {
                    var next = tokens[i + 1];
                    var after = next && next.t === "ws" ? tokens[i + 2] : next;
                    // Not for `SELECT *` or a single bare column — a line of
                    // its own overstates it.
                    if (after && !(after.t === "punct" && after.v === "*")) {
                        newline(true);
                        if (next && next.t === "ws") i += 1;
                    }
                }
                continue;
            }

            out += tok.v;
            atLineStart = false;
        }
        return out.trim();
    }

    function escapeHtml(value) {
        return String(value)
            .replace(/&/g, "&amp;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;")
            .replace(/"/g, "&quot;");
    }

    function classFor(tok, index, all) {
        if (tok.t === "str") return "sql-str";
        if (tok.t === "com") return "sql-com";
        if (tok.t === "num") return "sql-num";
        if (tok.t !== "word") return null;
        var up = tok.v.toUpperCase();
        if (KEYWORDS.has(up)) return "sql-kw";
        if (OPERATORS.has(up)) return "sql-op";
        // A name immediately followed by "(" is being called, not referenced.
        var n = index + 1;
        while (all[n] && all[n].t === "ws") n += 1;
        if (all[n] && all[n].v === "(") return "sql-fn";
        return null;
    }

    /** Highlighted HTML. Every token is escaped, so this is safe to assign
     *  to innerHTML even though the SQL came from a service. */
    function highlightHtml(sql) {
        var all = tokenize(sql);
        return all
            .map(function (tok, i) {
                var cls = classFor(tok, i, all);
                var text = escapeHtml(tok.v);
                return cls ? '<span class="' + cls + '">' + text + "</span>" : text;
            })
            .join("");
    }

    /** Format then highlight — what both callers actually want. */
    function prettyHtml(sql) {
        return highlightHtml(format(sql));
    }

    /* ---- @variables -------------------------------------------------------
     *
     * `@name` is a SET variable. A view can reference one (typically as
     * `COALESCE(@ip, <default>)`), and a SELECT over that view gives no hint
     * the knob exists. variableDeclarations() writes a `SET @name TO ...;`
     * for each one, typed when the SQL says what the type is, so a query
     * written over the view starts with its knobs.
     */

    /** `@ ip` -> `@ip`. Older formatter passes split the sigil from the name
     *  (the postgresql dialect has no idea what `@ip` is), and some view
     *  definitions were saved that way. Token-based, so `'@ x'` in a string
     *  literal is left alone. */
    function joinVariables(sql) {
        var tokens = tokenize(sql);
        var out = "";
        for (var i = 0; i < tokens.length; i++) {
            var tok = tokens[i];
            out += tok.v;
            if (
                tok.t === "punct" &&
                tok.v === "@" &&
                tokens[i + 1] &&
                tokens[i + 1].t === "ws" &&
                tokens[i + 1].v.indexOf("\n") === -1 &&
                tokens[i + 2] &&
                tokens[i + 2].t === "word"
            ) {
                i += 1; // drop the whitespace
            }
        }
        return out;
    }

    /* Types whose conventional spelling isn't all-caps. Everything else is
       upper-cased, the way the editor's formatter writes types. */
    var TYPE_SPELLING = { IPV4: "IPv4", IPV6: "IPv6" };

    function significant(tokens) {
        return tokens.filter(function (tok) {
            return tok.t !== "ws" && tok.t !== "com";
        });
    }

    function isPunct(tok, v) {
        return !!tok && tok.t === "punct" && tok.v === v;
    }

    function isWord(tok, v) {
        return !!tok && tok.t === "word" && (!v || tok.v.toUpperCase() === v);
    }

    /* A type name at sig[j], with its parenthesised arguments if it has any
       (`DECIMAL(10, 2)`). Returns { type, end } or null. */
    function readType(sig, j) {
        if (!isWord(sig[j])) return null;
        var up = sig[j].v.toUpperCase();
        var type = TYPE_SPELLING[up] || up;
        var end = j + 1;
        if (isPunct(sig[end], "(")) {
            var args = "";
            var k = end + 1;
            while (sig[k] && !isPunct(sig[k], ")")) {
                args += sig[k].v + (isPunct(sig[k], ",") ? " " : "");
                k += 1;
            }
            if (!sig[k]) return { type: type, end: end };
            type += "(" + args + ")";
            end = k + 1;
        }
        return { type: type, end: end };
    }

    /* The type of the expression starting at sig[j], when it states one: a
       cast (`x::T`, `CAST(x AS T)`), a typed literal (`DATE '…'`), or a bare
       literal. null when it doesn't (a column, a function call). */
    function expressionType(sig, j) {
        var tok = sig[j];
        if (!tok) return null;
        if (isWord(tok, "CAST") && isPunct(sig[j + 1], "(")) {
            var depth = 0;
            for (var k = j + 1; sig[k]; k++) {
                if (isPunct(sig[k], "(")) depth += 1;
                if (isPunct(sig[k], ")")) depth -= 1;
                if (depth === 1 && isWord(sig[k], "AS")) {
                    var cast = readType(sig, k + 1);
                    return cast && cast.type;
                }
                if (depth === 0) break;
            }
            return null;
        }
        var literal = null;
        var next = j + 1;
        if (tok.t === "str") literal = "VARCHAR";
        else if (tok.t === "num") literal = /\./.test(tok.v) ? "FLOAT64" : "INT64";
        else if (isWord(tok, "TRUE") || isWord(tok, "FALSE")) literal = "BOOL";
        else if (
            (isWord(tok, "DATE") || isWord(tok, "TIMESTAMP")) &&
            sig[j + 1] &&
            sig[j + 1].t === "str"
        ) {
            literal = tok.v.toUpperCase();
            next = j + 2;
        } else if (!isWord(tok, "NULL")) {
            return null;
        }
        // A trailing cast beats what the literal looks like:
        // '192.168.4.80'::ipv4 is an IPv4, not a VARCHAR.
        if (isPunct(sig[next], ":") && isPunct(sig[next + 1], ":")) {
            var t = readType(sig, next + 2);
            if (t) return t.type;
        }
        return literal;
    }

    /* The type one reference to @name (the "@" at sig[i]) implies, or null. */
    function referenceType(sig, i) {
        var after = i + 2; // past "@" and the name
        // @ip::IPv4
        if (isPunct(sig[after], ":") && isPunct(sig[after + 1], ":")) {
            var cast = readType(sig, after + 2);
            if (cast) return cast.type;
        }
        if (isPunct(sig[i - 1], "(")) {
            var fn = sig[i - 2] && isWord(sig[i - 2]) ? sig[i - 2].v.toUpperCase() : "";
            // CAST(@ip AS IPv4)
            if (fn === "CAST" && isWord(sig[after], "AS")) {
                var t = readType(sig, after + 1);
                if (t) return t.type;
            }
            // COALESCE(@ip, '192.168.4.80'::ipv4) — the default says what
            // the variable is meant to hold.
            if (
                (fn === "COALESCE" || fn === "IFNULL") &&
                isPunct(sig[after], ",")
            ) {
                return expressionType(sig, after + 1);
            }
        }
        return null;
    }

    /** The @variables a statement reads, in order of first use:
     *  [{ name, type }] with type null where nothing in the SQL says. Skips
     *  @@system variables and any variable the SQL already SETs. */
    function findVariables(sql) {
        var sig = significant(tokenize(joinVariables(sql)));
        var order = [];
        var byName = {};
        var declared = {};
        for (var i = 0; i < sig.length; i++) {
            if (!isPunct(sig[i], "@") || !isWord(sig[i + 1])) continue;
            if (isPunct(sig[i - 1], "@")) continue; // @@system
            var name = sig[i + 1].v;
            var key = name.toLowerCase();
            if (isWord(sig[i - 1], "SET")) {
                declared[key] = true;
                continue;
            }
            if (!byName[key]) {
                byName[key] = { name: name, type: null };
                order.push(key);
            }
            if (!byName[key].type) byName[key].type = referenceType(sig, i);
        }
        return order
            .filter(function (key) {
                return !declared[key];
            })
            .map(function (key) {
                return byName[key];
            });
    }

    /** The `SET @name TO ''::TYPE;` lines, one per @variable `sql` reads
     *  but doesn't set, each ending in a newline — the value left for you
     *  to fill in. "" when there are none. Prepend to whatever statement
     *  reads the thing `sql` defines (e.g. a SELECT over a view). */
    function variableDeclarations(sql) {
        return findVariables(sql)
            .map(function (v) {
                return "SET @" + v.name + " TO ''" + (v.type ? "::" + v.type : "") + ";\n";
            })
            .join("");
    }

    /* ---- GRAPH_TABLE -------------------------------------------------------
     *
     * The editor's formatter (sql-formatter, postgresql dialect) has no idea
     * what a graph pattern is: `(k:Weakness)<-[:EXPLOITS]-(t)` comes out as
     * `(k :Weakness) < - [:EXPLOITS] - (t)`, and MATCH / COLUMNS get no
     * layout at all. formatGraphTables() lifts each
     * `GRAPH_TABLE ( <graph> MATCH ... COLUMNS (...) )` out before the
     * formatter runs, leaving a placeholder name in its place, and lays the
     * span out itself afterwards at the placeholder's indent. The conditions
     * and the COLUMNS list are still SQL, so those go back through the same
     * formatter and come out cased like the rest of the statement.
     *
     * Only the PGQ form is touched. The internal form a view keeps,
     * `GRAPH_TABLE('<graph>', 'MATCH ...')`, has its MATCH inside a string and
     * is left to the formatter like any other function call. Brackets and
     * quotes are found the way opteryx-core's rewriter finds them
     * (planner/graph_table.py), so this splits the span where the engine does.
     */

    var GRAPH_PLACEHOLDER = "__opx_graph_table_";
    var PATTERN_WIDTH = 80;

    /* `at` starts a quoted span (or, with comments, a comment): the index just
       past it. -1 when it doesn't. */
    function skipTrivia(text, at, comments) {
        var ch = text[at];
        if (ch === "'" || ch === '"' || ch === "`") {
            var j = at + 1;
            while (j < text.length) {
                if (text[j] === ch) {
                    if (text[j + 1] === ch) {
                        j += 2;
                        continue;
                    }
                    return j + 1;
                }
                j += 1;
            }
            return text.length;
        }
        if (!comments) return -1;
        if (ch === "-" && text[at + 1] === "-") {
            var nl = text.indexOf("\n", at);
            return nl < 0 ? text.length : nl;
        }
        if (ch === "/" && text[at + 1] === "*") {
            var close = text.indexOf("*/", at + 2);
            return close < 0 ? text.length : close + 2;
        }
        return -1;
    }

    var CLOSER = { "(": ")", "[": "]", "{": "}" };

    /* Index of the bracket that closes the one at `at`, or -1. Inside a graph
       pattern `--` is not a comment, so `comments` is only set for the SQL
       around it. */
    function closingBracket(text, at, comments) {
        var open = text[at];
        var close = CLOSER[open];
        var depth = 0;
        var i = at;
        while (i < text.length) {
            var skipped = skipTrivia(text, i, comments);
            if (skipped > -1) {
                i = skipped;
                continue;
            }
            if (text[i] === open) depth += 1;
            else if (text[i] === close) {
                depth -= 1;
                if (depth === 0) return i;
            }
            i += 1;
        }
        return -1;
    }

    function isWordChar(ch) {
        return !!ch && /[A-Za-z0-9_$]/.test(ch);
    }

    /* Index of `word` (any case, whole word) at bracket depth 0 of `text`,
       from `from` on; -1 when there isn't one. */
    function topLevelWord(text, word, from) {
        var i = from || 0;
        while (i < text.length) {
            var skipped = skipTrivia(text, i, false);
            if (skipped > -1) {
                i = skipped;
                continue;
            }
            var ch = text[i];
            if (CLOSER[ch]) {
                var end = closingBracket(text, i, false);
                if (end < 0) return -1;
                i = end + 1;
                continue;
            }
            if (
                text.substr(i, word.length).toUpperCase() === word &&
                !isWordChar(text[i - 1]) &&
                text[i - 1] !== "." &&
                !isWordChar(text[i + word.length])
            ) {
                return i;
            }
            i += 1;
        }
        return -1;
    }

    function collapse(text) {
        return String(text).replace(/\s+/g, " ").trim();
    }

    /* The lines of a SQL condition as `run` lays it out, each indented one
       unit (that is how it sits under its WHERE). */
    function conditionLines(cond, run, unit) {
        try {
            var lines = run("SELECT 1 WHERE " + cond).split("\n");
            var at = lines.findIndex(function (line) {
                return line.trim().toUpperCase() === "WHERE";
            });
            if (at > -1 && lines.length > at + 1) return lines.slice(at + 1);
        } catch (err) {
            /* fall through to the text as written */
        }
        return [unit + collapse(cond)];
    }

    /* The inside of one vertex `(...)` or edge `[...]`:
       `[variable] [:label] [WHERE condition]`, with the spacing GQL is
       written with — `k:Weakness`, not `k :Weakness`. */
    function patternElement(inner, run, unit) {
        var m = /^\s*([A-Za-z_][\w$]*)?\s*(?::\s*([\w$|&!%]+))?\s*(?:\bWHERE\b([\s\S]*))?$/i.exec(
            inner,
        );
        if (!m) return collapse(inner);
        var out = (m[1] || "") + (m[2] ? ":" + m[2] : "");
        if (m[3] !== undefined) {
            var cond = conditionLines(m[3], run, unit)
                .map(function (line) {
                    return line.trim();
                })
                .join(" ");
            out += (out ? " " : "") + "WHERE " + cond;
        }
        return out;
    }

    /* A MATCH pattern as paths of steps, a step being a vertex and the edge
       that leaves it: [[{ v: "(a:X)", e: "-[:E]->" }, { v: "(b:Y)", e: "" }]].
       Whitespace between elements is dropped, which is also what rejoins
       an arrow an earlier format split into `< -`. */
    function patternPaths(text, run, unit) {
        var paths = [];
        var steps = [];
        var step = null;
        function edge(piece) {
            if (!step) {
                step = { v: "", e: "" };
                steps.push(step);
            }
            step.e += piece;
        }
        var i = 0;
        while (i < text.length) {
            var ch = text[i];
            if (/\s/.test(ch)) {
                i += 1;
                continue;
            }
            if (CLOSER[ch]) {
                var end = closingBracket(text, i, false);
                if (end < 0) {
                    edge(collapse(text.slice(i)));
                    break;
                }
                var inner = text.slice(i + 1, end);
                if (ch === "{") {
                    edge("{" + inner.replace(/\s+/g, "") + "}");
                } else if (ch === "[") {
                    edge("[" + patternElement(inner, run, unit) + "]");
                } else {
                    step = { v: "(" + patternElement(inner, run, unit) + ")", e: "" };
                    steps.push(step);
                }
                i = end + 1;
                continue;
            }
            if (ch === ",") {
                if (steps.length) paths.push(steps);
                steps = [];
                step = null;
                i += 1;
                continue;
            }
            edge(ch);
            i += 1;
        }
        if (steps.length) paths.push(steps);
        return paths;
    }

    /* The lines of one GRAPH_TABLE's body, without the outer indent. */
    function graphTableLines(body, run, unit) {
        var match = topLevelWord(body, "MATCH", 0);
        var graph = collapse(body.slice(0, match));
        var rest = body.slice(match + 5);

        var columnsAt = topLevelWord(rest, "COLUMNS", 0);
        var columns = null;
        var trailing = "";
        if (columnsAt > -1) {
            var open = rest.indexOf("(", columnsAt + 7);
            var close = open > -1 ? closingBracket(rest, open, false) : -1;
            if (close > -1 && !rest.slice(columnsAt + 7, open).trim()) {
                columns = rest.slice(open + 1, close);
                trailing = collapse(rest.slice(close + 1));
                rest = rest.slice(0, columnsAt);
            }
        }

        var where = null;
        var whereAt = topLevelWord(rest, "WHERE", 0);
        if (whereAt > -1) {
            where = rest.slice(whereAt + 5);
            rest = rest.slice(0, whereAt);
        }

        var lines = [];
        if (graph) lines.push(graph);

        // A path that fits goes on MATCH's line, written as GQL is
        // (`(a)-[:E]->(b)`). One that doesn't gets a line per step under a
        // bare MATCH: each line a vertex and the edge leaving it, so every
        // line starts with a node and its arrow points down at the next.
        var paths = patternPaths(rest, run, unit);
        var compact = paths.map(function (steps) {
            return steps
                .map(function (s) {
                    return s.v + s.e;
                })
                .join("");
        });
        var fits = paths.every(function (steps, p) {
            return (unit + "MATCH " + compact[p] + ",").length <= PATTERN_WIDTH;
        });
        if (fits) {
            compact.forEach(function (path, p) {
                var comma = p < paths.length - 1 ? "," : "";
                lines.push((p === 0 ? "MATCH " : unit) + path + comma);
            });
        } else {
            lines.push("MATCH");
            paths.forEach(function (steps, p) {
                steps.forEach(function (s, n) {
                    var last = n === steps.length - 1;
                    var comma = last && p < paths.length - 1 ? "," : "";
                    lines.push(unit + (s.v && s.e ? s.v + " " + s.e : s.v + s.e) + comma);
                });
            });
        }

        if (where !== null) {
            var cond = conditionLines(where, run, unit);
            lines.push("WHERE " + cond[0].trim());
            cond.slice(1).forEach(function (line) {
                lines.push(line);
            });
        }

        if (columns !== null) {
            var items = null;
            try {
                var formatted = run("SELECT " + columns).split("\n");
                if (formatted[0].trim().toUpperCase() === "SELECT") {
                    items = formatted.slice(1);
                }
            } catch (err) {
                /* below */
            }
            lines.push("COLUMNS (");
            (items || [unit + collapse(columns)]).forEach(function (line) {
                lines.push(line);
            });
            lines.push(")");
        }
        if (trailing) lines.push(trailing);
        return lines;
    }

    /** Format `sql` with `run` (the editor's formatter, options already
     *  bound), laying out any GRAPH_TABLE pattern itself. `indent` is the
     *  unit `run` indents with. Without a GRAPH_TABLE this is just run(sql). */
    function formatGraphTables(sql, run, indent) {
        var unit = indent || "  ";
        var text = String(sql == null ? "" : sql);
        var bodies = [];
        var out = "";
        var i = 0;
        var copied = 0;
        while (i < text.length) {
            var skipped = skipTrivia(text, i, true);
            if (skipped > -1) {
                i = skipped;
                continue;
            }
            if (
                text.substr(i, 11).toUpperCase() === "GRAPH_TABLE" &&
                !isWordChar(text[i - 1]) &&
                text[i - 1] !== "." &&
                !isWordChar(text[i + 11])
            ) {
                var open = i + 11;
                while (open < text.length && /\s/.test(text[open])) open += 1;
                var close = text[open] === "(" ? closingBracket(text, open, true) : -1;
                var body = close > -1 ? text.slice(open + 1, close) : "";
                if (close > -1 && topLevelWord(body, "MATCH", 0) > -1) {
                    out += text.slice(copied, i) + GRAPH_PLACEHOLDER + bodies.length + "__";
                    bodies.push(body);
                    i = copied = close + 1;
                    continue;
                }
            }
            i += 1;
        }
        if (!bodies.length) return run(text);

        var formatted = run(out + text.slice(copied));
        return formatted
            .split("\n")
            .map(function (line) {
                var at = line.indexOf(GRAPH_PLACEHOLDER);
                if (at < 0) return line;
                var base = /^\s*/.exec(line)[0];
                var result = "";
                var cursor = 0;
                var re = new RegExp(GRAPH_PLACEHOLDER + "(\\d+)__", "g");
                var m;
                while ((m = re.exec(line))) {
                    var lines = graphTableLines(bodies[Number(m[1])], run, unit);
                    result +=
                        line.slice(cursor, m.index) +
                        "GRAPH_TABLE (\n" +
                        lines
                            .map(function (l) {
                                return base + unit + l;
                            })
                            .join("\n") +
                        "\n" +
                        base +
                        ")";
                    cursor = m.index + m[0].length;
                }
                return result + line.slice(cursor);
            })
            .join("\n");
    }

    /** `split (cwe, ',')` -> `SPLIT(cwe, ',')` for every name in `names`.
     *  sql-formatter only cases the functions its postgresql dialect knows;
     *  an Opteryx-only one is an identifier to it, so it comes out
     *  lower-cased and spaced off its bracket. Only a name directly followed
     *  by `(` is touched — several function names (E, LEFT, DATE, MATCH)
     *  are also fine column names. Token-based, so strings are left alone. */
    function upperCaseFunctions(sql, names) {
        var known = new Set(
            (names || []).map(function (n) {
                return String(n).toUpperCase();
            }),
        );
        if (!known.size) return sql;
        var tokens = tokenize(sql);
        var out = "";
        for (var i = 0; i < tokens.length; i++) {
            var tok = tokens[i];
            var prev = tokens[i - 1];
            if (
                tok.t === "word" &&
                known.has(tok.v.toUpperCase()) &&
                !(prev && prev.t === "punct" && (prev.v === "@" || prev.v === ":"))
            ) {
                var next = tokens[i + 1];
                var spaced =
                    next && next.t === "ws" && !/\n/.test(next.v) && isPunct(tokens[i + 2], "(");
                if (spaced || isPunct(next, "(")) {
                    out += tok.v.toUpperCase();
                    if (spaced) i += 1;
                    continue;
                }
            }
            out += tok.v;
        }
        return out;
    }

    global.OpteryxSql = {
        tokenize: tokenize,
        format: format,
        formatGraphTables: formatGraphTables,
        upperCaseFunctions: upperCaseFunctions,
        highlightHtml: highlightHtml,
        prettyHtml: prettyHtml,
        joinVariables: joinVariables,
        findVariables: findVariables,
        variableDeclarations: variableDeclarations,
    };
})(window);
