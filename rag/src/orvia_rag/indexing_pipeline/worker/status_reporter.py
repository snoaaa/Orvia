"""Ordered, outage-resilient indexing status callback reporter (#234, spec §3.1)."""

from __future__ import annotations

import asyncio
import contextlib
import random
from collections.abc import AsyncIterator, Callable, Mapping
from datetime import UTC, datetime, timedelta

from sqlalchemy.exc import SQLAlchemyError

from orvia_rag.contracts import (
    SUPPORTED_CONTRACT_VERSION,
    DocumentProcessingStatus,
    RagVersionStatusCallback,
)
from orvia_rag.core.backend_client import (
    BackendCallbackClient,
    BackendCallbackConfigError,
    BackendCallbackError,
)
from orvia_rag.core.config import RagSettings
from orvia_rag.indexing_pipeline.trigger.queue import RagIngestQueueMessage
from orvia_rag.indexing_pipeline.worker.models import (
    StageExecutionContext,
    compute_retry_delay_seconds,
)
from orvia_rag.stores.relational_store import RagStatusCallbackOutbox, RelationalStoreRepository
from orvia_rag.support.observability import (
    bind_request_id,
    get_logger,
    redact_credentials,
    sanitize_request_id,
    sanitize_status_error_reason,
)

_logger = get_logger("orvia_rag.worker.status_reporter")

STAGE_TO_BACKEND_STATUS: Mapping[str, DocumentProcessingStatus] = {
    "parse_ocr": "ocr",
    "chunking": "segmentation",
    "chunk_embedding": "indexing",
}

_STATUS_RANK: Mapping[str, int] = {
    "pending": 0,
    "ocr": 1,
    "segmentation": 2,
    "indexing": 3,
    "available": 4,
    "error": 5,
}

_STATUS_ACTIONS = frozenset({"index", "reindex"})
_PERMANENT_CLIENT_ERROR_CODES = frozenset({400, 404, 409, 422})
_AUTH_ERROR_CODES = frozenset({401, 403})


def compute_cumulative_duration_ms(
    stage_timings_ms: Mapping[str, float],
    *,
    fallback_elapsed_ms: float | None = None,
) -> float:
    """Compute cumulative non-negative duration_ms from recorded stage timings."""
    total = sum(max(0.0, float(value)) for value in stage_timings_ms.values())
    if total <= 0.0 and fallback_elapsed_ms is not None:
        total = max(0.0, float(fallback_elapsed_ms))
    return round(total, 2)


class _JobLockPool:
    """Per-job asyncio.Lock manager preventing out-of-order concurrent callback sends."""

    def __init__(self) -> None:
        self._locks: dict[str, tuple[asyncio.Lock, int]] = {}

    @contextlib.asynccontextmanager
    async def lock(self, job_id: str) -> AsyncIterator[None]:
        entry = self._locks.get(job_id)
        if entry is None:
            lock_obj = asyncio.Lock()
            count = 1
        else:
            lock_obj, count = entry[0], entry[1] + 1
        self._locks[job_id] = (lock_obj, count)
        try:
            async with lock_obj:
                yield
        finally:
            cur_lock, cur_count = self._locks[job_id]
            if cur_count <= 1:
                self._locks.pop(job_id, None)
            else:
                self._locks[job_id] = (cur_lock, cur_count - 1)


class IndexingStatusReporter:
    """Reliably delivers ordered document version status callbacks to the backend (#234)."""

    def __init__(
        self,
        *,
        settings: RagSettings,
        repository: RelationalStoreRepository,
        backend_client: BackendCallbackClient,
        rng_fn: Callable[[], float] | None = None,
        clock_fn: Callable[[], datetime] | None = None,
    ) -> None:
        self._settings = settings
        self._repository = repository
        self._client = backend_client
        self._rng_fn = rng_fn or random.random
        self._clock_fn = clock_fn or (lambda: datetime.now(tz=UTC))
        self._job_locks = _JobLockPool()

        self.callbacks_delivered = 0
        self.callbacks_retried = 0
        self.callbacks_failed = 0

    def now(self) -> datetime:
        """Return the reporter's configured current UTC timestamp."""
        return self._clock_fn()

    @classmethod
    def from_settings(
        cls,
        settings: RagSettings,
        *,
        repository: RelationalStoreRepository,
        backend_client: BackendCallbackClient | None = None,
    ) -> IndexingStatusReporter | None:
        """Build a reporter when backend callback credentials are configured; else None."""
        if backend_client is not None:
            return cls(
                settings=settings,
                repository=repository,
                backend_client=backend_client,
            )
        if not settings.backend_callback_url or settings.resolved_backend_callback_token() is None:
            return None
        try:
            client = BackendCallbackClient(settings)
        except BackendCallbackConfigError as exc:
            _logger.warning(
                "Backend status callback reporter misconfigured: %s",
                redact_credentials(str(exc)),
                extra={"stage": "backend_callback", "result": "error"},
            )
            raise
        return cls(settings=settings, repository=repository, backend_client=client)

    @staticmethod
    def supports_action(action: str) -> bool:
        """Return True when the ingestion action drives DocumentVersion status transitions."""
        return action in _STATUS_ACTIONS

    def _build_validated_payload(
        self,
        *,
        job_id: str,
        document_id: str,
        version_id: str,
        status: DocumentProcessingStatus,
        request_id: str | None,
        duration_ms: float | None = None,
        page_count: int | None = None,
        chunk_count: int | None = None,
        ocr_confidence: float | None = None,
        reason: str | None = None,
    ) -> dict[str, object]:
        req_id = sanitize_request_id(request_id)
        model = RagVersionStatusCallback(
            contract_version=SUPPORTED_CONTRACT_VERSION,
            request_id=req_id,
            job_id=job_id,
            document_id=document_id,
            version_id=version_id,
            status=status,
            duration_ms=round(max(0.0, duration_ms), 2) if duration_ms is not None else None,
            page_count=max(0, page_count) if page_count is not None else None,
            chunk_count=max(0, chunk_count) if chunk_count is not None else None,
            ocr_confidence=ocr_confidence,
            reason=reason,
        )
        return model.model_dump(mode="json", by_alias=True, exclude_none=True)

    def build_stage_payload(
        self,
        *,
        msg: RagIngestQueueMessage,
        ctx: StageExecutionContext,
        status: DocumentProcessingStatus,
    ) -> dict[str, object]:
        """Serialize a non-terminal stage callback payload with cumulative duration and counts."""
        duration_ms = compute_cumulative_duration_ms(ctx.stage_timings_ms)
        include_chunks = status in {"segmentation", "indexing"}
        return self._build_validated_payload(
            job_id=msg.job_id,
            document_id=msg.document_id,
            version_id=msg.version_id,
            status=status,
            request_id=ctx.request_id,
            duration_ms=duration_ms,
            page_count=ctx.page_count,
            chunk_count=ctx.chunk_count if include_chunks else None,
            ocr_confidence=ctx.ocr_confidence,
        )

    def prepare_terminal_success_payloads(
        self,
        *,
        msg: RagIngestQueueMessage,
        request_id: str,
        stage_timings_ms: Mapping[str, float],
        page_count: int,
        chunk_count: int,
        ocr_confidence: float | None,
        fallback_elapsed_ms: float | None = None,
    ) -> list[dict[str, object]]:
        """Build missing monotonic intermediate hops (if any) plus terminal 'available' payload."""
        if not self.supports_action(msg.action):
            return []

        highest_status = self._repository.get_highest_callback_status(msg.job_id) or "pending"
        highest_rank = _STATUS_RANK.get(highest_status, 0)
        if highest_rank >= _STATUS_RANK["available"]:
            return []

        duration_ms = compute_cumulative_duration_ms(
            stage_timings_ms,
            fallback_elapsed_ms=fallback_elapsed_ms,
        )
        payloads: list[dict[str, object]] = []
        if highest_rank < _STATUS_RANK["segmentation"]:
            payloads.append(
                self._build_validated_payload(
                    job_id=msg.job_id,
                    document_id=msg.document_id,
                    version_id=msg.version_id,
                    status="segmentation",
                    request_id=request_id,
                    duration_ms=duration_ms,
                    page_count=page_count,
                    chunk_count=chunk_count,
                    ocr_confidence=ocr_confidence,
                )
            )
        if highest_rank < _STATUS_RANK["indexing"]:
            payloads.append(
                self._build_validated_payload(
                    job_id=msg.job_id,
                    document_id=msg.document_id,
                    version_id=msg.version_id,
                    status="indexing",
                    request_id=request_id,
                    duration_ms=duration_ms,
                    page_count=page_count,
                    chunk_count=chunk_count,
                    ocr_confidence=ocr_confidence,
                )
            )
        payloads.append(
            self._build_validated_payload(
                job_id=msg.job_id,
                document_id=msg.document_id,
                version_id=msg.version_id,
                status="available",
                request_id=request_id,
                duration_ms=duration_ms,
                page_count=page_count,
                chunk_count=chunk_count,
                ocr_confidence=ocr_confidence,
            )
        )
        return payloads

    def prepare_terminal_error_payloads(
        self,
        *,
        msg: RagIngestQueueMessage,
        request_id: str,
        stage_timings_ms: Mapping[str, float],
        page_count: int,
        chunk_count: int,
        ocr_confidence: float | None,
        error_code: str | None,
        raw_error_message: str | None,
        fallback_elapsed_ms: float | None = None,
    ) -> list[dict[str, object]]:
        """Build a terminal 'error' callback with a short, redacted, path-safe reason."""
        if not self.supports_action(msg.action):
            return []

        duration_ms = compute_cumulative_duration_ms(
            stage_timings_ms,
            fallback_elapsed_ms=fallback_elapsed_ms,
        )
        safe_reason = sanitize_status_error_reason(
            raw_error_message,
            error_code=error_code,
        )
        return [
            self._build_validated_payload(
                job_id=msg.job_id,
                document_id=msg.document_id,
                version_id=msg.version_id,
                status="error",
                request_id=request_id,
                duration_ms=duration_ms,
                page_count=page_count,
                chunk_count=chunk_count,
                ocr_confidence=ocr_confidence,
                reason=safe_reason,
            )
        ]

    async def report_stage_completed(
        self,
        msg: RagIngestQueueMessage,
        ctx: StageExecutionContext,
        stage_name: str,
    ) -> None:
        """Persist and flush the mapped backend status immediately after a stage succeeds."""
        if not self.supports_action(msg.action):
            return
        mapped_status = STAGE_TO_BACKEND_STATUS.get(stage_name)
        if mapped_status is None:
            return

        payload = self.build_stage_payload(msg=msg, ctx=ctx, status=mapped_status)
        try:
            await asyncio.to_thread(
                self._repository.enqueue_status_callbacks,
                msg.job_id,
                [payload],
                request_id=ctx.request_id,
                now=self._clock_fn(),
            )
        except (SQLAlchemyError, OSError) as exc:
            _logger.warning(
                "Failed to persist outbox callback for job %s stage %s: %s",
                msg.job_id,
                stage_name,
                redact_credentials(type(exc).__name__),
                extra={
                    **ctx.log_extra(),
                    "request_id": ctx.request_id,
                    "stage": "backend_callback",
                    "result": "error",
                },
            )
            return
        await self.flush_job(msg.job_id)

    async def flush_job(self, job_id: str) -> int:
        """Deliver pending callbacks for job_id strictly in sequence_no order."""
        delivered_count = 0
        async with self._job_locks.lock(job_id):
            while True:
                now = self._clock_fn()
                item = await asyncio.to_thread(
                    self._repository.claim_next_pending_callback_for_job,
                    job_id,
                    now=now,
                )
                if item is None:
                    break
                delivered = await self._deliver_single(item)
                if not delivered:
                    break
                delivered_count += 1
        return delivered_count

    async def flush_due_callbacks(self, *, limit: int | None = None) -> int:
        """Deliver due head-of-line callbacks across jobs concurrently without HoL blocking."""
        batch_limit = limit or self._settings.backend_callback_batch_limit
        now = self._clock_fn()
        due_job_ids = await asyncio.to_thread(
            self._repository.list_job_ids_with_due_callbacks,
            limit=batch_limit,
            now=now,
        )
        if not due_job_ids:
            return 0
        sem = asyncio.Semaphore(8)

        async def _flush_bounded(jid: str) -> int:
            async with sem:
                return await self.flush_job(jid)

        counts = await asyncio.gather(*(_flush_bounded(jid) for jid in due_job_ids))
        return sum(counts)

    async def _deliver_single(self, item: RagStatusCallbackOutbox) -> bool:
        req_id = sanitize_request_id(item.request_id)
        next_attempt = item.attempt_count + 1
        with bind_request_id(req_id):
            try:
                response = await self._client.post_version_status(
                    item.version_id,
                    item.payload_json,
                    request_id=req_id,
                )
                await asyncio.to_thread(
                    self._repository.record_callback_delivery_result,
                    item.id,
                    delivered=True,
                    http_status=response.status_code,
                    now=self._clock_fn(),
                )
                self.callbacks_delivered += 1
                _logger.info(
                    "Delivered status callback '%s' (seq=%s) for job %s",
                    item.status,
                    item.sequence_no,
                    item.job_id,
                    extra={
                        "request_id": req_id,
                        "job_id": item.job_id,
                        "document_id": item.document_id,
                        "version_id": item.version_id,
                        "sequence_no": item.sequence_no,
                        "status": item.status,
                        "attempt": next_attempt,
                        "stage": "backend_callback",
                        "result": "ok",
                    },
                )
                return True
            except BackendCallbackConfigError as exc:
                safe_err = redact_credentials(str(exc))[:512]
                await asyncio.to_thread(
                    self._repository.record_callback_delivery_result,
                    item.id,
                    delivered=False,
                    permanent_failure=True,
                    error_message=safe_err,
                    now=self._clock_fn(),
                )
                self.callbacks_failed += 1
                return False
            except BackendCallbackError as exc:
                status_code = exc.status_code
                safe_err = redact_credentials(str(exc))[:512]
                is_permanent_4xx = (
                    status_code is not None
                    and 400 <= status_code < 500
                    and (
                        status_code in _PERMANENT_CLIENT_ERROR_CODES
                        or (
                            status_code in _AUTH_ERROR_CODES
                            and next_attempt >= self._settings.backend_callback_max_attempts
                        )
                        or status_code not in {408, 425, 429} | _AUTH_ERROR_CODES
                    )
                )
                if is_permanent_4xx:
                    await asyncio.to_thread(
                        self._repository.record_callback_delivery_result,
                        item.id,
                        delivered=False,
                        permanent_failure=True,
                        http_status=status_code,
                        error_message=safe_err,
                        now=self._clock_fn(),
                    )
                    self.callbacks_failed += 1
                    _logger.error(
                        "Permanent rejection (HTTP %s) for status callback '%s' job %s",
                        status_code,
                        item.status,
                        item.job_id,
                        extra={
                            "request_id": req_id,
                            "job_id": item.job_id,
                            "document_id": item.document_id,
                            "version_id": item.version_id,
                            "sequence_no": item.sequence_no,
                            "status": item.status,
                            "status_code": status_code,
                            "attempt": next_attempt,
                            "stage": "backend_callback",
                            "result": "failed",
                        },
                    )
                    return False

                delay_seconds = compute_retry_delay_seconds(
                    next_attempt,
                    base_delay_seconds=self._settings.backend_callback_retry_base_delay_seconds,
                    max_delay_seconds=self._settings.backend_callback_retry_max_delay_seconds,
                    jitter_ratio=self._settings.backend_callback_retry_jitter_ratio,
                    rng_fraction=self._rng_fn(),
                )
                retry_at = self._clock_fn() + timedelta(seconds=delay_seconds)
                await asyncio.to_thread(
                    self._repository.record_callback_delivery_result,
                    item.id,
                    delivered=False,
                    permanent_failure=False,
                    http_status=status_code,
                    error_message=safe_err,
                    next_retry_at=retry_at,
                    now=self._clock_fn(),
                )
                self.callbacks_retried += 1
                _logger.warning(
                    "Backend unreachable for status callback '%s' (seq=%s, job=%s); "
                    "retrying in %.2fs",
                    item.status,
                    item.sequence_no,
                    item.job_id,
                    delay_seconds,
                    extra={
                        "request_id": req_id,
                        "job_id": item.job_id,
                        "document_id": item.document_id,
                        "version_id": item.version_id,
                        "sequence_no": item.sequence_no,
                        "status": item.status,
                        "status_code": status_code,
                        "attempt": next_attempt,
                        "retry_delay_seconds": round(delay_seconds, 3),
                        "stage": "backend_callback",
                        "result": "failed",
                    },
                )
                return False
