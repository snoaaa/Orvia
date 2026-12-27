"""Domain models, request timers, and privacy-safe filter hashing (#239)."""

from __future__ import annotations

import hashlib
import json
import time
from collections.abc import Iterator, Sequence
from contextlib import contextmanager
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Literal

from orvia_rag.contracts import AccessFilter, RagQueryRequest

if TYPE_CHECKING:
    from orvia_rag.query_pipeline.query_preprocessor.models import (
        QueryDecompositionOutcome,
        QueryExpansionOutcome,
        QueryRewriteOutcome,
    )

CollectionResolutionSource = Literal[
    "space_map",
    "school_map",
    "registry",
    "alias",
    "active_config",
    "default",
]


def hash_access_filter(access_filter: AccessFilter, space_ids: Sequence[str] = ()) -> str:
    """Compute a deterministic SHA-256 hash of an ACL scope matching api/ parity (#219, #239)."""
    canonical: dict[str, object] = {
        "userId": access_filter.user_id.strip().lower(),
        "allowAllSchools": bool(access_filter.allow_all_schools),
        "schoolIds": sorted({s.strip().lower() for s in access_filter.school_ids if s.strip()}),
        "roleNames": sorted({r.strip() for r in access_filter.role_names if r.strip()}),
    }
    role_ids = sorted({r.strip().lower() for r in access_filter.role_ids if r.strip()})
    if role_ids:
        canonical["roleIds"] = role_ids
    canonical["groupIds"] = sorted(
        {g.strip().lower() for g in access_filter.group_ids if g.strip()}
    )
    managed = sorted({s.strip().lower() for s in access_filter.managed_school_ids if s.strip()})
    if managed:
        canonical["managedSchoolIds"] = managed
    canonical["spaceIds"] = sorted({s.strip().lower() for s in space_ids if s.strip()})
    raw = json.dumps(canonical, separators=(",", ":"), sort_keys=False)
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


@dataclass(slots=True)
class QueryTimer:
    """Monotonic request & per-stage duration tracker for RAG query execution (#239)."""

    started_at: float = field(default_factory=time.perf_counter)
    stage_timings_ms: dict[str, float] = field(default_factory=dict)

    def record_stage(self, stage: str, duration_ms: float) -> None:
        """Record or accumulate elapsed milliseconds for a named pipeline stage."""
        clean = max(0.0, round(float(duration_ms), 2))
        prev = self.stage_timings_ms.get(stage, 0.0)
        self.stage_timings_ms[stage] = round(prev + clean, 2)

    @contextmanager
    def measure(self, stage: str) -> Iterator[None]:
        """Measure elapsed wall-clock milliseconds for one query pipeline stage."""
        t0 = time.perf_counter()
        try:
            yield
        finally:
            self.record_stage(stage, (time.perf_counter() - t0) * 1000.0)

    def total_ms(self) -> float:
        """Return total elapsed request duration in milliseconds."""
        return max(0.0, round((time.perf_counter() - self.started_at) * 1000.0, 2))


@dataclass(slots=True, frozen=True)
class ResolvedCollection:
    """Resolved Qdrant collection & model configuration for a query (#239, #243)."""

    collection_name: str
    collection_names: tuple[str, ...]
    config_version: str
    embedding_model: str
    embedding_model_version: str
    embedding_dimension: int
    rerank_model: str | None = None
    resolved_from: CollectionResolutionSource = "default"
    space_collections: dict[str, str] = field(default_factory=dict)


@dataclass(slots=True, frozen=True)
class PreparedQueryContext:
    """Validated query envelope, access decision, resolved collection, and request timers."""

    request_id: str
    request: RagQueryRequest
    access_filter_sha256: str
    has_access: bool
    empty_access_reason: str | None
    collection: ResolvedCollection | None
    timer: QueryTimer
    rewrite_outcome: QueryRewriteOutcome | None = None
    expansion_outcome: QueryExpansionOutcome | None = None
    decomposition_outcome: QueryDecompositionOutcome | None = None

    @property
    def effective_query(self) -> str:
        """Return standalone rewritten query when available, else original question."""
        if self.rewrite_outcome is not None:
            return self.rewrite_outcome.rewritten_query
        return self.request.question

    @property
    def effective_sub_questions(self) -> tuple[str, ...]:
        """Return decomposed sub-questions when split, else single effective query."""
        if self.decomposition_outcome is not None and self.decomposition_outcome.sub_questions:
            return self.decomposition_outcome.sub_questions
        return (self.effective_query,)

    def with_rewrite(self, outcome: QueryRewriteOutcome) -> PreparedQueryContext:
        """Return a copy of PreparedQueryContext enriched with rewrite metadata."""
        return PreparedQueryContext(
            request_id=self.request_id,
            request=self.request,
            access_filter_sha256=self.access_filter_sha256,
            has_access=self.has_access,
            empty_access_reason=self.empty_access_reason,
            collection=self.collection,
            timer=self.timer,
            rewrite_outcome=outcome,
            expansion_outcome=self.expansion_outcome,
            decomposition_outcome=self.decomposition_outcome,
        )

    def with_expansion(self, outcome: QueryExpansionOutcome) -> PreparedQueryContext:
        """Return a copy of PreparedQueryContext enriched with query expansion metadata."""
        return PreparedQueryContext(
            request_id=self.request_id,
            request=self.request,
            access_filter_sha256=self.access_filter_sha256,
            has_access=self.has_access,
            empty_access_reason=self.empty_access_reason,
            collection=self.collection,
            timer=self.timer,
            rewrite_outcome=self.rewrite_outcome,
            expansion_outcome=outcome,
            decomposition_outcome=self.decomposition_outcome,
        )

    def with_decomposition(self, outcome: QueryDecompositionOutcome) -> PreparedQueryContext:
        """Return a copy of PreparedQueryContext enriched with decomposition metadata."""
        return PreparedQueryContext(
            request_id=self.request_id,
            request=self.request,
            access_filter_sha256=self.access_filter_sha256,
            has_access=self.has_access,
            empty_access_reason=self.empty_access_reason,
            collection=self.collection,
            timer=self.timer,
            rewrite_outcome=self.rewrite_outcome,
            expansion_outcome=self.expansion_outcome,
            decomposition_outcome=outcome,
        )
