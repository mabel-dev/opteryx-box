/**
 * APIAdapter class to facilitate API calls.
 * This class automatically handles different environments, methods, and standard error responses.
 */
class APIAdapter {
    /**
     * Create an APIAdapter instance for a specific service.
     * 
     * @param {string} service - The service name, like 'user' or 'data'.
     */
    constructor(service, options = {}) {
        this.service = service;
        this.environment = this.detectEnvironment();
        this.options = options || {};
        this.defaultHeaders = Object.assign({ 'Content-Type': 'application/json' }, this.options.defaultHeaders || {});
        this.baseURLOverride = options.baseURL || null;
        this.debug = Boolean(options.debug);
        // We no longer store token locally - always get from TokenManager
        // Token refresh is now handled by TokenManager class
        this.autoAuthHeader = options.autoAuthHeader !== false; // default true
        this.refreshInProgress = false;
        
        // Listen for token updates from TokenManager
        if (typeof TokenManager !== 'undefined') {
            const tokenManager = TokenManager.getInstance();
            tokenManager.addEventListener('token-updated', (event) => {
                if (this.debug) console.debug('APIAdapter: Token updated event received');
            });
            tokenManager.addEventListener('tokens-cleared', () => {
                if (this.debug) console.debug('APIAdapter: Tokens cleared event received');
            });
        }
    }

    /**
     * Detect the current environment based on the hostname.
     * 
     * @returns {string} - 'local', 'test', or 'production'
     */
    detectEnvironment() {
        const host = window.location.hostname || '';
        if (host === 'localhost' || host === '127.0.0.1') return 'local';
        if (host.indexOf('tst.') >= 0 || host.endsWith('.tst')) return 'test';
        return 'production';
    }

    /**
     * Generate the base URL for API calls based on the environment.
     * 
     * @returns {string} - The base URL.
     */
    getBaseURL() {
        if (this.baseURLOverride) return this.baseURLOverride;
        if (this.environment === 'local') return `http://localhost:8084/${this.service}/`;
        if (this.environment === 'test') return `https://${this.service}.tst.example.com/`;
        return `https://${this.service}.example.com/`;
    }

    /**
     * Get current token from TokenManager
     * @returns {string|null} - Current access token or null
     */
    _getCurrentToken() {
        let token = null;
        if (typeof TokenManager !== 'undefined') {
            const tokenManager = TokenManager.getInstance();
            token = tokenManager.getAccessToken();
        }
        if (!token) {
            try {
                token = sessionStorage.getItem('opteryx_access_token')
                    || sessionStorage.getItem('opteryx_auth_token')
                    || localStorage.getItem('opteryx_auth_token');
            } catch (e) { /* ignore */ }
        }
        if (token && typeof token === 'string') token = token.trim();
        return token || null;
    }

    /**
     * Check if we should attempt a token refresh before making request
     * @returns {Promise<boolean>} - True if token is valid or refresh succeeded
     */
    async _ensureValidToken() {
        if (!this.autoAuthHeader) return true;
        
        if (typeof TokenManager !== 'undefined') {
            const tokenManager = TokenManager.getInstance();
            
            // Check if token is expired or about to expire
            if (tokenManager.isTokenExpiredOrExpiring && tokenManager.isTokenExpiredOrExpiring()) {
                if (this.debug) console.debug('APIAdapter: Token is expired/expiring, attempting refresh');
                
                try {
                    // Request refresh via TokenManager
                    const newToken = await tokenManager.requestRefresh('preemptive');
                    if (this.debug) console.debug('APIAdapter: Token refreshed preemptively');
                    return !!newToken;
                } catch (error) {
                    console.error('APIAdapter: Preemptive refresh failed:', error);
                    return false;
                }
            }
        }
        
        return true;
    }

    /**
     * Make an API request.
     * 
     * @param {string} endpoint - API endpoint with optional templated sections like ':id'.
     * @param {string} method - HTTP method ('GET', 'POST', etc.)
     * @param {object} [payload=null] - Data to send with 'POST', 'PATCH', 'PUT', or 'QUERY'.
     * @param {string} [returnType='json'] - Expected return type ('json', 'csv', 'parquet').
     * @param {object} [params=null] - Object to replace templated sections in the endpoint.
     * @param {object} [queryString=null] - Object representing query string parameters.
     * @returns {Promise} - Promise resolving to the API response.
     */
    async makeRequest(endpoint, method = 'GET', payload = null, returnType = 'json', params = null, queryString = null, opts = {}) {
        // TokenManager handles proactive token refresh, so no need to check token validity here
        
        let templatedEndpoint = endpoint || '';
        if (params) {
            for (const [key, value] of Object.entries(params)) {
                // Replace all occurrences and encode the value. Note the
                // double-backslash: inside a template literal `\b` is a
                // backspace char (U+0008), so the word-boundary anchor needs
                // `\\b` — otherwise `:key` placeholders never match at all.
                const re = new RegExp(`:${key}\\b`, 'g');
                templatedEndpoint = templatedEndpoint.replace(re, encodeURIComponent(String(value)));
            }
        }
        
        // Normalize base and endpoint to avoid double slashes
        const base = this.getBaseURL().replace(/\/$/, '');
        const ep = templatedEndpoint.replace(/^\/?/, '');
        let url = `${base}/${ep}`;
  
        if (queryString) {
            const queryParams = new URLSearchParams(queryString).toString();
            url = `${url}?${queryParams}`;
        }

        const headers = Object.assign({ Accept: 'application/json' }, this.defaultHeaders, (opts.headers || {}));
        
        // Get token from TokenManager (not from local storage)
        // Note: TokenManager handles proactive refresh, so we don't need _ensureValidToken() here
        let tokenToUse = null;
        if (this.autoAuthHeader) {
            tokenToUse = this._getCurrentToken();
            if (this.debug) {
              console.debug('[APIAdapter] Getting token from TokenManager:', tokenToUse ? '✓' : '✗ MISSING');
            }
            if (tokenToUse && !headers['Authorization'] && !headers['authorization']) {
                headers['Authorization'] = `Bearer ${tokenToUse}`;
                if (this.debug) console.debug('[APIAdapter] Authorization header set');
            } else if (!tokenToUse && this.debug) {
                console.debug('[APIAdapter] No token available from TokenManager');
            }
        }
        
        // Allow explicit token override via opts
        if (opts.token !== undefined) {
            tokenToUse = opts.token;
            if (tokenToUse) {
                headers['Authorization'] = `Bearer ${tokenToUse}`;
                if (this.debug) console.debug('[APIAdapter] Authorization header set via opts.token override');
            } else if (this.debug) {
                console.warn('[APIAdapter] opts.token provided but is null/empty');
            }
        }

        let options = {
            method: method,
            headers,
            credentials: opts.credentials || this.options.credentials || 'include',
            signal: null
        };

        // For GET/DELETE, do not send a body (allowed by some servers but not all)
        if (['POST', 'PATCH', 'PUT', 'QUERY'].includes(method)) {
            // If the caller set a form content type, serialize accordingly
            const contentType = (headers['Content-Type'] || headers['content-type'] || '').toLowerCase();
            if (contentType === 'application/x-www-form-urlencoded') {
                if (payload instanceof URLSearchParams) {
                    options.body = payload.toString();
                } else if (typeof payload === 'string') {
                    options.body = payload;
                } else if (payload && typeof payload === 'object') {
                    options.body = new URLSearchParams(payload).toString();
                } else {
                    options.body = '';
                }
            } else if (contentType === 'multipart/form-data') {
                // If multipart, caller must supply a FormData object in payload
                options.body = payload;
                // Let browser set the content-type boundary header automatically (do not set header)
                delete options.headers['Content-Type'];
                delete options.headers['content-type'];
            } else {
                // Default to JSON
                options.body = JSON.stringify(payload);
            }
        }

        // Add a timeout via AbortController if requested
        let controller;
        if (opts.timeout || this.options.timeout) {
            controller = new AbortController();
            const ms = opts.timeout || this.options.timeout;
            options.signal = controller.signal;
            setTimeout(() => controller.abort(), ms);
        }

        if (this.debug) {
            console.debug('APIAdapter.request', { url, options });
            // Print whether Authorization header will be sent (useful for debugging CORS)
            const authHeader = options && options.headers && (options.headers.Authorization || options.headers.authorization);
            console.debug('APIAdapter.Authorization', authHeader ? 'present' : 'MISSING', authHeader ? authHeader.substring(0, 50) + '...' : '');
            if (!authHeader) {
              console.warn('⚠️ APIAdapter WARNING: No Authorization header will be sent!');
              console.warn('⚠️ Token from TokenManager:', this._getCurrentToken() ? 'available' : 'MISSING');
              console.warn('⚠️ autoAuthHeader:', this.autoAuthHeader);
            }
        }

        try {
            const response = await fetch(url, options);

            if (response.status === 401) {
                // Allow override handlers (login flow etc.)
                if (this.options.unauthorizedHandler === false) {
                    // let the caller handle the 401 response (eg: login flow) — return the parsed JSON if possible
                    try { return await response.json(); } catch (e) { return null; }
                }

                // A 401 on the retry means the *freshly minted* token was
                // rejected. That is not evidence the session is dead — the
                // auth service just vouched for us seconds ago — so it is far
                // more likely clock skew on a brand-new token or a genuine
                // resource-level authorization failure. Clearing the session
                // here threw away a working refresh token; surface the 401 to
                // the caller instead and let a truly dead refresh token be
                // detected where it actually shows up, in requestRefresh.
                if (opts._retry) {
                    console.error('APIAdapter: Received 401 even after token refresh; surfacing to caller (session kept)');
                    const error = new Error('Unauthorized after token refresh');
                    error.statusCode = 401;
                    throw error;
                }

                // Token might be expired, attempt refresh
                if (this.autoAuthHeader && typeof TokenManager !== 'undefined') {
                    try {
                        if (this.debug) console.debug('APIAdapter: 401 received, attempting token refresh...');
                        
                        const tokenManager = TokenManager.getInstance();
                        await tokenManager.requestRefresh('401-response');
                        
                        // Retry the original request with new token
                        if (this.debug) console.debug('APIAdapter: Token refreshed, retrying original request');
                        return await this.makeRequest(
                            endpoint, 
                            method, 
                            payload, 
                            returnType, 
                            params, 
                            queryString, 
                            Object.assign({}, opts, { _retry: true })
                        );
                    } catch (refreshError) {
                        // Sign out ONLY when the refresh token itself is dead.
                        // This branch used to fire on every refresh error, so
                        // one auth-service 5xx or a wifi renegotiation after a
                        // laptop wake wiped a perfectly valid refresh token and
                        // bounced every open tab to /login.html — the "random
                        // logout before the token expired" report. TokenManager
                        // already absorbs blips behind a 3-strike counter and a
                        // backoff retry; that design only works if transient
                        // failures are allowed to stay transient here.
                        if (refreshError && refreshError.terminal) {
                            console.error('APIAdapter: Refresh token is no longer valid, signing out:', refreshError);
                            this.handleUnauthorized();
                            return null;
                        }

                        console.warn('APIAdapter: Token refresh temporarily failed, keeping session:', refreshError);
                        const error = new Error('Session refresh temporarily unavailable, please retry');
                        error.statusCode = 401;
                        error.transient = true;
                        error.cause = refreshError;
                        throw error;
                    }
                } else {
                    // No token manager available, just handle as unauthorized
                    this.handleUnauthorized();
                    return null;
                }
            }

            if ([500, 518, 522, 527].includes(response.status)) {
                const error = new Error(`HTTP Error: ${response.status}`);
                error.statusCode = response.status;
                throw error;
            }

            // Any other non-2xx statuses should throw with JSON if possible
            if (response.status >= 400 && response.status < 600) {
                let parsed = null;
                try { parsed = await response.json(); } catch(e) { /* ignore parse */ }
                const error = new Error(parsed && parsed.detail ? parsed.detail : `HTTP Error: ${response.status}`);
                error.statusCode = response.status;
                error.body = parsed;
                throw error;
            }

            if (returnType === 'json') {
                if (response.status === 204) return null;
                // Try to parse JSON even if the content-type header is missing or mismatched.
                try {
                    return await response.json();
                } catch (err) {
                    // Fallback: try to parse as text then JSON.parse, else return text
                    try {
                        const text = await response.text();
                        try {
                            return JSON.parse(text);
                        } catch (e) {
                            // Not JSON, return the raw text so callers can inspect
                            return text;
                        }
                    } catch (e) {
                        throw new Error('Failed to parse response: ' + e.message);
                    }
                }
            } else if (returnType === 'csv') {
                return await response.text();
            } else if (returnType === 'parquet') {
                return await response.arrayBuffer();
            } else {
                throw new Error(`Unsupported return type: ${returnType}`);
            }
        } catch (error) {
            if (error.name === 'AbortError') {
                const timeoutError = new Error(`Request timeout after ${opts.timeout || this.options.timeout}ms`);
                timeoutError.name = 'TimeoutError';
                timeoutError.statusCode = 408;
                throw timeoutError;
            }
            throw error;
        }
    }

    /**
     * Perform a GET request.
     * @param {string} endpoint - The API endpoint.
     * @param {object} [params=null] - Object to replace templated sections in the endpoint.
     * @param {object} [queryString=null] - Object representing query string parameters.
     */
    async get(endpoint, params = null, queryString = null, opts = {}) {
        return await this.makeRequest(endpoint, 'GET', null, 'json', params, queryString, opts);
    }

    /**
     * Perform a POST request.
     *
     * @param {string} endpoint - The API endpoint
     * @param {object} payload - Data to send
     * @param {string} [returnType='json'] - Expected return type ('json', 'csv', 'parquet')
     */
    async post(endpoint, payload, returnType = 'json', opts = {}) {
        return await this.makeRequest(endpoint, 'POST', payload, returnType, null, null, opts);
    }

    /**
     * Convenience POST for urlencoded form (token endpoint etc.)
     * @param {string} endpoint
     * @param {object|string|URLSearchParams} payload
     * @param {string} [returnType='json']
     * @param {object} [opts]
     */
    async postForm(endpoint, payload, returnType = 'json', opts = {}) {
        const headers = Object.assign({}, (opts.headers || {}), { 'Content-Type': 'application/x-www-form-urlencoded' });
        return await this.makeRequest(endpoint, 'POST', payload, returnType, null, null, Object.assign({}, opts, { headers }));
    }

    /**
     * Perform a custom QUERY request.
     *
     * @param {string} endpoint - The API endpoint
     * @param {object} payload - Data to send
     * @param {string} [returnType='json'] - Expected return type ('json', 'csv', 'parquet')
     */
    async query(endpoint, payload, returnType = 'json', opts = {}) {
        // query is a semantic alias of POST; keep backward compatibility
        return await this.makeRequest(endpoint, 'POST', payload, returnType, null, null, opts);
    }

    /**
     * Perform a DELETE request.
     * @param {string} endpoint - The API endpoint.
     */
    async delete(endpoint, opts = {}) {
        return await this.makeRequest(endpoint, 'DELETE', null, 'json', null, null, opts);
    }

    /**
     * Perform a PATCH request.
     * @param {string} endpoint - The API endpoint.
     * @param {object} payload - Data to send.
     */
    async patch(endpoint, payload, opts = {}) {
        return await this.makeRequest(endpoint, 'PATCH', payload, 'json', null, null, opts);
    }

    /**
     * Perform a PUT request.
     * @param {string} endpoint - The API endpoint.
     * @param {object} payload - Data to send.
     */
    async put(endpoint, payload, opts = {}) {
        return await this.makeRequest(endpoint, 'PUT', payload, 'json', null, null, opts);
    }

    /**
     * Set the bearer token used by this adapter instance. This will be included in requests
     * when makeRequest is called unless overridden by `opts.token`.
     * @param {string} token
     */
    setToken(token) {
        // Deprecated - tokens should be managed by TokenManager
        console.warn('APIAdapter.setToken is deprecated. Tokens should be managed via TokenManager.');
    }

    /**
     * Clears the stored token and disables automatic Authorization header inclusion for this instance.
     */
    clearToken() {
        // Deprecated - tokens should be managed by TokenManager
        console.warn('APIAdapter.clearToken is deprecated. Tokens should be managed via TokenManager.');
    }

    /**
     * Clear all stored tokens and redirect to login.
     * Handles unauthorized state by delegating to TokenManager if available.
     */
    handleUnauthorized() {
        if (this.debug) console.debug('APIAdapter: Handling unauthorized state');

        // Clear tokens regardless of how the caller wants the unauthorized state surfaced
        if (typeof TokenManager !== 'undefined') {
            TokenManager.getInstance().clearTokens();
        } else {
            // No TokenManager on this page, so nothing here has actually
            // tested the refresh token — the 401 that got us here only says
            // the *access* token was rejected, which is the ordinary expired
            // -token case. Dropping the refresh token too used to sign the
            // user out of every tab the moment they reloaded a page that
            // forgot to load token_manager.js (settings, permissions,
            // billing, manage-dataset all did). Clear only the access token
            // and let the login page re-establish one; a genuinely dead
            // refresh token is detected in TokenManager.requestRefresh, on
            // the pages that can actually detect it.
            sessionStorage.removeItem('opteryx_access_token');
            sessionStorage.removeItem('opteryx_access_token_issued_at');
            sessionStorage.removeItem('opteryx_token_expires_at');
            // Legacy access-token keys _getCurrentToken() falls back to —
            // leaving them behind resurrects the rejected bearer token on the
            // next request. Neither is the refresh token.
            sessionStorage.removeItem('opteryx_auth_token');
            localStorage.removeItem('opteryx_auth_token');
        }

        // Let a caller-supplied handler take over instead of the default redirect
        if (typeof this.options.unauthorizedHandler === 'function') {
            this.options.unauthorizedHandler();
            return;
        }

        // Only redirect if we're not already on the login page
        if (!window.location.pathname.includes('login.html')) {
            try { window.location.href = '/login.html'; } catch (e) { /* ignore */ }
        }
    }

}
