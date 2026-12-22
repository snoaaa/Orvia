"""End-to-end RAG query pipeline orchestrator connecting Phase E + F stages."""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator, Sequence
from dataclasses import replace
from datetime import UTC, datetime
from typing import Any

from orvia_rag.contracts import (
    SUPPORTED_CONTRACT_VERSION,
    ContractError,
    ContractErrorCode,
    ContractErrorResponse,
    RagAnswerResponse,
    RagQueryRequest,
    RagRequestMetricsPayload,
    RagTracePayload,
)
from orvia_rag.core.config import RagSettings
from orvia_rag.model_providers.contract_errors import map_model_error_to_contract_error
from orvia_rag.model_providers.registry import ModelRouter
from orvia_rag.model_providers.types import GenerationMessage, ModelProviderError
from orvia_rag.query_pipeline.context_assembly import ContextAssembler, ContextCompressor
from orvia_rag.query_pipeline.generation import (
    AnswerGeneratorService,
    AnswerStreamEvent,
    AnswerStreamService,
    GeneratedAnswer,
    build_generation_metrics_payload,
    combine_generated_answers,
    compute_retrieval_stage_ms,
)
from orvia_rag.query_pipeline.post_processor import (
    CitationMapperService,
    CitationVerifierService,
    ContentModeratorService,
    GroundednessCheckerService,
)
from orvia_rag.query_pipeline.prompt_builder import BuiltPrompt, PromptBuilder
from orvia_rag.query_pipeline.query_embedding import (
    QueryEmbeddingMismatchError,
    QueryEmbeddingService,
)
from orvia_rag.query_pipeline.query_preprocessor import (
    MemoryPreparationResult,
    RagConversationMemoryService,
    apply_preferred_document_boost,
)
from orvia_rag.query_pipeline.request_receiver.models import PreparedQueryContext
from orvia_rag.query_pipeline.reranking import (
    CrossEncoderRerankerService,
    EvidenceGateService,
    RerankPipelineResult,
    build_insufficient_evidence_answer,
)
from orvia_rag.query_pipeline.retrieval import HybridFusionRetriever, RetrievedChunkCandidate
from orvia_rag.stores.vector_store.qdrant_store import QdrantVectorStore
from orvia_rag.support.cache import AnswerCacheService
from orvia_rag.support.observability import get_logger

_logger = get_logger("orvia_rag.query.runner")


_CACHE_EPHEMERAL_MEMORY_KEYS: tuple[str, ...] = (
    "rollingSummary",
    "rollingSummaryUpdated",
    "recentTurnsUsed",
)


def _strip_memory_params_for_cache(response: RagAnswerResponse) -> RagAnswerResponse:
    """Strip conversation-scoped summary/turn metadata before persisting in shared answer cache."""
    if not response.parameters:
        return response
    cleaned = {
        k: v for k, v in response.parameters.items() if k not in _CACHE_EPHEMERAL_MEMORY_KEYS
    }
    return response.model_copy(update={"parameters": cleaned})


def _to_stream_error_event(
    err: ContractError,
    request_id: str,
    *,
    index: int = 0,
) -> AnswerStreamEvent:
    return AnswerStreamEvent(
        type="error",
        request_id=request_id,
        index=index,
        error=ContractErrorResponse(
            error_code=err.error_code,
            message=err.message,
            request_id=request_id,
            retryable=err.retryable,
            details=err.details,
        ),
    )


def _build_moderation_answer(
    context: PreparedQueryContext,
    *,
    content: str,
    metadata: dict[str, Any],
    model_used: str = "policy-moderation",
) -> RagAnswerResponse:
    now = datetime.now(tz=UTC)
    req = context.request
    col = context.collection
    total_ms = context.timer.total_ms()
    trace_payload = (
        RagTracePayload(
            config_version=col.config_version if col else None,
            collection=col.collection_name if col else None,
            retrieved_chunk_ids=[],
            reranked_chunk_ids=[],
            final_context_tokens=0,
            stage_timings_ms=dict(context.timer.stage_timings_ms),
        )
        if req.trace
        else None
    )
    return RagAnswerResponse(
        contract_version=SUPPORTED_CONTRACT_VERSION,
        request_id=context.request_id,
        id=req.message_id,
        conversation_id=req.conversation_id,
        role="assistant",
        content=content,
        model_used=model_used,
        parameters=metadata,
        status="done",
        not_enough_evidence=True,
        citations=[],
        retrieved_passages=[],
        metrics=RagRequestMetricsPayload(
            model_used=model_used,
            latency_total_ms=total_ms,
            insufficient_evidence=True,
            status="success",
        ),
        trace=trace_payload,
        created_at=now,
        updated_at=now,
    )


def _build_citation_regeneration_prompt(
    prompt: BuiltPrompt,
    invalid_markers: tuple[int, ...],
) -> BuiltPrompt:
    """Append corrective instruction when model cited out-of-range [n] markers."""
    valid_range = f"[1]..[{max(prompt.passage_markers)}]" if prompt.passage_markers else "none"
    bad_list = ", ".join(f"[{m}]" for m in invalid_markers)
    if prompt.language == "fr":
        msg = (
            f"CORRECTION DE CITATION : Les marqueurs {bad_list} n'existent pas. "
            f"Utilise uniquement des citations valides parmi {valid_range} correspondant aux "
            f"passages fournis, ou reponds : {prompt.insufficient_evidence_phrase}"
        )
    else:
        msg = (
            f"CITATION CORRECTION: Markers {bad_list} do not exist. Cite only valid markers "
            f"within {valid_range} matching the provided passages, or reply: "
            f"{prompt.insufficient_evidence_phrase}"
        )
    return replace(
        prompt,
        messages=(*prompt.messages, GenerationMessage(role="user", content=msg)),
        user_prompt=f"{prompt.user_prompt}\n\n{msg}",
        estimated_input_tokens=prompt.estimated_input_tokens + max(16, len(msg) // 4),
    )


class RagQueryPipelineRunner:
    """Full online Phase E + F pipeline runner implementing sync & SSE execution."""

    def __init__(
        self,
        settings: RagSettings,
        *,
        vector_store: QdrantVectorStore,
        model_router: ModelRouter,
        query_embedder: QueryEmbeddingService,
        reranker: CrossEncoderRerankerService | None = None,
        answer_cache: AnswerCacheService | None = None,
        memory_service: RagConversationMemoryService | None = None,
        moderator: ContentModeratorService | None = None,
        groundedness_checker: GroundednessCheckerService | None = None,
    ) -> None:
        self._settings = settings
        self._vector_store = vector_store
        self._router = model_router
        self._embedder = query_embedder
        self._hybrid = HybridFusionRetriever.from_settings(settings, vector_store=vector_store)
        self._reranker = reranker or CrossEncoderRerankerService.from_settings(
            settings,
            reranker_client=model_router.reranker,
        )
        self._evidence_gate = EvidenceGateService.from_settings(settings)
        self._assembler = ContextAssembler.from_settings(settings)
        self._compressor = ContextCompressor.from_settings(
            settings,
            generation_client=model_router.generation,
        )
        self._prompt_builder = PromptBuilder.from_settings(settings)
        self._generator = AnswerGeneratorService.from_settings(settings, model_router)
        self._verifier = CitationVerifierService()
        self._mapper = CitationMapperService()
        self._answer_cache = answer_cache
        self._memory = memory_service or RagConversationMemoryService.from_settings(
            settings,
            summary_client=model_router.summarizer,
            rewriter_client=model_router.query_rewriter,
        )
        self._moderator = moderator or ContentModeratorService.from_settings(
            settings,
            model_router=model_router,
        )
        self._groundedness_checker = (
            groundedness_checker
            or GroundednessCheckerService.from_settings(
                settings,
                model_router=model_router,
                citation_verifier=self._verifier,
            )
        )
        self._streamer = AnswerStreamService.from_settings(
            settings,
            model_router,
            groundedness_checker=self._groundedness_checker,
        )

    @classmethod
    def from_settings(
        cls,
        settings: RagSettings,
        *,
        vector_store: QdrantVectorStore,
        model_router: ModelRouter,
        query_embedder: QueryEmbeddingService,
        reranker: CrossEncoderRerankerService | None = None,
        answer_cache: AnswerCacheService | None = None,
    ) -> RagQueryPipelineRunner:
        """Construct RagQueryPipelineRunner from RagSettings and live dependencies."""
        return cls(
            settings,
            vector_store=vector_store,
            model_router=model_router,
            query_embedder=query_embedder,
            reranker=reranker,
            answer_cache=answer_cache,
        )

    async def _retrieve_and_prepare(
        self,
        context: PreparedQueryContext,
        memory: MemoryPreparationResult,
    ) -> tuple[list[RetrievedChunkCandidate], RerankPipelineResult | None, dict[str, Any]]:
        assert context.collection is not None
        collection = context.collection
        req = context.request
        sub_queries = context.effective_sub_questions
        exp_terms = (
            list(context.expansion_outcome.expanded_terms)
            if context.expansion_outcome and context.expansion_outcome.was_expanded
            else ()
        )

        async def _run_sub_query(query_text: str, sub_idx: int) -> list[RetrievedChunkCandidate]:
            with context.timer.measure("query_embedding"):
                try:
                    emb_batch = await self._embedder.embed_queries(
                        [query_text],
                        collection=collection,
                        expansion=context.expansion_outcome if len(sub_queries) == 1 else None,
                        request_id=context.request_id,
                    )
                except QueryEmbeddingMismatchError as exc:
                    raise ContractError(
                        ContractErrorCode.RAG_STORE_UNAVAILABLE,
                        str(exc),
                        details=exc.details,
                        retryable=False,
                    ) from exc
            vec = emb_batch.items[0]
            fusion = await self._hybrid.search(
                collection_names=collection.collection_names,
                access_filter=req.access_filter,
                query_vector=vec.dense_vector,
                query_text=query_text,
                sparse_vector=vec.sparse_vector,
                language=req.language,
                space_ids=req.space_ids or None,
                top_k=self._settings.rerank_candidate_limit,
                request_id=context.request_id,
            )
            if fusion.dense_ms > 0.0 or fusion.sparse_ms > 0.0 or fusion.fusion_ms > 0.0:
                context.timer.record_stage("retrieval_dense", fusion.dense_ms)
                context.timer.record_stage("retrieval_sparse", fusion.sparse_ms)
                context.timer.record_stage("fusion", fusion.fusion_ms)
            else:
                context.timer.record_stage("fusion", fusion.elapsed_ms)
            return [c.with_scores(sub_query_indices=(sub_idx,)) for c in fusion.candidates]

        if len(sub_queries) > 1:
            per_sub = await asyncio.gather(
                *(_run_sub_query(q, idx) for idx, q in enumerate(sub_queries))
            )
            by_id: dict[str, RetrievedChunkCandidate] = {}
            ordered_ids: list[str] = []
            max_len = max((len(lst) for lst in per_sub), default=0)
            for rank in range(max_len):
                for lst in per_sub:
                    if rank >= len(lst):
                        continue
                    c = lst[rank]
                    if c.chunk_id not in by_id:
                        by_id[c.chunk_id] = c
                        ordered_ids.append(c.chunk_id)
                    else:
                        prev = by_id[c.chunk_id]
                        merged_subs = tuple(
                            dict.fromkeys((*prev.sub_query_indices, *c.sub_query_indices))
                        )
                        winner = c if c.score > prev.score else prev
                        by_id[c.chunk_id] = winner.with_scores(sub_query_indices=merged_subs)
            merged_candidates = [by_id[cid] for cid in ordered_ids]
        else:
            merged_candidates = await _run_sub_query(context.effective_query, 0)

        rerank_result: RerankPipelineResult | None = None
        ranked_candidates: Sequence[RetrievedChunkCandidate] = merged_candidates
        if merged_candidates:
            with context.timer.measure("rerank"):
                rerank_result = await self._reranker.rerank(
                    query=context.effective_query,
                    candidates=merged_candidates,
                    request_id=context.request_id,
                )
            ranked_candidates = rerank_result.candidates

        mem_meta: dict[str, Any] = {
            "recentTurnsUsed": len(memory.recent_turns),
            "preferredDocCount": len(memory.preferred_document_ids),
            "preferredDocBoostApplied": False,
            "expandedTermsCount": len(exp_terms),
        }
        return list(ranked_candidates), rerank_result, mem_meta

    def _apply_preferred_boost_with_meta(
        self,
        qualifying: Sequence[RetrievedChunkCandidate],
        memory: MemoryPreparationResult,
        mem_meta: dict[str, Any],
    ) -> tuple[tuple[RetrievedChunkCandidate, ...], dict[str, Any]]:
        pref_set = {d.strip().lower() for d in memory.preferred_document_ids if d.strip()}
        boost = self._memory.preferred_doc_boost
        applied = bool(
            pref_set
            and boost > 0.0
            and any(c.document_id.strip().lower() in pref_set for c in qualifying)
        )
        ordered = apply_preferred_document_boost(
            qualifying,
            memory.preferred_document_ids,
            boost=boost,
        )
        updated_meta = {**mem_meta, "preferredDocBoostApplied": applied}
        return ordered, updated_meta

    @staticmethod
    def _preserve_memory_metadata(
        *,
        prepared: MemoryPreparationResult,
        existing_params: dict[str, Any],
    ) -> dict[str, Any]:
        out = {k: v for k, v in existing_params.items() if k != "rollingSummary"}
        if prepared.rolling_summary:
            out["rollingSummary"] = prepared.rolling_summary
        out["rollingSummaryUpdated"] = False
        return out

    async def _attach_memory_metadata(
        self,
        *,
        request: RagQueryRequest,
        prepared: MemoryPreparationResult,
        answer_text: str,
        existing_params: dict[str, Any],
        request_id: str,
    ) -> dict[str, Any]:
        updated_summary, refreshed = await self._memory.maybe_refresh_summary(
            request=request,
            prepared=prepared,
            answer_text=answer_text,
            language=request.language,
            request_id=request_id,
        )
        out = dict(existing_params)
        if updated_summary:
            out["rollingSummary"] = updated_summary
        out["rollingSummaryUpdated"] = refreshed
        return out

    def _build_no_evidence_response(
        self,
        *,
        context: PreparedQueryContext,
        gate_decision: Any,
        candidates: Sequence[RetrievedChunkCandidate],
        memory: MemoryPreparationResult,
        mem_meta: dict[str, Any],
    ) -> RagAnswerResponse:
        refusal = build_insufficient_evidence_answer(
            context,
            decision=gate_decision,
            retrieved_candidates=candidates,
            retrieval_ms=compute_retrieval_stage_ms(context.timer),
            rerank_ms=context.timer.stage_timings_ms.get("rerank", 0.0),
        )
        preserved_params = self._preserve_memory_metadata(
            prepared=memory,
            existing_params={**(refusal.parameters or {}), **mem_meta},
        )
        return refusal.model_copy(update={"parameters": preserved_params})

    def _select_assembly_candidates(
        self,
        candidates: Sequence[RetrievedChunkCandidate],
        qualifying: Sequence[RetrievedChunkCandidate],
    ) -> tuple[RetrievedChunkCandidate, ...]:
        """Keep qualifying passages plus companion chunks from those same documents."""
        seen = {c.chunk_id for c in qualifying}
        qualifying_docs = {c.document_id for c in qualifying}
        merged = list(qualifying)
        limit = max(len(qualifying), self._settings.rerank_top_n)
        for cand in candidates:
            if len(merged) >= limit:
                break
            if cand.chunk_id not in seen and cand.document_id in qualifying_docs:
                merged.append(cand)
                seen.add(cand.chunk_id)
        return tuple(merged)

    async def _assemble_and_build_prompt(
        self,
        *,
        context: PreparedQueryContext,
        qualifying: Sequence[RetrievedChunkCandidate],
        memory: MemoryPreparationResult,
        mem_meta: dict[str, Any],
    ) -> tuple[tuple[RetrievedChunkCandidate, ...], Any, Any, dict[str, Any]]:
        req = context.request
        ordered_qualifying, updated_mem_meta = self._apply_preferred_boost_with_meta(
            qualifying, memory, mem_meta
        )
        with context.timer.measure("context_assembly"):
            compression = await self._compressor.compress_if_needed(
                query=context.effective_query,
                candidates=ordered_qualifying,
                assembler=self._assembler,
                language=req.language,
                request_id=context.request_id,
            )
        assembled = compression.context
        built_prompt = self._prompt_builder.build(
            question=context.effective_query,
            context=assembled,
            language=req.language,
            recent_turns=memory.recent_turns,
            rolling_summary=memory.rolling_summary,
            request_id=context.request_id,
        )
        return ordered_qualifying, assembled, built_prompt, updated_mem_meta

    async def execute(self, context: PreparedQueryContext) -> RagAnswerResponse:
        """Run full Phase E + F query pipeline synchronously and return RagAnswerResponse."""
        req = context.request
        assert context.collection is not None

        q_mod = await self._moderator.moderate_async(
            req.question,
            target="question",
            language=req.language,
            timer=context.timer,
            request_id=context.request_id,
        )
        if q_mod.blocked:
            return _build_moderation_answer(
                context,
                content=q_mod.safe_message or "",
                metadata=q_mod.metadata,
            )

        memory = self._memory.prepare(req)
        gen_model_name = self._router.generation.chain_config.primary.model_name
        if self._answer_cache is not None and not req.stream:
            cached = await self._answer_cache.get_cached_answer(
                standalone_query=context.effective_query,
                access_filter_sha256=context.access_filter_sha256,
                prompt_version=self._prompt_builder.prompt_version,
                model_name=gen_model_name,
                language=req.language,
                target_request=req,
                elapsed_ms=context.timer.total_ms(),
                preferred_document_ids=memory.preferred_document_ids,
                request_id=context.request_id,
            )
            if cached is not None:
                cached_params = self._preserve_memory_metadata(
                    prepared=memory,
                    existing_params={
                        **(cached.parameters or {}),
                        "recentTurnsUsed": len(memory.recent_turns),
                        "preferredDocCount": len(memory.preferred_document_ids),
                    },
                )
                return cached.model_copy(update={"parameters": cached_params})

        candidates, rerank_result, mem_meta = await self._retrieve_and_prepare(context, memory)
        gate_decision = self._evidence_gate.evaluate(
            candidates,
            rerank_result=rerank_result,
            request_id=context.request_id,
        )
        if not gate_decision.has_sufficient_evidence:
            final_refusal = self._build_no_evidence_response(
                context=context,
                gate_decision=gate_decision,
                candidates=candidates,
                memory=memory,
                mem_meta=mem_meta,
            )
            if self._answer_cache is not None:
                await self._answer_cache.store_answer(
                    standalone_query=context.effective_query,
                    access_filter_sha256=context.access_filter_sha256,
                    prompt_version=self._prompt_builder.prompt_version,
                    model_name=gen_model_name,
                    language=req.language,
                    response=_strip_memory_params_for_cache(final_refusal),
                    preferred_document_ids=memory.preferred_document_ids,
                    request_id=context.request_id,
                )
            return final_refusal

        (
            ordered_qualifying,
            assembled,
            built_prompt,
            mem_meta,
        ) = await self._assemble_and_build_prompt(
            context=context,
            qualifying=self._select_assembly_candidates(
                candidates, gate_decision.qualifying_passages
            ),
            memory=memory,
            mem_meta=mem_meta,
        )
        generated = await self._generator.generate(
            built_prompt,
            timer=context.timer,
            request_id=context.request_id,
        )

        async def _regen_invalid_citations(
            prompt: BuiltPrompt,
            invalid_markers: tuple[int, ...],
        ) -> GeneratedAnswer:
            return await self._generator.generate(
                _build_citation_regeneration_prompt(prompt, invalid_markers),
                timer=context.timer,
                request_id=context.request_id,
            )

        verification = await self._verifier.verify_or_regenerate(
            answer=generated,
            prompt=built_prompt,
            regenerate_fn=_regen_invalid_citations,
            timer=context.timer,
            request_id=context.request_id,
        )
        if verification.regenerated and verification.generated_answer is not None:
            generated = combine_generated_answers(generated, verification.generated_answer)

        async def _regen_ungrounded(
            prompt: BuiltPrompt,
            _unsupported: tuple[str, ...],
        ) -> GeneratedAnswer:
            return await self._generator.generate(
                prompt,
                timer=context.timer,
                request_id=context.request_id,
            )

        groundedness = await self._groundedness_checker.verify_and_enforce(
            verification=verification,
            generated_answer=generated,
            prompt=built_prompt,
            context=assembled,
            regenerate_fn=_regen_ungrounded,
            timer=context.timer,
            request_id=context.request_id,
        )
        verification = groundedness.verification
        generated = groundedness.generated_answer

        a_mod = await self._moderator.moderate_async(
            verification.text,
            target="answer",
            language=req.language,
            timer=context.timer,
            request_id=context.request_id,
        )
        if a_mod.blocked:
            return _build_moderation_answer(
                context,
                content=a_mod.safe_message or "",
                metadata={**generated.parameters, **a_mod.metadata},
                model_used=generated.model_used,
            )

        mapped = self._mapper.map_citations(
            verification=verification,
            context=assembled,
            language=req.language,
            question=context.effective_query,
            message_id=req.message_id,
            source_candidates=ordered_qualifying,
            timer=context.timer,
            request_id=context.request_id,
        )
        metrics = build_generation_metrics_payload(
            generated=generated,
            timer=context.timer,
            chunks_retrieved=len(candidates),
            chunks_used=len(assembled.passages),
            citations_valid=verification.citations_valid,
            citations_invalid=verification.citations_invalid,
            insufficient_evidence=mapped.not_enough_evidence,
        )
        base_params: dict[str, Any] = {
            **generated.parameters,
            **verification.metadata,
            **groundedness.metadata,
            **mapped.metadata,
            **mem_meta,
        }
        if mapped.not_enough_evidence:
            merged_params = self._preserve_memory_metadata(
                prepared=memory,
                existing_params=base_params,
            )
        else:
            merged_params = await self._attach_memory_metadata(
                request=req,
                prepared=memory,
                answer_text=mapped.text,
                existing_params=base_params,
                request_id=context.request_id,
            )
        col = context.collection
        trace_payload = (
            RagTracePayload(
                config_version=col.config_version,
                collection=col.collection_name,
                retrieved_chunk_ids=[c.chunk_id for c in candidates],
                reranked_chunk_ids=[p.chunk_id for p in assembled.passages],
                final_context_tokens=assembled.total_tokens,
                stage_timings_ms=dict(context.timer.stage_timings_ms),
            )
            if req.trace
            else None
        )
        now = datetime.now(tz=UTC)
        response = RagAnswerResponse(
            request_id=context.request_id,
            id=req.message_id,
            conversation_id=req.conversation_id,
            content=mapped.text,
            model_used=generated.model_used,
            parameters=merged_params,
            status="done",
            not_enough_evidence=mapped.not_enough_evidence,
            citations=list(mapped.citations),
            retrieved_passages=list(mapped.retrieved_passages),
            metrics=metrics,
            trace=trace_payload,
            created_at=now,
            updated_at=now,
        )
        if self._answer_cache is not None:
            await self._answer_cache.store_answer(
                standalone_query=context.effective_query,
                access_filter_sha256=context.access_filter_sha256,
                prompt_version=self._prompt_builder.prompt_version,
                model_name=generated.model_used,
                language=req.language,
                response=_strip_memory_params_for_cache(response),
                preferred_document_ids=memory.preferred_document_ids,
                request_id=context.request_id,
            )
        return response

    async def execute_stream(
        self, context: PreparedQueryContext
    ) -> AsyncIterator[AnswerStreamEvent]:
        """Run Phase E + F pipeline and yield SSE deltas + reconciled final event."""
        req = context.request
        assert context.collection is not None

        q_mod = await self._moderator.moderate_async(
            req.question,
            target="question",
            language=req.language,
            timer=context.timer,
            request_id=context.request_id,
        )
        if q_mod.blocked:
            ans = _build_moderation_answer(
                context,
                content=q_mod.safe_message or "",
                metadata=q_mod.metadata,
            )
            yield AnswerStreamEvent(
                type="final",
                request_id=context.request_id,
                index=0,
                replaced_text=False,
                answer=ans,
            )
            return

        memory = self._memory.prepare(req)
        try:
            candidates, rerank_result, mem_meta = await self._retrieve_and_prepare(context, memory)
            gate_decision = self._evidence_gate.evaluate(
                candidates,
                rerank_result=rerank_result,
                request_id=context.request_id,
            )
            if not gate_decision.has_sufficient_evidence:
                final_refusal = self._build_no_evidence_response(
                    context=context,
                    gate_decision=gate_decision,
                    candidates=candidates,
                    memory=memory,
                    mem_meta=mem_meta,
                )
                yield AnswerStreamEvent(
                    type="final",
                    request_id=context.request_id,
                    index=0,
                    replaced_text=False,
                    answer=final_refusal,
                )
                return

            (
                ordered_qualifying,
                assembled,
                built_prompt,
                mem_meta,
            ) = await self._assemble_and_build_prompt(
                context=context,
                qualifying=self._select_assembly_candidates(
                    candidates, gate_decision.qualifying_passages
                ),
                memory=memory,
                mem_meta=mem_meta,
            )
        except ContractError as exc:
            yield _to_stream_error_event(exc, context.request_id)
            return
        except ModelProviderError as exc:
            yield _to_stream_error_event(map_model_error_to_contract_error(exc), context.request_id)
            return

        async for event in self._streamer.stream_answer(
            prompt=built_prompt,
            context=assembled,
            query_request=req,
            question=context.effective_query,
            source_candidates=ordered_qualifying,
            timer=context.timer,
            chunks_retrieved=len(candidates),
            collection_name=context.collection.collection_name,
            config_version=context.collection.config_version,
            request_id=context.request_id,
        ):
            if event.type == "final" and event.answer is not None:
                a_mod = await self._moderator.moderate_async(
                    event.answer.content,
                    target="answer",
                    language=req.language,
                    timer=context.timer,
                    request_id=context.request_id,
                )
                if a_mod.blocked:
                    safe_ans = _build_moderation_answer(
                        context,
                        content=a_mod.safe_message or "",
                        metadata={**(event.answer.parameters or {}), **a_mod.metadata},
                        model_used=event.answer.model_used,
                    )
                    yield event.model_copy(update={"replaced_text": True, "answer": safe_ans})
                else:
                    base_stream_params = {**(event.answer.parameters or {}), **mem_meta}
                    if event.answer.not_enough_evidence:
                        merged_params = self._preserve_memory_metadata(
                            prepared=memory,
                            existing_params=base_stream_params,
                        )
                    else:
                        merged_params = await self._attach_memory_metadata(
                            request=req,
                            prepared=memory,
                            answer_text=event.answer.content,
                            existing_params=base_stream_params,
                            request_id=context.request_id,
                        )
                    yield event.model_copy(
                        update={
                            "answer": event.answer.model_copy(update={"parameters": merged_params})
                        }
                    )
            else:
                yield event


__all__ = ["RagQueryPipelineRunner"]
