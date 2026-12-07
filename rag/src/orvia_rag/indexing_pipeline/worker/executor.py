"""Pluggable stage-aware job executor for background indexing workers (#226, #227)."""

from __future__ import annotations

from collections.abc import Awaitable, Callable, Mapping
from contextlib import AsyncExitStack
from pathlib import Path
from typing import TYPE_CHECKING, Protocol

from orvia_rag.indexing_pipeline.trigger.queue import RagIngestQueueMessage
from orvia_rag.indexing_pipeline.worker.models import (
    JobCanceledError,
    JobExecutionResult,
    StageExecutionContext,
)
from orvia_rag.support.observability import get_logger

if TYPE_CHECKING:
    from orvia_rag.indexing_pipeline.chunking.chunker import DocumentChunker
    from orvia_rag.indexing_pipeline.loader.loader import DocumentLoader
    from orvia_rag.indexing_pipeline.parsing_ocr.language import PageLanguageDetector
    from orvia_rag.indexing_pipeline.parsing_ocr.parser import DocumentParserService

_logger = get_logger("orvia_rag.parsing.language")
_chunk_logger = get_logger("orvia_rag.indexing.chunking")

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
        document_parser: DocumentParserService | None = None,
        language_detector: PageLanguageDetector | None = None,
        chunker: DocumentChunker | None = None,
        stage_hooks: Mapping[str, StageCallable] | None = None,
    ) -> None:
        self._loader = document_loader
        self._parser = document_parser
        if language_detector is not None:
            self._language_detector: PageLanguageDetector | None = language_detector
        else:
            from orvia_rag.indexing_pipeline.parsing_ocr.language import PageLanguageDetector

            self._language_detector = PageLanguageDetector()
        if chunker is not None:
            self._chunker: DocumentChunker | None = chunker
        else:
            from orvia_rag.indexing_pipeline.chunking.chunker import DocumentChunker

            self._chunker = DocumentChunker()
        self._hooks: dict[str, StageCallable] = dict(stage_hooks or {})

    async def _default_parse_ocr(
        self,
        message: RagIngestQueueMessage,
        ctx: StageExecutionContext,
    ) -> None:
        if self._parser is None or ctx.loaded_document is None:
            return None
        parse_result = await self._parser.parse_file(
            ctx.loaded_document.temp_path,
            mime_type=ctx.loaded_document.mime_type or message.mime_type,
            language_hint=message.language_hint,
        )
        ctx.set_parse_result(parse_result)
        await ctx.report_page_count(parse_result.page_count)
        if parse_result.mean_ocr_confidence is not None:
            await ctx.checkpoint_progress(ocr_confidence=parse_result.mean_ocr_confidence)
        return None

    async def _default_language_detection(
        self,
        message: RagIngestQueueMessage,
        ctx: StageExecutionContext,
    ) -> None:
        if self._language_detector is None or ctx.parse_result is None:
            return None
        self._language_detector.detect_document_pages(
            ctx.parse_result,
            language_hint=message.language_hint,
        )
        mixed_pages = sum(
            1 for p in ctx.parse_result.pages if p.language_scores.get("mixed", 0.0) >= 0.5
        )
        _logger.info(
            "Completed per-page language detection",
            extra={
                "request_id": ctx.request_id,
                "stage": "language_detection",
                "result": "ok",
                "job_id": ctx.job_id,
                "document_id": ctx.document_id,
                "version_id": ctx.version_id,
                "page_count": ctx.parse_result.page_count,
                "primary_language": ctx.parse_result.primary_language,
                "language_counts": ctx.parse_result.language_counts,
                "mixed_pages_count": mixed_pages,
            },
        )
        return None

    async def _default_chunking(
        self,
        message: RagIngestQueueMessage,
        ctx: StageExecutionContext,
    ) -> None:
        if self._chunker is None or ctx.parse_result is None:
            return None
        doc_name = Path(message.storage_key).name or f"{message.document_id}.bin"
        chunk_result = self._chunker.chunk_document(
            ctx.parse_result,
            document_id=message.document_id,
            version_id=message.version_id,
            school_id=message.school_id,
            space_id=message.space_id,
            document_name=doc_name,
            version_number=message.version_no,
            language_hint=message.language_hint,
        )
        ctx.set_chunk_result(chunk_result)
        await ctx.checkpoint_progress(chunk_count=chunk_result.chunk_count)
        _chunk_logger.info(
            "Completed structure-aware document chunking",
            extra={
                "request_id": ctx.request_id,
                "stage": "chunking",
                "result": "ok",
                "job_id": ctx.job_id,
                "document_id": ctx.document_id,
                "version_id": ctx.version_id,
                "chunk_count": chunk_result.chunk_count,
                "table_chunks_count": chunk_result.table_chunks_count,
                "multi_page_chunks_count": chunk_result.multi_page_chunks_count,
                "total_tokens": chunk_result.total_tokens,
            },
        )
        return None

    async def _run_stage(
        self,
        stage_name: str,
        message: RagIngestQueueMessage,
        ctx: StageExecutionContext,
    ) -> None:
        if await ctx.check_canceled():
            raise JobCanceledError(ctx.job_id)
        if stage_name in self._hooks:
            hook = self._hooks[stage_name]
        elif stage_name == "parse_ocr":
            hook = self._default_parse_ocr
        elif stage_name == "language_detection":
            hook = self._default_language_detection
        elif stage_name == "chunking":
            hook = self._default_chunking
        else:
            hook = _noop_stage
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
                ctx.set_chunk_result(None)
                ctx.set_parse_result(None)
                ctx.set_loaded_document(None)

        return JobExecutionResult(
            page_count=ctx.page_count,
            chunk_count=ctx.chunk_count,
            ocr_confidence=ctx.ocr_confidence,
            stage_timings_ms=dict(ctx.stage_timings_ms),
        )
