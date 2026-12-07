"""Redis and in-memory idempotent queue adapters for the RAG indexing trigger (#225, #226)."""

from __future__ import annotations

import asyncio
import contextlib
import threading
from collections import deque
from collections.abc import Awaitable, Callable, Sequence
from datetime import datetime
from typing import Literal, Protocol, TypeVar, cast

import redis.asyncio as aioredis
from pydantic import Field
from redis.exceptions import ConnectionError as RedisConnectionError
from redis.exceptions import RedisError
from redis.exceptions import TimeoutError as RedisTimeoutError

from orvia_rag.contracts import (
    SUPPORTED_CONTRACT_VERSION,
    AccessRuleSnapshot,
    ContractBaseModel,
    ContractVersionStr,
    IngestAction,
    LowercaseUUID,
    TrimmedNonEmptyStr,
)
from orvia_rag.support.observability import redact_credentials

_T = TypeVar("_T")

_ATOMIC_ENQUEUE_LUA = """
if redis.call("SET", KEYS[1], ARGV[3], "NX", "EX", tonumber(ARGV[2])) then
    redis.call("RPUSH", KEYS[2], ARGV[1])
    return 1
end
return 0
"""


class IngestionQueueError(RuntimeError):
    """Raised when the ingestion queue backend is misconfigured or unreachable."""

    def __init__(self, message: str) -> None:
        super().__init__(redact_credentials(message))


class RagIngestQueueMessage(ContractBaseModel):
    """Self-contained queue payload consumed by background indexing workers (#225, #226)."""

    contract_version: ContractVersionStr = SUPPORTED_CONTRACT_VERSION
    job_id: TrimmedNonEmptyStr = Field(max_length=128)
    idempotency_key: TrimmedNonEmptyStr = Field(max_length=128)
    request_id: TrimmedNonEmptyStr = Field(max_length=128)
    action: IngestAction
    school_id: LowercaseUUID
    space_id: LowercaseUUID
    document_id: LowercaseUUID
    version_id: LowercaseUUID
    version_no: int = Field(ge=1)
    collection_id: TrimmedNonEmptyStr = Field(max_length=64)
    storage_key: TrimmedNonEmptyStr = Field(max_length=512)
    mime_type: TrimmedNonEmptyStr = Field(max_length=255)
    checksum: TrimmedNonEmptyStr = Field(min_length=64, max_length=64)
    access_rules: list[AccessRuleSnapshot] = Field(default_factory=list)
    page_count_hint: int | None = Field(default=None, ge=0)
    language_hint: Literal["fr", "en"] | None = None
    attempt: int = Field(default=0, ge=0)
    max_attempts: int = Field(default=3, ge=1)
    enqueued_at: datetime


class IngestionQueue(Protocol):
    """Queue interface separating trigger intake from async worker execution."""

    @property
    def queue_key(self) -> str:
        """Logical queue name/key."""
        ...

    async def enqueue(self, message: RagIngestQueueMessage) -> bool:
        """Enqueue a job once per job_id; return True if newly queued, False if deduplicated."""
        ...

    async def mark_jobs_canceled(self, job_ids: Sequence[str], *, reason: str = "canceled") -> int:
        """Publish fast Redis cancellation markers for obsolete/deleted jobs."""
        ...

    async def is_job_canceled(self, job_id: str) -> bool:
        """Return True when a job has a fast cancellation marker."""
        ...

    async def queue_length(self) -> int:
        """Return number of queued entries awaiting processing."""
        ...

    async def aclose(self) -> None:
        """Release underlying connection resources."""
        ...


class RedisIngestionQueue:
    """Atomic Redis list + SET NX dedup queue for indexing jobs (#225, #226)."""

    def __init__(
        self,
        redis_url: str | None,
        *,
        queue_key: str = "orvia:rag:ingest:queue",
        dedup_prefix: str = "orvia:rag:ingest:enqueued:",
        cancel_prefix: str = "orvia:rag:ingest:cancel:",
        dedup_ttl_seconds: int = 604800,
        timeout_seconds: float = 2.0,
        retry_attempts: int = 2,
        retry_delay_seconds: float = 0.02,
        client: aioredis.Redis | None = None,
    ) -> None:
        self._redis_url = (redis_url or "").strip() or None
        self._queue_key = queue_key
        self._dedup_prefix = dedup_prefix
        self._cancel_prefix = cancel_prefix
        self._dedup_ttl_seconds = dedup_ttl_seconds
        self._timeout_seconds = timeout_seconds
        self._retry_attempts = max(1, retry_attempts)
        self._retry_delay_seconds = max(0.0, retry_delay_seconds)
        self._owns_client = client is None
        self._client: aioredis.Redis | None = client

    @property
    def queue_key(self) -> str:
        return self._queue_key

    def _get_client(self) -> aioredis.Redis:
        if self._client is None:
            if not self._redis_url:
                raise IngestionQueueError("Redis queue URL is not configured")
            try:
                self._client = aioredis.from_url(  # type: ignore[no-untyped-call]
                    self._redis_url,
                    decode_responses=True,
                    socket_connect_timeout=self._timeout_seconds,
                    socket_timeout=self._timeout_seconds,
                )
            except (RedisError, ValueError) as exc:
                raise IngestionQueueError(f"Invalid Redis queue URL: {exc}") from exc
        assert self._client is not None
        return self._client

    async def _reset_owned_client(self) -> None:
        if not self._owns_client or self._client is None:
            return
        stale = self._client
        self._client = None
        with contextlib.suppress(RedisError, OSError, TimeoutError):
            await stale.aclose()

    async def _run_with_reconnect(
        self,
        op_name: str,
        fn: Callable[[aioredis.Redis], Awaitable[_T]],
    ) -> _T:
        """Execute Redis op with RAGFlow-style connection reset and bounded transient retry."""
        for attempt in range(self._retry_attempts):
            client = self._get_client()
            try:
                return await fn(client)
            except (RedisConnectionError, RedisTimeoutError, OSError, TimeoutError) as exc:
                await self._reset_owned_client()
                if attempt + 1 >= self._retry_attempts:
                    raise IngestionQueueError(f"{op_name}: {exc}") from exc
                if self._retry_delay_seconds > 0:
                    await asyncio.sleep(self._retry_delay_seconds)
            except RedisError as exc:
                raise IngestionQueueError(f"{op_name}: {exc}") from exc
        raise IngestionQueueError(f"{op_name}: exhausted retry attempts")

    async def enqueue(self, message: RagIngestQueueMessage) -> bool:
        """Atomically mark job_id as enqueued and RPUSH payload to Redis list."""
        dedup_key = f"{self._dedup_prefix}{message.job_id}"
        payload_json = message.model_dump_json(by_alias=True)
        raw_result = await self._run_with_reconnect(
            "Failed to enqueue indexing job to Redis",
            lambda client: cast(
                Awaitable[int | str],
                client.eval(
                    _ATOMIC_ENQUEUE_LUA,
                    2,
                    dedup_key,
                    self._queue_key,
                    payload_json,
                    str(self._dedup_ttl_seconds),
                    message.request_id,
                ),
            ),
        )
        return int(raw_result) == 1

    async def mark_jobs_canceled(self, job_ids: Sequence[str], *, reason: str = "canceled") -> int:
        """Mark job IDs canceled in Redis with bounded TTL (matches RAGFlow task_service)."""
        cleaned = [jid.strip() for jid in job_ids if jid and jid.strip()]
        if not cleaned:
            return 0
        marker = (reason or "canceled").strip()[:128] or "canceled"
        marked = 0
        for job_id in dict.fromkeys(cleaned):
            cancel_key = f"{self._cancel_prefix}{job_id}"

            async def _set_marker(
                client: aioredis.Redis,
                *,
                target_key: str = cancel_key,
            ) -> object:
                return await cast(
                    Awaitable[object],
                    client.set(target_key, marker, ex=self._dedup_ttl_seconds),
                )

            await self._run_with_reconnect(
                "Failed to publish job cancel marker to Redis",
                _set_marker,
            )
            marked += 1
        return marked

    async def is_job_canceled(self, job_id: str) -> bool:
        """Return True when a Redis cancel marker exists for job_id."""
        cleaned = job_id.strip()
        if not cleaned:
            return False
        cancel_key = f"{self._cancel_prefix}{cleaned}"
        exists = await self._run_with_reconnect(
            "Failed to check job cancel marker in Redis",
            lambda client: cast(Awaitable[int], client.exists(cancel_key)),
        )
        return int(exists) > 0

    async def queue_length(self) -> int:
        length = await self._run_with_reconnect(
            "Failed to read Redis queue length",
            lambda client: cast(Awaitable[int], client.llen(self._queue_key)),
        )
        return int(length)

    async def aclose(self) -> None:
        if self._owns_client and self._client is not None:
            await self._client.aclose()
            self._client = None


class InMemoryIngestionQueue:
    """In-memory atomic queue implementation matching RedisIngestionQueue semantics for tests."""

    def __init__(self, *, queue_key: str = "orvia:rag:ingest:queue") -> None:
        self._queue_key = queue_key
        self._lock = threading.Lock()
        self._enqueued_job_ids: set[str] = set()
        self._canceled_jobs: dict[str, str] = {}
        self._items: deque[RagIngestQueueMessage] = deque()

    @property
    def queue_key(self) -> str:
        return self._queue_key

    async def enqueue(self, message: RagIngestQueueMessage) -> bool:
        with self._lock:
            if message.job_id in self._enqueued_job_ids:
                return False
            self._enqueued_job_ids.add(message.job_id)
            self._items.append(message)
            return True

    async def mark_jobs_canceled(self, job_ids: Sequence[str], *, reason: str = "canceled") -> int:
        marker = (reason or "canceled").strip()[:128] or "canceled"
        marked = 0
        with self._lock:
            for job_id in job_ids:
                cleaned = job_id.strip()
                if cleaned:
                    self._canceled_jobs[cleaned] = marker
                    marked += 1
        return marked

    async def is_job_canceled(self, job_id: str) -> bool:
        cleaned = job_id.strip()
        with self._lock:
            return cleaned in self._canceled_jobs

    async def queue_length(self) -> int:
        with self._lock:
            return len(self._items)

    def snapshot_items(self) -> list[RagIngestQueueMessage]:
        """Return queued items in FIFO order (test helper)."""
        with self._lock:
            return list(self._items)

    async def aclose(self) -> None:
        return None
