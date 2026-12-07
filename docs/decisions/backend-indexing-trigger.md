# Decision Note: Backend Ingestion Trigger, Language Hint & Whole-Space Reindexing (`#224`)

- **Status**: Accepted (`#224`)
- **Spec Reference**: `docs/eng_Projet_DeveloppementMobile_Architecture web avance_Inge_4_ISI version2.pdf` (§5.2)

## Decisions

1. **Contract Extension (`RagIngestRequest.languageHint`)**
   - Extended `RagIngestRequest` in `rag/src/orvia_rag/contracts/ingestion.py` and re-exported `rag/schemas/internal-v1.contract.schema.json` with an optional `languageHint` (`"fr" | "en" | null`, defaulting to `null`) populated from the document's `Space.language`.
   - Every indexing request sends IDs (`schoolId`, `spaceId`, `documentId`, `versionId`, `versionNo`), `storageKey`, `mimeType`, `checksum`, `languageHint`, `accessRules` snapshot, and `requestId` — never file bytes.

2. **Pending Status Resilience During RAG Outages**
   - Newly uploaded or replaced versions and manually/scheduled re-triggered versions persist `DocumentVersion.status = 'pending'` inside the same database transaction as their outbox row.
   - When the RAG service is unreachable or returns `5xx`/`429`, `DocumentOutboxDispatcher` backs off and retries without flipping `DocumentVersion.status` to `error` or losing the upload.

3. **Manual & Scheduled Whole-Space Triggers (`POST /documents/spaces/:id/reindex`)**
   - Added Swagger-documented endpoint `POST /documents/spaces/:id/reindex` (`202 Accepted`, `documents:manage` scoped to the space's school) supporting `scope: 'all' | 'pending_or_error'` and `force: boolean`.
   - Added `SpaceIndexingTriggerService.runScheduledSweep()` (and configurable background timer via `RAG_SPACE_REINDEX_*`) to catch stale un-outboxed pending versions while skipping versions that already have pending, processing, or accepted indexing outbox entries so uploads dispatch exactly once.
