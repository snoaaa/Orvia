"""Tests for the internal RAG ingestion trigger endpoint, idempotency, and Redis queue (#225)."""

from __future__ import annotations

import asyncio
import json
import logging
from pathlib import Path
from uuid import uuid4

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from pydantic import SecretStr
from redis.exceptions import ConnectionError as RedisConnectionError
from sqlalchemy import func, select

from orvia_rag.contracts import SUPPORTED_CONTRACT_VERSION, ContractErrorCode
from orvia_rag.core import RagSettings
from orvia_rag.indexing_pipeline.trigger import (
    IngestionQueueError,
    InMemoryIngestionQueue,
    RagIngestQueueMessage,
    RedisIngestionQueue,
)
from orvia_rag.main import create_app
from orvia_rag.stores.relational_store import (
    RagIndexingJob,
    RagIndexRegistry,
    RelationalStoreRepository,
    create_rag_engine,
    create_session_factory,
    run_upgrade,
    session_scope,
)
from orvia_rag.support.observability import JsonLogFormatter

_TEST_SERVICE_TOKEN = "test-ingest-service-token-225"
_AUTH_HEADERS = {"Authorization": f"Bearer {_TEST_SERVICE_TOKEN}"}


def _sqlite_dsn(db_path: Path) -> str:
    return f"sqlite:///{db_path.as_posix()}"


def _valid_ingest_payload(**overrides: object) -> dict[str, object]:
    doc_id = str(uuid4())
    ver_id = str(uuid4())
    payload: dict[str, object] = {
        "contractVersion": SUPPORTED_CONTRACT_VERSION,
        "idempotencyKey": f"ingest:{doc_id}:{ver_id}:1",
        "action": "index",
        "schoolId": str(uuid4()),
        "spaceId": str(uuid4()),
        "documentId": doc_id,
        "versionId": ver_id,
        "versionNo": 1,
        "storageKey": f"spaces/s1/docs/{doc_id}/v1.pdf",
        "mimeType": "Application/PDF",
        "checksum": "A" * 64,
        "accessRules": [{"type": "school", "targetId": str(uuid4())}],
    }
    payload.update(overrides)
    return payload


class _FailingQueue(InMemoryIngestionQueue):
    """Queue stub simulating Redis outage on enqueue."""

    async def enqueue(self, message: RagIngestQueueMessage) -> bool:
        del message
        raise IngestionQueueError(
            "Failed to enqueue indexing job to Redis: redis://:redis-top-secret@redis:6379/0"
        )


class _RecoveringQueue(InMemoryIngestionQueue):
    """Queue stub that fails on the first call and succeeds on retries."""

    def __init__(self) -> None:
        super().__init__()
        self.calls = 0

    async def enqueue(self, message: RagIngestQueueMessage) -> bool:
        self.calls += 1
        if self.calls == 1:
            raise IngestionQueueError("Temporary Redis connection failure")
        return await super().enqueue(message)


class _FakeAsyncRedis:
    """Minimal async Redis stub executing the trigger Lua SET-NX + RPUSH & cancel markers."""

    def __init__(self, *, fail_eval: bool = False, fail_eval_once: bool = False) -> None:
        self.dedup_keys: dict[str, tuple[str, int]] = {}
        self.cancel_keys: dict[str, tuple[str, int]] = {}
        self.lists: dict[str, list[str]] = {}
        self.fail_eval = fail_eval
        self.fail_eval_once = fail_eval_once
        self.eval_calls = 0
        self.closed = False

    async def eval(
        self,
        script: str,
        numkeys: int,
        dedup_key: str,
        queue_key: str,
        payload_json: str,
        ttl_seconds: str,
        marker: str,
    ) -> int:
        assert numkeys == 2
        assert "SET" in script and "RPUSH" in script
        self.eval_calls += 1
        if self.fail_eval or (self.fail_eval_once and self.eval_calls == 1):
            raise RedisConnectionError("connect error redis://:secret-pw@redis:6379/0")
        if dedup_key in self.dedup_keys:
            return 0
        self.dedup_keys[dedup_key] = (marker, int(ttl_seconds))
        self.lists.setdefault(queue_key, []).append(payload_json)
        return 1

    async def set(self, key: str, value: str, *, ex: int = 0) -> bool:
        self.cancel_keys[key] = (value, ex)
        return True

    async def exists(self, key: str) -> int:
        return 1 if key in self.cancel_keys else 0

    async def llen(self, queue_key: str) -> int:
        return len(self.lists.get(queue_key, []))

    async def aclose(self) -> None:
        self.closed = True


def _build_test_app(
    tmp_path: Path,
    *,
    queue: InMemoryIngestionQueue | None = None,
    dsn_override: str | None = None,
) -> tuple[FastAPI, RelationalStoreRepository, InMemoryIngestionQueue]:
    dsn = dsn_override or _sqlite_dsn(tmp_path / "ingest_trigger.db")
    if dsn_override is None:
        run_upgrade(dsn)
    engine = create_rag_engine(dsn)
    repo = RelationalStoreRepository(create_session_factory(engine))
    effective_queue = queue or InMemoryIngestionQueue()
    settings = RagSettings(
        _env_file=None,
        app_env="test",
        service_token=SecretStr(_TEST_SERVICE_TOKEN),
        relational_store_url=dsn,
    )
    app = create_app(
        settings=settings,
        probes=[],
        ingestion_repository=repo,
        ingestion_queue=effective_queue,
    )
    return app, repo, effective_queue


def test_ingest_endpoint_requires_service_token_and_validates_contract(tmp_path: Path) -> None:
    app, _repo, queue = _build_test_app(tmp_path)
    payload = _valid_ingest_payload()

    with TestClient(app) as client:
        unauth = client.post(
            "/internal/v1/ingest",
            json=payload,
            headers={"X-Request-Id": "req-ingest-unauth"},
        )
        assert unauth.status_code == 401
        assert unauth.json()["errorCode"] == ContractErrorCode.RAG_UNAUTHORIZED.value
        assert unauth.headers["X-Request-Id"] == "req-ingest-unauth"

        bad_ver = client.post(
            "/internal/v1/ingest",
            json=payload,
            headers={**_AUTH_HEADERS, "X-Orvia-Contract-Version": "2.0"},
        )
        assert bad_ver.status_code == 400
        assert bad_ver.json()["errorCode"] == ContractErrorCode.CONTRACT_UNSUPPORTED_VERSION.value

        bad_key = client.post(
            "/internal/v1/ingest",
            json=_valid_ingest_payload(storageKey="../etc/passwd", checksum="short"),
            headers={**_AUTH_HEADERS, "X-Request-Id": "req-ingest-bad"},
        )
        assert bad_key.status_code == 400
        assert bad_key.json()["errorCode"] == ContractErrorCode.CONTRACT_VALIDATION_ERROR.value
        assert bad_key.json()["requestId"] == "req-ingest-bad"

    assert len(queue.snapshot_items()) == 0


def test_ingest_creates_job_and_queue_entry_and_is_idempotent(tmp_path: Path) -> None:
    app, repo, queue = _build_test_app(tmp_path)
    payload = _valid_ingest_payload()

    trigger_logger = logging.getLogger("orvia_rag.ingestion_trigger")
    records: list[logging.LogRecord] = []

    class CaptureHandler(logging.Handler):
        def emit(self, record: logging.LogRecord) -> None:
            records.append(record)

    handler = CaptureHandler()
    trigger_logger.addHandler(handler)
    trigger_logger.setLevel(logging.INFO)
    try:
        with TestClient(app) as client:
            first = client.post(
                "/internal/v1/ingest",
                json=payload,
                headers={**_AUTH_HEADERS, "X-Request-Id": "req-ingest-001"},
            )
            repeat = client.post(
                "/internal/v1/ingest",
                json=payload,
                headers={**_AUTH_HEADERS, "X-Request-Id": "req-ingest-002"},
            )
            status_res = client.get(
                f"/internal/v1/ingest/jobs/{first.json()['jobId']}",
                headers={**_AUTH_HEADERS, "X-Request-Id": "req-ingest-003"},
            )
            missing_res = client.get(
                "/internal/v1/ingest/jobs/nonexistent-job-id",
                headers=_AUTH_HEADERS,
            )
    finally:
        trigger_logger.removeHandler(handler)

    assert first.status_code == 202
    assert first.headers["X-Request-Id"] == "req-ingest-001"
    first_body = first.json()
    assert first_body["contractVersion"] == "1.0"
    assert first_body["requestId"] == "req-ingest-001"
    assert first_body["status"] == "pending"
    assert first_body["deduplicated"] is False
    assert first_body["documentId"] == payload["documentId"]
    assert first_body["versionId"] == payload["versionId"]
    job_id = first_body["jobId"]

    # Repeated request returns the exact same job without creating a second job or queue entry.
    assert repeat.status_code == 202
    assert repeat.headers["X-Request-Id"] == "req-ingest-002"
    repeat_body = repeat.json()
    assert repeat_body["jobId"] == job_id
    assert repeat_body["deduplicated"] is True
    assert repeat_body["requestId"] == "req-ingest-002"
    assert repeat_body["acceptedAt"] == first_body["acceptedAt"]

    # Exactly one DB job, one active collection, one pending registry entry, one queue entry.
    persisted = repo.get_job(job_id)
    assert persisted is not None
    assert persisted.request_id == "req-ingest-001"
    assert persisted.status == "pending"

    active_cfg = repo.get_active_collection_config()
    assert active_cfg is not None
    registry = repo.get_registry_entry(str(payload["versionId"]), active_cfg.id)
    assert registry is not None
    assert registry.index_state == "pending"
    assert registry.is_active is False
    assert registry.checksum == "a" * 64

    queued_items = queue.snapshot_items()
    assert len(queued_items) == 1
    queued = queued_items[0]
    assert queued.job_id == job_id
    assert queued.request_id == "req-ingest-001"
    assert queued.mime_type == "application/pdf"
    assert queued.checksum == "a" * 64
    assert queued.collection_id == active_cfg.id

    assert status_res.status_code == 200
    status_body = status_res.json()
    assert status_body["jobId"] == job_id
    assert status_body["status"] == "pending"
    assert status_body["idempotencyKey"] == payload["idempotencyKey"]
    assert missing_res.status_code == 404
    assert missing_res.json()["errorCode"] == ContractErrorCode.RAG_DOCUMENT_NOT_FOUND.value

    formatter = JsonLogFormatter()
    parsed_logs = [json.loads(formatter.format(rec)) for rec in records]
    assert len(parsed_logs) == 2
    assert parsed_logs[0]["request_id"] == "req-ingest-001"
    assert parsed_logs[0]["job_id"] == job_id
    assert parsed_logs[0]["stage"] == "ingestion_trigger"
    assert parsed_logs[0]["deduplicated"] is False
    assert parsed_logs[1]["request_id"] == "req-ingest-002"
    assert parsed_logs[1]["deduplicated"] is True


def test_ingest_rejects_idempotency_key_conflict_for_different_document(tmp_path: Path) -> None:
    app, _repo, queue = _build_test_app(tmp_path)
    shared_key = "ingest:shared-key-conflict"
    payload_a = _valid_ingest_payload(idempotencyKey=shared_key)
    payload_b = _valid_ingest_payload(idempotencyKey=shared_key)

    with TestClient(app) as client:
        ok_res = client.post("/internal/v1/ingest", json=payload_a, headers=_AUTH_HEADERS)
        conflict_res = client.post(
            "/internal/v1/ingest",
            json=payload_b,
            headers={**_AUTH_HEADERS, "X-Request-Id": "req-conflict-225"},
        )

    assert ok_res.status_code == 202
    assert conflict_res.status_code == 409
    conflict_body = conflict_res.json()
    assert conflict_body["errorCode"] == ContractErrorCode.CONTRACT_VALIDATION_ERROR.value
    assert conflict_body["requestId"] == "req-conflict-225"
    assert conflict_body["retryable"] is False
    assert conflict_body["details"][0]["code"] == "idempotency_conflict"
    assert len(queue.snapshot_items()) == 1


def test_ingest_handles_queue_outage_cleanly_and_heals_on_retry(tmp_path: Path) -> None:
    # Permanent outage rolls back unclaimed job and redacts Redis password.
    down_dir = tmp_path / "down"
    down_dir.mkdir(parents=True, exist_ok=True)
    down_dsn = _sqlite_dsn(down_dir / "ingest_trigger.db")
    app_down, _repo_down, _ = _build_test_app(down_dir, queue=_FailingQueue())
    run_upgrade(down_dsn)
    payload = _valid_ingest_payload()

    with TestClient(app_down) as client:
        err_res = client.post(
            "/internal/v1/ingest",
            json=payload,
            headers={**_AUTH_HEADERS, "X-Request-Id": "req-queue-down"},
        )

    assert err_res.status_code == 503
    assert err_res.json()["errorCode"] == ContractErrorCode.RAG_STORE_UNAVAILABLE.value
    assert err_res.json()["retryable"] is True
    assert "redis-top-secret" not in err_res.text

    down_engine = create_rag_engine(down_dsn)
    try:
        with session_scope(create_session_factory(down_engine)) as session:
            job_count = session.scalar(select(func.count()).select_from(RagIndexingJob))
            registry_count = session.scalar(select(func.count()).select_from(RagIndexRegistry))
            assert job_count == 0
            assert registry_count == 0
    finally:
        down_engine.dispose()

    # Transient failure followed by retry ends with exactly one job and one queue entry.
    (tmp_path / "recover").mkdir(parents=True, exist_ok=True)
    recover_queue = _RecoveringQueue()
    app_recover, repo_recover, _ = _build_test_app(tmp_path / "recover", queue=recover_queue)
    payload_recover = _valid_ingest_payload()

    with TestClient(app_recover) as client:
        first_fail = client.post(
            "/internal/v1/ingest",
            json=payload_recover,
            headers={**_AUTH_HEADERS, "X-Request-Id": "req-recover-1"},
        )
        retry_ok = client.post(
            "/internal/v1/ingest",
            json=payload_recover,
            headers={**_AUTH_HEADERS, "X-Request-Id": "req-recover-2"},
        )

    assert first_fail.status_code == 503
    assert retry_ok.status_code == 202
    assert retry_ok.json()["deduplicated"] is False
    assert len(recover_queue.snapshot_items()) == 1
    assert repo_recover.get_job(retry_ok.json()["jobId"]) is not None


async def test_concurrent_identical_requests_and_redis_lua_dedup(tmp_path: Path) -> None:
    # 1. Verify RedisIngestionQueue atomic Lua SET-NX + RPUSH & credential redaction.
    fake_redis = _FakeAsyncRedis()
    redis_queue = RedisIngestionQueue(
        "redis://:topsecret@127.0.0.1:6379/0",
        client=fake_redis,  # type: ignore[arg-type]
    )
    msg = RagIngestQueueMessage(
        job_id="job-lua-1",
        idempotency_key="ingest:lua:1",
        request_id="req-lua-1",
        action="index",
        school_id=str(uuid4()),
        space_id=str(uuid4()),
        document_id=str(uuid4()),
        version_id=str(uuid4()),
        version_no=1,
        collection_id="col-1",
        storage_key="spaces/s1/v1.pdf",
        mime_type="application/pdf",
        checksum="b" * 64,
        enqueued_at="2026-12-06T12:00:00Z",  # type: ignore[arg-type]
    )
    assert await redis_queue.enqueue(msg) is True
    assert await redis_queue.enqueue(msg) is False
    assert await redis_queue.queue_length() == 1
    stored_json = json.loads(fake_redis.lists[redis_queue.queue_key][0])
    assert stored_json["jobId"] == "job-lua-1"
    assert stored_json["requestId"] == "req-lua-1"

    broken_redis = RedisIngestionQueue(
        "redis://:secret-pw@redis:6379/0",
        client=_FakeAsyncRedis(fail_eval=True),  # type: ignore[arg-type]
    )
    with pytest.raises(IngestionQueueError) as exc_info:
        await broken_redis.enqueue(msg)
    assert "secret-pw" not in str(exc_info.value)

    # 2. Verify concurrent HTTP calls with the same idempotencyKey produce 1 job + 1 queue entry.
    (tmp_path / "conc").mkdir(parents=True, exist_ok=True)
    app, _repo, conc_queue = _build_test_app(tmp_path / "conc")
    payload = _valid_ingest_payload(action="reindex")

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
        responses = await asyncio.gather(
            *(
                client.post(
                    "/internal/v1/ingest",
                    json=payload,
                    headers={**_AUTH_HEADERS, "X-Request-Id": f"req-conc-{idx}"},
                )
                for idx in range(5)
            )
        )

    assert all(res.status_code == 202 for res in responses)
    job_ids = {res.json()["jobId"] for res in responses}
    assert len(job_ids) == 1
    dedup_flags = [res.json()["deduplicated"] for res in responses]
    assert dedup_flags.count(False) == 1
    assert dedup_flags.count(True) == 4
    assert await conc_queue.queue_length() == 1


def test_ingest_returns_503_when_relational_store_unconfigured(tmp_path: Path) -> None:
    app = create_app(
        settings=RagSettings(
            _env_file=None,
            app_env="test",
            service_token=SecretStr(_TEST_SERVICE_TOKEN),
            relational_store_url=None,
        ),
        probes=[],
        ingestion_queue=InMemoryIngestionQueue(),
    )
    with TestClient(app) as client:
        res = client.post(
            "/internal/v1/ingest",
            json=_valid_ingest_payload(),
            headers=_AUTH_HEADERS,
        )
    assert res.status_code == 503
    assert res.json()["errorCode"] == ContractErrorCode.RAG_STORE_UNAVAILABLE.value
    del tmp_path


def test_ingest_never_requeues_already_claimed_or_completed_job(tmp_path: Path) -> None:
    app, repo, queue = _build_test_app(tmp_path)
    payload = _valid_ingest_payload()

    with TestClient(app) as client:
        first = client.post("/internal/v1/ingest", json=payload, headers=_AUTH_HEADERS)
        assert first.status_code == 202
        job_id = first.json()["jobId"]

        repo.claim_indexing_job(job_id, worker_id="worker-226-sim")
        # Simulate worker already popped the queue message / Redis dedup key expired.
        queue._items.clear()
        queue._enqueued_job_ids.clear()

        replay = client.post("/internal/v1/ingest", json=payload, headers=_AUTH_HEADERS)

    assert replay.status_code == 202
    assert replay.json()["jobId"] == job_id
    assert replay.json()["deduplicated"] is True
    assert len(queue.snapshot_items()) == 0


async def test_delete_and_reindex_cancel_obsolete_jobs_in_db_and_redis(tmp_path: Path) -> None:
    # 1. Verify RedisIngestionQueue retries transient disconnect and writes cancel markers.
    recovering_redis = _FakeAsyncRedis(fail_eval_once=True)
    redis_queue = RedisIngestionQueue(
        "redis://127.0.0.1:6379/0",
        retry_attempts=2,
        retry_delay_seconds=0.0,
        client=recovering_redis,  # type: ignore[arg-type]
    )
    msg = RagIngestQueueMessage(
        job_id="job-retry-redis-1",
        idempotency_key="ingest:retry-redis:1",
        request_id="req-retry-redis-1",
        action="index",
        school_id=str(uuid4()),
        space_id=str(uuid4()),
        document_id=str(uuid4()),
        version_id=str(uuid4()),
        version_no=1,
        collection_id="col-1",
        storage_key="spaces/s1/v1.pdf",
        mime_type="application/pdf",
        checksum="c" * 64,
        language_hint="fr",
        enqueued_at="2026-12-06T12:00:00Z",  # type: ignore[arg-type]
    )
    assert await redis_queue.enqueue(msg) is True
    assert recovering_redis.eval_calls == 2
    assert msg.language_hint == "fr"
    assert await redis_queue.mark_jobs_canceled(["job-retry-redis-1"], reason="delete") == 1
    assert await redis_queue.is_job_canceled("job-retry-redis-1") is True
    assert await redis_queue.is_job_canceled("job-unknown") is False

    # 2. Verify newer version reindex supersedes prior version, and delete cancels all active jobs.
    (tmp_path / "cancel_flow").mkdir(parents=True, exist_ok=True)
    app, repo, queue = _build_test_app(tmp_path / "cancel_flow")
    doc_id = str(uuid4())
    school_id = str(uuid4())
    space_id = str(uuid4())
    ver1 = str(uuid4())
    ver2 = str(uuid4())

    with TestClient(app) as client:
        v1_res = client.post(
            "/internal/v1/ingest",
            json=_valid_ingest_payload(
                documentId=doc_id,
                schoolId=school_id,
                spaceId=space_id,
                versionId=ver1,
                versionNo=1,
                idempotencyKey=f"ingest:{doc_id}:{ver1}:1",
            ),
            headers=_AUTH_HEADERS,
        )
        assert v1_res.status_code == 202
        v1_job_id = v1_res.json()["jobId"]

        v2_res = client.post(
            "/internal/v1/ingest",
            json=_valid_ingest_payload(
                action="reindex",
                documentId=doc_id,
                schoolId=school_id,
                spaceId=space_id,
                versionId=ver2,
                versionNo=2,
                idempotencyKey=f"ingest:{doc_id}:{ver2}:2",
            ),
            headers=_AUTH_HEADERS,
        )
        assert v2_res.status_code == 202
        v2_job_id = v2_res.json()["jobId"]

        # v1 was superseded by v2; v2 stays pending.
        v1_job = repo.get_job(v1_job_id)
        v2_job = repo.get_job(v2_job_id)
        assert v1_job is not None and v1_job.status == "canceled"
        assert v1_job.error_code == "RAG_JOB_CANCELED"
        assert repo.is_job_canceled(v1_job_id) is True
        assert await queue.is_job_canceled(v1_job_id) is True
        assert v2_job is not None and v2_job.status == "pending"
        assert await queue.is_job_canceled(v2_job_id) is False

        del_res = client.post(
            "/internal/v1/ingest",
            json=_valid_ingest_payload(
                action="delete",
                documentId=doc_id,
                schoolId=school_id,
                spaceId=space_id,
                versionId=ver2,
                versionNo=2,
                idempotencyKey=f"delete:{doc_id}:2",
            ),
            headers=_AUTH_HEADERS,
        )
        assert del_res.status_code == 202
        del_job_id = del_res.json()["jobId"]

        v2_after_delete = repo.get_job(v2_job_id)
        del_job = repo.get_job(del_job_id)
        assert v2_after_delete is not None and v2_after_delete.status == "canceled"
        assert await queue.is_job_canceled(v2_job_id) is True
        assert del_job is not None and del_job.status == "pending"
        assert await queue.is_job_canceled(del_job_id) is False
