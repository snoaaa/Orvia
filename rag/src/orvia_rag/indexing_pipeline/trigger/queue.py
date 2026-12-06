"""Redis and in-memory idempotent queue adapters for the RAG indexing trigger (#225, #226)."""

from __future__ import annotations

import asyncio
from collections import deque
from collections.abc import Awaitable
from datetime import datetime
from typing import Protocol, cast

import redis.asyncio as aioredis
from pydantic import Field
from redis.exceptions import RedisError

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

# Atomic Redis Lua script: claim dedup key once and append queue entry iff newly claimed.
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
        dedup_ttl_seconds: int = 604800,
        timeout_seconds: float = 2.0,
        client: aioredis.Redis | None = None,
    ) -> None:
        self._redis_url = (redis_url or "").strip() or None
        self._queue_key = queue_key
        self._dedup_prefix = dedup_prefix
        self._dedup_ttl_seconds = dedup_ttl_seconds
        self._timeout_seconds = timeout_seconds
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

    async def enqueue(self, message: RagIngestQueueMessage) -> bool:
        """Atomically mark job_id as enqueued and RPUSH payload to Redis list."""
        client = self._get_client()
        dedup_key = f"{self._dedup_prefix}{message.job_id}"
        payload_json = message.model_dump_json(by_alias=True)
        try:
            raw_result = await cast(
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
            )
            return int(raw_result) == 1
        except (RedisError, OSError, TimeoutError) as exc:
            raise IngestionQueueError(f"Failed to enqueue indexing job to Redis: {exc}") from exc

    async def queue_length(self) -> int:
        client = self._get_client()
        try:
            length = await cast(Awaitable[int], client.llen(self._queue_key))
            return int(length)
        except (RedisError, OSError, TimeoutError) as exc:
            raise IngestionQueueError(f"Failed to read Redis queue length: {exc}") from exc

    async def aclose(self) -> None:
        if self._owns_client and self._client is not None:
            await self._client.aclose()
            self._client = None


class InMemoryIngestionQueue:
    """In-memory atomic queue implementation matching RedisIngestionQueue semantics for tests."""

    def __init__(self, *, queue_key: str = "orvia:rag:ingest:queue") -> None:
        self._queue_key = queue_key
        self._lock = asyncio.Lock()
        self._enqueued_job_ids: set[str] = set()
        self._items: deque[RagIngestQueueMessage] = deque()

    @property
    def queue_key(self) -> str:
        return self._queue_key

    async def enqueue(self, message: RagIngestQueueMessage) -> bool:
        async with self._lock:
            if message.job_id in self._enqueued_job_ids:
                return False
            self._enqueued_job_ids.add(message.job_id)
            self._items.append(message)
            return True

    async def queue_length(self) -> int:
        async with self._lock:
            return len(self._items)

    def snapshot_items(self) -> list[RagIngestQueueMessage]:
        """Return queued items in FIFO order (test helper)."""
        return list(self._items)

    async def aclose(self) -> None:
        return None
