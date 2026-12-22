"""ACL-isolated RAG answer cache with index_version invalidation and purge (#262)."""

from __future__ import annotations

from collections.abc import Sequence
from datetime import UTC, datetime
from typing import Protocol

from pydantic import ValidationError

from orvia_rag.contracts import LanguageCode, RagAnswerResponse, RagQueryRequest, RagTracePayload
from orvia_rag.core.config import RagSettings
from orvia_rag.stores.relational_store.repository import RelationalStoreRepository
from orvia_rag.support.cache.store import CacheRegistry, CacheStore, RedisCacheStore
from orvia_rag.support.observability import get_logger, get_request_id

_logger = get_logger("orvia_rag.cache.answer")


class AnswerCacheInvalidator(Protocol):
    """Minimal invalidation hook called on indexing, ACL updates, or deletions (#262)."""

    async def invalidate_on_change(self, *, purge: bool = False) -> int: ...


def build_answer_cache_key(
    store: CacheStore,
    *,
    standalone_query: str,
    access_filter_sha256: str,
    index_version: int,
    prompt_version: str,
    model_name: str,
    language: LanguageCode,
    preferred_document_ids: Sequence[str] = (),
) -> str:
    """Build a collision-free SHA-256 cache key scoped strictly to access & index state (#262).

    Components hashed:
    1. Normalized standalone query
    2. Canonical ``access_filter_sha256`` (never cross-tenant / cross-role reusable)
    3. Monotonic ``index_version``
    4. ``prompt_version``
    5. ``model_name``
    6. ``language``
    7. Sorted ``preferred_document_ids`` when non-empty
    Zero raw question text, user IDs, school IDs, or document content appear in keys.
    """
    normalized_query = " ".join(standalone_query.strip().split())
    parts: list[str] = [
        "ans",
        normalized_query,
        access_filter_sha256.strip().lower(),
        str(max(0, int(index_version))),
        prompt_version.strip(),
        model_name.strip(),
        language.strip().lower(),
    ]
    cleaned_prefs = sorted({doc.strip().lower() for doc in preferred_document_ids if doc.strip()})
    if cleaned_prefs:
        parts.append(",".join(cleaned_prefs))
    return store.build_key(*parts)


class AnswerCacheService:
    """Caches completed grounded answers & insufficient-evidence refusals with ACL safety (#262)."""

    def __init__(
        self,
        store: CacheStore,
        *,
        repository: RelationalStoreRepository | None = None,
        enabled: bool = True,
        ttl_seconds: int = 300,
    ) -> None:
        self._store = store
        self._repository = repository
        self._enabled = bool(enabled)
        self._ttl_seconds = max(5, int(ttl_seconds))
        self._local_index_version = 0

    @classmethod
    def from_settings(
        cls,
        settings: RagSettings,
        store: CacheStore,
        *,
        repository: RelationalStoreRepository | None = None,
    ) -> AnswerCacheService:
        """Build AnswerCacheService from RagSettings."""
        return cls(
            store,
            repository=repository,
            enabled=settings.cache_enabled and settings.cache_answer_enabled,
            ttl_seconds=settings.cache_answer_ttl_seconds,
        )

    @property
    def enabled(self) -> bool:
        """Whether answer caching is active."""
        return self._enabled

    @property
    def ttl_seconds(self) -> int:
        """Configured short TTL in seconds for cached answers."""
        return self._ttl_seconds

    def current_index_version(self) -> int:
        """Read current monotonic index version (repository counter + local invalidations)."""
        repo_ver = 0
        if self._repository is not None:
            repo_ver = self._repository.get_current_index_version()
        return max(repo_ver, self._local_index_version)

    async def get_cached_answer(
        self,
        *,
        standalone_query: str,
        access_filter_sha256: str,
        prompt_version: str,
        model_name: str,
        language: LanguageCode,
        target_request: RagQueryRequest,
        elapsed_ms: float = 0.0,
        preferred_document_ids: Sequence[str] = (),
        request_id: str | None = None,
    ) -> RagAnswerResponse | None:
        """Look up a previously cached answer for the exact same ACL scope and index version."""
        if not self._enabled:
            return None
        resolved_req = request_id or target_request.request_id or get_request_id()
        index_ver = self.current_index_version()
        key = build_answer_cache_key(
            self._store,
            standalone_query=standalone_query,
            access_filter_sha256=access_filter_sha256,
            index_version=index_ver,
            prompt_version=prompt_version,
            model_name=model_name,
            language=language,
            preferred_document_ids=preferred_document_ids,
        )
        raw = await self._store.get(key)
        if not raw:
            _logger.info(
                "Answer cache miss",
                extra={
                    "request_id": resolved_req,
                    "stage": "answer_cache",
                    "result": "miss",
                    "index_version": index_ver,
                    "access_filter_sha256": access_filter_sha256,
                },
            )
            return None

        try:
            cached = RagAnswerResponse.model_validate_json(raw)
        except ValidationError:
            _logger.warning(
                "Invalid cached answer payload ignored",
                extra={
                    "request_id": resolved_req,
                    "stage": "answer_cache",
                    "result": "corrupt",
                    "index_version": index_ver,
                },
            )
            return None

        now = datetime.now(tz=UTC)
        merged_params = {
            **(cached.parameters or {}),
            "cacheHit": True,
            "cacheIndexVersion": index_ver,
        }
        updated_metrics = (
            cached.metrics.model_copy(
                update={
                    "latency_total_ms": max(0.0, round(float(elapsed_ms), 2)),
                    "generation_ms": 0.0,
                    "retrieval_ms": 0.0,
                    "rerank_ms": 0.0,
                    "tokens_in": 0,
                    "tokens_out": 0,
                    "cost": 0.0,
                }
            )
            if cached.metrics is not None
            else None
        )
        trace_payload = (
            cached.trace
            or RagTracePayload(
                stage_timings_ms={"answer_cache_hit": round(max(0.0, float(elapsed_ms)), 2)}
            )
            if target_request.trace
            else None
        )
        _logger.info(
            "Answer cache hit",
            extra={
                "request_id": resolved_req,
                "stage": "answer_cache",
                "result": "hit",
                "index_version": index_ver,
                "not_enough_evidence": cached.not_enough_evidence,
                "access_filter_sha256": access_filter_sha256,
            },
        )
        return cached.model_copy(
            update={
                "request_id": resolved_req,
                "id": target_request.message_id,
                "conversation_id": target_request.conversation_id,
                "parameters": merged_params,
                "metrics": updated_metrics,
                "trace": trace_payload,
                "created_at": now,
                "updated_at": now,
            }
        )

    async def store_answer(
        self,
        *,
        standalone_query: str,
        access_filter_sha256: str,
        prompt_version: str,
        model_name: str,
        language: LanguageCode,
        response: RagAnswerResponse,
        preferred_document_ids: Sequence[str] = (),
        request_id: str | None = None,
    ) -> bool:
        """Persist completed answer (including insufficient-evidence refusals) under short TTL."""
        if not self._enabled or response.status != "done" or not response.content.strip():
            return False

        resolved_req = request_id or response.request_id or get_request_id()
        index_ver = self.current_index_version()
        key = build_answer_cache_key(
            self._store,
            standalone_query=standalone_query,
            access_filter_sha256=access_filter_sha256,
            index_version=index_ver,
            prompt_version=prompt_version,
            model_name=model_name,
            language=language,
            preferred_document_ids=preferred_document_ids,
        )
        payload = response.model_dump_json(by_alias=True)
        stored = await self._store.set(key, payload, ttl_seconds=self._ttl_seconds)
        _logger.info(
            "Stored answer in cache",
            extra={
                "request_id": resolved_req,
                "stage": "answer_cache",
                "result": "stored" if stored else "store_skipped",
                "index_version": index_ver,
                "ttl_seconds": self._ttl_seconds,
                "not_enough_evidence": response.not_enough_evidence,
                "access_filter_sha256": access_filter_sha256,
            },
        )
        return stored

    async def invalidate_on_change(self, *, purge: bool = False) -> int:
        """Advance cache index_version immediately and optionally purge stored answers."""
        repo_ver = (
            self._repository.get_current_index_version() if self._repository is not None else 0
        )
        self._local_index_version = max(self._local_index_version + 1, repo_ver + 1)
        purged = 0
        if purge:
            purged = await self._store.purge_namespace()
        _logger.info(
            "Invalidated answer cache version",
            extra={
                "request_id": get_request_id(),
                "stage": "answer_cache",
                "result": "invalidated",
                "new_index_version": self._local_index_version,
                "purged": purge,
                "purged_count": purged,
            },
        )
        return self._local_index_version


def create_answer_cache_store(
    settings: RagSettings,
    *,
    cache_registry: CacheRegistry | None = None,
) -> RedisCacheStore | None:
    """Create the Redis-backed answer cache store from RagSettings when enabled."""
    if (
        not settings.cache_enabled
        or not settings.cache_answer_enabled
        or not (settings.redis_url or "").strip()
    ):
        return None
    return RedisCacheStore(
        settings.redis_url,
        key_prefix=settings.cache_key_prefix,
        namespace=settings.cache_answer_namespace,
        default_ttl_seconds=settings.cache_answer_ttl_seconds,
        timeout_seconds=settings.cache_redis_timeout_seconds,
        registry=cache_registry,
    )


__all__ = [
    "AnswerCacheInvalidator",
    "AnswerCacheService",
    "build_answer_cache_key",
    "create_answer_cache_store",
]
