/* session-boot.js — start the token lifecycle on every authenticated page.
 *
 * TokenManager.initialize() is what turns the stored refresh token back into
 * a live access token and arms the proactive-refresh timer. Nothing ever
 * called it: every page loaded token_manager.js and then relied on a request
 * 401ing to trigger a refresh. That "works" only where TokenManager is
 * actually loaded — and only at the cost of a failed round trip per expired
 * token, with no timer keeping the token alive while the page sits open.
 *
 * Load this immediately after token_manager.js + api_adapter.js. It is
 * deliberately fire-and-forget: page code that races ahead of the refresh
 * still recovers, because APIAdapter's 401 path calls requestRefresh() and
 * TokenManager dedupes concurrent refreshes onto one in-flight promise.
 * Pages that want to wait can await `window.opteryxSessionReady`.
 */
(function () {
    if (typeof TokenManager === "undefined") {
        // Nothing to boot. Left as a resolved promise so callers can await it
        // unconditionally.
        window.opteryxSessionReady = Promise.resolve();
        console.warn(
            "[session-boot] TokenManager not loaded — no proactive refresh " +
                "on this page. Load /vendor/pulsar/token_manager.js before " +
                "/vendor/pulsar/api_adapter.js.",
        );
        return;
    }

    // Never rejects: a failed initialization is not fatal (TokenManager keeps
    // the session and rearms with backoff on transient failures, and clears it
    // itself when the refresh token is genuinely dead). Rejecting here would
    // only produce unhandled rejections on pages that don't await this.
    window.opteryxSessionReady = TokenManager.getInstance()
        .initialize()
        .catch((error) => {
            console.warn("[session-boot] Session initialization failed", error);
        });
})();
