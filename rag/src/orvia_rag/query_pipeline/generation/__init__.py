"""Generation box: LLM invocation, streaming, token & cost tracking (#255, #257)."""

from orvia_rag.query_pipeline.generation.generator import AnswerGeneratorService
from orvia_rag.query_pipeline.generation.models import (
    GeneratedAnswer,
    build_generation_metrics_payload,
    combine_generated_answers,
    compute_retrieval_stage_ms,
)
from orvia_rag.query_pipeline.generation.streamer import (
    AnswerStreamEvent,
    AnswerStreamService,
    StreamEventType,
)

__all__ = [
    "AnswerGeneratorService",
    "AnswerStreamEvent",
    "AnswerStreamService",
    "GeneratedAnswer",
    "StreamEventType",
    "build_generation_metrics_payload",
    "combine_generated_answers",
    "compute_retrieval_stage_ms",
]
