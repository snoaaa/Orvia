"""Store probe protocols and readiness registry."""

import asyncio
import time
from collections.abc import Awaitable, Callable, Sequence
from typing import Protocol

from orvia_rag.contracts import StoreHealthReport
from orvia_rag.support.observability import redact_credentials


class StoreConfigurationError(ValueError):
    """Raised when a backing store endpoint or setting is missing or invalid."""


class StoreProbe(Protocol):
    """Interface implemented by every backing store readiness check."""

    name: str
    required: bool

    async def check(self) -> StoreHealthReport:
        """Execute a non-blocking readiness check against the store."""
        ...


async def timed_probe(
    name: str,
    required: bool,
    probe_fn: Callable[[], Awaitable[str | None]],
) -> StoreHealthReport:
    """Measure a store probe and normalize errors without leaking credentials."""
    started_at = time.perf_counter()
    try:
        detail = await probe_fn()
        latency_ms = round((time.perf_counter() - started_at) * 1000, 2)
        return StoreHealthReport(
            name=name,
            required=required,
            status="ok",
            latency_ms=latency_ms,
            detail=detail,
        )
    except StoreConfigurationError as exc:
        latency_ms = round((time.perf_counter() - started_at) * 1000, 2)
        return StoreHealthReport(
            name=name,
            required=required,
            status="misconfigured",
            latency_ms=latency_ms,
            detail=redact_credentials(str(exc) or "Store configuration error"),
        )
    except Exception as exc:
        latency_ms = round((time.perf_counter() - started_at) * 1000, 2)
        message = str(exc) or type(exc).__name__
        return StoreHealthReport(
            name=name,
            required=required,
            status="unreachable",
            latency_ms=latency_ms,
            detail=redact_credentials(message),
        )


class ReadinessRegistry:
    """Runs all registered store probes concurrently with bounded per-probe timeout."""

    def __init__(self, probes: Sequence[StoreProbe], *, timeout_seconds: float = 2.0) -> None:
        self._probes = list(probes)
        self._timeout_seconds = timeout_seconds

    @property
    def probes(self) -> list[StoreProbe]:
        """Return registered store probes."""
        return list(self._probes)

    async def _run_probe(self, probe: StoreProbe) -> StoreHealthReport:
        started_at = time.perf_counter()
        try:
            return await asyncio.wait_for(probe.check(), timeout=self._timeout_seconds)
        except TimeoutError:
            latency_ms = round((time.perf_counter() - started_at) * 1000, 2)
            return StoreHealthReport(
                name=probe.name,
                required=probe.required,
                status="unreachable",
                latency_ms=latency_ms,
                detail=f"Timed out after {self._timeout_seconds:.1f}s",
            )
        except Exception as exc:
            latency_ms = round((time.perf_counter() - started_at) * 1000, 2)
            return StoreHealthReport(
                name=probe.name,
                required=probe.required,
                status="unreachable",
                latency_ms=latency_ms,
                detail=redact_credentials(str(exc) or type(exc).__name__),
            )

    async def check_all(self) -> tuple[bool, dict[str, StoreHealthReport]]:
        """Execute every probe and return (is_ready, reports_by_store_name)."""
        if not self._probes:
            return True, {}

        reports = await asyncio.gather(*(self._run_probe(probe) for probe in self._probes))
        report_map = {report.name: report for report in reports}
        is_ready = all(report.status == "ok" for report in reports if report.required)
        return is_ready, report_map
