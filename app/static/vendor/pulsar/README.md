Pulsar - Small front-end utilities

This folder contains a small set of helper utilities used by older projects (state management, hooks/events, a router, card UI helper, autocomplete, and an API adapter).

Summary of changes made (2025-12-10):

- `state.js` -> Rewritten to an ES6 `StateManager` class. Added `subscribe` and `replaceState`. `setState` accepts a function or partial object and merges shallowly. Dispatches a `CustomEvent` on window and notifies subscribers. Exported `PulsarState` globally as `{ StateManager, createState }` for compatibility.

- `events.js` -> Rewritten as a closure-based `Hooks` object using `Map`. Added `remove`, `once`, and `clear` methods, and kept `window.Hooks` for backward compatibility.

- `router.js` -> Fixed async handling, improved error handling, escaped route selectors when possible, and guarded calls to `setVisibility` & `setInnerHtml` to avoid runtime errors. Also dispatches a `pageError` event on error.

- `api_adapter.js` -> Added options to `APIAdapter` to support debugging, timeouts, default headers, and base URL override. Improved error handling and removed broken/duplicated usage examples.

- `auto_complete.js` -> Improved safety and accessibility: debounced input, named handlers for cleanup (returns `{ destroy() }`), use `event.key`, safe DOM construction instead of `innerHTML`, ARIA roles, and sanitized highlighting.

- `card.js` -> Avoided `innerHTML` by constructing DOM nodes for card body data to reduce risk of XSS. Added `clear()` and `update()` helpers.

Migration notes and next steps:

- If code uses the old `StateManager` Proxy `setState` signature, it should be updated to the new `StateManager.setState()` or remain compatible by using `createState()`.

- If your code relied on `console.log` output from `setState`, you'll need to enable `debug: true` in the new `StateManager` options.

- Global functions `setVisibility` and `setInnerHtml` are still expected to be present in the runtime. If not, extend the router call to pass a `setInnerHtml` option.

- `APIAdapter` now requires (optional) `options` in the constructor. Example: `new APIAdapter('user', { baseURL: 'https://api.example.com', debug: true, timeout: 10_000 })`.

- Consider migrating to an ES module + bundler setup and adding linters & unit tests (Jest) to avoid regressions.

If you want, I can also:

- Add unit tests for the critical modules (StateManager, Hooks)
- Convert Pulsar to an ES module or UMD module
- Add TypeScript type definitions for improved DX
- Add linter/format CI to keep code quality high

Authentication and SPA integration tips
-------------------------------------

- If your server sets a secure session cookie upon login, ensure the `APIAdapter` uses `credentials: 'include'` as configured in Pulsar so the cookie is sent with requests.
- Backend endpoints expected by the default scaffolding in this project:
	- POST `/login` on `auth` service (path in `APIAdapter` becomes `${baseURL}/login`) to authenticate and set a cookie.
	- GET `/me` on `auth` service to check the current session and return user details.
	- POST `/logout` on `auth` service to clear the server-side session, typically returns 204 No Content or 200 OK
    - Token endpoint example: POST `/token` with `application/x-www-form-urlencoded` body `grant_type=client_credentials&client_id=<username>&client_secret=<password>` — returns `200` with JSON including `access_token`, `token_type: 'bearer'` and `expires_in` on success, or `401 { "detail": "authentication failed" }` on failure.
		- Auth responses may return a bearer token: `access_token`, `token` or `accessToken`. When present the client will set the Authorization header automatically and persist the token in session storage by default (or localStorage if the 'Remember me' checkbox is checked).
			- The client will attempt to use either an HttpOnly cookie (if the auth server sets one) or a bearer token returned by the token endpoint.
			- Typical flows:
				- `POST /token` -> server returns a `access_token` in JSON; the client will use this token as `Authorization: Bearer` header in subsequent calls.
			- If you are still getting 401 on `/me` after login, check CORS and cookie configuration:
				- Server must set `Access-Control-Allow-Credentials: true` and set `Access-Control-Allow-Origin` appropriately (not `*`).
				- For cookies to be used cross-origin, cookie attributes should include `SameSite=None` and `Secure`.

		Debugging Authorization header
		-------------------------------
		- Use `?debug=1` in the URL to enable debug logs: the adapter logs the request and whether the `Authorization` header will be sent.
		- In the browser Network tab look for `Authorization: Bearer <token>` on the `GET /me` request; if it is missing, verify that the token is present in `sessionStorage` / `localStorage` and that `authApi.setToken()` was called.
		- If the header is present in the request but the server shows 401, confirm the server accepts `Authorization` header and correctly validates the JWT.
		- If the header is **not** present in the request, make sure the server allows the `Authorization` header in preflight:
			- `Access-Control-Allow-Headers: Authorization` and `Access-Control-Allow-Credentials: true`.
			- `Access-Control-Allow-Origin` must be the exact origin (e.g., https://web.opteryx.app) and not `*` when `Allow-Credentials` is true.
		- In the client we recommend creating the `APIAdapter('auth', { baseURL: 'https://authenticate.opteryx.app' })` to ensure requests hit the dedicated auth host. Remember to set `unauthorizedHandler: false` for login so 401 JSON can be shown to the user.
			- For debugging during development, add `?debug=1` to the login or app page's URL to enable `APIAdapter` debugging output in the console.

			Examples:

			Use `postForm` to call URL-encoded token endpoint:

			```js
			const authApi = new APIAdapter('auth', { baseURL: 'https://authenticate.opteryx.app' });
			const payload = { grant_type: 'client_credentials', client_id: 'username', client_secret: 'password' };
			const resp = await authApi.postForm('/token', payload, 'json');
			```

			Use `get()` to check the current session:

			```js
			const me = await authApi.get('/me');
			```
- By default the `APIAdapter` instance used in the page scripts forwards 401 responses to an `unauthorizedHandler`, which in the scaffolding redirects the browser to `/login.html`.
- For higher security, consider implementing CSRF protections and setting the cookie `SameSite` attributes correctly on the server.

Next steps I can take for you:
- Add a login form UI that matches the site and integrates with your backend for authentication.
- Add SPA scaffolding (a dedicated `app.html`) with a guard that redirects to `/login.html` unless the user is authenticated.
- Add unit tests and CI that verifies the authentication flow and key helpers.
