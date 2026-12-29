# Orvia Mobile Application

Cross-platform React Native (Expo SDK 58) mobile client for **Orvia (WAMDP)**, structured with an **MVVM (Model-View-ViewModel)** and **component-oriented** architecture while preserving the original Expo template screens and visual layout for issue #131.

## Quick Start

1. **Install dependencies**

   ```bash
   cd mobile
   npm install
   ```

2. **Configure environment variables**

   ```bash
   cp .env.example .env.local
   ```

   Set `EXPO_PUBLIC_API_URL` to your Orvia API address (defaults to your Metro packager LAN host on port `8084`, `http://10.0.2.2:8084` on Android emulator, or `http://localhost:8084` elsewhere).

   Google sign-in (#132) also needs `EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID` (the web portal's Google
   OAuth **Web** client ID). The app requires the native Google Sign-In module, so **Expo Go
   cannot open it**: use `npm run android` (dev build) or an EAS build. Setup, EAS preview APK
   (`eas build -p android --profile preview`, values in `eas.json` → `build.preview.env`) and the
   acceptance checklist are in [`docs/decisions/mobile-google-signin.md`](../docs/decisions/mobile-google-signin.md).

3. **Run & verify**

   ```bash
   npm run start       # Start Expo dev server
   npm run android     # Run on Android emulator or device
   npm run web         # Run web target
   npm run typecheck   # tsc --noEmit
   npm run lint        # expo lint
   ```

---

## Architecture (MVVM + Component-Oriented)

Dependency flow is strictly one-directional:

```text
app/ (Expo Router routes) ─▶ views/ (UI screens) ─▶ view-models/ (hooks & contexts) ─▶ services/ (API, SQLite, auth)
                                   │                                                           │
                                   ▼                                                           ▼
                              components/                                                   models/
```

```text
mobile/src/
├── app/               # Thin Expo Router route entrypoints (routing & navigation params only)
├── views/             # Presentation screens bound to ViewModels (never call services directly)
├── view-models/       # Stateful hooks & session/model/drawer contexts coordinating Models & Services
├── models/            # Pure TypeScript domain contracts (auth, chat, document, space, preferences)
├── services/          # External I/O layer:
│   ├── api/           #   Fetch HTTP client with EXPO_PUBLIC_API_URL, Bearer token & ApiError handling
│   ├── storage/       #   expo-sqlite local database (orvia.db) + versioned migrations + web fallback
│   ├── auth-service.ts
│   └── chat-service.ts
├── components/        # Reusable component-oriented UI primitives (chat/, markdown/, PermissionGate, DrawerContent, Sidebar, MainHeader)
├── providers/         # Root provider composition (theme, i18n, session, model, drawer)
├── i18n/              # Internationalization (French `fr` primary, English `en` supported)
├── theme/             # Light / Dark / System theme management synced with Uniwind & SQLite
├── utils/             # Permission helpers (`permissions.ts`), tailwind & system UI utilities
└── config/            # Environment resolution (`env.ts`) and feature flags (`features.ts`)
```

### Layer Rules

1. **Routes (`src/app/`)**: Expo Router files only (`index`, `chats`, `search`, `spaces`, `attachments`, `model-picker`, `(settings)/*`, `_layout`, `_layout.web`). Routes hold no business logic or direct service calls.
2. **Views (`src/views/`)**: Pure presentation components. They read state/actions from `src/view-models/` and localized strings from `src/i18n/`, and never import from `src/services/`.
3. **ViewModels (`src/view-models/`)**: Screen hooks (`useOrviaChatViewModel`, `useChatsViewModel`, `useAttachmentsViewModel`, `useModelPickerViewModel`, `useSpacesViewModel`, `useSearchViewModel`, `useSettingsViewModel`, `useProfileViewModel`, `useCapabilitiesViewModel`, `useDrawerViewModel`) and app contexts (`AppSessionProvider`, `ModelProvider`, `DrawerProvider`).
4. **Models (`src/models/`)**: Pure TypeScript interfaces and types with no React or I/O dependencies.
5. **Services (`src/services/`)**:
   - **API Client (`src/services/api/api-client.ts`)**: Reads base URL from `EXPO_PUBLIC_API_URL` (via `src/config/env.ts`), attaches `Authorization: Bearer <token>`, enforces request timeouts, and handles `401` callbacks.
   - **Spaces (`src/services/space-service.ts`)**: one `spaceService.listSpaces()` over `GET /documents/spaces`, shared by the Spaces screen and the chat space filter; visibility is decided by the API. Opening a space navigates to `/documents?spaceId=…&spaceName=…`, which shows a "Filtered by <space>" chip that clears the filter.
   - **Search (`src/services/search-service.ts`)**: `searchService.search()` over `GET /search`, used by the Search screen outside the chat. Results are grouped by document and open the viewer at the page and zone of the passage. It needs a connection: there is no local search yet.
   - **SQLite Storage (`src/services/storage/database.ts`)**: Initializes `orvia.db` via `expo-sqlite` with WAL mode, versioned `schema_migrations`, `app_preferences`, `spaces`, `conversations`, `messages`, `documents`, and `sync_queue`, paired with `database.web.ts` for web builds.

---

## Cross-Cutting Capabilities (#131)

- **Internationalization (`src/i18n/`)**: French (`fr`) is configured as the primary language (§6) with English (`en`) supported. Tapping the language row in Settings toggles `FR` / `EN` and persists the choice in SQLite.
- **Theming (`src/theme/`, `src/global.css`)**: Supports `system`, `light`, and `dark` appearances synced with Uniwind and React Navigation themes, persisted in SQLite, while keeping the original template design tokens.
- **Permissions (`src/utils/permissions.ts`, `src/components/permission-gate.tsx`)**: Evaluates Orvia backend permission codes (`documents:create`, `documents:manage`, `documents:read`, `messages:send`, `answers:save`, `sync:execute`, etc.) so ViewModels and `<PermissionGate>` can show or hide features such as file/document import once authenticated.

---

## Document processing status (#138, §3.1)

In **Documents**, users who hold `documents:manage` see the processing status of each document's current version as a badge: `pending`, `ocr`, `segmentation`, `indexing`, `available` or `error`. For `error` the app says what is wrong and what to do next (see below). Everyone else sees no status at all: the API (`GET /documents`) only sends readers `available` versions, without the failure reason, and the app does not poll for them.

**Automatic refresh.** While a listed document is not `available` or `error`, the list reloads every 4 seconds (page 1, as many rows as are loaded, up to 100) and updates rows in place, so the badge changes without leaving or reopening the screen. Search, type filter and the "Filtered by" space stay applied. It stops when:

- every listed document is `available` or `error`,
- the screen loses focus (it resumes on return),
- the app goes to the background (it resumes in the foreground),
- the API answers 401/403 (a network error is simply retried at the next tick),
- 5 minutes have passed: an "Automatic updates paused" banner with a Refresh button appears. A manual refresh, retry or filter change starts a new 5-minute budget.

**When processing fails (#275).** The API gives the reason in `statusError`, with the code of the indexing service (`[RAG_PDF_ENCRYPTED] …`). `src/utils/processing-failure.ts` turns the code into one of a few kinds, each with a sentence in `documents.failure.*` (FR/EN):

- a problem of the **file** (password, damaged, no readable text, format, size, virus, file missing): the sentence says how to fix it before importing again. There is no Retry button, because the same file would fail again;
- a problem of the **service**, or an unknown reason: a **Retry** button (`POST /documents/{id}/retry`) and the reason in small text. The badge goes back to `pending` and the automatic refresh starts again. If someone else already retried or deleted the document (409/404), the list reloads.

A new code in `rag/` that comes from the file must be added to `KIND_BY_CODE`; until then it is treated as a problem of the service.

**Code.** `use-documents-view-model.ts` runs the loop; the decisions (`shouldPoll`, `hasProcessingDocuments`, `isAutoRefreshPaused`, interval and budget) are pure functions in `src/utils/document-status.ts`, covered by `scripts/document-status.test.cjs` (`npm test`). The badge is `StatusBadge` in `views/documents/documents-view.tsx`; labels are in `documents.status.*` (FR/EN).

**Try it without the pipeline.** With `AUTH_DEV_TOOLS=true` on the API, `POST /documents/dev/versions/{versionId}/status` (Swagger) moves a version to any status (send a `reason` for `error`), while the documents screen is open as `admin.a@demo.test`.

---

## Import documents (#136, #137, §4.1, §9)

On **Documents** (`/documents`), users who hold `documents:manage` see three actions under the header: **Import PDF**, **Take a photo** and **Choose from gallery**. Everyone else (students, guests, parents, staff without the right) never sees them: the actions sit behind `<PermissionGate permission="documents:manage">` and the controller refuses to start without the permission. The API still enforces permission and school scope; its message is shown on 400/403/404/409/413.

**Which space.** Open Documents from a space on `/spaces` (the "Filtered by …" chip is shown) and the file is imported into that space. From the unfiltered list, a space picker opens first; it lists the spaces the user can see, with no "All spaces" row because a document belongs to exactly one space. It is a small dedicated component (`components/documents/import-space-picker-modal.tsx`) built on `useSpacesViewModel`; the chat space filter is tied to the chat context and always offers "All spaces".

**One import at a time.** A status bar shows picking, upload progress, success or an error, with Cancel (during upload), Retry (when sending the same file again can help: network, 401, 5xx) and Dismiss. After a successful import the documents list reloads from page 1. The new document is created with a `pending` version (OCR/processing is queued by the API), so it may show as "Processing" or stay hidden until the API lists it.

- **PDF:** `expo-document-picker`, `application/pdf` only, one file, at most 50 MB (checked before sending). → `POST /documents/spaces/:spaceId/upload`.
- **Photo:** `expo-image-picker` (`launchCameraAsync` / `launchImageLibraryAsync`), JPEG, PNG or HEIC/HEIF, at most 50 MB, `quality: 1` for OCR. → `POST /documents/spaces/:spaceId/upload-image`.
- **Camera permission:** requested before the camera opens. If refused, an explanatory error is shown and nothing is sent. The gallery uses the system picker. iOS permission texts are in `app.json` (`expo-image-picker` plugin, microphone off) with a French version in `assets/locales/fr.json`; they only apply in a native build.
- **HEIC and file names:** `resolveUploadImage` (`src/utils/image-file.ts`) sends a consistent name and MIME type: `.jpg` + `image/jpeg`, `.png` + `image/png`, `.heic` + `image/heic`. The reported MIME wins; the extension is the fallback, because a browser `File` for HEIC can have an empty type. On iOS the picker asks for the compatible (JPEG) representation.
- **Upload transport:** `documentService.uploadPdf` / `uploadImage` → `apiClient.upload` (`XMLHttpRequest`, because `fetch` has no upload progress; same on native and web). Own 10-minute timeout, cancellable. Like `apiRequest`, it refreshes the access token once and replays on 401, and signs out on a suspended account.
- **Errors:** `classifyImportError` (`src/utils/import-errors.ts`): invalid type, too large (local), 401, 403, 404, 409 duplicate, 413, other 4xx, network/timeout; a cancel returns to idle.
- **Web:** both photo actions open the browser file dialog; on a phone browser "Take a photo" opens the camera, on desktop it is a plain file picker.
- **MVVM:** `use-import-controller.ts` (permission, upload state) is shared by `use-pdf-import-view-model.ts` and `use-photo-import-view-model.ts`; `use-document-import-view-model.ts` combines them with the space choice for `documents-view.tsx`.
- **Tests:** `npm test` covers `resolveUploadImage` and `classifyImportError` (`scripts/image-file.test.cjs`, `scripts/import-errors.test.cjs`). Camera, HEIC and native permission prompts need a device.
- **Share target (Android):** the app appears in another app's share menu (Files, Gmail, Drive...) for **one PDF at a time** (`ACTION_SEND`, `application/pdf` / `application/x-pdf`). It uses `expo-sharing` (`useIncomingShare`): the plugin in `app.json` (`android.enabled`, `singleShareMimeTypes`, iOS off) writes the intent-filter on `MainActivity`, and the native module copies the `content://` file to its cache. `ShareReceiver` (`components/share-receiver.tsx`, mounted by the native layout on Android only) checks permissions and metadata with `src/utils/shared-pdf.ts` and then:
  - **signed out:** the share is kept, the sign-in screen is shown as usual, and the file is handled after sign-in;
  - **no `documents:manage`** (student, guest, staff without the right): an alert "You don't have permission to import documents", the file is dropped; the import actions stay hidden for these users as before;
  - **not a PDF (type, empty file, or missing `%PDF-` magic bytes) or over 50 MB (including on-disk size):** the same wording as the file picker, the file is dropped;
  - **otherwise** `src/utils/shared-pdf-cache.ts` moves the verified file into an app-owned `orvia-shared/` cache folder, calls `clearSharedPayloads()` immediately (so re-sharing the same file later always works), offers it via `SharedPdfProvider`, and opens **Documents** (only navigating when not already on `/documents`, so an active "Filtered by" space stays intact) to run the usual import: space picker (or the "Filtered by" space), upload with progress, the same errors, Retry and Cancel (`importShared` in `use-document-import-view-model.ts`).
  The staged copy is deleted (`deleteStagedSharedPdf`) after a success, a cancel (space picker or upload), a dismissal, navigating away from Documents, sign-out, replacement by a new share, or an error that Retry cannot fix (plus a once-per-boot sweep for crashed runs). After an error Retry can fix (network, 401, 5xx) it is kept until Retry, Dismiss, replacement, or leaving Documents. `src/app/+native-intent.tsx` redirects cold `orvia://expo-sharing` starts to `/` and suppresses warm-start deep-link navigation (`null`) so active screens and space filters are preserved (`src/app/expo-sharing.tsx` remains as fallback). iOS and web are unchanged (no share extension, nothing mounted). **A native module was added: it needs a new EAS production build** (a JS-only update is not enough), with an Android `versionCode` higher than the one on Play (now 2). It cannot be tried in Expo Go; test it with the Play Store / release build.
- **Tests:** `scripts/shared-pdf.test.cjs` covers validation (MIME, extension, 50 MB, `file:/` URI normalization), deep-link path matching, file naming, decision flow (session, sign-in, permission, file), and cache clearing rules. The share menu itself needs a device.
