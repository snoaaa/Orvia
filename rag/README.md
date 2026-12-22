# Orvia Internal RAG Service (`rag/`)

Internal Python FastAPI microservice for document indexing and retrieval-augmented question answering in Orvia.

- **Specs**: `docs/eng_Projet_DeveloppementMobile_Architecture web avance_Inge_4_ISI version2.pdf` (§5.1, §5.2, §6), `docs/RAGBackend.pdf`, and `docs/ragSystemModeling.png`.
- **Architecture blueprint**: [RAGFlow-inspired design reference](../docs/decisions/rag-architecture-ragflow-reference.md) *(proposed reference notes preserving strict NestJS/MySQL boundaries and pre-retrieval access filtering)*.
- **Exposure rule**: Only the NestJS backend (`api/`) communicates with `/internal/v1/*` using service tokens (`Authorization: Bearer <token>` or `X-Service-Token`). Mobile and web clients never reach this service directly, and the service rejects public bind addresses.
- **Security decision record**: [Internal API security & token rotation](../docs/decisions/rag-internal-security.md) (`#216`).
- **Observability & tracing guide**: [Following a single `request_id` across Backend, RAG & Workers](../docs/decisions/rag-request-tracing.md) (`#220`).

---

## Diagram Stages & Folder Mapping

Every box inside the **RAG SYSTEM** and **MODEL PROVIDER SYSTEM** sections of `docs/ragSystemModeling.png` maps to one dedicated package under `src/orvia_rag/`:

### 1. Query Pipeline (`src/orvia_rag/query_pipeline/`)
| Diagram Box | Folder | Responsibility | Planned Issues |
| :--- | :--- | :--- | :--- |
| Request Receiver | `query_pipeline/request_receiver/` | Versioned `/internal/v1` HTTP routes, request validation, health/readiness | `#212`, `#215`, `#216`, `#239` |
| Query Preprocessor *(optional)* | `query_pipeline/query_preprocessor/` | Follow-up rewrite, query expansion, multi-question decomposition | `#240`–`#242` |
| Query Embedding | `query_pipeline/query_embedding/` | Vectorize rewritten queries using the configured embedding role | `#243` |
| Retrieval *(dense + sparse + fusion)* | `query_pipeline/retrieval/` | Hybrid dense + BM25 (FR/EN) search with **in-search ACL filters** and RRF | `#244`–`#246` |
| Reranking *(optional)* | `query_pipeline/reranking/` | Cross-encoder reranking and post-rerank "not enough evidence" check | `#247`, `#248` |
| Context Assembly | `query_pipeline/context_assembly/` | Deduplicate chunks, fit token budget, compress context, conversation memory | `#249`–`#252` |
| Prompt Builder | `query_pipeline/prompt_builder/` | Fenced passages, strict citation rules, language alignment, injection defense | `#253`, `#254` |
| Generation | `query_pipeline/generation/` | Stream/synthesize grounded answers and capture tokens/timings/cost | `#255`, `#257` |
| Post-Processor *(citations)* | `query_pipeline/post_processor/` | Verify citation markers, map bounding boxes (`zone`), return optional trace | `#256`, `#260` |

### 2. Indexing Pipeline (`src/orvia_rag/indexing_pipeline/` & `workers/`)
| Diagram Box | Folder | Responsibility | Planned Issues |
| :--- | :--- | :--- | :--- |
| Trigger | `indexing_pipeline/trigger/` | Receive indexing requests from backend outbox and enqueue jobs | `#225`, `#238` |
| Loader | `indexing_pipeline/loader/` | Download raw files from object storage and verify checksums | `#227` |
| Parsing & OCR | `indexing_pipeline/parsing_ocr/` | Native PDF extraction, OCR for scans/photos keeping `0..1` block zones, language detection | `#228`–`#230` |
| Chunking | `indexing_pipeline/chunking/` | Structure-aware splitting with overlap and full provenance metadata | `#231` |
| Chunk Embedding | `indexing_pipeline/chunk_embedding/` | Batched chunk embeddings with cache lookup | `#232`, `#261` |
| Index Writer | `indexing_pipeline/index_writer/` | Upsert/delete chunks + ACL metadata, report status to NestJS backend | `#233`–`#237` |
| Worker Runner | `workers/` | Dedicated async worker process separating heavy ingestion from query latency | `#226` |

### 3. RAG Data Stores, Support Systems, & Shared Model Providers
| Area | Folder | Responsibility | Planned Issues |
| :--- | :--- | :--- | :--- |
| Relational Store | `stores/relational_store/` | Derived index state schema in MySQL (never duplicates backend users/docs) + readiness probe | `#212`, `#214` |
| Vector Store | `stores/vector_store/` | Hybrid vector/keyword engine + readiness probe | `#210`, `#212`, `#233`, `#244` |
| Object Storage | `stores/object_storage/` | Read-only raw document access (MinIO/S3 or local) + readiness probe | `#212`, `#213`, `#227` |
| Antivirus *(optional)* | `stores/antivirus/` | ClamAV TCP `zPING` probe when `RAG_CLAMAV_ENABLED=true` | `#212`, `#213` |
| Cache Layer | `support/cache/` | Redis connectivity probe, embedding & answer caches | `#212`, `#261`, `#262` |
| Observability | `support/observability/` | JSON logging (`request_id`, stage, duration_ms, secret redaction) & tracing | `#212`, `#220`, `#263` |
| Model Providers | `model_providers/` | Configured roles: `query_rewriter/`, `embedding/`, `reranker/`, `generation/` | `#221`, `#222` |
| Contracts & Core | `contracts/`, `core/` | Pydantic settings, middleware, auth, contract models (`1.0`) | `#212`, `#215`, `#216` |

---

## Quick Start (Local Python 3.13+)

```bash
cd rag
python -m venv .venv

# Windows PowerShell:
.\.venv\Scripts\Activate.ps1
# macOS / Linux:
# source .venv/bin/activate

pip install -e ".[dev]"
cp .env.example .env
```

### Run the Service (One Command)

```bash
# Required: configure an inbound service token before calling /internal/v1/*
export RAG_SERVICE_TOKEN="dev-rag-service-token"   # PowerShell: $env:RAG_SERVICE_TOKEN="..."
python -m orvia_rag
# or: uvicorn orvia_rag.main:app --host 127.0.0.1 --port 8090
```

- Liveness *(requires token)*: `GET http://127.0.0.1:8090/internal/v1/health` → `200 OK`
- Readiness *(requires token)*: `GET http://127.0.0.1:8090/internal/v1/ready` → `200 OK` when all required stores respond; `503 Service Unavailable` with per-store diagnostics (`status: "unreachable" | "misconfigured"`) if any store cannot be reached.
- Contracts & JSON Schema *(`#215`, requires token)*:
  - `GET /internal/v1/contracts`: supported contract version (`1.0`), canonical error codes, and model names
  - `GET /internal/v1/contracts/schema`: Draft 2020-12 JSON Schema bundle shared with `api/` contract tests
  - `POST /internal/v1/contracts/validate/{query|answer|ingest|version-status}`: strict camelCase contract validation (`X-Orvia-Contract-Version: 1.0`, rejecting unsupported versions with `CONTRACT_UNSUPPORTED_VERSION` and invalid payloads with `CONTRACT_VALIDATION_ERROR` / `RAG_ACCESS_FILTER_REQUIRED`)
- **Query Request Receiver (`#239`)**: `POST /internal/v1/query` validates `RagQueryRequest` (`X-Orvia-Contract-Version: 1.0`, `X-Request-Id`), initializes per-stage `QueryTimer` metrics, enforces a non-empty `AccessFilter` before any search runs (returning a `notEnoughEvidence=True`, zero-citation refusal immediately when access scope is empty), and resolves the target Qdrant collection from space/school mappings or `rag_index_registry` (returning `404 RAG_SPACE_NOT_FOUND` for unknown spaces).
- **Follow-Up Query Rewriting (`#240`)**: `FollowUpQueryRewriter` (`query_pipeline/query_preprocessor/`) inspects bilingual FR/EN follow-up signals (`needs_query_rewrite`) to skip standalone questions at zero LLM cost, rewrites follow-ups in the user's language via `ModelRouter.query_rewriter` under a bounded timeout (`RAG_QUERY_REWRITE_TIMEOUT_SECONDS`), returns `rewrittenQuery`/`originalQuestion` in response metadata (`parameters`), and falls back safely to the original question on timeout or error.
- **Configurable Query Expansion (`#241`)**: `QueryExpander` supports global (`RAG_QUERY_EXPANSION_ENABLED`, default `false` per [query expansion eval](../docs/decisions/rag-query-expansion.md)) and per-request (`expandQuery`) toggling across `rules`, `model`, and `hybrid` modes while keeping original terms strictly weighted higher (`1.0` vs `0.35`).
- **Question Decomposition (`#242`)**: `QuestionDecomposer` detects multi-part FR/EN questions (`needs_decomposition`) while leaving simple questions untouched, splits complex queries into at most `RAG_QUERY_DECOMPOSITION_MAX_SUB_QUESTIONS` (`3`) sub-questions, and provides `retrieve_and_merge_subqueries()` for parallel fan-out and round-robin deduplicated candidate merging prior to reranking.
- **Query Embedding & Index Parity (`#243`)**: `QueryEmbeddingService` (`query_pipeline/query_embedding/`) vectorizes standalone/expanded/decomposed queries into dense + sparse vectors using the configured indexing model, reuses `#261` `CachedEmbeddingProvider` so repeated queries embed only once, and refuses any model, model-version, or dimension mismatch against the target collection (`QueryEmbeddingMismatchError`).
- **Pre-Filtered Dense Retrieval (`#244`)**: `DenseRetriever` (`query_pipeline/retrieval/`) executes Qdrant `"dense"` cosine nearest-neighbor search with `build_retrieval_qdrant_filter()` enforced strictly inside Qdrant (`school_id`, `school_ids`, `group_ids`, `role_ids`, `role_names`, `user_ids`, `space_id`, `document_id`, `language`, `deleted=False`, `is_active=True`, `is_published=True`)—never post-filtering—returning `RetrievedChunkCandidate` objects with full citation & `0..1` zone metadata.
- **FR/EN Sparse Keyword Retrieval (`#245`)**: `BilingualSparseAnalyzer` and `SparseRetriever` perform accent folding (`élève` == `eleve`), per-language FR/EN stemming, stopword filtering, and exact code/number preservation & boosting (`PUMP-402`, `SEC-2026-01`, `LIB-707`), enforcing the same pre-search ACL filter inside Qdrant.
- **Dense-Weighted Hybrid RRF Fusion (`#246`)**: `HybridFusionRetriever` and `fuse_dense_and_sparse_rrf` execute ACL-filtered dense and sparse Qdrant searches in parallel (`asyncio.gather`), deduplicate strictly by `chunk_id` while preserving per-channel ranks and scores for debugging, rank passages found in both searches first, and default to `0.70` dense / `0.30` sparse (`k=60`) so cross-lingual `FR->EN` recall stays intact (`#246`).
- **Cross-Encoder Reranking & Safe Fallback (`#247`)**: `CrossEncoderRerankerService` (`query_pipeline/reranking/`) rescores up to `RAG_RERANK_CANDIDATE_LIMIT` (default `40`) fused candidates via `ModelRouter.reranker` (`BAAI/bge-reranker-v2-m3` TEI/OpenAI-compatible providers) and keeps `RAG_RERANK_TOP_N` (default `8`), always failing open to fusion order on timeout (`RAG_RERANK_TIMEOUT_SECONDS=3.0`) or provider error so retrieval never breaks user queries (`#247`).
- **Post-Rerank No-Evidence Gate (`#248`)**: `EvidenceGateService` (`query_pipeline/reranking/evidence_gate.py`) checks top scores and minimum qualifying passage counts (`RAG_EVIDENCE_MIN_TOP_RERANK_SCORE`, `RAG_EVIDENCE_MIN_PASSAGE_RERANK_SCORE`, `RAG_EVIDENCE_MIN_PASSAGES`, with dense/fused fallback thresholds) and returns a strict `notEnoughEvidence=True`, zero-citation refusal (`build_insufficient_evidence_answer`) before generation so unanswerable queries never invoke the LLM or invent citations (`#248`).
- **Context Assembly & Token Budgeting (`#249`)**: `ContextAssembler` (`query_pipeline/context_assembly/`) merges contiguous same-page chunks while removing `#231` overlap text and computing union `0..1` `CitationZone`s, deduplicates exact/near-duplicate passages, orders by `relevance` or `document_page`, fits strictly inside `RAG_CONTEXT_TOKEN_BUDGET`, and assigns stable `[1]..[n]` citation numbers with full document/version/page provenance (`#249`).
- **Context Compression (`#250`)**: `ContextCompressor` (`query_pipeline/context_assembly/compressor.py`) activates only when assembled context exceeds `RAG_CONTEXT_TOKEN_BUDGET`, selecting the highest-relevance sentences first (and preserving table headers) with zero LLM cost, calling `ModelRouter.generation` only if still over budget, and always preserving `[1]..[n]` numbers and document/version/page/zone provenance (`#250`).
- **Versioned Fenced Prompt Builder (`#253`)**: `PromptBuilder` (`query_pipeline/prompt_builder/`) builds reproducible, version-tagged (`RAG_DEFAULT_PROMPT_VERSION="prompt-v1"`) system + user prompts with `<sources_data>` and `<passage id="[n]">` delimiters treating passages as untrusted data, strict `[n]` citation and insufficient-evidence rules, user-language enforcement (`fr`/`en`), and `promptVersion` answer metadata (`#253`).
- **Prompt Injection Defense & Eval Suite (`#254`)**: `sanitize_untrusted_text`, `assess_question_injection`, and `is_output_safe_from_leakage` (`query_pipeline/prompt_builder/injection_defense.py`) strip invisible unicode, neutralize EN/FR instruction-override/system-prompt-exfiltration/cross-tenant patterns, remove external markdown images & URLs, log aggregate category counts only (`request_id`-scoped), and achieve `0` leaks / `100%` behavior preservation on `eval/corpus/injection_cases.json` (`evaluate_prompt_injection_suite`, `#254`).
- **Answer Generation & Metering (`#255`)**: `AnswerGeneratorService` (`query_pipeline/generation/`) invokes `ModelRouter.generation` with `BuiltPrompt`, enforces bounded timeouts and ordered fallback failovers (mapping failures to `RAG_TIMEOUT`, `RAG_BUDGET_EXCEEDED`, or `RAG_MODEL_UNAVAILABLE`), records stage timings onto `QueryTimer`, and returns model/prompt provenance (`parameters`), token counts, and `Decimal`-derived USD cost via `GeneratedAnswer` and `build_generation_metrics_payload` (`#255`).
- **Citation Marker Verification (`#256`)**: `CitationVerifierService` (`query_pipeline/post_processor/`) verifies every numeric `[n]` marker against sent `BuiltPrompt.passage_markers` (preserving code/link spans), strips fabricated markers or invokes at most one corrective regeneration pass, counts `citationsValid` and `citationsInvalid`, and falls back strictly to `notEnoughEvidence=True` if no verified citation remains for a factual answer (`#256`).
- **Full Citation Mapping & Coordinates (`#260`)**: `CitationMapperService` (`query_pipeline/post_processor/mapper.py`) maps each verified `[n]` marker to its ordered `MessageCitation` (`documentId`, `versionId`, `documentName`, `versionNumber`, `pageOrImageId`, focused `excerpt`, `[0..1]`-clamped `CitationZone`), selects the best-matching sub-block (`ChunkSpanInfo` / `page_zones`) when a passage covers multiple blocks, records per-marker scores (`citationScores`), and normalizes output formatting & language consistency (`#260`).
- **Streamed Answer Delivery (`#257`)**: `AnswerStreamService` (`query_pipeline/generation/streamer.py`) and `FallbackGenerationClient.generate_stream()` stream `delta` SSE frames as tokens arrive over `POST /internal/v1/query` (`stream=True`) and `POST /internal/v1/query/stream`, emit a terminal `final` event carrying verified `MessageCitation`s and metadata (`replacedText=True` whenever post-processing changes text), handle client disconnects/cancellations cleanly, and keep non-streaming JSON responses untouched (`#257`).
- **Content Moderation Guardrails (`#272`)**: `ContentModeratorService` (`query_pipeline/post_processor/moderation.py`) applies bilingual rule checks and optional LLM classification (`RAG_MODERATION_ENABLED`, `RAG_MODERATION_USE_MODEL`) to both questions and answers, returning friendly localized refusal messages without logging blocked content (`request_id`-scoped), while guaranteeing `0` false positives across normal school documents and questions (`#272`).
- **ACL-Safe Answer Cache & Invalidation (`#262`)**: `AnswerCacheService` (`support/cache/answer_cache.py`) caches completed answers and `notEnoughEvidence` refusals under short TTL (`RAG_CACHE_ANSWER_TTL_SECONDS=300`) keyed strictly by SHA-256 of `(standalone_query, access_filter_sha256, index_version, prompt_version, model_name, language)`, so user A's cached answer never crosses to user B's filter; any indexing, ACL update, or deletion bumps `index_version` and deletions purge stored namespace keys immediately (`#262`).
- **OTLP-Ready Tracing & Per-Stage Timings (`#263`)**: `QueryTraceRecorder`, `TraceSpan`, and `normalize_stage_timings` (`support/observability/tracing.py`) instrument all 10 canonical query stages (`receive`, `rewrite`, `embed`, `dense`, `sparse`, `fusion`, `rerank`, `assemble`, `generate`, `verify`), attach `stageTimingsMs` + `traceId` to every answer's `parameters` (and `trace` when enabled), log `slow_query` warnings above `RAG_SLOW_QUERY_THRESHOLD_MS` with `request_id` and bottleneck breakdown without leaking PII, and emit standard OTLP-compatible span dicts (`#263`).
- **Conversation Memory & End-to-End Query Orchestrator (`#252`)**: `RagConversationMemoryService` & `apply_preferred_document_boost` (`query_pipeline/query_preprocessor/memory.py`) bound recent turns (`RAG_MEMORY_RECENT_TURNS_MAX`) across both query rewriting (`FollowUpQueryRewriter`) and generation (`PromptBuilder`), refresh rolling summaries every `K` turns via `ModelRouter.summarizer` (`query_rewriter` cheap model chain, returning `parameters["rollingSummary"]` with sanitized deterministic fallback), and soft-boost previously cited documents strictly inside Qdrant ACL-filtered results; wired with `RagQueryPipelineRunner` (`query_pipeline/runner.py`) across `POST /internal/v1/query` and `/query/stream` (`#252`).
- **Search-Only Retrieval API (`#280`)**: `POST /internal/v1/search` (`CorpusSearchService`) shares the exact same `AccessFilter`, `CollectionResolver`, query embedding, hybrid fusion, and cross-encoder reranking stages as chat without calling answer generation, supporting optional `spaceIds`, `documentIds`, and `languages` filters (`#280`).
- Interactive OpenAPI docs *(disabled in `production`; protected in non-prod)*: `http://127.0.0.1:8090/internal/v1/docs`
- Ingestion Trigger & Background Workers *(`#225`, `#226`, requires token & `X-Orvia-Contract-Version: 1.0`)*:
  - `POST /internal/v1/ingest`: validates `RagIngestRequest`, persists one idempotent `RagIndexingJob` in `rag_indexing_jobs`, atomically enqueues one `RagIngestQueueMessage` into Redis (`RAG_INGEST_QUEUE_KEY`), and immediately returns `202 Accepted` (`RagIngestAcceptedResponse` with `jobId` and `deduplicated` flag). Conflicting reuse of an `idempotencyKey` returns `409 Conflict`. See [Idempotent Document Ingestion Trigger ADR](../docs/decisions/rag-ingestion-trigger.md).
  - `GET /internal/v1/ingest/jobs/{jobId}`: inspects persisted job metadata including `status`, `attemptCount`, `stageTimingsMs`, `pageCount`, and `chunkCount` (`200 OK` or `404 RAG_DOCUMENT_NOT_FOUND`).
  - `orvia-rag-worker` (`python -m orvia_rag.workers`): executes queued jobs asynchronously outside the HTTP API process with configurable concurrency (`RAG_WORKER_CONCURRENCY`), page-scaled dynamic timeouts, lease heartbeats, exponential backoff retries (`RAG_INGEST_RETRY_ZSET_KEY`), dead-letter queue routing (`RAG_INGEST_DLQ_KEY`), and crash-safe lease recovery. See [Indexing Worker Queue, Retries & DLQ ADR](../docs/decisions/rag-indexing-workers.md).
  - Raw Document Loader *(`#227`)*: streams files by `storageKey` into temp scratch files with read-only credentials (`s3` SigV4 or `local` `:ro`), verifies backend SHA-256 checksums, optionally re-scans via ClamAV `zINSTREAM`, and guarantees temp file cleanup on both success and failure. See [Document Loader & Checksum Verification ADR](../docs/decisions/rag-document-loader.md).
  - Native PDF Extractor *(`#228`)*: `NativePdfExtractor` extracts reading-order headings, body paragraphs, and pipe-formatted tables with `[0..1]` `CitationZone` coordinates via `pdfplumber` (`pypdf` fallback), automatically detecting zero-text, low-density/image-dominant, and broken-CMap pages to route to OCR (`PageOcrHandler`). See [OCR & PDF Extraction ADR](../docs/decisions/ocr.md).
  - Visual OCR & Scan Preprocessing *(`#229`)*: `VisualOcrExtractor` decodes `JPEG`/`PNG`/`HEIC` with EXIF transpose, normalizes resolution, denoises/deskews with inverse affine coordinate recovery, rasterizes flagged PDF pages at `200 DPI`, runs `RapidOCR PP-OCRv6_tiny` ONNX (`Tesseract 5` fallback), and flags low-confidence/empty captures (`needs_vision_fallback=True`) rather than silently accepting poor reads.
  - Optional Vision Model Fallback *(`#271`)*: `VisionPageFallbackService` (off by default via `RAG_VISION_FALLBACK_ENABLED=false`) sends **only** OCR-flagged unreadable pages to `ModelRouter.vision` within strict per-document page/USD caps (`RAG_VISION_FALLBACK_MAX_PAGES_PER_DOC`, `RAG_VISION_FALLBACK_MAX_COST_USD_PER_DOC`), returning `[0..1]` `CitationZone` blocks marked `source="vision_model"`. Note: remote vision APIs receive page images of flagged pages; use self-hosted `ollama`/`vllm` for zero egress.
  - Per-Page Language Detection *(`#230`)*: `PageLanguageDetector` detects `"fr"`, `"en"`, or `"other"` per extracted page (handling mixed bilingual pages and ultra-short/numeric pages) inside the worker `"language_detection"` stage with zero network calls, feeding language-aware chunking and retrieval.
  - Structure-Aware Chunking *(`#231`)*: `DocumentChunker` splits headings, paragraphs, and tables with configurable size/overlap (`RAG_DEFAULT_CHUNK_SIZE_TOKENS`, `RAG_DEFAULT_CHUNK_OVERLAP_TOKENS`), keeps section titles and per-page merged `[0..1]` `CitationZone` provenance on every chunk, repeats column headers across split oversized tables, and generates deterministic UUIDv5 `chunk_id`s so retries/re-runs overwrite without duplicates.
  - Batch Chunk Embedding *(`#232`)*: `ChunkEmbeddingService` embeds chunks in configurable batches (`RAG_EMBEDDING_BATCH_SIZE`) through `ModelRouter.embedding` + `#261` Redis `CachedEmbeddingProvider` (reusing cache across reruns and producing both dense and model/lexical sparse vectors with configurable `RAG_EMBEDDING_DEVICE`), while persisting `(embedding_model, embedding_model_version, embedding_dimension)` onto `rag_index_registry` so model upgrades/drift trigger detection.
  - Vector Index Writer, Deletion & Live ACL Updates *(`#233`, `#236`, `#237`)*: `VectorIndexWriterService` + `QdrantVectorStore` creates hybrid `"dense"` (INT8 scalar-quantized) + `"sparse"` Qdrant collections with pre-search ACL payload indexes (`school_id`, `school_ids`, `space_id`, `document_id`, `version_id`, `group_ids`, `role_ids`, `role_names`, `user_ids`, `language`, `deleted`, `index_version`), stages deterministic UUIDv5 chunks as `deleted=True, is_active=False`, verifies exact written point count before promoting both Qdrant and `rag_index_registry` atomically, retires/purges prior versions only after `v2` is live (zero-downtime replacement), idempotently hides + deletes document/space chunks on `document.deleted`, `document.unpublished`, or `space.deleted` while canceling active document/space jobs, and applies `document.access_changed` (`action="update_access"`) in-place via `set_payload` + `index_version` cache invalidation bump with zero re-embedding. See [Vector Store ADR](../docs/decisions/vector-store.md).
  - On-Demand & Zero-Downtime Collection Reindex *(`#238`)*: `CollectionReindexService` exposes `/internal/v1/reindex/{version|space|collection}` + progress/cutover/cancel routes (`POST`/`GET`), enforces admin-only authorization (`PLATFORM_ADMIN` platform-wide, `SCHOOL_ADMIN` school-scoped), tracks `rag_reindex_runs`, and executes full model/chunking migrations in a shadow Qdrant collection before atomically switching `RAG_VECTOR_COLLECTION_ALIAS` + active `RagCollectionConfig` and deleting the obsolete collection without interrupting live queries.
  - Status Callbacks *(`#234`)*: `IndexingStatusReporter` persists ordered stage transitions (`ocr` → `segmentation` → `indexing` → `available` | `error`) into `rag_status_callbacks` with strict per-job FIFO ordering, exponential backoff retries across backend outages, and credential/path-redacted `reason` strings. See [Ordered & Outage-Resilient Worker Status Callbacks ADR](../docs/decisions/rag-status-reporting.md).
  - Embedding Cache & Metrics *(`#261`)*: `CachedEmbeddingProvider` wraps configured embedding providers with a namespaced TTL `RedisCacheStore` (`orvia:rag:cache:emb:v1:<sha256>`, zero PII in keys), partial-batch miss resolution, and `/internal/v1/metrics` (`hit_rate`) + `/internal/v1/metrics/prometheus`. See [Namespaced Cache Layer & Embedding Cache ADR](../docs/decisions/rag-embedding-cache.md).

---

## Security, Network Binding & Token Rotation (`#216`)

- **All `/internal/v1/*` endpoints require authentication** (`Authorization: Bearer <token>` or `X-Service-Token`). Missing, malformed, wrong, expired, or unconfigured tokens receive an identical `401 RAG_UNAUTHORIZED` JSON refusal carrying `requestId` and log `stage="service_auth"` without ever logging token secrets.
- **Private-network-only binding**: `RAG_HOST` defaults to `127.0.0.1` and rejects public IPs/hostnames as well as `0.0.0.0` / `::` unless `RAG_ALLOW_WILDCARD_BIND=true` inside a private container network (never publish public ports on `0.0.0.0`).
- **Zero-downtime rotation**: configure both `RAG_SERVICE_TOKEN` and `RAG_SERVICE_TOKEN_PREVIOUS` (or `RAG_SERVICE_TOKENS` / live-reloaded `RAG_SERVICE_TOKEN_FILE`) during rollouts, then drop the previous key cleanly.
- **Distinct outbound credential**: `RAG_BACKEND_CALLBACK_TOKEN` is used by `BackendCallbackClient` for RAG → Backend callbacks and is validated to never equal any inbound service token.

---

## Shared Contracts & Schema Export (`#215`)

All internal payloads share contract version `1.0` (`SUPPORTED_CONTRACT_VERSION`) and align 1:1 with NestJS `#119` chat/citation entities (`camelCase` wire fields, `extra="forbid"`, `0..1` `CitationZone` bounds, `notEnoughEvidence` invariants, `AccessFilter`, `RagIngestRequest`, `RagVersionStatusCallback`, and `ContractErrorResponse`).

```bash
# Regenerate rag/schemas/internal-v1.contract.schema.json after contract edits
python -m orvia_rag.contracts.schema_export

# Verify committed JSON Schema matches live Pydantic models (CI guard)
python -m orvia_rag.contracts.schema_export --check
```

---

## Structured Logging & Traceability (`#220`)

- **Single `X-Request-Id` end-to-end**: `api/` (`RequestIdMiddleware` via `AsyncLocalStorage`, `ProcessingQueueService`, `ConversationsService`) propagates one sanitized `requestId` into `rag/` HTTP calls (`RequestIdMiddleware`), background workers (`WorkerJobContext`), and outbound callbacks (`BackendCallbackClient`).
- **Privacy & secret redaction**: `question`, `excerpt`, `content`, and raw document text are never logged in plain text; `JsonLogFormatter` and backend `sanitizeLogFields` emit deterministic SHA-256 hashes + character lengths alongside masked credentials (`***`).
- **Tracing guide**: see [Following a single `request_id` across Backend, RAG & Workers](../docs/decisions/rag-request-tracing.md).

---

## Derived Relational Store & Migrations (`#214`)

- **Derived index state only**: `RAG_RELATIONAL_STORE_URL` (also accepting `ORVIA_RAG_MYSQL_DSN` for migration CLI scripts) stores only `rag_collection_configs`, `rag_index_counters`, `rag_index_registry` (keyed by backend `document_id` + `version_id`), and `rag_indexing_jobs`. Backend domain tables (`users`, `documents`, `document_versions`, `document_access`) are never duplicated, and the entire store can be rebuilt from backend MySQL (`api/`) + object storage.
- **Architecture doc**: see [RAG Derived-State Relational Store & Migrations](../docs/decisions/rag-relational-store.md).

```bash
# Upgrade, inspect, render offline SQL, or roll back via Alembic CLI wrapper
orvia-rag-db upgrade
orvia-rag-db current
orvia-rag-db sql
orvia-rag-db downgrade --revision base
```

---

## Configuration-Driven Model Providers (`#221`, `#222`)

- **4 isolated model roles**: `generation`, `query_rewriter`, `embedding`, and `reranker`, each behind a role interface supporting both **remote APIs** (`deepseek`, `openai_compatible` for OpenAI/OpenRouter/Jina/Cohere) and **self-hosted deployments** (`ollama`, `tei`, `vllm`, `infinity`).
- **DeepSeek V4 Flash default generation (`#222`)**: reads `DEEPSEEK_API_KEY` (or `RAG_GENERATION__PRIMARY__API_KEY`), defaults to fast non-reasoning mode (`RAG_GENERATION_FAST_MODE=true`, `thinking={"type": "disabled"}`) with an `8.0s` timeout target, configurable `RAG_GENERATION_TEMPERATURE` / `RAG_GENERATION_MAX_TOKENS`, configurable token pricing (`input_price_per_1m_tokens`, `output_price_per_1m_tokens`), and automatic mapping of rate limits / timeouts / server outages to canonical `ContractErrorCode` responses (`RAG_BUDGET_EXCEEDED`, `RAG_TIMEOUT`, `RAG_MODEL_UNAVAILABLE`).
- **Privacy note**: when remote generation (`deepseek` / OpenAI-compatible) is active, the user question and ACL-filtered contextual passages are transmitted externally over TLS to that provider API (zero raw text in Orvia logs; switch to self-hosted `ollama` / `vllm` via config for air-gapped inference).
- **Ordered fallback & metering**: primary failures automatically fail over through configured fallback targets and return exact `model_used`, `provider_used`, `fallback_used`, token counts, and `Decimal` USD cost (`cost_usd`) — see [Model Provider Layer Architecture](../docs/decisions/rag-model-providers.md).

---

## Phase B Evaluation Spikes & Locked Stack Decisions (`#208`–`#211`)

Benchmark harnesses under `rag/eval/` run on isolated `2`-vCPU Linux containers using optional dependencies (`pip install -e ".[dev,eval,spikes]"`) so production containers stay lean until Phase D/E features roll out:

- **Native PDF & Visual OCR (`#208`)**: `pdfplumber` (`MIT`, `0.046 s/page`, `72.85 MiB` RSS) + `RapidOCR PP-OCRv6_tiny` (`Apache-2.0`, `200 DPI`, `4.94 s/page`, `100%` French accents across scans & `JPEG`/`PNG`/`HEIC` photos; `Tesseract 5` fallback) — see [`docs/decisions/ocr.md`](../docs/decisions/ocr.md).
- **Multilingual Embeddings (`#209`)**: `BAAI/bge-m3` INT8 ONNX (`1024`-d dense + native `sparse_linear`, `1.0000` `Recall@5` & `FR -> EN`, `1,383.9 MiB` RSS in persistent sidecar) — see [`docs/decisions/embeddings.md`](../docs/decisions/embeddings.md).
- **Vector & Hybrid Search (`#210`)**: `Qdrant v1.13.6` (`dense` INT8 + `sparse` hybrid RRF, `5/5` authorized hits & `0` leaks, `p95 = 32.14 ms` narrow ACL, `286 MiB` RAM @ 100k chunks) — see [`docs/decisions/vector-store.md`](../docs/decisions/vector-store.md).
- **End-to-End Thin Slice & Sizing (`#211`)**: `449.38 ms` local cold pipeline (`1.60 ms` Redis cache hit, `19.63 ms` Qdrant ACL search) within `8,000 ms` SLA and `$0.00010`–`$0.00025`/query via DeepSeek V4 Flash — see [`docs/decisions/thin-slice-e2e.md`](../docs/decisions/thin-slice-e2e.md) and [`docs/architecture-rag-pipeline.md`](../docs/architecture-rag-pipeline.md).

---

## Quality Checks

```bash
ruff check src tests
ruff format --check src tests
mypy src tests
python -m orvia_rag.contracts.schema_export --check
pytest -v
```

---

## Docker Compose Stack (`#213`) & Container Build

From the **repository root**, copy `.env.example` to `.env`, populate the required secrets (see the root [README.md](../README.md#2-rag-stack-via-docker-compose-composeyaml--recommended) for one-line bash and PowerShell generators), and launch the full stack:

```bash
docker compose up -d --wait
```

This starts and health-checks `mysql-rag`, `rag-migrate`, `redis`, `qdrant`, `minio`, `minio-init` (least-privilege `orvia-rag-readonly` credentials), `clamav`, `rag` (`python -m orvia_rag.healthcheck --ready`), and `rag-worker` (`python -m orvia_rag.workers` + `orvia_rag.workers.healthcheck`).

- **Resource requirements**: 4 GB RAM / 2 vCPU minimum (**8 GB RAM / 4+ vCPU recommended**); measured idle footprint is ~1.87 GiB (~2.7 GiB peak during ClamAV DB reload).
- **Reset local RAG data**: `docker compose down -v --remove-orphans` (or reset derived MySQL schema only via `docker compose run --rm rag-migrate orvia-rag-db downgrade --revision base && docker compose run --rm rag-migrate orvia-rag-db upgrade`).
- **ADR**: [Local RAG Stack via Docker Compose](../docs/decisions/rag-docker-compose.md).

### Standalone Single-Container Build & Run

```bash
docker build -t orvia-rag:local ./rag
docker run --rm -p 127.0.0.1:8090:8090 -e RAG_SERVICE_TOKEN=dev-rag-service-token orvia-rag:local
```

> In a single container without Compose backing stores running, `/internal/v1/health` reports `200 OK` (verified by `orvia_rag.healthcheck`) and `/internal/v1/ready` returns `503 Service Unavailable` listing the unreachable backing stores.
