"""Tests for async RAG indexing workers, retries, DLQ, and crash recovery (#226)."""

from __future__ import annotations

import asyncio
import json
import logging
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from datetime import UTC, datetime, timedelta
from pathlib import Path
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from pydantic import SecretStr, ValidationError
from redis.exceptions import ConnectionError as RedisConnectionError
from sqlalchemy import Engine

from orvia_rag.contracts import SUPPORTED_CONTRACT_VERSION
from orvia_rag.core import RagSettings
from orvia_rag.indexing_pipeline.trigger import IngestionQueueError, RagIngestQueueMessage
from orvia_rag.indexing_pipeline.worker import (
    DeadLetterQueueEntry,
    DefaultIndexingJobExecutor,
    IndexingJobProcessor,
    InMemoryWorkerQueue,
    JobExecutionResult,
    PermanentJobError,
    RedisWorkerQueue,
    RetryableJobError,
    StageExecutionContext,
    compute_job_timeout_seconds,
    compute_retry_delay_seconds,
)
from orvia_rag.main import create_app
from orvia_rag.stores.relational_store import (
    RelationalStoreRepository,
    create_rag_engine,
    create_session_factory,
    run_upgrade,
)
from orvia_rag.support.observability import JsonLogFormatter
from orvia_rag.workers import WorkerRuntime
from tests.helpers import StaticProbe

_TEST_SERVICE_TOKEN = "test-worker-service-token-226"
_AUTH_HEADERS = {
    "Authorization": f"Bearer {_TEST_SERVICE_TOKEN}",
    "X-Orvia-Contract-Version": SUPPORTED_CONTRACT_VERSION,
}


def _sqlite_dsn(db_path: Path) -> str:
    return f"sqlite:///{db_path.as_posix()}"


def _make_settings(
    tmp_path: Path,
    *,
    dsn: str,
    worker_id: str = "worker-a",
    concurrency: int = 2,
    lease_timeout_seconds: float = 2.0,
    lease_renew_interval_seconds: float = 0.4,
    retry_base_delay_seconds: float = 0.05,
    retry_max_delay_seconds: float = 0.5,
    job_base_timeout_seconds: float = 5.0,
    job_per_page_timeout_seconds: float = 0.5,
    job_max_timeout_seconds: float = 30.0,
    shutdown_grace_seconds: float = 2.0,
) -> RagSettings:
    return RagSettings(
        _env_file=None,
        app_env="test",
        service_token=SecretStr(_TEST_SERVICE_TOKEN),
        relational_store_url=dsn,
        redis_url="redis://127.0.0.1:6379/0",
        ingest_job_max_attempts=3,
        worker_id=worker_id,
        worker_concurrency=concurrency,
        worker_queue_poll_seconds=0.05,
        worker_poll_interval_seconds=0.2,
        worker_heartbeat_path=tmp_path / f"{worker_id}-hb.json",
        worker_heartbeat_max_age_seconds=30.0,
        worker_lease_timeout_seconds=lease_timeout_seconds,
        worker_lease_renew_interval_seconds=lease_renew_interval_seconds,
        worker_retry_base_delay_seconds=retry_base_delay_seconds,
        worker_retry_max_delay_seconds=retry_max_delay_seconds,
        worker_retry_jitter_ratio=0.0,
        worker_job_base_timeout_seconds=job_base_timeout_seconds,
        worker_job_per_page_timeout_seconds=job_per_page_timeout_seconds,
        worker_job_max_timeout_seconds=job_max_timeout_seconds,
        worker_shutdown_grace_seconds=shutdown_grace_seconds,
    )


def _setup_repo_and_job(
    tmp_path: Path,
    *,
    request_id: str = "req-worker-226",
    action: str = "index",
    max_attempts: int = 3,
    idempotency_key: str | None = None,
) -> tuple[RelationalStoreRepository, Engine, str, RagIngestQueueMessage]:
    tmp_path.mkdir(parents=True, exist_ok=True)
    db_path = tmp_path / "worker.db"
    dsn = _sqlite_dsn(db_path)
    run_upgrade(dsn)
    engine = create_rag_engine(dsn)
    repo = RelationalStoreRepository(create_session_factory(engine))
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
    ver_id = str(uuid4())
    school_id = str(uuid4())
    space_id = str(uuid4())
    idem = idempotency_key or f"ingest:{doc_id}:{ver_id}:1"
    job, created = repo.create_or_reuse_indexing_job(
        idempotency_key=idem,
        action=action,
        document_id=doc_id,
        version_id=ver_id,
        school_id=school_id,
        space_id=space_id,
        collection_id=cfg.id,
        request_id=request_id,
        max_attempts=max_attempts,
    )
    assert created is True
    checksum = "a" * 64
    if action in {"index", "reindex"}:
        repo.upsert_registry_entry(
            document_id=doc_id,
            version_id=ver_id,
            school_id=school_id,
            space_id=space_id,
            collection_id=cfg.id,
            checksum=checksum,
            index_state="pending",
        )
    msg = RagIngestQueueMessage(
        job_id=job.id,
        idempotency_key=idem,
        request_id=request_id,
        action=action,  # type: ignore[arg-type]
        school_id=school_id,
        space_id=space_id,
        document_id=doc_id,
        version_id=ver_id,
        version_no=1,
        collection_id=cfg.id,
        storage_key=f"spaces/{space_id}/docs/{doc_id}/v1.pdf",
        mime_type="application/pdf",
        checksum=checksum,
        max_attempts=max_attempts,
        enqueued_at=datetime.now(tz=UTC),
    )
    return repo, engine, dsn, msg


def test_timeout_and_backoff_math_and_settings_validation() -> None:
    # Timeout scales monotonically with page count and caps cleanly.
    t_none = compute_job_timeout_seconds(
        None, base_seconds=30.0, per_page_seconds=2.5, max_seconds=120.0
    )
    t_10 = compute_job_timeout_seconds(
        10, base_seconds=30.0, per_page_seconds=2.5, max_seconds=120.0
    )
    t_50 = compute_job_timeout_seconds(
        50, base_seconds=30.0, per_page_seconds=2.5, max_seconds=120.0
    )
    assert t_none == 30.0
    assert t_10 == 55.0
    assert t_50 == 120.0

    # Exponential backoff doubles per attempt and caps at max_delay_seconds.
    d1 = compute_retry_delay_seconds(
        1, base_delay_seconds=2.0, max_delay_seconds=10.0, jitter_ratio=0.0
    )
    d2 = compute_retry_delay_seconds(
        2, base_delay_seconds=2.0, max_delay_seconds=10.0, jitter_ratio=0.0
    )
    d3 = compute_retry_delay_seconds(
        3, base_delay_seconds=2.0, max_delay_seconds=10.0, jitter_ratio=0.0
    )
    d4 = compute_retry_delay_seconds(
        4, base_delay_seconds=2.0, max_delay_seconds=10.0, jitter_ratio=0.0
    )
    assert (d1, d2, d3, d4) == (2.0, 4.0, 8.0, 10.0)

    d2_jitter_low = compute_retry_delay_seconds(
        2, base_delay_seconds=2.0, max_delay_seconds=10.0, jitter_ratio=0.25, rng_fraction=0.0
    )
    d2_jitter_high = compute_retry_delay_seconds(
        2, base_delay_seconds=2.0, max_delay_seconds=10.0, jitter_ratio=0.25, rng_fraction=1.0
    )
    assert d2_jitter_low == 3.0
    assert d2_jitter_high == 5.0

    with pytest.raises(ValidationError):
        RagSettings(
            _env_file=None,
            app_env="test",
            worker_lease_timeout_seconds=10.0,
            worker_lease_renew_interval_seconds=15.0,
        )
    with pytest.raises(ValidationError):
        RagSettings(
            _env_file=None,
            app_env="test",
            ingest_dlq_key="invalid key with space",
        )


async def test_dynamic_page_timeout_extends_running_job_and_times_out_when_exceeded(
    tmp_path: Path,
) -> None:
    repo, engine, _dsn, msg_ok = _setup_repo_and_job(tmp_path / "ext", max_attempts=2)
    try:
        queue = InMemoryWorkerQueue()
        await queue.enqueue(msg_ok)
        settings = _make_settings(
            tmp_path / "ext",
            dsn="sqlite://",
            job_base_timeout_seconds=0.14,
            job_per_page_timeout_seconds=0.05,
            job_max_timeout_seconds=5.0,
        )

        class _PageDiscoveringHandler:
            async def execute(
                self,
                message: RagIngestQueueMessage,
                ctx: StageExecutionContext,
            ) -> JobExecutionResult:
                del message
                async with ctx.stage("load_document"):
                    await asyncio.sleep(0.05)
                    # Discovered 10 pages -> timeout grows from 0.14s to 0.14 + 0.50 = 0.64s.
                    await ctx.report_page_count(10)
                async with ctx.stage("parse_ocr"):
                    await asyncio.sleep(0.18)
                return JobExecutionResult(page_count=10, chunk_count=24)

        processor = IndexingJobProcessor(
            settings=settings,
            repository=repo,
            queue=queue,
            handler=_PageDiscoveringHandler(),
        )
        stop = asyncio.Event()
        await processor.run_until_stopped(stop, max_empty_polls=2)

        finished = repo.get_job(msg_ok.job_id)
        assert finished is not None
        assert finished.status == "available"
        assert finished.page_count == 10
        assert finished.chunk_count == 24
        assert "load_document" in finished.stage_timings_ms
        assert "parse_ocr" in finished.stage_timings_ms
        assert await queue.queue_length() == 0
        assert await queue.processing_length() == 0
    finally:
        engine.dispose()

    # Now verify exceeding the page-scaled timeout raises JobTimeoutError -> retry -> DLQ.
    repo2, engine2, _dsn2, msg_timeout = _setup_repo_and_job(tmp_path / "to", max_attempts=2)
    try:
        queue2 = InMemoryWorkerQueue()
        await queue2.enqueue(msg_timeout)
        settings2 = _make_settings(
            tmp_path / "to",
            dsn="sqlite://",
            retry_base_delay_seconds=0.02,
            job_base_timeout_seconds=0.10,
            job_per_page_timeout_seconds=0.02,
            job_max_timeout_seconds=1.0,
        )

        class _HangingHandler:
            async def execute(
                self,
                message: RagIngestQueueMessage,
                ctx: StageExecutionContext,
            ) -> JobExecutionResult:
                del message
                async with ctx.stage("parse_ocr"):
                    await asyncio.sleep(0.6)
                return JobExecutionResult(page_count=1, chunk_count=1)

        processor2 = IndexingJobProcessor(
            settings=settings2,
            repository=repo2,
            queue=queue2,
            handler=_HangingHandler(),
        )
        stop2 = asyncio.Event()
        await processor2.run_until_stopped(stop2, max_empty_polls=4)

        dlq_job = repo2.get_job(msg_timeout.job_id)
        assert dlq_job is not None
        assert dlq_job.status == "dead_letter"
        assert dlq_job.attempt_count == 2
        assert dlq_job.error_code == "RAG_INDEXING_TIMEOUT"
        assert await queue2.dead_letter_length() == 1
        assert queue2.snapshot_dead_letters()[0].error_code == "RAG_INDEXING_TIMEOUT"
    finally:
        engine2.dispose()


async def test_retries_with_backoff_dlq_redaction_and_registry_isolation(
    tmp_path: Path,
) -> None:
    # Case 1: Transient failure retried once with backoff -> succeeds cleanly on attempt 2.
    repo, engine, _dsn, msg_retry = _setup_repo_and_job(
        tmp_path / "retry_ok",
        request_id="req-retry-success",
        max_attempts=3,
    )
    try:
        queue = InMemoryWorkerQueue()
        await queue.enqueue(msg_retry)
        settings = _make_settings(
            tmp_path / "retry_ok",
            dsn="sqlite://",
            retry_base_delay_seconds=0.04,
            retry_max_delay_seconds=0.4,
        )
        attempts_seen: list[int] = []

        class _FlakyOnceHandler:
            async def execute(
                self,
                message: RagIngestQueueMessage,
                ctx: StageExecutionContext,
            ) -> JobExecutionResult:
                attempts_seen.append(message.attempt)
                async with ctx.stage("load_document"):
                    await asyncio.sleep(0.01)
                if message.attempt == 1:
                    raise RetryableJobError("Temporary upstream redis://:hidden-pass@redis:6379/0")
                async with ctx.stage("index_writer"):
                    await asyncio.sleep(0.01)
                return JobExecutionResult(page_count=4, chunk_count=12, ocr_confidence=0.98)

        processor_logger = logging.getLogger("orvia_rag.worker")
        records: list[logging.LogRecord] = []

        class _Capture(logging.Handler):
            def emit(self, record: logging.LogRecord) -> None:
                records.append(record)

        capture = _Capture()
        processor_logger.addHandler(capture)
        processor_logger.setLevel(logging.INFO)
        try:
            processor = IndexingJobProcessor(
                settings=settings,
                repository=repo,
                queue=queue,
                handler=_FlakyOnceHandler(),
            )
            await processor.run_until_stopped(asyncio.Event(), max_empty_polls=4)
        finally:
            processor_logger.removeHandler(capture)

        assert attempts_seen == [1, 2]
        assert processor.jobs_retried == 1
        assert processor.jobs_completed == 1
        assert processor.retries_promoted >= 1
        job = repo.get_job(msg_retry.job_id)
        assert job is not None
        assert job.status == "available"
        assert job.attempt_count == 2
        assert job.ocr_confidence == 0.98
        assert "load_document" in job.stage_timings_ms
        assert "index_writer" in job.stage_timings_ms

        formatter = JsonLogFormatter()
        parsed_logs = [json.loads(formatter.format(rec)) for rec in records]
        assert parsed_logs
        assert all(entry.get("request_id") == "req-retry-success" for entry in parsed_logs)
        assert all("hidden-pass" not in json.dumps(entry) for entry in parsed_logs)
    finally:
        engine.dispose()

    # Case 2: Permanent failure routes to DLQ cleanly without clobbering active version.
    repo2, engine2, _dsn2, msg_perm = _setup_repo_and_job(
        tmp_path / "perm_dlq",
        request_id="req-perm-dlq",
        max_attempts=3,
    )
    try:
        prior_ver = str(uuid4())
        repo2.upsert_registry_entry(
            document_id=msg_perm.document_id,
            version_id=prior_ver,
            school_id=msg_perm.school_id,
            space_id=msg_perm.space_id,
            collection_id=msg_perm.collection_id,
            checksum="b" * 64,
            index_state="pending",
        )
        repo2.activate_indexed_version(
            document_id=msg_perm.document_id,
            version_id=prior_ver,
            collection_id=msg_perm.collection_id,
            page_count=5,
            chunk_count=10,
        )
        queue2 = InMemoryWorkerQueue()
        await queue2.enqueue(msg_perm)
        settings2 = _make_settings(tmp_path / "perm_dlq", dsn="sqlite://")

        class _PermanentFailHandler:
            async def execute(
                self,
                message: RagIngestQueueMessage,
                ctx: StageExecutionContext,
            ) -> JobExecutionResult:
                del message
                async with ctx.stage("load_document"):
                    raise PermanentJobError(
                        "Malware check rejected file from minio://admin:secret-minio-key@minio:9000",
                        error_code="RAG_MALWARE_DETECTED",
                    )

        processor2 = IndexingJobProcessor(
            settings=settings2,
            repository=repo2,
            queue=queue2,
            handler=_PermanentFailHandler(),
        )
        await processor2.run_until_stopped(asyncio.Event(), max_empty_polls=2)

        assert processor2.jobs_dlq == 1
        assert await queue2.dead_letter_length() == 1
        dlq_entry = queue2.snapshot_dead_letters()[0]
        assert dlq_entry.job_id == msg_perm.job_id
        assert dlq_entry.error_code == "RAG_MALWARE_DETECTED"
        assert "secret-minio-key" not in dlq_entry.error_message
        assert "load_document" in dlq_entry.stage_timings_ms

        failed_job = repo2.get_job(msg_perm.job_id)
        assert failed_job is not None
        assert failed_job.status == "dead_letter"
        assert failed_job.attempt_count == 1
        assert "secret-minio-key" not in (failed_job.error_message or "")

        failed_reg = repo2.get_registry_entry(msg_perm.version_id, msg_perm.collection_id)
        assert failed_reg is not None
        assert failed_reg.index_state == "error"
        assert failed_reg.is_active is False

        active_reg = repo2.get_active_registry_entry(msg_perm.document_id, msg_perm.collection_id)
        assert active_reg is not None
        assert active_reg.version_id == prior_ver
    finally:
        engine2.dispose()


async def test_configurable_concurrency_executes_jobs_in_parallel(tmp_path: Path) -> None:
    db_path = tmp_path / "conc.db"
    dsn = _sqlite_dsn(db_path)
    run_upgrade(dsn)
    engine = create_rag_engine(dsn)
    repo = RelationalStoreRepository(create_session_factory(engine))
    try:
        cfg = repo.ensure_active_collection_config(
            collection_name="orvia_chunks_v1",
            config_version="v1",
            embedding_model="BAAI/bge-m3",
            embedding_dimension=1024,
            chunk_size_tokens=512,
            chunk_overlap_tokens=64,
            prompt_version="prompt-v1",
        )
        queue = InMemoryWorkerQueue()
        for idx in range(5):
            doc_id = str(uuid4())
            ver_id = str(uuid4())
            school_id = str(uuid4())
            space_id = str(uuid4())
            job, _ = repo.create_or_reuse_indexing_job(
                idempotency_key=f"conc:{idx}",
                action="index",
                document_id=doc_id,
                version_id=ver_id,
                school_id=school_id,
                space_id=space_id,
                collection_id=cfg.id,
                request_id=f"req-conc-{idx}",
            )
            await queue.enqueue(
                RagIngestQueueMessage(
                    job_id=job.id,
                    idempotency_key=job.idempotency_key,
                    request_id=f"req-conc-{idx}",
                    action="index",
                    school_id=school_id,
                    space_id=space_id,
                    document_id=doc_id,
                    version_id=ver_id,
                    version_no=1,
                    collection_id=cfg.id,
                    storage_key=f"spaces/{space_id}/v1.pdf",
                    mime_type="application/pdf",
                    checksum="c" * 64,
                    enqueued_at=datetime.now(tz=UTC),
                )
            )

        current_active = 0
        peak_active = 0

        class _ParallelHandler:
            async def execute(
                self,
                message: RagIngestQueueMessage,
                ctx: StageExecutionContext,
            ) -> JobExecutionResult:
                nonlocal current_active, peak_active
                del message, ctx
                current_active += 1
                peak_active = max(peak_active, current_active)
                try:
                    await asyncio.sleep(0.14)
                finally:
                    current_active -= 1
                return JobExecutionResult(page_count=2, chunk_count=6)

        settings = _make_settings(tmp_path, dsn=dsn, concurrency=3)
        processor = IndexingJobProcessor(
            settings=settings,
            repository=repo,
            queue=queue,
            handler=_ParallelHandler(),
        )
        t0 = time.perf_counter()
        await processor.run_until_stopped(asyncio.Event(), max_empty_polls=2)
        elapsed = time.perf_counter() - t0

        assert processor.jobs_completed == 5
        assert peak_active == 3
        # 5 * 0.14s = 0.70s sequentially; concurrency=3 runs in 2 batches (~0.28s).
        assert elapsed < 0.60
    finally:
        engine.dispose()


async def test_killed_worker_resume_once_duplicate_skip_and_fencing(tmp_path: Path) -> None:
    repo, engine, dsn, msg = _setup_repo_and_job(
        tmp_path, request_id="req-crash-recover", max_attempts=3
    )
    try:
        queue = InMemoryWorkerQueue(worker_id="worker-1")
        await queue.enqueue(msg)

        # 1. Simulate worker-1 claiming the job and crashing ungracefully mid-execution.
        lease1 = await queue.dequeue(lease_seconds=0.15)
        assert lease1 is not None
        claimed1, outcome1 = repo.try_claim_indexing_job(msg.job_id, worker_id="worker-1")
        assert outcome1 == "claimed" and claimed1 is not None
        assert claimed1.attempt_count == 1
        assert claimed1.status == "running"

        # Worker-1 dies before completion/ack; wait briefly past lease expiry.
        await asyncio.sleep(0.22)

        # 2. Replacement worker-2 runs with lease timeout = 0.15s, reclaims once, and finishes.
        executions: list[tuple[str, int]] = []

        class _IdempotentSideEffectHandler:
            async def execute(
                self,
                message: RagIngestQueueMessage,
                ctx: StageExecutionContext,
            ) -> JobExecutionResult:
                executions.append((ctx.worker_id, message.attempt))
                async with ctx.stage("index_writer"):
                    await asyncio.sleep(0.02)
                return JobExecutionResult(page_count=3, chunk_count=9)

        settings2 = _make_settings(
            tmp_path,
            dsn=dsn,
            worker_id="worker-2",
            lease_timeout_seconds=0.15,
            lease_renew_interval_seconds=0.05,
        )
        processor2 = IndexingJobProcessor(
            settings=settings2,
            repository=repo,
            queue=queue,
            handler=_IdempotentSideEffectHandler(),
        )
        await processor2.run_until_stopped(asyncio.Event(), max_empty_polls=2)

        assert processor2.leases_reclaimed == 1
        assert processor2.jobs_completed == 1
        assert executions == [("worker-2", 2)]

        # 3. Stale zombie worker-1 waking up late MUST be fenced out of DB & queue.
        stale_write_ok = repo.finish_job_attempt(
            msg.job_id,
            worker_id="worker-1",
            expected_attempt=1,
            status="dead_letter",
            error_code="STALE_ERROR",
            error_message="Should never overwrite winner",
        )
        assert stale_write_ok is False
        assert await queue.ack(lease1) is False

        # 4. Simulate duplicate delivery after DB completion (e.g., crash right before ACK).
        await queue.push_raw(msg)
        await processor2.run_until_stopped(asyncio.Event(), max_empty_polls=2)
        assert processor2.jobs_skipped_terminal == 1
        assert executions == [("worker-2", 2)]

        final_job = repo.get_job(msg.job_id)
        assert final_job is not None
        assert final_job.status == "available"
        assert final_job.attempt_count == 2
        assert final_job.worker_id == "worker-2"
    finally:
        engine.dispose()


async def test_graceful_shutdown_requeues_in_flight_job_without_wasting_attempts(
    tmp_path: Path,
) -> None:
    repo, engine, dsn, msg = _setup_repo_and_job(
        tmp_path, request_id="req-grace-stop", max_attempts=2
    )
    try:
        queue = InMemoryWorkerQueue()
        await queue.enqueue(msg)
        started_event = asyncio.Event()

        class _SlowInterruptibleHandler:
            async def execute(
                self,
                message: RagIngestQueueMessage,
                ctx: StageExecutionContext,
            ) -> JobExecutionResult:
                del message, ctx
                started_event.set()
                await asyncio.sleep(5.0)
                return JobExecutionResult(page_count=1, chunk_count=1)

        settings_stop = _make_settings(
            tmp_path,
            dsn=dsn,
            worker_id="worker-stopping",
            shutdown_grace_seconds=0.05,
        )
        proc_stop = IndexingJobProcessor(
            settings=settings_stop,
            repository=repo,
            queue=queue,
            handler=_SlowInterruptibleHandler(),
        )
        stop_event = asyncio.Event()
        runner_task = asyncio.create_task(proc_stop.run_until_stopped(stop_event))
        await asyncio.wait_for(started_event.wait(), timeout=5.0)
        stop_event.set()
        await asyncio.wait_for(runner_task, timeout=5.0)

        assert proc_stop.jobs_requeued_on_shutdown == 1
        interrupted_job = repo.get_job(msg.job_id)
        assert interrupted_job is not None
        assert interrupted_job.status == "retrying"
        # Graceful shutdown refunds attempt_count so rolling deploys do not cause false DLQs.
        assert interrupted_job.attempt_count == 0
        assert await queue.queue_length() == 1

        # Fresh worker resumes interrupted job cleanly on attempt 1.
        proc_resume = IndexingJobProcessor(
            settings=_make_settings(tmp_path, dsn=dsn, worker_id="worker-resumed"),
            repository=repo,
            queue=queue,
            handler=DefaultIndexingJobExecutor(),
        )
        await proc_resume.run_until_stopped(asyncio.Event(), max_empty_polls=2)
        assert proc_resume.jobs_completed == 1
        done_job = repo.get_job(msg.job_id)
        assert done_job is not None
        assert done_job.status == "available"
        assert done_job.attempt_count == 1
    finally:
        engine.dispose()


async def test_redis_worker_queue_lua_scripts_and_credential_redaction() -> None:
    class _FakeWorkerRedis:
        def __init__(self, *, fail_eval: bool = False, fail_eval_once: bool = False) -> None:
            self.fail_eval = fail_eval
            self.fail_eval_once = fail_eval_once
            self.eval_calls = 0
            self.strings: dict[str, str] = {}
            self.lists: dict[str, list[str]] = {}
            self.hashes: dict[str, dict[str, str]] = {}
            self.zsets: dict[str, dict[str, float]] = {}

        async def eval(self, script: str, numkeys: int, *args: str | int) -> object:
            self.eval_calls += 1
            if self.fail_eval or (self.fail_eval_once and self.eval_calls == 1):
                raise RedisConnectionError("connect error redis://:secret-pw@redis:6379/0")
            keys = [str(args[i]) for i in range(numkeys)]
            argv = [args[i] for i in range(numkeys, len(args))]
            if "LPOP" in script and "HSET" in script:
                q_items = self.lists.setdefault(keys[0], [])
                if not q_items:
                    return None
                raw = q_items.pop(0)
                self.hashes.setdefault(keys[1], {})[str(argv[0])] = raw
                self.zsets.setdefault(keys[2], {})[str(argv[0])] = float(argv[1])
                return raw
            if "HEXISTS" in script and "ZADD" in script:
                if str(argv[0]) not in self.hashes.get(keys[0], {}):
                    return 0
                self.zsets.setdefault(keys[1], {})[str(argv[0])] = float(argv[1])
                return 1
            if "ZRANGEBYSCORE" in script and "table.insert(reclaimed" in script:
                now_val = float(argv[0])
                limit = int(argv[1])
                zset = self.zsets.setdefault(keys[1], {})
                expired = [
                    k for k, sc in sorted(zset.items(), key=lambda x: x[1]) if sc <= now_val
                ][:limit]
                out: list[str] = []
                for lid in expired:
                    zset.pop(lid, None)
                    payload = self.hashes.setdefault(keys[0], {}).pop(lid, None)
                    if payload is not None:
                        self.lists.setdefault(keys[2], []).append(payload)
                        out.append(payload)
                return out
            if "ZRANGEBYSCORE" in script and "ZREM" in script:
                now_val = float(argv[0])
                limit = int(argv[1])
                zset = self.zsets.setdefault(keys[0], {})
                due = [k for k, sc in sorted(zset.items(), key=lambda x: x[1]) if sc <= now_val][
                    :limit
                ]
                for item in due:
                    zset.pop(item, None)
                    self.lists.setdefault(keys[1], []).append(item)
                return len(due)
            if "HDEL" in script and "RPUSH" in script:
                removed = self.hashes.setdefault(keys[0], {}).pop(str(argv[0]), None)
                self.zsets.setdefault(keys[1], {}).pop(str(argv[0]), None)
                if removed is None:
                    return 0
                self.lists.setdefault(keys[2], []).append(str(argv[1]))
                return 1
            if "HDEL" in script and "ZADD" in script:
                removed = self.hashes.setdefault(keys[0], {}).pop(str(argv[0]), None)
                self.zsets.setdefault(keys[1], {}).pop(str(argv[0]), None)
                if removed is None:
                    return 0
                self.zsets.setdefault(keys[2], {})[str(argv[1])] = float(argv[2])
                return 1
            if "HDEL" in script:
                removed = self.hashes.setdefault(keys[0], {}).pop(str(argv[0]), None)
                self.zsets.setdefault(keys[1], {}).pop(str(argv[0]), None)
                return 1 if removed is not None else 0
            raise AssertionError(f"Unhandled script: {script}")

        async def llen(self, key: str) -> int:
            return len(self.lists.get(key, []))

        async def hlen(self, key: str) -> int:
            return len(self.hashes.get(key, {}))

        async def zcard(self, key: str) -> int:
            return len(self.zsets.get(key, {}))

        async def lrange(self, key: str, start: int, stop: int) -> list[str]:
            items = self.lists.get(key, [])
            return items[start : stop + 1]

        async def set(self, key: str, value: str, *, ex: int = 0) -> bool:
            del ex
            self.strings[key] = value
            return True

        async def exists(self, key: str) -> int:
            return 1 if key in self.strings else 0

        async def hset(self, key: str, field: str, value: str) -> int:
            bucket = self.hashes.setdefault(key, {})
            is_new = field not in bucket
            bucket[field] = value
            return 1 if is_new else 0

        async def zadd(self, key: str, mapping: dict[str, float]) -> int:
            zset = self.zsets.setdefault(key, {})
            added = 0
            for member, score in mapping.items():
                if member not in zset:
                    added += 1
                zset[member] = score
            return added

        async def zrangebyscore(
            self, key: str, min_score: float | str, max_score: float
        ) -> list[str]:
            zset = self.zsets.get(key, {})
            low = float("-inf") if min_score == "-inf" else float(min_score)
            return [m for m, sc in zset.items() if low <= sc <= max_score]

        async def zrem(self, key: str, *members: str) -> int:
            zset = self.zsets.setdefault(key, {})
            return sum(1 for m in members if zset.pop(m, None) is not None)

        async def hdel(self, key: str, *fields: str) -> int:
            bucket = self.hashes.setdefault(key, {})
            return sum(1 for f in fields if bucket.pop(f, None) is not None)

        async def aclose(self) -> None:
            return None

    fake = _FakeWorkerRedis()
    queue = RedisWorkerQueue(
        "redis://:topsecret@redis:6379/0",
        worker_id="redis-w1",
        client=fake,  # type: ignore[arg-type]
    )
    msg = RagIngestQueueMessage(
        job_id="job-redis-226",
        idempotency_key="idem:redis:226",
        request_id="req-redis-226",
        action="index",
        school_id=str(uuid4()),
        space_id=str(uuid4()),
        document_id=str(uuid4()),
        version_id=str(uuid4()),
        version_no=1,
        collection_id="col-1",
        storage_key="spaces/s1/v1.pdf",
        mime_type="application/pdf",
        checksum="d" * 64,
        enqueued_at=datetime.now(tz=UTC),
    )
    fake.lists[queue.queue_key] = [msg.model_dump_json(by_alias=True)]

    lease = await queue.dequeue(lease_seconds=10.0, now_epoch=100.0)
    assert lease is not None
    assert await queue.processing_length() == 1
    assert await queue.renew_lease(lease, lease_seconds=20.0, now_epoch=105.0) is True
    assert await queue.schedule_retry(lease, msg, run_at_epoch=120.0) is True
    assert await queue.retry_length() == 1
    assert await queue.promote_due_retries(now_epoch=125.0) == 1
    assert await queue.queue_length() == 1

    lease2 = await queue.dequeue(lease_seconds=5.0, now_epoch=130.0)
    assert lease2 is not None
    reclaimed = await queue.reclaim_stale_leases(now_epoch=140.0)
    assert len(reclaimed) == 1 and reclaimed[0].job_id == msg.job_id

    lease3 = await queue.dequeue(lease_seconds=5.0, now_epoch=141.0)
    assert lease3 is not None
    dlq_entry = DeadLetterQueueEntry(
        job_id=msg.job_id,
        idempotency_key=msg.idempotency_key,
        request_id=msg.request_id,
        worker_id="redis-w1",
        attempt_count=3,
        max_attempts=3,
        error_code="RAG_INDEXING_FAILED",
        error_message="Connection failed to redis://:my-secret-pass@redis:6379/0",
        failed_at=datetime.now(tz=UTC),
        original_message=msg,
    )
    assert await queue.move_to_dlq(lease3, dlq_entry) is True
    assert await queue.dead_letter_length() == 1
    listed = await queue.list_dead_letters()
    assert len(listed) == 1 and "my-secret-pass" not in listed[0].error_message

    broken_queue = RedisWorkerQueue(
        "redis://:secret-pw@redis:6379/0",
        retry_attempts=2,
        retry_delay_seconds=0.0,
        client=_FakeWorkerRedis(fail_eval=True),  # type: ignore[arg-type]
    )
    with pytest.raises(IngestionQueueError) as exc_info:
        await broken_queue.dequeue(lease_seconds=5.0)
    assert "secret-pw" not in str(exc_info.value)

    recovering = _FakeWorkerRedis(fail_eval_once=True)
    recovering_queue = RedisWorkerQueue(
        "redis://127.0.0.1:6379/0",
        worker_id="redis-w2",
        retry_attempts=2,
        retry_delay_seconds=0.0,
        client=recovering,  # type: ignore[arg-type]
    )
    recovering.lists[recovering_queue.queue_key] = [msg.model_dump_json(by_alias=True)]
    recovered_lease = await recovering_queue.dequeue(lease_seconds=10.0, now_epoch=200.0)
    assert recovered_lease is not None and recovering.eval_calls == 2
    assert await recovering_queue.ack(recovered_lease) is True

    await recovering_queue.mark_jobs_canceled([msg.job_id], reason="delete")
    assert await recovering_queue.is_job_canceled(msg.job_id) is True

    await recovering_queue.publish_worker_heartbeat(
        worker_id="stale-worker",
        payload={"worker_id": "stale-worker", "status": "ready"},
        now_epoch=100.0,
        ttl_seconds=60.0,
    )
    await recovering_queue.publish_worker_heartbeat(
        worker_id="redis-w2",
        payload={"worker_id": "redis-w2", "status": "ready"},
        now_epoch=200.0,
        ttl_seconds=60.0,
    )
    assert "redis-w2" in recovering.zsets["orvia:rag:workers:alive"]
    assert "stale-worker" not in recovering.zsets["orvia:rag:workers:alive"]
    assert "stale-worker" not in recovering.hashes["orvia:rag:workers:state"]


def test_heavy_worker_job_does_not_slow_down_chat_queries_and_subprocess_kill_recovers(
    tmp_path: Path,
) -> None:
    # 1. Verify API query/health responsiveness while a separate OS worker runs heavy work.
    db_path = tmp_path / "isolated.db"
    dsn = _sqlite_dsn(db_path)
    run_upgrade(dsn)
    engine = create_rag_engine(dsn)
    repo = RelationalStoreRepository(create_session_factory(engine))
    queue = InMemoryWorkerQueue()
    settings = _make_settings(tmp_path, dsn=dsn, concurrency=2)
    app = create_app(
        settings=settings,
        probes=[],
        ingestion_repository=repo,
        ingestion_queue=queue,
    )

    heavy_started = threading.Event()
    release_heavy = threading.Event()

    async def _heavy_parse(message: RagIngestQueueMessage, ctx: StageExecutionContext) -> None:
        del message
        await ctx.report_page_count(120)
        heavy_started.set()
        # Run CPU/blocking sleep in dedicated worker thread so API process stays fast.
        await asyncio.to_thread(release_heavy.wait, 5.0)
        await ctx.checkpoint_progress(chunk_count=350)

    def _run_background_worker() -> None:
        async def _worker_main() -> None:
            rt = WorkerRuntime(
                settings,
                probes=[StaticProbe("relational_store"), StaticProbe("cache_store")],
                job_repository=repo,
                job_queue=queue,
                job_handler=DefaultIndexingJobExecutor(stage_hooks={"parse_ocr": _heavy_parse}),
            )
            stop = asyncio.Event()
            ready = asyncio.Event()
            task = asyncio.create_task(rt.run(stop_event=stop, ready_event=ready))
            await ready.wait()
            await asyncio.to_thread(release_heavy.wait, 5.0)
            stop.set()
            await task

        asyncio.run(_worker_main())

    try:
        worker_thread = threading.Thread(target=_run_background_worker, daemon=True)
        worker_thread.start()

        with TestClient(app) as client:
            ingest_res = client.post(
                "/internal/v1/ingest",
                json={
                    "contractVersion": SUPPORTED_CONTRACT_VERSION,
                    "idempotencyKey": f"heavy:{uuid4()}",
                    "action": "index",
                    "schoolId": str(uuid4()),
                    "spaceId": str(uuid4()),
                    "documentId": str(uuid4()),
                    "versionId": str(uuid4()),
                    "versionNo": 1,
                    "storageKey": "spaces/s1/huge-scan.pdf",
                    "mimeType": "application/pdf",
                    "checksum": "e" * 64,
                    "accessRules": [],
                },
                headers={**_AUTH_HEADERS, "X-Request-Id": "req-heavy-doc"},
            )
            assert ingest_res.status_code == 202
            job_id = ingest_res.json()["jobId"]
            assert heavy_started.wait(timeout=5.0)

            # Query validation stays fast while heavy 120-page work runs in worker.
            query_latencies_ms: list[float] = []
            for idx in range(8):
                t0 = time.perf_counter()
                q_res = client.post(
                    "/internal/v1/contracts/validate/query",
                    json={
                        "contractVersion": SUPPORTED_CONTRACT_VERSION,
                        "conversationId": str(uuid4()),
                        "messageId": str(uuid4()),
                        "question": "Quelles sont les dates des examens ?",
                        "spaceIds": [str(uuid4())],
                        "language": "fr",
                        "accessFilter": {
                            "userId": str(uuid4()),
                            "schoolIds": [str(uuid4())],
                            "roleNames": ["student"],
                            "groupIds": [],
                        },
                    },
                    headers={**_AUTH_HEADERS, "X-Request-Id": f"req-q-during-heavy-{idx}"},
                )
                query_latencies_ms.append((time.perf_counter() - t0) * 1000)
                assert q_res.status_code == 200
            assert max(query_latencies_ms) < 250.0

            release_heavy.set()
            worker_thread.join(timeout=5.0)
            assert not worker_thread.is_alive()

            status_res = client.get(
                f"/internal/v1/ingest/jobs/{job_id}",
                headers=_AUTH_HEADERS,
            )
            assert status_res.status_code == 200
            status_body = status_res.json()
            assert status_body["status"] == "available"
            assert status_body["pageCount"] == 120
            assert status_body["chunkCount"] == 350
            assert "parse_ocr" in status_body["stageTimingsMs"]
    finally:
        release_heavy.set()
        engine.dispose()

    # 2. Verify real OS subprocess kill() recovery against shared SQLite WAL database.
    kill_dir = Path(tempfile.mkdtemp(prefix="orvia_subproc_kill_"))
    try:
        kill_db = kill_dir / "kill_recover.db"
        kill_dsn = _sqlite_dsn(kill_db)
        run_upgrade(kill_dsn)
        kill_engine = create_rag_engine(kill_dsn)
        kill_repo = RelationalStoreRepository(create_session_factory(kill_engine))
        cfg = kill_repo.ensure_active_collection_config(
            collection_name="orvia_chunks_v1",
            config_version="v1",
            embedding_model="BAAI/bge-m3",
            embedding_dimension=1024,
            chunk_size_tokens=512,
            chunk_overlap_tokens=64,
            prompt_version="prompt-v1",
        )
        job, _ = kill_repo.create_or_reuse_indexing_job(
            idempotency_key=f"subproc-kill:{uuid4()}",
            action="index",
            document_id=str(uuid4()),
            version_id=str(uuid4()),
            school_id=str(uuid4()),
            space_id=str(uuid4()),
            collection_id=cfg.id,
            request_id="req-subproc-kill",
            max_attempts=3,
        )
        marker_file = kill_dir / "claimed.marker"
        child_script = kill_dir / "victim_worker.py"
        child_script.write_text(
            "\n".join(
                [
                    "import time",
                    "from pathlib import Path",
                    "from orvia_rag.stores.relational_store import (",
                    "    RelationalStoreRepository, create_rag_engine, create_session_factory",
                    ")",
                    f"engine = create_rag_engine({kill_dsn!r})",
                    "repo = RelationalStoreRepository(create_session_factory(engine))",
                    f"repo.try_claim_indexing_job({job.id!r}, worker_id='victim-subproc')",
                    f"Path({str(marker_file)!r}).write_text('claimed', encoding='utf-8')",
                    "time.sleep(30)",
                ]
            ),
            encoding="utf-8",
        )
        proc = subprocess.Popen([sys.executable, str(child_script)])
        try:
            deadline = time.monotonic() + 10.0
            while not marker_file.is_file() and time.monotonic() < deadline:
                time.sleep(0.05)
            assert marker_file.is_file()
            proc.kill()
            proc.wait(timeout=5.0)
        finally:
            if proc.poll() is None:
                proc.kill()

        # After short lease expiry, a new worker process claims and completes the killed job once.
        time.sleep(0.2)
        stale_cutoff = datetime.now(tz=UTC) - timedelta(seconds=0.1)
        resumed, outcome = kill_repo.try_claim_indexing_job(
            job.id, worker_id="survivor-subproc", stale_before=stale_cutoff
        )
        assert outcome == "claimed" and resumed is not None
        assert resumed.attempt_count == 2
        assert (
            kill_repo.finish_job_attempt(
                job.id,
                worker_id="survivor-subproc",
                expected_attempt=2,
                status="available",
                stage_timings_ms={"load_document": 5.0},
                page_count=7,
                chunk_count=14,
            )
            is True
        )
        final = kill_repo.get_job(job.id)
        assert final is not None and final.status == "available" and final.attempt_count == 2
        kill_engine.dispose()
    finally:
        shutil.rmtree(kill_dir, ignore_errors=True)


async def test_worker_aborts_pre_canceled_and_midflight_canceled_jobs_cleanly(
    tmp_path: Path,
) -> None:
    dsn = _sqlite_dsn(tmp_path / "worker_cancel.db")
    run_upgrade(dsn)
    engine = create_rag_engine(dsn)
    repo = RelationalStoreRepository(create_session_factory(engine))
    queue = InMemoryWorkerQueue()
    cfg = repo.ensure_active_collection_config(
        collection_name="orvia_chunks_v1",
        config_version="v1",
        embedding_model="BAAI/bge-m3",
        embedding_dimension=1024,
        chunk_size_tokens=512,
        chunk_overlap_tokens=64,
        prompt_version="prompt-v1",
    )

    # 1. Pre-canceled job (e.g. deleted while waiting in Redis queue) skips execution cleanly.
    doc1, ver1 = str(uuid4()), str(uuid4())
    pre_job, _ = repo.create_or_reuse_indexing_job(
        idempotency_key=f"pre-cancel:{doc1}:{ver1}",
        action="index",
        document_id=doc1,
        version_id=ver1,
        school_id=str(uuid4()),
        space_id=str(uuid4()),
        collection_id=cfg.id,
        request_id="req-pre-cancel",
        max_attempts=3,
    )
    repo.cancel_active_jobs_for_document(document_id=doc1, reason="deleted_before_run")
    await queue.mark_jobs_canceled([pre_job.id], reason="delete")

    pre_msg = RagIngestQueueMessage(
        job_id=pre_job.id,
        idempotency_key=pre_job.idempotency_key,
        request_id="req-pre-cancel",
        action="index",
        school_id=pre_job.school_id,
        space_id=pre_job.space_id,
        document_id=doc1,
        version_id=ver1,
        version_no=1,
        collection_id=cfg.id,
        storage_key=f"spaces/s1/{doc1}/v1.pdf",
        mime_type="application/pdf",
        checksum="e" * 64,
        language_hint="fr",
        enqueued_at=datetime.now(tz=UTC),
    )
    await queue.enqueue(pre_msg)

    # 2. Mid-flight canceled job detected during lease heartbeat renewal aborts cleanly without DLQ.
    doc2, ver2 = str(uuid4()), str(uuid4())
    mid_job, _ = repo.create_or_reuse_indexing_job(
        idempotency_key=f"mid-cancel:{doc2}:{ver2}",
        action="index",
        document_id=doc2,
        version_id=ver2,
        school_id=str(uuid4()),
        space_id=str(uuid4()),
        collection_id=cfg.id,
        request_id="req-mid-cancel",
        max_attempts=3,
    )
    mid_msg = RagIngestQueueMessage(
        job_id=mid_job.id,
        idempotency_key=mid_job.idempotency_key,
        request_id="req-mid-cancel",
        action="index",
        school_id=mid_job.school_id,
        space_id=mid_job.space_id,
        document_id=doc2,
        version_id=ver2,
        version_no=1,
        collection_id=cfg.id,
        storage_key=f"spaces/s1/{doc2}/v1.pdf",
        mime_type="application/pdf",
        checksum="f" * 64,
        language_hint="en",
        enqueued_at=datetime.now(tz=UTC),
    )
    await queue.enqueue(mid_msg)

    executed_jobs: list[str] = []
    mid_started = asyncio.Event()
    mid_aborted = asyncio.Event()

    async def _slow_load_hook(message: RagIngestQueueMessage, ctx: StageExecutionContext) -> None:
        executed_jobs.append(message.job_id)
        assert ctx.language_hint == message.language_hint
        mid_started.set()
        try:
            await asyncio.sleep(10.0)
        finally:
            mid_aborted.set()

    settings = _make_settings(
        tmp_path,
        dsn=dsn,
        concurrency=1,
        lease_timeout_seconds=1.5,
        lease_renew_interval_seconds=0.05,
    )
    processor = IndexingJobProcessor(
        settings=settings,
        repository=repo,
        queue=queue,
        handler=DefaultIndexingJobExecutor(stage_hooks={"load_document": _slow_load_hook}),
    )

    stop_event = asyncio.Event()
    runner_task = asyncio.create_task(processor.run_until_stopped(stop_event))
    await asyncio.wait_for(mid_started.wait(), timeout=5.0)

    # Trigger RAGFlow-style DB + Redis cancellation while load_document is still running.
    repo.cancel_active_jobs_for_document(document_id=doc2, reason="superseded_by_delete")
    await queue.mark_jobs_canceled([mid_job.id], reason="delete")

    await asyncio.wait_for(mid_aborted.wait(), timeout=5.0)
    stop_event.set()
    await runner_task

    assert executed_jobs == [mid_job.id]
    assert processor.jobs_canceled == 2
    assert processor.jobs_dlq == 0
    assert processor.jobs_retried == 0
    assert await queue.processing_length() == 0
    assert await queue.dead_letter_length() == 0
    mid_row = repo.get_job(mid_job.id)
    assert mid_row is not None
    assert mid_row.status == "canceled"
    assert mid_row.error_code == "RAG_JOB_CANCELED"
    engine.dispose()
