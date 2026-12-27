# Mobile logout and suspended accounts (#134)

Implements #134 on top of the Google sign-in (#132) and secure token storage (#133) work.

## Logout (Settings → Se déconnecter)

`AppSessionProvider.signOut()` → `authService.logout()`:

1. **`POST /auth/logout`** with the current access token → the backend revokes the session, so the
   refresh token and the access token stop working immediately (also when the app was closed
   meanwhile). Failures (offline) are ignored — local cleanup still runs.
2. **Tokens cleared** — the access token is dropped from memory and the stored session is deleted
   from the secure store (`orvia.session` via expo-secure-store). The Google SDK credential is
   cleared (`GoogleOneTapSignIn.signOut()`), so the next sign-in shows the account picker again.
3. **Offline data cleared** — `localStorage.clearOfflineData()` deletes the cached spaces,
   conversations, messages, documents and the sync queue; the legacy template chats are purged.
4. **Protected screens unreachable** — the session status becomes `unauthenticated`:
   - `RootNavigator` (`mobile/src/app/_layout.tsx`, and `_layout.web.tsx` for the preview) sends any
     route other than `/login` to `/login` and hides the drawer/sidebar on it;
   - `index.tsx` (`/`) redirects to `/login` when unauthenticated — so even Android back from the
     login screen cannot reopen the chat.
   - API calls without a token get 401 and the unauthorized handler keeps the session cleared.

## Suspended accounts

The backend (`PATCH /users/:id/suspend`) sets the status to `SUSPENDED` and revokes all sessions.
Any request with such a token then gets `401 Session has ended`, and `POST /auth/refresh` gets
`403 { message: "Account suspended" }`.

- **Backend tweak**: `SessionService.refresh()` now checks `SUSPENDED` **before** the revoked/expired
  checks, so a suspended account's refresh always answers `403 Account suspended` (it used to
  answer a generic `401 Invalid refresh token` because the session was revoked first). The
  refresh endpoint's OpenAPI contract already documented 403 "Account suspended or school
  deactivated"; `users-suspend.e2e-spec.ts` was updated accordingly.
- **Mobile**: `api-client` recognises `403` whose message is about a suspended account
  (`isSuspendedAccountMessage` in `utils/account-status.ts`), and calls the handler registered by
  `AppSessionProvider`:
  1. drop the user + access token and **clear the stored session** and **offline data**;
  2. set `sessionEndNotice = "suspended"` → the login screen shows
     **« Votre compte a été suspendu. Contactez votre administrateur. »** (FR) /
     *“Your account has been suspended. Contact your administrator.”* (EN);
  3. the notice is cleared on the next successful sign-in or on manual logout.

This also covers the case where the app is started while the account is suspended: restoring the
session hits `403 Account suspended` on `/auth/refresh` (or `/auth/me` → 401 → refresh → 403) and
lands on the login screen with the explanation.

## Not covered

- A suspended user trying to sign in again with Google gets the backend's generic mobile `401`
  (the Google endpoint deliberately does not disclose the account state to the mobile client), so
  the login screen shows the generic “Aucun compte Orvia…” error in that case. While the
  suspension notice is still shown it takes precedence over that error.
- The `School is deactivated` 403 uses the same flow (signed out, no dedicated message yet).
