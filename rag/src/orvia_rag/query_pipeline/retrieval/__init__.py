"""Retrieval (dense + sparse + fusion) box with in-search ACL filters (#244-#246)."""

from orvia_rag.query_pipeline.retrieval.dense import DenseRetriever
from orvia_rag.query_pipeline.retrieval.fusion import (
    HybridFusionResult,
    HybridFusionRetriever,
    fuse_dense_and_sparse_rrf,
)
from orvia_rag.query_pipeline.retrieval.models import (
    ChunkSpanInfo,
    RetrievalChannel,
    RetrievalChannelResult,
    RetrievedChunkCandidate,
)
from orvia_rag.query_pipeline.retrieval.search_service import CorpusSearchService
from orvia_rag.query_pipeline.retrieval.sparse import BilingualSparseAnalyzer, SparseRetriever

__all__ = [
    "BilingualSparseAnalyzer",
    "ChunkSpanInfo",
    "CorpusSearchService",
    "DenseRetriever",
    "HybridFusionResult",
    "HybridFusionRetriever",
    "RetrievalChannel",
    "RetrievalChannelResult",
    "RetrievedChunkCandidate",
    "SparseRetriever",
    "fuse_dense_and_sparse_rrf",
]
