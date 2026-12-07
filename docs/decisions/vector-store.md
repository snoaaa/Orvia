# ADR: Vector & Hybrid Search Engine Selection (`#210`, `§4.4`, `§4.7`)

- **Status**: Decided (`#210`) — Locks `Qdrant` (`v1.13.6`, already provisioned in [`compose.yaml`](../../compose.yaml)) and gates `#233` (chunk index writer), `#236`–`#238` (deletes/ACL sync/reindex), and `#244`–`#246` (hybrid search with in-search filtering)
- **Architectural Reference**: [RAGFlow Reference Blueprint](rag-architecture-ragflow-reference.md) (`doc_store_conn` hybrid dense+sparse+ACL search abstraction, adapted cleanly away from RAGFlow's heavy JVM/ES cluster into lightweight Rust `Qdrant`)
- **Spike Harness & Unit Tests**: [`rag/eval/vector_store_spike.py`](../../rag/eval/vector_store_spike.py), [`rag/tests/test_vector_store_spike.py`](../../rag/tests/test_vector_store_spike.py)
- **Benchmark Workload**: `100,000` synthetic chunks (`1024`-dim normalized float32 dense vectors matching `#209` `BAAI/bge-m3` + sparse `250k`-vocab lexical vectors + FR/EN text + multi-tenant Orvia metadata across `10` schools, `40` spaces, `5,000` documents, `4` roles, `200` groups, `5%` logically deleted rows), plus a `55`-point adversarial ACL pre-filter trap (`5` authorized targets at `cos ~ 0.92` vs `50` unauthorized/deleted traps at `cos ~ 0.9999`), running inside isolated **`2`-vCPU Linux Docker containers**.

---

## Executive Decision Summary

- **Selected Engine**: **`Qdrant` (`qdrant/qdrant:v1.13.6`, `Apache-2.0`)**, with named `"dense"` (`1024`-dim Cosine HNSW + **INT8 Scalar Quantization** `always_ram=True` for production headroom or default FP32 mmap for ultra-low RAM) paired with named `"sparse"` inverted index (`BAAI/bge-m3` learned lexical weights / optional BM25 fallback) and server-side **`Prefetch` + `Fusion.RRF`**.
- **Measured `100,000`-Chunk Results (`Qdrant v1.13.6 INT8` on `2` vCPU)**:
  - **In-Search ACL Security (`school`, `group`, `role`, `version`, `deleted`)**: **`5 / 5`** authorized targets retrieved, **`0` unauthorized leaks** amid `50` `0.9999`-cosine traps.
  - **Hybrid RRF Latency (`30` queries post-warmup)**:
    - Unfiltered (`100k`): `p50 = 83.02 ms`, `p95 = 102.19 ms`
    - Broad school filter (`~10k` eligible): `p50 = 29.49 ms`, `p95 = 55.49 ms`
    - **Narrow Orvia ACL filter (`school + group + role + deleted=false`, `~500` eligible)**: **`p50 = 22.36 ms`**, **`p95 = 32.14 ms`**, **`mean = 17.85 ms`** *(gets faster as ACL narrows — confirming pre-search index traversal)*.
  - **Container RAM & Ingest**: **`286.0 MiB`** (`INT8` pinned in RAM) / **`202.4 MiB`** (`FP32` mmap); **`129.71 s`** total upsert + index ready for `100,000` dense+sparse points (`2.9x–5.2x` faster than competitors).
  - **Metadata Update Without Re-Embedding**: `set_payload(...)` in **`36.19 ms`**, immediately reflected in filtered queries.
  - **Snapshot Backup & Verified Restore**: **`14.51 s`** create (`524.04 MiB`) and **`32.47 s`** full collection restore (`100,055` points verified).

---

## 1. Empirical Comparison on `100,000` Chunks (`1024`-dim, `2` vCPU Docker)

| Criterion | `Qdrant v1.13.6` **(`INT8`, Chosen)** | `Qdrant v1.13.6` (`FP32`) | `PostgreSQL 16 + pgvector` (`halfvec` + `GIN tsvector`) | `Meilisearch v1.13.3` (`BM25 + HNSW`) |
| :--- | :---: | :---: | :---: | :---: |
| **SPDX Licence** | **Apache-2.0** | **Apache-2.0** | **PostgreSQL License** | **MIT** |
| **Dense + Custom Sparse in 1 Engine** | **Yes** (`dense` + `sparse` named vectors) | **Yes** (`dense` + `sparse` named vectors) | Partial *(needs `tsvector` or separate `sparsevec(250k)`)* | No *(BM25 only; ignores BGE-M3 `lexical_weights`)* |
| **Server-Side Hybrid Fusion** | **Built-in `Prefetch` + `Fusion.RRF`** | Built-in `Prefetch` + `Fusion.RRF` | Manual multi-CTE SQL `FULL OUTER JOIN` | Built-in `hybrid.semanticRatio` |
| **Ingest + Index Ready (`100k` chunks)** | **`129.71 s`** (`107.69 s` upsert) | `169.10 s` (`145.91 s` upsert) | **`638.96 s`** (`268.04 s` insert + `370.92 s` index build) | **`676.05 s`** (`11.3 min` async Arroy HNSW tasks) |
| **Container RAM (`docker stats`)** | **`286.0 MiB`** *(INT8 `always_ram`)* | **`202.4 MiB`** *(mmap HNSW)* | **`563.9 MiB`** *(exceeds `512M` limit)* | `295.0 MiB` |
| **Adversarial ACL Pre-Filter Proof (`5` auth / `0` leaks)** | **PASSED (`5 / 5`, `0` leaks)** | **PASSED (`5 / 5`, `0` leaks)** | PASSED (`strict_order` & index planner) | **PASSED (`5 / 5`, `0` leaks)** |
| **Hybrid Latency — Unfiltered (`p50` / `p95`)** | `83.02 ms` / `102.19 ms` | `95.36 ms` / `109.46 ms` | **`11.36 ms` / `13.41 ms`** | `27.05 ms` / `392.45 ms` |
| **Hybrid Latency — Broad School (`p50` / `p95`)** | `29.49 ms` / `55.49 ms` | `24.44 ms` / `55.36 ms` | `54.53 ms` / `61.91 ms` | **`13.81 ms` / `37.80 ms`** |
| **Hybrid Latency — Narrow ACL (`p50` / `p95`)** | **`22.36 ms` / `32.14 ms`** | `24.74 ms` / `35.70 ms` | `22.00 ms` / `24.40 ms` | `22.86 ms` / `38.03 ms` |
| **Update ACL/Deleted Without Re-Embedding** | **`36.19 ms`** (`set_payload`) | `35.94 ms` | **`5.86 ms`** (`UPDATE`) | `299.47 ms` *(async task queue)* |
| **Backup & Restore Verified (`100,055` pts)** | **`14.51 s` / `32.47 s`** (`524.04 MiB`) | `15.37 s` / `29.81 s` (`499.79 MiB`) | `67.34 s` (`pg_dump` `415.54 MiB`) | `275.42 s` *(dump task only)* |

*(Note: RAGFlow also supports OpenSearch/Elasticsearch and InfiniFlow Infinity; JVM-based OpenSearch requires `>= 1.5–2 GiB` heap overhead by itself, whereas Rust-based Qdrant delivers `202–286 MiB` total RAM alongside already-running ClamAV `~1.0–1.8 GiB`, MySQL-RAG `~444 MiB`, Redis, and MinIO in [`compose.yaml`](../../compose.yaml).)*

---

## 2. Proof of In-Search Access Filtering (`§4.7`)

Specification `§4.7` forbids post-generation or post-top-K filtering because unauthorized high-similarity chunks would either leak context or starve authorized results:

1. **Test Construction (`_adversarial_records`)**:
   - Inserted `5` authorized chunks (`school_id="school-sec-probe"`, `group_ids=["group-sec-001"]`, `role_names=["STUDENT"]`, `deleted=False`, `version_id="1111..."`) with `cos ~ 0.92`.
   - Inserted `50` closer forbidden trap chunks (`cos ~ 0.9999`) violating exactly one condition each (`wrong school`, `SCHOOL_ADMIN` role only, `wrong group`, or `deleted=True` + stale `version_id`), making top-K post-filtering **guarantee `0/5` hits** unless filtering operates inside graph/index search.
2. **How Qdrant Guarantees Pre-Search Filtering**:
   - Qdrant builds **filterable HNSW links** plus keyword/bool **payload inverted indexes** on `school_id`, `role_names`, `group_ids`, `version_id`, `space_id`, and `deleted`.
   - When selectivity drops below Qdrant's planner threshold (or inside filterable HNSW traversal), Qdrant resolves the candidate ID set from the payload indexes *during/before* scoring and returns **only eligible points**.
   - Measured result: **`5 / 5` authorized chunks returned (`0` leaks)** and query latency dropped from `83.02 ms` (unfiltered) to **`22.36 ms`** (narrow ACL)!
3. **Why Naive `pgvector` Must Be Handled Carefully**:
   - While PostgreSQL's planner avoided HNSW when ACL selectivity looked very tiny on the `55`-row probe, HNSW with `hnsw.iterative_scan = off` suffers silent partial/empty results at `1%–15%` selectivity; enabling `hnsw.iterative_scan = strict_order` fixes recall at higher CPU scan cost and adds a second relational engine alongside MySQL.

---

## 3. Operational Practices Locked for `#233`–`#238` & `#244`–`#246`

1. **Version Pinning**: Pin **`qdrant-client>=1.13.0,<1.14.0`** to stay strictly within Qdrant `v1.13.6`'s minor-version compatibility matrix (`v1.20.0` emitted a client/server mismatch warning).
2. **Collection Design & Staged Index Writer (`#233` — Implemented in [`stores/vector_store/qdrant_store.py`](../../rag/src/orvia_rag/stores/vector_store/qdrant_store.py) & [`indexing_pipeline/index_writer/`](../../rag/src/orvia_rag/indexing_pipeline/index_writer/))**:
   - Named vectors: `"dense"` (`size=1024`, `Distance.COSINE`, `ScalarQuantizationConfig(type=ScalarType.INT8, always_ram=True)` as configurable production setting) + `"sparse"` (`SparseVectorParams()` storing `BAAI/bge-m3` lexical weights).
   - Required payload indexes created at collection init (`#233`): `school_id`, `space_id`, `document_id`, `version_id`, `school_ids`, `group_ids`, `role_ids`, `role_names`, `user_ids`, `language`, `chunk_id` (`KEYWORD`), `page_number`, `index_version` (`INTEGER`), and `deleted`, `is_active`, `is_published`, `is_table` (`BOOL`).
   - **No partial-write visibility**: [`VectorIndexWriterService`](../../rag/src/orvia_rag/indexing_pipeline/index_writer/writer.py) upserts deterministic UUIDv5 `chunk_id` points in batches initially staged as `deleted=True, is_active=False`, verifies exact written count in Qdrant, allocates `index_version`, promotes Qdrant points to `deleted=False, is_active=True` with active count verification, and only then commits `activate_indexed_version()` in MySQL (rolling back Qdrant flags if MySQL fails).
   - Use **`compose.yaml` `memory: 512M`** safely up to ~`150k` quantized chunks (bump to `1024M` in production when exceeding `200k` chunks or hosting multiple active blue/green collections during `#209` model migrations).
3. **Zero-Re-Embed Updates & Two-Phase Deletion / Replacement (`#236`, `#237`)**:
   - **Document deletion, unpublish & space deletion (`#236` — Implemented)**: `VectorIndexWriterService.delete_chunks()` (wired to the worker `"delete_index"` stage) handles `document.deleted`, `document.unpublished`, and `space.deleted` idempotently across all configured collections: (1) immediately marks matching points `deleted=True, is_active=False` via `set_payload_by_filter`, (2) physically purges them via `delete_by_filter` and asserts `0` remaining points, and (3) tomb-stones `rag_index_registry` (`mark_deleted`) while `IngestionTriggerService` cancels superseded active document/space jobs in both DB and Redis.
   - **Zero-downtime version replacement (`#236` — Implemented)**: `VectorIndexWriterService.write_version_chunks()` leaves `v1` active (`deleted=False, is_active=True`) while `v2` parses, embeds, and stages; only after `v2` is count-verified, promoted active in Qdrant, and committed in MySQL does Phase 4 soft-delete and physically purge `v1` (`exclude_version_id=v2`). If `v2` fails at any earlier stage, `v1` stays live without interruption.
   - **ACL updates (`#237` — Implemented)**: `VectorIndexWriterService.update_access_metadata()` (wired to worker stage `"update_access_metadata"`, skipping loader/OCR/chunking/embedding entirely) filters Qdrant by `document_id`, updates only `school_ids`, `group_ids`, `role_ids`, `role_names`, `user_ids`, `is_published`, and atomically increments `index_version` via `RelationalStoreRepository.bump_access_metadata_version()` so cached entries invalidate immediately and `build_access_qdrant_filter()` reflects rule additions/removals on the very next search.
4. **On-Demand Version, Space & Zero-Downtime Blue/Green Collection Rebuild (`#238` — Implemented in [`indexing_pipeline/reindex/`](../../rag/src/orvia_rag/indexing_pipeline/reindex/))**:
   - Internal endpoints `POST /internal/v1/reindex/{version|space|collection}`, `GET /internal/v1/reindex/{reindexId}`, `POST /internal/v1/reindex/{reindexId}/{cutover|cancel}` (and backend admin endpoints `/documents/collection/reindex*`, `/documents/:id/reindex`, `/documents/versions/:versionId/reindex`) enforce strict admin RBAC (`PLATFORM_ADMIN` across all schools; `SCHOOL_ADMIN` restricted to own school; `STAFF` & `STUDENT` forbidden with `403`).
   - Full-collection rebuilds (`buildMode="blue_green"`) create an inactive shadow `RagCollectionConfig` + Qdrant collection in the background with updated chunking/embedding parameters while live traffic keeps hitting the active collection/alias (`RAG_VECTOR_COLLECTION_ALIAS`). Only when all rebuild jobs complete cleanly does cutover atomically switch `QdrantVectorStore.switch_alias` + `activate_collection_config`, then delete the obsolete collection and tomb-stone old registry rows; any failed job aborts cutover and leaves the active collection intact.
5. **Backups (`#213` / Ops `#304`)**:
   - Use Qdrant's HTTP Snapshot API (`POST /collections/{name}/snapshots`) streamed off-box (`14.51 s` per `100k` chunks -> `524 MiB`), verifiable cleanly via `recover_snapshot` into a temporary collection.
