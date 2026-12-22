"""Namespaced Redis & in-memory cache layer with TTL expiry and hit-rate metrics (#261)."""

from __future__ import annotations

import hashlib
import threading
import time
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from typing import Protocol, cast
from urllib.parse import urlsplit

import redis.asyncio as aioredis
from redis.exceptions import RedisError

from orvia_rag.support.observability import get_logger, get_request_id, redact_credentials

_logger = get_logger("orvia_rag.cache")


def build_namespaced_cache_key(prefix: str, namespace: str, *parts: str) -> str:
    """Build a collision-resistant, zero-PII SHA-256 Redis key under prefix:namespace.

    Matches RAGFlow ``chunkcache.Key`` length-prefix encoding so no caller field
    splitting can collide and no plaintext PII, emails, queries, or document text
    ever appears in any cache key.
    """
    cleaned_prefix = prefix.strip().rstrip(":")
    cleaned_ns = namespace.strip().strip(":")
    if not cleaned_prefix or any(ch.isspace() for ch in cleaned_prefix):
        raise ValueError("Cache prefix must be non-empty without whitespace")
    if not cleaned_ns or any(ch.isspace() for ch in cleaned_ns):
        raise ValueError("Cache namespace must be non-empty without whitespace")

    hasher = hashlib.sha256()
    for part in (cleaned_ns, *parts):
        encoded = part.encode("utf-8")
        hasher.update(f"{len(encoded)}:".encode("ascii"))
        hasher.update(encoded)
    return f"{cleaned_prefix}:{cleaned_ns}:{hasher.hexdigest()}"


@dataclass(frozen=True, slots=True)
class CacheMetricsSnapshot:
    """Immutable snapshot of a cache namespace's runtime performance."""

    namespace: str
    hits: int
    misses: int
    requests: int
    hit_rate: float
    writes: int
    errors: int
    evictions: int


class CacheMetrics:
    """Thread-safe counters tracking hits, misses, hit rate, writes, errors, and evictions."""

    def __init__(self, namespace: str) -> None:
        self._namespace = namespace
        self._lock = threading.Lock()
        self._hits = 0
        self._misses = 0
        self._writes = 0
        self._errors = 0
        self._evictions = 0

    @property
    def namespace(self) -> str:
        return self._namespace

    def record_hit(self, count: int = 1) -> None:
        if count <= 0:
            return
        with self._lock:
            self._hits += count

    def record_miss(self, count: int = 1) -> None:
        if count <= 0:
            return
        with self._lock:
            self._misses += count

    def record_write(self, count: int = 1) -> None:
        if count <= 0:
            return
        with self._lock:
            self._writes += count

    def record_error(self, count: int = 1) -> None:
        if count <= 0:
            return
        with self._lock:
            self._errors += count

    def record_eviction(self, count: int = 1) -> None:
        if count <= 0:
            return
        with self._lock:
            self._evictions += count

    def snapshot(self) -> CacheMetricsSnapshot:
        """Return a consistent point-in-time counters snapshot and computed hit_rate."""
        with self._lock:
            requests = self._hits + self._misses
            hit_rate = round(self._hits / requests, 6) if requests > 0 else 0.0
            return CacheMetricsSnapshot(
                namespace=self._namespace,
                hits=self._hits,
                misses=self._misses,
                requests=requests,
                hit_rate=hit_rate,
                writes=self._writes,
                errors=self._errors,
                evictions=self._evictions,
            )


class CacheRegistry:
    """Collects per-namespace cache metrics for /internal/v1/metrics exposition (#261)."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._metrics: dict[str, CacheMetrics] = {}

    def metrics_for(self, namespace: str) -> CacheMetrics:
        cleaned = namespace.strip().strip(":")
        if not cleaned:
            raise ValueError("Cache namespace cannot be empty")
        with self._lock:
            metrics = self._metrics.get(cleaned)
            if metrics is None:
                metrics = CacheMetrics(cleaned)
                self._metrics[cleaned] = metrics
            return metrics

    def register(self, metrics: CacheMetrics) -> CacheMetrics:
        with self._lock:
            self._metrics[metrics.namespace] = metrics
            return metrics

    def snapshots(self) -> dict[str, CacheMetricsSnapshot]:
        with self._lock:
            return {ns: m.snapshot() for ns, m in sorted(self._metrics.items())}

    def render_prometheus(self) -> str:
        """Render Prometheus 0.0.4 cache hit/miss/rate exposition lines."""
        lines = [
            "# HELP orvia_rag_cache_hits_total Total cache lookup hits per namespace.",
            "# TYPE orvia_rag_cache_hits_total counter",
            "# HELP orvia_rag_cache_misses_total Total cache lookup misses per namespace.",
            "# TYPE orvia_rag_cache_misses_total counter",
            "# HELP orvia_rag_cache_writes_total Total cache entries written per namespace.",
            "# TYPE orvia_rag_cache_writes_total counter",
            "# HELP orvia_rag_cache_errors_total Total cache backend errors per namespace.",
            "# TYPE orvia_rag_cache_errors_total counter",
            "# HELP orvia_rag_cache_hit_rate Cache hit ratio in [0, 1] per namespace.",
            "# TYPE orvia_rag_cache_hit_rate gauge",
        ]
        for ns, snap in self.snapshots().items():
            escaped_ns = ns.replace('"', '\\"')
            lines.append(f'orvia_rag_cache_hits_total{{namespace="{escaped_ns}"}} {snap.hits}')
            lines.append(f'orvia_rag_cache_misses_total{{namespace="{escaped_ns}"}} {snap.misses}')
            lines.append(f'orvia_rag_cache_writes_total{{namespace="{escaped_ns}"}} {snap.writes}')
            lines.append(f'orvia_rag_cache_errors_total{{namespace="{escaped_ns}"}} {snap.errors}')
            lines.append(f'orvia_rag_cache_hit_rate{{namespace="{escaped_ns}"}} {snap.hit_rate}')
        return "\n".join(lines) + "\n"


DEFAULT_CACHE_REGISTRY = CacheRegistry()


class CacheStore(Protocol):
    """Protocol implemented by namespaced TTL cache stores (Redis or in-memory)."""

    @property
    def key_prefix(self) -> str: ...

    @property
    def namespace(self) -> str: ...

    @property
    def default_ttl_seconds(self) -> int: ...

    @property
    def metrics(self) -> CacheMetrics: ...

    def build_key(self, *parts: str) -> str:
        """Build a zero-PII namespaced SHA-256 key under this store's namespace."""
        ...

    async def get(self, key: str) -> str | None: ...

    async def get_many(self, keys: Sequence[str]) -> dict[str, str]: ...

    async def set(self, key: str, value: str, *, ttl_seconds: int | None = None) -> bool: ...

    async def set_many(
        self, items: Mapping[str, str], *, ttl_seconds: int | None = None
    ) -> int: ...

    async def delete(self, key: str) -> bool: ...

    async def purge_namespace(self) -> int: ...

    async def aclose(self) -> None: ...


class InMemoryCacheStore:
    """In-memory TTL cache store preserving full namespace, key hashing, and metrics semantics."""

    def __init__(
        self,
        *,
        key_prefix: str = "orvia:rag:cache",
        namespace: str = "default",
        default_ttl_seconds: int = 3600,
        max_entries: int = 10_000,
        registry: CacheRegistry | None = None,
        clock_fn: Callable[[], float] | None = None,
    ) -> None:
        if default_ttl_seconds < 1:
            raise ValueError("default_ttl_seconds must be >= 1")
        if max_entries < 1:
            raise ValueError("max_entries must be >= 1")
        self._key_prefix = key_prefix.strip().rstrip(":")
        self._namespace = namespace.strip().strip(":")
        self._default_ttl_seconds = default_ttl_seconds
        self._max_entries = max_entries
        self._clock = clock_fn or time.monotonic
        effective_reg = registry if registry is not None else CacheRegistry()
        self._metrics = effective_reg.metrics_for(self._namespace)
        self._entries: dict[str, tuple[str, float]] = {}

    @property
    def key_prefix(self) -> str:
        return self._key_prefix

    @property
    def namespace(self) -> str:
        return self._namespace

    @property
    def default_ttl_seconds(self) -> int:
        return self._default_ttl_seconds

    @property
    def metrics(self) -> CacheMetrics:
        return self._metrics

    def build_key(self, *parts: str) -> str:
        return build_namespaced_cache_key(self._key_prefix, self._namespace, *parts)

    def live_keys(self) -> list[str]:
        """Return currently stored non-expired keys for inspection."""
        now = self._clock()
        self._purge_expired(now)
        return list(self._entries.keys())

    def _purge_expired(self, now: float) -> None:
        expired = [k for k, (_val, exp) in self._entries.items() if exp <= now]
        for k in expired:
            del self._entries[k]
            self._metrics.record_eviction()

    async def get(self, key: str) -> str | None:
        found = await self.get_many([key])
        return found.get(key)

    async def get_many(self, keys: Sequence[str]) -> dict[str, str]:
        if not keys:
            return {}
        now = self._clock()
        result: dict[str, str] = {}
        hits = 0
        misses = 0
        for key in keys:
            entry = self._entries.get(key)
            if entry is None:
                misses += 1
                continue
            value, expires_at = entry
            if expires_at <= now:
                del self._entries[key]
                self._metrics.record_eviction()
                misses += 1
                continue
            result[key] = value
            hits += 1
        self._metrics.record_hit(hits)
        self._metrics.record_miss(misses)
        return result

    async def set(self, key: str, value: str, *, ttl_seconds: int | None = None) -> bool:
        return (await self.set_many({key: value}, ttl_seconds=ttl_seconds)) == 1

    async def set_many(self, items: Mapping[str, str], *, ttl_seconds: int | None = None) -> int:
        if not items:
            return 0
        ttl = self._default_ttl_seconds if ttl_seconds is None else max(1, ttl_seconds)
        now = self._clock()
        self._purge_expired(now)
        expires_at = now + ttl
        written = 0
        for key, value in items.items():
            if not key or not value:
                continue
            if key not in self._entries and len(self._entries) >= self._max_entries:
                oldest_key = next(iter(self._entries))
                del self._entries[oldest_key]
                self._metrics.record_eviction()
            self._entries[key] = (value, expires_at)
            written += 1
        self._metrics.record_write(written)
        return written

    async def delete(self, key: str) -> bool:
        return self._entries.pop(key, None) is not None

    async def purge_namespace(self) -> int:
        count = len(self._entries)
        self._entries.clear()
        return count

    async def aclose(self) -> None:
        return None


def _build_redis_client(redis_url: str, *, timeout_seconds: float) -> aioredis.Redis:
    cleaned = redis_url.strip()
    if not cleaned:
        raise ValueError("redis_url cannot be empty")
    parsed = urlsplit(cleaned)
    if parsed.scheme not in {"redis", "rediss"} or not parsed.hostname:
        raise ValueError(f"Unsupported Redis URL '{redact_credentials(cleaned)}'")
    return cast(
        aioredis.Redis,
        aioredis.from_url(  # type: ignore[no-untyped-call]
            cleaned,
            encoding="utf-8",
            decode_responses=True,
            socket_timeout=timeout_seconds,
            socket_connect_timeout=timeout_seconds,
        ),
    )


class RedisCacheStore:
    """Async Redis cache with namespaces, TTL expiry, batch MGET/pipeline, and outage safety."""

    def __init__(
        self,
        redis_url: str | None = None,
        *,
        redis_client: aioredis.Redis | None = None,
        key_prefix: str = "orvia:rag:cache",
        namespace: str = "default",
        default_ttl_seconds: int = 3600,
        timeout_seconds: float = 1.0,
        registry: CacheRegistry | None = None,
    ) -> None:
        if default_ttl_seconds < 1:
            raise ValueError("default_ttl_seconds must be >= 1")
        if redis_client is None:
            if not redis_url:
                raise ValueError("Either redis_url or redis_client must be provided")
            self._client = _build_redis_client(redis_url, timeout_seconds=timeout_seconds)
            self._owns_client = True
        else:
            self._client = redis_client
            self._owns_client = False

        self._key_prefix = key_prefix.strip().rstrip(":")
        self._namespace = namespace.strip().strip(":")
        self._default_ttl_seconds = default_ttl_seconds
        effective_reg = registry if registry is not None else CacheRegistry()
        self._metrics = effective_reg.metrics_for(self._namespace)

    @property
    def key_prefix(self) -> str:
        return self._key_prefix

    @property
    def namespace(self) -> str:
        return self._namespace

    @property
    def default_ttl_seconds(self) -> int:
        return self._default_ttl_seconds

    @property
    def metrics(self) -> CacheMetrics:
        return self._metrics

    def build_key(self, *parts: str) -> str:
        return build_namespaced_cache_key(self._key_prefix, self._namespace, *parts)

    async def get(self, key: str) -> str | None:
        found = await self.get_many([key])
        return found.get(key)

    async def get_many(self, keys: Sequence[str]) -> dict[str, str]:
        if not keys:
            return {}
        key_list = list(keys)
        try:
            raw_values = await self._client.mget(key_list)
        except (RedisError, OSError) as exc:
            self._metrics.record_error()
            self._metrics.record_miss(len(key_list))
            _logger.warning(
                "Redis cache MGET failed (%s); degrading cleanly to cache miss",
                redact_credentials(type(exc).__name__),
                extra={
                    "request_id": get_request_id(),
                    "stage": "cache_get",
                    "namespace": self._namespace,
                    "result": "failed",
                },
            )
            return {}

        found: dict[str, str] = {}
        hits = 0
        misses = 0
        for key, value in zip(key_list, raw_values, strict=True):
            if isinstance(value, bytes):
                decoded = value.decode("utf-8", errors="replace")
            elif isinstance(value, str):
                decoded = value
            else:
                decoded = ""
            if decoded:
                found[key] = decoded
                hits += 1
            else:
                misses += 1

        self._metrics.record_hit(hits)
        self._metrics.record_miss(misses)
        return found

    async def set(self, key: str, value: str, *, ttl_seconds: int | None = None) -> bool:
        return (await self.set_many({key: value}, ttl_seconds=ttl_seconds)) == 1

    async def set_many(self, items: Mapping[str, str], *, ttl_seconds: int | None = None) -> int:
        if not items:
            return 0
        ttl = self._default_ttl_seconds if ttl_seconds is None else max(1, ttl_seconds)
        valid_items = [(k, v) for k, v in items.items() if k and v]
        if not valid_items:
            return 0
        try:
            async with self._client.pipeline(transaction=False) as pipe:
                for key, value in valid_items:
                    pipe.set(key, value, ex=ttl)
                await pipe.execute()
            self._metrics.record_write(len(valid_items))
            return len(valid_items)
        except (RedisError, OSError) as exc:
            self._metrics.record_error()
            _logger.warning(
                "Redis cache SETEX failed (%s); continuing without cache backfill",
                redact_credentials(type(exc).__name__),
                extra={
                    "request_id": get_request_id(),
                    "stage": "cache_set",
                    "namespace": self._namespace,
                    "result": "failed",
                },
            )
            return 0

    async def delete(self, key: str) -> bool:
        if not key:
            return False
        try:
            removed = await self._client.delete(key)
            return bool(removed)
        except (RedisError, OSError) as exc:
            self._metrics.record_error()
            _logger.warning(
                "Redis cache DEL failed (%s)",
                redact_credentials(type(exc).__name__),
                extra={
                    "request_id": get_request_id(),
                    "stage": "cache_delete",
                    "namespace": self._namespace,
                    "result": "failed",
                },
            )
            return False

    async def purge_namespace(self) -> int:
        pattern = f"{self._key_prefix}:{self._namespace}:*"
        removed = 0
        try:
            batch: list[str] = []
            async for key in self._client.scan_iter(match=pattern, count=200):
                batch.append(str(key))
                if len(batch) >= 200:
                    removed += int(await self._client.delete(*batch))
                    batch.clear()
            if batch:
                removed += int(await self._client.delete(*batch))
            return removed
        except (RedisError, OSError) as exc:
            self._metrics.record_error()
            _logger.warning(
                "Redis cache namespace purge failed (%s)",
                redact_credentials(type(exc).__name__),
                extra={
                    "request_id": get_request_id(),
                    "stage": "cache_purge",
                    "namespace": self._namespace,
                    "result": "failed",
                },
            )
            return removed

    async def aclose(self) -> None:
        if self._owns_client:
            await self._client.aclose()
