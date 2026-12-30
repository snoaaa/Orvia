# AR assistance (spec §8)

Implements the complete AR assistance scenario of §8.1 across the API, the web portal and the mobile app:
fiches linked to a document space, QR/image markers and markerless recognition, RAG proof ("Voir la preuve"),
2D/3D step markers, step confirmation, annotated photos and the intervention history.

## Permissions and roles

| Permission | Who holds it (seed + migration) | What it allows |
|---|---|---|
| `ar:use` | PLATFORM_ADMIN, SCHOOL_ADMIN, CONTENT_MANAGER, STAFF, STUDENT, PARENT_GUEST | Mobile AR side: published fiches of readable spaces, QR/marker lookup, markerless recognition, RAG evidence, own interventions + annotated photos |
| `ar:manage` | PLATFORM_ADMIN, SCHOOL_ADMIN, CONTENT_MANAGER | Portal: create/edit/publish/delete fiches, steps, markers, reference images; list/read interventions and their photos in the managed schools |

`ar:manage` stays school-scoped (`schoolsWithPermission`/`canInSchool`): a manager only sees and edits fiches of
the schools where they hold it; platform roles act everywhere. The mobile side reuses the space visibility rule
(`buildVisibleSpacesWhere`): only **published** fiches of spaces the user may read are listed/resolved, and the
evidence lookup runs through the corpus search (`SearchService`), so the document access rules of §4.7 still apply.

## Backend (`api/src/ar`)

Data model (`prisma/migrations/20261231000000_ar_assistance`):

- `ar_fiches`: space, title, description, `status` (`draft` | `published`), unique `markerCode`
  (QR payload `orvia://ar/<code>`), optional reference image (`referenceImageKey`, MIME), creator, soft delete.
- `ar_steps`: ordered steps (`position`), `title`, `instruction`, `warning`, `marker_json`
  (`{ x, y, z?, rotation?, scale?, label? }`), evidence hints (`evidenceQuery`, preferred
  `evidenceDocumentId`/`evidenceVersionId`/`evidencePageOrImageId`).
- `ar_interventions`: fiche, user, optional `deviceId`, status (`in_progress` | `completed` | `aborted`),
  `confirmedSteps` snapshot (`[{ stepId, title, position, confirmedAt }]`), note, annotated photo
  (`photoKey`, `photoMimeType`, `photoAnnotations`), timestamps.

Endpoints:

| Route | Permission | Purpose |
|---|---|---|
| `GET /ar/fiches?spaceId&schoolId&status&q&page&limit` | `ar:manage` | Paginated fiches of the managed schools |
| `POST /ar/fiches` | `ar:manage` | Create a fiche with ordered steps (evidence documents/versions validated against the fiche space) |
| `GET/PATCH/DELETE /ar/fiches/:id` | `ar:manage` | Detail; update (steps replaced when `steps` is present); soft delete |
| `POST/DELETE/GET /ar/fiches/:id/reference-image` | `ar:manage` | Upload (JPEG/PNG/WebP/HEIC ≤ 8 MB, magic bytes, antivirus, HEIC→JPEG), remove, stream |
| `GET /ar/interventions?...` , `GET /ar/interventions/:id` | `ar:manage` | School-scoped intervention history (`ficheId`, `userId`, `schoolId`, `status`, `from`/`to`) |
| `GET /ar/interventions/:id/photo` | `ar:use` or `ar:manage` | Stream the annotated photo (owner, or manager in scope) |
| `GET /ar/assist/fiches?spaceId` | `ar:use` | Published fiches of readable spaces, with steps |
| `GET /ar/assist/fiches/by-marker/:code` | `ar:use` | Resolve a scanned code (`orvia://ar/<code>` or raw code) |
| `GET /ar/assist/fiches/:id` + `/reference-image` | `ar:use` | Published accessible fiche detail / image stream |
| `POST /ar/assist/fiches/:id/steps/:stepId/evidence` | `ar:use` | RAG passages supporting a step: uses `evidenceQuery` or the step title/instruction, prefers the step's document/version/page; max 3 passages |
| `POST /ar/assist/fiches/:id/search` | `ar:use` | RAG passages for a free AR request in the fiche space |
| `POST /ar/assist/recognize` (multipart `file`, optional `spaceId`) | `ar:use` | Markerless recognition of a camera frame against the published, readable fiches (`AR_RECOGNIZER` provider) |
| `POST /ar/assist/interventions` | `ar:use` | Start an intervention on a published readable fiche |
| `GET /ar/assist/interventions` , `GET /ar/assist/interventions/:id` | `ar:use` | Own history / detail |
| `PATCH /ar/assist/interventions/:id` | `ar:use` | Confirm steps (snapshot), note, `completed`/`aborted` |
| `POST /ar/assist/interventions/:id/photo` (multipart `file` + `annotations` JSON) | `ar:use` | Attach the annotated photo: annotations `[{ x, y, label }]` clamped to 0..1, max 100 |

**Images** use the configured `StorageService` (`ar/fiches/<ficheId>/reference-<uuid>.<ext>`,
`ar/interventions/<interventionId>/<uuid>.<ext>`) and the same validation as profile avatars
(`detectAvatarImageType`, antivirus scan, HEIC conversion).

**Recognition (markerless)**: `VisionArRecognizer` calls an OpenAI-compatible vision chat completion
(`POST {AR_VISION_BASE_URL}/chat/completions`, default `https://api.openai.com/v1`; `AR_VISION_API_KEY`;
`AR_VISION_MODEL`, default `gpt-4o-mini`) with the candidate fiches and the frame, and only accepts an id from the
candidates. Without `AR_VISION_API_KEY` the endpoint answers `200 { matched: false, reason: "not_configured" }`
(QR markers, manual fiche selection and reference images keep working). Provider errors give
`recognition_failed`, no candidate match gives `no_match`; nothing is logged with image content.

**Audit**: new category `ar` with actions `ar_fiche_created`, `ar_fiche_updated`, `ar_fiche_published`,
`ar_fiche_deleted`, `ar_fiche_image_updated`, `ar_intervention_recorded` (details: action `created` / `updated` /
`photo`, status, step counts). The existing audit list API accepts the new category/action values.

## Web portal (`web/src/app/admin/ar`)

- Menu entries **AR fiches** and **AR interventions** under Content & Knowledge, shown only with `ar:manage`
  (`PERMISSION_MENU_MAP`, permission-driven sidebar). Routes: `/admin/ar/fiches`, `/admin/ar/fiches/new`,
  `/admin/ar/fiches/:id`, `/admin/ar/interventions`, all guarded by `apiPermissionGuard('ar:manage')`.
- **AR fiches list**: search/status filters, pagination, reference image thumbnail, status badge, edit/delete.
- **AR fiche editor**: title, description, space, status, marker code + `orvia://ar/<code>` payload, reference
  image upload/remove, ordered steps editor (title, instruction, warning, marker X/Y/Z/label, evidence query,
  document/version/page) with add/remove/move, save (POST or PATCH), delete.
- **AR interventions**: status filter, pagination, detail panel with confirmed steps, note, and the annotated
  photo rendered with its annotation labels positioned at `x`/`y` (0..1). Protected images are loaded through
  HttpClient blobs (bearer token), never by a bare `<img>`.
- i18n EN/FR keys (`ar.*`, `nav.items.arFiches`, `nav.items.arInterventions`) — the translation parity test stays
  green.

## Mobile app (`mobile/`)

- New route `/ar` (`src/app/ar.tsx`), drawer entry **Assistance AR** shown only with `ar:use`
  (`canUseAr` / `PERMISSIONS.AR_USE`).
- Flow (`use-ar-view-model.ts` + `views/ar/ar-assist-view.tsx`):
  1. **Setup**: spaces of the user, published fiches (filtered by space), "Scanner un QR",
     "Reconnaître", "Historique".
  2. **Scan**: `expo-camera` `CameraView` QR scanner → `GET /ar/assist/fiches/by-marker/:code`.
  3. **Recognise**: capture a frame → `POST /ar/assist/recognize`; matched fiche opens the assist view, otherwise
     an explained message (including `not_configured`).
  4. **Assist**: live camera preview with step markers (authored `x`/`y`, clamped to 0..1, default column when a
     step has no marker), active step card (title, instruction, safety warning), **Voir la preuve** → RAG
     evidence passages → opening the document viewer at the cited page/zone (`/documents/[id]` with
     `version`, `versionNo`, `page`, `pageOrImageId`, `zone`, `title`, `excerpt`), previous/next step,
     **confirm step** (snapshot synced to the intervention), **annotated photo** (camera capture uploaded with
     one annotation per step marker), note and **finish** (intervention completed).
  5. **History** and **detail**: own interventions (status, date, confirmed step count), confirmed steps list,
     note, annotated photo (loaded with the bearer token) and its overlay labels.
- Helpers in `utils/ar-helpers.ts` (marker payload parsing, overlay positions, photo annotations, percent
  formatting) tested in `scripts/ar-helpers.test.cjs`.
- Android permission: camera hardware permission only (config plugin `expo-camera` with
  `microphonePermission: false`, `recordAudioAndroid: false`; `RECORD_AUDIO` stays in `blockedPermissions`).

## Tests

- `api/src/ar/utils/ar.utils.spec.ts`, `api/src/ar/services/ar-recognition.service.spec.ts` (unit, 20 tests:
  marker normalisation, marker/annotation sanitisation, vision provider request/response/fallbacks, candidate
  scoping).
- `api/test/ar.e2e-spec.ts` (12 e2e tests against the real database with a fake storage, fake RAG search and
  fake recogniser): permissions/school scoping, fiche CRUD + validation + reference image stream, published
  visibility and marker resolution (raw/uri/uppercase/invalid/draft/other-school), evidence preferences and
  version numbers, markerless recognition candidate scope, full intervention lifecycle (confirm snapshot keeps
  `confirmedAt`, complete, annotated photo clamp, owner-only access, school-scoped portal history/photo),
  audit events recorded.
- Full backend unit suite: 1323 tests / 93 files green after the change.
- Mobile: `node --test scripts/*.test.cjs` (246 tests, including `ar-helpers.test.cjs`), `tsc --noEmit` 0 errors,
  `expo lint` 0 errors (4 pre-existing warnings); web targeted specs + `ng build` green.

## Deployment notes

1. Apply the Prisma migration (`npx prisma migrate deploy`) and seed (`npm run seed`) so the `ar:use`/`ar:manage`
   permissions and role links exist.
2. Optionally set `AR_VISION_BASE_URL`, `AR_VISION_API_KEY`, `AR_VISION_MODEL` for markerless recognition.
   Without them QR markers, reference images and manual fiche selection work.
3. The API needs no new package. Mobile needs `expo-camera` (added to `package.json`) → a new native build/APK.
4. Limitations kept explicit: overlays are 2D markers positioned from the authored marker coordinates on the
   camera preview (no ARCore world-locked 3D anchors); markerless recognition quality depends on the configured
   vision model.
