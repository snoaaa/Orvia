"""Pluggable stage-aware job executor for background indexing workers (#226, #227)."""

from __future__ import annotations

from collections.abc import Awaitable, Callable, Mapping
from contextlib import AsyncExitStack
from typing import TYPE_CHECKING, Protocol

from orvia_rag.indexing_pipeline.trigger.queue import RagIngestQueueMessage
from orvia_rag.indexing_pipeline.worker.models import (
    JobCanceledError,
    JobExecutionResult,
    StageExecutionContext,
)

if TYPE_CHECKING:
    from orvia_rag.indexing_pipeline.loader.loader import DocumentLoader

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
        document_loader: DocumentLoader | None = None,
        stage_hooks: Mapping[str, StageCallable] | None = None,
    ) -> None:
        self._loader = document_loader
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
        """Run action-appropriate pipeline stages while managing temp file cleanup."""
        async with AsyncExitStack() as stack:
            remaining_stages: tuple[str, ...]
            if message.action in {"index", "reindex"}:
                if self._loader is not None:
                    if await ctx.check_canceled():
                        raise JobCanceledError(ctx.job_id)
                    async with ctx.stage("load_document", extra={"action": message.action}):
                        loaded = await stack.enter_async_context(
                            self._loader.load_verified(message)
                        )
                        ctx.set_loaded_document(loaded)
                        load_hook = self._hooks.get("load_document")
                        if load_hook is not None:
                            await load_hook(message, ctx)
                else:
                    await self._run_stage("load_document", message, ctx)

                remaining_stages = (
                    "parse_ocr",
                    "language_detection",
                    "chunking",
                    "chunk_embedding",
                    "index_writer",
                    "backend_callback",
                )
            elif message.action == "delete":
                remaining_stages = ("delete_index", "backend_callback")
            else:
                remaining_stages = ("update_access_metadata", "backend_callback")

            try:
                for stage_name in remaining_stages:
                    await self._run_stage(stage_name, message, ctx)
            finally:
                ctx.set_loaded_document(None)

        return JobExecutionResult(
            page_count=ctx.page_count,
            chunk_count=ctx.chunk_count,
            ocr_confidence=ctx.ocr_confidence,
            stage_timings_ms=dict(ctx.stage_timings_ms),
        )
