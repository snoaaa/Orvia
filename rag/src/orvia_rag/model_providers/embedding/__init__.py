"""Embedding Model role interface & providers (#209, #221, #232, #243)."""

from orvia_rag.model_providers.base import EmbeddingProvider
from orvia_rag.model_providers.embedding.providers import (
    FakeEmbeddingProvider,
    FallbackEmbeddingClient,
    OllamaEmbeddingProvider,
    OpenAICompatibleEmbeddingProvider,
    TeiEmbeddingProvider,
)

__all__ = [
    "EmbeddingProvider",
    "FakeEmbeddingProvider",
    "FallbackEmbeddingClient",
    "OllamaEmbeddingProvider",
    "OpenAICompatibleEmbeddingProvider",
    "TeiEmbeddingProvider",
]
