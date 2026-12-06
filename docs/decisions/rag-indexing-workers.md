# ADR: Background Indexing Workers, Retries, Dynamic Timeouts & Dead-Letter Queue (`#226`)

- **Status**: Accepted (`#226`)
- **Spec Reference**: `docs/eng_Projet_DeveloppementMobile_Architecture web avance_Inge_4_ISI version2.pdf` (§6)
- **Packages**:
  - `rag/src/orvia_rag/indexing_pipeline/worker/` (`queue.py`, `models.py`, `executor.py`, `processor.py`)
  - `rag/src/orvia_rag/workers/runner.py` (`WorkerRuntime`, CLI `orvia-rag-worker`)

## Context

Document ingestion involves malware checks, object-storage downloads, PDF/layout extraction, OCR on scanned pages, chunking, batch embeddings, and Qdrant index writes. Running this inside the FastAPI HTTP process would starve concurrent `/internal/v1/query` chat latency (§6 scalability).

Workers must execute indexing asynchronously in a separate process pool with:
1. Bounded concurrency (`RAG_WORKER_CONCURRENCY`) and dynamic per-job timeouts that scale with page count.
2. Reliable queue leases so a killed worker (`SIGKILL`) lets another worker resume interrupted jobs once without duplicates.
3. Exponential backoff retries with jitter followed by a Dead-Letter Queue (DLQ) for exhausted or permanent failures.
4. Full stage timing and attempt history persisted to `rag_indexing_jobs` with `request_id` log correlation.

## Design Decisions

1. **Process Isolation Between Query API (`rag`) and Indexing Workers (`rag-worker`)**
   - `POST /internal/v1/ingest` returns `202 Accepted` after persisting a `pending` DB row and `RPUSH`ing onto Redis; only `rag-worker` pops and executes indexing jobs (`DefaultIndexingJobExecutor` / pluggable stage hooks for `#227`–`#234`).
   - Slow or CPU-heavy multi-page ingestion jobs run exclusively inside `rag-worker` containers with separate event loops and resource caps (`compose.yaml`), keeping chat/query endpoints responsive.

2. **Atomic Redis Leases + Fenced Relational Claims (Crash-Safe & Duplicate-Free)**
   - **Dequeue**: Lua `_DEQUEUE_WITH_LEASE_LUA` atomically moves the head item from `RAG_INGEST_QUEUE_KEY` into `RAG_INGEST_PROCESSING_HASH_KEY` (`HSET <lease_id> <raw>`) and sets an expiry deadline in `RAG_INGEST_PROCESSING_ZSET_KEY` (`ZADD <expires_epoch> <lease_id>`).
   - **Heartbeat & Fencing**: While running, `_renew_lease_loop` renews both the Redis lease and `rag_indexing_jobs.heartbeat_at` (`touch_job_heartbeat` fenced by `status='running' AND worker_id AND attempt_count`). Any DB progress or finalization write (`record_job_progress`, `finish_job_attempt`) checks `(worker_id, attempt_count)`, so a stalled worker whose lease expired can never overwrite a replacement worker's results.
   - **Kill Recovery**: If a worker dies mid-job (`SIGKILL`), its lease stops renewing; once `RAG_WORKER_LEASE_TIMEOUT_SECONDS` expires, `_RECLAIM_STALE_LEASES_LUA` returns the un-ACKed payload to `RAG_INGEST_QUEUE_KEY`. `RelationalStoreRepository.try_claim_indexing_job` skips terminal jobs (`status in {'available', 'dead_letter'}`), defers active healthy leases, or reclaims stale `running` jobs cleanly so the interrupted job resumes once.
   - **Graceful Shutdown**: On `SIGTERM`/`SIGINT`, `IndexingJobProcessor.drain_active_jobs` stops claiming new jobs, waits up to `RAG_WORKER_SHUTDOWN_GRACE_SECONDS` (within Docker `stop_grace_period: 30s`), and safely `LPUSH`es still-running tasks back onto the queue (`_REQUEUE_ON_SHUTDOWN_LUA`) with an attempt refund (`refund_attempt=True`) so normal rolling deploys never exhaust retries.

3. **Page-Scaled Dynamic Timeouts, Backoff Retries & Dead-Letter Queue**
   - `compute_job_timeout_seconds` computes `min(max, base + pages * per_page)` and updates dynamically mid-flight via `StageExecutionContext.report_page_count(pages)` when page count is discovered after loading a document.
   - Retryable failures (including `JobTimeoutError`) transition `rag_indexing_jobs.status = "retrying"` and move the leased job into `RAG_INGEST_RETRY_ZSET_KEY` scored at `now + min(max_delay, base * 2^(attempt-1)) * (1 ± jitter)`. Due items promote atomically via `_PROMOTE_DUE_RETRIES_LUA`.
   - `PermanentJobError` or exhausted attempts (`attempt_count >= max_attempts`) persist `status = "dead_letter"`, mark inactive registry rows `index_state = "error"` (`mark_registry_error_if_inactive`), and write a credential-redacted `DeadLetterQueueEntry` envelope to `RAG_INGEST_DLQ_KEY`.
