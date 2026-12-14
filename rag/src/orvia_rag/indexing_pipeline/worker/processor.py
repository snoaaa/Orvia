"""Concurrent async indexing job processor with leases, backoff retries, and DLQ (#226)."""

from __future__ import annotations

import asyncio
import contextlib
import random
import time
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime, timedelta

from sqlalchemy.exc import SQLAlchemyError

from orvia_rag.core.config import RagSettings
from orvia_rag.indexing_pipeline.trigger.queue import (
    IngestionQueueError,
    RagIngestQueueMessage,
)
from orvia_rag.indexing_pipeline.worker.executor import (
    DefaultIndexingJobExecutor,
    IndexingJobHandler,
)
from orvia_rag.indexing_pipeline.worker.models import (
    DeadLetterQueueEntry,
    JobCanceledError,
    JobExecutionResult,
    JobProcessingError,
    JobTimeoutError,
    PermanentJobError,
    QueuedJobLease,
    StageExecutionContext,
    compute_job_timeout_seconds,
    compute_retry_delay_seconds,
)
from orvia_rag.indexing_pipeline.worker.queue import WorkerQueue
from orvia_rag.indexing_pipeline.worker.status_reporter import IndexingStatusReporter
from orvia_rag.stores.relational_store import RagIndexingJob, RelationalStoreRepository
from orvia_rag.support.observability import (
    bind_request_id,
    get_logger,
    redact_credentials,
    sanitize_request_id,
)

_logger = get_logger("orvia_rag.worker.processor")


class IndexingJobProcessor:
    """Consumes queued indexing jobs concurrently with dynamic timeouts, retries, and DLQ."""

    def __init__(
        self,
        *,
        settings: RagSettings,
        repository: RelationalStoreRepository,
        queue: WorkerQueue,
        handler: IndexingJobHandler | None = None,
        status_reporter: IndexingStatusReporter | None = None,
        on_job_terminal: Callable[[RagIngestQueueMessage], Awaitable[None]] | None = None,
    ) -> None:
        self._settings = settings
        self._repository = repository
        self._queue = queue
        self._handler: IndexingJobHandler = handler or DefaultIndexingJobExecutor()
        self._status_reporter = (
            status_reporter
            if status_reporter is not None
            else IndexingStatusReporter.from_settings(settings, repository=repository)
        )
        self._on_job_terminal = on_job_terminal
        self._semaphore = asyncio.Semaphore(settings.worker_concurrency)
        self._active_tasks: set[asyncio.Task[None]] = set()
        self._callback_task: asyncio.Task[None] | None = None
        self._force_cancel_event = asyncio.Event()

        # Observable runtime counters.
        self.jobs_claimed = 0
        self.jobs_completed = 0
        self.jobs_retried = 0
        self.jobs_dlq = 0
        self.jobs_skipped_terminal = 0
        self.jobs_canceled = 0
        self.jobs_requeued_on_shutdown = 0
        self.leases_reclaimed = 0
        self.retries_promoted = 0

    @property
    def status_reporter(self) -> IndexingStatusReporter | None:
        return self._status_reporter

    @property
    def active_jobs(self) -> int:
        return len(self._active_tasks)

    async def run_maintenance(
        self,
        *,
        now_epoch: float | None = None,
        flush_callbacks: bool = True,
    ) -> tuple[int, int]:
        """Reclaim crashed worker leases and promote due backoff retries atomically."""
        reclaimed = await self._queue.reclaim_stale_leases(now_epoch=now_epoch)
        if reclaimed:
            self.leases_reclaimed += len(reclaimed)
            for item in reclaimed:
                req_id = sanitize_request_id(item.request_id)
                with bind_request_id(req_id):
                    _logger.warning(
                        "Reclaimed stalled indexing job lease %s for recovery",
                        item.job_id,
                        extra={
                            "request_id": req_id,
                            "stage": "worker_reclaim",
                            "worker_id": self._settings.worker_id,
                            "job_id": item.job_id,
                            "document_id": item.document_id,
                            "version_id": item.version_id,
                            "result": "ok",
                        },
                    )
        promoted = await self._queue.promote_due_retries(now_epoch=now_epoch)
        if promoted > 0:
            self.retries_promoted += promoted
        if flush_callbacks and self._status_reporter is not None:
            with contextlib.suppress(SQLAlchemyError, OSError):
                await self._status_reporter.flush_due_callbacks()
        return len(reclaimed), promoted

    async def _flush_callbacks_safely(self) -> None:
        if self._status_reporter is None:
            return
        with contextlib.suppress(SQLAlchemyError, OSError, asyncio.CancelledError):
            await self._status_reporter.flush_due_callbacks()

    def _schedule_callback_flush(self) -> None:
        if self._status_reporter is None:
            return
        if self._callback_task is not None and not self._callback_task.done():
            return
        self._callback_task = asyncio.create_task(self._flush_callbacks_safely())

    def _spawn_lease_task(self, lease: QueuedJobLease) -> asyncio.Task[None]:
        task = asyncio.create_task(self._execute_with_slot(lease))
        self._active_tasks.add(task)
        task.add_done_callback(self._active_tasks.discard)
        return task

    async def _execute_with_slot(self, lease: QueuedJobLease) -> None:
        try:
            await self._run_leased_job(lease)
        except Exception as exc:
            req_id = sanitize_request_id(lease.message.request_id)
            with bind_request_id(req_id):
                _logger.warning(
                    "Unhandled error executing job %s (%s)",
                    lease.message.job_id,
                    redact_credentials(type(exc).__name__),
                    extra={
                        "request_id": req_id,
                        "stage": "worker_job",
                        "worker_id": self._settings.worker_id,
                        "job_id": lease.message.job_id,
                        "result": "error",
                    },
                )
        finally:
            self._semaphore.release()

    async def process_one_cycle(self, *, flush_callbacks: bool = True) -> int:
        """Run maintenance and dispatch up to free concurrency slots; return dispatched count."""
        await self.run_maintenance(flush_callbacks=flush_callbacks)
        dispatched = 0
        while not self._force_cancel_event.is_set():
            if len(self._active_tasks) >= self._settings.worker_concurrency:
                break
            await self._semaphore.acquire()
            try:
                lease = await self._queue.dequeue(
                    lease_seconds=self._settings.worker_lease_timeout_seconds
                )
            except Exception:
                self._semaphore.release()
                raise
            if lease is None:
                self._semaphore.release()
                break
            self._spawn_lease_task(lease)
            dispatched += 1
        return dispatched

    async def drain_active_jobs(self, *, timeout_seconds: float | None = None) -> int:
        """Wait up to grace timeout for active jobs, cleanly requeuing any remaining ones."""
        drained = 0
        if self._active_tasks:
            grace = (
                self._settings.worker_shutdown_grace_seconds
                if timeout_seconds is None
                else max(0.0, timeout_seconds)
            )
            pending_snapshot = set(self._active_tasks)
            if grace > 0.0:
                _, still_pending = await asyncio.wait(pending_snapshot, timeout=grace)
            else:
                still_pending = pending_snapshot
            if still_pending:
                self._force_cancel_event.set()
                await asyncio.gather(*still_pending, return_exceptions=True)
                drained = len(still_pending)
        if self._callback_task is not None:
            if not self._callback_task.done():
                self._callback_task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await self._callback_task
            self._callback_task = None
        if self._status_reporter is not None:
            with contextlib.suppress(SQLAlchemyError, OSError):
                await self._status_reporter.flush_due_callbacks()
        return drained

    async def run_until_stopped(
        self,
        stop_event: asyncio.Event,
        *,
        ready_event: asyncio.Event | None = None,
        max_empty_polls: int | None = None,
    ) -> None:
        """Continuously process queued indexing jobs until stop_event or idle threshold."""
        self._force_cancel_event.clear()
        empty_polls = 0
        if ready_event is not None:
            ready_event.set()

        try:
            while not stop_event.is_set():
                try:
                    dispatched = await self.process_one_cycle(flush_callbacks=False)
                    self._schedule_callback_flush()
                except (IngestionQueueError, SQLAlchemyError, OSError) as exc:
                    _logger.warning(
                        "Worker queue/DB poll failed: %s",
                        redact_credentials(str(exc)),
                        extra={
                            "stage": "worker_poll",
                            "worker_id": self._settings.worker_id,
                            "result": "error",
                        },
                    )
                    dispatched = 0

                if dispatched > 0 or self._active_tasks:
                    empty_polls = 0
                else:
                    empty_polls += 1
                    if max_empty_polls is not None and empty_polls >= max_empty_polls:
                        break

                if dispatched > 0 and len(self._active_tasks) < self._settings.worker_concurrency:
                    # Drain queued bursts without extra sleep while slots remain.
                    await asyncio.sleep(0)
                    continue

                with contextlib.suppress(TimeoutError):
                    await asyncio.wait_for(
                        stop_event.wait(),
                        timeout=self._settings.worker_queue_poll_seconds,
                    )
        finally:
            await self.drain_active_jobs()

    async def _is_job_canceled(self, job_id: str) -> bool:
        """Check Redis cancel marker with DB fallback (RAGFlow defaultCancelCheck parity)."""
        try:
            if await self._queue.is_job_canceled(job_id):
                return True
        except IngestionQueueError:
            pass
        try:
            return await asyncio.to_thread(self._repository.is_job_canceled, job_id)
        except (SQLAlchemyError, OSError):
            return False

    async def _renew_lease_loop(
        self,
        lease: QueuedJobLease,
        *,
        job_id: str,
        claimed_attempt: int,
        lease_stolen: asyncio.Event,
        job_canceled: asyncio.Event,
    ) -> None:
        interval = self._settings.worker_lease_renew_interval_seconds
        while (
            not lease_stolen.is_set()
            and not job_canceled.is_set()
            and not self._force_cancel_event.is_set()
        ):
            await asyncio.sleep(interval)
            if self._force_cancel_event.is_set():
                break
            if await self._is_job_canceled(job_id):
                job_canceled.set()
                break
            try:
                q_ok = await self._queue.renew_lease(
                    lease,
                    lease_seconds=self._settings.worker_lease_timeout_seconds,
                )
                db_ok = await asyncio.to_thread(
                    self._repository.touch_job_heartbeat,
                    job_id,
                    worker_id=self._settings.worker_id,
                    expected_attempt=claimed_attempt,
                )
                if not q_ok or not db_ok:
                    if await self._is_job_canceled(job_id):
                        job_canceled.set()
                    else:
                        lease_stolen.set()
                    break
            except (IngestionQueueError, SQLAlchemyError, OSError):
                # Transient renewal failures only abort if the lease itself expires.
                continue

    async def _run_handler_supervised(
        self,
        *,
        lease: QueuedJobLease,
        attempt_msg: RagIngestQueueMessage,
        ctx: StageExecutionContext,
        initial_timeout: float,
        claimed_attempt: int,
    ) -> tuple[JobExecutionResult | None, Exception | None, bool, bool, bool]:
        """Run handler with dynamic page-scaled deadline, heartbeat renewal, and cancellation.

        Returns `(result, failure_exc, shutdown_interrupted, lease_lost, canceled_midflight)`.
        """
        started_monotonic = time.monotonic()
        deadline_monotonic = started_monotonic + initial_timeout
        deadline_changed = asyncio.Event()
        lease_stolen = asyncio.Event()
        job_canceled = asyncio.Event()

        def _on_page_count_update(new_pages: int) -> float:
            nonlocal deadline_monotonic
            recomputed = compute_job_timeout_seconds(
                new_pages,
                base_seconds=self._settings.worker_job_base_timeout_seconds,
                per_page_seconds=self._settings.worker_job_per_page_timeout_seconds,
                max_seconds=self._settings.worker_job_max_timeout_seconds,
            )
            deadline_monotonic = max(deadline_monotonic, started_monotonic + recomputed)
            deadline_changed.set()
            return recomputed

        # Wire deadline extension hook cleanly into context before execution starts.
        ctx._on_page_count_update = _on_page_count_update

        renew_task = asyncio.create_task(
            self._renew_lease_loop(
                lease,
                job_id=attempt_msg.job_id,
                claimed_attempt=claimed_attempt,
                lease_stolen=lease_stolen,
                job_canceled=job_canceled,
            )
        )
        exec_task = asyncio.create_task(self._handler.execute(attempt_msg, ctx))
        force_waiter = asyncio.create_task(self._force_cancel_event.wait())
        stolen_waiter = asyncio.create_task(lease_stolen.wait())
        canceled_waiter = asyncio.create_task(job_canceled.wait())

        timed_out_seconds: float | None = None
        shutdown_interrupted = False
        lease_lost = False
        canceled_midflight = False

        try:
            while not exec_task.done():
                if self._force_cancel_event.is_set():
                    shutdown_interrupted = True
                    exec_task.cancel()
                    break
                if job_canceled.is_set():
                    canceled_midflight = True
                    exec_task.cancel()
                    break
                if lease_stolen.is_set():
                    lease_lost = True
                    exec_task.cancel()
                    break
                remaining = deadline_monotonic - time.monotonic()
                if remaining <= 0:
                    timed_out_seconds = deadline_monotonic - started_monotonic
                    exec_task.cancel()
                    break

                deadline_changed.clear()
                sleep_waiter = asyncio.create_task(asyncio.sleep(remaining))
                change_waiter = asyncio.create_task(deadline_changed.wait())
                try:
                    await asyncio.wait(
                        {
                            exec_task,
                            force_waiter,
                            stolen_waiter,
                            canceled_waiter,
                            sleep_waiter,
                            change_waiter,
                        },
                        return_when=asyncio.FIRST_COMPLETED,
                    )
                finally:
                    for waiter in (sleep_waiter, change_waiter):
                        if not waiter.done():
                            waiter.cancel()
                    await asyncio.gather(sleep_waiter, change_waiter, return_exceptions=True)

            if shutdown_interrupted:
                with contextlib.suppress(asyncio.CancelledError, Exception):
                    await exec_task
                return None, None, True, False, False
            if canceled_midflight:
                with contextlib.suppress(asyncio.CancelledError, Exception):
                    await exec_task
                return None, None, False, False, True
            if lease_lost:
                with contextlib.suppress(asyncio.CancelledError, Exception):
                    await exec_task
                return None, None, False, True, False
            if timed_out_seconds is not None:
                with contextlib.suppress(asyncio.CancelledError, Exception):
                    await exec_task
                return (
                    None,
                    JobTimeoutError(timed_out_seconds, ctx.page_count),
                    False,
                    False,
                    False,
                )

            try:
                return exec_task.result(), None, False, False, False
            except asyncio.CancelledError:
                return None, None, True, False, False
            except Exception as exc:
                return None, exc, False, False, False
        finally:
            for bg in (force_waiter, stolen_waiter, canceled_waiter, renew_task):
                if not bg.done():
                    bg.cancel()
            await asyncio.gather(
                force_waiter,
                stolen_waiter,
                canceled_waiter,
                renew_task,
                return_exceptions=True,
            )

    async def _run_leased_job(self, lease: QueuedJobLease) -> None:
        msg = lease.message
        req_id = sanitize_request_id(msg.request_id)
        stale_before = datetime.now(tz=UTC) - timedelta(
            seconds=self._settings.worker_lease_timeout_seconds
        )

        with bind_request_id(req_id):
            if await self._is_job_canceled(msg.job_id):
                with contextlib.suppress(SQLAlchemyError, OSError):
                    await asyncio.to_thread(self._repository.cancel_job_if_active, msg.job_id)
                await self._queue.ack(lease)
                self.jobs_canceled += 1
                _logger.info(
                    "Skipped already canceled indexing job %s",
                    msg.job_id,
                    extra={
                        "request_id": req_id,
                        "worker_id": self._settings.worker_id,
                        "job_id": msg.job_id,
                        "document_id": msg.document_id,
                        "version_id": msg.version_id,
                        "stage": "worker_cancel",
                        "result": "ok",
                    },
                )
                return

            try:
                job, outcome = await asyncio.to_thread(
                    self._repository.try_claim_indexing_job,
                    msg.job_id,
                    worker_id=self._settings.worker_id,
                    stale_before=stale_before,
                )
            except (SQLAlchemyError, OSError) as exc:
                delay = min(5.0, max(0.05, self._settings.worker_retry_base_delay_seconds))
                _logger.warning(
                    "Relational store error claiming job %s (%s); deferring retry",
                    msg.job_id,
                    redact_credentials(type(exc).__name__),
                    extra={
                        "request_id": req_id,
                        "stage": "worker_claim",
                        "worker_id": self._settings.worker_id,
                        "job_id": msg.job_id,
                        "result": "error",
                    },
                )
                with contextlib.suppress(IngestionQueueError):
                    await self._queue.schedule_retry(lease, msg, run_at_epoch=time.time() + delay)
                return

            if outcome in {"not_found", "terminal"}:
                if job is not None and job.status == "canceled":
                    self.jobs_canceled += 1
                else:
                    self.jobs_skipped_terminal += 1
                await self._queue.ack(lease)
                return

            if outcome == "active_elsewhere":
                delay = min(5.0, max(0.05, self._settings.worker_lease_timeout_seconds * 0.25))
                await self._queue.schedule_retry(
                    lease,
                    msg,
                    run_at_epoch=time.time() + delay,
                )
                return

            if outcome == "exhausted":
                assert job is not None
                await self._route_exhausted_claim_to_dlq(lease, msg, job)
                return

            assert job is not None and outcome == "claimed"
            self.jobs_claimed += 1
            claimed_attempt = job.attempt_count
            attempt_msg = msg.model_copy(update={"attempt": claimed_attempt})

            initial_pages = (
                msg.page_count_hint
                if msg.page_count_hint is not None
                else (job.page_count if job.page_count > 0 else 0)
            )
            initial_timeout = compute_job_timeout_seconds(
                initial_pages if initial_pages > 0 else None,
                base_seconds=self._settings.worker_job_base_timeout_seconds,
                per_page_seconds=self._settings.worker_job_per_page_timeout_seconds,
                max_seconds=self._settings.worker_job_max_timeout_seconds,
            )

            async def _on_progress(
                stage_timings_ms: dict[str, float],
                page_count: int | None,
                chunk_count: int | None,
                ocr_confidence: float | None,
            ) -> bool:
                try:
                    return await asyncio.to_thread(
                        self._repository.record_job_progress,
                        msg.job_id,
                        worker_id=self._settings.worker_id,
                        expected_attempt=claimed_attempt,
                        stage_timings_ms=stage_timings_ms,
                        page_count=page_count,
                        chunk_count=chunk_count,
                        ocr_confidence=ocr_confidence,
                    )
                except (SQLAlchemyError, OSError):
                    return False

            async def _check_canceled(target_job_id: str = msg.job_id) -> bool:
                return await self._is_job_canceled(target_job_id)

            async def _on_stage_complete(stage_name: str) -> None:
                if self._status_reporter is not None:
                    await self._status_reporter.report_stage_completed(attempt_msg, ctx, stage_name)

            started_monotonic = time.monotonic()
            ctx = StageExecutionContext(
                job_id=msg.job_id,
                request_id=req_id,
                worker_id=self._settings.worker_id,
                attempt=claimed_attempt,
                max_attempts=job.max_attempts,
                document_id=msg.document_id,
                version_id=msg.version_id,
                initial_page_count=initial_pages,
                language_hint=msg.language_hint,
                initial_stage_timings_ms=dict(job.stage_timings_ms or {}),
                on_check_canceled=_check_canceled,
                on_progress=_on_progress,
                on_stage_complete=_on_stage_complete,
            )

            (
                result,
                failure_exc,
                shutdown_interrupted,
                lease_lost,
                canceled_midflight,
            ) = await self._run_handler_supervised(
                lease=lease,
                attempt_msg=attempt_msg,
                ctx=ctx,
                initial_timeout=initial_timeout,
                claimed_attempt=claimed_attempt,
            )

            if canceled_midflight or isinstance(failure_exc, JobCanceledError):
                await self._finalize_cancellation(
                    lease=lease,
                    msg=msg,
                    ctx=ctx,
                    claimed_attempt=claimed_attempt,
                )
                return

            if lease_lost:
                if await self._is_job_canceled(msg.job_id):
                    await self._finalize_cancellation(
                        lease=lease,
                        msg=msg,
                        ctx=ctx,
                        claimed_attempt=claimed_attempt,
                    )
                    return
                _logger.warning(
                    "Worker lost lease for job %s; deferring to replacement owner",
                    msg.job_id,
                    extra={
                        **ctx.log_extra(),
                        "request_id": req_id,
                        "stage": "worker_job",
                        "result": "warning",
                    },
                )
                return

            if shutdown_interrupted:
                await asyncio.to_thread(
                    self._repository.finish_job_attempt,
                    msg.job_id,
                    worker_id=self._settings.worker_id,
                    expected_attempt=claimed_attempt,
                    status="retrying",
                    stage_timings_ms=ctx.stage_timings_ms,
                    page_count=ctx.page_count,
                    chunk_count=ctx.chunk_count,
                    ocr_confidence=ctx.ocr_confidence,
                    error_code="WORKER_SHUTDOWN_INTERRUPTED",
                    error_message="Interrupted during graceful worker shutdown",
                    clear_worker_lease=True,
                    refund_attempt=True,
                )
                requeued = await self._queue.requeue_on_shutdown(lease, msg)
                if requeued:
                    self.jobs_requeued_on_shutdown += 1
                _logger.info(
                    "Interrupted job %s safely returned to queue during shutdown",
                    msg.job_id,
                    extra={
                        **ctx.log_extra(),
                        "request_id": req_id,
                        "stage": "worker_shutdown_requeue",
                        "result": "ok",
                    },
                )
                return

            if failure_exc is None:
                assert result is not None
                await self._finalize_success(
                    lease=lease,
                    msg=msg,
                    ctx=ctx,
                    claimed_attempt=claimed_attempt,
                    result=result,
                    elapsed_ms=max(0.0, (time.monotonic() - started_monotonic) * 1000),
                )
                return

            await self._finalize_failure(
                lease=lease,
                msg=msg,
                job=job,
                ctx=ctx,
                claimed_attempt=claimed_attempt,
                exc=failure_exc,
                elapsed_ms=max(0.0, (time.monotonic() - started_monotonic) * 1000),
            )

    async def _route_exhausted_claim_to_dlq(
        self,
        lease: QueuedJobLease,
        msg: RagIngestQueueMessage,
        job: RagIndexingJob,
    ) -> None:
        req_id = sanitize_request_id(msg.request_id)
        err_code = job.error_code or "MAX_ATTEMPTS_EXHAUSTED"
        err_msg = job.error_message or f"Job exhausted max_attempts ({job.max_attempts})"
        if msg.action in {"index", "reindex"}:
            await asyncio.to_thread(
                self._repository.mark_registry_error_if_inactive,
                version_id=msg.version_id,
                collection_id=msg.collection_id,
                error_code=err_code,
                error_message=err_msg,
            )
            if self._status_reporter is not None:
                cb_payloads = self._status_reporter.prepare_terminal_error_payloads(
                    msg=msg,
                    request_id=req_id,
                    stage_timings_ms=dict(job.stage_timings_ms or {}),
                    page_count=job.page_count,
                    chunk_count=job.chunk_count,
                    ocr_confidence=job.ocr_confidence,
                    error_code=err_code,
                    raw_error_message=err_msg,
                )
                if cb_payloads:
                    await asyncio.to_thread(
                        self._repository.enqueue_status_callbacks,
                        msg.job_id,
                        cb_payloads,
                        request_id=req_id,
                    )
        entry = DeadLetterQueueEntry(
            job_id=msg.job_id,
            idempotency_key=msg.idempotency_key,
            request_id=req_id,
            worker_id=self._settings.worker_id,
            attempt_count=job.attempt_count,
            max_attempts=job.max_attempts,
            error_code=err_code[:64],
            error_message=redact_credentials(err_msg)[:2000],
            stage_timings_ms=dict(job.stage_timings_ms or {}),
            failed_at=datetime.now(tz=UTC),
            original_message=msg,
        )
        moved = await self._queue.move_to_dlq(lease, entry)
        if moved:
            self.jobs_dlq += 1
        if self._status_reporter is not None and msg.action in {"index", "reindex"}:
            await self._status_reporter.flush_job(msg.job_id)
        _logger.warning(
            "Job %s exhausted max attempts (%s/%s); routed to dead-letter queue",
            msg.job_id,
            job.attempt_count,
            job.max_attempts,
            extra={
                "request_id": req_id,
                "worker_id": self._settings.worker_id,
                "job_id": msg.job_id,
                "document_id": msg.document_id,
                "version_id": msg.version_id,
                "attempt": job.attempt_count,
                "error_code": err_code,
                "dlq_key": self._queue.dlq_key,
                "stage": "worker_dlq",
                "result": "failed",
            },
        )

    async def _finalize_cancellation(
        self,
        *,
        lease: QueuedJobLease,
        msg: RagIngestQueueMessage,
        ctx: StageExecutionContext,
        claimed_attempt: int,
    ) -> None:
        with contextlib.suppress(SQLAlchemyError, OSError):
            await asyncio.to_thread(
                self._repository.finish_job_attempt,
                msg.job_id,
                worker_id=self._settings.worker_id,
                expected_attempt=claimed_attempt,
                status="canceled",
                stage_timings_ms=ctx.stage_timings_ms,
                page_count=ctx.page_count,
                chunk_count=ctx.chunk_count,
                ocr_confidence=ctx.ocr_confidence,
                error_code="RAG_JOB_CANCELED",
                error_message="Job canceled by superseding version or document delete",
                clear_worker_lease=True,
            )
            await asyncio.to_thread(self._repository.cancel_job_if_active, msg.job_id)
        await self._queue.ack(lease)
        self.jobs_canceled += 1
        _logger.info(
            "Aborted canceled indexing job %s cleanly without DLQ/retry",
            msg.job_id,
            extra={
                **ctx.log_extra(),
                "request_id": ctx.request_id,
                "stage": "worker_cancel",
                "result": "ok",
            },
        )

    async def _finalize_success(
        self,
        *,
        lease: QueuedJobLease,
        msg: RagIngestQueueMessage,
        ctx: StageExecutionContext,
        claimed_attempt: int,
        result: JobExecutionResult,
        elapsed_ms: float | None = None,
    ) -> None:
        merged_timings = {**ctx.stage_timings_ms, **result.stage_timings_ms}
        final_pages = max(ctx.page_count, result.page_count)
        final_chunks = max(ctx.chunk_count, result.chunk_count)
        final_ocr = (
            result.ocr_confidence if result.ocr_confidence is not None else ctx.ocr_confidence
        )
        cb_payloads: list[dict[str, object]] = []
        if self._status_reporter is not None:
            cb_payloads = self._status_reporter.prepare_terminal_success_payloads(
                msg=msg,
                request_id=ctx.request_id,
                stage_timings_ms=merged_timings,
                page_count=final_pages,
                chunk_count=final_chunks,
                ocr_confidence=final_ocr,
                fallback_elapsed_ms=elapsed_ms,
            )
        committed = await asyncio.to_thread(
            self._repository.finish_job_attempt,
            msg.job_id,
            worker_id=self._settings.worker_id,
            expected_attempt=claimed_attempt,
            status="available",
            stage_timings_ms=merged_timings,
            page_count=final_pages,
            chunk_count=final_chunks,
            ocr_confidence=final_ocr,
            error_code=None,
            error_message=None,
            clear_worker_lease=True,
            status_callback_payloads=cb_payloads or None,
            status_callback_request_id=ctx.request_id,
            status_callback_now=(
                self._status_reporter.now() if self._status_reporter is not None else None
            ),
        )
        if not committed:
            _logger.warning(
                "Skipped completion for fenced job %s (attempt %s)",
                msg.job_id,
                claimed_attempt,
                extra={
                    **ctx.log_extra(),
                    "request_id": ctx.request_id,
                    "stage": "worker_job",
                    "result": "warning",
                },
            )
            return
        await self._queue.ack(lease)
        self.jobs_completed += 1
        if self._status_reporter is not None and cb_payloads:
            await self._status_reporter.flush_job(msg.job_id)
        if self._on_job_terminal is not None:
            try:
                await self._on_job_terminal(msg)
            except Exception as exc:
                _logger.warning(
                    "Post-job terminal hook failed for %s: %s",
                    msg.job_id,
                    redact_credentials(str(exc)),
                    extra={**ctx.log_extra(), "request_id": ctx.request_id, "stage": "worker_hook"},
                )
        _logger.info(
            "Completed indexing job %s (attempt=%s, pages=%s, chunks=%s)",
            msg.job_id,
            claimed_attempt,
            final_pages,
            final_chunks,
            extra={
                **ctx.log_extra(),
                "request_id": ctx.request_id,
                "stage": "worker_job",
                "page_count": final_pages,
                "chunk_count": final_chunks,
                "stage_timings_ms": merged_timings,
                "result": "ok",
            },
        )

    async def _finalize_failure(
        self,
        *,
        lease: QueuedJobLease,
        msg: RagIngestQueueMessage,
        job: RagIndexingJob,
        ctx: StageExecutionContext,
        claimed_attempt: int,
        exc: Exception,
        elapsed_ms: float | None = None,
    ) -> None:
        err_code = (
            exc.error_code
            if isinstance(exc, JobProcessingError)
            else "RAG_INDEXING_UNEXPECTED_ERROR"
        )[:64]
        raw_err_msg = str(exc) or type(exc).__name__
        safe_err_msg = redact_credentials(raw_err_msg)[:2000]
        is_permanent = isinstance(exc, PermanentJobError)
        can_retry = (not is_permanent) and (claimed_attempt < job.max_attempts)

        if can_retry:
            delay_seconds = compute_retry_delay_seconds(
                claimed_attempt,
                base_delay_seconds=self._settings.worker_retry_base_delay_seconds,
                max_delay_seconds=self._settings.worker_retry_max_delay_seconds,
                jitter_ratio=self._settings.worker_retry_jitter_ratio,
                rng_fraction=random.random(),
            )
            committed = await asyncio.to_thread(
                self._repository.finish_job_attempt,
                msg.job_id,
                worker_id=self._settings.worker_id,
                expected_attempt=claimed_attempt,
                status="retrying",
                stage_timings_ms=ctx.stage_timings_ms,
                page_count=ctx.page_count,
                chunk_count=ctx.chunk_count,
                ocr_confidence=ctx.ocr_confidence,
                error_code=err_code,
                error_message=safe_err_msg,
                clear_worker_lease=True,
            )
            if not committed:
                return
            retry_msg = msg.model_copy(
                update={
                    "attempt": claimed_attempt,
                    "page_count_hint": ctx.page_count
                    if ctx.page_count > 0
                    else msg.page_count_hint,
                }
            )
            scheduled = await self._queue.schedule_retry(
                lease,
                retry_msg,
                run_at_epoch=time.time() + delay_seconds,
            )
            if scheduled:
                self.jobs_retried += 1
            _logger.warning(
                "Scheduled retry for job %s (attempt=%s/%s, delay=%.2fs, error=%s)",
                msg.job_id,
                claimed_attempt,
                job.max_attempts,
                delay_seconds,
                err_code,
                extra={
                    **ctx.log_extra(),
                    "request_id": ctx.request_id,
                    "error_code": err_code,
                    "retry_delay_seconds": round(delay_seconds, 3),
                    "stage": "worker_retry",
                    "result": "failed",
                },
            )
            return

        cb_payloads: list[dict[str, object]] = []
        if self._status_reporter is not None:
            cb_payloads = self._status_reporter.prepare_terminal_error_payloads(
                msg=msg,
                request_id=ctx.request_id,
                stage_timings_ms=ctx.stage_timings_ms,
                page_count=ctx.page_count,
                chunk_count=ctx.chunk_count,
                ocr_confidence=ctx.ocr_confidence,
                error_code=err_code,
                raw_error_message=safe_err_msg,
                fallback_elapsed_ms=elapsed_ms,
            )
        committed = await asyncio.to_thread(
            self._repository.finish_job_attempt,
            msg.job_id,
            worker_id=self._settings.worker_id,
            expected_attempt=claimed_attempt,
            status="dead_letter",
            stage_timings_ms=ctx.stage_timings_ms,
            page_count=ctx.page_count,
            chunk_count=ctx.chunk_count,
            ocr_confidence=ctx.ocr_confidence,
            error_code=err_code,
            error_message=safe_err_msg,
            clear_worker_lease=True,
            status_callback_payloads=cb_payloads or None,
            status_callback_request_id=ctx.request_id,
            status_callback_now=(
                self._status_reporter.now() if self._status_reporter is not None else None
            ),
        )
        if not committed:
            return
        if msg.action in {"index", "reindex"}:
            await asyncio.to_thread(
                self._repository.mark_registry_error_if_inactive,
                version_id=msg.version_id,
                collection_id=msg.collection_id,
                error_code=err_code,
                error_message=safe_err_msg,
            )
        entry = DeadLetterQueueEntry(
            job_id=msg.job_id,
            idempotency_key=msg.idempotency_key,
            request_id=ctx.request_id,
            worker_id=self._settings.worker_id,
            attempt_count=claimed_attempt,
            max_attempts=job.max_attempts,
            error_code=err_code,
            error_message=safe_err_msg,
            stage_timings_ms=dict(ctx.stage_timings_ms),
            failed_at=datetime.now(tz=UTC),
            original_message=msg,
        )
        moved = await self._queue.move_to_dlq(lease, entry)
        if moved:
            self.jobs_dlq += 1
        if self._status_reporter is not None and cb_payloads:
            await self._status_reporter.flush_job(msg.job_id)
        if self._on_job_terminal is not None:
            try:
                await self._on_job_terminal(msg)
            except Exception as exc:
                _logger.warning(
                    "Post-job terminal DLQ hook failed for %s: %s",
                    msg.job_id,
                    redact_credentials(str(exc)),
                    extra={**ctx.log_extra(), "request_id": ctx.request_id, "stage": "worker_hook"},
                )
        _logger.warning(
            "Moved job %s to dead-letter queue after %s attempts (%s)",
            msg.job_id,
            claimed_attempt,
            err_code,
            extra={
                **ctx.log_extra(),
                "request_id": ctx.request_id,
                "error_code": err_code,
                "dlq_key": self._queue.dlq_key,
                "stage": "worker_dlq",
                "result": "failed",
            },
        )
