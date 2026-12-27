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
    PermanentJobError,
    StageExecutionContext,
)
from orvia_rag.support.observability import get_logger

if TYPE_CHECKING:
    from orvia_rag.indexing_pipeline.chunk_embedding.embedder import ChunkEmbeddingService
    from orvia_rag.indexing_pipeline.chunking.chunker import DocumentChunker
    from orvia_rag.indexing_pipeline.index_writer.writer import VectorIndexWriterService
    from orvia_rag.indexing_pipeline.loader.loader import DocumentLoader
    from orvia_rag.indexing_pipeline.parsing_ocr.language import PageLanguageDetector
    from orvia_rag.indexing_pipeline.parsing_ocr.parser import DocumentParserService
    from orvia_rag.stores.relational_store.repository import RelationalStoreRepository

_logger = get_logger("orvia_rag.parsing.language")
_chunk_logger = get_logger("orvia_rag.indexing.chunking")
_embed_logger = get_logger("orvia_rag.indexing.chunk_embedding")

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
        chunk_embedder: ChunkEmbeddingService | None = None,
        index_writer: VectorIndexWriterService | None = None,
        repository: RelationalStoreRepository | None = None,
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
        self._chunk_embedder = chunk_embedder
        self._index_writer = index_writer
        self._repository = repository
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
        active_chunker = self._chunker
        if self._repository is not None:
            cfg = self._repository.get_collection_config(message.collection_id)
            if cfg is not None and (
                cfg.chunk_size_tokens != self._chunker.chunk_size_tokens
                or cfg.chunk_overlap_tokens != self._chunker.chunk_overlap_tokens
            ):
                active_chunker = type(self._chunker)(
                    chunk_size_tokens=cfg.chunk_size_tokens,
                    chunk_overlap_tokens=cfg.chunk_overlap_tokens,
                    min_chunk_tokens=self._chunker.min_chunk_tokens,
                    merge_across_pages=self._chunker.merge_across_pages,
                    token_counter=self._chunker._count_tokens,
                )
        doc_name = Path(message.storage_key).name or f"{message.document_id}.bin"
        chunk_result = active_chunker.chunk_document(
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
        if chunk_result.chunk_count == 0:
            # A version with nothing indexable must not be reported "available": it would show
            # as indexed in the backend while being unretrievable, and would leave the previous
            # version's chunks live. Fail permanently so the uploader sees an actionable reason.
            raise PermanentJobError(
                f"No extractable text found in document '{doc_name}' "
                f"({ctx.parse_result.page_count} page(s) parsed); the file may be blank, "
                "image-only with unreadable OCR, or contain only unsupported embedded content.",
                error_code="RAG_NO_EXTRACTABLE_TEXT",
            )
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

    async def _default_chunk_embedding(
        self,
        message: RagIngestQueueMessage,
        ctx: StageExecutionContext,
    ) -> None:
        if self._chunk_embedder is None or not ctx.chunks:
            return None
        emb_result = await self._chunk_embedder.embed_chunks(ctx.chunks)
        ctx.set_chunk_embedding_result(emb_result)
        if self._repository is not None:
            drift = self._repository.detect_embedding_model_change(
                collection_id=message.collection_id,
                embedding_model=emb_result.embedding_model,
                embedding_model_version=emb_result.embedding_model_version,
                embedding_dimension=emb_result.embedding_dimension,
            )
            if drift["requires_reindex"]:
                _embed_logger.warning(
                    "Detected embedding model or version change relative to indexed registry",
                    extra={
                        "request_id": ctx.request_id,
                        "stage": "chunk_embedding",
                        "result": "drift_detected",
                        "collection_id": message.collection_id,
                        "embedding_model": emb_result.embedding_model,
                        "embedding_model_version": emb_result.embedding_model_version,
                        "recorded_model": drift["recorded_model"],
                        "stale_versions_count": len(
                            drift["stale_version_ids"]
                            if isinstance(drift["stale_version_ids"], list)
                            else ()
                        ),
                    },
                )
            self._repository.record_registry_embedding_metadata(
                version_id=message.version_id,
                collection_id=message.collection_id,
                embedding_model=emb_result.embedding_model,
                embedding_model_version=emb_result.embedding_model_version,
                embedding_dimension=emb_result.embedding_dimension,
            )
        return None

    async def _default_index_writer(
        self,
        message: RagIngestQueueMessage,
        ctx: StageExecutionContext,
    ) -> None:
        if (
            self._index_writer is None
            or ctx.chunk_embedding_result is None
            or not ctx.embedded_chunks
        ):
            return None
        write_result = await self._index_writer.write_version_chunks(
            message=message,
            embedding_result=ctx.chunk_embedding_result,
            page_count=ctx.page_count,
        )
        ctx.set_vector_write_result(write_result)
        return None

    async def _default_delete_index(
        self,
        message: RagIngestQueueMessage,
        ctx: StageExecutionContext,
    ) -> None:
        if self._index_writer is not None:
            delete_result = await self._index_writer.delete_chunks(message=message)
            ctx.set_vector_delete_result(delete_result)
        elif self._repository is not None:
            is_space = (
                message.document_id.lower() == message.space_id.lower()
                or message.storage_key.rstrip("/").endswith("/deleted")
            )
            if is_space:
                self._repository.mark_deleted(space_id=message.space_id)
            else:
                self._repository.mark_deleted(document_id=message.document_id)
        return None

    async def _default_update_access_metadata(
        self,
        message: RagIngestQueueMessage,
        ctx: StageExecutionContext,
    ) -> None:
        if self._index_writer is not None:
            update_result = await self._index_writer.update_access_metadata(message=message)
            ctx.set_access_update_result(update_result)
        elif self._repository is not None:
            self._repository.bump_access_metadata_version(document_id=message.document_id)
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
        elif stage_name == "chunk_embedding":
            hook = self._default_chunk_embedding
        elif stage_name == "index_writer":
            hook = self._default_index_writer
        elif stage_name == "delete_index":
            hook = self._default_delete_index
        elif stage_name == "update_access_metadata":
            hook = self._default_update_access_metadata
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
                ctx.set_access_update_result(None)
                ctx.set_vector_delete_result(None)
                ctx.set_vector_write_result(None)
                ctx.set_chunk_embedding_result(None)
                ctx.set_chunk_result(None)
                ctx.set_parse_result(None)
                ctx.set_loaded_document(None)

        return JobExecutionResult(
            page_count=ctx.page_count,
            chunk_count=ctx.chunk_count,
            ocr_confidence=ctx.ocr_confidence,
            stage_timings_ms=dict(ctx.stage_timings_ms),
        )
