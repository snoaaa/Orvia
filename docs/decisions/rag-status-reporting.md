# ADR: Ordered & Outage-Resilient Worker Status Callbacks (`#234`)

- **Status**: Accepted (`#234`)
- **Spec Reference**: `docs/eng_Projet_DeveloppementMobile_Architecture web avance_Inge_4_ISI version2.pdf` (§3.1)
- **Modules**:
  - `rag/src/orvia_rag/indexing_pipeline/worker/status_reporter.py` (`IndexingStatusReporter`, `STAGE_TO_BACKEND_STATUS`)
  - `rag/src/orvia_rag/stores/relational_store/models.py` (`RagStatusCallbackOutbox`, table `rag_status_callbacks`, migration `20261207_0002`)
  - `rag/src/orvia_rag/indexing_pipeline/worker/processor.py` & `models.py`
  - `rag/src/orvia_rag/support/observability/privacy.py` (`sanitize_status_error_reason`)

## Context

After `POST /internal/v1/ingest` accepts an indexing request in `pending` state, the NestJS backend relies on the RAG worker to report stage transitions (`pending -> ocr -> segmentation -> indexing -> available | error`) along with execution duration and page/chunk/OCR telemetry so the web portal and mobile app show live progress (§3.1).

If workers sent status webhooks asynchronously without durable per-job sequencing:
1. A transient timeout on an earlier stage retry could overtake a later stage (`segmentation` arriving before `ocr`, violating the backend state machine).
2. A temporary backend outage or worker restart right after finishing indexing could silently drop the final `available` or `error` callback, leaving documents permanently stuck.
3. Unredacted worker exceptions could leak credentials, tokens, or internal filesystem paths into `reason`.

## Design Decisions

1. **Stage-to-Status Mapping & Monotonic Sequencing**
   - For `"index"` and `"reindex"` jobs, `StageExecutionContext.stage(...)` emits callbacks only after a stage succeeds:
     - `parse_ocr` → `ocr` (`durationMs`, `pageCount`, `ocrConfidence`)
     - `chunking` → `segmentation` (`durationMs`, `pageCount`, `chunkCount`, `ocrConfidence`)
     - `chunk_embedding` → `indexing` (`durationMs`, `pageCount`, `chunkCount`, `ocrConfidence`)
   - `_finalize_success` commits `rag_indexing_jobs.status = "available"` **and** appends any missing intermediate hops (if a custom handler omitted them) plus `"available"` inside the **same relational transaction**.
   - `_finalize_failure` sends `"error"` **only on terminal failure** (`dead_letter` / `PermanentJobError` / `_route_exhausted_claim_to_dlq`), never on retryable mid-job attempts.
   - `delete` and `update_access` jobs do not emit `DocumentVersion` processing callbacks.

2. **Durable FIFO Outbox (`rag_status_callbacks`) & Head-of-Line Ordering**
   - Every transition is stored in `rag_status_callbacks` with a per-`job_id` strictly increasing `sequence_no`.
   - `IndexingStatusReporter` serializes per-job flushes via an async job lock and always sends only the **lowest un-delivered `sequence_no`** whose `next_retry_at <= now`.
   - If the backend is unreachable or returns `5xx` / `408` / `425` / `429`, that item backs off exponentially with bounded jitter (`RAG_BACKEND_CALLBACK_RETRY_BASE_DELAY_SECONDS` .. `MAX_DELAY_SECONDS`) and blocks later sequence numbers behind it so callbacks never arrive out of order.
   - `IndexingJobProcessor.run_maintenance()` and `drain_active_jobs()` continuously drain due callbacks once the backend recovers — preserving all intermediate transitions and guaranteeing the final `available` / `error` status survives backend outages and worker restarts.

3. **Authenticated Least-Privilege Delivery & Short, Safe Errors**
   - Uses `BackendCallbackClient` (`Authorization: Bearer <RAG_BACKEND_CALLBACK_TOKEN>`, strictly distinct from inbound `RAG_SERVICE_TOKEN`s), propagating `X-Request-Id` and `X-Orvia-Contract-Version`.
   - `sanitize_status_error_reason()` masks embedded secrets/bearer tokens, strips local filesystem paths, collapses whitespace/newlines, and truncates to `<= 240` chars.
