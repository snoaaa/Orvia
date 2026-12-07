"""Domain models, timeout/backoff calculators, and stage execution context (#226)."""

from __future__ import annotations

import time
from collections.abc import AsyncIterator, Awaitable, Callable, Mapping
from contextlib import asynccontextmanager, suppress
from dataclasses import dataclass, field
from datetime import datetime
from typing import TYPE_CHECKING, Literal

from pydantic import Field, field_validator

if TYPE_CHECKING:
    from orvia_rag.indexing_pipeline.chunk_embedding.models import (
        ChunkEmbeddingResult,
        EmbeddedChunk,
    )
    from orvia_rag.indexing_pipeline.chunking.models import DocumentChunk, DocumentChunkResult
    from orvia_rag.indexing_pipeline.index_writer.models import (
        AccessMetadataUpdateResult,
        VectorDeleteResult,
        VectorWriteResult,
    )
    from orvia_rag.indexing_pipeline.loader.models import LoadedDocument
    from orvia_rag.indexing_pipeline.parsing_ocr.models import DocumentParseResult, ExtractedPage

from orvia_rag.contracts import (
    SUPPORTED_CONTRACT_VERSION,
    ContractBaseModel,
    ContractVersionStr,
    TrimmedNonEmptyStr,
)
from orvia_rag.indexing_pipeline.trigger.queue import RagIngestQueueMessage
from orvia_rag.support.observability import (
    async_log_stage,
    get_logger,
    get_request_id,
    redact_credentials,
)

_logger = get_logger("orvia_rag.worker.stages")


class JobProcessingError(RuntimeError):
    """Base structured failure raised while executing a queued indexing job (#226)."""

    def __init__(
        self,
        message: str,
        *,
        error_code: str = "RAG_INDEXING_FAILED",
    ) -> None:
        super().__init__(redact_credentials(message))
        self.error_code = error_code


class RetryableJobError(JobProcessingError):
    """Transient job failure that should be retried with exponential backoff."""

    def __init__(
        self,
        message: str,
        *,
        error_code: str = "RAG_INDEXING_TRANSIENT_ERROR",
    ) -> None:
        super().__init__(message, error_code=error_code)


class PermanentJobError(JobProcessingError):
    """Non-retryable job failure routed immediately to the dead-letter queue."""

    def __init__(
        self,
        message: str,
        *,
        error_code: str = "RAG_INDEXING_PERMANENT_ERROR",
    ) -> None:
        super().__init__(message, error_code=error_code)


class JobCanceledError(JobProcessingError):
    """Raised when an active job is canceled by deletion or a superseding upload."""

    def __init__(self, job_id: str) -> None:
        super().__init__(
            f"Indexing job '{job_id}' was canceled",
            error_code="RAG_JOB_CANCELED",
        )


class JobTimeoutError(RetryableJobError):
    """Raised when an indexing job exceeds its page-scaled execution deadline."""

    def __init__(self, timeout_seconds: float, page_count: int) -> None:
        super().__init__(
            f"Indexing job exceeded dynamic timeout of {timeout_seconds:.1f}s (pages={page_count})",
            error_code="RAG_INDEXING_TIMEOUT",
        )
        self.timeout_seconds = timeout_seconds
        self.page_count = page_count


class QueuedJobLease(ContractBaseModel):
    """Active processing lease tying a popped Redis queue item to a worker claim."""

    lease_id: TrimmedNonEmptyStr = Field(max_length=128)
    message: RagIngestQueueMessage
    raw_payload: str
    leased_at: datetime
    expires_at: datetime


class DeadLetterQueueEntry(ContractBaseModel):
    """Audit-ready dead-letter envelope written when retries exhaust or permanent errors occur."""

    contract_version: ContractVersionStr = SUPPORTED_CONTRACT_VERSION
    job_id: TrimmedNonEmptyStr = Field(max_length=128)
    idempotency_key: TrimmedNonEmptyStr = Field(max_length=128)
    request_id: TrimmedNonEmptyStr = Field(max_length=128)
    worker_id: TrimmedNonEmptyStr = Field(max_length=128)
    attempt_count: int = Field(ge=0)
    max_attempts: int = Field(ge=1)
    error_code: TrimmedNonEmptyStr = Field(max_length=64)
    error_message: str = Field(max_length=2000)
    stage_timings_ms: dict[str, float] = Field(default_factory=dict)
    failed_at: datetime
    original_message: RagIngestQueueMessage

    @field_validator("error_message")
    @classmethod
    def _redact_error_message(cls, value: str) -> str:
        return redact_credentials(value)[:2000]


@dataclass(slots=True)
class JobExecutionResult:
    """Summary produced by an IndexingJobHandler on successful completion."""

    page_count: int = 0
    chunk_count: int = 0
    ocr_confidence: float | None = None
    stage_timings_ms: dict[str, float] = field(default_factory=dict)
    status: Literal["available"] = "available"


def compute_job_timeout_seconds(
    page_count: int | None,
    *,
    base_seconds: float,
    per_page_seconds: float,
    max_seconds: float,
) -> float:
    """Compute a monotonic per-job execution timeout scaled by page count (spec §6)."""
    pages = max(0, page_count or 0)
    raw = base_seconds + (pages * per_page_seconds)
    return min(max_seconds, max(base_seconds, raw))


def compute_retry_delay_seconds(
    attempt_number: int,
    *,
    base_delay_seconds: float,
    max_delay_seconds: float,
    jitter_ratio: float = 0.0,
    rng_fraction: float | None = None,
) -> float:
    """Compute capped exponential backoff with optional deterministic/bounded jitter."""
    exponent = max(0, attempt_number - 1)
    multiplier = float(1 << min(exponent, 30))
    base = float(min(max_delay_seconds, max(0.0, base_delay_seconds * multiplier)))
    if base <= 0.0 or jitter_ratio <= 0.0:
        return base
    factor = 0.5 if rng_fraction is None else min(1.0, max(0.0, rng_fraction))
    # Bounded symmetric jitter around exponential backoff within [base*(1-r), max_delay_seconds].
    spread = base * jitter_ratio
    candidate = base + ((factor * 2.0 - 1.0) * spread)
    return float(min(max_delay_seconds, max(0.0, candidate)))


class StageExecutionContext:
    """Per-attempt helper recording stage timings, dynamic page timeouts, and DB checkpoints."""

    def __init__(
        self,
        *,
        job_id: str,
        request_id: str,
        worker_id: str,
        attempt: int,
        max_attempts: int,
        document_id: str,
        version_id: str,
        initial_page_count: int = 0,
        language_hint: Literal["fr", "en"] | None = None,
        initial_stage_timings_ms: Mapping[str, float] | None = None,
        on_page_count_update: Callable[[int], float] | None = None,
        on_check_canceled: Callable[[], Awaitable[bool]] | None = None,
        on_progress: Callable[
            [dict[str, float], int | None, int | None, float | None],
            Awaitable[bool],
        ]
        | None = None,
        on_stage_complete: Callable[[str], Awaitable[None]] | None = None,
    ) -> None:
        self.job_id = job_id
        self.request_id = request_id
        self.worker_id = worker_id
        self.attempt = attempt
        self.max_attempts = max_attempts
        self.document_id = document_id
        self.version_id = version_id
        self.language_hint = language_hint
        self.page_count = max(0, initial_page_count)
        self.chunk_count = 0
        self.ocr_confidence: float | None = None
        self.loaded_document: LoadedDocument | None = None
        self.parse_result: DocumentParseResult | None = None
        self.parsed_pages: list[ExtractedPage] | None = None
        self.chunk_result: DocumentChunkResult | None = None
        self.chunks: list[DocumentChunk] = []
        self.chunk_embedding_result: ChunkEmbeddingResult | None = None
        self.embedded_chunks: list[EmbeddedChunk] = []
        self.vector_write_result: VectorWriteResult | None = None
        self.vector_delete_result: VectorDeleteResult | None = None
        self.access_update_result: AccessMetadataUpdateResult | None = None
        self.stage_timings_ms: dict[str, float] = {
            k: float(v) for k, v in (initial_stage_timings_ms or {}).items()
        }
        self._on_page_count_update = on_page_count_update
        self._on_check_canceled = on_check_canceled
        self._on_progress = on_progress
        self._on_stage_complete = on_stage_complete

    def set_loaded_document(self, doc: LoadedDocument | None) -> None:
        """Attach or clear the verified temporary file descriptor for downstream stages."""
        self.loaded_document = doc

    def set_parse_result(self, result: DocumentParseResult | None) -> None:
        """Attach or clear parsed page/block extraction outputs for downstream stages."""
        self.parse_result = result
        self.parsed_pages = result.pages if result is not None else None

    def set_chunk_result(self, result: DocumentChunkResult | None) -> None:
        """Attach or clear generated structure-aware chunks for embedding and indexing stages."""
        self.chunk_result = result
        self.chunks = list(result.chunks) if result is not None else []
        if result is not None:
            self.chunk_count = result.chunk_count

    def set_chunk_embedding_result(self, result: ChunkEmbeddingResult | None) -> None:
        """Attach or clear embedded chunk vectors for Qdrant index writing stage."""
        self.chunk_embedding_result = result
        self.embedded_chunks = list(result.items) if result is not None else []

    def set_vector_write_result(self, result: VectorWriteResult | None) -> None:
        """Attach or clear Qdrant index-writer commit summary."""
        self.vector_write_result = result

    def set_vector_delete_result(self, result: VectorDeleteResult | None) -> None:
        """Attach or clear Qdrant deletion summary (#236)."""
        self.vector_delete_result = result

    def set_access_update_result(self, result: AccessMetadataUpdateResult | None) -> None:
        """Attach or clear Qdrant ACL payload update summary (#237)."""
        self.access_update_result = result

    async def check_canceled(self) -> bool:
        """Return True when the job has been marked canceled (RAGFlow has_canceled parity)."""
        if self._on_check_canceled is None:
            return False
        return await self._on_check_canceled()

    def log_extra(self) -> dict[str, object]:
        extra: dict[str, object] = {
            "job_id": self.job_id,
            "worker_id": self.worker_id,
            "attempt": self.attempt,
            "document_id": self.document_id,
            "version_id": self.version_id,
        }
        if self.language_hint is not None:
            extra["language_hint"] = self.language_hint
        return extra

    async def report_page_count(self, page_count: int) -> float | None:
        """Update discovered page count, extend active deadline, and checkpoint to DB."""
        cleaned = max(0, page_count)
        self.page_count = cleaned
        new_timeout = (
            self._on_page_count_update(cleaned) if self._on_page_count_update is not None else None
        )
        if self._on_progress is not None:
            await self._on_progress(dict(self.stage_timings_ms), cleaned, None, None)
        return new_timeout

    async def checkpoint_progress(
        self,
        *,
        page_count: int | None = None,
        chunk_count: int | None = None,
        ocr_confidence: float | None = None,
    ) -> None:
        """Flush intermediate counts and stage timings to the relational job ledger."""
        if page_count is not None:
            cleaned_pages = max(0, page_count)
            self.page_count = cleaned_pages
            if self._on_page_count_update is not None:
                self._on_page_count_update(cleaned_pages)
        if chunk_count is not None:
            self.chunk_count = max(0, chunk_count)
        if ocr_confidence is not None:
            self.ocr_confidence = ocr_confidence
        if self._on_progress is not None:
            await self._on_progress(
                dict(self.stage_timings_ms),
                self.page_count if page_count is not None else None,
                self.chunk_count if chunk_count is not None else None,
                ocr_confidence,
            )

    @asynccontextmanager
    async def stage(
        self,
        stage_name: str,
        *,
        extra: Mapping[str, object] | None = None,
    ) -> AsyncIterator[None]:
        """Time a pipeline stage, log with request_id, and persist duration to DB."""
        started = time.perf_counter()
        merged_extra: dict[str, object] = {
            **self.log_extra(),
            "request_id": get_request_id() or self.request_id,
            **(dict(extra) if extra else {}),
        }
        succeeded = False
        try:
            async with async_log_stage(_logger, stage_name, extra=merged_extra):
                yield
            succeeded = True
        finally:
            elapsed_ms = round((time.perf_counter() - started) * 1000, 2)
            self.stage_timings_ms[stage_name] = round(
                self.stage_timings_ms.get(stage_name, 0.0) + elapsed_ms,
                2,
            )
            if self._on_progress is not None:
                with suppress(Exception):
                    await self._on_progress(
                        {stage_name: self.stage_timings_ms[stage_name]}, None, None, None
                    )
            if succeeded and self._on_stage_complete is not None:
                with suppress(Exception):
                    await self._on_stage_complete(stage_name)
