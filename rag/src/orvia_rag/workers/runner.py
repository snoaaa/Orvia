"""Long-running async RAG worker runtime and store readiness supervisor (#213, #226)."""

from __future__ import annotations

import asyncio
import json
import os
import tempfile
import time
from collections.abc import Sequence
from datetime import UTC, datetime
from pathlib import Path
from uuid import uuid4

import httpx

from orvia_rag.contracts import StoreHealthReport
from orvia_rag.core import RagSettings, get_settings
from orvia_rag.main import build_default_probes
from orvia_rag.stores import ReadinessRegistry, StoreProbe
from orvia_rag.support.observability import (
    async_log_stage,
    bind_request_id,
    configure_logging,
    get_logger,
)
from orvia_rag.workers.context import WorkerJobContext

_logger = get_logger("orvia_rag.worker")


def write_heartbeat_file(path: Path, payload: dict[str, object]) -> None:
    """Atomically write the worker heartbeat JSON payload."""
    path.parent.mkdir(parents=True, exist_ok=True)
    serialized = json.dumps(payload, ensure_ascii=False)
    fd, tmp_name = tempfile.mkstemp(
        prefix=f".{path.name}.",
        suffix=".tmp",
        dir=str(path.parent),
    )
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(serialized)
        os.replace(tmp_path, path)
    except Exception:
        tmp_path.unlink(missing_ok=True)
        raise


class WorkerRuntime:
    """Coordinates store readiness supervision and graceful shutdown for rag-worker."""

    def __init__(
        self,
        settings: RagSettings,
        *,
        probes: Sequence[StoreProbe] | None = None,
    ) -> None:
        self._settings = settings
        self._custom_probes = list(probes) if probes is not None else None
        self._last_ready: bool | None = None

    async def check_and_record_heartbeat(
        self,
        registry: ReadinessRegistry,
        *,
        request_id: str | None = None,
    ) -> tuple[bool, dict[str, StoreHealthReport]]:
        """Probe configured stores, write heartbeat file, and emit structured logs."""
        ctx = WorkerJobContext.from_incoming(
            job_id=f"hb-{uuid4().hex[:12]}",
            request_id=request_id,
            worker_id=self._settings.worker_id,
        )
        with bind_request_id(ctx.request_id):
            is_ready, reports = await registry.check_all()
            store_statuses = {name: report.status for name, report in reports.items()}
            heartbeat_payload: dict[str, object] = {
                "pid": os.getpid(),
                "worker_id": self._settings.worker_id,
                "status": "ready" if is_ready else "not_ready",
                "updated_at_epoch": time.time(),
                "updated_at": datetime.now(tz=UTC).isoformat(),
                "request_id": ctx.request_id,
                "stores": store_statuses,
            }
            write_heartbeat_file(self._settings.worker_heartbeat_path, heartbeat_payload)

            if self._last_ready is None or self._last_ready != is_ready:
                level_fn = _logger.info if is_ready else _logger.warning
                level_fn(
                    "Worker backing-store readiness %s",
                    "ready" if is_ready else "not_ready",
                    extra={
                        **ctx.to_log_extra(),
                        "request_id": ctx.request_id,
                        "stage": "worker_readiness",
                        "result": "ok" if is_ready else "failed",
                        "stores": store_statuses,
                    },
                )
            elif not is_ready:
                _logger.warning(
                    "Worker backing stores still not ready",
                    extra={
                        **ctx.to_log_extra(),
                        "request_id": ctx.request_id,
                        "stage": "worker_heartbeat",
                        "result": "failed",
                        "stores": store_statuses,
                    },
                )
            else:
                _logger.debug(
                    "Worker heartbeat updated",
                    extra={
                        **ctx.to_log_extra(),
                        "request_id": ctx.request_id,
                        "stage": "worker_heartbeat",
                        "result": "ok",
                    },
                )
            self._last_ready = is_ready
            return is_ready, reports

    async def run(
        self,
        stop_event: asyncio.Event | None = None,
        *,
        ready_event: asyncio.Event | None = None,
        max_cycles: int | None = None,
    ) -> None:
        """Run the async worker supervision loop until stop_event or max_cycles."""
        effective_stop = stop_event or asyncio.Event()
        startup_ctx = WorkerJobContext.from_incoming(
            job_id=f"boot-{uuid4().hex[:12]}",
            worker_id=self._settings.worker_id,
        )

        async with httpx.AsyncClient(
            timeout=self._settings.readiness_timeout_seconds
        ) as http_client:
            probes = (
                self._custom_probes
                if self._custom_probes is not None
                else build_default_probes(self._settings, http_client=http_client)
            )
            registry = ReadinessRegistry(
                probes,
                timeout_seconds=self._settings.readiness_timeout_seconds,
            )

            with bind_request_id(startup_ctx.request_id):
                async with async_log_stage(
                    _logger,
                    "worker_startup",
                    extra=startup_ctx.to_log_extra(),
                    message="RAG worker started",
                ):
                    await self.check_and_record_heartbeat(
                        registry,
                        request_id=startup_ctx.request_id,
                    )
                    if ready_event is not None:
                        ready_event.set()

            cycles = 0
            try:
                while not effective_stop.is_set():
                    if max_cycles is not None and cycles >= max_cycles:
                        break
                    wait_seconds = (
                        self._settings.worker_poll_interval_seconds
                        if self._last_ready
                        else min(2.0, self._settings.worker_poll_interval_seconds)
                    )
                    try:
                        await asyncio.wait_for(effective_stop.wait(), timeout=wait_seconds)
                        break
                    except TimeoutError:
                        pass

                    cycles += 1
                    await self.check_and_record_heartbeat(registry)
            finally:
                self._settings.worker_heartbeat_path.unlink(missing_ok=True)
                shutdown_ctx = WorkerJobContext.from_incoming(
                    job_id=f"stop-{uuid4().hex[:12]}",
                    worker_id=self._settings.worker_id,
                )
                with bind_request_id(shutdown_ctx.request_id):
                    _logger.info(
                        "RAG worker stopped",
                        extra={
                            **shutdown_ctx.to_log_extra(),
                            "request_id": shutdown_ctx.request_id,
                            "stage": "worker_shutdown",
                            "result": "ok",
                        },
                    )


async def run_worker_service(
    settings: RagSettings | None = None,
    *,
    stop_event: asyncio.Event | None = None,
    ready_event: asyncio.Event | None = None,
    probes: Sequence[StoreProbe] | None = None,
    max_cycles: int | None = None,
) -> None:
    """Configure logging and execute the worker runtime until stopped."""
    effective_settings = settings or get_settings()
    configure_logging(effective_settings.log_level)
    runtime = WorkerRuntime(effective_settings, probes=probes)
    await runtime.run(stop_event=stop_event, ready_event=ready_event, max_cycles=max_cycles)
