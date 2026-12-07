# ADR: Multilingual Embedding Model Selection (`#209`, `§2.3`, `§4.4`)

- **Status**: Decided (`#209`) — Gates `#232` (batch chunk embedding) and `#243` (query embedding); pairs with `#261` (`CachedEmbeddingProvider`)
- **Architectural Reference**: [RAGFlow Reference Blueprint](rag-architecture-ragflow-reference.md) (`rag/llm/embedding_model.py` + `BAAI/bge-m3` multi-representation dense & sparse lexical weights)
- **Existing Runtime Alignment**: [`RagSettings`](../../rag/src/orvia_rag/core/config.py) defaults `RAG_EMBEDDING__PRIMARY__MODEL_NAME="BAAI/bge-m3"` (self-hosted `TEI`/ONNX, `deployment_type="self_hosted"`, `$0.00 / 1M` tokens)
- **Spike Harness & Tests**: [`rag/eval/embedding_spike.py`](../../rag/eval/embedding_spike.py), [`rag/tests/test_embedding_spike.py`](../../rag/tests/test_embedding_spike.py)
- **Evaluation Benchmark**: `83` corpus questions (`53` FR, `30` EN; including `10` `cross_language` with `6` `FR -> EN` cross-language queries, `13` exact codes/numbers, `12` tables) against `109` structural chunks (`34` unique corpus pages) in isolated `--cpus=2` Linux Docker containers.

---

## Executive Decision Summary

- **Selected Embedding Model**: **`BAAI/bge-m3`** (`MIT`, `1024`-dim dense + native learned sparse lexical weights), deployed **self-hosted locally** (ONNX INT8 / Hugging Face TEI per [`RagSettings`](../../rag/src/orvia_rag/core/config.py)).
- **Measured Performance (`BAAI/bge-m3` ONNX INT8 on `2`-vCPU Linux)**:
  - **Chunk Retrieval Quality (`dense_chunk`)**: **`Recall@1 = 0.9759`**, **`Recall@5 = 1.0000`**, **`Recall@10 = 1.0000`**, **`MRR@10 = 0.9880`**.
  - **Cross-Language (`French query -> English passage`, `6` questions)**: **`Recall@1 = 1.0000`**, **`Recall@5 = 1.0000`**, **`Recall@10 = 1.0000`**, **`MRR@10 = 1.0000`**.
  - **Native Hybrid (`hybrid_weighted` `0.65` dense + `0.35` native sparse)**: **`Recall@5 = 1.0000`**, **`Recall@10 = 1.0000`**, `exact_code_number Recall@1 = 0.9231` (up from `0.8462` dense-only), while preserving `1.0000` `FR -> EN` `Recall@5`.
  - **Speed & Footprint (`2` vCPU)**: **`24.93 s / 100 chunks`** (`~0.25 s/chunk`), **`79.7 ms / query`**, **`558.4 MiB`** disk (quantized ONNX + `sparse_linear.pt`), **`1,383.9 MiB`** peak RSS.
- **Compact Fallback / Lower-RAM Option**: **`Snowflake/snowflake-arctic-embed-m-v2.0`** (ONNX INT8, `Apache-2.0`, `768`-dim, `312.8 MiB` disk, `10.80 s / 100 chunks`, `1.0000` `Recall@5` & `1.0000` `FR -> EN`), paired with standalone BM25 lexical search (`#245`) if server RAM headroom prohibits a `1.4 GiB` embedding container.

---

## 1. Local CPU Retrieval Quality (`109` Chunks / `83` Corpus Questions)

All local models were benchmarked offline inside throttled `--cpus=2 --memory=4g` Linux containers after model warmup (`init_seconds` excludes Hugging Face network download time). Dense+sparse evaluations test both unweighted Reciprocal Rank Fusion (`RRF k=60`) and weighted normalized score combination (`hybrid_weighted`: `0.65` dense + `0.35` sparse).

| Model & Retrieval Mode | Dim | Sparse Vectors | Overall `R@1` | Overall `R@5` | Overall `R@10` | Overall `MRR@10` | `FR->EN` `R@1` / `R@5` / `R@10` | `exact_code` `R@1` / `R@5` | `table` `R@1` / `R@5` |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **`BAAI/bge-m3` INT8 (`dense_chunk`)** | `1024` | Native (`sparse_linear`) | **`0.9759`** | **`1.0000`** | **`1.0000`** | **`0.9880`** | **`1.00` / `1.00` / `1.00`** | `0.8462` / **`1.00`** | **`1.00` / `1.00`** |
| **`BAAI/bge-m3` INT8 (`sparse_chunk` only)** | Vocab (`250k`) | Native learned | `0.8795` | `0.9398` | `0.9518` | `0.9076` | `0.6667` / `0.6667` / `0.6667` | **`0.9231`** / `0.9231` | `1.00` / `1.00` |
| **`BAAI/bge-m3` INT8 (`hybrid_weighted`, `α=0.65`)** | `1024` + Sparse | Native dual | `0.9398` | **`1.0000`** | **`1.0000`** | `0.9669` | `0.8333` / **`1.00` / `1.00`** | **`0.9231` / `1.00`** | **`1.00` / `1.00`** |
| `BAAI/bge-m3` INT8 (`hybrid_rrf`, `k=60`) | `1024` + Sparse | Native dual | `0.9398` | `0.9639` | `0.9759` | `0.9515` | `0.6667` / `0.6667` / `0.8333` | `0.9231` / `1.00` | `1.00` / `1.00` |
| `Arctic-embed-m-v2.0` INT8 (`dense_chunk`) | `768` | None (needs BM25) | `0.9518` | **`1.0000`** | **`1.0000`** | `0.9739` | **`1.00` / `1.00` / `1.00`** | **`0.9231` / `1.00`** | **`1.00` / `1.00`** |
| `Arctic-embed-m-v2.0` + External BM25 (`RRF`) | `768` + BM25 | External BM25 | `0.8795` | `0.9518` | `0.9880` | `0.9104` | `0.3333` / `0.6667` / `0.8333` | `0.9231` / `1.00` | `1.00` / `1.00` |
| `multilingual-e5-small` (`dense_chunk`) | `384` | None (needs BM25) | `0.9518` | `0.9880` | **`1.0000`** | `0.9694` | `0.6667` / `0.8333` / `1.00` | `0.8462` / `1.00` | `1.00` / `1.00` |
| `paraphrase-multilingual-MiniLM-L12-v2` (`dense`) | `384` | External `Qdrant/bm25` | `0.7711` | `0.9759` | `0.9880` | `0.8592` | `0.5000` / `0.8333` / `1.00` | `0.6923` / `1.00` | `0.6667` / `0.9167` |
| *Lexical BM25 baseline only (`page` unit test)* | Sparse | BM25 | `—` | `—` | `> 0.70` | `—` | *Significantly below EN* | *High exact code match* | `—` |

### Key Empirical Findings on Hybrid Sparse + Dense Behavior
1. **Why BGE-M3's Native Sparse Head Matters (`3.5 KB` `sparse_linear.pt`)**:
   - In `BAAI/bge-m3`, the exact same transformer pass computes both the `1024`-dim `CLS` vector and per-token lexical weights `ReLU(h_t @ W_sparse + b_sparse)` (just `3,516` bytes on disk).
   - Pure dense `bge-m3` scored `0.8462` `R@1` on `exact_code_number` queries (`CODE-REG-2026`, `LIB-707`, `SEC-2026-01`), whereas sparse/hybrid pushed exact-code `R@1` to **`0.9231`**.
2. **Why Hybrid Weights Beat Unweighted RRF on Cross-Language Queries**:
   - Monolingual lexical search (sparse tokens or BM25) cannot match a French question (*"Quel est le règlement..."*) directly to English wording unless cognates exist, so `50/50` unweighted RRF degraded `FR -> EN` `R@5` from **`1.00` -> `0.6667`** (and `0.50`–`0.67` with external BM25!).
   - Weighting dense similarity higher (`0.65–0.75`)—or running both branches as candidates into a multilingual cross-encoder reranker (`BAAI/bge-reranker-v2-m3`, `#247`)—keeps **`1.0000` `FR -> EN` `Recall@5`** while capturing exact-code lexical precision (`#246`, `#247`).
3. **Why Smaller 384-dim Baselines Fell Short**:
   - `paraphrase-multilingual-MiniLM-L12-v2` dropped to `0.7711` `R@1` overall and `0.6667` `R@1` on tables.
   - `multilingual-e5-small` performed well on monolingual English/French (`0.9518` `R@1`) cleanly, but fell to **`0.6667` `R@1` / `0.8333` `R@5`** on French-to-English queries.

---

## 2. Speed, RAM, Disk & Hosted API Comparison

### Local ONNX Models (`--cpus=2` Linux Target Server)

| Model | Cold Load (`init_s`) | **`2`-vCPU `100` Chunks** | Avg Query Latency | Model Disk Size | Peak RSS RAM | Sparse Support | License |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **`BAAI/bge-m3` (`INT8 ONNX`)** | `16.05 s` | **`24.93 s`** (`~0.25 s/chunk`) | **`79.7 ms`** | **`558.4 MiB`** *(vs `2,184 MiB` FP32)* | `1,383.9 MiB` | **Native in 1 pass** | **MIT** |
| `Snowflake/snowflake-arctic-embed-m-v2.0` (`INT8`) | `4.81 s` | **`10.80 s`** (`~0.11 s/chunk`) | **`42.6 ms`** | **`312.8 MiB`** | `1,114.6 MiB` | Requires external BM25 | **Apache-2.0** |
| `intfloat/multilingual-e5-small` (`FP32 ONNX`) | `6.64 s` | **`3.60 s`** (`~0.036 s/chunk`) | **`16.8 ms`** | `464.8 MiB` | **`937.0 MiB`** | Requires external BM25 | **MIT** |
| `paraphrase-multilingual-MiniLM-L12-v2` + BM25 | `4.59 s` | `10.71 s` *(includes BM25)* | `25.2 ms` | `721.4 MiB` *(cache w/ BM25)* | `774.3 MiB` | Via `Qdrant/bm25` | **Apache-2.0** |

### Hosted API Alternatives (Pricing, Quotas & Limits)

| Hosted Model | Input Price / `1M` Tokens | Max Context | Default Dim | Native Sparse? | Quotas / Operational Notes |
| :--- | :---: | :---: | :---: | :---: | :--- |
| **`OpenAI text-embedding-3-small`** | **`\$0.02`** (`\$0.01` batch) | `8,192` tokens | `1,536` *(adjustable)* | No | Tier-gated RPM/TPM quotas; requires external BM25 for lexical precision. |
| **`Jina jina-embeddings-v3`** | **`\$0.05`** | `8,192` tokens | `1,024` *(Matryoshka)* | No *(5 task LoRAs)* | API key & RPM/TPM tier limits; good multilingual + late-chunking support. |
| **`Cohere embed-multilingual-v3.0`** | **`\$0.10`** | `512` tokens | `1,024` | No | Max `96` texts/request on common gateways; strict trial RPM limits; 5x OpenAI price. |

> **Latency impact on Orvia's `8`-second Q&A SLA (§6)**: Generating `1` user query embedding on local `2`-vCPU `BAAI/bge-m3` ONNX INT8 takes **`79.7 ms`** (`0.08 s`, `< 1%` of the `8,000 ms` budget) — and repeated queries hit Redis `CachedEmbeddingProvider` (`emb:v1`, `#261`) in **`< 2 ms`**.

---

## 3. Privacy & Data Governance Consequence (`Local vs. Third-Party`)

1. **Selected Mode — Local Self-Hosted (`BAAI/bge-m3` INT8 via TEI / ONNX Runtime)**:
   - **Zero external document egress**: Schools' internal PDFs, disciplinary regulations, student lab SOPs, and every mobile user question **never leave Orvia's infrastructure** during either ingestion indexing or online search.
   - Fits Orvia's strict access-control compliance (`§4.7`) and eliminates third-party vendor DPAs for corpus storage/indexing (leaving only optional generation calls via DeepSeek `#222`, unless also swapped via `#221` config to local Ollama/vLLM).
2. **If a Hosted Embedding API Were Used Later**:
   - Swapping `RAG_EMBEDDING__PRIMARY__PROVIDER=openai_compatible` or `jina` in config (`#221`) transmits raw chunk text and user queries externally over TLS to the third-party vendor, subjecting Orvia to vendor rate limits, egress latency variance, and GDPR data-processor transfer notices.
   - Even then, Orvia's [`rag_index_registry`](../../docs/decisions/rag-relational-store.md) and `#261` embedding cache store **opaque SHA-256 content hashes rather than raw text**.

---

## 4. Reindexing Cost When Changing the Embedding Model Later

Changing the active embedding model (or vector dimension) **cannot be done in-place** cleanly inside the same vector index space because cosine similarities across different embedding spaces (`1024`-d BGE-M3 vs `768`-d Arctic or `1536`-d OpenAI) are mathematically incomparable:

1. **Cost Components of a Model Migration**:
   - **Cache Invalidation (`#261`)**: `CachedEmbeddingProvider` keys cache entries by `sha256(provider + model_name + extra_params + text)`. Changing `model_name` yields `100%` cold misses on the new namespace (`emb:v2`) without colliding with old vectors, while retaining old `emb:v1` entries until TTL expiry so rollbacks stay instant.
   - **Vector Re-computation Time (`2`-vCPU Target Server)**:
     - At measured `24.93 s / 100 chunks`:
       - `1,000` chunks (~`300` pages): **`~4.2 minutes`**
       - `10,000` chunks (~`3,000` pages): **`~41.6 minutes`**
       - **`100,000` chunks (~`30,000` pages)**: **`~6.9 hours`** on `2` CPU cores (`~3.5 hours` on `4` vCPUs, or `< 5 minutes` on a single commodity GPU).
     - Using a hosted API instead (`~300 tokens/chunk`): `100,000` chunks = `30M` tokens (`\$0.60` on OpenAI `text-embedding-3-small`, `\$1.50` on Jina v3, `\$3.00` on Cohere v3).
   - **Vector Store Memory & Disk Multiplier**:
     - `100,000` chunks x `1024` dims x `4` bytes (FP32) = **`~390.6 MiB`** raw dense floats (`+ ~150–250 MiB` HNSW + payload/sparse overhead -> `~550–650 MiB`), or **`~97.7 MiB`** raw vectors with INT8 scalar quantization (`Qdrant` scalar quantization in `#210`).
     - During a zero-downtime migration, **two collections live simultaneously** (`2x` vector RAM temporarily) until the blue/green cutover completes!
2. **Zero-Downtime Migration Playbook (`rag_collection_configs` + `#238`)**:
   - Record `(model_name, dimensions, schema_version)` in `rag_collection_configs` (`#214`) plus per-version `embedding_model`, `embedding_model_version`, and `embedding_dimension` on `rag_index_registry` (`#232` migration `20261207_0003`) so model or version drift across indexed documents is immediately detectable (`RelationalStoreRepository.detect_embedding_model_change`).
   - [`ChunkEmbeddingService`](../../rag/src/orvia_rag/indexing_pipeline/chunk_embedding/embedder.py) embeds document chunks in configurable batches (`RAG_EMBEDDING_BATCH_SIZE`, default `32`) through `ModelRouter.embedding` (`CachedEmbeddingProvider`, `#261`), honors `RAG_EMBEDDING_DEVICE` (`cpu`/`cuda`/`auto` ONNX execution providers), persists both dense vectors and native BGE-M3 or FR/EN lexical sparse vectors (`RAG_EMBEDDING_SPARSE_ENABLED`), and validates vector dimensions against `RAG_DEFAULT_EMBEDDING_DIMENSION` (`1024`).
   - Provision shadow collection `orvia_chunks_<new_model_v2>`, trigger batch reindex (`#238`) via background Redis workers (`#226`) reading already-extracted chunk text/metadata from relational/document artifacts (avoiding expensive re-OCR!), verify health/recall, atomically flip read alias -> old collection dropped asynchronously.
