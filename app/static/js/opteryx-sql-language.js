/**
 * Opteryx's SQL dialect for Monaco.
 *
 * Monaco ships a generic `sql` grammar that is really T-SQL: it highlights
 * DECRYPTBYASYMKEY and @@NESTLEVEL, has never heard of SEMI JOIN, splits `@>>`
 * into an identifier and a shift operator, and swallows `['a','b']` array
 * literals as a bracketed identifier. This module replaces it with a grammar
 * built at load time from /js/opteryx-lang.json, which is generated out of
 * opteryx-core's reference catalogs by scripts/generate_sql_language.py.
 *
 * Nothing about the dialect is written down here — only the shape of a Monarch
 * grammar. New operator, new join, new type: regenerate the JSON, no JS edit.
 *
 * Token names keep the `.sql` postfix so the existing editor themes (which
 * style keyword.sql / operator.sql / predefined.sql / type.sql — see
 * defineTheme in sql_ide.js) apply unchanged.
 */
(function () {
  "use strict";

  const LANGUAGE_ID = "opteryx-sql";

  // Used only if the fetch fails (offline, bad deploy). Deliberately thin —
  // enough that the editor is not a wall of undifferentiated text, not a second
  // copy of the dialect to keep in sync.
  const FALLBACK = {
    keywords: [
      "SELECT", "FROM", "WHERE", "GROUP", "ORDER", "BY", "HAVING", "LIMIT",
      "OFFSET", "WITH", "AS", "ON", "USING", "CASE", "WHEN", "THEN", "ELSE",
      "END", "DISTINCT", "ALL", "ASC", "DESC", "TRUE", "FALSE", "UNION",
    ],
    keywordPhrases: ["GROUP BY", "ORDER BY"],
    operators: ["AND", "OR", "NOT", "IN", "IS", "LIKE", "ILIKE", "RLIKE", "JOIN"],
    operatorPhrases: ["IS NULL", "IS NOT NULL"],
    symbolOperators: ["->>", "@>>", "->", "@>", "@?", "::", "!=", "<=", ">=", "||", "=", "<", ">", "+", "-", "*", "/", "%"],
    types: ["VARCHAR", "INTEGER", "DOUBLE", "BOOLEAN", "TIMESTAMP", "DATE", "ARRAY", "NULL"],
    functions: ["COUNT", "SUM", "MIN", "MAX", "AVG"],
    aggregates: ["COUNT", "SUM", "MIN", "MAX", "AVG"],
    systemVariables: [],
    completions: [],
  };

  let catalogue = null;

  function escapeRegex(text) {
    return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  /**
   * Alternation over multi-word phrases, longest first so `LEFT SEMI JOIN`
   * wins over `LEFT JOIN`. Monarch matches word-by-word through its `cases`
   * map, which cannot see a phrase — these rules run before the word rule so
   * the phrase is consumed as one token. Internal spaces match any run of
   * whitespace, because `LEFT  SEMI\n JOIN` is the same SQL.
   */
  function phrasePattern(phrases) {
    if (!phrases || !phrases.length) return null;
    const alternatives = phrases
      .slice()
      .sort((a, b) => b.length - a.length)
      .map((p) => escapeRegex(p).replace(/\s+/g, "\\s+"))
      .join("|");
    return new RegExp("(?:" + alternatives + ")\\b", "i");
  }

  /**
   * Alternation over symbol operators, longest first. This is the rule that
   * fixes `@>>`: the stock grammar's word pattern (`[\w@#$]+`) ate the `@` as
   * an identifier and left `>>` behind as a bitwise shift.
   */
  function symbolPattern(symbols) {
    if (!symbols || !symbols.length) return /[<>=!%&+\-*/|~^]/;
    const alternatives = symbols
      .slice()
      .sort((a, b) => b.length - a.length)
      .map(escapeRegex)
      .join("|");
    return new RegExp("(?:" + alternatives + ")");
  }

  function buildMonarchLanguage(lang) {
    const keywordPhrases = phrasePattern(lang.keywordPhrases);
    const operatorPhrases = phrasePattern(lang.operatorPhrases);

    // Everything but brackets: the states below each decide what their own
    // brackets mean, so they share this and add their own.
    const sql = [
      { include: "@comments" },
      { include: "@whitespace" },
      { include: "@numbers" },
      { include: "@strings" },
      { include: "@complexIdentifiers" },
    ];
    if (operatorPhrases) sql.push([operatorPhrases, "operator"]);
    if (keywordPhrases) sql.push([keywordPhrases, "keyword"]);
    sql.push(
      [/[;,.]/, "delimiter"],
      // System variables (`@@version`) before the symbol rule can claim the @.
      // Written `@[@]` rather than `@@` because Monarch reads `@@` in a pattern
      // as an escape for a single literal `@`, which would leave the first one
      // to fall through to the default token.
      [/@[@][A-Za-z_]\w*/, "predefined"],
      // User variables (`@x`) and internal relations (`$planets`) — identifier
      // starts that the engine's dialect allows but Monaco's default does not.
      [/[@$][A-Za-z_]\w*/, "identifier"],
      // The cast operator is coloured with the type it casts to, so
      // `::INTEGER` reads as one gesture rather than operator-then-word.
      [/::/, "type"],
      [symbolPattern(lang.symbolOperators), "operator"],
      // Call-shaped words first, so a function name only reads as a function
      // where a call could be. Several catalogue entries double as ordinary
      // column names — E, LEFT, RIGHT, DATE, USER, MATCH, POSITION — and
      // colouring a bare `e` as a builtin is worse than missing `E()`.
      [
        /[A-Za-z_]\w*(?=\s*\()/,
        {
          cases: {
            "@operators": "operator",
            "@builtinFunctions": "predefined",
            "@typeKeywords": "type",
            "@keywords": "keyword",
            "@default": "identifier",
          },
        },
      ],
      [
        /[A-Za-z_]\w*/,
        {
          cases: {
            "@operators": "operator",
            "@typeKeywords": "type",
            "@keywords": "keyword",
            "@default": "identifier",
          },
        },
      ],
    );

    // `[` opens an array literal (`['a','b']`) or a subscript (`arr[0]`) —
    // never a bracketed identifier, which is why the stock grammar's T-SQL
    // `[name]` rule had to go.
    const brackets = [/[()[\]]/, "@brackets"];
    const root = [
      // GRAPH_TABLE switches to the graph-pattern states below. Before the
      // word rules, which would otherwise take it as a plain identifier.
      [/graph_table\b/, { token: "keyword", next: "@graphTable" }],
      { include: "@sql" },
      brackets,
    ];

    return {
      defaultToken: "",
      // Keeps token names as keyword.sql / operator.sql / … so the themes
      // defined for the stock `sql` language still match.
      tokenPostfix: ".sql",
      ignoreCase: true,
      brackets: [
        { open: "[", close: "]", token: "delimiter.square" },
        { open: "(", close: ")", token: "delimiter.parenthesis" },
      ],
      keywords: lang.keywords || [],
      operators: lang.operators || [],
      builtinFunctions: lang.functions || [],
      typeKeywords: lang.types || [],
      tokenizer: {
        root: root,
        sql: sql,
        // Brackets inside an expression: nest, and pop back out at the close.
        sqlParen: [
          [/\(/, { token: "@brackets", next: "@push" }],
          [/\)/, { token: "@brackets", next: "@pop" }],
          { include: "@sql" },
          brackets,
        ],

        // ---- GRAPH_TABLE ( <graph> MATCH <pattern> [WHERE ...] COLUMNS (...) )
        //
        // A graph pattern isn't SQL: `(k:Weakness)<-[:EXPLOITS]-(t)` read
        // with the SQL rules is MATCH called as a function, a `:` and a
        // name, and `<` then `-`. These states read it as a pattern: labels
        // in the type colour (they are what kind of thing a vertex is, the
        // way `::INTEGER` is), arrows and their brackets as operators, and
        // MATCH / WHERE / COLUMNS as keywords. Conditions and the COLUMNS
        // list are SQL again. Each state pops at the `)` that closes
        // GRAPH_TABLE, so a malformed pattern can't colour the rest of the
        // editor. The internal form a view keeps, GRAPH_TABLE('g', '...'),
        // goes through graphHead as two strings and a comma.
        graphTable: [
          { include: "@comments" },
          { include: "@whitespace" },
          [/\(/, { token: "@brackets", switchTo: "@graphHead" }],
          [/./, { token: "@rematch", next: "@pop" }],
        ],
        graphHead: [
          [/match\b/, { token: "keyword", switchTo: "@graphPattern" }],
          [/\)/, { token: "@brackets", next: "@pop" }],
          { include: "@sql" },
        ],
        graphPattern: [
          { include: "@comments" },
          { include: "@whitespace" },
          [/where\b/, { token: "keyword", switchTo: "@graphWhere" }],
          [/columns\b/, { token: "keyword", switchTo: "@graphColumns" }],
          [/\(/, { token: "@brackets", next: "@graphVertex" }],
          [/\[/, { token: "operator", next: "@graphEdge" }],
          [/\)/, { token: "@brackets", next: "@pop" }],
          [/\{[\d\s,]*\}/, "operator"],
          [/<-|->|[-<>~]/, "operator"],
          [/,/, "delimiter"],
          { include: "@sql" },
        ],
        graphVertex: [
          [/\)/, { token: "@brackets", next: "@pop" }],
          { include: "@graphElement" },
        ],
        graphEdge: [
          [/\]/, { token: "operator", next: "@pop" }],
          { include: "@graphElement" },
        ],
        // The inside of a vertex or an edge: `[variable] [:label] [WHERE ...]`.
        graphElement: [
          { include: "@comments" },
          { include: "@whitespace" },
          [/::/, "type"],
          [/:\s*[\w$|&!%]+/, "type"],
          [/where\b/, "keyword"],
          [/\(/, { token: "@brackets", next: "@sqlParen" }],
          { include: "@sql" },
        ],
        graphWhere: [
          [/columns\b/, { token: "keyword", switchTo: "@graphColumns" }],
          [/\(/, { token: "@brackets", next: "@sqlParen" }],
          [/\)/, { token: "@brackets", next: "@pop" }],
          { include: "@sql" },
          brackets,
        ],
        graphColumns: [
          [/\(/, { token: "@brackets", switchTo: "@graphColumnList" }],
          [/\)/, { token: "@brackets", next: "@pop" }],
          { include: "@sql" },
        ],
        graphColumnList: [
          [/\(/, { token: "@brackets", next: "@sqlParen" }],
          [/\)/, { token: "@brackets", switchTo: "@graphTail" }],
          { include: "@sql" },
          brackets,
        ],
        // After COLUMNS (...): only the `)` that closes GRAPH_TABLE is left.
        graphTail: [
          [/\)/, { token: "@brackets", next: "@pop" }],
          { include: "@sql" },
          brackets,
        ],
        whitespace: [[/\s+/, "white"]],
        comments: [
          [/--+.*/, "comment"],
          [/\/\*/, { token: "comment.quote", next: "@comment" }],
        ],
        comment: [
          [/[^*/]+/, "comment"],
          [/\*\//, { token: "comment.quote", next: "@pop" }],
          [/./, "comment"],
        ],
        // Underscore digit separators (1_000_000) are dialect-legal, and the
        // Format button emits them — without them here the tokenizer stopped
        // at the first `_` and coloured the rest as an identifier.
        numbers: [
          [/0[xX][0-9a-fA-F_]*/, "number"],
          [
            /((\d[\d_]*(\.[\d_]*)?)|(\.\d[\d_]*))([eE][-+]?\d+)?/,
            "number",
          ],
        ],
        // Single quotes are the only string delimiter in the Opteryx dialect,
        // doubled to escape ('don''t'). Double quotes and backticks quote
        // identifiers, not strings.
        strings: [[/'/, { token: "string", next: "@string" }]],
        string: [
          [/[^']+/, "string"],
          [/''/, "string"],
          [/'/, { token: "string", next: "@pop" }],
        ],
        complexIdentifiers: [
          [/"/, { token: "identifier.quote", next: "@quotedIdentifier" }],
          [/`/, { token: "identifier.quote", next: "@backtickIdentifier" }],
        ],
        quotedIdentifier: [
          [/[^"]+/, "identifier"],
          [/""/, "identifier"],
          [/"/, { token: "identifier.quote", next: "@pop" }],
        ],
        backtickIdentifier: [
          [/[^`]+/, "identifier"],
          [/`/, { token: "identifier.quote", next: "@pop" }],
        ],
      },
    };
  }

  const LANGUAGE_CONFIGURATION = {
    comments: { lineComment: "--", blockComment: ["/*", "*/"] },
    // Monaco's default word pattern treats `@` and `$` as separators, which
    // would make the word under the cursor in `@@vers|` just `vers` — and a
    // completion replacing that range would produce `@@@@version`. The engine's
    // dialect counts both as identifier starts, so the editor should too.
    wordPattern:
      /(-?\d*\.\d\w*)|([^`~!#%^&*()\-=+[{\]}\\|;:'",.<>/?\s]+)/g,
    brackets: [
      ["(", ")"],
      ["[", "]"],
    ],
    autoClosingPairs: [
      { open: "(", close: ")" },
      { open: "[", close: "]" },
      { open: "'", close: "'" },
      { open: '"', close: '"' },
      { open: "`", close: "`" },
    ],
    surroundingPairs: [
      { open: "(", close: ")" },
      { open: "[", close: "]" },
      { open: "'", close: "'" },
      { open: '"', close: '"' },
      { open: "`", close: "`" },
    ],
  };

  async function fetchCatalogue(version) {
    const candidates = ["/js/opteryx-lang.json", "js/opteryx-lang.json"];
    for (const path of candidates) {
      try {
        const resp = await fetch(`${path}?v=${version || "0"}`);
        if (!resp.ok) throw new Error(`Fetch ${path} returned ${resp.status}`);
        return await resp.json();
      } catch (err) {
        console.debug("[opteryx-sql] catalogue fetch failed for", path, err);
      }
    }
    console.warn("[opteryx-sql] using fallback grammar — dialect file not loaded");
    return FALLBACK;
  }

  /**
   * Register the language id and its bracket/comment configuration
   * synchronously, so an editor can be created against it immediately, and
   * return a promise that resolves once the generated grammar has been
   * fetched and installed. Monaco re-tokenizes open models when a tokens
   * provider arrives, so the brief window before that is only uncoloured
   * text, never wrong text.
   */
  function register(monaco, version) {
    const alreadyRegistered = monaco.languages
      .getLanguages()
      .some((l) => l.id === LANGUAGE_ID);
    if (!alreadyRegistered) {
      monaco.languages.register({ id: LANGUAGE_ID });
      monaco.languages.setLanguageConfiguration(
        LANGUAGE_ID,
        LANGUAGE_CONFIGURATION,
      );
    }

    return fetchCatalogue(version).then((lang) => {
      catalogue = lang;
      monaco.languages.setMonarchTokensProvider(
        LANGUAGE_ID,
        buildMonarchLanguage(lang),
      );
      console.log(
        "[opteryx-sql] grammar installed:",
        (lang.keywords || []).length,
        "keywords,",
        (lang.operators || []).length + (lang.operatorPhrases || []).length,
        "word operators,",
        (lang.symbolOperators || []).length,
        "symbol operators,",
        (lang.functions || []).length,
        "functions",
      );
      return lang;
    });
  }

  /**
   * Keyword/operator/type/variable completions, from the same generated file
   * as the grammar — so what highlights and what completes cannot drift apart.
   * Functions come from the signature catalogue instead (see sql_ide.js), which
   * carries the argument help too.
   */
  function getCompletions() {
    if (catalogue && catalogue.completions && catalogue.completions.length) {
      return catalogue.completions;
    }
    return FALLBACK.keywords.map((k) => ({ label: k, detail: "Keyword" }));
  }

  /**
   * Function names from the generated catalogue — the pre-fetch fallback for
   * function completion, until sql_ide.js's signature catalogue resolves.
   */
  function getFunctions() {
    return (catalogue && catalogue.functions) || FALLBACK.functions;
  }

  /**
   * The aggregate subset of getFunctions(). Aggregates have no entry in the
   * signature catalogue (they come from opteryx-core's aggregates.json, which
   * generate_sql_signatures.py doesn't read), so this list is the only way the
   * editor can tell SUM from ABS.
   */
  function getAggregates() {
    return (catalogue && catalogue.aggregates) || FALLBACK.aggregates;
  }

  window.OpteryxSqlLanguage = {
    id: LANGUAGE_ID,
    register: register,
    getCompletions: getCompletions,
    getFunctions: getFunctions,
    getAggregates: getAggregates,
  };
})();
