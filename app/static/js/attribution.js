/* attribution.js — where a visitor first came to opteryx.app from.
 *
 * Recorded once, on the first opteryx.app page a browser loads, and kept for
 * 90 days (first touch). Studio sends it with each query as
 * client_info.attribution; jobs.opteryx copies a sanitised version onto the
 * query's audit record, and the acquisition funnel joins that to sign-ups
 * (ops.auth_events) by identity.
 *
 * What it records — and nothing else:
 *   src      why they came: an explicit ?from= tag on the link they followed
 *            (fieldnote, docs, share, hero, dataset, ...), else "search" for a
 *            search engine, "referral" for any other site, "direct" for none;
 *   landing  the path they arrived on (no query string: it can hold SQL);
 *   ref      the referring site's host name only, never its full URL;
 *   at       the date (no time).
 * Stored in this browser's localStorage; no cookie, nothing sent anywhere
 * until the person signs in and runs a query.
 *
 * jobs.opteryx accepts only these keys in these shapes (_ATTRIBUTION_FIELDS
 * in app/routes/v1/interface.py); keep the two in step.
 */
(function () {
  "use strict";
  var KEY = "opteryx_first_touch";
  var TTL_DAYS = 90;
  var SRC_RE = /^[a-z][a-z0-9_-]{0,31}$/;
  var SEARCH_HOSTS = /(^|\.)(google|bing|duckduckgo|yahoo|ecosia|baidu|yandex|brave|kagi|startpage)\./;

  function read() {
    try {
      var raw = JSON.parse(localStorage.getItem(KEY) || "null");
      if (!raw || typeof raw !== "object") return null;
      var age = (Date.now() - Date.parse(raw.at)) / 86400000;
      return age >= 0 && age <= TTL_DAYS ? raw : null;
    } catch (e) {
      return null;
    }
  }

  function referrerHost() {
    try {
      if (!document.referrer) return "";
      var host = new URL(document.referrer).hostname.toLowerCase();
      return host === location.hostname ? "" : host;
    } catch (e) {
      return "";
    }
  }

  function capture() {
    if (read()) return;
    var params = new URLSearchParams(location.search);
    var tag = (params.get("from") || "").toLowerCase();
    var ref = referrerHost();
    var src = SRC_RE.test(tag)
      ? tag
      : ref && SEARCH_HOSTS.test(ref)
        ? "search"
        : ref
          ? "referral"
          : "direct";
    var landing = location.pathname.replace(/[^A-Za-z0-9/_.-]/g, "").slice(0, 80) || "/";
    var record = { src: src, landing: landing, at: new Date().toISOString().slice(0, 10) };
    if (/^[a-z0-9.-]{1,80}$/.test(ref)) record.ref = ref;
    try {
      localStorage.setItem(KEY, JSON.stringify(record));
    } catch (e) {
      /* private mode: this visit just goes unattributed */
    }
  }

  capture();
  window.OpteryxAttribution = {
    get: function () {
      return read();
    },
  };
})();
