"""Domain models for query embedding and index-model compatibility (#243)."""

from __future__ import annotations

from dataclasses import dataclass

from orvia_rag.contracts import ContractError, ContractErrorCode, ContractErrorDetail
from orvia_rag.indexing_pipeline.chunk_embedding.models import SparseSource, SparseVector


class QueryEmbeddingMismatchError(ContractError):
    """Raised when the active query embedding model/dimension differs from the target index."""

    def __init__(self, message: str, *, code: str = "embedding_model_mismatch") -> None:
        super().__init__(
            ContractErrorCode.RAG_INTERNAL_ERROR,
            message,
            retryable=False,
            details=[
                ContractErrorDetail(
                    field="embeddingModel",
                    code=code,
                    reason=message,
                )
            ],
        )


@dataclass(slots=True, frozen=True)
class QueryEmbeddingVector:
    """Dense + optional sparse vector representation for one query (#243)."""

    query_text: str
    dense_vector: tuple[float, ...]
    sparse_vector: SparseVector | None
    embedding_model: str
    embedding_model_version: str
    embedding_dimension: int
    provider_used: str
    sparse_source: SparseSource
    cache_hit: bool = False


@dataclass(slots=True, frozen=True)
class QueryEmbeddingBatchResult:
    """Batch query embedding output with cache telemetry and model provenance (#243)."""

    items: tuple[QueryEmbeddingVector, ...]
    embedding_model: str
    embedding_model_version: str
    embedding_dimension: int
    provider_used: str
    sparse_source: SparseSource
    cache_hits: int = 0
    cache_misses: int = 0
    tokens_in: int = 0
    cost_usd: float = 0.0
    elapsed_ms: float = 0.0
