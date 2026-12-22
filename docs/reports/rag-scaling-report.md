# Orvia RAG Scaling Axes, Acceptance Gates & E2E Architecture (`#269`, `#273`, `#298`)

- **Acceptance CLI**: `python -m orvia_rag.eval acceptance` ([`acceptance_gates.py`](../../rag/src/orvia_rag/eval/acceptance_gates.py))
- **Load & Scaling CLI**: `python -m orvia_rag.eval load-test` ([`load_test.py`](../../rag/src/orvia_rag/eval/load_test.py))
- **Backend Real-RAG E2E Suite**: [`api/test/rag-full-flow.e2e-spec.ts`](../../api/test/rag-full-flow.e2e-spec.ts) (`npm run test:e2e:real-rag`)
- **CI Workflow**: [`.github/workflows/rag-eval-and-e2e.yml`](../../.github/workflows/rag-eval-and-e2e.yml)

---

## 1. Documented Scaling Axes (`#273`)

Defined in `DEFAULT_SCALING_AXES` inside [`load_test.py`](../../rag/src/orvia_rag/eval/load_test.py) based on the active containerized architecture (`MySQL 8.4` + `Redis 7.4` + `Qdrant v1.13.6` + `MinIO` + `bge-m3-embedder` INT8 ONNX + `rag` + `rag-worker`):

| Scaling Axis | Bottleneck Signal Observed / Modeled | Configuration & Infrastructure Levers | Expected Impact |
| :--- | :--- | :--- | :--- |
| **1. More Documents (Corpus Size)** | Qdrant RAM/index scan latency & ingestion backlog duration | Increase `RAG_VECTOR_UPSERT_BATCH_SIZE` (`64 -> 128`) and `RAG_EMBEDDING_BATCH_SIZE` (`32 -> 64`); enable Qdrant scalar quantization (`int8`) & HNSW payload indexes; shard large schools onto dedicated collections via `rag_collection_configs` + blue/green alias cutover (`#238`) | Sustains 10x–100x chunks with sub-50ms ACL-filtered ANN lookup |
| **2. More Requests (Concurrency & QPS)** | CPU ONNX reranker saturation (`2642.79 ms` mean in `tuned-final`), DeepSeek tail latency, or worker lag | Scale stateless `rag` API replicas behind proxy; scale `bge-m3-embedder` CPU threads (`ORT_INTRA_THREADS`) or sidecar replicas; scale `rag-worker` replicas / `RAG_WORKER_CONCURRENCY` (`2 -> 4..8`) with Redis leases; tune `RAG_RERANK_CANDIDATE_LIMIT` (`12`) & `RAG_CACHE_ANSWER_TTL_SECONDS` (`300s+`) | Linear throughput scaling up to LLM RPM limits while protecting `< 8s` p95 |
| **3. More Domains (Schools / Languages)** | Cross-school filter selectivity or domain vocabulary drift | Map schools to dedicated `school_collection` entries in `rag_collection_configs`; configure school `language` hints (`fr`/`en`) & calibrated evidence thresholds; isolate heavy schools across MinIO prefixes & Qdrant nodes | Zero noisy-neighbor degradation and sub-linear per-school index size |
| **4. More Teams (Product Surfaces & AI)** | Prompt/embedding upgrades or rate-limit contention across surfaces | Use `ModelRouter` primary+fallback chains (`generation`, `query_rewriter`, `embedding`, `reranker`, `vision`); ship embedding/chunking changes via shadow collection build + atomic alias cutover (`#238`); track cost per surface via `rag_metrics` + CI gates | Independent team rollouts without reindexing outages |

---

## 2. Observed VPS Bottleneck Profile (`tuned-final`, `2026-12-14`)

From live single-node VPS benchmark (`tuned-final`, `4 vCPU / 7.6 GiB` shared host, `bge-m3-embedder` capped at `3.0` CPUs / `2560M` RAM):

- **Hybrid Retrieval Mean (`221.04 ms`)**: Fast Qdrant dense+sparse RRF with ACL payload filters after eliminating redundant `collection_exists()` round-trips (`qdrant_store.py`).
- **Cross-Encoder Reranking Mean (`2642.79 ms`)**: Largest latency share (~`78%` of total mean `3375.53 ms`). Setting `RAG_RERANK_CANDIDATE_LIMIT=12` (`RAG_RERANK_TOP_N=6`, `RERANK_MAX_LENGTH=256`, length-sorted batching) cut `latency_p95_ms` from `8502.35 ms` (`baseline`) to **`6095.23 ms`** (`<= 8000 ms` target).
- **Generation Mean (`507.63 ms`)**: DeepSeek `deepseek-chat` non-reasoning fast mode (`thinking: {"type": "disabled"}`) averages ~0.51s and `$0.000117`/query.

---

## 3. Acceptance Gates (`#269`) & Real-RAG Backend E2E (`#298`) Status

- **Acceptance Criteria Checker (`AC1`–`AC6`)** ([`acceptance_gates.py`](../../rag/src/orvia_rag/eval/acceptance_gates.py)): Automated checks for multi-format extraction (`DOCX`/`XLSX`/`PPTX`/`MD`/`CSV` + corpus PDFs/photos), ACL isolation (`allow_all_schools=false`, role/group scoping, deletion), page/zone citations (`0..1`), unanswerable refusal behavior, `p95 <= 8000 ms` gate, and out-of-the-box offline regression coverage in [`test_eval_harness_and_gates.py`](../../rag/tests/test_eval_harness_and_gates.py).
- **Backend <-> Real RAG E2E + S3 Storage** ([`s3-storage.service.ts`](../../api/src/storage/services/s3-storage.service.ts), [`rag-full-flow.e2e-spec.ts`](../../api/test/rag-full-flow.e2e-spec.ts)):
  - Added S3/MinIO storage driver in NestJS `api/` (`STORAGE_DRIVER=s3`) so uploads reach shared MinIO buckets directly.
  - Added `npm run test:e2e:real-rag` covering native/scanned/photo ingestion callbacks (`available`), follow-up chat with citations/zones, 6-role ACL checks, and unpublish/delete cleanup.
- **Verification Note**:
  - Offline checks (`pytest` 257/257, `api/` 1093 unit tests + 31 contract tests + 36 offline RAG E2E tests) and live `tuned-final` `12/12` VPS benchmark completed and passed.
  - Long-running live CLI `acceptance` (`#269`), 200-doc S3 `load-test` (`#273`), and live SSH-tunneled `test:e2e:real-rag` (`#298`) executions were stopped early per explicit user direction and remain ready to run at any time via the commands below or [`.github/workflows/rag-eval-and-e2e.yml`](../../.github/workflows/rag-eval-and-e2e.yml):

```bash
# #269 Acceptance gates against a saved eval JSON
python -m orvia_rag.eval acceptance --eval-json /tmp/eval_data/tuned_final.json --corpus-dir /tmp/eval_data/corpus --base-url http://127.0.0.1:8090 --token "$RAG_SERVICE_TOKEN" --out /tmp/eval_data/acceptance.json

# #273 10x document & multi-concurrency scaling benchmark (S3 storage mode)
python -m orvia_rag.eval load-test --base-url http://127.0.0.1:8090 --token "$RAG_SERVICE_TOKEN" --storage-mode s3 --s3-endpoint http://minio:9000 --s3-bucket orvia-documents --docs 200 --search-concurrency 1,4,8,12 --query-concurrency 1,4,8 --out /tmp/eval_data/load_test.json

# #298 Live NestJS <-> RAG full-flow E2E test
RUN_REAL_RAG_E2E=1 npm run test:e2e:real-rag
```
