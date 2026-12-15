/* share-link.js — the compact form of a query in a link: /studio/?q=…
 *
 * `q` is the SQL as UTF-8, raw-DEFLATE compressed, then base64url without
 * padding: 25-40% shorter than the readable, percent-encoded `?query=` form
 * for a typical query (more for long ones), and only [A-Za-z0-9_-], so
 * Markdown, chat apps and blog editors leave it alone. The browser does the compression natively (CompressionStream /
 * DecompressionStream "deflate-raw"); Python's zlib with wbits=-15 makes the
 * same bytes (scripts/build_dataset_pages.py).
 *
 * Encoding hides nothing: anyone can decode it. What makes a link safe is
 * that Studio decodes it and then applies the same single-read-only-SELECT
 * check (sql-readonly.js) as `?query=`, and never runs it for you.
 *
 * Works in the browser (window.OpteryxShareLink) and in Node 18+ (require),
 * where the tests run.
 */
(function (root) {
  "use strict";

  // A link has no business carrying more SQL than this; it also bounds what a
  // hostile `q` can inflate to.
  var MAX_SQL_CHARS = 100000;

  function toBase64Url(bytes) {
    var bin = "";
    for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }

  function fromBase64Url(text) {
    if (!/^[A-Za-z0-9_-]+$/.test(text)) throw new Error("not base64url");
    var b64 = text.replace(/-/g, "+").replace(/_/g, "/");
    while (b64.length % 4) b64 += "=";
    var bin = atob(b64);
    var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function supported() {
    return typeof CompressionStream === "function" && typeof DecompressionStream === "function";
  }

  async function readAll(stream, limitBytes) {
    var reader = stream.getReader();
    var chunks = [];
    var total = 0;
    for (;;) {
      var step = await reader.read();
      if (step.done) break;
      total += step.value.length;
      if (limitBytes && total > limitBytes) {
        try {
          await reader.cancel();
        } catch (e) {
          /* already closed */
        }
        throw new Error("decoded query is too long");
      }
      chunks.push(step.value);
    }
    var out = new Uint8Array(total);
    var at = 0;
    chunks.forEach(function (c) {
      out.set(c, at);
      at += c.length;
    });
    return out;
  }

  async function encode(sql) {
    if (!supported()) throw new Error("this browser can't compress links");
    var input = new Blob([new TextEncoder().encode(String(sql))]).stream();
    var bytes = await readAll(input.pipeThrough(new CompressionStream("deflate-raw")));
    return toBase64Url(bytes);
  }

  async function decode(q) {
    if (!supported()) throw new Error("this browser can't open compressed links");
    var input = new Blob([fromBase64Url(String(q))]).stream();
    // UTF-8 is at most 4 bytes a character.
    var bytes = await readAll(input.pipeThrough(new DecompressionStream("deflate-raw")), MAX_SQL_CHARS * 4);
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  }

  // base64url JSON of a Studio chart config (sql_ide.js saveChartConfig's shape).
  function encodeChart(config) {
    return toBase64Url(new TextEncoder().encode(JSON.stringify(config)));
  }

  /* The full link: /studio/?q=…[&chart=…][&from=…]. `origin` defaults to
     this page's; `from` tags where the link was made, for attribution.js
     (Share query passes "share"). */
  async function studioLink(sql, chart, origin, from) {
    var params = new URLSearchParams();
    params.set("q", await encode(sql));
    if (chart) params.set("chart", encodeChart(chart));
    if (from) params.set("from", from);
    var base = origin || (typeof location !== "undefined" ? location.origin : "https://opteryx.app");
    return base + "/studio/?" + params.toString();
  }

  // Snippets for putting a link in a blog post or README: an "Open in
  // Opteryx" badge, the same idea as "Open in Colab".
  var BADGE_URL = "https://opteryx.app/img/open-in-opteryx.svg";
  function markdownBadge(url) {
    return "[![Open in Opteryx](" + BADGE_URL + ")](" + url + ")";
  }
  function htmlBadge(url) {
    var href = String(url).replace(/&/g, "&amp;").replace(/"/g, "&quot;");
    return '<a href="' + href + '"><img src="' + BADGE_URL + '" alt="Open in Opteryx" height="20"></a>';
  }

  var api = {
    supported: supported,
    encode: encode,
    decode: decode,
    encodeChart: encodeChart,
    studioLink: studioLink,
    markdownBadge: markdownBadge,
    htmlBadge: htmlBadge,
    MAX_SQL_CHARS: MAX_SQL_CHARS,
  };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.OpteryxShareLink = api;
})(typeof window !== "undefined" ? window : this);
