"""Tests for ordered, outage-resilient RAG -> Backend status callbacks (#234)."""

from __future__ import annotations

import json
import logging
from datetime import UTC, datetime, timedelta
from pathlib import Path
from uuid import uuid4

import httpx
import pytest
from pydantic import SecretStr
from sqlalchemy import Engine

from orvia_rag.contracts import RagVersionStatusCallback
from orvia_rag.core.backend_client import BackendCallbackClient
from orvia_rag.core.config import RagSettings
from orvia_rag.indexing_pipeline.trigger.queue import RagIngestQueueMessage
from orvia_rag.indexing_pipeline.worker import (
    DefaultIndexingJobExecutor,
    IndexingJobProcessor,
    IndexingStatusReporter,
    InMemoryWorkerQueue,
    JobExecutionResult,
    PermanentJobError,
    RetryableJobError,
    StageExecutionContext,
)
from orvia_rag.stores.relational_store import (
    RagIndexingJob,
    RelationalStoreRepository,
    create_rag_engine,
    create_session_factory,
    run_upgrade,
)
from orvia_rag.support.observability import JsonLogFormatter, sanitize_status_error_reason


def _build_repo_and_settings(
    tmp_path: Path,
) -> tuple[RelationalStoreRepository, RagSettings, Engine]:
    db_path = tmp_path / "status_cb.db"
    dsn = f"sqlite:///{db_path.as_posix()}"
    run_upgrade(dsn)
    engine = create_rag_engine(dsn)
    repo = RelationalStoreRepository(create_session_factory(engine))
    settings = RagSettings(
        service_tokens=[SecretStr("inbound-service-token-1234")],
        backend_callback_url="http://127.0.0.1:3000",
        backend_callback_token=SecretStr("outbound-callback-secret-5678"),
        backend_callback_timeout_seconds=2.0,
        backend_callback_retry_base_delay_seconds=1.0,
        backend_callback_retry_max_delay_seconds=16.0,
        backend_callback_retry_jitter_ratio=0.0,
        backend_callback_max_attempts=3,
        worker_id="worker-cb-test",
        worker_concurrency=2,
        worker_retry_base_delay_seconds=0.05,
        worker_retry_max_delay_seconds=0.5,
        worker_retry_jitter_ratio=0.0,
        worker_heartbeat_path=tmp_path / "hb.json",
    )
    return repo, settings, engine


def _seed_job_and_message(
    repo: RelationalStoreRepository,
    *,
    action: str = "index",
    max_attempts: int = 2,
    request_id: str = "req-status-234",
) -> tuple[RagIndexingJob, RagIngestQueueMessage]:
    cfg = repo.ensure_active_collection_config(
        collection_name="orvia_chunks_v1",
        config_version="v1",
        embedding_model="BAAI/bge-m3",
        embedding_dimension=1024,
        chunk_size_tokens=512,
        chunk_overlap_tokens=64,
        prompt_version="prompt-v1",
    )
    doc_id = str(uuid4())
    version_id = str(uuid4())
    school_id = str(uuid4())
    space_id = str(uuid4())
    idem_key = f"{action}:{version_id}:1"
    job, _ = repo.create_or_reuse_indexing_job(
        idempotency_key=idem_key,
        action=action,
        document_id=doc_id,
        version_id=version_id,
        school_id=school_id,
        space_id=space_id,
        collection_id=cfg.id,
        request_id=request_id,
        max_attempts=max_attempts,
    )
    msg = RagIngestQueueMessage(
        job_id=job.id,
        idempotency_key=idem_key,
        request_id=request_id,
        action=action,  # type: ignore[arg-type]
        school_id=school_id,
        space_id=space_id,
        document_id=doc_id,
        version_id=version_id,
        version_no=1,
        storage_key=f"spaces/{space_id}/{version_id}/doc.pdf",
        mime_type="application/pdf",
        checksum="a" * 64,
        collection_id=cfg.id,
        max_attempts=max_attempts,
        enqueued_at=datetime.now(tz=UTC),
    )
    return job, msg


def test_sanitize_status_error_reason_redacts_secrets_paths_and_truncates() -> None:
    raw = (
        "Failed reading C:\\Users\\admin\\secret_docs\\file.pdf with "
        "Authorization Bearer super-secret-jwt-token and https://svc:pw123@db/internal "
        + ("z" * 300)
    )
    reason = sanitize_status_error_reason(raw, error_code="OCR_FAILED", max_length=140)
    assert len(reason) <= 140
    assert reason.startswith("[OCR_FAILED] ")
    assert reason.endswith("...")
    assert "super-secret-jwt-token" not in reason
    assert "pw123" not in reason
    assert "C:\\Users\\admin" not in reason
    assert "[path]" in reason


async def test_ordered_stage_callbacks_delivered_with_counts_duration_and_headers(
    tmp_path: Path,
    caplog: pytest.LogCaptureFixture,
) -> None:
    repo, settings, engine = _build_repo_and_settings(tmp_path)
    received: list[tuple[str, dict[str, str], dict[str, object]]] = []

    def handler_fn(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content.decode("utf-8"))
        RagVersionStatusCallback.model_validate(body)
        received.append((request.url.path, dict(request.headers), body))
        return httpx.Response(200, json={"accepted": True})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler_fn)) as async_http:
        backend_client = BackendCallbackClient(settings, http_client=async_http)
        reporter = IndexingStatusReporter(
            settings=settings,
            repository=repo,
            backend_client=backend_client,
        )
        queue = InMemoryWorkerQueue()
        _, msg = _seed_job_and_message(repo, request_id="req-ordered-234")
        await queue.enqueue(msg)

        async def _ocr_hook(_m: RagIngestQueueMessage, ctx: StageExecutionContext) -> None:
            await ctx.checkpoint_progress(page_count=6, ocr_confidence=0.93)

        async def _chunk_hook(_m: RagIngestQueueMessage, ctx: StageExecutionContext) -> None:
            await ctx.checkpoint_progress(chunk_count=24)

        executor = DefaultIndexingJobExecutor(
            stage_hooks={
                "parse_ocr": _ocr_hook,
                "chunking": _chunk_hook,
            }
        )
        processor = IndexingJobProcessor(
            settings=settings,
            repository=repo,
            queue=queue,
            handler=executor,
            status_reporter=reporter,
        )

        with caplog.at_level(logging.INFO, logger="orvia_rag"):
            await processor.process_one_cycle()
            await processor.drain_active_jobs()

        assert processor.jobs_completed == 1
        assert reporter.callbacks_delivered == 4
        assert [item[2]["status"] for item in received] == [
            "ocr",
            "segmentation",
            "indexing",
            "available",
        ]

        expected_path = f"/internal/v1/documents/versions/{msg.version_id}/status"
        prev_duration = -1.0
        for path, headers, payload in received:
            assert path == expected_path
            assert headers["authorization"] == "Bearer outbound-callback-secret-5678"
            assert headers["x-request-id"] == "req-ordered-234"
            assert headers["x-orvia-contract-version"] == "1.0"
            assert payload["jobId"] == msg.job_id
            assert payload["documentId"] == msg.document_id
            assert payload["versionId"] == msg.version_id
            assert payload["pageCount"] == 6
            assert payload["ocrConfidence"] == 0.93
            dur = float(payload["durationMs"])  # type: ignore[arg-type]
            assert dur >= prev_duration
            prev_duration = dur

        assert "chunkCount" not in received[0][2]
        assert received[1][2]["chunkCount"] == 24
        assert received[3][2]["chunkCount"] == 24

        formatter = JsonLogFormatter()
        cb_records = [
            json.loads(formatter.format(rec))
            for rec in caplog.records
            if getattr(rec, "stage", None) == "backend_callback"
        ]
        reporter_records = [
            rec for rec in cb_records if rec["logger"] == "orvia_rag.worker.status_reporter"
        ]
        assert len(reporter_records) == 4
        assert all(rec["request_id"] == "req-ordered-234" for rec in cb_records)
        serialized_logs = "\n".join(json.dumps(rec) for rec in cb_records)
        assert "outbound-callback-secret-5678" not in serialized_logs
    engine.dispose()


async def test_minimal_handler_auto_advances_to_valid_transitions(tmp_path: Path) -> None:
    repo, settings, engine = _build_repo_and_settings(tmp_path)
    statuses: list[str] = []

    def handler_fn(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content.decode("utf-8"))
        statuses.append(str(body["status"]))
        return httpx.Response(200, json={"ok": True})

    class _MinimalHandler:
        async def execute(
            self,
            _msg: RagIngestQueueMessage,
            _ctx: StageExecutionContext,
        ) -> JobExecutionResult:
            return JobExecutionResult(page_count=3, chunk_count=11)

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler_fn)) as async_http:
        reporter = IndexingStatusReporter(
            settings=settings,
            repository=repo,
            backend_client=BackendCallbackClient(settings, http_client=async_http),
        )
        queue = InMemoryWorkerQueue()
        _, msg = _seed_job_and_message(repo)
        await queue.enqueue(msg)

        processor = IndexingJobProcessor(
            settings=settings,
            repository=repo,
            queue=queue,
            handler=_MinimalHandler(),
            status_reporter=reporter,
        )
        await processor.process_one_cycle()
        await processor.drain_active_jobs()

        assert processor.jobs_completed == 1
        assert statuses == ["segmentation", "indexing", "available"]
    engine.dispose()


async def test_backend_outage_preserves_order_and_final_status_across_restart(
    tmp_path: Path,
) -> None:
    repo, settings, engine = _build_repo_and_settings(tmp_path)
    clock_box = [datetime(2026, 12, 7, 12, 0, 0, tzinfo=UTC)]
    backend_state = {"up": True, "fail_once_after_ocr": False}
    delivered: list[str] = []

    def handler_fn(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content.decode("utf-8"))
        status_val = str(body["status"])
        if status_val == "ocr" and not backend_state["fail_once_after_ocr"]:
            delivered.append(status_val)
            backend_state["fail_once_after_ocr"] = True
            backend_state["up"] = False
            return httpx.Response(200, json={"ok": True})
        if not backend_state["up"]:
            raise httpx.ConnectError("backend down during outage", request=request)
        delivered.append(status_val)
        return httpx.Response(200, json={"ok": True})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler_fn)) as async_http:
        reporter_a = IndexingStatusReporter(
            settings=settings,
            repository=repo,
            backend_client=BackendCallbackClient(settings, http_client=async_http),
            rng_fn=lambda: 0.5,
            clock_fn=lambda: clock_box[0],
        )
        queue = InMemoryWorkerQueue()
        _, msg = _seed_job_and_message(repo, request_id="req-outage-234")
        await queue.enqueue(msg)

        async def _ocr_hook(_m: RagIngestQueueMessage, ctx: StageExecutionContext) -> None:
            await ctx.checkpoint_progress(page_count=4, ocr_confidence=0.9)

        async def _chunk_hook(_m: RagIngestQueueMessage, ctx: StageExecutionContext) -> None:
            clock_box[0] = clock_box[0] + timedelta(seconds=0.1)
            await ctx.checkpoint_progress(chunk_count=16)

        executor = DefaultIndexingJobExecutor(
            stage_hooks={"parse_ocr": _ocr_hook, "chunking": _chunk_hook}
        )
        processor_a = IndexingJobProcessor(
            settings=settings,
            repository=repo,
            queue=queue,
            handler=executor,
            status_reporter=reporter_a,
        )
        await processor_a.process_one_cycle()
        await processor_a.drain_active_jobs()

        assert processor_a.jobs_completed == 1
        assert delivered == ["ocr"]

        outbox_rows = repo.list_callbacks_for_job(msg.job_id)
        assert [row.status for row in outbox_rows] == [
            "ocr",
            "segmentation",
            "indexing",
            "available",
        ]
        assert outbox_rows[0].delivery_state == "delivered"
        assert [row.delivery_state for row in outbox_rows[1:]] == [
            "pending",
            "pending",
            "pending",
        ]

        # Keep seq=3/4 blocked in FIFO order while seq=2 backoff retry window is not yet due.
        await reporter_a.flush_due_callbacks()
        assert delivered == ["ocr"]

        # Restart worker during outage -> attempt seq=2, fails, backs off 4s.
        clock_box[0] = clock_box[0] + timedelta(seconds=3)
        reporter_b = IndexingStatusReporter(
            settings=settings,
            repository=repo,
            backend_client=BackendCallbackClient(settings, http_client=async_http),
            rng_fn=lambda: 0.5,
            clock_fn=lambda: clock_box[0],
        )
        processor_b = IndexingJobProcessor(
            settings=settings,
            repository=repo,
            queue=queue,
            handler=executor,
            status_reporter=reporter_b,
        )
        await processor_b.run_maintenance()
        assert delivered == ["ocr"]

        # After backend recovers past backoff, maintenance drains remaining FIFO in order.
        backend_state["up"] = True
        clock_box[0] = clock_box[0] + timedelta(seconds=10)
        await processor_b.run_maintenance()

        assert delivered == ["ocr", "segmentation", "indexing", "available"]
        final_rows = repo.list_callbacks_for_job(msg.job_id)
        assert all(row.delivery_state == "delivered" for row in final_rows)
    engine.dispose()


async def test_retryable_failure_does_not_emit_error_until_dlq_with_safe_reason(
    tmp_path: Path,
) -> None:
    repo, settings, engine = _build_repo_and_settings(tmp_path)
    clock_box = [datetime(2026, 12, 7, 12, 0, 0, tzinfo=UTC)]
    received_payloads: list[dict[str, object]] = []
    attempt_calls = 0

    def handler_fn(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content.decode("utf-8"))
        RagVersionStatusCallback.model_validate(body)
        received_payloads.append(body)
        return httpx.Response(200, json={"ok": True})

    class _AlwaysRetryableFailingHandler:
        async def execute(
            self,
            _msg: RagIngestQueueMessage,
            ctx: StageExecutionContext,
        ) -> JobExecutionResult:
            nonlocal attempt_calls
            attempt_calls += 1
            async with ctx.stage("parse_ocr"):
                await ctx.checkpoint_progress(page_count=2, ocr_confidence=0.81)
            raise RetryableJobError(
                "Connection failed with RAG_DEEPSEEK_API_KEY=secret-deepseek-999 "
                "on C:\\srv\\tmp\\doc.pdf"
            )

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler_fn)) as async_http:
        reporter = IndexingStatusReporter(
            settings=settings,
            repository=repo,
            backend_client=BackendCallbackClient(settings, http_client=async_http),
            clock_fn=lambda: clock_box[0],
        )
        queue = InMemoryWorkerQueue()
        _, msg = _seed_job_and_message(repo, max_attempts=2, request_id="req-fail-234")
        await queue.enqueue(msg)

        processor = IndexingJobProcessor(
            settings=settings,
            repository=repo,
            queue=queue,
            handler=_AlwaysRetryableFailingHandler(),
            status_reporter=reporter,
        )

        # Attempt 1 fails retryably: emits 'ocr', schedules retry, does NOT emit 'error'.
        await processor.process_one_cycle()
        await processor.drain_active_jobs()
        assert processor.jobs_retried == 1
        assert [p["status"] for p in received_payloads] == ["ocr"]

        # Wait past worker retry delay and run attempt 2 -> exhausts max_attempts -> DLQ + 'error'.
        import asyncio

        await asyncio.sleep(0.12)
        await processor.process_one_cycle()
        await processor.drain_active_jobs()

        assert attempt_calls == 2
        assert processor.jobs_dlq == 1
        assert [p["status"] for p in received_payloads] == ["ocr", "error"]
        err_payload = received_payloads[-1]
        reason = str(err_payload["reason"])
        assert len(reason) <= 240
        assert "secret-deepseek-999" not in reason
        assert "C:\\srv\\tmp" not in reason
        assert "[path]" in reason
    engine.dispose()


async def test_route_exhausted_claim_to_dlq_emits_terminal_error(tmp_path: Path) -> None:
    repo, settings, engine = _build_repo_and_settings(tmp_path)
    received: list[dict[str, object]] = []

    def handler_fn(request: httpx.Request) -> httpx.Response:
        received.append(json.loads(request.content.decode("utf-8")))
        return httpx.Response(200, json={"ok": True})

    class _UnreachedHandler:
        async def execute(
            self,
            _msg: RagIngestQueueMessage,
            _ctx: StageExecutionContext,
        ) -> JobExecutionResult:
            raise AssertionError("Should not execute already-exhausted job")

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler_fn)) as async_http:
        reporter = IndexingStatusReporter(
            settings=settings,
            repository=repo,
            backend_client=BackendCallbackClient(settings, http_client=async_http),
        )
        queue = InMemoryWorkerQueue()
        job, msg = _seed_job_and_message(repo, max_attempts=1)
        # Simulate prior attempt reaching max_attempts before queue message was retried.
        repo.try_claim_indexing_job(job.id, worker_id="dead-worker")
        repo.finish_job_attempt(
            job.id,
            worker_id="dead-worker",
            expected_attempt=1,
            status="retrying",
            error_code="RAG_INDEXING_TIMEOUT",
            error_message="Timed out",
        )
        await queue.enqueue(msg)

        processor = IndexingJobProcessor(
            settings=settings,
            repository=repo,
            queue=queue,
            handler=_UnreachedHandler(),
            status_reporter=reporter,
        )
        await processor.process_one_cycle()
        await processor.drain_active_jobs()

        assert processor.jobs_dlq == 1
        assert [item["status"] for item in received] == ["error"]
        assert "[RAG_INDEXING_TIMEOUT]" in str(received[0]["reason"])
    engine.dispose()


async def test_delete_and_update_access_skip_version_status_callbacks(tmp_path: Path) -> None:
    repo, settings, engine = _build_repo_and_settings(tmp_path)
    calls = 0

    def handler_fn(_request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        return httpx.Response(200, json={"ok": True})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler_fn)) as async_http:
        reporter = IndexingStatusReporter(
            settings=settings,
            repository=repo,
            backend_client=BackendCallbackClient(settings, http_client=async_http),
        )
        queue = InMemoryWorkerQueue()
        _, del_msg = _seed_job_and_message(repo, action="delete")
        _, acl_msg = _seed_job_and_message(repo, action="update_access")
        await queue.enqueue(del_msg)
        await queue.enqueue(acl_msg)

        processor = IndexingJobProcessor(
            settings=settings,
            repository=repo,
            queue=queue,
            handler=DefaultIndexingJobExecutor(),
            status_reporter=reporter,
        )
        await processor.process_one_cycle()
        await processor.drain_active_jobs()

        assert processor.jobs_completed == 2
        assert calls == 0
    engine.dispose()


async def test_permanent_4xx_rejection_marks_outbox_failed_without_loop(tmp_path: Path) -> None:
    repo, settings, engine = _build_repo_and_settings(tmp_path)
    calls = 0

    def handler_fn(_request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        return httpx.Response(409, json={"error": "Conflict"})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler_fn)) as async_http:
        reporter = IndexingStatusReporter(
            settings=settings,
            repository=repo,
            backend_client=BackendCallbackClient(settings, http_client=async_http),
        )
        queue = InMemoryWorkerQueue()
        _, msg = _seed_job_and_message(repo)
        await queue.enqueue(msg)

        class _PermanentErrHandler:
            async def execute(
                self,
                _m: RagIngestQueueMessage,
                _ctx: StageExecutionContext,
            ) -> JobExecutionResult:
                raise PermanentJobError("Invalid PDF stream", error_code="CORRUPT_PDF")

        processor = IndexingJobProcessor(
            settings=settings,
            repository=repo,
            queue=queue,
            handler=_PermanentErrHandler(),
            status_reporter=reporter,
        )
        await processor.process_one_cycle()
        await processor.drain_active_jobs()

        assert processor.jobs_dlq == 1
        assert calls == 1
        assert reporter.callbacks_failed == 1
        rows = repo.list_callbacks_for_job(msg.job_id)
        assert len(rows) == 1
        assert rows[0].delivery_state == "failed"
        assert rows[0].last_http_status == 409

        # Subsequent maintenance cycle does not spin on permanently failed row.
        await processor.run_maintenance()
        assert calls == 1
    engine.dispose()
