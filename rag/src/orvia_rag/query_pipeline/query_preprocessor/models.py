"""Domain models for query preprocessing stages: rewriting, expansion, decomposition (#240-#242)."""

from __future__ import annotations

from dataclasses import dataclass

from orvia_rag.contracts import LanguageCode


@dataclass(slots=True, frozen=True)
class QueryRewriteOutcome:
    """Result of conditional follow-up rewriting (#240)."""

    original_question: str
    rewritten_query: str
    language: LanguageCode
    was_rewritten: bool
    skipped_reason: str | None = None
    fallback_used: bool = False
    fallback_reason: str | None = None
    provider_used: str | None = None
    model_used: str | None = None
    tokens_in: int = 0
    tokens_out: int = 0
    cost_usd: float = 0.0
    latency_ms: float = 0.0
