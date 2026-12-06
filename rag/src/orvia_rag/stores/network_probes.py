"""Shared network connectivity helpers reused across store readiness probes."""

import asyncio
from urllib.parse import urlparse

import httpx

from orvia_rag.stores.protocols import StoreConfigurationError


def parse_host_port_url(
    raw_url: str | None,
    *,
    store_label: str,
    default_port: int,
    allowed_schemes: tuple[str, ...],
) -> tuple[str, str, int, str | None, str | None]:
    """Validate and parse a store URL into (scheme, host, port, username, password)."""
    cleaned = (raw_url or "").strip()
    if not cleaned:
        raise StoreConfigurationError(f"{store_label} URL is not configured")

    parsed = urlparse(cleaned)
    scheme = parsed.scheme.lower()
    if scheme not in allowed_schemes:
        raise StoreConfigurationError(
            f"{store_label} URL scheme must be one of {', '.join(allowed_schemes)}"
        )
    if not parsed.hostname:
        raise StoreConfigurationError(f"{store_label} URL is missing a hostname")

    try:
        port = parsed.port if parsed.port is not None else default_port
    except ValueError as exc:
        raise StoreConfigurationError(f"{store_label} URL contains an invalid port") from exc

    if port < 1 or port > 65535:
        raise StoreConfigurationError(f"{store_label} URL port out of range")

    return scheme, parsed.hostname, port, parsed.username, parsed.password


async def probe_tcp_connect(host: str, port: int, *, use_ssl: bool = False) -> None:
    """Open and cleanly close an async TCP connection to verify socket reachability."""
    _, writer = await asyncio.open_connection(host=host, port=port, ssl=use_ssl)
    try:
        writer.close()
        await writer.wait_closed()
    except OSError:
        # Ignore teardown noise once the connection itself succeeded.
        pass


async def probe_http_health(
    base_url: str | None,
    health_path: str,
    *,
    store_label: str,
    client: httpx.AsyncClient | None = None,
) -> None:
    """Issue a lightweight GET health request against an HTTP/HTTPS store."""
    cleaned = (base_url or "").strip()
    if not cleaned:
        raise StoreConfigurationError(f"{store_label} URL is not configured")

    parsed = urlparse(cleaned)
    if parsed.scheme.lower() not in ("http", "https") or not parsed.netloc:
        raise StoreConfigurationError(f"{store_label} URL must be a valid HTTP(S) URL")

    target_url = f"{cleaned.rstrip('/')}/{health_path.lstrip('/')}"
    if client is not None:
        response = await client.get(target_url)
    else:
        async with httpx.AsyncClient() as ephemeral:
            response = await ephemeral.get(target_url)

    if response.status_code >= 400:
        raise RuntimeError(f"{store_label} health check returned HTTP {response.status_code}")
