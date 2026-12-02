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
   Set `EXPO_PUBLIC_MOCK_AI=1` to use the local mock streaming responses without calling `/api/chat`.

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

1. **Routes (`src/app/`)**: Expo Router files only (`index`, `chats`, `attachments`, `model-picker`, `(settings)/*`, `_layout`, `_layout.web`). Routes hold no business logic or direct service calls.
2. **Views (`src/views/`)**: Pure presentation components. They read state/actions from `src/view-models/` and localized strings from `src/i18n/`, and never import from `src/services/`.
3. **ViewModels (`src/view-models/`)**: Screen hooks (`useMockChatViewModel`, `useAiChatViewModel`, `useChatsViewModel`, `useAttachmentsViewModel`, `useModelPickerViewModel`, `useSettingsViewModel`, `useProfileViewModel`, `useCapabilitiesViewModel`, `useDrawerViewModel`) and app contexts (`AppSessionProvider`, `ModelProvider`, `DrawerProvider`).
4. **Models (`src/models/`)**: Pure TypeScript interfaces and types with no React or I/O dependencies.
5. **Services (`src/services/`)**:
   - **API Client (`src/services/api/api-client.ts`)**: Reads base URL from `EXPO_PUBLIC_API_URL` (via `src/config/env.ts`), attaches `Authorization: Bearer <token>`, enforces request timeouts, and handles `401` callbacks.
   - **SQLite Storage (`src/services/storage/database.ts`)**: Initializes `orvia.db` via `expo-sqlite` with WAL mode, versioned `schema_migrations`, `app_preferences`, `spaces`, `conversations`, `messages`, `documents`, and `sync_queue`, paired with `database.web.ts` for web builds.

---

## Cross-Cutting Capabilities (#131)

- **Internationalization (`src/i18n/`)**: French (`fr`) is configured as the primary language (§6) with English (`en`) supported. Tapping the language row in Settings toggles `FR` / `EN` and persists the choice in SQLite.
- **Theming (`src/theme/`, `src/global.css`)**: Supports `system`, `light`, and `dark` appearances synced with Uniwind and React Navigation themes, persisted in SQLite, while keeping the original template design tokens.
- **Permissions (`src/utils/permissions.ts`, `src/components/permission-gate.tsx`)**: Evaluates Orvia backend permission codes (`documents:create`, `documents:manage`, `documents:read`, `messages:send`, `answers:save`, `sync:execute`, etc.) so ViewModels and `<PermissionGate>` can show or hide features such as file/document import once authenticated.

---

## Spaces screen (#135, §4.7)

`/spaces` (drawer item on native, sidebar item on web) lists the spaces the signed-in user may see. The visibility rule lives in the API (`GET /documents/spaces`); the app only fetches (`spaceService`), pages (20 per page, infinite scroll) and searches (`?search=`, debounced). It supports pull to refresh (a visible Refresh button on web), loading, empty ("No spaces yet"), error with retry, and a "no results" state for a search.

Spaces are **not** cached in SQLite yet: the `spaces` table is not keyed per user, so caching belongs with the offline/sync work (per-user cache, cleared on logout).

To check the visibility per user in Expo web, set `EXPO_PUBLIC_DEV_EMAIL` (API with `AUTH_DEV_TOOLS=true`) to a different demo user, restart `npm run web`, and compare the lists.

---

## Import a PDF (#136, §4.1)

On `/spaces`, users with `documents:manage` see an **Import PDF** button on each space; the space you tap is the target. Everyone else (students, guests, parents, staff without the right) never sees it. The API still enforces permission and school scope, and its message (400/403/409/413) is shown as is.

- **Picker:** `expo-document-picker` (`application/pdf`, one file). Works on native and on Expo web.
- **Checks before sending:** the file must be a PDF and at most 50 MB.
- **Upload:** `documentService.uploadPdf` → `apiClient.upload` → `POST /documents/spaces/:spaceId/upload` (multipart field `file`). Progress comes from `XMLHttpRequest` (`fetch` has no upload progress); it works the same on native and web. The upload has its own 10-minute timeout, can be cancelled, and can be retried after an error.
- **MVVM:** `use-pdf-import-view-model.ts` (picking and validation) on top of the shared `use-import-controller.ts` (permission, upload state); the view only renders the state.
- **Not done yet:** receiving a PDF from another app's share menu (Android share target). It needs a development build and is tracked in a follow-up issue.

## Import a photo (#137, §4.1, §9)

On `/spaces`, next to **Import PDF**, users with `documents:manage` also see **Take a photo** and **Choose from gallery** on each space. Everyone else never sees any of the three. The API still enforces permission and school scope, and its message (400/403/409/413) is shown as is.

- **Pickers:** `expo-image-picker` (`launchCameraAsync`, `launchImageLibraryAsync`), one image, no editing, `quality: 1` (full detail for OCR).
- **Permissions:** the camera permission is requested before opening the camera; if refused, an error explains how to allow it and nothing is sent. The gallery uses the system picker. iOS permission messages are set in `app.json` (`expo-image-picker` plugin, English) with a French version in `assets/locales/fr.json`; they only apply in a native build.
- **HEIC / file name / type:** on iOS the picker is asked for the compatible representation (JPEG). The name and type sent are always consistent: JPEG → `.jpg` + `image/jpeg`, PNG → `.png` + `image/png`, HEIC/HEIF (if one still comes back) → `.heic` + `image/heic`, which the API accepts. A photo without a name is called `photo-<timestamp>.jpg`. Logic in `src/utils/image-file.ts`.
- **Checks before sending:** JPEG, PNG or HEIC only, at most 50 MB.
- **Upload:** `documentService.uploadImage` → `apiClient.upload` → `POST /documents/spaces/:spaceId/upload-image` (multipart field `file`), with progress, cancel and retry as for PDFs. The API queues OCR (version `pending`); there is no processing pipeline yet.
- **Web:** both actions open the browser file dialog (`image/*`). On a phone browser "Take a photo" opens the camera; on desktop it is just a file picker. The browser `File` is uploaded as is.
- **MVVM:** `use-import-controller.ts` (permission, one import at a time, progress, cancel, retry, errors) is shared by `use-pdf-import-view-model.ts` and `use-photo-import-view-model.ts`; `use-document-import-view-model.ts` combines them for the view. Renamed with #137: `PickedPdf` → `PickedFile`, `PdfImportState` → `ImportState`, `PdfImportErrorKind` → `ImportErrorKind` (`notPdf` → `invalidType`), `MAX_PDF_UPLOAD_BYTES` → `MAX_UPLOAD_BYTES`.

## Processing status of documents (#138, §3.1 step 2)

Tap a space on `/spaces` to open its documents (`/spaces/[spaceId]`; on web the screen has its own back button and a refresh button, on native pull to refresh). Each row shows the title, import date, author and page count.

- **Who sees what:** document managers (`documents:manage`) see a status badge on each document (pending, OCR, segmentation, indexing, available, error, with FR/EN labels) and, for `error`, the reason from the API. Everyone else sees no status. The app does not filter anything by status: `GET /documents` already returns only `available` documents to non-managers, and `statusError` only to managers.
- **Data:** `documentService.listDocuments` → `GET /documents?spaceId=…` (pages of 20, newest first). `GET /documents/:id/status` is not used; the list already carries status and reason.
- **Automatic refresh (managers only):** while at least one listed document is not `available` or `error`, the list is refreshed silently **every 4 seconds** (everything loaded so far, up to 100 items). It stops when all documents are final, when the screen loses focus, when the app goes to the background, on a 401/403, and after **5 minutes**; then "Automatic updates paused" is shown and a manual refresh starts it again. Readers are never polled. Constants: `POLL_INTERVAL_MS`, `POLL_MAX_DURATION_MS` in `use-space-documents-view-model.ts`.
- **After an import:** the list reloads each time the screen gains focus, so a document imported from `/spaces` is there as `pending`. The import success message has a **View documents** link.
- **Testing without the pipeline (dev only, `AUTH_DEV_TOOLS=true`):** find the version id with `GET /documents?spaceId=…` (`data[].currentVersion.id`), then `POST /documents/dev/versions/{versionId}/status` with `{"status":"ocr"}`, then `segmentation`, `indexing`, `available`; or `{"status":"error","reason":"…"}`. The badge follows within about 4 seconds.
- **MVVM:** `use-space-documents-view-model.ts` (fetching, paging, permission, polling) and `space-documents-view.tsx` (rendering only).
