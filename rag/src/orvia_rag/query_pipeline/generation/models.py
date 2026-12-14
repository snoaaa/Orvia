"""Domain models for grounded RAG answer generation and metering (#255)."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Literal

from orvia_rag.contracts import RagRequestMetricsPayload
from orvia_rag.query_pipeline.request_receiver.models import QueryTimer


@dataclass(slots=True, frozen=True)
class GeneratedAnswer:
    """Raw LLM generation output paired with provider provenance, tokens, cost & timing (#255)."""

    text: str
    model_used: str
    provider_used: str
    fallback_used: bool
    finish_reason: str | None
    tokens_in: int
    tokens_out: int
    cost_usd: float
    generation_ms: float
    parameters: dict[str, Any] = field(default_factory=dict)

    @property
    def status(self) -> Literal["success", "fallback"]:
        """Return metrics status reflecting whether fallback provider handled the call."""
        return "fallback" if self.fallback_used else "success"


def compute_retrieval_stage_ms(timer: QueryTimer) -> float:
    """Compute total pre-rerank retrieval latency across rewrite, embed, dense, sparse & fusion."""
    stages = timer.stage_timings_ms
    expand_ms = stages.get("query_expand", stages.get("query_expansion", 0.0))
    decompose_ms = stages.get("query_decompose", stages.get("query_decomposition", 0.0))
    if "retrieval" in stages:
        search_ms = stages.get("retrieval", 0.0)
    else:
        search_ms = (
            stages.get("retrieval_dense", 0.0)
            + stages.get("retrieval_sparse", 0.0)
            + stages.get("fusion", 0.0)
        )
    return round(
        stages.get("query_rewrite", 0.0)
        + expand_ms
        + decompose_ms
        + stages.get("query_embedding", 0.0)
        + search_ms,
        2,
    )


def build_generation_metrics_payload(
    *,
    generated: GeneratedAnswer,
    timer: QueryTimer,
    chunks_retrieved: int,
    chunks_used: int,
    citations_valid: int = 0,
    citations_invalid: int = 0,
    insufficient_evidence: bool = False,
) -> RagRequestMetricsPayload:
    """Assemble RagRequestMetricsPayload from QueryTimer stages and GeneratedAnswer (#255)."""
    stages = timer.stage_timings_ms
    retrieval_ms = compute_retrieval_stage_ms(timer)
    rerank_ms = round(stages.get("rerank", 0.0), 2)
    generation_ms = round(stages.get("generation", generated.generation_ms), 2)
    return RagRequestMetricsPayload(
        model_used=generated.model_used,
        latency_total_ms=max(timer.total_ms(), round(retrieval_ms + rerank_ms + generation_ms, 2)),
        retrieval_ms=retrieval_ms,
        rerank_ms=rerank_ms,
        generation_ms=generation_ms,
        tokens_in=generated.tokens_in,
        tokens_out=generated.tokens_out,
        cost=round(max(0.0, generated.cost_usd), 8),
        chunks_retrieved=max(0, chunks_retrieved),
        chunks_used=max(0, chunks_used),
        citations_valid=max(0, citations_valid),
        citations_invalid=max(0, citations_invalid),
        insufficient_evidence=insufficient_evidence,
        status=generated.status,
    )


def combine_generated_answers(
    initial: GeneratedAnswer,
    follow_up: GeneratedAnswer,
) -> GeneratedAnswer:
    """Merge token usage, USD cost, and latency after a corrective regeneration pass."""
    return GeneratedAnswer(
        text=follow_up.text,
        model_used=follow_up.model_used,
        provider_used=follow_up.provider_used,
        fallback_used=initial.fallback_used or follow_up.fallback_used,
        finish_reason=follow_up.finish_reason,
        tokens_in=initial.tokens_in + follow_up.tokens_in,
        tokens_out=initial.tokens_out + follow_up.tokens_out,
        cost_usd=round(initial.cost_usd + follow_up.cost_usd, 8),
        generation_ms=round(initial.generation_ms + follow_up.generation_ms, 2),
        parameters={**initial.parameters, **follow_up.parameters},
    )


__all__ = [
    "GeneratedAnswer",
    "build_generation_metrics_payload",
    "combine_generated_answers",
    "compute_retrieval_stage_ms",
]
