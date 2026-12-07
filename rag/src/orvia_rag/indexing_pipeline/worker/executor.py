"""Pluggable stage-aware job executor for background indexing workers (#226)."""

from __future__ import annotations

from collections.abc import Awaitable, Callable, Mapping
from typing import Protocol

from orvia_rag.indexing_pipeline.trigger.queue import RagIngestQueueMessage
from orvia_rag.indexing_pipeline.worker.models import (
    JobCanceledError,
    JobExecutionResult,
    StageExecutionContext,
)

StageCallable = Callable[[RagIngestQueueMessage, StageExecutionContext], Awaitable[None]]


async def _noop_stage(_message: RagIngestQueueMessage, _ctx: StageExecutionContext) -> None:
    return None


class IndexingJobHandler(Protocol):
    """Protocol implemented by worker pipeline executors for queued indexing jobs."""

    async def execute(
        self,
        message: RagIngestQueueMessage,
        ctx: StageExecutionContext,
    ) -> JobExecutionResult:
        """Execute a queued job inside StageExecutionContext and return execution metrics."""
        ...


class DefaultIndexingJobExecutor:
    """Canonical staged indexing workflow with pluggable stage hooks (#226-#234)."""

    def __init__(
        self,
        *,
        stage_hooks: Mapping[str, StageCallable] | None = None,
    ) -> None:
        self._hooks: dict[str, StageCallable] = dict(stage_hooks or {})

    async def _run_stage(
        self,
        stage_name: str,
        message: RagIngestQueueMessage,
        ctx: StageExecutionContext,
    ) -> None:
        if await ctx.check_canceled():
            raise JobCanceledError(ctx.job_id)
        hook = self._hooks.get(stage_name, _noop_stage)
        async with ctx.stage(stage_name, extra={"action": message.action}):
            await hook(message, ctx)

    async def execute(
        self,
        message: RagIngestQueueMessage,
        ctx: StageExecutionContext,
    ) -> JobExecutionResult:
        """Run action-appropriate pipeline stages while recording per-stage timings."""
        stage_sequence: tuple[str, ...]
        if message.action in {"index", "reindex"}:
            stage_sequence = (
                "load_document",
                "parse_ocr",
                "language_detection",
                "chunking",
                "chunk_embedding",
                "index_writer",
                "backend_callback",
            )
        elif message.action == "delete":
            stage_sequence = ("delete_index", "backend_callback")
        else:
            stage_sequence = ("update_access_metadata", "backend_callback")

        for stage_name in stage_sequence:
            await self._run_stage(stage_name, message, ctx)

        return JobExecutionResult(
            page_count=ctx.page_count,
            chunk_count=ctx.chunk_count,
            ocr_confidence=ctx.ocr_confidence,
            stage_timings_ms=dict(ctx.stage_timings_ms),
        )
