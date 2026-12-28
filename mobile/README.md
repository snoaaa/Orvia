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

In **Documents**, users who hold `documents:manage` see the processing status of each document's current version as a badge: `pending`, `ocr`, `segmentation`, `indexing`, `available` or `error`. For `error` the failure reason (`statusError`) is shown under the badge. Everyone else sees no status at all: the API (`GET /documents`) only sends readers `available` versions, without the failure reason, and the app does not poll for them.

**Automatic refresh.** While a listed document is not `available` or `error`, the list reloads every 4 seconds (page 1, as many rows as are loaded, up to 100) and updates rows in place, so the badge changes without leaving or reopening the screen. Search, type filter and the "Filtered by" space stay applied. It stops when:

- every listed document is `available` or `error`,
- the screen loses focus (it resumes on return),
- the app goes to the background (it resumes in the foreground),
- the API answers 401/403 (a network error is simply retried at the next tick),
- 5 minutes have passed: an "Automatic updates paused" banner with a Refresh button appears. A manual refresh, retry or filter change starts a new 5-minute budget.

**Code.** `use-documents-view-model.ts` runs the loop; the decisions (`shouldPoll`, `hasProcessingDocuments`, `isAutoRefreshPaused`, interval and budget) are pure functions in `src/utils/document-status.ts`, covered by `scripts/document-status.test.cjs` (`npm test`). The badge is `StatusBadge` in `views/documents/documents-view.tsx`; labels are in `documents.status.*` (FR/EN).

**Try it without the pipeline.** With `AUTH_DEV_TOOLS=true` on the API, `POST /documents/dev/versions/{versionId}/status` (Swagger) moves a version to any status (send a `reason` for `error`), while the documents screen is open as `admin.a@demo.test`.
