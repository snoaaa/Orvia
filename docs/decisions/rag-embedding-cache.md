# ADR: Namespaced Cache Layer & Embedding Cache (`#261`)

- **Status**: Accepted (`#261`)
- **Spec Reference**: `docs/eng_Projet_DeveloppementMobile_Architecture web avance_Inge_4_ISI version2.pdf` (§6)
- **RAGFlow Inspiration**: `internal/ingestion/chunkcache/chunkcache.go` & `internal/ingestion/component/tokenizer.go` (`embedChunks`)
- **Modules**:
  - `rag/src/orvia_rag/support/cache/store.py` (`CacheStore`, `RedisCacheStore`, `InMemoryCacheStore`, `CacheRegistry`, `build_namespaced_cache_key`)
  - `rag/src/orvia_rag/support/cache/embedding_cache.py` (`CachedEmbeddingProvider`, `create_embedding_cache_store`)
  - `rag/src/orvia_rag/query_pipeline/request_receiver/router.py` (`/internal/v1/metrics`, `/internal/v1/metrics/prometheus`)

## Design Decisions

1. **Namespaced Redis Abstraction with Expiry TTLs & Graceful Degradation**
   - `CacheStore` defines namespace-scoped lookups/writes (`get`, `get_many` via Redis `MGET`, `set`, `set_many` via pipelined `SETEX` with configurable `RAG_CACHE_EMBEDDING_TTL_SECONDS`) and thread-safe per-namespace `CacheMetrics` (`hits`, `misses`, `requests`, `hit_rate`, `writes`, `errors`, `evictions`).
   - Matching RAGFlow `chunkcache`, Redis transport/timeout errors increment `errors` and degrade cleanly to cache misses without breaking query or indexing pipelines.

2. **Collision-Free, Zero-PII SHA-256 Key Derivation**
   - Keys use length-prefixed encoding of `(namespace, "emb", provider, model_name, input_type, normalize_flag, normalized_text)` hashed via SHA-256 (`orvia:rag:cache:emb:v1:<sha256>`).
   - No plaintext user name, email address, question text, chunk content, or secret is ever placed inside a cache key or emitted into logs.
   - Including `provider`, `model_name`, `input_type`, and `normalize` ensures fallback model switches or reconfigurations never serve vectors produced by a different model.

3. **RAGFlow-Grade Partial-Batch Deduplication & Metrics Exposition**
   - `CachedEmbeddingProvider` deduplicates repeated strings within a batch, fetches all unique keys in one `MGET`, forwards only cache misses to the underlying `EmbeddingProvider`, stitches vectors back in original request order, and backfills freshly computed vectors with TTL.
   - Repeated inputs incur zero upstream calls (`tokens_in=0`, `cost_usd=0.0`) on cache hits.
   - `GET /internal/v1/metrics` and `GET /internal/v1/metrics/prometheus` expose live per-namespace hit rates and counters behind `/internal/v1` service authentication.
   - `CachedEmbeddingProvider` (`#261`) also transparently caches optional sparse lexical vectors alongside dense vectors when returned by `BAAI/bge-m3` (`#232`), while preserving plain JSON dense arrays when sparse vectors are absent.
