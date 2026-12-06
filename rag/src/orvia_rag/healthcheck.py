"""Container HEALTHCHECK probe for /internal/v1/health or /ready (#213, #216)."""

import argparse
from collections.abc import Sequence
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


def run_healthcheck(
    *,
    transport: httpx.BaseTransport | None = None,
    check_readiness: bool = False,
) -> int:
    """Call /health (or /ready when check_readiness=True) with the active service token."""
    clear_settings_cache()
    settings = get_settings()
    tokens = settings.accepted_service_tokens()
    if not tokens:
        return 1

    target_host = _loopback_target(settings.host)
    route = "ready" if check_readiness else "health"
    url = f"http://{target_host}:{settings.port}{settings.api_prefix}/{route}"
    headers = {
        "Authorization": f"Bearer {tokens[0]}",
        REQUEST_ID_HEADER: f"hc-{uuid4().hex[:12]}",
    }
    timeout = max(3.0, settings.readiness_timeout_seconds + 1.0) if check_readiness else 3.0
    try:
        with httpx.Client(timeout=timeout, transport=transport) as client:
            response = client.get(url, headers=headers)
        return 0 if response.status_code == 200 else 1
    except httpx.HTTPError:
        return 1


def main(argv: Sequence[str] | None = None) -> int:
    """CLI entrypoint invoked by container HEALTHCHECK."""
    parser = argparse.ArgumentParser(
        prog="orvia_rag.healthcheck",
        description="Probe Orvia RAG HTTP service liveness or backing-store readiness.",
    )
    parser.add_argument(
        "--ready",
        action="store_true",
        help="Check /internal/v1/ready (backing stores) instead of /internal/v1/health.",
    )
    args = parser.parse_args(list(argv) if argv is not None else None)
    return run_healthcheck(check_readiness=args.ready)


if __name__ == "__main__":
    raise SystemExit(main())
