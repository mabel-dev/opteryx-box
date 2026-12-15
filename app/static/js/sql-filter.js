/* sql-filter.js — "filter on this value": add a condition to a SELECT.
 *
 * The result grid knows a column's NAME and TYPE and a cell's value, but not
 * which table the column came from (a join, an alias, an expression), so the
 * condition cannot be put in the query's own WHERE. It goes outside instead:
 *
 *     SELECT *
 *     FROM (
 *       <the query>
 *     ) AS filtered
 *     WHERE <condition>
 *     <the query's trailing ORDER BY / LIMIT / OFFSET>
 *
 * which is legal whatever the query is, and the optimizer pushes the
 * condition back down to the scan. The one thing it cannot do is move a
 * filter below a LIMIT — `SELECT … LIMIT 50` filtered from outside only
 * searches those 50 rows — so a trailing ORDER BY / LIMIT / OFFSET is lifted
 * out of the subquery and put after the WHERE. Filtering twice adds an AND to
 * that same WHERE rather than nesting another layer.
 *
 * A query starting WITH is wrapped as one more CTE instead
 * (`…, filtered AS (<main select>) SELECT * FROM filtered WHERE …`): the
 * engine does not see an outer CTE from inside a subquery.
 *
 * It refuses, with a reason, rather than guess: more than one statement, not
 * a SELECT, two result columns with the same name (the engine rejects such a
 * subquery), or an ORDER BY that names something the results do not have
 * (it cannot be moved outside the subquery). Reasons are written for the
 * person reading the banner.
 *
 * Built on the tokenizer in sql-format.js, which is lossless and knows
 * strings, quoted identifiers and comments, so a keyword inside a string is
 * not mistaken for one.
 *
 * No dependencies beyond that, no module system — hangs one global off window.
 */
(function (global) {
    "use strict";

    var ALIAS_RE = /^filtered(_\d+)?$/i;
    var CLAUSES_AFTER_WHERE = new Set(
        "GROUP HAVING UNION INTERSECT EXCEPT JOIN WINDOW QUALIFY".split(" "),
    );
    // Words that can appear in an ORDER BY without being a column.
    var ORDER_WORDS = new Set(
        (
            "ORDER BY ASC DESC NULLS FIRST LAST LIMIT OFFSET CASE WHEN THEN " +
            "ELSE END AND OR NOT IS NULL IN LIKE ILIKE BETWEEN TRUE FALSE AS"
        ).split(" "),
    );

    function quoteIdentifier(name) {
        return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)
            ? name
            : '"' + String(name).replace(/"/g, '""') + '"';
    }

    function stringLiteral(s) {
        return "'" + String(s).replace(/'/g, "''") + "'";
    }

    function refuse(reason) {
        return { ok: false, reason: reason };
    }

    function tokenizer() {
        return global.OpteryxSql && global.OpteryxSql.tokenize;
    }

    // ---- The condition for a plain cell ------------------------------------

    /** `column = value` for a result cell, as { ok, predicate } or
     *  { ok: false, reason }. `text` is the value as the grid shows it. */
    function cellPredicate(colName, colType, text, isNull) {
        var col = quoteIdentifier(colName);
        if (isNull) return { ok: true, predicate: col + " IS NULL" };
        var type = String(colType || "").toUpperCase();
        // Order matters: INTERVAL contains INT, TIMESTAMP contains TIME.
        if (/ARRAY|VARIANT|VECTOR|BINARY|INTERVAL|STRUCT|JSON/.test(type)) {
            return refuse(
                "Filtering on a " + type.split("(")[0] + " value isn't supported.",
            );
        }
        var value = String(text);
        // An IPV4 column won't compare to a bare string either; the engine's
        // own form is a `::IPV4` cast of the dotted address or of the integer
        // behind it.
        if (/IPV4/.test(type)) {
            var quad = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(value);
            if (quad && quad.slice(1).every(function (o) { return Number(o) <= 255; })) {
                return { ok: true, predicate: col + " = " + stringLiteral(value) + "::IPV4" };
            }
            if (/^\d+$/.test(value) && Number(value) <= 4294967295) {
                return { ok: true, predicate: col + " = " + value + "::IPV4" };
            }
            return refuse("That isn't a valid IPv4 address.");
        }
        if (/BOOL/.test(type)) {
            if (/^true$/i.test(value)) return { ok: true, predicate: col + " IS TRUE" };
            if (/^false$/i.test(value)) return { ok: true, predicate: col + " IS FALSE" };
            return refuse("That isn't a boolean value.");
        }
        // The engine rejects TIMESTAMP '…' literals and compares a timestamp
        // column to a bare string only with a cast; `::` is its cast form,
        // the same one the JSON predicates use (`->>'n'::INTEGER`).
        if (/TIMESTAMP/.test(type)) {
            return { ok: true, predicate: col + " = " + stringLiteral(value) + "::TIMESTAMP" };
        }
        if (/DATE/.test(type)) {
            return { ok: true, predicate: col + " = " + stringLiteral(value) + "::DATE" };
        }
        // The engine has no comparison for TIME against TIME (=, >=, BETWEEN
        // and IN all fail with "TIME and TIME do not work together"), so
        // there is nothing correct to write.
        if (/TIME/.test(type)) {
            return refuse("The engine can't compare TIME values yet, so a TIME column can't be filtered on.");
        }
        if (/VARCHAR/.test(type)) {
            return { ok: true, predicate: col + " = " + stringLiteral(value) };
        }
        if (/INT|FLOAT|DECIMAL/.test(type)) {
            if (!/^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(value)) {
                return refuse("That isn't a plain number, so it can't be filtered on.");
            }
            return { ok: true, predicate: col + " = " + value };
        }
        return refuse("Filtering on " + (type || "this type of") + " values isn't supported.");
    }

    // ---- Rewriting the statement -------------------------------------------

    /** Adds `predicate` to `sql`. Returns { ok: true, sql } or
     *  { ok: false, reason }. `opts.columns` is the result's column names:
     *  with it, duplicate names and an ORDER BY the results can't satisfy are
     *  refused up front instead of failing in the engine. */
    function addFilter(sql, predicate, opts) {
        var tokenize = tokenizer();
        if (!tokenize) return refuse("The SQL tokenizer isn't loaded.");
        var columns = opts && opts.columns;
        var text = String(sql == null ? "" : sql);
        var tokens = tokenize(text);

        // Bracket depth of each token, so "top level" means depth 0.
        var depth = 0;
        var depths = tokens.map(function (tok) {
            if (tok.t !== "punct") return depth;
            if (tok.v === "(" || tok.v === "[") return depth++;
            if (tok.v === ")" || tok.v === "]") return (depth = Math.max(0, depth - 1));
            return depth;
        });
        if (depth !== 0) return refuse("The query's brackets don't balance.");

        var isSig = function (i) {
            return tokens[i].t !== "ws" && tokens[i].t !== "com";
        };
        var word = function (i) {
            return tokens[i].t === "word" ? tokens[i].v.toUpperCase() : null;
        };

        // One statement, with at most a final semicolon.
        var end = tokens.length;
        var lastSig = -1;
        for (var i = tokens.length - 1; i >= 0; i--) {
            if (isSig(i)) {
                lastSig = i;
                break;
            }
        }
        if (lastSig < 0) return refuse("There's no query to filter.");
        var semicolon = false;
        if (tokens[lastSig].t === "punct" && tokens[lastSig].v === ";") {
            semicolon = true;
            end = lastSig;
        }
        for (var s = 0; s < end; s++) {
            if (tokens[s].t === "punct" && tokens[s].v === ";") {
                return refuse("There's more than one statement here, so it isn't clear which to filter.");
            }
        }
        var firstSig = -1;
        for (var f = 0; f < end; f++) {
            if (isSig(f)) {
                firstSig = f;
                break;
            }
        }
        if (firstSig < 0) return refuse("There's no query to filter.");
        var lead = word(firstSig);
        if (lead !== "SELECT" && lead !== "WITH") {
            return refuse("Only a SELECT query can be filtered.");
        }

        // The trailing ORDER BY / LIMIT / OFFSET, lifted outside the wrapper.
        var tailAt = -1;
        for (var t = firstSig; t < end; t++) {
            var w = depths[t] === 0 ? word(t) : null;
            if (w === "ORDER" || w === "LIMIT" || w === "OFFSET") {
                tailAt = t;
                break;
            }
        }
        var join = function (from, to) {
            return tokens
                .slice(from, to)
                .map(function (tok) {
                    return tok.v;
                })
                .join("");
        };
        var bodyEnd = tailAt < 0 ? end : tailAt;
        var tail = tailAt < 0 ? "" : join(tailAt, end).trim();

        if (columns) {
            var seen = {};
            for (var c = 0; c < columns.length; c++) {
                var key = String(columns[c]).toLowerCase();
                if (seen[key]) {
                    return refuse(
                        "Two columns in the results are called " + columns[c] +
                            ", which can't be filtered on. Give one an alias and run it again.",
                    );
                }
                seen[key] = true;
            }
            if (tailAt >= 0 && word(tailAt) === "ORDER") {
                var known = {};
                columns.forEach(function (name) {
                    known[String(name).toLowerCase()] = true;
                });
                for (var o = tailAt; o < end; o++) {
                    if (word(o) === "LIMIT" || word(o) === "OFFSET") {
                        if (depths[o] === 0) break;
                    }
                    if (tokens[o].t !== "word") continue;
                    var v = tokens[o].v;
                    if (ORDER_WORDS.has(v.toUpperCase()) || known[v.toLowerCase()]) continue;
                    // A function name is followed by its bracket.
                    var nx = o + 1;
                    while (nx < end && !isSig(nx)) nx++;
                    if (nx < end && tokens[nx].v === "(") continue;
                    return refuse(
                        "The query's ORDER BY uses " + v + ", which isn't one of the result's columns, " +
                            "so it can't be moved outside the filter.",
                    );
                }
            }
        }

        var sigIn = function (from, to) {
            var out = [];
            for (var k = from; k < to; k++) if (isSig(k)) out.push(k);
            return out;
        };
        var upper = function (i) {
            return tokens[i].v.toUpperCase();
        };
        var finish = function (body) {
            return { ok: true, sql: body + (tail ? "\n" + tail : "") + (semicolon ? ";" : "") };
        };

        // Our own previous output: add to its WHERE rather than nest again.
        // The main SELECT of a WITH query is the first top-level SELECT.
        var mainAt = firstSig;
        if (lead === "WITH") {
            mainAt = -1;
            for (var m = firstSig + 1; m < bodyEnd; m++) {
                if (depths[m] === 0 && word(m) === "SELECT") {
                    mainAt = m;
                    break;
                }
            }
            if (mainAt < 0) return refuse("Couldn't find the SELECT that follows the WITH.");
        }
        var sig = sigIn(mainAt, bodyEnd);
        // Is the k-th significant token this word / this alias?
        var isWordAt = function (k, w) {
            return k < sig.length && word(sig[k]) === w;
        };
        var isAliasAt = function (k) {
            return k < sig.length && tokens[sig[k]].t === "word" && ALIAS_RE.test(tokens[sig[k]].v);
        };
        var ours = false;
        if (sig.length > 4 && isWordAt(0, "SELECT") && tokens[sig[1]].v === "*" && isWordAt(2, "FROM")) {
            var whereAt = -1;
            if (tokens[sig[3]].v === "(") {
                // `( … ) AS filtered WHERE`
                var closeAt = -1;
                for (var q = 4; q < sig.length; q++) {
                    if (depths[sig[q]] === depths[sig[3]] && tokens[sig[q]].v === ")") {
                        closeAt = q;
                        break;
                    }
                }
                if (closeAt > 0 && isWordAt(closeAt + 1, "AS") && isAliasAt(closeAt + 2) && isWordAt(closeAt + 3, "WHERE")) {
                    whereAt = closeAt + 3;
                }
            } else if (isAliasAt(3) && isWordAt(4, "WHERE")) {
                // `filtered WHERE` — the WITH form
                whereAt = 4;
            }
            if (whereAt > 0) {
                // Only if the user hasn't since added clauses of their own
                // after the WHERE: appending an AND would then be wrong.
                ours = true;
                for (var r = whereAt + 1; r < sig.length; r++) {
                    if (depths[sig[r]] === depths[sig[whereAt]] && CLAUSES_AFTER_WHERE.has(upper(sig[r]))) {
                        ours = false;
                        break;
                    }
                }
            }
        }
        if (ours) {
            return finish(join(0, bodyEnd).replace(/\s+$/, "") + "\n  AND " + predicate);
        }

        // A name for the wrapper that the query doesn't already use.
        var used = {};
        tokens.forEach(function (tok) {
            if (tok.t === "word") used[tok.v.toLowerCase()] = true;
        });
        var alias = "filtered";
        for (var n = 2; used[alias]; n++) alias = "filtered_" + n;

        // Indenting the inner query is cosmetic, and wrong if a string
        // literal spans lines (the data would gain spaces).
        var multilineString = tokens.some(function (tok) {
            return (tok.t === "str" || tok.t === "id") && tok.v.indexOf("\n") >= 0;
        });
        var indent = function (s) {
            return multilineString ? s : s.replace(/^/gm, "  ");
        };

        if (lead === "WITH") {
            var ctes = join(0, mainAt).replace(/\s+$/, "");
            var main = join(mainAt, bodyEnd).replace(/\s+$/, "");
            return finish(
                ctes + ",\n" + alias + " AS (\n" + indent(main) + "\n)\n" +
                    "SELECT * FROM " + alias + "\nWHERE " + predicate,
            );
        }
        var inner = join(0, bodyEnd).trim();
        return finish(
            "SELECT *\nFROM (\n" + indent(inner) + "\n) AS " + alias + "\nWHERE " + predicate,
        );
    }

    global.OpteryxSqlFilter = {
        addFilter: addFilter,
        cellPredicate: cellPredicate,
        quoteIdentifier: quoteIdentifier,
        stringLiteral: stringLiteral,
    };
})(window);
