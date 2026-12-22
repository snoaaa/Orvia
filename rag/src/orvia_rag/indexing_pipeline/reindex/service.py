"""Zero-downtime collection, space & version reindex orchestration service (#238)."""

from __future__ import annotations

import asyncio
import time
from typing import Literal, cast
from uuid import uuid4

from sqlalchemy.exc import SQLAlchemyError

from orvia_rag.contracts import (
    SUPPORTED_CONTRACT_VERSION,
    ContractError,
    ContractErrorCode,
    ContractErrorDetail,
    RagIngestRequest,
    RagReindexAcceptedResponse,
    RagReindexBuildMode,
    RagReindexRequest,
    RagReindexScope,
    RagReindexStatus,
    RagReindexStatusResponse,
)
from orvia_rag.core.config import RagSettings
from orvia_rag.indexing_pipeline.trigger.queue import IngestionQueue, IngestionQueueError
from orvia_rag.indexing_pipeline.trigger.service import IndexingTriggerService
from orvia_rag.stores.relational_store.models import RagCollectionConfig, RagReindexRun, utc_now
from orvia_rag.stores.relational_store.repository import RelationalStoreRepository
from orvia_rag.stores.vector_store.qdrant_store import QdrantVectorStore
from orvia_rag.support.cache import AnswerCacheInvalidator
from orvia_rag.support.observability import (
    bind_request_id,
    get_logger,
    get_request_id,
    redact_credentials,
    sanitize_request_id,
)

_logger = get_logger("orvia_rag.indexing.reindex")

_ADMIN_ROLES: frozenset[str] = frozenset({"PLATFORM_ADMIN", "SCHOOL_ADMIN"})


class CollectionReindexService:
    """Orchestrates version, space, school, and blue/green collection rebuilds (#238)."""

    def __init__(
        self,
        *,
        settings: RagSettings,
        repository: RelationalStoreRepository,
        queue: IngestionQueue | None = None,
        trigger_service: IndexingTriggerService | None = None,
        vector_store: QdrantVectorStore | None = None,
        answer_cache: AnswerCacheInvalidator | None = None,
    ) -> None:
        self._settings = settings
        self._repository = repository
        self._queue = queue
        if trigger_service is not None:
            self._trigger: IndexingTriggerService | None = trigger_service
        elif queue is not None:
            self._trigger = IndexingTriggerService(
                settings=settings,
                repository=repository,
                queue=queue,
            )
        else:
            self._trigger = None
        self._vector_store = vector_store
        self._answer_cache = answer_cache

    def set_answer_cache(self, answer_cache: AnswerCacheInvalidator | None) -> None:
        """Bind answer cache invalidator after async lifespan resource creation."""
        self._answer_cache = answer_cache

    def _validate_and_resolve_mode(self, payload: RagReindexRequest) -> RagReindexBuildMode:
        role = payload.requested_by_role.strip().upper()
        if role not in _ADMIN_ROLES:
            raise ContractError(
                ContractErrorCode.RAG_FORBIDDEN,
                "Only PLATFORM_ADMIN or SCHOOL_ADMIN administrators can trigger reindexing.",
                details=[
                    ContractErrorDetail(
                        field="requestedByRole",
                        code="admin_role_required",
                        reason=f"Role '{role}' is not authorized to trigger reindexing.",
                    )
                ],
            )

        if role == "SCHOOL_ADMIN":
            if payload.school_id is None:
                raise ContractError(
                    ContractErrorCode.RAG_FORBIDDEN,
                    "SCHOOL_ADMIN reindex requests must specify their schoolId.",
                    details=[
                        ContractErrorDetail(
                            field="schoolId",
                            code="school_scope_required",
                            reason="Only PLATFORM_ADMIN can trigger cross-school reindexing.",
                        )
                    ],
                )
            for item in payload.items:
                if item.school_id != payload.school_id:
                    raise ContractError(
                        ContractErrorCode.RAG_FORBIDDEN,
                        "SCHOOL_ADMIN cannot reindex documents belonging to another school.",
                        details=[
                            ContractErrorDetail(
                                field="items",
                                code="cross_school_forbidden",
                                reason=(
                                    f"Document '{item.document_id}' belongs to a different school."
                                ),
                            )
                        ],
                    )
            if payload.build_mode == "blue_green":
                raise ContractError(
                    ContractErrorCode.RAG_FORBIDDEN,
                    "Full collection blue/green rebuild is restricted to PLATFORM_ADMIN.",
                    details=[
                        ContractErrorDetail(
                            field="buildMode",
                            code="platform_admin_required",
                            reason=(
                                "Global collection rebuilds replace shared vector storage across "
                                "all schools and require PLATFORM_ADMIN."
                            ),
                        )
                    ],
                )

        if payload.scope in {"version", "document"}:
            if len(payload.items) != 1:
                raise ContractError(
                    ContractErrorCode.CONTRACT_VALIDATION_ERROR,
                    "Version/document reindex requests must contain exactly one item.",
                    details=[
                        ContractErrorDetail(
                            field="items",
                            code="single_item_required",
                            reason=f"Expected 1 item for scope '{payload.scope}'.",
                        )
                    ],
                )
            if payload.build_mode == "blue_green":
                raise ContractError(
                    ContractErrorCode.CONTRACT_VALIDATION_ERROR,
                    "Single-document reindex uses in_place zero-downtime version replacement.",
                )
        elif payload.scope == "space":
            if payload.space_id is None:
                raise ContractError(
                    ContractErrorCode.CONTRACT_VALIDATION_ERROR,
                    "Space reindex requests must specify spaceId.",
                )
            for item in payload.items:
                if item.space_id != payload.space_id:
                    raise ContractError(
                        ContractErrorCode.CONTRACT_VALIDATION_ERROR,
                        "All items in a space reindex must belong to the requested spaceId.",
                    )
            if payload.build_mode == "blue_green":
                raise ContractError(
                    ContractErrorCode.CONTRACT_VALIDATION_ERROR,
                    "Space reindex runs in_place without tearing down shared collections.",
                )

        if payload.build_mode is not None:
            return payload.build_mode
        if payload.scope == "collection" and payload.school_id is None:
            return "blue_green"
        return "in_place"

    def _ensure_source_collection(self) -> RagCollectionConfig:
        return self._repository.ensure_active_collection_config(
            collection_name=self._settings.default_collection_name,
            config_version=self._settings.default_collection_config_version,
            embedding_model=self._settings.embedding.primary.model_name,
            embedding_dimension=self._settings.default_embedding_dimension,
            chunk_size_tokens=self._settings.default_chunk_size_tokens,
            chunk_overlap_tokens=self._settings.default_chunk_overlap_tokens,
            prompt_version=self._settings.default_prompt_version,
            rerank_model=self._settings.reranker.primary.model_name,
        )

    async def start_reindex(
        self,
        payload: RagReindexRequest,
        *,
        request_id: str | None = None,
    ) -> RagReindexAcceptedResponse:
        """Validate RBAC, create durable run + collection config, and enqueue reindex jobs."""
        started_at = time.perf_counter()
        effective_request_id = sanitize_request_id(
            request_id or get_request_id() or payload.request_id
        )

        with bind_request_id(effective_request_id):
            build_mode = self._validate_and_resolve_mode(payload)
            scoped_idem = f"{payload.scope}:{payload.idempotency_key}"

            existing = await asyncio.to_thread(
                self._repository.get_reindex_run_by_idempotency_key,
                scoped_idem,
            )
            if existing is not None:
                return self._build_accepted_response(
                    existing,
                    request_id=effective_request_id,
                    deduplicated=True,
                )

            try:
                source_cfg = await asyncio.to_thread(self._ensure_source_collection)
            except (SQLAlchemyError, ValueError, OSError) as exc:
                raise ContractError(
                    ContractErrorCode.RAG_STORE_UNAVAILABLE,
                    f"Relational store unavailable preparing reindex: {type(exc).__name__}",
                    retryable=True,
                ) from exc

            target_cfg = source_cfg
            alias_name: str | None = None
            if build_mode == "blue_green":
                raw_alias = (self._settings.vector_collection_alias or "").strip()
                alias_name = raw_alias or None
                if (
                    alias_name
                    and alias_name != source_cfg.collection_name
                    and self._vector_store is not None
                    and await self._vector_store.collection_exists(source_cfg.collection_name)
                ):
                    await self._vector_store.switch_alias(alias_name, source_cfg.collection_name)

                target_name = self._choose_shadow_collection_name(
                    payload=payload,
                    source_name=source_cfg.collection_name,
                )
                extra = dict(source_cfg.extra_params or {})
                if payload.embedding_model_version is not None:
                    extra["embedding_model_version"] = payload.embedding_model_version
                else:
                    extra.setdefault(
                        "embedding_model_version",
                        self._settings.embedding_model_version,
                    )
                target_cfg = await asyncio.to_thread(
                    self._repository.upsert_collection_config,
                    collection_name=target_name,
                    config_version=payload.config_version
                    or f"{source_cfg.config_version}-rebuild-{uuid4().hex[:6]}",
                    embedding_model=payload.embedding_model or source_cfg.embedding_model,
                    embedding_dimension=(
                        payload.embedding_dimension or source_cfg.embedding_dimension
                    ),
                    chunk_size_tokens=payload.chunk_size_tokens or source_cfg.chunk_size_tokens,
                    chunk_overlap_tokens=(
                        payload.chunk_overlap_tokens
                        if payload.chunk_overlap_tokens is not None
                        else source_cfg.chunk_overlap_tokens
                    ),
                    prompt_version=payload.prompt_version or source_cfg.prompt_version,
                    rerank_model=source_cfg.rerank_model,
                    extra_params=extra,
                    activate=False,
                )
                if self._vector_store is not None:
                    await self._vector_store.ensure_collection(
                        target_cfg.collection_name,
                        vector_size=target_cfg.embedding_dimension,
                        sparse_enabled=self._settings.embedding_sparse_enabled,
                        sparse_idf=not self._settings.embedding_provides_model_sparse(),
                    )

            run, created = await asyncio.to_thread(
                self._repository.create_or_reuse_reindex_run,
                scope=payload.scope,
                build_mode=build_mode,
                source_collection_id=source_cfg.id,
                target_collection_id=target_cfg.id,
                alias_name=alias_name,
                school_id=payload.school_id,
                space_id=payload.space_id,
                job_ids=[],
                expected_total_jobs=len(payload.items),
                auto_cutover=payload.auto_cutover,
                delete_old_collection=payload.delete_old_collection,
                status="running" if payload.items else "ready_to_cutover",
                idempotency_key=scoped_idem,
                request_id=effective_request_id,
                requested_by_user_id=payload.requested_by_user_id,
                requested_by_role=payload.requested_by_role.strip().upper(),
            )
            if not created:
                return self._build_accepted_response(
                    run,
                    request_id=effective_request_id,
                    deduplicated=True,
                )

            job_ids: list[str] = []
            for item in payload.items:
                ingest_req = RagIngestRequest(
                    contract_version=SUPPORTED_CONTRACT_VERSION,
                    request_id=effective_request_id,
                    action="reindex",
                    idempotency_key=f"reindex:{run.id}:{item.version_id}",
                    school_id=item.school_id,
                    space_id=item.space_id,
                    document_id=item.document_id,
                    version_id=item.version_id,
                    version_no=item.version_no,
                    storage_key=item.storage_key,
                    mime_type=item.mime_type,
                    checksum=item.checksum,
                    language_hint=item.language_hint,
                    access_rules=item.access_rules,
                )
                if self._trigger is None:
                    raise ContractError(
                        ContractErrorCode.RAG_STORE_UNAVAILABLE,
                        "Ingestion queue is not configured for reindexing.",
                        retryable=True,
                    )
                accepted = await self._trigger.submit(
                    ingest_req,
                    request_id=effective_request_id,
                    target_collection_id=target_cfg.id if build_mode == "blue_green" else None,
                    suppress_cancel=(build_mode == "blue_green"),
                )
                job_ids.append(accepted.job_id)

            final_initial_status: RagReindexStatus = "running"
            if not job_ids:
                final_initial_status = (
                    "ready_to_cutover" if build_mode == "blue_green" else "completed"
                )
            run = await asyncio.to_thread(
                self._repository.update_reindex_run,
                run.id,
                status=final_initial_status,
                job_ids=job_ids,
                expected_total_jobs=len(job_ids),
                finished_at=utc_now() if final_initial_status == "completed" else None,
            )

            if build_mode == "blue_green" and not job_ids and payload.auto_cutover:
                await self.cutover(run.id, request_id=effective_request_id)
                refreshed = await asyncio.to_thread(self._repository.get_reindex_run, run.id)
                if refreshed is not None:
                    run = refreshed

            duration_ms = round((time.perf_counter() - started_at) * 1000, 2)
            _logger.info(
                "Started %s reindex run %s (%s jobs, mode=%s)",
                payload.scope,
                run.id,
                len(job_ids),
                build_mode,
                extra={
                    "request_id": effective_request_id,
                    "stage": "reindex_trigger",
                    "reindex_id": run.id,
                    "scope": payload.scope,
                    "build_mode": build_mode,
                    "school_id": payload.school_id,
                    "space_id": payload.space_id,
                    "source_collection_name": source_cfg.collection_name,
                    "target_collection_name": target_cfg.collection_name,
                    "total_jobs": len(job_ids),
                    "duration_ms": duration_ms,
                    "result": "ok",
                },
            )
            return self._build_accepted_response(
                run,
                request_id=effective_request_id,
                deduplicated=False,
            )

    def _choose_shadow_collection_name(
        self,
        *,
        payload: RagReindexRequest,
        source_name: str,
    ) -> str:
        if payload.target_collection_name:
            requested = payload.target_collection_name.strip()
            if requested == source_name:
                raise ContractError(
                    ContractErrorCode.CONTRACT_VALIDATION_ERROR,
                    (
                        "targetCollectionName must differ from the active collection during "
                        "blue/green rebuild."
                    ),
                )
            existing = self._repository.get_collection_config_by_name(requested)
            if existing is not None and existing.is_active:
                raise ContractError(
                    ContractErrorCode.CONTRACT_VALIDATION_ERROR,
                    f"Collection '{requested}' is already active.",
                )
            return requested

        seq = self._repository.next_index_version()
        candidate = f"{self._settings.default_collection_name}_v{seq}_{uuid4().hex[:6]}"
        while candidate == source_name:
            candidate = f"{self._settings.default_collection_name}_v{seq}_{uuid4().hex[:6]}"
        return candidate

    async def get_status(
        self,
        reindex_id: str,
        *,
        request_id: str | None = None,
    ) -> RagReindexStatusResponse:
        """Inspect progress of a reindex run and auto-cutover finished blue/green runs."""
        effective_request_id = sanitize_request_id(request_id or get_request_id())
        await self.try_advance_run(reindex_id, request_id=effective_request_id)
        run = await asyncio.to_thread(self._repository.get_reindex_run, reindex_id)
        if run is None:
            raise ContractError(
                ContractErrorCode.RAG_DOCUMENT_NOT_FOUND,
                f"Reindex run '{reindex_id}' was not found.",
            )
        return await asyncio.to_thread(
            self._build_status_response,
            run,
            request_id=effective_request_id,
        )

    async def try_advance_run(
        self,
        reindex_id: str,
        *,
        request_id: str | None = None,
    ) -> None:
        """Transition finished reindex runs to completed/failed and run auto-cutover."""
        run = await asyncio.to_thread(self._repository.get_reindex_run, reindex_id)
        if run is None or run.status in {"completed", "failed", "canceled"}:
            return

        counts = await asyncio.to_thread(self._repository.get_jobs_status_summary, run.job_ids)
        total = len(run.job_ids)
        completed = counts["available"]
        in_flight = counts["pending"] + counts["running"] + counts["retrying"]
        failed = counts["error"] + counts["dead_letter"]
        canceled = counts["canceled"]
        if in_flight > 0:
            return

        effective_req = sanitize_request_id(request_id or run.request_id)
        if failed > 0:
            await asyncio.to_thread(
                self._repository.update_reindex_run,
                run.id,
                status="failed",
                finished_at=utc_now(),
                error_code="RAG_REINDEX_FAILED",
                error_message=f"{failed} reindex job(s) failed; kept source collection active.",
            )
            return

        if total > 0 and canceled > 0 and completed < total:
            await asyncio.to_thread(
                self._repository.update_reindex_run,
                run.id,
                status="canceled",
                finished_at=utc_now(),
            )
            return

        if run.build_mode == "blue_green":
            if run.auto_cutover:
                await self.cutover(run.id, request_id=effective_req)
            elif run.status != "ready_to_cutover":
                await asyncio.to_thread(
                    self._repository.update_reindex_run,
                    run.id,
                    status="ready_to_cutover",
                )
        else:
            await asyncio.to_thread(
                self._repository.update_reindex_run,
                run.id,
                status="completed",
                finished_at=utc_now(),
            )

    async def advance_active_blue_green_runs(self, *, request_id: str | None = None) -> None:
        """Called by worker runtime after job completion so blue/green cutover occurs promptly."""
        active_runs = await asyncio.to_thread(self._repository.list_active_blue_green_runs)
        for run in active_runs:
            await self.try_advance_run(run.id, request_id=request_id or run.request_id)

    async def cutover(
        self,
        reindex_id: str,
        *,
        request_id: str | None = None,
    ) -> RagReindexStatusResponse:
        """Atomically switch active collection/alias to shadow build & remove old collection."""
        effective_req = sanitize_request_id(request_id or get_request_id())
        run = await asyncio.to_thread(self._repository.get_reindex_run, reindex_id)
        if run is None:
            raise ContractError(
                ContractErrorCode.RAG_DOCUMENT_NOT_FOUND,
                f"Reindex run '{reindex_id}' was not found.",
            )
        if run.build_mode != "blue_green":
            raise ContractError(
                ContractErrorCode.CONTRACT_VALIDATION_ERROR,
                "Only blue/green collection rebuild runs require cutover.",
                http_status=409,
            )
        if run.status == "completed":
            return await asyncio.to_thread(
                self._build_status_response, run, request_id=effective_req
            )
        if run.status in {"failed", "canceled"}:
            raise ContractError(
                ContractErrorCode.CONTRACT_VALIDATION_ERROR,
                f"Cannot cut over a {run.status} reindex run.",
                http_status=409,
            )

        counts = await asyncio.to_thread(self._repository.get_jobs_status_summary, run.job_ids)
        in_flight = counts["pending"] + counts["running"] + counts["retrying"]
        failed = counts["error"] + counts["dead_letter"]
        if in_flight > 0:
            raise ContractError(
                ContractErrorCode.CONTRACT_VALIDATION_ERROR,
                f"Reindex run '{reindex_id}' still has {in_flight} job(s) in flight.",
                http_status=409,
            )
        if failed > 0:
            raise ContractError(
                ContractErrorCode.CONTRACT_VALIDATION_ERROR,
                f"Reindex run '{reindex_id}' has {failed} failed job(s); cutover blocked.",
                http_status=409,
            )

        if run.target_collection_id is None:
            raise ContractError(
                ContractErrorCode.RAG_INTERNAL_ERROR,
                "Missing target_collection_id on blue/green reindex run.",
            )

        source_cfg = (
            await asyncio.to_thread(
                self._repository.get_collection_config, run.source_collection_id
            )
            if run.source_collection_id
            else None
        )
        target_cfg = await asyncio.to_thread(
            self._repository.get_collection_config, run.target_collection_id
        )
        if target_cfg is None:
            raise ContractError(
                ContractErrorCode.RAG_INTERNAL_ERROR,
                "Target collection configuration disappeared before cutover.",
            )

        await asyncio.to_thread(
            self._repository.update_reindex_run,
            run.id,
            status="cutting_over",
        )

        # Step 1: Switch live Qdrant alias first (zero search downtime).
        if (
            self._vector_store is not None
            and run.alias_name
            and run.alias_name != target_cfg.collection_name
        ):
            await self._vector_store.switch_alias(run.alias_name, target_cfg.collection_name)

        # Step 2: Atomically activate new collection config and bump cache counter.
        await asyncio.to_thread(self._repository.activate_collection_config, target_cfg.id)
        if self._answer_cache is not None:
            await self._answer_cache.invalidate_on_change(purge=True)

        # Step 3: Remove obsolete source collection and tomb-stone its registry rows.
        old_deleted = False
        if run.delete_old_collection and source_cfg is not None and source_cfg.id != target_cfg.id:
            if self._vector_store is not None:
                old_deleted = await self._vector_store.delete_collection(source_cfg.collection_name)
            await asyncio.to_thread(self._repository.mark_collection_entries_deleted, source_cfg.id)

        now = utc_now()
        updated = await asyncio.to_thread(
            self._repository.update_reindex_run,
            run.id,
            status="completed",
            old_collection_deleted=old_deleted,
            cutover_at=now,
            finished_at=now,
        )
        _logger.info(
            "Completed zero-downtime blue/green cutover for reindex run %s",
            run.id,
            extra={
                "request_id": effective_req,
                "stage": "reindex_cutover",
                "reindex_id": run.id,
                "source_collection_name": source_cfg.collection_name if source_cfg else None,
                "target_collection_name": target_cfg.collection_name,
                "alias_name": run.alias_name,
                "old_collection_deleted": old_deleted,
                "result": "ok",
            },
        )
        return await asyncio.to_thread(
            self._build_status_response, updated, request_id=effective_req
        )

    async def cancel(
        self,
        reindex_id: str,
        *,
        request_id: str | None = None,
    ) -> RagReindexStatusResponse:
        """Cancel an in-flight reindex run and drop any inactive shadow collection safely."""
        effective_req = sanitize_request_id(request_id or get_request_id())
        run = await asyncio.to_thread(self._repository.get_reindex_run, reindex_id)
        if run is None:
            raise ContractError(
                ContractErrorCode.RAG_DOCUMENT_NOT_FOUND,
                f"Reindex run '{reindex_id}' was not found.",
            )
        if run.status in {"completed", "failed", "canceled"}:
            return await asyncio.to_thread(
                self._build_status_response, run, request_id=effective_req
            )

        canceled_ids: list[str] = []
        for jid in run.job_ids:
            if await asyncio.to_thread(
                self._repository.cancel_job_if_active,
                jid,
                reason="Reindex run canceled by administrator",
            ):
                canceled_ids.append(jid)
        if canceled_ids and self._queue is not None:
            try:
                await self._queue.mark_jobs_canceled(canceled_ids, reason="reindex_canceled")
            except IngestionQueueError as exc:
                _logger.warning(
                    "Failed to publish Redis cancel marker during reindex cancel: %s",
                    redact_credentials(str(exc)),
                    extra={
                        "request_id": effective_req,
                        "stage": "reindex_cancel",
                        "reindex_id": run.id,
                        "result": "warning",
                    },
                )

        if run.build_mode == "blue_green" and run.target_collection_id:
            target_cfg = await asyncio.to_thread(
                self._repository.get_collection_config, run.target_collection_id
            )
            if target_cfg is not None and not target_cfg.is_active:
                if self._vector_store is not None:
                    await self._vector_store.delete_collection(target_cfg.collection_name)
                await asyncio.to_thread(
                    self._repository.mark_collection_entries_deleted, target_cfg.id
                )

        updated = await asyncio.to_thread(
            self._repository.update_reindex_run,
            run.id,
            status="canceled",
            finished_at=utc_now(),
        )
        return await asyncio.to_thread(
            self._build_status_response, updated, request_id=effective_req
        )

    def _resolve_collection_names(self, run: RagReindexRun) -> tuple[str, str, str]:
        source_cfg = (
            self._repository.get_collection_config(run.source_collection_id)
            if run.source_collection_id
            else None
        )
        target_cfg = (
            self._repository.get_collection_config(run.target_collection_id)
            if run.target_collection_id
            else None
        )
        active_cfg = self._repository.get_active_collection_config()
        source_name = (
            source_cfg.collection_name
            if source_cfg is not None
            else self._settings.default_collection_name
        )
        target_name = target_cfg.collection_name if target_cfg is not None else source_name
        active_name = active_cfg.collection_name if active_cfg is not None else source_name
        return source_name, target_name, active_name

    def _build_accepted_response(
        self,
        run: RagReindexRun,
        *,
        request_id: str,
        deduplicated: bool,
    ) -> RagReindexAcceptedResponse:
        source_name, target_name, _ = self._resolve_collection_names(run)
        return RagReindexAcceptedResponse(
            contract_version=SUPPORTED_CONTRACT_VERSION,
            request_id=request_id,
            reindex_id=run.id,
            scope=cast(RagReindexScope, run.scope),
            build_mode=cast(RagReindexBuildMode, run.build_mode),
            status=cast(RagReindexStatus, run.status),
            school_id=run.school_id,
            space_id=run.space_id,
            source_collection_name=source_name,
            target_collection_name=target_name,
            total_jobs=len(run.job_ids),
            job_ids=list(run.job_ids),
            deduplicated=deduplicated,
            created_at=run.created_at,
        )

    def _build_status_response(
        self,
        run: RagReindexRun,
        *,
        request_id: str,
    ) -> RagReindexStatusResponse:
        source_name, target_name, active_name = self._resolve_collection_names(run)
        counts = self._repository.get_jobs_status_summary(run.job_ids)
        total = len(run.job_ids)
        completed = counts["available"]
        pending = counts["pending"] + counts["retrying"]
        running = counts["running"]
        failed = counts["error"] + counts["dead_letter"]
        canceled = counts["canceled"]
        terminal_cnt = completed + failed + canceled
        pct = (
            100.0
            if (total == 0 and run.status == "completed")
            else (0.0 if total == 0 else round(100.0 * terminal_cnt / total, 2))
        )
        return RagReindexStatusResponse(
            contract_version=SUPPORTED_CONTRACT_VERSION,
            request_id=request_id,
            reindex_id=run.id,
            scope=cast(RagReindexScope, run.scope),
            build_mode=cast(RagReindexBuildMode, run.build_mode),
            status=cast(RagReindexStatus, run.status),
            school_id=run.school_id,
            space_id=run.space_id,
            source_collection_name=source_name,
            target_collection_name=target_name,
            active_collection_name=active_name,
            total_jobs=total,
            pending_jobs=pending,
            running_jobs=running,
            completed_jobs=completed,
            failed_jobs=failed,
            canceled_jobs=canceled,
            progress_percent=min(100.0, max(0.0, cast(Literal[0, 100] | float, pct))),
            cutover_completed=(run.cutover_at is not None),
            old_collection_deleted=run.old_collection_deleted,
            error_code=run.error_code,
            error_message=run.error_message,
            created_at=run.created_at,
            updated_at=run.updated_at,
            cutover_at=run.cutover_at,
            finished_at=run.finished_at,
        )
