"""Ingestion trigger service creating durable DB jobs and idempotent queue entries (#225)."""

from __future__ import annotations

import asyncio
import contextlib
import time
from collections.abc import AsyncIterator
from datetime import UTC, datetime
from typing import Literal

from pydantic import Field
from sqlalchemy.exc import SQLAlchemyError

from orvia_rag.contracts import (
    SUPPORTED_CONTRACT_VERSION,
    ContractBaseModel,
    ContractError,
    ContractErrorCode,
    ContractErrorDetail,
    ContractVersionStr,
    IngestAction,
    LowercaseUUID,
    RagIngestAcceptedResponse,
    RagIngestRequest,
    TrimmedNonEmptyStr,
)
from orvia_rag.core.config import RagSettings
from orvia_rag.indexing_pipeline.trigger.queue import (
    IngestionQueue,
    IngestionQueueError,
    RagIngestQueueMessage,
)
from orvia_rag.stores.relational_store import RagIndexingJob, RelationalStoreRepository
from orvia_rag.support.observability import (
    bind_request_id,
    get_logger,
    get_request_id,
    redact_credentials,
    sanitize_request_id,
)

_logger = get_logger("orvia_rag.ingestion_trigger")


def _as_utc(value: datetime) -> datetime:
    if value.tzinfo is None:
        return value.replace(tzinfo=UTC)
    return value.astimezone(UTC)


class IngestionJobStatus(ContractBaseModel):
    """Operational view of an indexing job persisted in the derived relational store (#225)."""

    contract_version: ContractVersionStr = SUPPORTED_CONTRACT_VERSION
    request_id: TrimmedNonEmptyStr | None = Field(default=None, max_length=128)
    job_id: TrimmedNonEmptyStr = Field(max_length=128)
    idempotency_key: TrimmedNonEmptyStr = Field(max_length=128)
    action: IngestAction
    document_id: LowercaseUUID
    version_id: LowercaseUUID
    school_id: LowercaseUUID
    space_id: LowercaseUUID
    collection_id: TrimmedNonEmptyStr = Field(max_length=64)
    status: TrimmedNonEmptyStr = Field(max_length=32)
    attempt_count: int = Field(ge=0)
    max_attempts: int = Field(ge=1)
    page_count: int = Field(ge=0)
    chunk_count: int = Field(ge=0)
    stage_timings_ms: dict[str, float] = Field(default_factory=dict)
    worker_id: str | None = None
    error_code: str | None = None
    created_at: datetime
    updated_at: datetime


class _KeyLockManager:
    """Refcounted per-key asyncio.Lock map with deterministic O(active-keys) cleanup."""

    def __init__(self) -> None:
        self._locks: dict[str, tuple[asyncio.Lock, int]] = {}

    @contextlib.asynccontextmanager
    async def lock(self, key: str) -> AsyncIterator[None]:
        entry = self._locks.get(key)
        if entry is None:
            lock_obj = asyncio.Lock()
            count = 1
        else:
            lock_obj, count = entry[0], entry[1] + 1
        self._locks[key] = (lock_obj, count)
        try:
            async with lock_obj:
                yield
        finally:
            cur_lock, cur_count = self._locks[key]
            if cur_count <= 1:
                self._locks.pop(key, None)
            else:
                self._locks[key] = (cur_lock, cur_count - 1)


class IndexingTriggerService:
    """Validates ingestion requests, persists idempotent jobs, and dispatches queue entries."""

    def __init__(
        self,
        *,
        settings: RagSettings,
        repository: RelationalStoreRepository,
        queue: IngestionQueue,
    ) -> None:
        self._settings = settings
        self._repository = repository
        self._queue = queue
        self._key_locks = _KeyLockManager()

    def _persist_job_sync(
        self,
        payload: RagIngestRequest,
        *,
        request_id: str,
        target_collection_id: str | None = None,
    ) -> tuple[RagIndexingJob, bool]:
        if target_collection_id is not None:
            resolved_cfg = self._repository.get_collection_config(target_collection_id)
            if resolved_cfg is None:
                raise ContractError(
                    ContractErrorCode.CONTRACT_VALIDATION_ERROR,
                    f"Unknown target collection config '{target_collection_id}'.",
                )
            collection = resolved_cfg
        else:
            collection = self._repository.ensure_active_collection_config(
                collection_name=self._settings.default_collection_name,
                config_version=self._settings.default_collection_config_version,
                embedding_model=self._settings.embedding.primary.model_name,
                embedding_dimension=self._settings.default_embedding_dimension,
                chunk_size_tokens=self._settings.default_chunk_size_tokens,
                chunk_overlap_tokens=self._settings.default_chunk_overlap_tokens,
                prompt_version=self._settings.default_prompt_version,
                rerank_model=self._settings.reranker.primary.model_name,
            )
        job, created = self._repository.create_or_reuse_indexing_job(
            idempotency_key=payload.idempotency_key,
            action=payload.action,
            document_id=payload.document_id,
            version_id=payload.version_id,
            school_id=payload.school_id,
            space_id=payload.space_id,
            collection_id=collection.id,
            request_id=request_id,
            max_attempts=self._settings.ingest_job_max_attempts,
        )
        if not created and (
            job.action != payload.action
            or job.document_id != payload.document_id
            or job.version_id != payload.version_id
            or job.school_id != payload.school_id
            or job.space_id != payload.space_id
        ):
            raise ContractError(
                ContractErrorCode.CONTRACT_VALIDATION_ERROR,
                "idempotencyKey is already bound to a different ingestion request.",
                http_status=409,
                retryable=False,
                details=[
                    ContractErrorDetail(
                        field="idempotencyKey",
                        code="idempotency_conflict",
                        reason=(
                            "An existing indexing job with this idempotencyKey belongs to a "
                            "different document, version, or action."
                        ),
                    )
                ],
            )
        return job, created

    async def _cancel_obsolete_jobs(
        self,
        *,
        payload: RagIngestRequest,
        new_job_id: str,
        effective_request_id: str,
    ) -> list[str]:
        """Cancel prior active document/version jobs using RAGFlow DB + Redis cancel pattern."""
        is_delete = payload.action == "delete"
        is_update_access = payload.action == "update_access"
        is_space_delete = is_delete and (
            payload.document_id.lower() == payload.space_id.lower()
            or payload.storage_key.rstrip("/").endswith("/deleted")
        )
        actions: tuple[str, ...] = (
            ("index", "reindex", "update_access")
            if is_delete
            else ("update_access",)
            if is_update_access
            else ("index", "reindex")
        )
        exclude_version_id = None if (is_delete or is_update_access) else payload.version_id
        reason = (
            "Canceled by space deletion request"
            if is_space_delete
            else "Canceled by document deletion request"
            if is_delete
            else "Superseded by newer access rule snapshot"
            if is_update_access
            else "Superseded by newer document version ingestion"
        )
        try:
            if is_space_delete:
                canceled_ids = await asyncio.to_thread(
                    self._repository.cancel_active_jobs_for_space,
                    space_id=payload.space_id,
                    exclude_job_id=new_job_id,
                    actions=actions,
                    reason=reason,
                )
            else:
                canceled_ids = await asyncio.to_thread(
                    self._repository.cancel_active_jobs_for_document,
                    document_id=payload.document_id,
                    exclude_job_id=new_job_id,
                    exclude_version_id=exclude_version_id,
                    actions=actions,
                    reason=reason,
                )
        except (SQLAlchemyError, ValueError, OSError) as exc:
            _logger.warning(
                "Failed to cancel superseded indexing jobs in DB: %s",
                redact_credentials(type(exc).__name__),
                extra={
                    "request_id": effective_request_id,
                    "stage": "ingestion_cancel",
                    "job_id": new_job_id,
                    "document_id": payload.document_id,
                    "result": "warning",
                },
            )
            return []

        if canceled_ids:
            try:
                await self._queue.mark_jobs_canceled(canceled_ids, reason=payload.action)
            except IngestionQueueError as exc:
                _logger.warning(
                    "Failed to publish Redis cancel marker (DB cancel remains active): %s",
                    redact_credentials(str(exc)),
                    extra={
                        "request_id": effective_request_id,
                        "stage": "ingestion_cancel",
                        "job_id": new_job_id,
                        "document_id": payload.document_id,
                        "result": "warning",
                    },
                )
        return canceled_ids

    async def submit(
        self,
        payload: RagIngestRequest,
        *,
        request_id: str | None = None,
        target_collection_id: str | None = None,
        suppress_cancel: bool = False,
    ) -> RagIngestAcceptedResponse:
        """Idempotently persist an indexing job, enqueue it once, and return 202 metadata."""
        started_at = time.perf_counter()
        effective_request_id = sanitize_request_id(
            request_id or get_request_id() or payload.request_id
        )

        with bind_request_id(effective_request_id):
            async with self._key_locks.lock(payload.idempotency_key):
                return await self._submit_locked(
                    payload,
                    effective_request_id=effective_request_id,
                    started_at=started_at,
                    target_collection_id=target_collection_id,
                    suppress_cancel=suppress_cancel,
                )

    async def _submit_locked(
        self,
        payload: RagIngestRequest,
        *,
        effective_request_id: str,
        started_at: float,
        target_collection_id: str | None = None,
        suppress_cancel: bool = False,
    ) -> RagIngestAcceptedResponse:
        try:
            job, created = await asyncio.to_thread(
                self._persist_job_sync,
                payload,
                request_id=effective_request_id,
                target_collection_id=target_collection_id,
            )
        except ContractError:
            raise
        except (SQLAlchemyError, ValueError, OSError) as exc:
            duration_ms = round((time.perf_counter() - started_at) * 1000, 2)
            _logger.warning(
                "Relational store error while creating indexing job: %s",
                redact_credentials(type(exc).__name__),
                extra={
                    "request_id": effective_request_id,
                    "stage": "ingestion_trigger",
                    "document_id": payload.document_id,
                    "version_id": payload.version_id,
                    "space_id": payload.space_id,
                    "action": payload.action,
                    "error_code": ContractErrorCode.RAG_STORE_UNAVAILABLE.value,
                    "duration_ms": duration_ms,
                    "result": "error",
                },
            )
            raise ContractError(
                ContractErrorCode.RAG_STORE_UNAVAILABLE,
                "Relational index store is temporarily unavailable.",
                retryable=True,
            ) from exc

        raw_language_hint = getattr(payload, "language_hint", None)
        language_hint: Literal["fr", "en"] | None = (
            raw_language_hint if raw_language_hint in {"fr", "en"} else None
        )
        queue_message = RagIngestQueueMessage(
            contract_version=SUPPORTED_CONTRACT_VERSION,
            job_id=job.id,
            idempotency_key=job.idempotency_key,
            request_id=effective_request_id,
            action=payload.action,
            school_id=payload.school_id,
            space_id=payload.space_id,
            document_id=payload.document_id,
            version_id=payload.version_id,
            version_no=payload.version_no,
            collection_id=job.collection_id,
            storage_key=payload.storage_key,
            mime_type=payload.mime_type,
            checksum=payload.checksum,
            access_rules=payload.access_rules,
            language_hint=language_hint,
            attempt=0,
            max_attempts=job.max_attempts,
            enqueued_at=_as_utc(job.created_at),
        )

        should_enqueue = created or job.status == "pending"
        enqueued_now = False
        if should_enqueue:
            try:
                enqueued_now = await self._queue.enqueue(queue_message)
            except IngestionQueueError as exc:
                if created:
                    with contextlib.suppress(SQLAlchemyError, ValueError, OSError):
                        await asyncio.to_thread(
                            self._repository.delete_pending_job_if_unclaimed,
                            job.id,
                        )
                duration_ms = round((time.perf_counter() - started_at) * 1000, 2)
                _logger.warning(
                    "Queue dispatch failed while accepting indexing job: %s",
                    redact_credentials(str(exc)),
                    extra={
                        "request_id": effective_request_id,
                        "stage": "ingestion_trigger",
                        "job_id": job.id,
                        "document_id": payload.document_id,
                        "version_id": payload.version_id,
                        "space_id": payload.space_id,
                        "action": payload.action,
                        "error_code": ContractErrorCode.RAG_STORE_UNAVAILABLE.value,
                        "duration_ms": duration_ms,
                        "result": "error",
                    },
                )
                raise ContractError(
                    ContractErrorCode.RAG_STORE_UNAVAILABLE,
                    "Ingestion queue is temporarily unavailable.",
                    retryable=True,
                ) from exc

        if (
            not suppress_cancel
            and created
            and payload.action in {"index", "reindex", "delete", "update_access"}
        ):
            await self._cancel_obsolete_jobs(
                payload=payload,
                new_job_id=job.id,
                effective_request_id=effective_request_id,
            )

        if created and payload.action in {"index", "reindex"}:
            try:
                await asyncio.to_thread(
                    self._repository.upsert_registry_entry,
                    document_id=payload.document_id,
                    version_id=payload.version_id,
                    school_id=payload.school_id,
                    space_id=payload.space_id,
                    collection_id=job.collection_id,
                    checksum=payload.checksum,
                    index_state="pending",
                )
            except (SQLAlchemyError, ValueError, OSError) as exc:
                _logger.warning(
                    "Pending registry entry update failed after queue dispatch: %s",
                    redact_credentials(type(exc).__name__),
                    extra={
                        "request_id": effective_request_id,
                        "stage": "ingestion_trigger",
                        "job_id": job.id,
                        "document_id": payload.document_id,
                        "version_id": payload.version_id,
                        "space_id": payload.space_id,
                        "action": payload.action,
                        "result": "warning",
                    },
                )

        deduplicated = not created
        duration_ms = round((time.perf_counter() - started_at) * 1000, 2)
        _logger.info(
            "Accepted indexing job %s (deduplicated=%s, enqueued=%s)",
            job.id,
            deduplicated,
            enqueued_now,
            extra={
                "request_id": effective_request_id,
                "stage": "ingestion_trigger",
                "job_id": job.id,
                "document_id": payload.document_id,
                "version_id": payload.version_id,
                "space_id": payload.space_id,
                "action": payload.action,
                "deduplicated": deduplicated,
                "enqueued": enqueued_now,
                "queue_key": self._queue.queue_key,
                "duration_ms": duration_ms,
                "result": "ok",
            },
        )
        return RagIngestAcceptedResponse(
            contract_version=SUPPORTED_CONTRACT_VERSION,
            request_id=effective_request_id,
            job_id=job.id,
            document_id=job.document_id,
            version_id=job.version_id,
            status="pending",
            deduplicated=deduplicated,
            accepted_at=_as_utc(job.created_at),
        )

    async def get_job_status(
        self, job_id: str, *, request_id: str | None = None
    ) -> IngestionJobStatus:
        """Fetch an indexing job ledger record by job_id."""
        cleaned_id = job_id.strip()
        if not cleaned_id or len(cleaned_id) > 128:
            raise ContractError(
                ContractErrorCode.CONTRACT_VALIDATION_ERROR,
                "jobId must be between 1 and 128 non-blank characters.",
                http_status=400,
                retryable=False,
            )
        effective_request_id = sanitize_request_id(request_id or get_request_id())
        with bind_request_id(effective_request_id):
            try:
                job = await asyncio.to_thread(self._repository.get_job, cleaned_id)
            except (SQLAlchemyError, ValueError, OSError) as exc:
                _logger.warning(
                    "Relational store error while reading indexing job %s: %s",
                    cleaned_id,
                    redact_credentials(type(exc).__name__),
                    extra={
                        "request_id": effective_request_id,
                        "stage": "ingestion_trigger",
                        "job_id": cleaned_id,
                        "error_code": ContractErrorCode.RAG_STORE_UNAVAILABLE.value,
                        "result": "error",
                    },
                )
                raise ContractError(
                    ContractErrorCode.RAG_STORE_UNAVAILABLE,
                    "Relational index store is temporarily unavailable.",
                    retryable=True,
                ) from exc

            if job is None:
                raise ContractError(
                    ContractErrorCode.RAG_DOCUMENT_NOT_FOUND,
                    f"Indexing job '{cleaned_id}' was not found.",
                    http_status=404,
                    retryable=False,
                )

        action: IngestAction
        if job.action in {"index", "reindex", "delete", "update_access"}:
            action = job.action  # type: ignore[assignment]
        else:
            action = "index"

        return IngestionJobStatus(
            contract_version=SUPPORTED_CONTRACT_VERSION,
            request_id=effective_request_id,
            job_id=job.id,
            idempotency_key=job.idempotency_key,
            action=action,
            document_id=job.document_id,
            version_id=job.version_id,
            school_id=job.school_id,
            space_id=job.space_id,
            collection_id=job.collection_id,
            status=job.status,
            attempt_count=job.attempt_count,
            max_attempts=job.max_attempts,
            page_count=job.page_count,
            chunk_count=job.chunk_count,
            stage_timings_ms=dict(job.stage_timings_ms or {}),
            worker_id=job.worker_id,
            error_code=job.error_code,
            created_at=_as_utc(job.created_at),
            updated_at=_as_utc(job.updated_at),
        )
