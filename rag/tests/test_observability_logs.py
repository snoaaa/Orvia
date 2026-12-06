"""Tests for structured JSON logs, X-Request-Id propagation, privacy, and worker tracing."""

import asyncio
import json
import logging
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from pydantic import SecretStr

from orvia_rag.contracts import SUPPORTED_CONTRACT_VERSION
from orvia_rag.core import RagSettings
from orvia_rag.main import create_app
from orvia_rag.support.observability import (
    JsonLogFormatter,
    async_log_stage,
    bind_request_id,
    get_logger,
    get_request_id,
    log_stage,
    redact_credentials,
    text_fingerprint,
)
from orvia_rag.workers import WorkerJobContext, run_async_worker_job, run_worker_job


def test_redact_credentials_masks_uri_passwords_and_bearer_tokens() -> None:
    masked_uri = redact_credentials("connect failed on mysql://orvia:SecretPass123@db:3306/rag")
    masked_bearer = redact_credentials("Authorization: Bearer eyJhbGciOi.fake.token rejected")

    assert "SecretPass123" not in masked_uri
    assert "mysql://orvia:***@db:3306/rag" in masked_uri
    assert "eyJhbGciOi" not in masked_bearer
    assert "Bearer ***" in masked_bearer


def test_json_formatter_emits_request_id_and_extra_fields() -> None:
    formatter = JsonLogFormatter()
    record = logging.LogRecord(
        name="orvia_rag.test",
        level=logging.INFO,
        pathname=__file__,
        lineno=10,
        msg="Connected mysql://app:pw123@localhost:3306/orvia",
        args=(),
        exc_info=None,
    )
    record.request_id = "req-json-001"
    record.stage = "readiness"
    record.duration_ms = 4.2

    parsed = json.loads(formatter.format(record))
    assert parsed["request_id"] == "req-json-001"
    assert parsed["stage"] == "readiness"
    assert parsed["duration_ms"] == 4.2
    assert "pw123" not in parsed["message"]


def test_middleware_replaces_unsafe_request_id_and_logs_request() -> None:
    app = create_app(
        settings=RagSettings(
            _env_file=None,
            app_env="test",
            service_token=SecretStr("test-observability-token"),
        ),
        probes=[],
    )
    caplog_handler = logging.getLogger("orvia_rag.http")
    records: list[logging.LogRecord] = []

    class CaptureHandler(logging.Handler):
        def emit(self, record: logging.LogRecord) -> None:
            records.append(record)

    handler = CaptureHandler()
    caplog_handler.addHandler(handler)
    try:
        with TestClient(app) as client:
            res = client.get(
                "/internal/v1/health",
                headers={
                    "Authorization": "Bearer test-observability-token",
                    "X-Request-Id": "bad header value with spaces!",
                },
            )
    finally:
        caplog_handler.removeHandler(handler)

    assert res.status_code == 200
    generated_id = res.headers["X-Request-Id"]
    assert generated_id != "bad header value with spaces!"
    assert len(generated_id) >= 8
    assert res.json()["request_id"] == generated_id

    formatter = JsonLogFormatter()
    http_logs = [
        json.loads(formatter.format(rec))
        for rec in records
        if getattr(rec, "stage", None) == "http_request"
    ]
    assert len(http_logs) >= 1
    assert http_logs[-1]["status_code"] == 200


def test_json_formatter_hashes_question_and_document_text_and_masks_secrets() -> None:
    formatter = JsonLogFormatter()
    raw_question = "Comment reinitialiser le mot de passe du portail etudiant ?"
    raw_excerpt = "Article 12: Chaque etudiant doit presenter sa carte avant le 15 septembre."
    raw_secret = "super-secret-password-99"

    expected_q_sha, expected_q_len = text_fingerprint(raw_question)
    expected_e_sha, expected_e_len = text_fingerprint(raw_excerpt)

    record = logging.LogRecord(
        name="orvia_rag.pipeline",
        level=logging.INFO,
        pathname=__file__,
        lineno=42,
        msg="Executing retrieval stage",
        args=(),
        exc_info=None,
    )
    record.request_id = "req-priv-001"
    record.stage = "retrieval"
    record.duration_ms = 12.5
    record.result = "ok"
    record.question = raw_question
    record.excerpt = raw_excerpt
    record.password = raw_secret
    record.nested = {"chunk_text": raw_excerpt, "token": "nested-secret-tok"}

    formatted = formatter.format(record)
    parsed = json.loads(formatted)

    assert raw_question not in formatted
    assert raw_excerpt not in formatted
    assert raw_secret not in formatted
    assert "nested-secret-tok" not in formatted
    assert parsed["question_sha256"] == expected_q_sha
    assert parsed["question_length"] == expected_q_len
    assert parsed["excerpt_sha256"] == expected_e_sha
    assert parsed["excerpt_length"] == expected_e_len
    assert parsed["password"] == "***"
    assert parsed["nested"]["chunk_text_sha256"] == expected_e_sha
    assert parsed["nested"]["token"] == "***"

    async def _concurrent_worker(req_id: str, delay: float) -> str | None:
        with bind_request_id(req_id):
            await asyncio.sleep(delay)
            return get_request_id()

    async def _run_concurrent() -> tuple[str | None, str | None]:
        res_a, res_b = await asyncio.gather(
            _concurrent_worker("req-async-A", 0.02),
            _concurrent_worker("req-async-B", 0.005),
        )
        return res_a, res_b

    got_a, got_b = asyncio.run(_run_concurrent())
    assert (got_a, got_b) == ("req-async-A", "req-async-B")
    assert get_request_id() is None


async def test_stage_loggers_and_worker_context_propagate_and_isolate_request_ids() -> None:
    test_logger = get_logger("orvia_rag.worker")
    records: list[logging.LogRecord] = []

    class CaptureHandler(logging.Handler):
        def emit(self, record: logging.LogRecord) -> None:
            records.append(record)

    handler = CaptureHandler()
    test_logger.addHandler(handler)
    test_logger.setLevel(logging.INFO)
    try:
        ctx_sync = WorkerJobContext.from_incoming(
            job_id="job-sync-1",
            request_id="req-trace-chain-1",
            document_id="doc-1",
            version_id="ver-1",
        )
        result_sync = run_worker_job(
            ctx_sync,
            "parsing_ocr",
            lambda: f"saw:{get_request_id()}",
        )
        assert result_sync == "saw:req-trace-chain-1"
        assert get_request_id() is None

        ctx_async = WorkerJobContext.from_incoming(
            job_id="job-async-2",
            request_id="req-trace-chain-2",
        )

        async def _async_step() -> str | None:
            async with async_log_stage(test_logger, "chunk_embedding", extra={"chunk_count": 12}):
                return get_request_id()

        result_async = await run_async_worker_job(ctx_async, "index_writer", _async_step)
        assert result_async == "req-trace-chain-2"
        assert get_request_id() is None

        with (
            pytest.raises(RuntimeError),
            bind_request_id("req-err-99"),
            log_stage(
                test_logger,
                "generation",
            ),
        ):
            raise RuntimeError("Upstream token=leak-me failed")
    finally:
        test_logger.removeHandler(handler)

    formatter = JsonLogFormatter()
    parsed = [json.loads(formatter.format(rec)) for rec in records]
    stages = {item["stage"]: item for item in parsed}
    assert stages["parsing_ocr"]["request_id"] == "req-trace-chain-1"
    assert stages["parsing_ocr"]["job_id"] == "job-sync-1"
    assert stages["parsing_ocr"]["result"] == "ok"
    assert isinstance(stages["parsing_ocr"]["duration_ms"], float)
    assert stages["chunk_embedding"]["request_id"] == "req-trace-chain-2"
    assert stages["index_writer"]["request_id"] == "req-trace-chain-2"
    assert stages["generation"]["request_id"] == "req-err-99"
    assert stages["generation"]["result"] == "error"
    assert "leak-me" not in json.dumps(parsed)


def test_http_contract_validation_logs_fingerprint_without_question_text() -> None:
    app = create_app(
        settings=RagSettings(
            _env_file=None,
            app_env="test",
            service_token=SecretStr("test-obs-token"),
        ),
        probes=[],
    )
    contracts_logger = logging.getLogger("orvia_rag.contracts")
    records: list[logging.LogRecord] = []

    class CaptureHandler(logging.Handler):
        def emit(self, record: logging.LogRecord) -> None:
            records.append(record)

    handler = CaptureHandler()
    contracts_logger.addHandler(handler)
    contracts_logger.setLevel(logging.INFO)
    sensitive_q = "Quelle est la bourse confidentielle pour Alice Dupont ?"
    expected_sha, expected_len = text_fingerprint(sensitive_q)
    try:
        with TestClient(app) as client:
            res = client.post(
                "/internal/v1/contracts/validate/query",
                headers={
                    "Authorization": "Bearer test-obs-token",
                    "X-Request-Id": "req-e2e-trace-42",
                },
                json={
                    "contractVersion": SUPPORTED_CONTRACT_VERSION,
                    "conversationId": str(uuid4()),
                    "messageId": str(uuid4()),
                    "question": sensitive_q,
                    "spaceIds": [str(uuid4())],
                    "accessFilter": {
                        "userId": str(uuid4()),
                        "schoolIds": [str(uuid4())],
                    },
                },
            )
    finally:
        contracts_logger.removeHandler(handler)

    assert res.status_code == 200
    assert res.headers["X-Request-Id"] == "req-e2e-trace-42"
    formatter = JsonLogFormatter()
    formatted = [formatter.format(rec) for rec in records]
    joined = "\n".join(formatted)
    assert "Alice Dupont" not in joined
    assert sensitive_q not in joined
    log_entry = json.loads(formatted[-1])
    assert log_entry["request_id"] == "req-e2e-trace-42"
    assert log_entry["stage"] == "contract_validate_query"
    assert log_entry["result"] == "ok"
    assert log_entry["question_sha256"] == expected_sha
    assert log_entry["question_length"] == expected_len
