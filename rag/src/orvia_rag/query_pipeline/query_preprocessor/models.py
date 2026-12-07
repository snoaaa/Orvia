"""Domain models for query preprocessing stages: rewriting, expansion, decomposition (#240-#242)."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Literal

from orvia_rag.contracts import LanguageCode

ExpansionMode = Literal["rules", "model", "hybrid"]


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


@dataclass(slots=True, frozen=True)
class WeightedQueryTerm:
    """Weighted original or expanded query segment preserving original priority (#241)."""

    text: str
    weight: float
    is_original: bool = False


@dataclass(slots=True, frozen=True)
class QueryExpansionOutcome:
    """Result of configurable query synonym/related-term expansion (#241)."""

    original_query: str
    expanded_query: str
    expanded_terms: tuple[str, ...]
    weighted_terms: tuple[WeightedQueryTerm, ...]
    enabled: bool
    mode: ExpansionMode
    was_expanded: bool
    original_weight: float = 1.0
    term_weight: float = 0.35
    skipped_reason: str | None = None
    fallback_used: bool = False
    latency_ms: float = 0.0


DecompositionMethod = Literal["none", "heuristic", "model"]


@dataclass(slots=True, frozen=True)
class QueryDecompositionOutcome:
    """Result of multi-part question decomposition (#242)."""

    original_query: str
    sub_questions: tuple[str, ...]
    was_decomposed: bool
    trigger_reason: str | None = None
    method: DecompositionMethod = "none"
    fallback_used: bool = False
    latency_ms: float = 0.0


@dataclass(slots=True, frozen=True)
class PreprocessedQuery:
    """Unified output of query preprocessing (rewrite, expansion, decomposition) (#240-#242)."""

    original_question: str
    standalone_query: str
    search_queries: tuple[str, ...]
    language: LanguageCode
    rewrite: QueryRewriteOutcome | None = None
    expansion: QueryExpansionOutcome | None = None
    decomposition: QueryDecompositionOutcome | None = None
