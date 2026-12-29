# Mobile offline data: removed when access is lost or the account ends (#291)

Implements issue #291: *offline copies must not outlive the user's rights* (spec §4.6, §4.7).

## What removes what

| Trigger | What happens | Code |
|---|---|---|
| **Server marks data as no longer accessible** (role/group/assignment/access-rule change, source deleted, document unpublished or deleted, conversation/message/saved answer deleted) | At the next sync the app reads `GET /mobile-sync/changes` from its saved cursor and applies the `delete` items: spaces (`spaces` cache + downloaded files + offline space record), documents (downloaded file + `documents` row, cited passages flagged `removed`), conversations (conversation + messages + references + saved answers), messages (message + references + saved answers of it), saved answers. Upserts are ignored (screens cache through their own routes). | `mobile/src/services/sync-feed-service.ts`, `mobile/src/utils/sync-feed.ts` |
| **Cursor reset** (`reset: true`: feed recreated / cursor unknown) | The server-derived rows and files of the signed-in user are deleted first (spaces, documents, conversations, messages, references, saved answers, offline spaces), **pending offline questions and preferences are kept**; then the page is applied. | `localStorage.clearSyncedData(userId)` |
| **Logout** (Settings → Se déconnecter) | `POST /auth/logout` (revokes the session server-side), tokens cleared from the OS keystore, active downloads stopped, **all** user tables + downloaded files removed (`clearOfflineData`). | `mobile/src/view-models/app-session-context.tsx` (`signOut`) |
| **Revoked/expired session** (401 not recoverable) | api-client's unauthorized handler drops the access token and user, stops downloads and wipes all offline data → login screen. | `registerUnauthorizedHandler` in `app-session-context.tsx` |
| **Suspended account** (403 `Account suspended`, incl. via `/auth/refresh` after a revoked-session 401) | Same wipe + stored session cleared + suspension notice on the login screen. The wipe therefore happens at the **next contact with the server** after the suspension (any request, a refresh, or the next sync feed call). | `registerSuspendedAccountHandler` |

## Sync feed pass

`runSyncFeed` (`utils/sync-feed.ts`) is a pure loop driven by injected dependencies, so its rules are
unit-tested:

1. Read the saved cursor (`app_preferences` key `sync_feed_cursor:<userId>`), then call
   `GET /mobile-sync/changes?cursor=…` (no cursor on the first pass).
2. If the page says `reset: true`, stop downloads and clear the synced data before applying the page.
3. Apply the removals of the page (`delete` items, or an item whose content could not be loaded by the server).
4. Save `nextCursor` **after** the removals succeeded; a failure leaves the cursor untouched so the page is
   replayed next time (all removals are idempotent).
5. Repeat while `hasMore` is true. The pass stops when the user signs out (`isActive()` false), when the server
   repeats the same cursor, or after 1000 pages.

The pass runs from `AppSessionProvider` when a user is signed in (app start / sign-in), when the network
becomes reachable again (`useNetwork`), and when the app returns to the foreground; it is single-flight per
user. Offline or server errors are swallowed by the caller and keep the cursor for the next pass.

`offlineService.syncAll` (#287) still refreshes downloaded spaces through `GET /documents/offline-estimate`
(new version downloaded, revoked/deleted documents removed) and remains the path for download reconciliation.

## Tests

- `mobile/scripts/sync-feed.test.cjs` — removal grouping, upserts ignored, items without content treated as
  lost, deduplication, access/unknown items ignored, reset clearing before applying, cursor saved after the
  removals, resume after interruption (failed page replayed from the saved cursor), removal failure keeping the
  cursor, mid-pass sign-out, no infinite loop.
- `mobile/scripts/offline-cleanup.test.cjs` — the logout/revoked/suspended wipe covers every user table
  (documents, conversations, messages, references, saved answers, spaces, offline spaces, sync queue, pending
  questions) and never device state; a sync reset clears server-derived tables only and keeps pending
  questions; per-user downloaded-folder segment cannot escape the offline directory.
- Backend side is covered by the #284/#285 API tests (`api/test/mobile-sync*.e2e-spec.ts`): the feed sends
  `delete` for everything the user may no longer see and deletes the corresponding offline selections.

## Manual test on a real Android device (definition of done)

1. Sign in, download a space for offline use, open one conversation so it is cached, then go airplane mode:
   the chat/document still open from the device.
2. While offline on the phone, sign in on the portal as an administrator and (a) remove the document/space
   access, or (b) suspend the user. Reconnect the phone (or reopen the app):
   - (a) the next sync removes the downloaded document/space and cached conversations/messages that the server
     returned as `delete`; re-open the app offline: the removed content is no longer listed/readable;
   - (b) the first request/sync gets `401` → refresh `403 Account suspended`: the app wipes all local data,
     clears tokens and shows « Votre compte a été suspendu. Contactez votre administrateur. ».
3. Logout: no conversation or downloaded document remains (`orvia.db` tables emptied, `offline/` folder gone in
   app storage); reopen the app → login screen, and nothing is readable offline.
4. Reactivate/unblock the user and sign in again: cache starts empty (new sync feed pass from the new feed).
