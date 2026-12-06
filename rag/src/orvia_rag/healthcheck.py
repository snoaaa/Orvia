"""Container HEALTHCHECK probe authenticating against loopback /internal/v1/health (#216)."""

from uuid import uuid4

import httpx

from orvia_rag.core import REQUEST_ID_HEADER, clear_settings_cache, get_settings


def _loopback_target(host: str) -> str:
    if host in {"0.0.0.0", "localhost", "127.0.0.1"}:
        return "127.0.0.1"
    if host == "::":
        return "[::1]"
    ip_no_zone = host.split("%", 1)[0]
    if ":" in ip_no_zone:
        return f"[{ip_no_zone}]"
    return host


def run_healthcheck(*, transport: httpx.BaseTransport | None = None) -> int:
    """Call /health with the active service token; return 0 on 200 else 1."""
    clear_settings_cache()
    settings = get_settings()
    tokens = settings.accepted_service_tokens()
    if not tokens:
        return 1

    target_host = _loopback_target(settings.host)
    url = f"http://{target_host}:{settings.port}{settings.api_prefix}/health"
    headers = {
        "Authorization": f"Bearer {tokens[0]}",
        REQUEST_ID_HEADER: f"hc-{uuid4().hex[:12]}",
    }
    try:
        with httpx.Client(timeout=3.0, transport=transport) as client:
            response = client.get(url, headers=headers)
        return 0 if response.status_code == 200 else 1
    except httpx.HTTPError:
        return 1


def main() -> int:
    """CLI entrypoint invoked by container HEALTHCHECK."""
    return run_healthcheck()


if __name__ == "__main__":
    raise SystemExit(main())
