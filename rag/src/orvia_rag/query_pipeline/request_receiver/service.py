"""Query request receiver, collection resolution, and mandatory ACL gate (#239)."""

from __future__ import annotations

from collections.abc import AsyncIterator, Awaitable, Callable, Mapping
from datetime import UTC, datetime
from typing import TYPE_CHECKING, Protocol, runtime_checkable

from sqlalchemy.exc import SQLAlchemyError

if TYPE_CHECKING:
    from orvia_rag.query_pipeline.generation.streamer import AnswerStreamEvent
    from orvia_rag.query_pipeline.query_preprocessor.decomposer import QuestionDecomposer
    from orvia_rag.query_pipeline.query_preprocessor.expander import QueryExpander
    from orvia_rag.query_pipeline.query_preprocessor.models import (
        QueryDecompositionOutcome,
        QueryExpansionOutcome,
        QueryRewriteOutcome,
    )
    from orvia_rag.query_pipeline.query_preprocessor.rewriter import FollowUpQueryRewriter

from orvia_rag.contracts import (
    SUPPORTED_CONTRACT_VERSION,
    AccessFilter,
    ContractError,
    ContractErrorCode,
    ContractErrorDetail,
    ContractErrorResponse,
    RagAnswerResponse,
    RagQueryRequest,
    RagRequestMetricsPayload,
    RagTracePayload,
)
from orvia_rag.core.config import RagSettings
from orvia_rag.model_providers.contract_errors import map_model_error_to_contract_error
from orvia_rag.model_providers.types import ModelProviderError
from orvia_rag.query_pipeline.request_receiver.models import (
    CollectionResolutionSource,
    PreparedQueryContext,
    QueryTimer,
    ResolvedCollection,
    hash_access_filter,
)
from orvia_rag.stores.relational_store.models import RagCollectionConfig
from orvia_rag.stores.relational_store.repository import RelationalStoreRepository
from orvia_rag.support.observability import (
    QueryTraceRecorder,
    TraceExporter,
    get_logger,
    get_request_id,
    normalize_stage_timings,
    redact_credentials,
    sanitize_request_id,
    text_fingerprint,
)

_logger = get_logger("orvia_rag.query.request_receiver")


class CollectionScopedRequest(Protocol):
    """Minimal request surface needed for space & school collection resolution."""

    space_ids: list[str]
    access_filter: AccessFilter


class QueryPipelineRunner(Protocol):
    """Downstream query execution interface invoked only after ACL & collection resolution."""

    async def execute(self, context: PreparedQueryContext) -> RagAnswerResponse: ...


@runtime_checkable
class QueryPipelineStreamRunner(Protocol):
    """Optional streaming query execution interface invoked after ACL & collection resolution."""

    def execute_stream(self, context: PreparedQueryContext) -> AsyncIterator[AnswerStreamEvent]: ...


def has_effective_acl_scope(access_filter: AccessFilter) -> tuple[bool, str | None]:
    """Verify an AccessFilter carries a non-empty authorization scope before any search (#239)."""
    if not access_filter.has_any_scope():
        return False, "empty_access_filter"
    if not access_filter.allow_all_schools and not access_filter.school_ids:
        return False, "no_school_scope"
    return True, None


def has_effective_access_scope(request: RagQueryRequest) -> tuple[bool, str | None]:
    """Verify the query request carries a non-empty authorization scope before any search (#239)."""
    return has_effective_acl_scope(request.access_filter)


def build_empty_access_answer(
    request: RagQueryRequest,
    *,
    request_id: str,
    timer: QueryTimer,
    reason: str | None = None,
) -> RagAnswerResponse:
    """Return canonical insufficient-evidence refusal when caller lacks document access."""
    now = datetime.now(tz=UTC)
    content = (
        "You do not currently have access to any published documents in the selected scope, "
        "so no search could be performed."
        if request.language == "en"
        else "Vous n'avez actuellement accès à aucun document publié dans le périmètre "
        "sélectionné ; aucune recherche n'a été effectuée."
    )
    total_ms = timer.total_ms()
    normalized_timings = normalize_stage_timings(timer.stage_timings_ms)
    trace_payload = (
        RagTracePayload(
            config_version=None,
            collection=None,
            retrieved_chunk_ids=[],
            reranked_chunk_ids=[],
            final_context_tokens=0,
            stage_timings_ms=normalized_timings,
        )
        if request.trace
        else None
    )
    params: dict[str, object] = {"stageTimingsMs": normalized_timings}
    if reason:
        params["emptyAccessReason"] = reason
    return RagAnswerResponse(
        contract_version=SUPPORTED_CONTRACT_VERSION,
        request_id=request_id,
        id=request.message_id,
        conversation_id=request.conversation_id,
        role="assistant",
        content=content,
        model_used="policy-no-access",
        parameters=params,
        status="done",
        not_enough_evidence=True,
        citations=[],
        retrieved_passages=[],
        metrics=RagRequestMetricsPayload(
            model_used="policy-no-access",
            latency_total_ms=total_ms,
            retrieval_ms=0.0,
            rerank_ms=0.0,
            generation_ms=0.0,
            tokens_in=0,
            tokens_out=0,
            cost=0.0,
            chunks_retrieved=0,
            chunks_used=0,
            citations_valid=0,
            citations_invalid=0,
            insufficient_evidence=True,
            status="success",
        ),
        trace=trace_payload,
        created_at=now,
        updated_at=now,
    )


def build_unconfigured_pipeline_answer(
    context: PreparedQueryContext,
    *,
    parameters: dict[str, object] | None = None,
) -> RagAnswerResponse:
    """Fallback valid response when downstream retrieval/generation stages are not wired yet."""
    now = datetime.now(tz=UTC)
    req = context.request
    col = context.collection
    content = (
        "Retrieval pipeline is not configured yet for this service instance."
        if req.language == "en"
        else "Le pipeline de recherche n'est pas encore configuré pour cette instance."
    )
    total_ms = context.timer.total_ms()
    normalized_timings = normalize_stage_timings(context.timer.stage_timings_ms)
    trace_payload = (
        RagTracePayload(
            config_version=col.config_version if col else None,
            collection=col.collection_name if col else None,
            retrieved_chunk_ids=[],
            reranked_chunk_ids=[],
            final_context_tokens=0,
            stage_timings_ms=normalized_timings,
        )
        if req.trace
        else None
    )
    merged_params = {**(parameters or {}), "stageTimingsMs": normalized_timings}
    return RagAnswerResponse(
        contract_version=SUPPORTED_CONTRACT_VERSION,
        request_id=context.request_id,
        id=req.message_id,
        conversation_id=req.conversation_id,
        role="assistant",
        content=content,
        model_used="retrieval-unconfigured",
        parameters=merged_params,
        status="done",
        not_enough_evidence=True,
        citations=[],
        retrieved_passages=[],
        metrics=RagRequestMetricsPayload(
            model_used="retrieval-unconfigured",
            latency_total_ms=total_ms,
            retrieval_ms=0.0,
            rerank_ms=0.0,
            generation_ms=0.0,
            tokens_in=0,
            tokens_out=0,
            cost=0.0,
            chunks_retrieved=0,
            chunks_used=0,
            citations_valid=0,
            citations_invalid=0,
            insufficient_evidence=True,
            status="success",
        ),
        trace=trace_payload,
        created_at=now,
        updated_at=now,
    )


def _extract_str_map(raw: object) -> dict[str, str]:
    if not isinstance(raw, Mapping):
        return {}
    out: dict[str, str] = {}
    for k, v in raw.items():
        ks = str(k).strip().lower()
        vs = str(v).strip()
        if ks and vs:
            out[ks] = vs
    return out


def _extract_known_spaces(raw: object) -> set[str] | None:
    if raw is None:
        return None
    if isinstance(raw, (list, tuple, set, frozenset)):
        return {str(item).strip().lower() for item in raw if str(item).strip()}
    return None


class CollectionResolver:
    """Resolves the target Qdrant collection from space/school config & derived registry (#239)."""

    def __init__(
        self,
        settings: RagSettings,
        *,
        repository: RelationalStoreRepository | None = None,
    ) -> None:
        self._settings = settings
        self._repository = repository

    def _build_from_config(
        self,
        collection_name: str,
        *,
        cfg: RagCollectionConfig | None,
        resolved_from: CollectionResolutionSource,
        collection_names: tuple[str, ...] | None = None,
        space_collections: dict[str, str] | None = None,
    ) -> ResolvedCollection:
        extra = (cfg.extra_params if cfg is not None else None) or {}
        emb_model = (
            cfg.embedding_model if cfg is not None else self._settings.embedding.primary.model_name
        )
        emb_ver = str(
            extra.get("embedding_model_version") or self._settings.embedding_model_version
        )
        emb_dim = (
            int(cfg.embedding_dimension)
            if cfg is not None
            else self._settings.default_embedding_dimension
        )
        cfg_ver = (
            cfg.config_version
            if cfg is not None
            else self._settings.default_collection_config_version
        )
        rerank_model = (
            cfg.rerank_model
            if cfg is not None and cfg.rerank_model
            else self._settings.reranker.primary.model_name
        )
        names = collection_names or (collection_name,)
        return ResolvedCollection(
            collection_name=collection_name,
            collection_names=names,
            config_version=cfg_ver,
            embedding_model=emb_model,
            embedding_model_version=emb_ver,
            embedding_dimension=emb_dim,
            rerank_model=rerank_model,
            resolved_from=resolved_from,
            space_collections=space_collections or {},
        )

    def resolve(self, request: CollectionScopedRequest) -> ResolvedCollection:
        """Resolve target collection(s) for a validated request and reject unknown spaces."""
        active_cfg: RagCollectionConfig | None = None
        if self._repository is not None:
            try:
                active_cfg = self._repository.get_active_collection_config()
            except SQLAlchemyError as exc:
                raise ContractError(
                    ContractErrorCode.RAG_STORE_UNAVAILABLE,
                    "Relational store unavailable while resolving collection: "
                    f"{redact_credentials(type(exc).__name__)}",
                    retryable=True,
                ) from exc

        extra = (active_cfg.extra_params if active_cfg is not None else None) or {}
        space_map: dict[str, str] = {
            **_extract_str_map(extra.get("space_collection_map")),
            **self._settings.space_collection_map,
        }
        school_map: dict[str, str] = {
            **_extract_str_map(extra.get("school_collection_map")),
            **self._settings.school_collection_map,
        }
        known_spaces = (
            set(self._settings.known_space_ids)
            if self._settings.known_space_ids is not None
            else _extract_known_spaces(extra.get("known_space_ids"))
        )

        requested_spaces = [s.strip().lower() for s in request.space_ids if s.strip()]
        space_collections: dict[str, str] = {}
        resolved_configs: list[RagCollectionConfig] = []
        unmapped_spaces: list[str] = []

        for space_id in requested_spaces:
            mapped_col = space_map.get(space_id)
            if mapped_col:
                space_collections[space_id] = mapped_col
                if self._repository is not None:
                    try:
                        cfg_for_col = self._repository.get_collection_config_by_name(mapped_col)
                    except SQLAlchemyError as exc:
                        raise ContractError(
                            ContractErrorCode.RAG_STORE_UNAVAILABLE,
                            "Relational store unavailable while loading collection "
                            f"'{mapped_col}'.",
                            retryable=True,
                        ) from exc
                    if cfg_for_col is not None:
                        resolved_configs.append(cfg_for_col)
            else:
                unmapped_spaces.append(space_id)

        if unmapped_spaces:
            if known_spaces is not None:
                for space_id in unmapped_spaces:
                    if space_id not in known_spaces:
                        raise ContractError(
                            ContractErrorCode.RAG_SPACE_NOT_FOUND,
                            f"Unknown space '{space_id}' is not registered in this RAG service.",
                            details=[
                                ContractErrorDetail(
                                    field="spaceIds",
                                    code="space_not_found",
                                    reason=f"Space '{space_id}' was not found.",
                                )
                            ],
                        )

            if self._repository is not None:
                try:
                    registry_summary = self._repository.resolve_spaces_registry(unmapped_spaces)
                except SQLAlchemyError as exc:
                    raise ContractError(
                        ContractErrorCode.RAG_STORE_UNAVAILABLE,
                        "Relational store unavailable while verifying requested spaces.",
                        retryable=True,
                    ) from exc

                for space_id in unmapped_spaces:
                    seen_any, space_cfg = registry_summary.get(space_id, (False, None))
                    if not seen_any and known_spaces is None:
                        raise ContractError(
                            ContractErrorCode.RAG_SPACE_NOT_FOUND,
                            f"Unknown space '{space_id}' has no indexed collection mapping.",
                            details=[
                                ContractErrorDetail(
                                    field="spaceIds",
                                    code="space_not_found",
                                    reason=f"Space '{space_id}' was not found.",
                                )
                            ],
                        )
                    if space_cfg is not None:
                        space_collections[space_id] = space_cfg.collection_name
                        resolved_configs.append(space_cfg)

        if space_collections:
            ordered_cols = tuple(dict.fromkeys(space_collections.values()))
            primary_col = ordered_cols[0]
            primary_cfg = next(
                (c for c in resolved_configs if c.collection_name == primary_col),
                active_cfg,
            )
            source: CollectionResolutionSource = (
                "space_map" if any(s in space_map for s in requested_spaces) else "registry"
            )
            return self._build_from_config(
                primary_col,
                cfg=primary_cfg,
                resolved_from=source,
                collection_names=ordered_cols,
                space_collections=space_collections,
            )

        for school_id in request.access_filter.school_ids:
            mapped_school_col = school_map.get(school_id.strip().lower())
            if mapped_school_col:
                school_cfg = active_cfg
                if self._repository is not None:
                    try:
                        found_cfg = self._repository.get_collection_config_by_name(
                            mapped_school_col
                        )
                    except SQLAlchemyError as exc:
                        raise ContractError(
                            ContractErrorCode.RAG_STORE_UNAVAILABLE,
                            "Relational store unavailable while resolving school collection.",
                            retryable=True,
                        ) from exc
                    if found_cfg is not None:
                        school_cfg = found_cfg
                return self._build_from_config(
                    mapped_school_col,
                    cfg=school_cfg,
                    resolved_from="school_map",
                )

        if active_cfg is not None:
            return self._build_from_config(
                active_cfg.collection_name,
                cfg=active_cfg,
                resolved_from="active_config",
            )

        alias = (self._settings.vector_collection_alias or "").strip()
        if alias:
            return self._build_from_config(alias, cfg=None, resolved_from="alias")

        return self._build_from_config(
            self._settings.default_collection_name,
            cfg=None,
            resolved_from="default",
        )


def build_query_metadata_parameters(
    rewrite: QueryRewriteOutcome | None,
    expansion: QueryExpansionOutcome | None = None,
    decomposition: QueryDecompositionOutcome | None = None,
) -> dict[str, object] | None:
    """Serialize preprocessing metadata (rewrite, expansion, decomposition) for parameters."""
    if rewrite is None and expansion is None and decomposition is None:
        return None
    params: dict[str, object] = {}
    if rewrite is not None:
        params.update(
            {
                "originalQuestion": rewrite.original_question,
                "rewrittenQuery": rewrite.rewritten_query,
                "queryRewritten": rewrite.was_rewritten,
                "queryLanguage": rewrite.language,
            }
        )
        if rewrite.skipped_reason:
            params["rewriteSkippedReason"] = rewrite.skipped_reason
        if rewrite.fallback_used:
            params["rewriteFallback"] = True
            if rewrite.fallback_reason:
                params["rewriteFallbackReason"] = rewrite.fallback_reason
        if rewrite.model_used:
            params["rewriteModel"] = rewrite.model_used
    if expansion is not None:
        params["queryExpanded"] = expansion.was_expanded
        params["expansionMode"] = expansion.mode
        if expansion.expanded_terms:
            params["expandedTerms"] = list(expansion.expanded_terms)
            params["expansionOriginalWeight"] = expansion.original_weight
            params["expansionTermWeight"] = expansion.term_weight
    if decomposition is not None:
        params["queryDecomposed"] = decomposition.was_decomposed
        params["subQuestions"] = list(decomposition.sub_questions)
        if decomposition.was_decomposed:
            params["decompositionMethod"] = decomposition.method
    return params


class QueryRequestReceiver:
    """Validates query requests, enforces mandatory ACLs, and resolves collections (#239)."""

    def __init__(
        self,
        settings: RagSettings,
        *,
        repository: RelationalStoreRepository | None = None,
        collection_resolver: CollectionResolver | None = None,
        pipeline_runner: QueryPipelineRunner | None = None,
        stream_runner: QueryPipelineStreamRunner | None = None,
        query_rewriter: FollowUpQueryRewriter | None = None,
        query_expander: QueryExpander | None = None,
        question_decomposer: QuestionDecomposer | None = None,
        trace_exporter: TraceExporter | None = None,
    ) -> None:
        self._settings = settings
        self._resolver = collection_resolver or CollectionResolver(settings, repository=repository)
        self._pipeline_runner = pipeline_runner
        self._stream_runner = stream_runner
        self._query_rewriter = query_rewriter
        self._query_expander = query_expander
        self._question_decomposer = question_decomposer
        self._trace_exporter = trace_exporter

    def set_stream_runner(self, stream_runner: QueryPipelineStreamRunner | None) -> None:
        """Bind or replace the streaming query pipeline runner (#257)."""
        self._stream_runner = stream_runner

    def set_pipeline_runner(self, pipeline_runner: QueryPipelineRunner | None) -> None:
        """Bind or replace the end-to-end query pipeline runner (#252)."""
        self._pipeline_runner = pipeline_runner

    def set_query_rewriter(self, query_rewriter: FollowUpQueryRewriter | None) -> None:
        """Bind or replace the active follow-up query rewriter (e.g., on lifespan startup)."""
        self._query_rewriter = query_rewriter

    def set_query_expander(self, query_expander: QueryExpander | None) -> None:
        """Bind or replace the active query expander (e.g., on lifespan startup)."""
        self._query_expander = query_expander

    def set_question_decomposer(self, question_decomposer: QuestionDecomposer | None) -> None:
        """Bind or replace the active question decomposer (e.g., on lifespan startup)."""
        self._question_decomposer = question_decomposer

    def prepare_request(
        self,
        payload: RagQueryRequest,
        *,
        request_id: str | None = None,
    ) -> PreparedQueryContext:
        """Create request correlation + timers, enforce non-empty ACL, and resolve collection."""
        timer = QueryTimer()
        resolved_request_id = sanitize_request_id(
            request_id or payload.request_id or get_request_id()
        )
        normalized_request = (
            payload
            if payload.request_id == resolved_request_id
            else payload.model_copy(update={"request_id": resolved_request_id})
        )
        filter_hash = hash_access_filter(
            normalized_request.access_filter,
            normalized_request.space_ids,
        )
        question_sha256, question_length = text_fingerprint(normalized_request.question)

        with timer.measure("request_receive"):
            has_access, empty_reason = has_effective_access_scope(normalized_request)

        if not has_access:
            _logger.info(
                "Rejected search early due to empty access filter",
                extra={
                    "request_id": resolved_request_id,
                    "stage": "query_request_receive",
                    "result": "empty_access",
                    "reason": empty_reason,
                    "access_filter_sha256": filter_hash,
                    "question_sha256": question_sha256,
                    "question_length": question_length,
                    "space_count": len(normalized_request.space_ids),
                    "duration_ms": timer.total_ms(),
                },
            )
            return PreparedQueryContext(
                request_id=resolved_request_id,
                request=normalized_request,
                access_filter_sha256=filter_hash,
                has_access=False,
                empty_access_reason=empty_reason,
                collection=None,
                timer=timer,
            )

        with timer.measure("collection_resolve"):
            collection = self._resolver.resolve(normalized_request)

        _logger.info(
            "Accepted RAG query request and resolved collection",
            extra={
                "request_id": resolved_request_id,
                "stage": "query_request_receive",
                "result": "ok",
                "collection": collection.collection_name,
                "resolved_from": collection.resolved_from,
                "config_version": collection.config_version,
                "access_filter_sha256": filter_hash,
                "question_sha256": question_sha256,
                "question_length": question_length,
                "space_count": len(normalized_request.space_ids),
                "language": normalized_request.language,
                "duration_ms": timer.total_ms(),
            },
        )
        return PreparedQueryContext(
            request_id=resolved_request_id,
            request=normalized_request,
            access_filter_sha256=filter_hash,
            has_access=True,
            empty_access_reason=None,
            collection=collection,
            timer=timer,
        )

    async def _preprocess_context(
        self,
        ctx: PreparedQueryContext,
    ) -> tuple[PreparedQueryContext, dict[str, object] | None]:
        if self._query_rewriter is not None:
            with ctx.timer.measure("query_rewrite"):
                rewrite_outcome = await self._query_rewriter.rewrite(ctx.request)
            ctx = ctx.with_rewrite(rewrite_outcome)

        if self._query_expander is not None:
            with ctx.timer.measure("query_expand"):
                expansion_outcome = await self._query_expander.expand(
                    ctx.effective_query,
                    request=ctx.request,
                )
            ctx = ctx.with_expansion(expansion_outcome)

        if self._question_decomposer is not None:
            with ctx.timer.measure("query_decompose"):
                decomp_outcome = await self._question_decomposer.decompose(
                    ctx.effective_query,
                    request=ctx.request,
                )
            ctx = ctx.with_decomposition(decomp_outcome)

        meta_params = build_query_metadata_parameters(
            ctx.rewrite_outcome,
            ctx.expansion_outcome,
            ctx.decomposition_outcome,
        )
        return ctx, meta_params

    @staticmethod
    def _enrich_answer_response(
        ctx: PreparedQueryContext,
        response: RagAnswerResponse,
        meta_params: dict[str, object] | None,
        *,
        normalized_timings: dict[str, float] | None = None,
        trace_id: str | None = None,
    ) -> RagAnswerResponse:
        existing_trace_timings = response.trace.stage_timings_ms if response.trace else {}
        timings = normalized_timings or normalize_stage_timings(
            {**ctx.timer.stage_timings_ms, **existing_trace_timings}
        )
        merged_params: dict[str, object] = {
            **(meta_params or {}),
            **(response.parameters or {}),
            "stageTimingsMs": timings,
        }
        if trace_id:
            merged_params["traceId"] = trace_id
        updates: dict[str, object] = {"parameters": merged_params}
        if ctx.request.trace:
            col = ctx.collection
            base_trace = response.trace or RagTracePayload(
                config_version=col.config_version if col else None,
                collection=col.collection_name if col else None,
            )
            updates["trace"] = base_trace.model_copy(update={"stage_timings_ms": timings})
        return response.model_copy(update=updates)

    def _finalize_trace(
        self,
        ctx: PreparedQueryContext,
        response: RagAnswerResponse,
        recorder: QueryTraceRecorder,
        meta_params: dict[str, object] | None,
    ) -> RagAnswerResponse:
        existing_trace = response.trace.stage_timings_ms if response.trace else {}
        merged_raw = {**ctx.timer.stage_timings_ms, **existing_trace}
        normalized = recorder.finalize_from_timings(
            merged_raw,
            total_ms=ctx.timer.total_ms(),
            extra_attributes={
                "collection": ctx.collection.collection_name if ctx.collection else "none",
                "not_enough_evidence": response.not_enough_evidence,
            },
        )
        return self._enrich_answer_response(
            ctx,
            response,
            meta_params,
            normalized_timings=normalized,
            trace_id=recorder.trace_id,
        )

    def _new_trace_recorder(self, ctx: PreparedQueryContext) -> QueryTraceRecorder:
        return QueryTraceRecorder(
            request_id=ctx.request_id,
            service_name=self._settings.service_name,
            exporter=self._trace_exporter,
            slow_threshold_ms=self._settings.slow_query_threshold_ms,
            enabled=self._settings.tracing_enabled,
        )

    async def handle_query(
        self,
        payload: RagQueryRequest,
        *,
        request_id: str | None = None,
    ) -> RagAnswerResponse:
        """Validate, enforce ACL gate, resolve collection, and execute downstream pipeline."""
        ctx = self.prepare_request(payload, request_id=request_id)
        recorder = self._new_trace_recorder(ctx)
        if not ctx.has_access:
            ans = build_empty_access_answer(
                ctx.request,
                request_id=ctx.request_id,
                timer=ctx.timer,
                reason=ctx.empty_access_reason,
            )
            return self._finalize_trace(ctx, ans, recorder, None)

        ctx, meta_params = await self._preprocess_context(ctx)
        if self._pipeline_runner is not None:
            response = await self._pipeline_runner.execute(ctx)
            return self._finalize_trace(ctx, response, recorder, meta_params)
        fallback_ans = build_unconfigured_pipeline_answer(ctx, parameters=meta_params)
        return self._finalize_trace(ctx, fallback_ans, recorder, meta_params)

    async def stream_prepared_query(
        self,
        ctx: PreparedQueryContext,
        *,
        cancel_check: Callable[[], Awaitable[bool]] | None = None,
    ) -> AsyncIterator[AnswerStreamEvent]:
        """Execute a prepared query context and yield SSE frames with safe error mapping (#257)."""
        import asyncio

        from orvia_rag.query_pipeline.generation.streamer import AnswerStreamEvent

        recorder = self._new_trace_recorder(ctx)
        if not ctx.has_access:
            answer = self._finalize_trace(
                ctx,
                build_empty_access_answer(
                    ctx.request,
                    request_id=ctx.request_id,
                    timer=ctx.timer,
                    reason=ctx.empty_access_reason,
                ),
                recorder,
                None,
            )
            yield AnswerStreamEvent(
                type="final",
                request_id=ctx.request_id,
                index=0,
                replaced_text=False,
                answer=answer,
            )
            return

        def _error_frame(contract_err: ContractError) -> AnswerStreamEvent:
            return AnswerStreamEvent(
                type="error",
                request_id=ctx.request_id,
                index=0,
                error=ContractErrorResponse(
                    error_code=contract_err.error_code,
                    message=contract_err.message,
                    request_id=ctx.request_id,
                    retryable=contract_err.retryable,
                    details=contract_err.details,
                ),
            )

        try:
            ctx, meta_params = await self._preprocess_context(ctx)

            stream_source: QueryPipelineStreamRunner | None = self._stream_runner or (
                self._pipeline_runner
                if isinstance(self._pipeline_runner, QueryPipelineStreamRunner)
                else None
            )
            if stream_source is not None:
                async for event in stream_source.execute_stream(ctx):
                    if cancel_check is not None and await cancel_check():
                        break
                    if event.type == "final" and event.answer is not None:
                        enriched = self._finalize_trace(ctx, event.answer, recorder, meta_params)
                        yield event.model_copy(update={"answer": enriched})
                    else:
                        yield event
                return

            if self._pipeline_runner is not None:
                response = await self._pipeline_runner.execute(ctx)
                enriched = self._finalize_trace(ctx, response, recorder, meta_params)
            else:
                enriched = self._finalize_trace(
                    ctx,
                    build_unconfigured_pipeline_answer(ctx, parameters=meta_params),
                    recorder,
                    meta_params,
                )
            yield AnswerStreamEvent(
                type="delta",
                request_id=ctx.request_id,
                index=0,
                delta=enriched.content,
            )
            yield AnswerStreamEvent(
                type="final",
                request_id=ctx.request_id,
                index=1,
                replaced_text=False,
                answer=enriched,
            )
        except asyncio.CancelledError:
            raise
        except ContractError as exc:
            yield _error_frame(exc)
        except ModelProviderError as exc:
            yield _error_frame(map_model_error_to_contract_error(exc))
        except Exception as exc:
            _logger.warning(
                "Unhandled streaming failure: %s",
                redact_credentials(type(exc).__name__),
                extra={"request_id": ctx.request_id, "stage": "query_stream", "result": "error"},
            )
            yield _error_frame(
                ContractError(
                    ContractErrorCode.RAG_INTERNAL_ERROR,
                    "Unexpected failure while streaming RAG answer.",
                    retryable=True,
                )
            )

    async def handle_query_stream(
        self,
        payload: RagQueryRequest,
        *,
        request_id: str | None = None,
        cancel_check: Callable[[], Awaitable[bool]] | None = None,
    ) -> AsyncIterator[AnswerStreamEvent]:
        """Validate, enforce ACL gate, resolve collection, and yield SSE frames (#257)."""
        ctx = self.prepare_request(payload, request_id=request_id)
        async for event in self.stream_prepared_query(ctx, cancel_check=cancel_check):
            yield event
