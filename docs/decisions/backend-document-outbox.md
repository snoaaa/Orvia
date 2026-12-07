# Decision Note: Transactional Document Lifecycle Outbox & RAG Dispatcher (`#223`)

- **Status**: Accepted (`#223`)
- **Spec Reference**: `docs/eng_Projet_DeveloppementMobile_Architecture web avance_Inge_4_ISI version2.pdf` (§4.1, §4.7, §9)

## Architecture Decisions

1. **Same-Transaction Outbox Persistence (`document_outbox_events`)**
   - Every document lifecycle mutation writes a `DocumentOutboxEvent` row inside the exact `prisma.$transaction(...)` performing the database change:
     - `version.uploaded` -> `action: "index"` (`DocumentsService.uploadPdf`, `DocumentsService.uploadImage`)
     - `version.replaced` -> `action: "reindex"` (`DocumentsService.replaceDocumentVersion`, carrying the current access rules snapshot)
     - `document.deleted` -> `action: "delete"` (`DocumentsService.deleteDocument`, atomic with soft delete and audit record)
     - `document.unpublished` -> `action: "delete"` (`DocumentAccessService.changeRules` when the final access rule is removed)
     - `document.access_changed` -> `action: "update_access"` (`DocumentAccessService.changeRules` when rules change with >=1 remaining rule)
     - `space.deleted` -> `action: "delete"` (`DocumentsService.deleteSpace`, one event per active document or a space sentinel when empty)
   - Rolled-back database transactions therefore leave zero outbox events and never dispatch phantom work to RAG.

2. **Strict Internal Contract & Correlation Propagation**
   - Persisted wire payloads strictly conform to `RagIngestRequest` (`contractVersion: "1.0"`, `idempotencyKey`, `schoolId`, `spaceId`, `documentId`, `versionId`, `versionNo`, `storageKey`, `mimeType`, `checksum`, `accessRules`, `requestId`).
   - Outbound HTTP requests to `POST /internal/v1/ingest` send `Authorization: Bearer <RAG_SERVICE_TOKEN>`, `X-Orvia-Contract-Version: 1.0`, `X-Request-Id`, `Idempotency-Key`, `X-Orvia-Outbox-Event-Id`, and `X-Orvia-Event-Type`.

3. **Concurrency, Causal Ordering, Retries & Restart Recovery**
   - Workers claim due `pending` rows and expired `processing` leases (`locked_at <= now - leaseTimeoutMs`) via MySQL 8 `SELECT e.id ... FOR UPDATE OF e SKIP LOCKED` with a cross-sweep causal barrier (`NOT EXISTS` older `pending`/`processing` event for the same `document_id`) and apply fencing checks (`status = 'processing' AND lockedBy = workerId`) on state transitions.
   - Events in each claimed batch execute sequentially; if an earlier event for a document transiently fails, subsequent events for that same document are held back across both the active batch and subsequent sweeps until the older event succeeds or dead-letters, preserving strict causal ordering (`upload` -> `access` -> `delete`) without burning retry attempts.
   - Transient failures (`5xx`, timeouts, `429` honoring `Retry-After`) reschedule with capped exponential backoff while redacting credentials/tokens via `redactSensitiveText`. Non-retryable `400`/`422` contract errors or attempts reaching `maxAttempts` transition to `dead_letter`.
   - On startup (`onApplicationBootstrap`), the dispatcher immediately sweeps pending and stale-leased events so restarts deliver unprocessed events cleanly without relying solely on timer intervals. When `RAG_URL` is unset (e.g., local runs without RAG), events remain buffered safely in `document_outbox_events`.
