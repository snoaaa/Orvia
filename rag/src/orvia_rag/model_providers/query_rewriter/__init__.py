"""Query Rewriter Model role interface & providers (#221, #240)."""

from orvia_rag.model_providers.base import QueryRewriterProvider
from orvia_rag.model_providers.query_rewriter.providers import (
    FakeQueryRewriterProvider,
    FallbackQueryRewriterClient,
    OllamaQueryRewriterProvider,
    OpenAICompatibleQueryRewriterProvider,
)

__all__ = [
    "FakeQueryRewriterProvider",
    "FallbackQueryRewriterClient",
    "OllamaQueryRewriterProvider",
    "OpenAICompatibleQueryRewriterProvider",
    "QueryRewriterProvider",
]
