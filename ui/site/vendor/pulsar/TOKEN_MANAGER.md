# TokenManager

Centralized token management for OAuth2 refresh flow.

## Architecture

**Singleton Pattern**: Only one TokenManager instance exists across the entire application.

## Responsibilities

1. **Single Source of Truth**: Owns and manages the refresh token
2. **Proactive Refresh**: Automatically refreshes access tokens at 80% of their lifetime
3. **Manual Refresh**: Handles refresh requests from APIs on 401 errors
4. **Request Queuing**: Multiple concurrent refresh requests share the same promise
5. **Cross-Tab Coordination**: Syncs token updates via localStorage events
6. **Event-Based Updates**: Emits events when tokens are updated or cleared
7. **Fail-Fast**: Clears tokens and redirects after 3 consecutive refresh failures

## Usage

### Initialization (in app.js)

```javascript
const tokenManager = TokenManager.getInstance();
await tokenManager.initialize();
```

### Storing Tokens (in migrate page after OAuth)

```javascript
const tokenManager = TokenManager.getInstance();
tokenManager.setTokens(accessToken, refreshToken, expiresAt);
```

### Reading Access Token (in API adapters)

```javascript
const tokenManager = TokenManager.getInstance();
const accessToken = tokenManager.getAccessToken();
```

### Manual Refresh (on 401 errors)

```javascript
const tokenManager = TokenManager.getInstance();
const newToken = await tokenManager.requestRefresh('401-retry');
apiAdapter.setToken(newToken);
```

### Listening for Updates

```javascript
const tokenManager = TokenManager.getInstance();

tokenManager.addEventListener('token-updated', (e) => {
    const newToken = e.detail.accessToken;
    apiAdapter.setToken(newToken);
});

tokenManager.addEventListener('tokens-cleared', () => {
    window.location.href = '/login.html';
});
```

## Configuration

- `refreshThreshold`: 0.8 (refresh at 80% of token lifetime)
- `maxRefreshFailures`: 3 (clear tokens after 3 failures)
- `authBaseURL`: 'https://authenticate.opteryx.app'

## Storage Strategy

- **Refresh Token**: `localStorage` (shared across tabs)
- **Access Token**: `sessionStorage` (per-tab isolation)
- **Token Metadata**: `sessionStorage` (issued_at, expires_at)

## Benefits Over Previous Approach

1. **No Duplicate Refreshes**: Single promise shared across concurrent requests
2. **Proactive Timing**: Refreshes at 80% lifetime instead of every 30 seconds
3. **Single Responsibility**: One class owns all token logic
4. **Cross-Tab Safe**: Coordinates token updates via storage events
5. **Fail-Fast**: Automatically detects persistent failures and clears session
6. **Event-Driven**: Components react to token updates rather than polling

## Timeline Example

With a 5-minute (300s) access token:

- **t=0s**: Token issued, expires at t=300s
- **t=240s**: TokenManager proactively refreshes (80% of 300s)
- **t=240s**: New token issued, expires at t=540s
- **t=432s**: TokenManager proactively refreshes (80% of 300s)
- And so on...

This ensures the access token is always fresh, reducing 401 errors to near zero.
