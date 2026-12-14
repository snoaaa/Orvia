# Model Provider Layer & DeepSeek V4 Flash Integration (`#221`, `#222`)

- **Spec Reference**: `docs/eng_Projet_DeveloppementMobile_Architecture web avance_Inge_4_ISI version2.pdf` (§2.3, §5.1)
- **Architectural Inspiration**: Adapted from RAGFlow's role-separated `llm/` abstraction into strongly typed async Python (`orvia_rag.model_providers`).

## 4 Independent Model Roles

| Role | Interface (`Protocol`) | Remote Providers | Self-Hosted Providers |
| :--- | :--- | :--- | :--- |
| `generation` | `GenerationProvider` | `deepseek` (**DeepSeek V4 Flash default**, fast non-reasoning mode, `8s` SLA), `openai_compatible` (`openai`, `openrouter`) | `ollama` (`/api/chat`), `vllm` (`/v1/chat/completions`) |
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

## DeepSeek V4 Flash Defaults & Contract Error Mapping (`#222`)

- **API Key & Non-Reasoning Mode**: Reads `DEEPSEEK_API_KEY` (or `RAG_DEEPSEEK_API_KEY` / `RAG_GENERATION__PRIMARY__API_KEY`) cleanly from the environment. By default (`RAG_GENERATION_FAST_MODE=true`), `DeepSeekGenerationProvider` enforces non-reasoning fast mode (`thinking: {"type": "disabled"}`) with an `8.0s` timeout and strips any accidental `<think>...</think>` blocks so responses satisfy Orvia's 8-second latency SLA.
- **Configurable Parameters**: `RAG_GENERATION__PRIMARY__MODEL_NAME` (`deepseek-chat` by default), `RAG_GENERATION_TEMPERATURE` (`0.1`), `RAG_GENERATION_MAX_TOKENS` (`1024`), and `RAG_GENERATION__PRIMARY__INPUT_PRICE_PER_1M_TOKENS` / `OUTPUT_PRICE_PER_1M_TOKENS` stay purely configuration-driven so model renames and pricing updates never require code edits.
- **Contract Error Mapping**: All FastAPI routes handle `ModelProviderError` via `map_model_error_to_contract_error`:
  - Rate limit (`429`) or exhausted credit/quota (`402`, `insufficient_balance`, `insufficient_quota`) -> `429 RAG_BUDGET_EXCEEDED` (`retryable=true`)
  - Upstream timeout -> `504 RAG_TIMEOUT` (`retryable=true`)
  - Server outage (`5xx`), transport error, or auth error -> `503 RAG_MODEL_UNAVAILABLE` (`retryable=true`)

## Privacy & External Data Transmission Notes (`#222`)

- **What leaves Orvia when remote generation is enabled**: Calling the remote DeepSeek V4 Flash API (`api.deepseek.com`) or any remote OpenAI-compatible provider **sends the user's question (plus recent conversation context when enabled) and retrieved contextual document passages/excerpts externally over HTTPS TLS**.
- **Access & logging safeguards**: Document ACL filtering runs strictly locally inside Orvia *before* passage assembly (`#234`), so unauthorized documents are never transmitted externally. Orvia application logs never log plaintext questions, passages, or `DEEPSEEK_API_KEY` (`#220`), storing only SHA-256 fingerprints, token counts, and USD cost.
- **Zero-egress option**: Deployments handling strictly confidential curricula/records can switch `RAG_GENERATION__PRIMARY__PROVIDER=ollama` (or `vllm`) in config with zero code changes so no questions or document passages leave the private network.

## Optional 5th Role: `vision` Fallback (`#271`)

- `ModelSuiteConfig` and `ModelRouter` now include an optional `vision` chain (`role="vision"`), supporting `ollama` (`/api/chat` multimodal, default self-hosted `qwen2.5vl:7b`), `openai_compatible` (`openai`, `openrouter`, `vllm` `/chat/completions` image_url), and `fake` for offline testing.
- **Disabled by default (`RAG_VISION_FALLBACK_ENABLED=false`)** so background OCR never incurs unexpected VLM charges or external data egress unless explicitly activated.
- **Privacy note**: Configuring a remote multimodal API for `vision` sends raw JPEG-encoded page images of flagged low-confidence pages to that external provider; use self-hosted `ollama` / `vllm` when strict school-data residency is required. See [OCR & PDF Extraction ADR](./ocr.md).

---

## Production Models Active on VPS Deployment (`compose.vps.yaml` & `embedder/server.py`)

Every production RAG role uses real neural models or real OCR engines (zero mocks in runtime services):

| Pipeline Stage / Role | Concrete Model / Engine | Runtime Location | Configuration Highlights |
| :--- | :--- | :--- | :--- |
| **Dense + Sparse Embedding (`embedding`)** | **`BAAI/bge-m3`** INT8 ONNX (`Xenova/bge-m3/onnx/model_int8.onnx` + `BAAI/bge-m3` `tokenizer.json` & `sparse_linear.pt`, `1024`-dim + lexical sparse) | Self-hosted [`bge-m3-embedder`](../../embedder/server.py) (`http://bge-m3-embedder:8081`, internal network) | `ORT_INTRA_THREADS=3`, `cpus: 3.0`, `memory: 2560M` (`RAG_EMBEDDING__PRIMARY__PROVIDER=tei`) |
| **Multilingual Reranker (`reranker`)** | **`jinaai/jina-reranker-v2-base-multilingual`** INT8 ONNX (`onnx/model_int8.onnx`) | Self-hosted [`bge-m3-embedder`](../../embedder/server.py) (`/rerank`) | `RERANK_MAX_LENGTH=256`, `RAG_RERANK_CANDIDATE_LIMIT=12`, `RAG_RERANK_TOP_N=6`, length-sorted batching |
| **Answer Generation & Query Rewrite (`generation`, `query_rewriter`, optional `#270` groundedness)** | **`deepseek-chat`** (DeepSeek V4 Flash, fast non-reasoning `thinking: disabled`) | Remote HTTPS (`https://api.deepseek.com/v1` via `DEEPSEEK_API_KEY`) | `RAG_GENERATION_TEMPERATURE=0.1`, `RAG_GENERATION_MAX_TOKENS=1024`, `8.0s` generation timeout |
| **Native PDF & Office Parsing** | **`pdfplumber`** (`pypdf` fallback) + **`python-docx`**, **`openpyxl`**, **`python-pptx`**, ODF/HTML/CSV/MD | `rag-worker` container | Sub-50ms/page structured extraction with bounding boxes |
| **Visual OCR (Scanned PDFs & Photos)** | **`RapidOCR PP-OCRv6_tiny`** (`det_tiny` + `rec_tiny` ONNX, pre-baked) + **`Tesseract 5`** (`fra+eng` fallback) + **`pillow-heif`** | `rag-worker` container (`200 DPI`) | Deskew, denoise, inverse zone mapping (`0..1`) |
| **Optional Vision Fallback (`vision`, disabled by default)** | Configurable multimodal provider (e.g., self-hosted Ollama `qwen2.5vl:7b` or OpenAI-compatible VLM) | Disabled (`RAG_VISION_FALLBACK_ENABLED=false`) | Opt-in per environment with page & USD budget caps |
