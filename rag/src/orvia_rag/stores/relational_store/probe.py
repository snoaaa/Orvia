"""Readiness probe for the RAG derived MySQL schema (#214)."""

from orvia_rag.contracts import StoreHealthReport
from orvia_rag.stores.network_probes import parse_host_port_url, probe_tcp_connect
from orvia_rag.stores.protocols import timed_probe


class RelationalStoreProbe:
    """Checks reachability of the MySQL instance hosting the RAG derived schema."""

    name = "relational_store"
    required = True

    def __init__(self, dsn: str | None) -> None:
        self._dsn = dsn

    async def check(self) -> StoreHealthReport:
        async def _probe() -> str:
            # Verify host:port socket reachability before #214 adds the derived schema migrations.
            _, host, port, _, _ = parse_host_port_url(
                self._dsn,
                store_label="Relational store",
                default_port=3306,
                allowed_schemes=("mysql", "mysql+pymysql", "mysql+aiomysql"),
            )
            await probe_tcp_connect(host, port)
            return f"TCP reachable ({host}:{port})"

        return await timed_probe(self.name, self.required, _probe)
