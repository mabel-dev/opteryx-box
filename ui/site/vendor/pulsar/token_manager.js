/**
 * TokenManager - Centralized token management for OAuth2 refresh flow
 *
 * Responsibilities:
 * - Store and manage refresh token (single source of truth)
 * - Proactively refresh access token before expiry
 * - Handle manual refresh requests from APIs
 * - Coordinate refresh across multiple tabs
 * - Emit events when tokens are updated
 */

/**
 * Error thrown by refresh attempts.
 *
 * `terminal` is the field callers must branch on. It means "the refresh token
 * itself is dead — this session cannot be recovered", and only that. Every
 * other failure (5xx, network drop, abort, timeout) is transient: the session
 * is still perfectly valid and a caller MUST NOT sign the user out over it.
 *
 * This distinction is the whole point of the type. APIAdapter used to catch
 * any thrown refresh error and immediately clear the session, so a single
 * auth-service blip or a wifi renegotiation after a laptop wake logged the
 * user out with a valid refresh token still in hand — the "random logout
 * before the token expired" symptom. The 3-strike counter below was designed
 * to absorb exactly those blips and never got the chance.
 */
class TokenRefreshError extends Error {
  constructor(message, { terminal = false, status = null } = {}) {
    super(message);
    this.name = "TokenRefreshError";
    this.terminal = terminal;
    this.status = status;
  }
}

class TokenManager extends EventTarget {
  static _instance = null;

  /**
   * Fallback backend hostnames, used when no `window.OPTERYX_CONFIG` has been
   * injected by /config.js. Same shape and defaults as the app pages carry.
   *
   * A class static rather than a module-level `const` on purpose: this file
   * is loaded as a classic script, so a top-level binding would sit in the
   * shared global lexical scope and clash with a page that declares its own
   * DEFAULT_OPTERYX_CONFIG.
   */
  static DEFAULT_OPTERYX_CONFIG = {
    AUTH_BASE_URL: "https://authenticate.opteryx.app",
  };

  /**
   * Get singleton instance
   */
  static getInstance() {
    if (!TokenManager._instance) {
      TokenManager._instance = new TokenManager();
    }
    return TokenManager._instance;
  }

  constructor() {
    super();
    if (TokenManager._instance) {
      throw new Error("Use TokenManager.getInstance() instead of new");
    }

    // Configuration
    // Runtime configuration (use injected `window.OPTERYX_CONFIG` when
    // present, otherwise fall back to this default) — same pattern the app
    // pages use. An injected OPTERYX_CONFIG *replaces* the defaults rather
    // than merging, so the `||` fallback keeps a config that omits the key
    // resolving to the production host instead of `undefined`.
    this.authBaseURL =
      (typeof window !== "undefined" &&
        window.OPTERYX_CONFIG &&
        typeof window.OPTERYX_CONFIG === "object" &&
        window.OPTERYX_CONFIG.AUTH_BASE_URL) ||
      TokenManager.DEFAULT_OPTERYX_CONFIG.AUTH_BASE_URL;
    this.refreshThreshold = 0.8; // Refresh at 80% of token lifetime
    this.maxRefreshFailures = 3;

    // Backoff schedule for retrying a *transient* refresh failure. Without
    // this a single failed proactive refresh went dark: _scheduleRefresh was
    // only ever called on success, so nothing rearmed the timer and expiry
    // became certain. Everything then funnelled into the 401-driven refresh
    // path — often while the network was still flaky, which was the very
    // condition that broke the first attempt.
    this.retryDelays = [5000, 15000, 45000, 120000];

    // State
    this.refreshTimer = null;
    this.refreshPromise = null;
    this.refreshFailureCount = 0;
    this.retryAttempt = 0;
    this.isInitialized = false;
    this.isRefreshing = false;

    // Listen for token updates from other tabs
    window.addEventListener("storage", (e) => {
      if (e.key === "opteryx_refresh_token") {
        console.log("[TokenManager] Refresh token updated by another tab");
        if (e.newValue) {
          // Update local state but don't trigger refresh
          this._handleCrossTabUpdate();
        } else {
          // Token was cleared in another tab
          this.clearTokens();
        }
      }
    });

    console.log("[TokenManager] Instance created");
  }

  /**
   * Initialize token manager with tokens from storage
   */
  async initialize() {
    if (this.isInitialized) {
      console.log("[TokenManager] Already initialized");
      return;
    }

    console.log("[TokenManager] Initializing...");

    const refreshToken = localStorage.getItem("opteryx_refresh_token");
    const accessToken = sessionStorage.getItem("opteryx_access_token");
    const expiresAt = sessionStorage.getItem("opteryx_token_expires_at");

    if (!refreshToken) {
      console.warn("[TokenManager] No refresh token found");
      this.isInitialized = true;
      return;
    }

    console.log("[TokenManager] Found tokens in storage");

    // Is the access token in sessionStorage usable right now?
    // Note: sessionStorage is per-tab and cleared when the tab/browser closes,
    // so after a browser restart (or a fresh tab) both accessToken and expiresAt
    // are gone even though the refresh token in localStorage survives — that is
    // exactly what "remember me" persists. We must NOT fall through in that case,
    // or the app bounces to login with a still-valid refresh token in hand.
    const now = Date.now();
    const expiresAtMs = expiresAt ? parseInt(expiresAt) : null;
    const accessTokenUsable = !!accessToken && (!expiresAtMs || now < expiresAtMs);

    if (accessTokenUsable) {
      // We have a live access token — just schedule the proactive refresh.
      if (expiresAtMs) {
        console.log(
          "[TokenManager] Token expires at:",
          new Date(expiresAtMs).toISOString(),
        );
        this._scheduleRefresh(expiresAtMs);
      } else {
        // No expiry stored but we have an access token - schedule conservative refresh
        console.warn(
          "[TokenManager] No expiry time stored, scheduling conservative refresh",
        );
        this._scheduleRefresh(now + 300000); // 5 minutes from now
      }
    } else {
      // No usable access token (missing or expired) but we DO have a refresh
      // token: mint a new access token now so the app can proceed without
      // redirecting to login. Covers both an expired stored token and a fresh
      // tab / browser restart under "remember me".
      console.log(
        "[TokenManager] No usable access token; refreshing from stored refresh token",
      );
      try {
        await this.requestRefresh("initialization");
      } catch (error) {
        console.error(
          "[TokenManager] Failed to refresh during initialization:",
          error,
        );
      }
    }

    this.isInitialized = true;
    console.log("[TokenManager] Initialization complete");
  }

  /**
   * Store tokens from OAuth flow (called by migrate page)
   */
  setTokens(accessToken, refreshToken, expiresAt) {
    console.log("[TokenManager] Setting tokens from OAuth");

    // A fresh set of tokens invalidates any accumulated failure history —
    // otherwise strikes from an old session persist into the new one and the
    // next two hiccups sign the user straight back out.
    this.refreshFailureCount = 0;
    this.retryAttempt = 0;

    // Store refresh token in localStorage (shared across tabs)
    if (refreshToken) {
      localStorage.setItem("opteryx_refresh_token", refreshToken);
    }

    // Store access token in sessionStorage
    if (accessToken) {
      sessionStorage.setItem("opteryx_access_token", accessToken);
      sessionStorage.setItem("opteryx_access_token_issued_at", Date.now());
    }

    let expiresAtMs = null;
    if (expiresAt) {
      // Ensure expiresAt is in milliseconds
      expiresAtMs =
        expiresAt.toString().length === 10
          ? expiresAt * 1000
          : parseInt(expiresAt);
      sessionStorage.setItem("opteryx_token_expires_at", expiresAtMs);
      console.log(
        "[TokenManager] Token expires at:",
        new Date(expiresAtMs).toISOString(),
      );
    }

    // Schedule proactive refresh with the calculated milliseconds value
    if (expiresAtMs) {
      this._scheduleRefresh(expiresAtMs);
    } else if (accessToken) {
      // No expiry provided, schedule conservative refresh
      console.warn(
        "[TokenManager] No expiry provided, scheduling conservative refresh",
      );
      this._scheduleRefresh(Date.now() + 300000); // 5 minutes from now
    }

    // Emit event for listeners
    this.dispatchEvent(
      new CustomEvent("token-updated", {
        detail: { accessToken },
      }),
    );

    console.log("[TokenManager] Tokens stored successfully");
  }

  /**
   * Get current access token
   */
  getAccessToken() {
    return sessionStorage.getItem("opteryx_access_token");
  }

  /**
   * Check if a refresh token exists
   */
  hasRefreshToken() {
    return !!localStorage.getItem("opteryx_refresh_token");
  }

  /**
   * Check if token is expired or about to expire
   */
  isTokenExpiredOrExpiring() {
    const expiresAt = sessionStorage.getItem("opteryx_token_expires_at");
    if (!expiresAt) return true;

    const expiresAtMs = parseInt(expiresAt);
    const now = Date.now();
    const timeUntilExpiry = expiresAtMs - now;

    // Consider token expired if within 30 seconds of expiry
    return timeUntilExpiry < 30000;
  }

  /**
   * Request a token refresh (called by APIs on 401)
   * Returns a promise that resolves when refresh completes
   * Multiple concurrent calls share the same refresh promise
   */
  async requestRefresh(trigger = "manual") {
    console.log("[TokenManager] Refresh requested (trigger: " + trigger + ")");

    // If refresh is already in progress, return the existing promise
    if (this.refreshPromise) {
      console.log(
        "[TokenManager] Refresh already in progress, returning existing promise",
      );
      return this.refreshPromise;
    }

    // Start new refresh
    this.refreshPromise = this._performRefresh(trigger).finally(() => {
      this.refreshPromise = null;
      this.isRefreshing = false;
    });

    return this.refreshPromise;
  }

  /**
   * Clear all tokens and redirect to login
   */
  clearTokens() {
    console.log("[TokenManager] Clearing all tokens");

    this._stopRefreshTimer();

    localStorage.removeItem("opteryx_refresh_token");
    sessionStorage.removeItem("opteryx_access_token");
    sessionStorage.removeItem("opteryx_access_token_issued_at");
    sessionStorage.removeItem("opteryx_token_expires_at");
    // login.js still writes these legacy keys, and APIAdapter._getCurrentToken
    // falls back to them. Leaving them behind meant a cleared session could
    // resurrect a stale bearer token on the next request.
    sessionStorage.removeItem("opteryx_auth_token");
    localStorage.removeItem("opteryx_auth_token");

    this.dispatchEvent(new CustomEvent("tokens-cleared"));

    // Only redirect if we're not already on the login page and not in dev mode
    const isDev =
      new URLSearchParams(window.location.search).get("dev") === "1";
    if (!isDev && !window.location.pathname.includes("login.html")) {
      window.location.href = "/login.html";
    }
  }

  /**
   * Perform the actual token refresh.
   *
   * Serialized across tabs with the Web Locks API: the server rotates the
   * refresh token on every use, so if two tabs refresh concurrently with the
   * same token the server consumes it on the first request and 401s the
   * second — which used to count as a failure and could sign everyone out.
   * Holding a shared lock (and re-reading the token *inside* it) guarantees
   * each refresh uses whatever token the previous holder rotated to.
   */
  async _performRefresh(trigger) {
    const run = async () => {
      this.isRefreshing = true;
      // Signal listeners (e.g. the header indicator dot) that a refresh is
      // in flight, and always signal completion in the finally.
      this.dispatchEvent(new CustomEvent("refresh-started", { detail: { trigger } }));
      try {
        return await this._runRefresh(trigger, 0);
      } catch (error) {
        // A transient failure leaves a valid session with no armed timer, so
        // rearm one here with backoff. Terminal failures are not retried —
        // the refresh token is gone or rejected, and hammering it just
        // repeats a request that cannot succeed.
        if (!(error && error.terminal) && this.hasRefreshToken()) {
          this._scheduleRetry();
        }
        throw error;
      } finally {
        this.isRefreshing = false;
        this.dispatchEvent(new CustomEvent("refresh-ended", { detail: { trigger } }));
      }
    };

    if (
      typeof navigator !== "undefined" &&
      navigator.locks &&
      typeof navigator.locks.request === "function"
    ) {
      return navigator.locks.request("opteryx_token_refresh", run);
    }
    return run();
  }

  async _runRefresh(trigger, attempt) {
    // Read the refresh token FRESH here (inside the cross-tab lock) so a tab
    // that waited on the lock picks up whatever token the previous holder
    // rotated to, not a stale one.
    const refreshToken = localStorage.getItem("opteryx_refresh_token");

    if (!refreshToken) {
      console.error("[TokenManager] No refresh token available");
      this.clearTokens();
      throw new TokenRefreshError("No refresh token available", {
        terminal: true,
      });
    }

    console.log(
      "[TokenManager] Starting refresh (trigger: " + trigger + ")",
    );

    try {
      const url = `${this.authBaseURL}/token?trigger=${encodeURIComponent(trigger)}`;

      const formData = new URLSearchParams();
      formData.append("grant_type", "refresh_token");
      formData.append("refresh_token", refreshToken);

      const response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: formData,
      });

      if (response.status === 401 || response.status === 403) {
        // If another tab rotated the refresh token while ours was in flight,
        // this 401 only means we used a stale token — retry ONCE with the
        // current one instead of counting a failure or signing out.
        const current = localStorage.getItem("opteryx_refresh_token");
        if (attempt === 0 && current && current !== refreshToken) {
          console.warn(
            "[TokenManager] Refresh rejected but the token was rotated by " +
              "another tab; retrying with the current token",
          );
          return this._runRefresh(trigger + "-rotated", attempt + 1);
        }

        console.error(
          "[TokenManager] Refresh token invalid or expired (status: " +
            response.status +
            ")",
        );
        this.refreshFailureCount++;
        const exhausted = this.refreshFailureCount >= this.maxRefreshFailures;
        if (exhausted) {
          console.error(
            "[TokenManager] Max refresh failures reached, clearing tokens",
          );
          this.clearTokens();
        }
        // Only the strike that exhausts the budget is terminal. The earlier
        // ones leave the stored refresh token in place, so callers must keep
        // the session and let a later attempt succeed — a lone rejected
        // refresh is not proof the session is dead.
        throw new TokenRefreshError("Refresh token invalid", {
          terminal: exhausted,
          status: response.status,
        });
      }

      if (!response.ok) {
        // Transient / server-side error (5xx, 429, gateway, …). This is NOT
        // an invalid token, so it must NOT count toward the sign-out
        // threshold or clear the session. Keep the existing tokens; the
        // proactive timer or the next 401-triggered retry will try again.
        const errorText = await response.text().catch(() => "");
        console.error(
          "[TokenManager] Transient refresh failure (status: " +
            response.status +
            "), keeping session:",
          errorText,
        );
        throw new TokenRefreshError(`Refresh failed: ${response.status}`, {
          terminal: false,
          status: response.status,
        });
      }

      const data = await response.json();
      console.log("[TokenManager] Refresh successful");

      // Reset failure count on success
      this.refreshFailureCount = 0;
      this.retryAttempt = 0;

      // Store new tokens
      const expiresAtMs = Date.now() + data.expires_in * 1000;
      sessionStorage.setItem("opteryx_access_token", data.access_token);
      sessionStorage.setItem("opteryx_access_token_issued_at", Date.now());
      sessionStorage.setItem("opteryx_token_expires_at", expiresAtMs);

      // Persist the rotated refresh token so every tab uses the latest one.
      if (data.refresh_token) {
        localStorage.setItem("opteryx_refresh_token", data.refresh_token);
      }

      // Schedule next proactive refresh
      this._scheduleRefresh(expiresAtMs);

      // Emit event for listeners
      this.dispatchEvent(
        new CustomEvent("token-updated", {
          detail: { accessToken: data.access_token },
        }),
      );

      return data.access_token;
    } catch (error) {
      console.error("[TokenManager] Refresh error:", error);
      // Anything not already typed reached us from fetch itself — a dropped
      // connection, a DNS failure, an abort. None of those say anything about
      // whether the refresh token is still good, so they are transient.
      if (error instanceof TokenRefreshError) throw error;
      throw new TokenRefreshError(
        error && error.message ? error.message : "Refresh failed",
        { terminal: false },
      );
    }
  }

  /**
   * Schedule proactive refresh before token expires
   */
  _scheduleRefresh(expiresAt) {
    this._stopRefreshTimer();

    if (!expiresAt) {
      console.warn("[TokenManager] No expiry time, cannot schedule refresh");
      return;
    }

    const expiresAtMs = parseInt(expiresAt);
    const now = Date.now();
    const lifetime = expiresAtMs - now;

    if (lifetime <= 0) {
      console.warn(
        "[TokenManager] Token already expired, refreshing immediately",
      );
      this.requestRefresh("expired").catch(console.error);
      return;
    }

    // Calculate refresh time based on threshold (80% of lifetime)
    const refreshIn = Math.max(0, Math.floor(lifetime * this.refreshThreshold));
    const refreshAt = new Date(now + refreshIn);

    console.log(
      "[TokenManager] Token expires in " + Math.round(lifetime / 1000) + "s",
    );
    console.log(
      "[TokenManager] Scheduling proactive refresh in " +
        Math.round(refreshIn / 1000) +
        "s (at " +
        refreshAt.toISOString() +
        ")",
    );

    this.refreshTimer = setTimeout(() => {
      console.log("[TokenManager] Proactive refresh timer fired");
      this.requestRefresh("proactive").catch(console.error);
    }, refreshIn);
  }

  /**
   * Rearm the refresh timer after a transient failure, with backoff.
   *
   * Shares the single `refreshTimer` slot with _scheduleRefresh on purpose: a
   * refresh that succeeds from any other trigger calls _scheduleRefresh, which
   * stops this timer and replaces it with the normal proactive one. There is
   * never more than one pending refresh.
   */
  _scheduleRetry() {
    if (this.retryAttempt >= this.retryDelays.length) {
      // Out of retries. Keep the session — the tokens may still be good and a
      // user action (or a focus/visibility refresh) can revive it — but stop
      // waking up on a schedule to retry something that keeps failing.
      console.warn(
        "[TokenManager] Retry budget exhausted; keeping session, no further " +
          "scheduled retries until the next successful refresh",
      );
      return;
    }

    const delay = this.retryDelays[this.retryAttempt];
    this.retryAttempt++;
    this._stopRefreshTimer();

    console.warn(
      "[TokenManager] Transient refresh failure; retrying in " +
        Math.round(delay / 1000) +
        "s (attempt " +
        this.retryAttempt +
        "/" +
        this.retryDelays.length +
        ")",
    );

    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      this.requestRefresh("retry").catch(() => {
        /* _performRefresh already scheduled the next retry */
      });
    }, delay);
  }

  /**
   * Stop the refresh timer
   */
  _stopRefreshTimer() {
    if (this.refreshTimer) {
      console.log("[TokenManager] Stopping refresh timer");
      clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
    }
  }

  /**
   * Handle cross-tab updates
   */
  _handleCrossTabUpdate() {
    console.log("[TokenManager] Syncing with cross-tab update");
    // Just update the timer based on current expiry
    const expiresAt = sessionStorage.getItem("opteryx_token_expires_at");
    if (expiresAt) {
      this._scheduleRefresh(parseInt(expiresAt));
    }
  }
}

// Export for use in other scripts
window.TokenManager = TokenManager;
window.TokenRefreshError = TokenRefreshError;
