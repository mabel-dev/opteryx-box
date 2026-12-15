/**
 * Join completion from declared relationships: the half that needs no editor.
 *
 * sql_ide.js owns the Monaco side (where the cursor is, what an item looks
 * like). This file owns the questions that are about SQL text and about the
 * relationships themselves, so they can be tested without a browser
 * (tests/join-relationships.test.mjs):
 *
 *   - what a row of `information_schema.column_relationships` says, in the
 *     shape `/api/v1/check` already returns relationships in;
 *   - which join the cursor is at the end of;
 *   - which declared relationships connect the table being joined to a table
 *     already in the statement. Directly, and only directly: a route through a
 *     third table is not looked for, because completing it would put a table
 *     in the statement that the person did not name
 *     (JOIN-SUGGESTIONS-DESIGN.md §2);
 *   - a per-workspace store, so the relationships are fetched once and never
 *     on a keystroke.
 *
 * A relationship here is a DECLARATION (`ALTER TABLE … ADD CONSTRAINT …
 * FOREIGN KEY … NOT ENFORCED`). Nothing enforces it, and nothing in this file
 * decides which of them may be shown: the caller filters to asserted and
 * active before asking (sql_ide.js, `isOfferableRelationship`), and every
 * function below takes that already-filtered list.
 *
 * Names are compared lower-cased and whole (`workspace.collection.dataset`).
 * An unqualified table name matches nothing, deliberately: guessing which
 * dataset a bare `orders` means is the name-matching this feature refuses to
 * do everywhere else (JOIN-SUGGESTIONS-DESIGN.md §7).
 */
(function (global) {
    "use strict";

    /** `workspace.collection.dataset` for one end of a relationship. */
    function endName(end) {
        if (!end) return "";
        return (end.workspace + "." + end.collection + "." + end.dataset).toLowerCase();
    }

    /** Identity of a relationship: the two columns it pairs, in its stored
     *  direction. Two constraints over the same column pair are one fact. */
    function edgeKey(edge) {
        return (
            endName(edge.from) +
            "." +
            String(edge.from.column).toLowerCase() +
            ">" +
            endName(edge.to) +
            "." +
            String(edge.to.column).toLowerCase()
        );
    }

    /** The workspace a typed table name is in, or "" when it is not a
     *  three-part name. A dataset name may itself contain dots, so anything
     *  with at least three parts qualifies and the first part is the
     *  workspace. */
    function workspaceOf(name) {
        var parts = String(name || "").split(".");
        return parts.length >= 3 && parts[0] ? parts[0] : "";
    }

    function leafOf(name) {
        return String(name || "").split(".").pop();
    }

    /**
     * One `information_schema.column_relationships` row as a relationship.
     *
     * `table_name` and `referenced_table_name` are `collection.dataset` with
     * no workspace, because both ends of a relationship are always in the
     * workspace that was asked. Split once, from the left: a collection name
     * cannot contain a dot and a dataset name can.
     *
     * @returns {object|null} null for a row that does not name both ends.
     */
    function edgeFromRow(workspace, row) {
        if (!row) return null;
        var near = String(row.table_name || "");
        var far = String(row.referenced_table_name || "");
        var nearDot = near.indexOf(".");
        var farDot = far.indexOf(".");
        if (nearDot < 1 || farDot < 1) return null;
        if (!row.column_name || !row.referenced_column_name) return null;
        var ws = String(row.constraint_catalog || workspace || "");
        if (!ws) return null;
        return {
            constraint: row.constraint_name || null,
            kind: row.relationship_kind || null,
            from: {
                workspace: ws,
                collection: near.slice(0, nearDot),
                dataset: near.slice(nearDot + 1),
                column: String(row.column_name),
            },
            to: {
                workspace: ws,
                collection: far.slice(0, farDot),
                dataset: far.slice(farDot + 1),
                column: String(row.referenced_column_name),
            },
            cardinality: row.cardinality || null,
            // Not in this projection. `/api/v1/check` carries it, which is why
            // mergeEdges prefers the check's copy of a relationship.
            cardinality_observed: null,
            origin: row.origin || null,
            status: row.status || null,
            verified_at: row.verified_at || null,
        };
    }

    /** Both lists as one, each relationship once. `primary` wins a tie. */
    function mergeEdges(primary, secondary) {
        var seen = new Set();
        var merged = [];
        [primary, secondary].forEach(function (list) {
            (list || []).forEach(function (edge) {
                if (!edge || !edge.from || !edge.to) return;
                var key = edgeKey(edge);
                if (seen.has(key)) return;
                seen.add(key);
                merged.push(edge);
            });
        });
        return merged;
    }

    // Words that can follow a table name and are therefore not its alias.
    var NOT_AN_ALIAS = new Set([
        "ON", "WHERE", "GROUP", "ORDER", "HAVING", "LIMIT", "OFFSET", "JOIN",
        "INNER", "LEFT", "RIGHT", "FULL", "CROSS", "NATURAL", "ANTI", "SEMI",
        "OUTER", "USING", "UNION", "INTERSECT", "EXCEPT", "AS", "WINDOW",
        "QUALIFY", "FOR", "SET", "VALUES", "RETURNING", "DISTINCT",
    ]);

    var JOIN_TAIL = new RegExp(
        // the join phrase, with whatever modifiers were written
        "((?:\\b(?:NATURAL|CROSS|INNER|LEFT|RIGHT|FULL|OUTER|SEMI|ANTI)\\s+)*\\bJOIN)" +
            // the table
            "\\s+([A-Za-z0-9_$][A-Za-z0-9_$.]*)" +
            // its alias
            "(?:\\s+(?:AS\\s+)?([A-Za-z_][A-Za-z0-9_]*))?" +
            // ON, if it has been written
            "(\\s+ON)?" +
            // and the word being typed, which may be empty
            "\\s+([A-Za-z0-9_$]*)$",
        "i",
    );

    /**
     * The join the text ends in, when the cursor is where its condition goes.
     *
     * Matches `… JOIN table [alias] |` and `… JOIN table [alias] ON |`, each
     * with at most a partial word typed. Returns null anywhere else, including
     * once a predicate has been started, so nothing built on this lingers
     * while a condition is written by hand.
     *
     * @param {string} text  The statement, up to the cursor.
     * @returns {null | {
     *   phrase: string,       the join keywords as written (`LEFT JOIN`)
     *   phraseStart: number,  where they start in `text`
     *   tableStart: number,   where the table name starts in `text`
     *   name: string,         the table as written
     *   alias: string,        its alias, or "" when none was written
     *   hasOn: boolean,
     *   partial: string,      the word under the cursor
     *   conditionless: boolean  CROSS and NATURAL joins take no condition
     * }}
     */
    function lastJoin(text) {
        var match = JOIN_TAIL.exec(String(text || ""));
        if (!match) return null;
        var alias = match[3] || "";
        var hasOn = !!match[4];
        if (alias && NOT_AN_ALIAS.has(alias.toUpperCase())) {
            // `JOIN t ON |` reads the ON as an alias first. Any other keyword
            // here means the statement has moved on past the join.
            if (alias.toUpperCase() !== "ON" || hasOn) return null;
            alias = "";
            hasOn = true;
        }
        var phrase = match[1];
        return {
            phrase: phrase,
            phraseStart: match.index,
            tableStart: match.index + match[0].indexOf(match[2], phrase.length),
            name: match[2],
            alias: alias,
            hasOn: hasOn,
            partial: match[5] || "",
            conditionless: /\b(?:CROSS|NATURAL)\b/i.test(phrase),
        };
    }

    // Short words an alias must not be, because the parser would read them as
    // something else.
    var RESERVED_ALIAS = new Set([
        "as", "at", "by", "do", "if", "in", "is", "no", "of", "on", "or", "to",
        "all", "and", "any", "asc", "end", "for", "not", "set", "top", "desc",
        "from", "join", "left", "full", "null", "true", "false", "case", "when",
        "then", "else", "like", "with",
    ]);

    /**
     * A short alias for a table, not already in use.
     *
     * Initials of an underscored name (`order_items` → `oi`), else the first
     * letter, then longer prefixes, then a numbered letter.
     *
     * @param {string} name     The table name; only its last part is used.
     * @param {Iterable<string>} taken  Aliases already in the statement.
     */
    function pickAlias(name, taken) {
        var used = new Set();
        Array.from(taken || []).forEach(function (alias) {
            used.add(String(alias).toLowerCase());
        });
        var words = leafOf(name)
            .toLowerCase()
            .split(/[^a-z0-9]+/)
            .filter(Boolean);
        var leaf = words.join("");
        if (!/^[a-z]/.test(leaf)) leaf = "t" + leaf;

        var candidates = [];
        if (words.length > 1 && /^[a-z]/.test(words[0])) {
            candidates.push(
                words
                    .map(function (word) {
                        return word[0];
                    })
                    .join(""),
            );
        }
        for (var length = 1; length <= Math.min(leaf.length, 4); length++) {
            candidates.push(leaf.slice(0, length));
        }
        for (var n = 2; n < 100; n++) candidates.push(leaf[0] + n);

        for (var i = 0; i < candidates.length; i++) {
            var candidate = candidates[i];
            if (!used.has(candidate) && !RESERVED_ALIAS.has(candidate)) {
                return candidate;
            }
        }
        return leaf;
    }

    /** Tables by lower-cased name, first mention winning: a table joined twice
     *  keeps the alias its first appearance gave it. */
    function indexTables(tables) {
        var byName = new Map();
        (tables || []).forEach(function (table) {
            var key = String(table.name).toLowerCase();
            if (!byName.has(key)) byName.set(key, table);
        });
        return byName;
    }

    /**
     * Relationships between the table being joined and a table already named.
     *
     * One entry per relationship, never one per pair of tables: two declared
     * relationships between the same two tables (`billing_customer`,
     * `shipping_customer`) are two different joins, and choosing between them
     * is not something the declarations can do.
     *
     * @param {object[]} edges       Offerable relationships.
     * @param {string} targetName    The table being joined, as written.
     * @param {{name: string, alias: string}[]} earlier  Tables before it.
     * @returns {{edge: object, targetEnd: object, otherEnd: object,
     *            other: {name: string, alias: string}}[]}
     */
    function directJoins(edges, targetName, earlier) {
        var target = String(targetName || "").toLowerCase();
        var byName = indexTables(earlier);
        var found = [];
        (edges || []).forEach(function (edge) {
            var fromName = endName(edge.from);
            var toName = endName(edge.to);
            if (fromName === target && byName.has(toName)) {
                found.push({
                    edge: edge,
                    targetEnd: edge.from,
                    otherEnd: edge.to,
                    other: byName.get(toName),
                });
            }
            // Not `else`: a table related to itself (`manager_id` → `id`),
            // joined to itself, can be read in either direction and both are
            // real. For two different tables only one branch can match.
            if (toName === target && byName.has(fromName)) {
                // The same column on both sides would be the first branch's
                // predicate again.
                if (fromName === target && edge.from.column === edge.to.column) return;
                found.push({
                    edge: edge,
                    targetEnd: edge.to,
                    otherEnd: edge.from,
                    other: byName.get(fromName),
                });
            }
        });
        return found;
    }

    /**
     * Which datasets relate to a table already in the statement, for ranking
     * the table list after `JOIN`.
     *
     * @param {object[]} edges   Offerable relationships.
     * @param {{name: string, alias: string}[]} tables  Tables in the statement.
     * @returns {Map<string, {
     *   pairs: {column: string, anchorAlias: string, anchorColumn: string,
     *           constraint: string|null}[]    one per declared relationship
     * }>} Keyed by lower-cased `workspace.collection.dataset`. A dataset
     *     already in the statement is never a key, and neither is one that
     *     relates only to something outside it.
     */
    function relatedDatasets(edges, tables) {
        var inScope = indexTables(tables);
        var related = new Map();
        if (!inScope.size) return related;

        function entry(name) {
            if (!related.has(name)) related.set(name, { pairs: [] });
            return related.get(name);
        }

        (edges || []).forEach(function (edge) {
            var fromName = endName(edge.from);
            var toName = endName(edge.to);

            if (inScope.has(fromName) && !inScope.has(toName)) {
                entry(toName).pairs.push({
                    column: edge.to.column,
                    anchorAlias: inScope.get(fromName).alias,
                    anchorColumn: edge.from.column,
                    constraint: edge.constraint || null,
                });
            }
            if (inScope.has(toName) && !inScope.has(fromName)) {
                entry(fromName).pairs.push({
                    column: edge.from.column,
                    anchorAlias: inScope.get(toName).alias,
                    anchorColumn: edge.to.column,
                    constraint: edge.constraint || null,
                });
            }
        });

        return related;
    }

    /**
     * Declared relationships per workspace, fetched once.
     *
     * The contract that matters is what this does NOT do: `pending` starts at
     * most one request per workspace however often it is called, so it is safe
     * to call from a completion provider that runs on every keystroke. After
     * the first answer a workspace is never waited on again: an answer past
     * its `ttlMs` is still served while one request replaces it.
     *
     * A failed request is remembered as "none" for `retryMs`. Silence is the
     * right failure for a convenience, and a workspace that cannot answer must
     * not be asked again on the next keystroke.
     *
     * Held in memory for the life of the page and no longer. The rows are
     * viewer-dependent (a relationship is listed only where the caller can
     * read both ends), so nothing here is written anywhere a different viewer
     * could read it back.
     *
     * @param {{fetchRows: (workspace: string) => Promise<object[]>,
     *          ttlMs?: number, retryMs?: number, now?: () => number}} options
     */
    function createStore(options) {
        var fetchRows = options.fetchRows;
        var ttlMs = options.ttlMs || 5 * 60 * 1000;
        var retryMs = options.retryMs || 60 * 1000;
        var now = options.now || Date.now;
        var entries = new Map();
        var generation = 0;

        function load(key, workspace, entry) {
            var startedIn = generation;
            entry.promise = Promise.resolve()
                .then(function () {
                    return fetchRows(workspace);
                })
                .then(
                    function (rows) {
                        if (startedIn !== generation) return;
                        entry.edges = (rows || [])
                            .map(function (row) {
                                return edgeFromRow(workspace, row);
                            })
                            .filter(Boolean);
                        entry.expires = now() + ttlMs;
                    },
                    function () {
                        if (startedIn !== generation) return;
                        // Keep what was known, if anything was.
                        entry.edges = entry.edges || [];
                        entry.expires = now() + retryMs;
                    },
                )
                .then(function () {
                    entry.promise = null;
                });
            return entry.promise;
        }

        return {
            /** The workspace's relationships, or null before the first answer. */
            get: function (workspace) {
                var entry = entries.get(String(workspace).toLowerCase());
                return entry && entry.edges ? entry.edges : null;
            },
            /** A promise to wait on while the FIRST answer is on its way, else
             *  null. Starts the request if one is due. */
            pending: function (workspace) {
                var key = String(workspace || "").toLowerCase();
                if (!key) return null;
                var entry = entries.get(key);
                if (!entry) {
                    entry = { edges: null, expires: 0, promise: null };
                    entries.set(key, entry);
                }
                if (!entry.promise && (!entry.edges || now() >= entry.expires)) {
                    load(key, workspace, entry);
                }
                return entry.edges ? null : entry.promise;
            },
            /** Forget everything: a statement just changed what is declared. */
            clear: function () {
                generation++;
                entries.clear();
            },
        };
    }

    global.OpteryxJoinRelationships = {
        endName: endName,
        workspaceOf: workspaceOf,
        leafOf: leafOf,
        edgeFromRow: edgeFromRow,
        mergeEdges: mergeEdges,
        lastJoin: lastJoin,
        pickAlias: pickAlias,
        directJoins: directJoins,
        relatedDatasets: relatedDatasets,
        createStore: createStore,
    };
})(window);
