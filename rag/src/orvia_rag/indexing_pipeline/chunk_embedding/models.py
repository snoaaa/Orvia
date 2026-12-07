"""Domain models for batched chunk embedding with dense + sparse vectors (#232)."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Literal

from orvia_rag.indexing_pipeline.chunking.models import DocumentChunk

SparseSource = Literal["model", "lexical_fallback", "none"]


@dataclass(slots=True, frozen=True)
class SparseVector:
    """Sorted Qdrant-compatible sparse vector representation `(indices, values)`."""

    indices: tuple[int, ...]
    values: tuple[float, ...]

    @classmethod
    def from_weights(cls, weights: dict[int, float]) -> SparseVector:
        if not weights:
            return cls(indices=(), values=())
        ordered = sorted((int(idx), float(val)) for idx, val in weights.items() if float(val) > 0.0)
        return cls(
            indices=tuple(idx for idx, _ in ordered),
            values=tuple(val for _, val in ordered),
        )


@dataclass(slots=True, frozen=True)
class EmbeddedChunk:
    """Single chunk paired with dense vector, optional sparse vector & model provenance."""

    chunk: DocumentChunk
    dense_vector: tuple[float, ...]
    sparse_vector: SparseVector | None
    embedding_model: str
    embedding_model_version: str
    embedding_dimension: int
    provider_used: str


@dataclass(slots=True)
class ChunkEmbeddingResult:
    """Batch-level chunk embedding output with model metadata and cache/timing metrics."""

    items: list[EmbeddedChunk] = field(default_factory=list)
    embedding_model: str = ""
    embedding_model_version: str = "v1"
    embedding_dimension: int = 0
    provider_used: str = ""
    sparse_source: SparseSource = "none"
    device_requested: str = "cpu"
    execution_providers: tuple[str, ...] = ()
    batch_count: int = 0
    cache_hits: int = 0
    cache_misses: int = 0
    tokens_in: int = 0
    cost_usd: float = 0.0
    elapsed_ms: float = 0.0
