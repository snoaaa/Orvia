"""Reliable Redis & in-memory work queues with leases, backoff retries, and DLQ (#226)."""

from __future__ import annotations

import json
import threading
import time
from collections import deque
from collections.abc import Awaitable
from datetime import UTC, datetime, timedelta
from typing import Protocol, cast
from uuid import uuid4

import redis.asyncio as aioredis
from pydantic import ValidationError
from redis.exceptions import RedisError

from orvia_rag.indexing_pipeline.trigger.queue import (
    IngestionQueueError,
    RagIngestQueueMessage,
)
from orvia_rag.indexing_pipeline.worker.models import DeadLetterQueueEntry, QueuedJobLease
from orvia_rag.support.observability import get_logger, redact_credentials

_logger = get_logger("orvia_rag.worker.queue")

# Atomically move head of ready queue into processing hash + lease expiry ZSET.
_DEQUEUE_WITH_LEASE_LUA = """
local raw = redis.call("LPOP", KEYS[1])
if not raw then
    return nil
end
redis.call("HSET", KEYS[2], ARGV[1], raw)
redis.call("ZADD", KEYS[3], tonumber(ARGV[2]), ARGV[1])
return raw
"""

# Extend an existing active lease only if still owned in processing hash.
_RENEW_LEASE_LUA = """
if redis.call("HEXISTS", KEYS[1], ARGV[1]) == 0 then
    return 0
end
redis.call("ZADD", KEYS[2], "XX", tonumber(ARGV[2]), ARGV[1])
return 1
"""

# Acknowledge completion only if lease still present.
_ACK_LEASE_LUA = """
local removed = redis.call("HDEL", KEYS[1], ARGV[1])
redis.call("ZREM", KEYS[2], ARGV[1])
return removed
"""

# Move active leased job into delayed retry ZSET iff still owned by caller.
_SCHEDULE_RETRY_LUA = """
local removed = redis.call("HDEL", KEYS[1], ARGV[1])
redis.call("ZREM", KEYS[2], ARGV[1])
if removed == 0 then
    return 0
end
redis.call("ZADD", KEYS[3], tonumber(ARGV[3]), ARGV[2])
return 1
"""

# Move active leased job into dead-letter list iff still owned by caller.
_MOVE_TO_DLQ_LUA = """
local removed = redis.call("HDEL", KEYS[1], ARGV[1])
redis.call("ZREM", KEYS[2], ARGV[1])
if removed == 0 then
    return 0
end
redis.call("RPUSH", KEYS[3], ARGV[2])
return 1
"""

# Return an interrupted job to the front of ready queue on graceful shutdown iff still owned.
_REQUEUE_ON_SHUTDOWN_LUA = """
local existing = redis.call("HGET", KEYS[1], ARGV[1])
if not existing then
    return 0
end
redis.call("HDEL", KEYS[1], ARGV[1])
redis.call("ZREM", KEYS[2], ARGV[1])
local payload = ARGV[2]
if payload == "" then
    payload = existing
end
redis.call("LPUSH", KEYS[3], payload)
return 1
"""

# Atomically promote due entries from retry ZSET back onto ready queue.
_PROMOTE_DUE_RETRIES_LUA = """
local items = redis.call("ZRANGEBYSCORE", KEYS[1], "-inf", ARGV[1], "LIMIT", 0, tonumber(ARGV[2]))
if #items == 0 then
    return 0
end
for _, raw in ipairs(items) do
    redis.call("ZREM", KEYS[1], raw)
    redis.call("RPUSH", KEYS[2], raw)
end
return #items
"""

# Atomically reclaim expired in-flight leases back onto ready queue.
_RECLAIM_STALE_LEASES_LUA = """
local expired = redis.call("ZRANGEBYSCORE", KEYS[2], "-inf", ARGV[1], "LIMIT", 0, tonumber(ARGV[2]))
local reclaimed = {}
for _, lease_id in ipairs(expired) do
    redis.call("ZREM", KEYS[2], lease_id)
    local payload = redis.call("HGET", KEYS[1], lease_id)
    redis.call("HDEL", KEYS[1], lease_id)
    if payload then
        redis.call("RPUSH", KEYS[3], payload)
        table.insert(reclaimed, payload)
    end
end
return reclaimed
"""


class WorkerQueue(Protocol):
    """Reliable work-queue interface with leases, delayed retries, and DLQ (#226)."""

    @property
    def queue_key(self) -> str:
        """Primary ready queue key."""
        ...

    @property
    def dlq_key(self) -> str:
        """Dead-letter queue key."""
        ...

    async def dequeue(
        self,
        *,
        lease_seconds: float,
        now_epoch: float | None = None,
    ) -> QueuedJobLease | None:
        """Pop the next ready job and acquire an atomic processing lease."""
        ...

    async def renew_lease(
        self,
        lease: QueuedJobLease,
        *,
        lease_seconds: float,
        now_epoch: float | None = None,
    ) -> bool:
        """Extend the lease expiration if still owned by this worker."""
        ...

    async def ack(self, lease: QueuedJobLease) -> bool:
        """Confirm completion and delete the processing lease."""
        ...

    async def schedule_retry(
        self,
        lease: QueuedJobLease,
        retry_message: RagIngestQueueMessage,
        *,
        run_at_epoch: float,
    ) -> bool:
        """Release processing lease and schedule retry at run_at_epoch."""
        ...

    async def move_to_dlq(
        self,
        lease: QueuedJobLease,
        entry: DeadLetterQueueEntry,
    ) -> bool:
        """Release processing lease and append failure envelope to dead-letter queue."""
        ...

    async def requeue_on_shutdown(
        self,
        lease: QueuedJobLease,
        message: RagIngestQueueMessage | None = None,
    ) -> bool:
        """Return an interrupted job cleanly to the ready queue during worker shutdown."""
        ...

    async def promote_due_retries(
        self,
        *,
        now_epoch: float | None = None,
        limit: int = 50,
    ) -> int:
        """Promote retry items whose backoff elapsed onto the ready queue."""
        ...

    async def reclaim_stale_leases(
        self,
        *,
        now_epoch: float | None = None,
        limit: int = 50,
    ) -> list[RagIngestQueueMessage]:
        """Reclaim leases left behind by crashed/killed workers back onto the ready queue."""
        ...

    async def queue_length(self) -> int:
        """Count ready jobs awaiting dequeue."""
        ...

    async def processing_length(self) -> int:
        """Count jobs currently leased by workers."""
        ...

    async def retry_length(self) -> int:
        """Count jobs waiting in delayed retry backoff."""
        ...

    async def dead_letter_length(self) -> int:
        """Count jobs parked in the dead-letter queue."""
        ...

    async def list_dead_letters(self, limit: int = 100) -> list[DeadLetterQueueEntry]:
        """Inspect dead-letter queue entries in FIFO order."""
        ...

    async def aclose(self) -> None:
        """Close underlying connections."""
        ...


class RedisWorkerQueue:
    """Atomic Lua-backed Redis worker queue, retry ZSET, lease reaper, and DLQ."""

    def __init__(
        self,
        redis_url: str | None,
        *,
        queue_key: str = "orvia:rag:ingest:queue",
        processing_hash_key: str = "orvia:rag:ingest:processing:items",
        processing_zset_key: str = "orvia:rag:ingest:processing:leases",
        retry_zset_key: str = "orvia:rag:ingest:retry",
        dlq_key: str = "orvia:rag:ingest:dlq",
        worker_id: str = "worker-local",
        timeout_seconds: float = 2.0,
        client: aioredis.Redis | None = None,
    ) -> None:
        self._redis_url = (redis_url or "").strip() or None
        self._queue_key = queue_key
        self._processing_hash_key = processing_hash_key
        self._processing_zset_key = processing_zset_key
        self._retry_zset_key = retry_zset_key
        self._dlq_key = dlq_key
        self._worker_id = worker_id
        self._timeout_seconds = timeout_seconds
        self._owns_client = client is None
        self._client: aioredis.Redis | None = client

    @property
    def queue_key(self) -> str:
        return self._queue_key

    @property
    def dlq_key(self) -> str:
        return self._dlq_key

    def _get_client(self) -> aioredis.Redis:
        if self._client is None:
            if not self._redis_url:
                raise IngestionQueueError("Redis worker queue URL is not configured")
            try:
                self._client = aioredis.from_url(  # type: ignore[no-untyped-call]
                    self._redis_url,
                    decode_responses=True,
                    socket_connect_timeout=self._timeout_seconds,
                    socket_timeout=self._timeout_seconds,
                )
            except (RedisError, ValueError) as exc:
                raise IngestionQueueError(f"Invalid Redis worker URL: {exc}") from exc
        assert self._client is not None
        return self._client

    async def _eval_lua(self, script: str, numkeys: int, *keys_and_args: str | int) -> object:
        client = self._get_client()
        try:
            str_args = [str(item) for item in keys_and_args]
            return await cast(Awaitable[object], client.eval(script, numkeys, *str_args))
        except (RedisError, OSError, TimeoutError) as exc:
            raise IngestionQueueError(f"Redis worker queue operation failed: {exc}") from exc

    async def dequeue(
        self,
        *,
        lease_seconds: float,
        now_epoch: float | None = None,
    ) -> QueuedJobLease | None:
        current = time.time() if now_epoch is None else now_epoch
        expires_epoch = current + lease_seconds
        lease_id = f"{self._worker_id}:{uuid4().hex}"
        raw = await self._eval_lua(
            _DEQUEUE_WITH_LEASE_LUA,
            3,
            self._queue_key,
            self._processing_hash_key,
            self._processing_zset_key,
            lease_id,
            repr(expires_epoch),
        )
        if raw is None:
            return None
        raw_str = (
            raw
            if isinstance(raw, str)
            else raw.decode("utf-8")
            if isinstance(raw, bytes)
            else str(raw)
        )
        try:
            message = RagIngestQueueMessage.model_validate_json(raw_str)
        except ValidationError as exc:
            _logger.warning(
                "Moving malformed queue payload out of processing into DLQ: %s",
                redact_credentials(type(exc).__name__),
                extra={"stage": "worker_queue", "worker_id": self._worker_id, "result": "error"},
            )
            malformed_envelope = json.dumps(
                {
                    "errorCode": "CONTRACT_VALIDATION_ERROR",
                    "errorMessage": redact_credentials(str(exc))[:2000],
                    "rawPayload": redact_credentials(raw_str)[:2000],
                    "failedAt": datetime.now(tz=UTC).isoformat(),
                    "workerId": self._worker_id,
                },
                ensure_ascii=False,
            )
            await self._eval_lua(
                _MOVE_TO_DLQ_LUA,
                3,
                self._processing_hash_key,
                self._processing_zset_key,
                self._dlq_key,
                lease_id,
                malformed_envelope,
            )
            return None

        leased_at = datetime.fromtimestamp(current, tz=UTC)
        expires_at = leased_at + timedelta(seconds=lease_seconds)
        return QueuedJobLease(
            lease_id=lease_id,
            message=message,
            raw_payload=raw_str,
            leased_at=leased_at,
            expires_at=expires_at,
        )

    async def renew_lease(
        self,
        lease: QueuedJobLease,
        *,
        lease_seconds: float,
        now_epoch: float | None = None,
    ) -> bool:
        current = time.time() if now_epoch is None else now_epoch
        expires_epoch = current + lease_seconds
        res = await self._eval_lua(
            _RENEW_LEASE_LUA,
            2,
            self._processing_hash_key,
            self._processing_zset_key,
            lease.lease_id,
            repr(expires_epoch),
        )
        return int(cast(int | str, res)) == 1

    async def ack(self, lease: QueuedJobLease) -> bool:
        res = await self._eval_lua(
            _ACK_LEASE_LUA,
            2,
            self._processing_hash_key,
            self._processing_zset_key,
            lease.lease_id,
        )
        return int(cast(int | str, res)) == 1

    async def schedule_retry(
        self,
        lease: QueuedJobLease,
        retry_message: RagIngestQueueMessage,
        *,
        run_at_epoch: float,
    ) -> bool:
        res = await self._eval_lua(
            _SCHEDULE_RETRY_LUA,
            3,
            self._processing_hash_key,
            self._processing_zset_key,
            self._retry_zset_key,
            lease.lease_id,
            retry_message.model_dump_json(by_alias=True),
            repr(run_at_epoch),
        )
        return int(cast(int | str, res)) == 1

    async def move_to_dlq(
        self,
        lease: QueuedJobLease,
        entry: DeadLetterQueueEntry,
    ) -> bool:
        res = await self._eval_lua(
            _MOVE_TO_DLQ_LUA,
            3,
            self._processing_hash_key,
            self._processing_zset_key,
            self._dlq_key,
            lease.lease_id,
            entry.model_dump_json(by_alias=True),
        )
        return int(cast(int | str, res)) == 1

    async def requeue_on_shutdown(
        self,
        lease: QueuedJobLease,
        message: RagIngestQueueMessage | None = None,
    ) -> bool:
        payload = message.model_dump_json(by_alias=True) if message is not None else ""
        res = await self._eval_lua(
            _REQUEUE_ON_SHUTDOWN_LUA,
            3,
            self._processing_hash_key,
            self._processing_zset_key,
            self._queue_key,
            lease.lease_id,
            payload,
        )
        return int(cast(int | str, res)) == 1

    async def promote_due_retries(
        self,
        *,
        now_epoch: float | None = None,
        limit: int = 50,
    ) -> int:
        current = time.time() if now_epoch is None else now_epoch
        res = await self._eval_lua(
            _PROMOTE_DUE_RETRIES_LUA,
            2,
            self._retry_zset_key,
            self._queue_key,
            repr(current),
            limit,
        )
        return int(cast(int | str, res))

    async def reclaim_stale_leases(
        self,
        *,
        now_epoch: float | None = None,
        limit: int = 50,
    ) -> list[RagIngestQueueMessage]:
        current = time.time() if now_epoch is None else now_epoch
        raw_items = await self._eval_lua(
            _RECLAIM_STALE_LEASES_LUA,
            3,
            self._processing_hash_key,
            self._processing_zset_key,
            self._queue_key,
            repr(current),
            limit,
        )
        reclaimed: list[RagIngestQueueMessage] = []
        if isinstance(raw_items, list):
            for raw in raw_items:
                text = (
                    raw
                    if isinstance(raw, str)
                    else raw.decode("utf-8")
                    if isinstance(raw, bytes)
                    else str(raw)
                )
                try:
                    reclaimed.append(RagIngestQueueMessage.model_validate_json(text))
                except ValidationError:
                    continue
        return reclaimed

    async def queue_length(self) -> int:
        client = self._get_client()
        try:
            return int(await cast(Awaitable[int], client.llen(self._queue_key)))
        except (RedisError, OSError, TimeoutError) as exc:
            raise IngestionQueueError(f"Failed to read Redis queue length: {exc}") from exc

    async def processing_length(self) -> int:
        client = self._get_client()
        try:
            return int(await cast(Awaitable[int], client.hlen(self._processing_hash_key)))
        except (RedisError, OSError, TimeoutError) as exc:
            raise IngestionQueueError(f"Failed to read Redis processing count: {exc}") from exc

    async def retry_length(self) -> int:
        client = self._get_client()
        try:
            return int(await cast(Awaitable[int], client.zcard(self._retry_zset_key)))
        except (RedisError, OSError, TimeoutError) as exc:
            raise IngestionQueueError(f"Failed to read Redis retry count: {exc}") from exc

    async def dead_letter_length(self) -> int:
        client = self._get_client()
        try:
            return int(await cast(Awaitable[int], client.llen(self._dlq_key)))
        except (RedisError, OSError, TimeoutError) as exc:
            raise IngestionQueueError(f"Failed to read Redis DLQ length: {exc}") from exc

    async def list_dead_letters(self, limit: int = 100) -> list[DeadLetterQueueEntry]:
        client = self._get_client()
        stop_idx = max(0, limit - 1)
        try:
            items = await cast(Awaitable[list[str]], client.lrange(self._dlq_key, 0, stop_idx))
        except (RedisError, OSError, TimeoutError) as exc:
            raise IngestionQueueError(f"Failed to read Redis DLQ entries: {exc}") from exc
        entries: list[DeadLetterQueueEntry] = []
        for raw in items:
            try:
                entries.append(DeadLetterQueueEntry.model_validate_json(raw))
            except ValidationError:
                continue
        return entries

    async def aclose(self) -> None:
        if self._owns_client and self._client is not None:
            await self._client.aclose()
            self._client = None


class InMemoryWorkerQueue:
    """Thread/task-safe in-memory WorkerQueue matching Redis Lua atomicity for tests."""

    def __init__(
        self,
        *,
        queue_key: str = "orvia:rag:ingest:queue",
        dlq_key: str = "orvia:rag:ingest:dlq",
        worker_id: str = "worker-test",
    ) -> None:
        self._queue_key = queue_key
        self._dlq_key = dlq_key
        self._worker_id = worker_id
        self._lock = threading.Lock()
        self._enqueued_job_ids: set[str] = set()
        self._ready: deque[str] = deque()
        self._processing_items: dict[str, str] = {}
        self._processing_deadlines: dict[str, float] = {}
        self._retry_items: list[tuple[float, str]] = []
        self._dlq_entries: deque[DeadLetterQueueEntry] = deque()

    @property
    def queue_key(self) -> str:
        return self._queue_key

    @property
    def dlq_key(self) -> str:
        return self._dlq_key

    async def enqueue(self, message: RagIngestQueueMessage) -> bool:
        """Match IngestionQueue.enqueue semantics so trigger and worker can share one instance."""
        with self._lock:
            if message.job_id in self._enqueued_job_ids:
                return False
            self._enqueued_job_ids.add(message.job_id)
            self._ready.append(message.model_dump_json(by_alias=True))
            return True

    async def push_raw(self, message: RagIngestQueueMessage) -> None:
        """Force-push a queue message (e.g., to test duplicate delivery handling)."""
        with self._lock:
            self._ready.append(message.model_dump_json(by_alias=True))

    async def dequeue(
        self,
        *,
        lease_seconds: float,
        now_epoch: float | None = None,
    ) -> QueuedJobLease | None:
        current = time.time() if now_epoch is None else now_epoch
        with self._lock:
            if not self._ready:
                return None
            raw = self._ready.popleft()
            lease_id = f"{self._worker_id}:{uuid4().hex}"
            self._processing_items[lease_id] = raw
            self._processing_deadlines[lease_id] = current + lease_seconds
        message = RagIngestQueueMessage.model_validate_json(raw)
        leased_at = datetime.fromtimestamp(current, tz=UTC)
        return QueuedJobLease(
            lease_id=lease_id,
            message=message,
            raw_payload=raw,
            leased_at=leased_at,
            expires_at=leased_at + timedelta(seconds=lease_seconds),
        )

    async def renew_lease(
        self,
        lease: QueuedJobLease,
        *,
        lease_seconds: float,
        now_epoch: float | None = None,
    ) -> bool:
        current = time.time() if now_epoch is None else now_epoch
        with self._lock:
            if lease.lease_id not in self._processing_items:
                return False
            self._processing_deadlines[lease.lease_id] = current + lease_seconds
            return True

    async def ack(self, lease: QueuedJobLease) -> bool:
        with self._lock:
            removed = self._processing_items.pop(lease.lease_id, None)
            self._processing_deadlines.pop(lease.lease_id, None)
            return removed is not None

    async def schedule_retry(
        self,
        lease: QueuedJobLease,
        retry_message: RagIngestQueueMessage,
        *,
        run_at_epoch: float,
    ) -> bool:
        with self._lock:
            removed = self._processing_items.pop(lease.lease_id, None)
            self._processing_deadlines.pop(lease.lease_id, None)
            if removed is None:
                return False
            self._retry_items.append((run_at_epoch, retry_message.model_dump_json(by_alias=True)))
            self._retry_items.sort(key=lambda item: item[0])
            return True

    async def move_to_dlq(
        self,
        lease: QueuedJobLease,
        entry: DeadLetterQueueEntry,
    ) -> bool:
        with self._lock:
            removed = self._processing_items.pop(lease.lease_id, None)
            self._processing_deadlines.pop(lease.lease_id, None)
            if removed is None:
                return False
            self._dlq_entries.append(entry)
            return True

    async def requeue_on_shutdown(
        self,
        lease: QueuedJobLease,
        message: RagIngestQueueMessage | None = None,
    ) -> bool:
        with self._lock:
            existing = self._processing_items.pop(lease.lease_id, None)
            self._processing_deadlines.pop(lease.lease_id, None)
            if existing is None:
                return False
            raw = message.model_dump_json(by_alias=True) if message is not None else existing
            self._ready.appendleft(raw)
            return True

    async def promote_due_retries(
        self,
        *,
        now_epoch: float | None = None,
        limit: int = 50,
    ) -> int:
        current = time.time() if now_epoch is None else now_epoch
        with self._lock:
            due: list[tuple[float, str]] = []
            remaining: list[tuple[float, str]] = []
            for score, payload in self._retry_items:
                if score <= current and len(due) < limit:
                    due.append((score, payload))
                else:
                    remaining.append((score, payload))
            self._retry_items = remaining
            for _, payload in due:
                self._ready.append(payload)
            return len(due)

    async def reclaim_stale_leases(
        self,
        *,
        now_epoch: float | None = None,
        limit: int = 50,
    ) -> list[RagIngestQueueMessage]:
        current = time.time() if now_epoch is None else now_epoch
        reclaimed: list[RagIngestQueueMessage] = []
        with self._lock:
            expired_ids = [
                lid
                for lid, deadline in sorted(self._processing_deadlines.items(), key=lambda x: x[1])
                if deadline <= current
            ][:limit]
            for lid in expired_ids:
                self._processing_deadlines.pop(lid, None)
                payload = self._processing_items.pop(lid, None)
                if payload is not None:
                    self._ready.append(payload)
                    reclaimed.append(RagIngestQueueMessage.model_validate_json(payload))
        return reclaimed

    async def queue_length(self) -> int:
        with self._lock:
            return len(self._ready)

    async def processing_length(self) -> int:
        with self._lock:
            return len(self._processing_items)

    async def retry_length(self) -> int:
        with self._lock:
            return len(self._retry_items)

    async def dead_letter_length(self) -> int:
        with self._lock:
            return len(self._dlq_entries)

    async def list_dead_letters(self, limit: int = 100) -> list[DeadLetterQueueEntry]:
        with self._lock:
            return list(self._dlq_entries)[: max(0, limit)]

    def snapshot_dead_letters(self) -> list[DeadLetterQueueEntry]:
        """Inspect DLQ envelopes in FIFO order (test helper)."""
        return list(self._dlq_entries)

    def snapshot_retry_entries(self) -> list[tuple[float, RagIngestQueueMessage]]:
        """Inspect delayed retry entries sorted by run_at_epoch (test helper)."""
        return [
            (ts, RagIngestQueueMessage.model_validate_json(raw)) for ts, raw in self._retry_items
        ]

    async def aclose(self) -> None:
        return None
