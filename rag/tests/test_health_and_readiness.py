"""Tests for /internal/v1/health, /internal/v1/ready, and real store probes."""

import asyncio
from pathlib import Path

import httpx
import pytest
from fastapi.testclient import TestClient

from orvia_rag.contracts import StoreHealthReport
from orvia_rag.core import RagSettings
from orvia_rag.main import create_app
from orvia_rag.stores import (
    ClamAvProbe,
    ObjectStorageProbe,
    ReadinessRegistry,
    RelationalStoreProbe,
    VectorStoreProbe,
)
from orvia_rag.support.cache import RedisCacheProbe
from tests.helpers import StaticProbe


class HangingProbe:
    """Simulates a backing store that exceeds readiness_timeout_seconds."""

    name = "vector_store"
    required = True

    async def check(self) -> StoreHealthReport:
        await asyncio.sleep(1.0)
        return StoreHealthReport(name=self.name, status="ok", latency_ms=1000.0)


_TEST_SERVICE_TOKEN = "test-rag-service-token-216"
_AUTH_HEADERS = {"Authorization": f"Bearer {_TEST_SERVICE_TOKEN}"}


def _test_settings(**overrides: object) -> RagSettings:
    defaults: dict[str, object] = {
        "_env_file": None,
        "app_env": "test",
        "log_level": "INFO",
        "readiness_timeout_seconds": 0.5,
        "service_token": _TEST_SERVICE_TOKEN,
    }
    defaults.update(overrides)
    return RagSettings(**defaults)  # type: ignore[arg-type]


def test_health_endpoint_returns_liveness_and_request_id() -> None:
    app = create_app(settings=_test_settings(), probes=[])
    with TestClient(app) as client:
        res = client.get(
            "/internal/v1/health",
            headers={**_AUTH_HEADERS, "X-Request-Id": "req-health-123"},
        )

    assert res.status_code == 200
    assert res.headers["X-Request-Id"] == "req-health-123"
    body = res.json()
    assert body["status"] == "ok"
    assert body["service"] == "orvia-rag"
    assert body["api_prefix"] == "/internal/v1"
    assert body["request_id"] == "req-health-123"


def test_readiness_returns_200_when_every_store_is_healthy() -> None:
    probes = [
        StaticProbe("relational_store"),
        StaticProbe("vector_store"),
        StaticProbe("cache_store"),
        StaticProbe("object_storage"),
    ]
    app = create_app(settings=_test_settings(), probes=probes)
    with TestClient(app) as client:
        res = client.get("/internal/v1/ready", headers=_AUTH_HEADERS)

    assert res.status_code == 200
    body = res.json()
    assert body["status"] == "ready"
    assert set(body["stores"].keys()) == {
        "relational_store",
        "vector_store",
        "cache_store",
        "object_storage",
    }
    assert all(entry["status"] == "ok" for entry in body["stores"].values())


def test_readiness_returns_503_with_diagnostics_when_a_store_is_unreachable() -> None:
    probes = [
        StaticProbe("relational_store"),
        StaticProbe("vector_store", status="unreachable", detail="Connection refused"),
        StaticProbe("cache_store"),
        StaticProbe("object_storage"),
    ]
    app = create_app(settings=_test_settings(), probes=probes)
    with TestClient(app) as client:
        res = client.get("/internal/v1/ready", headers=_AUTH_HEADERS)

    assert res.status_code == 503
    body = res.json()
    assert body["status"] == "not_ready"
    assert body["stores"]["vector_store"]["status"] == "unreachable"
    assert body["stores"]["vector_store"]["detail"] == "Connection refused"
    assert body["stores"]["relational_store"]["status"] == "ok"


async def test_readiness_handles_probe_timeout_gracefully() -> None:
    registry = ReadinessRegistry(
        [StaticProbe("relational_store"), HangingProbe()],
        timeout_seconds=0.05,
    )
    is_ready, reports = await registry.check_all()

    assert is_ready is False
    assert reports["relational_store"].status == "ok"
    assert reports["vector_store"].status == "unreachable"
    assert reports["vector_store"].detail is not None
    assert "Timed out" in reports["vector_store"].detail


async def test_relational_and_redis_probes_against_local_loopback_servers() -> None:
    async def handle_redis(
        reader: asyncio.StreamReader,
        writer: asyncio.StreamWriter,
    ) -> None:
        line = await reader.read(64)
        if b"PING" in line:
            writer.write(b"+PONG\r\n")
            await writer.drain()
        writer.close()
        await writer.wait_closed()

    async def handle_mysql(
        _reader: asyncio.StreamReader,
        writer: asyncio.StreamWriter,
    ) -> None:
        writer.close()
        await writer.wait_closed()

    redis_srv = await asyncio.start_server(handle_redis, "127.0.0.1", 0)
    mysql_srv = await asyncio.start_server(handle_mysql, "127.0.0.1", 0)
    redis_port = redis_srv.sockets[0].getsockname()[1]
    mysql_port = mysql_srv.sockets[0].getsockname()[1]

    try:
        rel_report = await RelationalStoreProbe(
            f"mysql://user:secret@127.0.0.1:{mysql_port}/db"
        ).check()
        redis_report = await RedisCacheProbe(f"redis://127.0.0.1:{redis_port}/0").check()
        assert rel_report.status == "ok"
        assert redis_report.status == "ok"
    finally:
        redis_srv.close()
        mysql_srv.close()
        await redis_srv.wait_closed()
        await mysql_srv.wait_closed()


async def test_redis_acl_auth_and_clamav_probes_against_loopback_servers() -> None:
    async def handle_redis_acl(
        reader: asyncio.StreamReader,
        writer: asyncio.StreamWriter,
    ) -> None:
        try:
            auth_payload = await reader.read(128)
            if b"raguser" in auth_payload and b"validpass" in auth_payload:
                writer.write(b"+OK\r\n")
                await writer.drain()
                ping_payload = await reader.read(64)
                if b"PING" in ping_payload:
                    writer.write(b"+PONG\r\n")
                    await writer.drain()
            else:
                writer.write(b"-WRONGPASS invalid username-password pair\r\n")
                await writer.drain()
        finally:
            writer.close()
            await writer.wait_closed()

    async def handle_clamav(
        reader: asyncio.StreamReader,
        writer: asyncio.StreamWriter,
    ) -> None:
        try:
            cmd = await reader.read(16)
            if b"zPING" in cmd:
                writer.write(b"PONG\x00")
                await writer.drain()
        finally:
            writer.close()
            await writer.wait_closed()

    redis_srv = await asyncio.start_server(handle_redis_acl, "127.0.0.1", 0)
    clam_srv = await asyncio.start_server(handle_clamav, "127.0.0.1", 0)
    redis_port = redis_srv.sockets[0].getsockname()[1]
    clam_port = clam_srv.sockets[0].getsockname()[1]

    try:
        ok_redis = await RedisCacheProbe(
            f"redis://raguser:validpass@127.0.0.1:{redis_port}/0"
        ).check()
        bad_redis = await RedisCacheProbe(
            f"redis://raguser:wrongpass@127.0.0.1:{redis_port}/0"
        ).check()
        ok_clam = await ClamAvProbe("127.0.0.1", clam_port).check()
        assert ok_redis.status == "ok"
        assert bad_redis.status == "unreachable"
        assert "wrongpass" not in (bad_redis.detail or "")
        assert ok_clam.status == "ok"
    finally:
        redis_srv.close()
        clam_srv.close()
        await redis_srv.wait_closed()
        await clam_srv.wait_closed()


async def test_vector_and_object_storage_probes_detect_healthy_and_missing(
    tmp_path: Path,
) -> None:
    def vector_handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/healthz":
            return httpx.Response(200, json={"status": "ok"})
        return httpx.Response(503)

    transport = httpx.MockTransport(vector_handler)
    async with httpx.AsyncClient(transport=transport) as client:
        ok_vec = await VectorStoreProbe(
            "http://vector.local:6333",
            "/healthz",
            http_client=client,
        ).check()
        bad_vec = await VectorStoreProbe(
            "http://vector.local:6333",
            "/broken",
            http_client=client,
        ).check()

    assert ok_vec.status == "ok"
    assert bad_vec.status == "unreachable"

    local_ok = await ObjectStorageProbe("local", local_root=str(tmp_path)).check()
    local_missing = await ObjectStorageProbe(
        "local",
        local_root=str(tmp_path / "does-not-exist"),
    ).check()
    assert local_ok.status == "ok"
    assert local_missing.status == "unreachable"


async def test_misconfigured_stores_and_clamav_unreachable_fail_cleanly() -> None:
    bad_mysql = await RelationalStoreProbe(None).check()
    bad_redis = await RedisCacheProbe("http://wrong-scheme:6379").check()
    bad_clam = await ClamAvProbe("", 3310).check()

    assert bad_mysql.status == "misconfigured"
    assert bad_redis.status == "misconfigured"
    assert bad_clam.status == "misconfigured"


@pytest.mark.parametrize(
    "url",
    [
        "mysql://orvia:top-secret-password@127.0.0.1:1/orvia_rag",
        "redis://default:redis-secret@127.0.0.1:1/0",
    ],
)
async def test_store_failure_details_never_expose_credentials(url: str) -> None:
    if url.startswith("mysql"):
        report = await RelationalStoreProbe(url).check()
    else:
        report = await RedisCacheProbe(url).check()
    assert report.status == "unreachable"
    assert "top-secret-password" not in (report.detail or "")
    assert "redis-secret" not in (report.detail or "")
