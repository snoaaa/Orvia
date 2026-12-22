"""Tests for Docker Compose stack definition, read-only S3 probe, and worker runtime (#213)."""

from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import time
from datetime import UTC, datetime
from pathlib import Path

import httpx
import pytest
import yaml
from pydantic import SecretStr, ValidationError

from orvia_rag.core import RagSettings
from orvia_rag.healthcheck import run_healthcheck
from orvia_rag.main import build_default_probes
from orvia_rag.stores import ObjectStorageProbe
from orvia_rag.stores.object_storage.probe import build_s3_list_headers
from orvia_rag.support.observability import JsonLogFormatter, redact_credentials
from orvia_rag.workers import (
    evaluate_worker_heartbeat,
    run_worker_healthcheck,
    run_worker_service,
)
from tests.helpers import StaticProbe

_REPO_ROOT = Path(__file__).resolve().parents[2]
_COMPOSE_PATH = _REPO_ROOT / "compose.yaml"
_ROOT_ENV_EXAMPLE_PATH = _REPO_ROOT / ".env.example"
_RAG_ENV_EXAMPLE_PATH = _REPO_ROOT / "rag" / ".env.example"
_ROOT_README_PATH = _REPO_ROOT / "README.md"
_RAG_README_PATH = _REPO_ROOT / "rag" / "README.md"
_DECISION_DOC_PATH = _REPO_ROOT / "docs" / "decisions" / "rag-docker-compose.md"


def _parse_env_file(path: Path) -> dict[str, str]:
    entries: dict[str, str] = {}
    for raw_line in path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, val = line.split("=", 1)
        entries[key.strip()] = val.strip()
    return entries


def test_compose_file_defines_required_services_volumes_networks_and_healthchecks() -> None:
    assert _COMPOSE_PATH.is_file()
    compose = yaml.safe_load(_COMPOSE_PATH.read_text(encoding="utf-8"))

    services = compose["services"]
    expected_services = {
        "mysql-rag",
        "redis",
        "qdrant",
        "minio",
        "minio-init",
        "clamav",
        "rag-migrate",
        "rag",
        "rag-worker",
    }
    assert expected_services.issubset(services.keys())

    # Every long-running container has a healthcheck and resource limits.
    long_running = ("mysql-rag", "redis", "qdrant", "minio", "clamav", "rag", "rag-worker")
    for name in long_running:
        svc = services[name]
        assert "healthcheck" in svc, f"{name} is missing a Docker healthcheck"
        assert svc["healthcheck"]["test"]
        assert "limits" in svc.get("deploy", {}).get("resources", {}), (
            f"{name} should document container CPU/memory limits"
        )

    # All published host ports bind exclusively to loopback 127.0.0.1 (never public 0.0.0.0).
    for name, svc in services.items():
        for port_mapping in svc.get("ports", []):
            assert str(port_mapping).startswith("127.0.0.1:"), (
                f"{name} publishes non-loopback host port: {port_mapping}"
            )
    assert "ports" not in services["rag-worker"]

    # Runtime feature toggles (#241, #270) are forwarded via x-rag-environment.
    rag_env = compose["x-rag-environment"]
    for key in (
        "RAG_QUERY_EXPANSION_ENABLED",
        "RAG_GROUNDEDNESS_CHECK_ENABLED",
        "RAG_GROUNDEDNESS_CHECK_MODE",
        "RAG_GROUNDEDNESS_CHECK_TIMEOUT_SECONDS",
        "RAG_GROUNDEDNESS_MIN_SUPPORTED_RATIO",
        "RAG_GROUNDEDNESS_ON_FAILURE",
    ):
        assert key in rag_env, f"{key} missing from x-rag-environment"

    # Persistent named volumes exist for stateful backing stores.
    volumes = set(compose["volumes"].keys())
    assert {"mysql_rag_data", "redis_data", "qdrant_data", "minio_data", "clamav_data"}.issubset(
        volumes
    )

    # RAG API & worker wait on healthy stores + completed init containers, mount api/storage :ro.
    for rag_svc_name in ("rag", "rag-worker"):
        svc = services[rag_svc_name]
        deps = svc["depends_on"]
        assert deps["mysql-rag"]["condition"] == "service_healthy"
        assert deps["redis"]["condition"] == "service_healthy"
        assert deps["qdrant"]["condition"] == "service_healthy"
        assert deps["minio"]["condition"] == "service_healthy"
        assert deps["clamav"]["condition"] == "service_healthy"
        assert deps["minio-init"]["condition"] == "service_completed_successfully"
        assert deps["rag-migrate"]["condition"] == "service_completed_successfully"
        assert "./api/storage:/data/api-storage:ro" in svc.get("volumes", [])

    # Read-only MinIO policy permits only read/list actions and forbids write/delete/admin.
    minio_init_cmd = "\n".join(services["minio-init"]["command"])
    assert "s3:GetObject" in minio_init_cmd
    assert "s3:ListBucket" in minio_init_cmd
    assert "s3:GetBucketLocation" in minio_init_cmd
    assert "s3:PutObject" not in minio_init_cmd
    assert "s3:DeleteObject" not in minio_init_cmd
    assert "orvia-rag-readonly" in minio_init_cmd

    # Compose passes schema verification and readiness healthcheck cleanly.
    assert services["rag"]["healthcheck"]["test"] == [
        "CMD",
        "python",
        "-m",
        "orvia_rag.healthcheck",
        "--ready",
    ]
    assert services["rag-worker"]["healthcheck"]["test"] == [
        "CMD",
        "python",
        "-m",
        "orvia_rag.workers.healthcheck",
    ]


def test_example_env_files_have_no_secrets_and_align_with_compose() -> None:
    assert _ROOT_ENV_EXAMPLE_PATH.is_file()
    assert _RAG_ENV_EXAMPLE_PATH.is_file()

    root_env = _parse_env_file(_ROOT_ENV_EXAMPLE_PATH)
    rag_env = _parse_env_file(_RAG_ENV_EXAMPLE_PATH)

    secret_keys_in_root = (
        "RAG_SERVICE_TOKEN",
        "RAG_BACKEND_CALLBACK_TOKEN",
        "MYSQL_RAG_PASSWORD",
        "MYSQL_RAG_ROOT_PASSWORD",
        "REDIS_PASSWORD",
        "MINIO_ROOT_PASSWORD",
        "RAG_OBJECT_STORAGE_SECRET_KEY",
        "DEEPSEEK_API_KEY",
    )
    for key in secret_keys_in_root:
        assert key in root_env, f"Missing {key} in root .env.example"
        assert root_env[key] == "", f"Secret {key} must be empty in .env.example"

    for key in (
        "RAG_SERVICE_TOKEN",
        "RAG_BACKEND_CALLBACK_TOKEN",
        "RAG_OBJECT_STORAGE_SECRET_KEY",
        "DEEPSEEK_API_KEY",
    ):
        assert key in rag_env
        assert rag_env[key] == ""

    # No committed sk-* or Bearer tokens in compose or env templates.
    for file_path in (_COMPOSE_PATH, _ROOT_ENV_EXAMPLE_PATH, _RAG_ENV_EXAMPLE_PATH):
        text = file_path.read_text(encoding="utf-8")
        assert not re.search(r"\bsk-[A-Za-z0-9_-]{8,}\b", text)
        assert "Bearer " not in text


def test_documentation_covers_compose_ram_cpu_readonly_and_data_reset() -> None:
    root_readme = _ROOT_README_PATH.read_text(encoding="utf-8")
    rag_readme = _RAG_README_PATH.read_text(encoding="utf-8")
    decision_doc = _DECISION_DOC_PATH.read_text(encoding="utf-8")

    assert "docker compose up" in root_readme
    assert "docker compose down -v" in root_readme
    assert "orvia-rag-readonly" in root_readme
    assert "RAM" in root_readme and "CPU" in root_readme

    assert "docker compose up" in rag_readme
    assert "docker compose down -v" in rag_readme
    assert "rag-docker-compose.md" in rag_readme

    assert "orvia-rag-readonly" in decision_doc
    assert "docker compose down -v" in decision_doc


def test_settings_and_privacy_enforce_readonly_s3_credentials_and_redaction() -> None:
    with pytest.raises(ValidationError):
        RagSettings(
            _env_file=None,
            object_storage_mode="s3",
            object_storage_require_credentials=True,
        )

    valid = RagSettings(
        _env_file=None,
        object_storage_mode="s3",
        object_storage_bucket="orvia-documents",
        object_storage_access_key="orvia-rag-ro",
        object_storage_secret_key=SecretStr("super-secret-minio-ro-key"),
        object_storage_require_credentials=True,
        relational_store_verify_schema=True,
    )
    assert valid.resolved_object_storage_credentials() == (
        "orvia-rag-ro",
        "super-secret-minio-ro-key",
    )
    assert "super-secret-minio-ro-key" not in repr(valid)

    probes = build_default_probes(valid)
    probe_names = [probe.name for probe in probes]
    assert probe_names == ["relational_store", "vector_store", "cache_store", "object_storage"]

    redacted = redact_credentials(
        "RAG_OBJECT_STORAGE_SECRET_KEY=ro-secret-99 MINIO_ROOT_PASSWORD=rootpass99 "
        "MYSQL_RAG_PASSWORD=mysqlpass99 REDIS_PASSWORD=redispass99"
    )
    for leaked in ("ro-secret-99", "rootpass99", "mysqlpass99", "redispass99"):
        assert leaked not in redacted


async def test_object_storage_s3_probe_signs_list_request_and_handles_auth_failures() -> None:
    fixed_time = datetime(2026, 12, 6, 12, 0, 0, tzinfo=UTC)
    url, headers = build_s3_list_headers(
        endpoint_url="http://minio:9000",
        bucket="orvia-documents",
        access_key="orvia-rag-ro",
        secret_key="minio-secret-test-key",
        region="us-east-1",
        now=fixed_time,
    )
    assert url == "http://minio:9000/orvia-documents?list-type=2&max-keys=1"
    assert headers["x-amz-date"] == "20261206T120000Z"
    assert headers["Authorization"].startswith(
        "AWS4-HMAC-SHA256 Credential=orvia-rag-ro/20261206/us-east-1/s3/aws4_request, "
        "SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature="
    )

    seen_auth_headers: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/minio/health/live":
            return httpx.Response(200, text="OK")
        if request.url.path == "/orvia-documents":
            auth = request.headers.get("Authorization", "")
            seen_auth_headers.append(auth)
            if "orvia-rag-ro" in auth:
                return httpx.Response(200, text="<ListBucketResult/>")
            return httpx.Response(403, text="AccessDenied")
        if request.url.path == "/missing-bucket":
            return httpx.Response(404, text="NoSuchBucket")
        return httpx.Response(500)

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        ok_probe = ObjectStorageProbe(
            "s3",
            endpoint_url="http://minio:9000",
            bucket="orvia-documents",
            access_key="orvia-rag-ro",
            secret_key="secret-12345678",
            require_credentials=True,
            http_client=client,
        )
        ok_report = await ok_probe.check()

        bad_creds_probe = ObjectStorageProbe(
            "s3",
            endpoint_url="http://minio:9000",
            bucket="orvia-documents",
            access_key="wrong-user",
            secret_key="wrong-secret-key",
            require_credentials=True,
            http_client=client,
        )
        bad_creds_report = await bad_creds_probe.check()

        missing_bucket_probe = ObjectStorageProbe(
            "s3",
            endpoint_url="http://minio:9000",
            bucket="missing-bucket",
            access_key="orvia-rag-ro",
            secret_key="secret-12345678",
            require_credentials=True,
            http_client=client,
        )
        missing_bucket_report = await missing_bucket_probe.check()

    assert ok_report.status == "ok"
    assert "orvia-documents" in (ok_report.detail or "")
    assert len(seen_auth_headers) == 2

    assert bad_creds_report.status == "unreachable"
    assert "403" in (bad_creds_report.detail or "")
    assert "wrong-secret-key" not in (bad_creds_report.detail or "")

    assert missing_bucket_report.status == "unreachable"
    assert "404" in (missing_bucket_report.detail or "")

    missing_cfg = await ObjectStorageProbe(
        "s3",
        endpoint_url="http://minio:9000",
        require_credentials=True,
    ).check()
    assert missing_cfg.status == "misconfigured"


def test_http_healthcheck_ready_flag_probes_readiness_endpoint(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("RAG_SERVICE_TOKEN", "compose-hc-token")
    seen_paths: list[str] = []

    def ok_handler(request: httpx.Request) -> httpx.Response:
        seen_paths.append(request.url.path)
        return httpx.Response(200, json={"status": "ready"})

    def not_ready_handler(request: httpx.Request) -> httpx.Response:
        seen_paths.append(request.url.path)
        return httpx.Response(503, json={"status": "not_ready"})

    assert run_healthcheck(transport=httpx.MockTransport(ok_handler), check_readiness=True) == 0
    assert (
        run_healthcheck(transport=httpx.MockTransport(not_ready_handler), check_readiness=True) == 1
    )
    assert seen_paths == ["/internal/v1/ready", "/internal/v1/ready"]


async def test_worker_runtime_writes_heartbeat_logs_request_id_and_cleans_up(
    tmp_path: Path,
) -> None:
    heartbeat_path = tmp_path / "worker-heartbeat.json"
    settings = RagSettings(
        _env_file=None,
        app_env="test",
        worker_id="rag-worker-test",
        worker_poll_interval_seconds=0.2,
        worker_heartbeat_path=heartbeat_path,
        worker_heartbeat_max_age_seconds=30.0,
    )

    worker_logger = logging.getLogger("orvia_rag.worker")
    records: list[logging.LogRecord] = []

    class CaptureHandler(logging.Handler):
        def emit(self, record: logging.LogRecord) -> None:
            records.append(record)

    handler = CaptureHandler()
    worker_logger.addHandler(handler)
    worker_logger.setLevel(logging.INFO)

    stop_event = asyncio.Event()
    ready_event = asyncio.Event()
    probes = [
        StaticProbe("relational_store"),
        StaticProbe("vector_store"),
        StaticProbe("cache_store"),
        StaticProbe("object_storage"),
    ]

    async def _stop_after_heartbeat() -> None:
        await asyncio.wait_for(ready_event.wait(), timeout=5.0)
        assert heartbeat_path.is_file()
        assert run_worker_healthcheck(settings=settings) == 0
        stop_event.set()

    try:
        await asyncio.gather(
            run_worker_service(
                settings,
                stop_event=stop_event,
                ready_event=ready_event,
                probes=probes,
            ),
            _stop_after_heartbeat(),
        )
    finally:
        worker_logger.removeHandler(handler)

    # Shutdown cleans up heartbeat file so stopped workers do not look healthy.
    assert not heartbeat_path.exists()
    assert run_worker_healthcheck(settings=settings) == 1

    formatter = JsonLogFormatter()
    parsed = [json.loads(formatter.format(rec)) for rec in records]
    stages = {item.get("stage"): item for item in parsed}
    assert {"worker_startup", "worker_readiness", "worker_shutdown"}.issubset(stages.keys())
    for stage_name in ("worker_startup", "worker_readiness", "worker_shutdown"):
        entry = stages[stage_name]
        assert entry["worker_id"] == "rag-worker-test"
        assert isinstance(entry["request_id"], str) and len(entry["request_id"]) > 0


def test_worker_healthcheck_rejects_stale_not_ready_or_dead_pid(tmp_path: Path) -> None:
    heartbeat_path = tmp_path / "hb.json"
    now = time.time()

    heartbeat_path.write_text(
        json.dumps(
            {
                "pid": os.getpid(),
                "worker_id": "w1",
                "status": "ready",
                "updated_at_epoch": now,
            }
        ),
        encoding="utf-8",
    )
    ok, _ = evaluate_worker_heartbeat(heartbeat_path, max_age_seconds=45.0, now_epoch=now + 5.0)
    assert ok is True

    stale, reason = evaluate_worker_heartbeat(
        heartbeat_path,
        max_age_seconds=45.0,
        now_epoch=now + 60.0,
    )
    assert stale is False
    assert "stale" in reason

    heartbeat_path.write_text(
        json.dumps(
            {
                "pid": os.getpid(),
                "worker_id": "w1",
                "status": "not_ready",
                "updated_at_epoch": now,
            }
        ),
        encoding="utf-8",
    )
    not_ready, _ = evaluate_worker_heartbeat(heartbeat_path, max_age_seconds=45.0, now_epoch=now)
    assert not_ready is False

    heartbeat_path.write_text(
        json.dumps(
            {
                "pid": 999_999_999,
                "worker_id": "w1",
                "status": "ready",
                "updated_at_epoch": now,
            }
        ),
        encoding="utf-8",
    )
    dead_pid, _ = evaluate_worker_heartbeat(heartbeat_path, max_age_seconds=45.0, now_epoch=now)
    assert dead_pid is False
