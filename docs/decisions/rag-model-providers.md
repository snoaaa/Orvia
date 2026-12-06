# Model Provider Layer Architecture (`#221`)

- **Spec Reference**: `docs/eng_Projet_DeveloppementMobile_Architecture web avance_Inge_4_ISI version2.pdf` (§2.3, §5.1)
- **Architectural Inspiration**: Adapted from RAGFlow's role-separated `llm/` abstraction into strongly typed async Python (`orvia_rag.model_providers`).

## 4 Independent Model Roles

| Role | Interface (`Protocol`) | Remote Providers | Self-Hosted Providers |
| :--- | :--- | :--- | :--- |
| `generation` | `GenerationProvider` | `openai_compatible` (`deepseek`, `openai`, `openrouter`) | `ollama` (`/api/chat`), `vllm` (`/v1/chat/completions`) |
| `query_rewriter` | `QueryRewriterProvider` | `openai_compatible` (JSON-mode rewrite + expansion) | `ollama`, `vllm` |
| `embedding` | `EmbeddingProvider` | `openai_compatible`, `jina` (`/embeddings`) | `tei` (`/embed`), `ollama` (`/api/embed`), `vllm`, `infinity` |
| `reranker` | `RerankerProvider` | `openai_compatible`, `jina` (`/rerank`), `cohere` (`/v2/rerank`) | `tei` (`/rerank` with logit sigmoid normalization), `vllm`, `infinity` |

Every role accepts a list of `ModelTargetConfig` candidates: `(primary, *fallbacks)`.

## Fallback Chain & Error Taxonomy

`execute_with_fallback` runs candidates in order and records sanitized `ProviderAttemptRecord` entries (`provider`, `model`, `deployment_type`, `status`, `error_code`, `latency_ms`) plus structured JSON stage logs (`stage="model_provider_call"`, `request_id`).

Fallback triggers automatically on:
- **Credit / quota exhaustion** (`HTTP 402` or response body markers like `insufficient_quota`, `insufficient_balance`, `billing`)
- **Rate limits** (`HTTP 429`)
- **Per-role timeouts** (`timeout_seconds`)
- **Upstream outages & malformed responses** (`HTTP 5xx`, transport errors, invalid/empty payloads)
- **Authentication failures** (`HTTP 401`/`403`, controlled by `fallback_on_auth_error=true`)

Every successful response returns `model_used`, `provider_used`, `deployment_type`, `fallback_used`, `attempt_count`, and `ModelUsage` (`tokens_in`, `tokens_out`, `total_tokens`, `Decimal`-computed `cost_usd`, `usage_estimated`). Calling `aggregate_usage(...)` merges per-role usage into a single request total matching `RagRequestMetricsPayload`.

## Configuration Without Code Changes

Swap any model, timeout, pricing rate, remote vs self-hosted endpoint, or fallback list without touching Python code:

```powershell
# Switch generation from remote DeepSeek to self-hosted Ollama with OpenAI fallback
$env:RAG_GENERATION__PRIMARY__PROVIDER = "ollama"
$env:RAG_GENERATION__PRIMARY__DEPLOYMENT_TYPE = "self_hosted"
$env:RAG_GENERATION__PRIMARY__MODEL_NAME = "qwen2.5:14b"
$env:RAG_GENERATION__PRIMARY__BASE_URL = "http://ollama:11434"
$env:RAG_GENERATION__FALLBACKS = '[{"provider":"openai","deployment_type":"remote","model_name":"gpt-4o-mini","base_url":"https://api.openai.com/v1","api_key":"sk-...","timeout_seconds":20,"input_price_per_1m_tokens":0.15,"output_price_per_1m_tokens":0.60}]'
```

Alternatively, point `RAG_MODEL_SUITE_FILE` to a mounted JSON file matching `ModelSuiteConfig`.
