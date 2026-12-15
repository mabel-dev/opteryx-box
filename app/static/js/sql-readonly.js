/* sql-readonly.js — is this text one read-only SELECT?
 *
 * The gate for SQL that arrives from OUTSIDE the app: Studio's ?query= link
 * parameter (shared links, the landing page, dataset pages), and the links
 * Studio itself makes with Copy link. Anyone can write such a link, and the
 * statement lands in the editor of whoever opens it — so a link may carry a
 * SELECT and nothing else: no DDL, no DML, no second statement after a `;`.
 *
 * In-app handoffs (the Tasks & triggers page's ALTER/DROP TRIGGER, Load
 * sample's CREATE COLLECTION, Connect a bucket's CREATE SECRET) are not URLs
 * and don't come through here.
 *
 * Deliberately strict and fail-closed: one statement, starting SELECT or
 * WITH, and none of the statement verbs below anywhere outside string
 * literals and quoted identifiers. A SELECT whose column happens to be
 * called `update` is refused too — the cost is a link that won't open, never
 * a write. This is a client-side gate on a hand-off, not the permission
 * model; what a statement may do is still decided by the engine.
 */
(function (root) {
  "use strict";

  var DENY = [
    "ALTER", "ANALYZE", "ATTACH", "CALL", "CLONE", "COMMIT", "COPY", "CREATE",
    "DELETE", "DETACH", "DROP", "EXECUTE", "GRANT", "INSERT", "INTO", "LOAD",
    "MERGE", "OPTIMIZE", "REFRESH", "REPLACE", "RESUME", "REVOKE", "ROLLBACK",
    "SET", "SUSPEND", "TRUNCATE", "UNDROP", "UPDATE", "UPSERT", "VACUUM",
  ];
  var DENY_SET = {};
  DENY.forEach(function (w) {
    DENY_SET[w] = true;
  });

  // Words outside '…' strings, "…"/`…` quoted identifiers and comments, plus
  // the positions of top-level semicolons. Unterminated quotes or comments
  // make the text unreadable, which is a refusal.
  function scan(sql) {
    var words = [];
    var semicolons = [];
    var i = 0;
    var n = sql.length;
    while (i < n) {
      var c = sql[i];
      if (c === "-" && sql[i + 1] === "-") {
        var nl = sql.indexOf("\n", i);
        i = nl === -1 ? n : nl + 1;
      } else if (c === "/" && sql[i + 1] === "*") {
        var close = sql.indexOf("*/", i + 2);
        if (close === -1) return null;
        i = close + 2;
      } else if (c === "'" || c === '"' || c === "`") {
        var j = i + 1;
        for (;;) {
          if (j >= n) return null;
          if (sql[j] === c) {
            if (sql[j + 1] === c) {
              j += 2; // doubled quote is an escaped one
              continue;
            }
            break;
          }
          if (c === "'" && sql[j] === "\\") j += 1;
          j += 1;
        }
        i = j + 1;
      } else if (c === ";") {
        semicolons.push(words.length);
        i += 1;
      } else if (/[A-Za-z_]/.test(c)) {
        var k = i + 1;
        while (k < n && /[A-Za-z0-9_$]/.test(sql[k])) k += 1;
        words.push(sql.slice(i, k).toUpperCase());
        i = k;
      } else {
        i += 1;
      }
    }
    return { words: words, semicolons: semicolons };
  }

  function check(sql) {
    if (typeof sql !== "string" || !sql.trim()) return { ok: false, reason: "empty" };
    var s = scan(sql);
    if (!s) return { ok: false, reason: "unterminated quote or comment" };
    if (!s.words.length) return { ok: false, reason: "no statement" };
    // Only a trailing semicolon: any word after one is a second statement.
    for (var i = 0; i < s.semicolons.length; i++) {
      if (s.semicolons[i] < s.words.length) return { ok: false, reason: "more than one statement" };
    }
    var first = s.words[0];
    if (first !== "SELECT" && first !== "WITH") return { ok: false, reason: first + " is not a SELECT" };
    if (s.words.indexOf("SELECT") === -1) return { ok: false, reason: "no SELECT" };
    for (var w = 0; w < s.words.length; w++) {
      if (DENY_SET[s.words[w]]) return { ok: false, reason: "contains " + s.words[w] };
    }
    return { ok: true, reason: "" };
  }

  var api = {
    check: check,
    isReadOnlySelect: function (sql) {
      return check(sql).ok;
    },
  };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.OpteryxSqlReadOnly = api;
})(typeof window !== "undefined" ? window : this);
