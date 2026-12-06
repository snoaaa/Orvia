# ADR: Idempotent Document Ingestion Trigger & Queue Dispatch (`#225`)

- **Status**: Accepted (`#225`)
- **Spec Reference**: `docs/eng_Projet_DeveloppementMobile_Architecture web avance_Inge_4_ISI version2.pdf` (§5.2, §6)
- **Trigger Package**: `rag/src/orvia_rag/indexing_pipeline/trigger/`

## Context

The NestJS backend (`api/`, `#224`) triggers asynchronous document indexing, reindexing, access updates, and deletions via `POST /internal/v1/ingest` without sending raw document binaries over HTTP. Because outbox delivery provides at-least-once semantics and network timeouts cause retries, the RAG trigger must guarantee:

1. Strict contract validation before creating state.
2. Immediate `202 Accepted` response carrying the persisted `jobId`.
3. **Exactly one** database job (`rag_indexing_jobs`) and **exactly one** Redis queue entry per `idempotencyKey`, even under retries or concurrent duplicates.

## Design Decisions

1. **Lazy Auto-Bootstrapped Active Collection Config**
   - `rag_indexing_jobs.collection_id` holds a `RESTRICT` foreign key to `rag_collection_configs`.
   - On the first ingestion request against a freshly migrated database, `RelationalStoreRepository.ensure_active_collection_config` atomically ensures an active default `RagCollectionConfig` row exists using `RAG_DEFAULT_*` and `RAG_EMBEDDING__PRIMARY__MODEL_NAME`.

2. **Two-Layer Idempotency (MySQL Unique Constraint + Atomic Redis Lua Script)**
   - **Database layer**: `RelationalStoreRepository.create_or_reuse_indexing_job` enforces unique `idempotency_key` (with nested savepoint `IntegrityError` race recovery) and verifies payload identity (`action`, `document_id`, `version_id`, `school_id`, `space_id`). Conflicting reuse of an `idempotencyKey` returns `409 Conflict` (`idempotency_conflict`).
   - **Queue layer**: `RedisIngestionQueue.enqueue` runs a single atomic Redis Lua script (`SET <dedup_prefix><jobId> <requestId> NX EX <ttl>` followed by `RPUSH <queue_key> <payload_json>`). Calls matching an already-claimed/completed job (`status != "pending"`) skip queue dispatch altogether, so jobs are never re-queued even after Redis TTL expiry.
   - **Outage recovery**: `rag_index_registry` is marked `pending` only after enqueue succeeds, and if Redis is unreachable when a brand-new job is created, `IndexingTriggerService` attempts best-effort cleanup (`delete_pending_job_if_unclaimed`) and returns `503 RAG_STORE_UNAVAILABLE` (`retryable: true`) with zero partial state left behind. Even if cleanup were interrupted before running, the atomic `SET ... NX` script still ensures the job is enqueued at most once when the caller retries.

3. **Request Correlation & Secret Isolation (`#216`, `#220`)**
   - `/internal/v1/ingest` and `/internal/v1/ingest/jobs/{jobId}` enforce `ServiceAuthMiddleware` and `X-Orvia-Contract-Version` validation.
   - The inbound `X-Request-Id` is persisted on `rag_indexing_jobs.request_id`, embedded inside `RagIngestQueueMessage.requestId` for async workers (`#226`), returned in `RagIngestAcceptedResponse.requestId`, and emitted in structured JSON logs (`stage="ingestion_trigger"`).
   - Store/queue errors sanitize connection strings via `redact_credentials` before logging or returning `ContractErrorResponse`.
