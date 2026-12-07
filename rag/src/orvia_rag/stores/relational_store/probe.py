"""Readiness probe for the RAG derived MySQL schema (#214)."""

import asyncio

from sqlalchemy import inspect, text

from orvia_rag.contracts import StoreHealthReport
from orvia_rag.stores.network_probes import parse_host_port_url, probe_tcp_connect
from orvia_rag.stores.protocols import timed_probe
from orvia_rag.stores.relational_store.engine import create_rag_engine

REQUIRED_DERIVED_TABLES: frozenset[str] = frozenset(
    {
        "rag_collection_configs",
        "rag_index_counters",
        "rag_index_registry",
        "rag_indexing_jobs",
        "rag_reindex_runs",
        "rag_status_callbacks",
    }
)


def verify_derived_schema_tables(dsn: str | None) -> int:
    """Verify database connectivity and that all required derived RAG tables exist."""
    engine = create_rag_engine(dsn)
    try:
        with engine.connect() as conn:
            conn.execute(text("SELECT 1"))
            existing = set(inspect(conn).get_table_names())
            missing = sorted(REQUIRED_DERIVED_TABLES - existing)
            if missing:
                joined = ", ".join(missing)
                raise RuntimeError(f"Derived RAG schema missing required tables: {joined}")
        return len(REQUIRED_DERIVED_TABLES)
    finally:
        engine.dispose()


class RelationalStoreProbe:
    """Checks reachability and optionally derived-schema presence on RAG MySQL."""

    name = "relational_store"
    required = True

    def __init__(self, dsn: str | None, *, verify_schema: bool = False) -> None:
        self._dsn = dsn
        self._verify_schema = verify_schema

    async def check(self) -> StoreHealthReport:
        async def _probe() -> str:
            scheme, host, port, _, _ = parse_host_port_url(
                self._dsn,
                store_label="Relational store",
                default_port=3306,
                allowed_schemes=("mysql", "mysql+pymysql", "mysql+aiomysql"),
            )
            await probe_tcp_connect(host, port)
            if not self._verify_schema:
                return f"TCP reachable ({host}:{port}, {scheme})"

            table_count = await asyncio.to_thread(verify_derived_schema_tables, self._dsn)
            return f"Schema ready ({host}:{port}, {table_count} tables)"

        return await timed_probe(self.name, self.required, _probe)
