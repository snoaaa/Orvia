# Decision Note: Backend Indexing Status Webhook & Failed Version Retry (`#235`)

- **Status**: Accepted (`#235`)
- **Spec Reference**: `docs/eng_Projet_DeveloppementMobile_Architecture web avance_Inge_4_ISI version2.pdf` (§3.1, §6)

## Decisions

1. **Dedicated Internal Status Webhook (`POST /internal/v1/documents/versions/:versionId/status`)**
   - Exposed via `RagInternalCallbacksController` (`@Public()` + `@UseGuards(RagCallbackGuard)`).
   - `RagCallbackGuard` validates `Authorization: Bearer` (or `X-Service-Token`) strictly in constant time against `RAG_BACKEND_CALLBACK_TOKEN` (and optional `RAG_BACKEND_CALLBACK_TOKEN_PREVIOUS` for rotation), ignoring user JWTs and rejecting `RAG_SERVICE_TOKEN` so end-user tokens or leaked outbound credentials cannot mutate document statuses.
   - `ragConfig()` asserts `RAG_BACKEND_CALLBACK_TOKEN !== RAG_SERVICE_TOKEN` at boot.

2. **Strict Transition Enforcement & Stage Telemetry Persistence**
   - `RagVersionStatusCallbackDto` validates the shared `1.0` contract payload (`jobId`, `documentId`, `versionId`, `status`, optional `durationMs`, `pageCount`, `chunkCount`, `ocrConfidence`, and `reason`).
   - `DocumentProcessingStatusService.setStatus` row-locks `document_versions ... FOR UPDATE`, verifies `documentId` consistency and `ALLOWED_STATUS_CHANGES` (`pending -> ocr | segmentation -> indexing -> available | error`), updates `DocumentVersion.pageCount`, persists `durationMs`, `ocrConfidence`, `pageCount`, and `chunkCount` onto the active `ProcessingJob`, emits structured `rag_status_callback` logs with `requestId`, and announces first available versions to mobile sync audiences.

3. **Manager Retry Action for Failed Versions (`POST /documents/versions/:versionId/retry`, `POST /documents/:id/retry`)**
   - Protected by `documents:manage` school-scoped access checks.
   - Only versions currently in `error` status may be retried (`409 Conflict` otherwise).
   - Inside one transaction, resets `error -> pending` (clearing `statusError`), creates a fresh `ProcessingJob` row so attempt history and retry duration remain clean, and appends a `version.retried` (`action: 'index'`) event to the transactional `DocumentOutboxService` before waking `DocumentOutboxDispatcher`.
