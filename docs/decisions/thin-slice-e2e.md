# ADR: End-to-End Thin-Slice Benchmark, Cost & Architecture Check (`#211`, `§5.2`, `§6`)

- **Status**: Accepted (`#211`) — Completes Phase B Evaluation Spikes (`#208` -> `#209` -> `#210` -> `#211`)
- **Prerequisite Decisions**:
  - Extraction & OCR (`#208`): [`docs/decisions/ocr.md`](ocr.md)
  - Multilingual Embeddings (`#209`): [`docs/decisions/embeddings.md`](embeddings.md)
  - Vector & Hybrid Search (`#210`): [`docs/decisions/vector-store.md`](vector-store.md)
  - Model Providers & DeepSeek Flash (`#221`, `#222`): [`docs/decisions/rag-model-providers.md`](rag-model-providers.md)
  - Local Docker Compose Topology (`#213`): [`docs/decisions/rag-docker-compose.md`](rag-docker-compose.md)
- **Updated Pipeline Diagram**: [`docs/architecture-rag-pipeline.md`](../architecture-rag-pipeline.md)
- **Spike Harness & Tests**: [`rag/eval/thin_slice_spike.py`](../../rag/eval/thin_slice_spike.py), [`rag/tests/test_thin_slice_spike.py`](../../rag/tests/test_thin_slice_spike.py)

---

## Executive Summary

We wired the selected Phase B stack end-to-end inside a throttled **`2`-vCPU Linux Docker container** connected to live **`Qdrant v1.13.6`** (`--cpus=1 --memory=512m`) on a real bilingual corpus document (`doc_fr_reglement_interieur.pdf`, `3` pages -> `7` structure-aware chunks with heading provenance and `0..1` bounding zones):

1. **Retrieval & Grounding Correctness**:
   - **ACL Enforcement (`§4.7`)**: `5 / 5` authorized chunks returned for matching `school_id + role_names + group_ids + deleted=false`; **`0` hits leaked** under wrong-school filter (`acl_enforced = true`).
   - **Citation Provenance**: Resolved `[1]` inline marker cleanly to [`MessageCitation`](../../rag/src/orvia_rag/contracts/chat.py) on `page-1` carrying exact `CODE-REG-2026` / `5 jours ouvrés` excerpt and valid normalized zone (`x=0.087354, y=0.093674, width=0.664686, height=0.129839`).
2. **`8,000 ms` Interactive First-Response SLA (`§6`)**:
   - **Measured Local Non-LLM Pipeline**: **`449.38 ms`** with cold single-query `BGE-M3` (`429.12 ms` first post-warmup ONNX call; steady-state mean **`79.7 ms`** from `#209`; **`1.60 ms`** on Redis `#261` cache hit) + **`19.63 ms`** live Qdrant hybrid ACL search + **`0.16 ms`** fenced `<passage>` prompt build + **`3.02 ms`** HTTP client serialization + **`0.47 ms`** `[k]` citation & zone validation.
   - **End-to-End With Remote DeepSeek Flash (`deepseek-chat`, `thinking: disabled`)**: Adding published DeepSeek Flash TTFT (`~400–700 ms`) and generation (`~60–130 tok/s`, `< 1 s` for ~`60` output tokens) puts total interactive response time around **`~1.0–1.7 s` (`~1.5–2.5 s` with `#247` cross-encoder reranking)** — comfortably inside the **`8,000 ms`** SLA.
3. **LLM Cost per Question**:
   - Measured prompt size: **`599` input tokens + `58` output tokens (`657` total tokens)**:
     - At current [`RagSettings`](../../rag/src/orvia_rag/core/config.py) rates (`$0.14 / $0.28` per 1M): **`$0.0001001`** (~`$0.10` per `1,000` questions).
     - At DeepSeek Flash off-peak miss (`$0.15 / $0.60`): **`$0.00012465`**; with prompt prefix cache hit (`$0.003 / $0.60`): **`$0.0000366`**; peak miss (`$0.30 / $1.20`): **`$0.0002493`**.

> **Benchmark Transparency Note**: On the benchmark workstation, `DEEPSEEK_API_KEY` was unset (`--no-live-deepseek`), so [`DeepSeekGenerationProvider`](../../rag/src/orvia_rag/model_providers/generation/deepseek.py) ran its real request/response serializer and token/cost accounting over `httpx.MockTransport` while extracting, chunking, embedding (`BAAI/bge-m3` INT8 ONNX), indexing, and querying **live `Qdrant v1.13.6`** inside Docker. Passing `--qdrant-url ...` with `DEEPSEEK_API_KEY` set executes the exact same harness against the live DeepSeek API.

---

## 1. Stage-by-Stage Measured Latency (`2`-vCPU Linux Docker)

### A. Asynchronous Offline Ingestion Pipeline (`doc_fr_reglement_interieur.pdf`, `3` Pages -> `7` Chunks)

| Stage | Engine / Component | Measured Time (`ms`) | Notes |
| :--- | :--- | :---: | :--- |
| **Model Init (Worker Startup)** | `BAAI/bge-m3` INT8 ONNX + `sparse_linear.pt` | `20,036.39 ms` *(once/process)* | Must stay pre-loaded in a long-lived service/worker, never per request. |
| **1. Native PDF Extraction (`#208`)** | `pdfplumber` (`dedupe_chars` + words + boxes) | `329.38 ms` | `~109.8 ms/page` incl. open/close; scales to `~0.92 s` on 20 native pages (`#208`). |
| **2. Structure Chunking (`#231`)** | Title-bound block merging + `0..1` `CitationZone` | `0.63 ms` | Preserves chapter headings + normalized coordinates per chunk. |
| **3. Chunk Embeddings (`#209`)** | `BAAI/bge-m3` INT8 ONNX (`1024`-d dense + sparse) | `11,392.23 ms` | Dominant offline CPU cost (`86.5%` of warm single-doc ingest time). |
| **4. Vector Setup & Upsert (`#210`)** | `Qdrant v1.13.6` (`6` payload indexes + INT8 upsert) | `1,453.65 ms` | Collection creation + index init is one-time setup (`~36 ms` steady upsert). |
| **Warm Single-Doc Total (1–4)** | End-to-end native PDF ingest (`3` pages) | **`13,175.89 ms` (`13.18 s`)** | `~20`-page native PDF: `~25–35 s`; `20`-page RapidOCR `200 DPI` scan (`#208`): **`~115–125 s`**. |

### B. Online Interactive Q&A Pipeline (`599` Prompt Tokens / `58` Output Tokens)

| Stage | Component | Measured Time (`ms`) | `8,000 ms` SLA Share |
| :--- | :--- | :---: | :---: |
| **1. Query Embedding (Cold)** | `BAAI/bge-m3` INT8 ONNX (`1` query) | `429.12 ms` *(mean warm: `79.7 ms`)* | `5.4%` (`1.0%` warm) |
| **1a. Query Embedding (Cached `#261`)** | `InMemoryCacheStore` / Redis (`emb:v1`) | **`1.60 ms`** | `0.02%` (`268x` faster) |
| **2. Hybrid Search + ACL (`#210`)** | `Qdrant v1.13.6` `Prefetch` + `Fusion.RRF` + ACL pre-filter | **`19.63 ms`** | `0.25%` *(gets ~22–32 ms at 100k chunks)* |
| **3. Fenced Prompt Assembly** | `<passage id="k">` system/user prompt | `0.16 ms` | `< 0.01%` |
| **4. Provider Serialization** | `DeepSeekGenerationProvider` HTTP layer | `3.02 ms` | `0.04%` |
| **5. Citation & Zone Mapping** | `_extract_inline_citation_markers` + `MessageCitation` | `0.47 ms` | `< 0.01%` |
| **Local Pipeline Total (1–5)** | **Measured local overhead before remote LLM** | **`449.38 ms`** *(warm `~103 ms`, cached `~25 ms`)* | **`5.6%`** *(leaves **`> 7.5 s`** headroom)* |
| **Planned Phase E Reranker (`#247`)** | `BAAI/bge-reranker-v2-m3` on top `10–20` chunks | *~`150–400 ms` budget* | `~2–5%` |
| **Remote LLM (`DeepSeek V4 Flash`)** | `deepseek-chat`, `thinking: disabled` (`#222`) | *~`400–700 ms` TTFT + `~0.5–1.5 s` gen* | `~15–25%` |
| **Projected End-to-End Interactive** | Total user-visible latency | **`~1.5 – 2.7 s` (`< 3.0 s` typical)** | **`PASSES` `8,000 ms` SLA (`~5+ s` margin)** |

---

## 2. USD Cost Model per Query & Ingestion Unit

Because both PDF extraction (`pdfplumber` + `RapidOCR`) and embeddings (`BAAI/bge-m3`) run self-hosted locally (`$0.00` variable token fee), marginal query cost is **100% LLM generation + optional query rewrite (`#240`)**:

| Pricing Scenario (`599` Input / `58` Output Tokens Measured) | Input / `1M` | Output / `1M` | **Cost / Query** | **Cost / `1,000` Queries** | **Cost / `10,000` Queries** |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **`RagSettings` Config Default (`#222`)** | `$0.140` | `$0.280` | **`$0.0001001`** | `$0.10` | `$1.00` |
| **DeepSeek Flash Off-Peak Cache Miss** | `$0.150` | `$0.600` | **`$0.00012465`** | `$0.12` | `$1.25` |
| **DeepSeek Flash Off-Peak Cache Hit** | `$0.003` | `$0.600` | **`$0.0000366`** | `$0.04` | `$0.37` |
| **DeepSeek Flash Peak Cache Miss** | `$0.300` | `$1.200` | **`$0.0002493`** | `$0.25` | `$2.49` |
| *Larger Multi-Turn Context (`2,500` in / `350` out, peak)* | `$0.300` | `$1.200` | `$0.00117` | `$1.17` | `$11.70` |

> **Cost & Cache Optimization**: Ordering stable system rules first inside `<passage>` prompts maximizes DeepSeek's automatic prefix KV cache hit (`$0.003/1M`), cutting input token spend by **`~50x`**, while Redis L1/L2 embedding cache (`#261`) + answer cache (`#262`) avoid repeated `BGE-M3` and DeepSeek invocations on recurring school questions.

---

## 3. Architectural & Configuration Changes Required by `#208`–`#211`

Running the real stack inside Docker surfaced **six concrete adjustments** to Phase A Compose limits and upcoming Phase D/E implementation tickets:

1. **Run `BAAI/bge-m3` in a Persistent Sidecar Container (`embedder :8081`), NOT Inside `rag` (`512M`) or Ephemeral Scripts**:
   - Measured `BGE-M3` INT8 footprint is **`1,383.94 MiB` RSS** with **`20.04 s` cold startup**. Loading it inside `compose.yaml`'s current `512M` `rag` API container would OOM immediately.
   - [`RagSettings`](../../rag/src/orvia_rag/core/config.py) already targets a dedicated self-hosted `http://...:8081` service (`default_embedding_dimension = 1024`).
   - **Important `#232`/`#243` Implementation Note**: Standard Hugging Face TEI exposes only the dense `CLS` vector. Because `#209` proved `BGE-M3`'s `3.5 KB` `sparse_linear.pt` head raises `exact_code R@1` from `0.8462` -> **`0.9231`**, `#232` / `#243` should deploy an Infinity or lightweight FastAPI+ONNX Runtime sidecar (`>= 2 GiB` memory limit) returning **both `dense` (`1024`-d) and `sparse` (`indices`/`values`) in a single forward pass**, OR keep `Arctic-embed-m-v2.0` (`1,115 MiB`) + Qdrant BM25 if RAM is strictly capped at `4 GiB`.
2. **Raise `rag-worker` Memory (`512M` -> `1024M`) & Page Timeout (`2.0s` -> `8.0s/page`) for `#229`**:
   - `#208` measured **`472.02 MiB` RSS** and **`98.80 s`** for `RapidOCR PP-OCRv6_tiny` (`200 DPI`) on a `20`-page scanned PDF on `2` vCPUs.
   - Current [`compose.yaml`](../../compose.yaml) sets `rag-worker` `memory: 512M` and `RAG_WORKER_JOB_PER_PAGE_TIMEOUT_SECONDS=2.0` (`60 + 2*20 = 100 s`), leaving zero headroom for chunking/embedding after OCR. In `#229`, raise `rag-worker` memory to **`1024M`** and `RAG_WORKER_JOB_PER_PAGE_TIMEOUT_SECONDS` to **`8.0`** (`220 s` for 20 pages, capped at `1800 s`).
3. **Host Sizing Guidance Update (`5.5 GiB` -> `~8.0 GiB` Full Compose Ceiling)**:
   - Adding a `~2.0 GiB` `embedder` sidecar + `+512M` `rag-worker` bump brings total local Docker Compose resource ceilings from `5.5 GiB` to **`~8.0 GiB`**, confirming **8 GB RAM / 4+ vCPU** as the standard host baseline whenever ClamAV + BGE-M3 run locally alongside MySQL, Qdrant, MinIO, Redis, `rag`, and `rag-worker`.
4. **Use Dense-Weighted Fusion + Cross-Encoder Reranking in `#246`/`#247` (Never 50/50 RRF Alone)**:
   - While unweighted `Prefetch + Fusion.RRF` passed the single French PDF test here, `#209` proved equal 50/50 RRF dropped cross-language `FR -> EN` `Recall@5` from `1.0000` -> `0.6667`. `#246`/`#247` must configure dense-weighted score fusion (`α ~ 0.65–0.75`) feeding `BAAI/bge-reranker-v2-m3` (`:8082`) and an explicit refusal floor (`#248`).
5. **Pre-Bake `PP-OCRv6_tiny` (`6.58 MiB`) & Pin `qdrant-client>=1.13.0,<1.14.0` (`#229`, `#233`)**:
   - Bake OCR ONNX weights into the `orvia-rag` image (and mount/bake `bge-m3` INT8 into the `embedder` volume) so startups are deterministic and work offline without runtime Hugging Face egress.
6. **Keep Heavy Spike Libraries Optional in `[project.optional-dependencies].spikes`**:
   - Production `rag/Dockerfile` runtime stays lean (`324 MiB`) until Phase D/E selectively promotes runtime winners (`pdfplumber`, `rapidocr`, `onnxruntime`, `qdrant-client>=1.13.0,<1.14.0`) cleanly per issue (`#228`, `#229`, `#233`).

---

## Reproducing This Benchmark Locally

```powershell
# Inside rag/, using Docker against Qdrant v1.13.6 (same commands CI/team can run):
python eval/thin_slice_spike.py --qdrant-url http://127.0.0.1:6333 --no-live-deepseek --out thinslice_211.json
# Omit --no-live-deepseek when DEEPSEEK_API_KEY is exported to measure live DeepSeek Flash TTFT & completion.
```
