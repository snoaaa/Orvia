"""Long-running async RAG worker runtime, job processor, and readiness supervisor (#213, #226)."""

from __future__ import annotations

import asyncio
import contextlib
import json
import os
import tempfile
import time
from collections.abc import Sequence
from datetime import UTC, datetime
from pathlib import Path
from uuid import uuid4

import httpx
from sqlalchemy import Engine

from orvia_rag.contracts import StoreHealthReport
from orvia_rag.core import RagSettings, get_settings
from orvia_rag.indexing_pipeline.chunk_embedding import ChunkEmbeddingService
from orvia_rag.indexing_pipeline.chunking import DocumentChunker
from orvia_rag.indexing_pipeline.index_writer import VectorIndexWriterService
from orvia_rag.indexing_pipeline.loader import DocumentLoader, ObjectStorageDocumentLoader
from orvia_rag.indexing_pipeline.parsing_ocr import DocumentParserService
from orvia_rag.indexing_pipeline.reindex import CollectionReindexService
from orvia_rag.indexing_pipeline.trigger.queue import RagIngestQueueMessage
from orvia_rag.indexing_pipeline.worker import (
    DefaultIndexingJobExecutor,
    IndexingJobHandler,
    IndexingJobProcessor,
    IndexingStatusReporter,
    RedisWorkerQueue,
    WorkerQueue,
)
from orvia_rag.main import build_default_probes
from orvia_rag.model_providers import ModelRouter, build_model_router
from orvia_rag.stores import (
    QdrantVectorStore,
    ReadinessRegistry,
    RelationalStoreRepository,
    StoreProbe,
)
from orvia_rag.stores.relational_store import create_rag_engine, create_session_factory
from orvia_rag.support.cache import (
    AnswerCacheService,
    CacheStore,
    create_answer_cache_store,
    create_embedding_cache_store,
)
from orvia_rag.support.observability import (
    async_log_stage,
    bind_request_id,
    configure_logging,
    get_logger,
    redact_credentials,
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
    """Coordinates store readiness supervision, indexing job execution, and graceful shutdown."""

    def __init__(
        self,
        settings: RagSettings,
        *,
        probes: Sequence[StoreProbe] | None = None,
        job_repository: RelationalStoreRepository | None = None,
        job_queue: WorkerQueue | None = None,
        job_handler: IndexingJobHandler | None = None,
        document_loader: DocumentLoader | None = None,
        document_parser: DocumentParserService | None = None,
        status_reporter: IndexingStatusReporter | None = None,
        enable_job_processing: bool | None = None,
    ) -> None:
        self._settings = settings
        self._custom_probes = list(probes) if probes is not None else None
        self._job_repository = job_repository
        self._job_queue = job_queue
        self._job_handler = job_handler
        self._document_loader = document_loader
        self._document_parser = document_parser
        self._status_reporter = status_reporter
        self._enable_job_processing = (
            enable_job_processing
            if enable_job_processing is not None
            else (
                probes is None
                or job_repository is not None
                or job_queue is not None
                or job_handler is not None
                or document_loader is not None
            )
        )
        self._last_ready: bool | None = None
        self._processor: IndexingJobProcessor | None = None
        self._owned_embedding_cache: CacheStore | None = None
        self._owned_answer_cache: CacheStore | None = None
        self._owned_vector_store: QdrantVectorStore | None = None

    @property
    def processor(self) -> IndexingJobProcessor | None:
        return self._processor

    def _build_heartbeat_metrics(self) -> dict[str, object]:
        if self._processor is None:
            return {
                "worker_concurrency": self._settings.worker_concurrency,
                "active_jobs": 0,
            }
        reporter = self._processor.status_reporter
        return {
            "worker_concurrency": self._settings.worker_concurrency,
            "active_jobs": self._processor.active_jobs,
            "jobs_claimed": self._processor.jobs_claimed,
            "jobs_completed": self._processor.jobs_completed,
            "jobs_retried": self._processor.jobs_retried,
            "jobs_dlq": self._processor.jobs_dlq,
            "jobs_canceled": self._processor.jobs_canceled,
            "leases_reclaimed": self._processor.leases_reclaimed,
            "callbacks_delivered": reporter.callbacks_delivered if reporter is not None else 0,
            "callbacks_retried": reporter.callbacks_retried if reporter is not None else 0,
            "callbacks_failed": reporter.callbacks_failed if reporter is not None else 0,
        }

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
                **self._build_heartbeat_metrics(),
            }
            write_heartbeat_file(self._settings.worker_heartbeat_path, heartbeat_payload)
            if self._processor is not None:
                with contextlib.suppress(Exception):
                    hb_ttl = max(60.0, self._settings.worker_heartbeat_max_age_seconds * 2.0)
                    await self._processor._queue.publish_worker_heartbeat(
                        worker_id=self._settings.worker_id,
                        payload=heartbeat_payload,
                        ttl_seconds=hb_ttl,
                    )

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

    def _create_processor_resources(
        self,
        *,
        http_client: httpx.AsyncClient | None = None,
    ) -> tuple[
        IndexingJobProcessor | None,
        Engine | None,
        RedisWorkerQueue | None,
        DocumentLoader | None,
    ]:
        if not self._enable_job_processing:
            return None, None, None, None

        owned_engine: Engine | None = None
        repo = self._job_repository
        if repo is None and (self._settings.relational_store_url or "").strip():
            try:
                owned_engine = create_rag_engine(self._settings.relational_store_url)
                repo = RelationalStoreRepository(create_session_factory(owned_engine))
            except ValueError as exc:
                _logger.warning(
                    "Worker relational store disabled: %s",
                    redact_credentials(str(exc)),
                    extra={"stage": "worker_startup", "worker_id": self._settings.worker_id},
                )
                return None, None, None, None

        if repo is None:
            return None, None, None, None

        owned_queue: RedisWorkerQueue | None = None
        queue: WorkerQueue
        if self._job_queue is not None:
            queue = self._job_queue
        elif (self._settings.redis_url or "").strip():
            owned_queue = RedisWorkerQueue(
                self._settings.redis_url,
                queue_key=self._settings.ingest_queue_key,
                processing_hash_key=self._settings.ingest_processing_hash_key,
                processing_zset_key=self._settings.ingest_processing_zset_key,
                retry_zset_key=self._settings.ingest_retry_zset_key,
                dlq_key=self._settings.ingest_dlq_key,
                cancel_prefix=self._settings.ingest_cancel_prefix,
                cancel_ttl_seconds=self._settings.ingest_dedup_ttl_seconds,
                worker_id=self._settings.worker_id,
                timeout_seconds=self._settings.readiness_timeout_seconds,
            )
            queue = owned_queue
        else:
            if owned_engine is not None:
                owned_engine.dispose()
            return None, None, None, None

        owned_loader: DocumentLoader | None = None
        self._owned_embedding_cache = None
        self._owned_answer_cache = create_answer_cache_store(self._settings)
        worker_answer_cache = (
            AnswerCacheService.from_settings(
                self._settings,
                self._owned_answer_cache,
                repository=repo,
            )
            if self._owned_answer_cache is not None
            else None
        )
        self._owned_vector_store = None
        effective_handler = self._job_handler
        if effective_handler is None:
            loader = self._document_loader
            if loader is None:
                owned_loader = ObjectStorageDocumentLoader.from_settings(self._settings)
                loader = owned_loader
            model_router: ModelRouter | None = None
            if http_client is not None:
                self._owned_embedding_cache = create_embedding_cache_store(self._settings)
                model_router = build_model_router(
                    self._settings.build_model_suite_config(),
                    http_client=http_client,
                    default_temperature=self._settings.generation_temperature,
                    default_max_tokens=self._settings.generation_max_tokens,
                    embedding_cache_store=self._owned_embedding_cache,
                    embedding_cache_ttl_seconds=self._settings.cache_embedding_ttl_seconds,
                )
            parser = self._document_parser
            if parser is None:
                vision_client = (
                    model_router.vision
                    if model_router is not None and self._settings.vision_fallback_enabled
                    else None
                )
                parser = DocumentParserService.from_settings(
                    self._settings,
                    vision_client=vision_client,
                )
            chunk_embedder = (
                ChunkEmbeddingService.from_settings(
                    self._settings,
                    embedding_client=model_router.embedding,
                )
                if model_router is not None
                else None
            )
            index_writer: VectorIndexWriterService | None = None
            if (self._settings.vector_store_url or "").strip():
                self._owned_vector_store = QdrantVectorStore.from_settings(self._settings)
                index_writer = VectorIndexWriterService.from_settings(
                    self._settings,
                    vector_store=self._owned_vector_store,
                    repository=repo,
                    answer_cache=worker_answer_cache,
                )
            effective_handler = DefaultIndexingJobExecutor(
                document_loader=loader,
                document_parser=parser,
                chunker=DocumentChunker.from_settings(self._settings),
                chunk_embedder=chunk_embedder,
                index_writer=index_writer,
                repository=repo,
            )

        reindex_coordinator = CollectionReindexService(
            settings=self._settings,
            repository=repo,
            vector_store=self._owned_vector_store,
            answer_cache=worker_answer_cache,
        )

        async def _on_terminal(msg: RagIngestQueueMessage) -> None:
            if msg.action == "reindex":
                await reindex_coordinator.advance_active_blue_green_runs(request_id=msg.request_id)

        processor = IndexingJobProcessor(
            settings=self._settings,
            repository=repo,
            queue=queue,
            handler=effective_handler,
            status_reporter=self._status_reporter,
            on_job_terminal=_on_terminal,
        )
        return processor, owned_engine, owned_queue, owned_loader

    async def run(
        self,
        stop_event: asyncio.Event | None = None,
        *,
        ready_event: asyncio.Event | None = None,
        max_cycles: int | None = None,
    ) -> None:
        """Run the async worker supervision and job-processing loops until stopped."""
        effective_stop = stop_event or asyncio.Event()
        startup_ctx = WorkerJobContext.from_incoming(
            job_id=f"boot-{uuid4().hex[:12]}",
            worker_id=self._settings.worker_id,
        )

        async with httpx.AsyncClient(
            timeout=self._settings.readiness_timeout_seconds
        ) as http_client:
            processor, owned_engine, owned_queue, owned_loader = self._create_processor_resources(
                http_client=http_client
            )
            self._processor = processor
            consumer_task: asyncio.Task[None] | None = None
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
                    if processor is not None:
                        consumer_task = asyncio.create_task(
                            processor.run_until_stopped(effective_stop)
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
                effective_stop.set()
                if consumer_task is not None:
                    with contextlib.suppress(asyncio.CancelledError):
                        await consumer_task
                if owned_loader is not None:
                    await owned_loader.aclose()
                if self._owned_embedding_cache is not None:
                    await self._owned_embedding_cache.aclose()
                    self._owned_embedding_cache = None
                if self._owned_answer_cache is not None:
                    await self._owned_answer_cache.aclose()
                    self._owned_answer_cache = None
                if self._owned_vector_store is not None:
                    await self._owned_vector_store.aclose()
                    self._owned_vector_store = None
                if owned_queue is not None:
                    await owned_queue.aclose()
                if owned_engine is not None:
                    owned_engine.dispose()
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
    job_repository: RelationalStoreRepository | None = None,
    job_queue: WorkerQueue | None = None,
    job_handler: IndexingJobHandler | None = None,
    document_loader: DocumentLoader | None = None,
    document_parser: DocumentParserService | None = None,
    status_reporter: IndexingStatusReporter | None = None,
    enable_job_processing: bool | None = None,
) -> None:
    """Configure logging and execute the worker runtime until stopped."""
    effective_settings = settings or get_settings()
    configure_logging(effective_settings.log_level)
    runtime = WorkerRuntime(
        effective_settings,
        probes=probes,
        job_repository=job_repository,
        job_queue=job_queue,
        job_handler=job_handler,
        document_loader=document_loader,
        document_parser=document_parser,
        status_reporter=status_reporter,
        enable_job_processing=enable_job_processing,
    )
    await runtime.run(stop_event=stop_event, ready_event=ready_event, max_cycles=max_cycles)
