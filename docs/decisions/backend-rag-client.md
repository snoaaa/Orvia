# Decision Note: Backend RAG Client Abstraction, Mock/Real Switching & Resilience (`#217`)

- **Status**: Accepted (`#217`)
- **Spec Reference**: `docs/eng_Projet_DeveloppementMobile_Architecture web avance_Inge_4_ISI version2.pdf` (§5.1, §6)

## Decisions

1. **Shared `RagService` Interface & Config-Driven Provider Selection**
   - Defined `RAG_SERVICE` (`RagService` interface) inside `api/src/rag-client/` aligned 1:1 with `rag/schemas/internal-v1.contract.schema.json` (`query`, `triggerIngest`, `getIngestJobStatus`, `checkHealth`, `getMetrics`).
   - `RagClientModule` selects `MockRagService` when `RAG_PROVIDER=mock` (default outside production) and `HttpRagClient` when `RAG_PROVIDER=real`, requiring zero code changes in chat endpoints (`ConversationsModule` / `ConversationsService`).

2. **Per-Call Timeouts, Safe-Call Backoff Retries & Circuit Breaker**
   - `HttpRagClient` binds an `AbortController` timer per operation (`RAG_QUERY_TIMEOUT_MS` default `8000` ms, `RAG_INGEST_TIMEOUT_MS` `5000` ms, `RAG_HEALTH_TIMEOUT_MS` / `RAG_METRICS_TIMEOUT_MS` `2000` ms).
   - Safe/idempotent operations (`checkHealth`, `getMetrics`, `getIngestJobStatus`, and `idempotencyKey`-guarded `triggerIngest`) retry up to `RAG_CLIENT_MAX_RETRIES` with bounded exponential backoff + jitter on transient `5xx`/`429`/transport errors. Non-idempotent `query` calls do not blindly duplicate LLM invocations on timeout.
   - `RagCircuitBreaker` trips `OPEN` after `RAG_CIRCUIT_BREAKER_FAILURE_THRESHOLD` consecutive availability failures (`RAG_STORE_UNAVAILABLE`, `RAG_TIMEOUT`, `RAG_MODEL_UNAVAILABLE`, `RAG_BUDGET_EXCEEDED`, `RAG_INTERNAL_ERROR`) — ignoring semantic `4xx` rejections — and rejects callers immediately with `503 RAG_STORE_UNAVAILABLE` until `RAG_CIRCUIT_BREAKER_OPEN_MS` expires for a `HALF_OPEN` recovery probe.

3. **Security Headers, Request ID Correlation & Error Mapping**
   - Every outgoing call sends `Authorization: Bearer <RAG_SERVICE_TOKEN>`, `X-Request-Id`, and `X-Orvia-Contract-Version`.
   - Upstream `ContractErrorResponse` payloads and transport failures map cleanly to `RagContractError` (`HttpException`) preserving `errorCode`, `retryable`, `requestId`, `details`, and secret-redacted messages.
