"""Embedding cache wrapper adapting RAGFlow batch partial-hit resolution (#261)."""

from __future__ import annotations

import json
import math
import time
from collections.abc import Mapping, Sequence

from orvia_rag.core.config import RagSettings
from orvia_rag.model_providers.base import EmbeddingProvider
from orvia_rag.model_providers.config import ModelTargetConfig
from orvia_rag.model_providers.types import (
    EmbeddingRequest,
    EmbeddingResult,
    ModelUsage,
    ProviderUnavailableError,
)
from orvia_rag.support.cache.store import (
    CacheMetricsSnapshot,
    CacheRegistry,
    CacheStore,
    RedisCacheStore,
)
from orvia_rag.support.observability import get_logger, get_request_id

_logger = get_logger("orvia_rag.cache.embedding")


def _canonical_extra_params_signature(extra_params: Mapping[str, object] | None) -> str:
    if not extra_params:
        return ""
    filtered = {str(k): v for k, v in extra_params.items() if k != "endpoint_path"}
    if not filtered:
        return ""
    return json.dumps(filtered, sort_keys=True, separators=(",", ":"), default=str)


def build_embedding_cache_key(
    cache: CacheStore,
    *,
    provider: str,
    model_name: str,
    input_type: str,
    normalize: bool,
    text: str,
    extra_params: Mapping[str, object] | None = None,
) -> str:
    """Build a collision-free SHA-256 key scoped by model + options + normalized text (zero PII)."""
    params_sig = _canonical_extra_params_signature(extra_params)
    parts: list[str] = [
        "emb",
        provider.strip().lower(),
        model_name.strip(),
        input_type.strip().lower(),
        "1" if normalize else "0",
    ]
    if params_sig:
        parts.append(params_sig)
    parts.append(text)
    return cache.build_key(*parts)


def _decode_cached_entry(raw: str) -> tuple[tuple[float, ...], dict[int, float] | None] | None:
    try:
        parsed = json.loads(raw)
    except (TypeError, ValueError):
        return None
    if isinstance(parsed, dict):
        raw_dense = parsed.get("d")
        raw_sparse = parsed.get("s")
        dense = _parse_dense_list(raw_dense)
        if dense is None:
            return None
        if raw_sparse is None:
            return dense, None
        if not isinstance(raw_sparse, dict):
            return None
        sparse_map: dict[int, float] = {}
        for k, v in raw_sparse.items():
            if (
                isinstance(v, bool)
                or not isinstance(v, (int, float))
                or not math.isfinite(float(v))
            ):
                return None
            try:
                idx = int(k)
            except (TypeError, ValueError):
                return None
            sparse_map[idx] = float(v)
        return dense, sparse_map
    dense = _parse_dense_list(parsed)
    return (dense, None) if dense is not None else None


def _parse_dense_list(parsed: object) -> tuple[float, ...] | None:
    if not isinstance(parsed, list) or not parsed:
        return None
    values: list[float] = []
    for item in parsed:
        if isinstance(item, bool) or not isinstance(item, (int, float)):
            return None
        num = float(item)
        if not math.isfinite(num):
            return None
        values.append(num)
    return tuple(values)


def _encode_cached_entry(
    vec: Sequence[float],
    sparse: Mapping[int, float] | None = None,
) -> str:
    if sparse is None:
        return json.dumps([float(v) for v in vec], separators=(",", ":"))
    return json.dumps(
        {
            "d": [float(v) for v in vec],
            "s": {str(k): float(v) for k, v in sparse.items()},
        },
        separators=(",", ":"),
    )


def _validate_uniform_dimensions(
    vectors: Sequence[tuple[float, ...]],
    *,
    target: ModelTargetConfig,
) -> int:
    dims = {len(vec) for vec in vectors}
    if len(dims) != 1:
        raise ProviderUnavailableError(
            f"{target.provider}/{target.model_name} cached/live embedding dim mismatch: "
            f"{sorted(dims)}",
            role="embedding",
            provider=target.provider,
            model=target.model_name,
            error_code="INCONSISTENT_DIMENSIONS",
        )
    return next(iter(dims))


class CachedEmbeddingProvider:
    """EmbeddingProvider wrapper implementing RAGFlow-style partial-batch cache resolution.

    Behavior:
    - Looks up all unique texts in the batch via one cache ``get_many`` call.
    - Sends ONLY uncached unique texts to the underlying ``EmbeddingProvider``.
    - Reassembles cached and freshly embedded vectors into exact request order.
    - Backfills freshly computed vectors cleanly with TTL; degrades safely to cache misses
      on Redis errors without ever failing a query or ingestion job.
    """

    def __init__(
        self,
        inner: EmbeddingProvider,
        *,
        cache: CacheStore,
        ttl_seconds: int | None = None,
    ) -> None:
        self._inner = inner
        self.target: ModelTargetConfig = inner.target
        self._cache = cache
        self._ttl_seconds = ttl_seconds

    @property
    def inner(self) -> EmbeddingProvider:
        return self._inner

    @property
    def cache(self) -> CacheStore:
        return self._cache

    def metrics_snapshot(self) -> CacheMetricsSnapshot:
        return self._cache.metrics.snapshot()

    async def embed(self, request: EmbeddingRequest) -> EmbeddingResult:
        started = time.perf_counter()
        target = self._inner.target

        # Map each unique text in the batch once so duplicates within a single request
        # reuse one lookup and at most one upstream embedding computation.
        text_to_key: dict[str, str] = {}
        unique_keys: list[str] = []
        unique_texts: list[str] = []
        for text in request.texts:
            if text not in text_to_key:
                key = build_embedding_cache_key(
                    self._cache,
                    provider=target.provider,
                    model_name=target.model_name,
                    input_type=request.input_type,
                    normalize=request.normalize,
                    text=text,
                    extra_params=target.extra_params,
                )
                text_to_key[text] = key
                unique_keys.append(key)
                unique_texts.append(text)

        raw_cached = await self._cache.get_many(unique_keys)
        cached_vectors_by_key: dict[str, tuple[float, ...]] = {}
        cached_sparse_by_key: dict[str, dict[int, float] | None] = {}
        miss_texts: list[str] = []
        miss_keys: list[str] = []
        for text, key in zip(unique_texts, unique_keys, strict=True):
            raw = raw_cached.get(key)
            decoded = _decode_cached_entry(raw) if raw is not None else None
            if decoded is not None:
                vec_dense, vec_sparse = decoded
                cached_vectors_by_key[key] = vec_dense
                cached_sparse_by_key[key] = vec_sparse
            else:
                miss_texts.append(text)
                miss_keys.append(key)

        hits = len(cached_vectors_by_key)
        misses = len(miss_texts)

        upstream_result: EmbeddingResult | None = None
        if miss_texts:
            upstream_request = EmbeddingRequest(
                texts=tuple(miss_texts),
                input_type=request.input_type,
                normalize=request.normalize,
            )
            upstream_result = await self._inner.embed(upstream_request)
            to_cache: dict[str, str] = {}
            up_sparse = upstream_result.sparse_vectors
            for idx_m, (miss_key, vector) in enumerate(
                zip(miss_keys, upstream_result.vectors, strict=True)
            ):
                sp = up_sparse[idx_m] if up_sparse is not None else None
                cached_vectors_by_key[miss_key] = vector
                cached_sparse_by_key[miss_key] = sp
                to_cache[miss_key] = _encode_cached_entry(vector, sp)
            await self._cache.set_many(to_cache, ttl_seconds=self._ttl_seconds)

        ordered_vectors = tuple(cached_vectors_by_key[text_to_key[text]] for text in request.texts)
        ordered_sparse_raw = [cached_sparse_by_key.get(text_to_key[text]) for text in request.texts]
        ordered_sparse = (
            tuple(sp for sp in ordered_sparse_raw if sp is not None)
            if ordered_sparse_raw and all(sp is not None for sp in ordered_sparse_raw)
            else None
        )
        dimensions = _validate_uniform_dimensions(ordered_vectors, target=target)
        latency_ms = round((time.perf_counter() - started) * 1000, 2)
        snap = self._cache.metrics.snapshot()

        _logger.info(
            "Resolved embedding batch via cache",
            extra={
                "request_id": get_request_id(),
                "stage": "embedding_cache",
                "provider": target.provider,
                "model": target.model_name,
                "batch_size": len(request.texts),
                "unique_texts": len(unique_texts),
                "cache_hits": hits,
                "cache_misses": misses,
                "hit_rate": snap.hit_rate,
                "duration_ms": latency_ms,
                "result": "ok",
            },
        )

        if upstream_result is not None:
            return upstream_result.model_copy(
                update={
                    "vectors": ordered_vectors,
                    "dimensions": dimensions,
                    "sparse_vectors": ordered_sparse,
                    "latency_ms": latency_ms,
                }
            )

        return EmbeddingResult(
            role="embedding",
            provider_used=target.provider,
            model_used=target.model_name,
            deployment_type=target.deployment_type,
            fallback_used=False,
            attempt_count=1,
            latency_ms=latency_ms,
            usage=ModelUsage(tokens_in=0, tokens_out=0, total_tokens=0, cost_usd=0.0),
            attempts=(),
            vectors=ordered_vectors,
            dimensions=dimensions,
            sparse_vectors=ordered_sparse,
        )


def create_embedding_cache_store(
    settings: RagSettings,
    *,
    cache_registry: CacheRegistry | None = None,
) -> RedisCacheStore | None:
    """Create the Redis-backed embedding cache store from RagSettings when enabled."""
    if not settings.cache_enabled or not (settings.redis_url or "").strip():
        return None
    return RedisCacheStore(
        settings.redis_url,
        key_prefix=settings.cache_key_prefix,
        namespace=settings.cache_embedding_namespace,
        default_ttl_seconds=settings.cache_embedding_ttl_seconds,
        timeout_seconds=settings.cache_redis_timeout_seconds,
        registry=cache_registry,
    )
