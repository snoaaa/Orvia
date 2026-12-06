"""Readiness probe for the vector store engine (#210, #233, #244)."""

from urllib.parse import urlparse

import httpx

from orvia_rag.contracts import StoreHealthReport
from orvia_rag.stores.network_probes import (
    parse_host_port_url,
    probe_http_health,
    probe_tcp_connect,
)
from orvia_rag.stores.protocols import StoreConfigurationError, timed_probe


class VectorStoreProbe:
    """Checks reachability of the configured vector/hybrid search backend."""

    name = "vector_store"
    required = True

    def __init__(
        self,
        url: str | None,
        health_path: str = "/healthz",
        *,
        http_client: httpx.AsyncClient | None = None,
    ) -> None:
        self._url = url
        self._health_path = health_path
        self._http_client = http_client

    async def check(self) -> StoreHealthReport:
        async def _probe() -> str:
            cleaned = (self._url or "").strip()
            if not cleaned:
                raise StoreConfigurationError("Vector store URL is not configured")

            scheme = urlparse(cleaned).scheme.lower()
            if scheme == "tcp":
                _, host, port, _, _ = parse_host_port_url(
                    cleaned,
                    store_label="Vector store",
                    default_port=6333,
                    allowed_schemes=("tcp",),
                )
                await probe_tcp_connect(host, port)
                return f"TCP reachable ({host}:{port})"

            await probe_http_health(
                cleaned,
                self._health_path,
                store_label="Vector store",
                client=self._http_client,
            )
            return "HTTP health endpoint reachable"

        return await timed_probe(self.name, self.required, _probe)
