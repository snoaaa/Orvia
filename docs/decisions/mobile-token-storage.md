# Mobile session token storage & silent refresh (#133)

Implements the acceptance criteria of #133 on top of the Google sign-in flow (#132):

- **Store tokens with SecureStore (Keychain/Keystore), never in plain storage**
- **Refresh on 401 and retry once**
- **Sign out if refresh fails**
- **Tokens survive an app restart**
- **An expired access token is refreshed without user action**

## What is stored where

| Data | Android / iOS | Web preview |
| --- | --- | --- |
| Access token, rotating refresh token, access-token deadline (`orvia.session` JSON blob) | `expo-secure-store` → Android Keystore / iOS Keychain | **memory only** — never written to `localStorage`/`sessionStorage` |
| Per-install `deviceId` (`orvia.deviceId`) | `expo-secure-store` | memory only |
| Offline cache (chats, documents, preferences) | SQLite (`orvia.db`) — no tokens | `localStorage` — no tokens |

`mobile/src/services/token-store.ts` (native) is the only place touching `expo-secure-store`;
`token-store.web.ts` is the memory-only web fallback. The old build's single refresh-token entry
(`orvia.refreshToken`) is read once and migrated into the `orvia.session` blob.

Pure logic lives in `mobile/src/utils/auth-helpers.ts` (serialization + access-token freshness)
and is covered by `mobile/scripts/auth-helpers.test.cjs`.

## Session lifecycle

```
App start (restoreSession)
  ├─ stored access token still fresh (expiry − 30 s margin) → use it → GET /auth/me
  │     └─ a 401 on any request → api-client refreshes once and replays the request
  ├─ otherwise stored refresh token → POST /auth/refresh (rotates both tokens, re-saves) → GET /auth/me
  ├─ no usable session → dev bypass if EXPO_PUBLIC_DEV_EMAIL is set
  └─ otherwise unauthenticated → /login

Every API request
  └─ 401 → single-flight POST /auth/refresh → replay the request once with the new access token
        ├─ refresh failed with 401/403 → stored session cleared → signed out → /login
        └─ retry still 401 → unauthorized handler clears the session → /login

Logout (Settings)
  └─ POST /auth/logout → secure store cleared → Google SDK credential cleared → /login
```

## Notes

- Access tokens are 15 minutes (`expiresIn` from the API); the stored deadline lets the app skip
  a refresh call on start when the token is still valid, while an expired one is refreshed
  without any user action.
- A refresh failure caused by being offline / a 5xx keeps the stored refresh token so the next
  start can restore the session; a 401/403 from the API clears it (sign out).
- The web preview intentionally has no persistent session: it is only a preview target, and
  keeping tokens out of plain browser storage satisfies "never in plain storage".
