"""Cache layer box (#261, #262): Redis probes, embedding & answer caches, hit-rate metrics."""

from orvia_rag.support.cache.answer_cache import (
    AnswerCacheInvalidator,
    AnswerCacheService,
    build_answer_cache_key,
    create_answer_cache_store,
)
from orvia_rag.support.cache.embedding_cache import (
    CachedEmbeddingProvider,
    build_embedding_cache_key,
    create_embedding_cache_store,
)
from orvia_rag.support.cache.probe import RedisCacheProbe
from orvia_rag.support.cache.store import (
    DEFAULT_CACHE_REGISTRY,
    CacheMetrics,
    CacheMetricsSnapshot,
    CacheRegistry,
    CacheStore,
    InMemoryCacheStore,
    RedisCacheStore,
    build_namespaced_cache_key,
)

__all__ = [
    "DEFAULT_CACHE_REGISTRY",
    "AnswerCacheInvalidator",
    "AnswerCacheService",
    "CacheMetrics",
    "CacheMetricsSnapshot",
    "CacheRegistry",
    "CacheStore",
    "CachedEmbeddingProvider",
    "InMemoryCacheStore",
    "RedisCacheProbe",
    "RedisCacheStore",
    "build_answer_cache_key",
    "build_embedding_cache_key",
    "build_namespaced_cache_key",
    "create_answer_cache_store",
    "create_embedding_cache_store",
]
