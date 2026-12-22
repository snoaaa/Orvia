"""SSE streaming answer generation with final verified citation reconciliation (#257)."""

from __future__ import annotations

import asyncio
import time
from collections.abc import AsyncIterator, Awaitable, Callable, Sequence
from datetime import UTC, datetime
from typing import TYPE_CHECKING, Any, Literal

from pydantic import Field

from orvia_rag.contracts import (
    RagAnswerResponse,
    RagQueryRequest,
    RagTracePayload,
)
from orvia_rag.contracts.base import ContractBaseModel, TrimmedNonEmptyStr
from orvia_rag.contracts.errors import ContractError, ContractErrorCode, ContractErrorResponse
from orvia_rag.core.config import RagSettings
from orvia_rag.model_providers.contract_errors import map_model_error_to_contract_error
from orvia_rag.model_providers.registry import ModelRouter
from orvia_rag.model_providers.types import (
    GenerationRequest,
    ModelProviderError,
    ModelUsage,
    ProviderTimeoutError,
    estimate_messages_tokens,
    estimate_tokens,
)
from orvia_rag.query_pipeline.context_assembly.models import AssembledContext
from orvia_rag.query_pipeline.generation.models import (
    GeneratedAnswer,
    build_generation_metrics_payload,
)
from orvia_rag.query_pipeline.post_processor.mapper import CitationMapperService
from orvia_rag.query_pipeline.post_processor.verifier import CitationVerifierService
from orvia_rag.query_pipeline.prompt_builder.models import BuiltPrompt
from orvia_rag.query_pipeline.request_receiver.models import QueryTimer
from orvia_rag.query_pipeline.retrieval.models import RetrievedChunkCandidate
from orvia_rag.support.observability import get_logger, get_request_id

if TYPE_CHECKING:
    from orvia_rag.query_pipeline.post_processor.groundedness import GroundednessCheckerService

_logger = get_logger("orvia_rag.query.streaming")

StreamEventType = Literal["delta", "final", "error"]


class AnswerStreamEvent(ContractBaseModel):
    """Structured SSE frame emitted during streamed RAG answer delivery (#257)."""

    type: StreamEventType
    request_id: TrimmedNonEmptyStr = Field(max_length=128)
    index: int = Field(default=0, ge=0)
    delta: str | None = None
    replaced_text: bool = False
    answer: RagAnswerResponse | None = None
    error: ContractErrorResponse | None = None

    def to_sse_frame(self) -> str:
        """Encode this event as an RFC 8895 Server-Sent Event frame."""
        payload = self.model_dump_json(by_alias=True, exclude_none=True)
        return f"event: {self.type}\ndata: {payload}\n\n"


class AnswerStreamService:
    """Streams LLM tokens as generated, then emits a final verified/mapped answer event (#257)."""

    def __init__(
        self,
        *,
        model_router: ModelRouter,
        verifier: CitationVerifierService | None = None,
        mapper: CitationMapperService | None = None,
        groundedness_checker: GroundednessCheckerService | None = None,
        temperature: float = 0.1,
        max_tokens: int = 1024,
        timeout_seconds: float | None = 15.0,
    ) -> None:
        self._router = model_router
        self._verifier = verifier or CitationVerifierService()
        self._mapper = mapper or CitationMapperService()
        self._groundedness_checker = groundedness_checker
        self._temperature = float(temperature)
        self._max_tokens = int(max_tokens)
        self._timeout_seconds = timeout_seconds

    @classmethod
    def from_settings(
        cls,
        settings: RagSettings,
        model_router: ModelRouter,
        *,
        groundedness_checker: GroundednessCheckerService | None = None,
    ) -> AnswerStreamService:
        """Instantiate AnswerStreamService from RagSettings."""
        return cls(
            model_router=model_router,
            groundedness_checker=groundedness_checker,
            temperature=settings.generation_temperature,
            max_tokens=settings.generation_max_tokens,
            timeout_seconds=settings.generation.primary.timeout_seconds,
        )

    async def stream_answer(
        self,
        *,
        prompt: BuiltPrompt,
        context: AssembledContext,
        query_request: RagQueryRequest,
        question: str = "",
        source_candidates: Sequence[RetrievedChunkCandidate] = (),
        timer: QueryTimer | None = None,
        chunks_retrieved: int = 0,
        collection_name: str | None = None,
        config_version: str | None = None,
        request_id: str | None = None,
        cancel_check: Callable[[], Awaitable[bool]] | None = None,
    ) -> AsyncIterator[AnswerStreamEvent]:
        """Yield incremental delta events and finish with a verified final answer event (#257)."""
        resolved_req: str = (
            request_id or query_request.request_id or get_request_id() or query_request.message_id
        )
        active_timer = timer or QueryTimer()
        gen_request = GenerationRequest(
            messages=list(prompt.messages),
            temperature=self._temperature,
            max_tokens=self._max_tokens,
        )

        started = time.perf_counter()
        ttft_ms: float | None = None
        chunks_text: list[str] = []
        delta_index = 0
        primary = self._router.generation.chain_config.primary
        model_used = primary.model_name
        provider_used = primary.provider
        fallback_used = False
        attempt_count = 1
        finish_reason: str | None = None
        final_usage: ModelUsage | None = None

        finished = False
        try:
            async with asyncio.timeout(self._timeout_seconds):
                async for chunk in self._router.generation.generate_stream(gen_request):
                    if cancel_check is not None and await cancel_check():
                        raise asyncio.CancelledError("Client disconnected during RAG stream")
                    if chunk.provider_used:
                        provider_used = chunk.provider_used
                    if chunk.model_used:
                        model_used = chunk.model_used
                    fallback_used = fallback_used or chunk.fallback_used
                    attempt_count = max(attempt_count, chunk.attempt_count)
                    if chunk.finish_reason:
                        finish_reason = chunk.finish_reason
                    if chunk.usage is not None:
                        final_usage = chunk.usage

                    if chunk.delta:
                        if ttft_ms is None:
                            ttft_ms = round((time.perf_counter() - started) * 1000.0, 2)
                        chunks_text.append(chunk.delta)
                        yield AnswerStreamEvent(
                            type="delta",
                            request_id=resolved_req,
                            index=delta_index,
                            delta=chunk.delta,
                        )
                        delta_index += 1
        except (asyncio.CancelledError, GeneratorExit):
            elapsed_ms = round((time.perf_counter() - started) * 1000.0, 2)
            active_timer.record_stage("generation", elapsed_ms)
            _logger.info(
                "Cancelled streamed RAG answer",
                extra={
                    "request_id": resolved_req,
                    "stage": "generation_stream",
                    "result": "cancelled",
                    "emitted_deltas": delta_index,
                    "duration_ms": elapsed_ms,
                },
            )
            raise
        except TimeoutError:
            elapsed_ms = round((time.perf_counter() - started) * 1000.0, 2)
            active_timer.record_stage("generation", elapsed_ms)
            timeout_exc = ProviderTimeoutError(
                f"Streamed generation exceeded timeout ({self._timeout_seconds}s)",
                role="generation",
                provider=provider_used,
                model=model_used,
                error_code="TIMEOUT",
            )
            contract_err = map_model_error_to_contract_error(timeout_exc)
            finished = True
            yield self._to_error_event(contract_err, resolved_req, index=delta_index)
            return
        except ModelProviderError as exc:
            elapsed_ms = round((time.perf_counter() - started) * 1000.0, 2)
            active_timer.record_stage("generation", elapsed_ms)
            contract_err = map_model_error_to_contract_error(exc)
            finished = True
            yield self._to_error_event(contract_err, resolved_req, index=delta_index)
            return

        _ = finished
        gen_ms = round((time.perf_counter() - started) * 1000.0, 2)
        active_timer.record_stage("generation", gen_ms)
        raw_text = "".join(chunks_text).strip()
        if not raw_text:
            err = ContractError(
                ContractErrorCode.RAG_MODEL_UNAVAILABLE,
                "Streamed generation returned empty content",
                retryable=True,
            )
            yield self._to_error_event(err, resolved_req, index=delta_index)
            return

        tokens_in_est = estimate_messages_tokens(list(prompt.messages))
        resolved_usage = final_usage or ModelUsage(
            tokens_in=tokens_in_est,
            tokens_out=estimate_tokens(raw_text),
            total_tokens=tokens_in_est + estimate_tokens(raw_text),
            cost_usd=0.0,
            usage_estimated=True,
        )
        generated = GeneratedAnswer(
            text=raw_text,
            model_used=model_used,
            provider_used=provider_used,
            fallback_used=fallback_used,
            finish_reason=finish_reason,
            tokens_in=int(resolved_usage.tokens_in),
            tokens_out=int(resolved_usage.tokens_out),
            cost_usd=float(resolved_usage.cost_usd),
            generation_ms=gen_ms,
            parameters={
                **prompt.to_metadata(),
                "temperature": self._temperature,
                "maxTokens": self._max_tokens,
                "providerUsed": provider_used,
                "fallbackUsed": fallback_used,
                "attemptCount": attempt_count,
                "streamed": True,
                "ttftMs": ttft_ms if ttft_ms is not None else gen_ms,
            },
        )

        verification = self._verifier.verify(
            answer_text=generated.text,
            allowed_markers=prompt.passage_markers,
            language=prompt.language,
            timer=active_timer,
            request_id=resolved_req,
            generated_answer=generated,
        )
        groundedness_meta: dict[str, Any] = {}
        if self._groundedness_checker is not None:
            # Same claim-level check as the sync path. Deltas are already on the wire, so no
            # regeneration: unsupported claims are softened/refused in the final event and the
            # client swaps text via replaced_text=True.
            grounded = await self._groundedness_checker.verify_and_enforce(
                verification=verification,
                generated_answer=generated,
                prompt=prompt,
                context=context,
                regenerate_fn=None,
                timer=active_timer,
                request_id=resolved_req,
            )
            verification = grounded.verification
            generated = grounded.generated_answer
            groundedness_meta = dict(grounded.metadata)
        mapped = self._mapper.map_citations(
            verification=verification,
            context=context,
            language=prompt.language,
            question=question or query_request.question,
            message_id=query_request.message_id,
            source_candidates=source_candidates,
            timer=active_timer,
            request_id=resolved_req,
        )
        metrics = build_generation_metrics_payload(
            generated=generated,
            timer=active_timer,
            chunks_retrieved=chunks_retrieved,
            chunks_used=len(context.passages),
            citations_valid=verification.citations_valid,
            citations_invalid=verification.citations_invalid,
            insufficient_evidence=mapped.not_enough_evidence,
        )
        now = datetime.now(tz=UTC)
        merged_params: dict[str, Any] = {
            **generated.parameters,
            **verification.metadata,
            **groundedness_meta,
            **mapped.metadata,
        }
        trace_payload = (
            RagTracePayload(
                config_version=config_version,
                collection=collection_name,
                retrieved_chunk_ids=[c.chunk_id for c in source_candidates],
                reranked_chunk_ids=[p.chunk_id for p in context.passages],
                final_context_tokens=context.total_tokens,
                stage_timings_ms=dict(active_timer.stage_timings_ms),
            )
            if query_request.trace
            else None
        )
        answer = RagAnswerResponse(
            request_id=resolved_req,
            id=query_request.message_id,
            conversation_id=query_request.conversation_id,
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
        replaced = mapped.text.strip() != raw_text

        _logger.info(
            "Completed streamed RAG answer",
            extra={
                "request_id": resolved_req,
                "stage": "generation_stream",
                "result": "ok",
                "model_used": generated.model_used,
                "fallback_used": generated.fallback_used,
                "emitted_deltas": delta_index,
                "replaced_text": replaced,
                "ttft_ms": ttft_ms,
                "duration_ms": gen_ms,
            },
        )
        yield AnswerStreamEvent(
            type="final",
            request_id=resolved_req,
            index=delta_index,
            replaced_text=replaced,
            answer=answer,
        )

    @staticmethod
    def _to_error_event(
        err: ContractError,
        request_id: str,
        *,
        index: int,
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


__all__ = ["AnswerStreamEvent", "AnswerStreamService", "StreamEventType"]
