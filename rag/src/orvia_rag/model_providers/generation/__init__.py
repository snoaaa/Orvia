"""Generation Model role interface & providers, e.g. DeepSeek V4 Flash (#221, #222, #255)."""

from orvia_rag.model_providers.base import GenerationProvider
from orvia_rag.model_providers.generation.deepseek import DeepSeekGenerationProvider
from orvia_rag.model_providers.generation.providers import (
    FakeGenerationProvider,
    FallbackGenerationClient,
    OllamaGenerationProvider,
    OpenAICompatibleGenerationProvider,
)

__all__ = [
    "DeepSeekGenerationProvider",
    "FakeGenerationProvider",
    "FallbackGenerationClient",
    "GenerationProvider",
    "OllamaGenerationProvider",
    "OpenAICompatibleGenerationProvider",
]
