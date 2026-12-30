# Mobile sign-in, persistent session and interface RBAC

## Splash logo

The dark splash asset (`mobile/assets/images/splash-icon-dark.png`) was clipped on its right edge
(the final "a" of the Orvia wordmark was cut, showing "Orvic" on dark-mode devices). It is now
generated from the light splash mask (`splash-icon.png`) by recolouring the strokes white while
keeping the exact alpha channel, so both splash variants show the complete logo.

## Google Sign-In on Android (SHA-1 / package)

Native Google Sign-In via Credential Manager requires an **Android OAuth client** in the same
Google Cloud project as the Web client ID (`EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID` /
`GOOGLE_CLIENT_IDS`) with:

- package name `com.orvia.mobileapp`
- the signing certificate SHA-1 of the APK. EAS created the Android keystore for this package in
  the build of commit `5f14a7f`; the APK signing certificate is
  `1F:60:56:ED:2D:EA:4F:15:10:2C:18:1C:2F:0F:E6:E1:9F:1B:62:BC`
  (SHA-256 `E6:43:50:61:4B:AE:02:1D:19:70:E7:AE:C6:3C:AB:04:DA:13:DF:1E:CA:31:AA:7E:75:F4:6B:64:28:F8:9E:9F`).
  EAS reuses this remote keystore for every later build of `com.orvia.mobileapp`, so the SHA-1 is
  stable; a Play App Signing key would need its own SHA-1 registered too.
- **Symptom of a missing/mismatched SHA-1**: in release builds `react-native-nitro-google-signin`
  resolves the account picker with `type: "cancelled"` after the user picks an email (Google
  Credential Manager hides the developer error) — the app appears to load then returns to the
  sign-in screen. When the library does throw `DEVELOPER_ERROR`, the app now shows
  `auth.errorGoogleConfig` instead of a generic failure.

The Web client ID must be the `webClientId` passed to `GoogleOneTapSignIn.configure`; the ID token
it returns has `aud = Web client ID`, which the API already accepts (`GOOGLE_CLIENT_IDS` holds the
Web and Android client IDs). The new Android OAuth client ID itself does not need to be added to
`GOOGLE_CLIENT_IDS`.

The phone must also reach the API: the preview APK targets the PC's LAN address
(`EXPO_PUBLIC_API_URL`), so the phone has to be on the same Wi-Fi (or the build must point to the
public HTTPS API). A network failure during `POST /auth/google` shows `auth.errorNetwork`
(updated to mention the Wi-Fi/Internet requirement). No request reaches the API when the phone is
on mobile data because `10.249.109.77` is a private LAN address.

### Email / account validity

- Google OAuth consent screen **test users** added manually do not expire by themselves.
  Apps in *Testing* have Google refresh tokens expire after 7 days, but Orvia never stores or uses
  Google refresh tokens: it exchanges a fresh Google ID token (1 hour lifetime) for its own
  Orvia session at each sign-in, so that 7-day rule has no effect here.
- An **invited** Orvia account (created by a school/platform admin with `authProvider: google`)
  never expires: the first successful Google sign-in links `google_sub`, activates it
  (`INVITED → ACTIVE`) and enforces the school's allowed domains. `SUSPENDED`/deactivated users are
  rejected. Only the admin *password setup link* token expires (24 h, not used by mobile users).
- Orvia sessions are absolute: they last `JWT_REFRESH_TTL_DAYS` from login (default 30) and are
  not extended by refreshes (documented in `api/README.md`). The mobile app restores the session
  on every launch without asking for a new login until the user logs out, the session is
  revoked/suspended, or this absolute lifetime ends (raise `JWT_REFRESH_TTL_DAYS` in the API env to
  lengthen it).

## Persistent session including offline launch

Implemented in `mobile/src/services/auth-service.ts` + `token-store(.web).ts` +
`utils/session-restore.ts`:

- The `/auth/me` profile is cached in the OS keystore (`orvia.cachedUser`) each time it is fetched
  (`expo-secure-store`, not plain storage; memory-only on web preview).
- `restoreSession()` decision table (`decideSessionRestore`, unit-tested):
  1. fresh access token → `GET /auth/me` → **authenticated** (profile cached);
  2. not fresh or `/auth/me` failed transiently → `POST /auth/refresh` → `/auth/me`;
  3. network unavailable → **authenticated offline** using the cached profile + stored access
     token, so the app opens directly on the signed-in UI and downloaded offline spaces stay
     readable; when the network returns, the next API call gets a 401 and `api-client` refreshes
     the access token transparently;
  4. API definitively rejects the session (401/403 on `/auth/me` or `/auth/refresh`) → tokens and
     cached profile are cleared and the sign-in screen is shown;
  5. `logout()` and the suspended-account handler clear tokens, cached profile, offline content
     and Google SDK credentials.
- Tests: `mobile/scripts/session-restore.test.cjs` (restore decision cases + cached-profile
  parsing/serialization), `mobile/scripts/auth-helpers.test.cjs`.

## RBAC on the mobile interfaces

Yes — the mobile app is a single permission-driven client for all roles (students, staff,
parents/guests, content managers). Role differences are rendered from `/auth/me` permissions
(`utils/permissions.ts`, `PermissionGate`, `useAppSession()` capability flags); the backend still
enforces every permission, school scope, group and document access rule.

| UI element / behaviour | Permission(s) |
|---|---|
| Drawer entry **Assistance AR** (`/ar`) | `ar:use` |
| Offline spaces list, download, offline sync | `offline:select` |
| Spaces / documents / search data access | `spaces:read` + `documents:read` / `documents:manage` (screens show a forbidden state without it) |
| Document status, delete/retry/manage actions, share-target import | `documents:manage` (status/manage/share-target) and `documents:create` / `documents:process` via `canManageDocuments` / `canImportDocuments` |
| Import/upload button in attachments and chat | `documents:create` / `documents:manage` |
| Chat input | `messages:send` or `rag:query` |
| Save / report answer actions | `answers:save` / `answers:report` |

Admin management (schools, users, roles, documents management, AR fiches authoring, audit, …)
stays in the web portal; the mobile interface only exposes the end-user features each role may
use. That gating is needed: without it, e.g. a student would see import/management controls that
the API refuses; the security itself is always the server-side guard.
