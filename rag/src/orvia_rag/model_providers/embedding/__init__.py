"""Embedding Model role interface & providers (#209, #221, #232, #243)."""

from orvia_rag.model_providers.base import EmbeddingProvider
from orvia_rag.model_providers.embedding.providers import (
    FakeEmbeddingProvider,
    FallbackEmbeddingClient,
    OllamaEmbeddingProvider,
    OnnxBgeM3EmbeddingProvider,
    OpenAICompatibleEmbeddingProvider,
    TeiEmbeddingProvider,
    compute_lexical_sparse_weights,
    resolve_onnx_execution_providers,
)

__all__ = [
    "EmbeddingProvider",
    "FakeEmbeddingProvider",
    "FallbackEmbeddingClient",
    "OllamaEmbeddingProvider",
    "OnnxBgeM3EmbeddingProvider",
    "OpenAICompatibleEmbeddingProvider",
    "TeiEmbeddingProvider",
    "compute_lexical_sparse_weights",
    "resolve_onnx_execution_providers",
]
