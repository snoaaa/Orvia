# Mobile Google sign-in (#132)

Real Google sign-in for the Orvia mobile app, replacing the in-memory dev session as the entry point
of the app. The web portal keeps its own Google login; both surfaces share the same Google Cloud
project, the same `POST /auth/google` endpoint and therefore the same account repository (spec §4.6).

## Who uses the mobile app

| Internal profile | Mobile sign-in | Notes |
| --- | --- | --- |
| Staff, students, guests (parents) | **Google only** | Created by an admin invite (`POST /identity/users/invite`: email + full name + school + role), status `INVITED`, **no password** (`authProvider: google`). First Google sign-in links `google_sub` and activates the account. |
| Content managers (`CONTENT_MANAGER`) | Google | Non-admin content role: still a mobile/web user with `documents:manage`. |
| School admin, platform admin | **Refused by `/auth/google`** | Admin accounts use email + password on the web portal (spec §4.6 NB). Any account with a local password is refused by the Google endpoint. |

The admin who invites a user must use **the user's own Google account email** — the backend links
the Google identity to the internal profile by email (`google_sub` first, then email). An email
without an internal profile gets `401 Authentication failed` (generic for `client: "mobile"`).

The platform admin's own email is only the admin's portal login (email + password); it does not need
to be a real Google account or an existing mailbox (the API sends no mail).

### Allowed email domains (not hardcoded)

Domain restrictions live in the `school_domains` table per school and are managed through
`GET/POST/DELETE /schools/:id/domains` by platform admins (every school) or school admins (their own
school) with `schools:read`/`schools:update`. A school with **no domains configured accepts any
domain**; otherwise the email domain (or a subdomain) must match, and the check runs both at
invitation and at Google login. Demo School A currently allows `demo-a.edu` and
`students.demo-a.edu` (Demo School B allows `demo-b.edu`): to invite/test with a personal Gmail
there, an admin must first add `gmail.com` to that school's allowed domains (or use a school with no
domains configured).

## Flow

```
App start
  └─ AppSessionProvider restores the session (BootSplash while `status === "booting"`)
       ├─ stored refresh token → POST /auth/refresh (rotation) → GET /auth/me
       ├─ no session → dev bypass if EXPO_PUBLIC_DEV_EMAIL is set (/auth/dev/token, AUTH_DEV_TOOLS)
       └─ otherwise → unauthenticated → /login

"Se connecter avec Google"
  └─ react-native-nitro-google-signin: signIn → createAccount → presentExplicitSignIn
       └─ Google ID token (JWT) + deviceId (UUID per install) + client: "mobile"
            └─ POST /auth/google
                 ├─ 200 → { accessToken (15 min), refreshToken (30 d, rotating), sessionId, … }
                 │        accessToken in memory, refreshToken + deviceId in the OS keystore
                 │        (expo-secure-store) → GET /auth/me → authenticated → drawer + chat
                 └─ 401/403 → "Aucun compte Orvia n'est associé à ce compte Google…"

Every API call
  └─ 401 → one single-flight POST /auth/refresh → replay the request once
           └─ refresh fails → session cleared → login screen

Logout (Settings → Se déconnecter)
  └─ POST /auth/logout → clear tokens + offline data + Google SDK credential → login screen
```

## Google Cloud setup — no Firebase

Same Google Cloud project as the web portal:

1. **OAuth consent screen** configured (app name, support email, scopes `openid`, `email`, `profile`;
   if *Testing*, add the Google accounts you will sign in with as **Test users**).
2. **Web** OAuth client — **create your own in the team's Google Cloud project** (one client serves
   the portal and the mobile app). Authorized JavaScript origins: `http://localhost:4200` (dev
   portal) + the deployed portal URL if any; Authorized redirect URIs: `http://localhost:4200/admin/login`
   (+ deployed `/admin/login`). Its value `xxxxx.apps.googleusercontent.com` is public (not a secret):
   - `GOOGLE_CLIENT_IDS` in `api/.env` — the portal reads it from `GET /auth/google/config` (the
     web `environment.ts` has `googleClientId: ''`), and it is the `aud` of the Google ID token the
     API verifies (comma-separated; **first entry = the portal's web client**). Required in
     production; empty locally only works because `NODE_ENV !== production` skips the audience check.
   - `EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID` in `mobile/eas.json` → `build.preview.env` (the SDK's `webClientId`).
3. **Android** OAuth client: package `com.wamdp.orvia` (`mobile/app.json`) + **SHA-1** of the
   keystore that signs the APK. With EAS the signing key is the EAS-managed keystore:
   `eas credentials -p android` → Android Keystore → SHA-1 (add the debug and Play App Signing
   fingerprints too if you also build locally / ship to Play).
4. **iOS** — needed for iPhone teammates:
   - Google Cloud: OAuth client ID of type **iOS** with bundle ID `com.wamdp.orvia` (matches
     `mobile/app.json` → `expo.ios.bundleIdentifier`). Gives the **iOS client ID**
     (`xxxxx.apps.googleusercontent.com`) and the reversed client ID
     (`com.googleusercontent.apps.xxxxx`).
   - `app.json` `plugins`: `["react-native-nitro-google-signin", { "iosUrlScheme":
     "com.googleusercontent.apps.xxxxx" }]` (the plugin refuses to run without either Firebase
     files or `iosUrlScheme`; when `iosUrlScheme` is present it only appends the iOS URL scheme
     and touches nothing on Android).
   - Build env: `EXPO_PUBLIC_GOOGLE_IOS_CLIENT_ID=<ios client id>` (passed as `iosClientId` to
     `GoogleOneTapSignIn.configure`; the code already reads it).
   - API `GOOGLE_CLIENT_IDS`: append the iOS client ID after the Web client ID
     (`GOOGLE_CLIENT_IDS=<web>,<ios>` — first entry stays the portal's Web client ID).
   - Building for iPhone: on a Mac with Xcode: `cd mobile && npx expo run:ios --device` (a free
     Apple ID personal team works; installs expire after 7 days), or an EAS iOS build (device
     installs need an Apple Developer Program account). EAS iOS builds run on EAS's macOS runners,
     so they can be started from Windows too, but still need Apple signing credentials.
   - The API must be reachable from the iPhone: `EXPO_PUBLIC_API_URL` on the phone's network —
     the PC's LAN IP while both are on the same Wi-Fi, or the deployed API URL.
   - Without an Apple Developer account / Mac, iPhone users can use the deployed web portal
     ("Se connecter avec Google" with the same Web client ID) instead.

No `google-services.json` / Firebase: `GoogleOneTapSignIn.configure({ webClientId })` is called with
the explicit Web client ID (documented "without Firebase" path of the library).

> The config plugin of `react-native-nitro-google-signin` refuses to run without either Firebase
> files or `iosUrlScheme`, and only produces iOS output in that mode — so it is **not** listed in
> `app.json` for the Android-only build. Add it, with `iosUrlScheme`, when iOS is configured.

## Build & test (EAS preview APK)

1. Fill `mobile/eas.json` → `build.preview.env`:
   - `EXPO_PUBLIC_API_URL`: the PC's LAN IPv4, e.g. `http://192.168.1.100:8084` (primary, current
     Wi-Fi). The phone must reach it: same Wi-Fi, Windows Firewall inbound TCP 8084 allowed, API
     running, PC online (the API verifies tokens via `oauth2.googleapis.com/tokeninfo`).
   - `EXPO_PUBLIC_API_URL_ALT`: optional comma-separated fallback API hosts (e.g.
     `http://192.168.0.103:8084` for the other Wi-Fi). `api-client` tries the primary then the
     alternates when a host is unreachable and remembers the one that answered, so one APK works
     on both networks.
   - `EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID`: the Web client ID, e.g.
     `"EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID": "xxxxx.apps.googleusercontent.com"`. EAS CLI rejects
     empty values in `eas.json`, so the key is only added once you have the ID — until then the
     build fails at runtime with "Google sign-in is not configured in this app" (alternatively set
     it as an EAS environment variable: `npx eas-cli env:create`).
   (`EXPO_PUBLIC_*` in `.env*` files is **not** uploaded to EAS — `.env` files are gitignored.)
2. Build: `cd mobile && eas build -p android --profile preview` → download the APK from the link.
3. Local DB prerequisite: **invite a non-admin user with your real Google email** (e.g. your Gmail)
   as platform/school admin. Demo School A has allowed domains `demo-a.edu` / `students.demo-a.edu`,
   so either add your Gmail domain to the school first (`POST /schools/<schoolId>/domains
   { "domain": "gmail.com" }`, admin-only) or invite into an unrestricted school; then
   `POST /identity/users/invite { email, fullName, schoolId, role: "STAFF" }`. The first Google
   sign-in links the Google identity and activates that profile.
4. Acceptance checks:
   - APK opens on the sign-in screen (logo + slogan + "Se connecter avec Google").
   - Tapping the button shows the Google account picker; choosing the invited Google account logs
     in and opens the app (chat + drawer).
   - Reopen the app → still signed in (refresh token restored); access token refresh on 401 works.
   - Sign in with a Google account that has no internal profile → refused with the French message.
   - Sign in with an internal admin account's Google email → refused (admins use the portal).
   - Settings → Se déconnecter → back to the sign-in screen; reopening stays signed out.

Notes:
- `react-native-nitro-google-signin` is native code: **Expo Go no longer opens this app**; every
  run is a dev build or the APK. A JS-only change needs a new EAS build for the standalone APK
  (unless you switch to a development build with Metro).
- Web bundle: `google-sign-in.web.ts` throws `GoogleSignInUnavailableError` (the web target is just
  a preview; the portal is the web surface). `token-store.web.ts` stores the refresh token in
  `localStorage` instead of `expo-secure-store`.
- Dev bypass (`EXPO_PUBLIC_DEV_EMAIL`) still works locally via `/auth/dev/token`; never set it in
  the preview/production EAS profiles.

## Backend contract used (all already implemented)

- `POST /auth/google { idToken, deviceId?, client?: "mobile" }` → token pair (`accessToken`,
  `refreshToken`, `tokenType`, `expiresIn`, `sessionId`, `refreshExpiresAt`). `client: "mobile"`
  skips the portal-only permission check; unknown users / admins / suspended accounts /
  deactivated schools / disallowed domains → generic `401 Authentication failed`.
- `POST /auth/refresh { refreshToken }` → new pair (rotation; reuse of an old token revokes the
  session).
- `POST /auth/logout` (Bearer access token of the session) → 204.
- `GET /auth/me` → authenticated profile (roles/permissions used by the existing UI gates).
- Dev: `idToken: "dev-google:<email>"` accepted when `AUTH_DEV_TOOLS=true` and not production.
