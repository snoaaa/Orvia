"""Tests for structured JSON logs, X-Request-Id propagation, and redaction."""

import json
import logging

from fastapi.testclient import TestClient
from pydantic import SecretStr

from orvia_rag.core import RagSettings
from orvia_rag.main import create_app
from orvia_rag.support.observability import JsonLogFormatter, redact_credentials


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
