"""Tests for /internal/v1 auth, token rotation, logging, and backend callbacks (#216)."""

import json
import logging
from pathlib import Path
from uuid import uuid4

import httpx
import pytest
from fastapi.testclient import TestClient
from pydantic import SecretStr

from orvia_rag.contracts import RagVersionStatusCallback
from orvia_rag.core import (
    API_VERSION_HEADER,
    SERVICE_TOKEN_HEADER,
    BackendCallbackClient,
    BackendCallbackConfigError,
    BackendCallbackError,
    RagSettings,
    verify_service_token,
)
from orvia_rag.core.security import is_protected_internal_path
from orvia_rag.healthcheck import run_healthcheck
from orvia_rag.main import create_app
from orvia_rag.support.observability import JsonLogFormatter, redact_credentials


def test_every_internal_v1_route_refuses_missing_or_wrong_tokens_uniformly() -> None:
    app = create_app(
        settings=RagSettings(
            _env_file=None,
            app_env="test",
            service_token=SecretStr("real-secret-token"),
            backend_callback_token=SecretStr("distinct-callback-secret"),
        ),
        probes=[],
    )

    unauthenticated_bodies: list[dict[str, object]] = []
    with TestClient(app) as client:
        cases: list[tuple[str, dict[str, str]]] = [
            ("/internal/v1/health", {}),
            ("/internal/v1/ready", {}),
            ("/internal/v1/contracts", {}),
            ("/internal/v1/contracts/schema", {}),
            ("/internal/v1/openapi.json", {}),
            ("/internal/v1/docs", {}),
            ("/internal/v1/nonexistent", {}),
            ("/internal/v2/health", {}),
            ("/foo/../internal/v1/health", {}),
            ("/internal/v1//health", {}),
            ("///internal/v1/health", {}),
            ("/internal/v1/health", {"Authorization": "Basic dXNlcjpwYXNz"}),
            ("/internal/v1/health", {"Authorization": "Bearer   "}),
            ("/internal/v1/health", {"Authorization": "Bearer wrong-secret-token"}),
            # Distinct outbound callback token must never authenticate inbound calls.
            ("/internal/v1/health", {"Authorization": "Bearer distinct-callback-secret"}),
            # Conflicting dual headers must be refused identically.
            (
                "/internal/v1/health",
                {
                    "Authorization": "Bearer real-secret-token",
                    SERVICE_TOKEN_HEADER: "other-secret",
                },
            ),
        ]

        for path, extra_headers in cases:
            res = client.get(
                path,
                headers={"X-Request-Id": "req-auth-uniform", **extra_headers},
            )
            assert res.status_code == 401
            assert res.headers["WWW-Authenticate"] == "Bearer"
            assert res.headers[API_VERSION_HEADER] == "1.0"
            assert res.headers["X-Request-Id"] == "req-auth-uniform"
            unauthenticated_bodies.append(res.json())

    # Every refusal reason produces the exact same response payload.
    expected = {
        "contractVersion": "1.0",
        "errorCode": "RAG_UNAUTHORIZED",
        "message": "Invalid or missing service authentication token.",
        "requestId": "req-auth-uniform",
        "retryable": False,
        "details": [],
    }
    assert all(body == expected for body in unauthenticated_bodies)
    assert is_protected_internal_path("//internal/v1/health", "/internal/v1") is True
    assert is_protected_internal_path("/foo/../internal/v1/health", "/internal/v1") is True
    assert is_protected_internal_path("/internal/v2/health", "/internal/v1") is True
    assert is_protected_internal_path("/public", "/internal/v1") is False


def test_fail_closed_when_no_service_token_is_configured() -> None:
    app = create_app(settings=RagSettings(_env_file=None, app_env="test"), probes=[])
    with TestClient(app) as client:
        no_hdr = client.get("/internal/v1/health")
        any_hdr = client.get("/internal/v1/health", headers={"Authorization": "Bearer anything"})

    assert no_hdr.status_code == 401
    assert any_hdr.status_code == 401
    assert no_hdr.json()["errorCode"] == "RAG_UNAUTHORIZED"
    assert any_hdr.json()["errorCode"] == "RAG_UNAUTHORIZED"


def test_auth_failure_logs_request_id_without_leaking_tokens() -> None:
    app = create_app(
        settings=RagSettings(
            _env_file=None,
            app_env="test",
            service_token=SecretStr("ultra-secret-valid-token"),
        ),
        probes=[],
    )
    sec_logger = logging.getLogger("orvia_rag.security")
    records: list[logging.LogRecord] = []

    class CaptureHandler(logging.Handler):
        def emit(self, record: logging.LogRecord) -> None:
            records.append(record)

    handler = CaptureHandler()
    sec_logger.addHandler(handler)
    leaked_attempt = "super-sensitive-attacker-attempt-123"
    try:
        with TestClient(app) as client:
            res = client.get(
                "/internal/v1/health",
                headers={
                    "Authorization": f"Bearer {leaked_attempt}",
                    "X-Request-Id": "req-sec-audit-77",
                },
            )
    finally:
        sec_logger.removeHandler(handler)

    assert res.status_code == 401
    formatter = JsonLogFormatter()
    formatted_logs = [formatter.format(rec) for rec in records]
    assert len(formatted_logs) >= 1
    parsed = json.loads(formatted_logs[-1])
    assert parsed["request_id"] == "req-sec-audit-77"
    assert parsed["stage"] == "service_auth"
    assert parsed["error_code"] == "RAG_UNAUTHORIZED"
    assert parsed["status_code"] == 401
    assert parsed["result"] == "denied"
    combined = "\n".join(formatted_logs)
    assert leaked_attempt not in combined
    assert "ultra-secret-valid-token" not in combined

    masked = redact_credentials("Failed with X-Service-Token: abc123 and RAG_SERVICE_TOKEN=xyz789")
    assert "abc123" not in masked
    assert "xyz789" not in masked


def test_token_rotation_via_previous_and_live_secret_file(tmp_path: Path) -> None:
    token_file = tmp_path / "rotated-tokens.txt"
    token_file.write_text("# active rotation keys\nkey-v1\n", encoding="utf-8")

    app = create_app(
        settings=RagSettings(
            _env_file=None,
            app_env="test",
            service_token=SecretStr("env-current"),
            service_token_previous=SecretStr("env-prev"),
            service_token_file=token_file,
        ),
        probes=[],
    )

    with TestClient(app) as client:
        # Both primary, previous, and file tokens work cleanly.
        assert (
            client.get(
                "/internal/v1/health", headers={"Authorization": "bearer env-current"}
            ).status_code
            == 200
        )
        assert (
            client.get(
                "/internal/v1/health", headers={SERVICE_TOKEN_HEADER: "env-prev"}
            ).status_code
            == 200
        )
        assert (
            client.get(
                "/internal/v1/health", headers={"Authorization": "Bearer key-v1"}
            ).status_code
            == 200
        )

        # Rotate file to overlap key-v1 and key-v2 without restarting app.
        token_file.write_text("key-v1\nkey-v2\n", encoding="utf-8")
        assert (
            client.get(
                "/internal/v1/health", headers={"Authorization": "Bearer key-v2"}
            ).status_code
            == 200
        )

        # Drop key-v1 cleanly after rollout finishes.
        token_file.write_text("key-v2\n", encoding="utf-8")
        assert (
            client.get(
                "/internal/v1/health", headers={"Authorization": "Bearer key-v1"}
            ).status_code
            == 401
        )
        assert (
            client.get(
                "/internal/v1/health", headers={"Authorization": "Bearer key-v2"}
            ).status_code
            == 200
        )

    assert verify_service_token("key-v2", ("key-v2",)) is True
    assert verify_service_token(None, ("key-v2",)) is False


def test_openapi_security_scheme_and_no_permissive_cors() -> None:
    app = create_app(
        settings=RagSettings(
            _env_file=None,
            app_env="test",
            service_token=SecretStr("openapi-token"),
        ),
        probes=[],
    )
    with TestClient(app) as client:
        openapi_res = client.get(
            "/internal/v1/openapi.json",
            headers={"Authorization": "Bearer openapi-token"},
        )
        assert openapi_res.status_code == 200
        assert openapi_res.headers[API_VERSION_HEADER] == "1.0"
        assert "access-control-allow-origin" not in {
            k.lower(): v for k, v in openapi_res.headers.items()
        }
        schema = openapi_res.json()
        assert "ServiceBearerAuth" in schema["components"]["securitySchemes"]
        assert schema["security"] == [{"ServiceBearerAuth": []}]


async def test_backend_callback_client_sends_distinct_token_and_redacts_errors() -> None:
    with pytest.raises(BackendCallbackConfigError):
        BackendCallbackClient(RagSettings(_env_file=None, app_env="test"))

    with pytest.raises(BackendCallbackConfigError):
        BackendCallbackClient(
            RagSettings(
                _env_file=None,
                app_env="test",
                backend_callback_url="http://api.internal:3000",
            )
        )

    captured_requests: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        captured_requests.append(request)
        if request.url.path.endswith("/status-fail"):
            return httpx.Response(503, json={"message": "unavailable"})
        return httpx.Response(200, json={"ok": True})

    settings = RagSettings(
        _env_file=None,
        app_env="test",
        service_token=SecretStr("inbound-only-token"),
        backend_callback_token=SecretStr("outbound-only-callback-token"),
        backend_callback_url="http://api.internal:3000",
    )

    transport = httpx.MockTransport(handler)
    async with httpx.AsyncClient(transport=transport) as http_client:
        client = BackendCallbackClient(settings, http_client=http_client)
        ver_id = str(uuid4())
        cb_payload = RagVersionStatusCallback(
            job_id="job-1",
            document_id=str(uuid4()),
            version_id=ver_id,
            status="available",
            page_count=4,
        )
        ok_res = await client.post_version_status(
            ver_id,
            cb_payload,
            request_id="req-cb-001",
        )
        assert ok_res.status_code == 200
        assert len(captured_requests) == 1
        sent = captured_requests[0]
        assert (
            str(sent.url)
            == f"http://api.internal:3000/internal/v1/documents/versions/{ver_id}/status"
        )
        assert sent.headers["Authorization"] == "Bearer outbound-only-callback-token"
        assert sent.headers["X-Request-Id"] == "req-cb-001"
        assert sent.headers["X-Orvia-Contract-Version"] == "1.0"

        with pytest.raises(BackendCallbackError) as exc_info:
            await client.post_status("/internal/v1/status-fail", {"status": "error"})
        assert exc_info.value.status_code == 503
        assert "outbound-only-callback-token" not in str(exc_info.value)


def test_container_healthcheck_uses_active_service_token(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("RAG_SERVICE_TOKEN", raising=False)
    monkeypatch.delenv("RAG_SERVICE_TOKEN_PREVIOUS", raising=False)
    monkeypatch.delenv("RAG_SERVICE_TOKENS", raising=False)
    monkeypatch.delenv("RAG_SERVICE_TOKEN_FILE", raising=False)
    assert run_healthcheck() == 1

    seen_auth: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen_auth.append(request.headers.get("Authorization", ""))
        assert str(request.url) == "http://127.0.0.1:8090/internal/v1/health"
        return httpx.Response(200, json={"status": "ok"})

    monkeypatch.setenv("RAG_SERVICE_TOKEN", "docker-hc-token")
    assert run_healthcheck(transport=httpx.MockTransport(handler)) == 0
    assert seen_auth == ["Bearer docker-hc-token"]
