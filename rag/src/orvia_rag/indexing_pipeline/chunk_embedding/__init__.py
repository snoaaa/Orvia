"""Chunk Embedding box: batched embeddings with caching (#232, #261)."""

from orvia_rag.indexing_pipeline.chunk_embedding.embedder import (
    ChunkEmbeddingService,
    EmbeddingDimensionMismatchError,
)
from orvia_rag.indexing_pipeline.chunk_embedding.models import (
    ChunkEmbeddingResult,
    EmbeddedChunk,
    SparseSource,
    SparseVector,
)

__all__ = [
    "ChunkEmbeddingResult",
    "ChunkEmbeddingService",
    "EmbeddedChunk",
    "EmbeddingDimensionMismatchError",
    "SparseSource",
    "SparseVector",
]
