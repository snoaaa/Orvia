"""Prompt Builder box: fenced passages, citation instructions, injection defense (#253, #254)."""

from orvia_rag.query_pipeline.prompt_builder.builder import (
    PROMPT_TEMPLATES,
    PromptBuilder,
    escape_prompt_delimiters,
)
from orvia_rag.query_pipeline.prompt_builder.models import (
    INSUFFICIENT_EVIDENCE_PHRASE_EN,
    INSUFFICIENT_EVIDENCE_PHRASE_FR,
    BuiltPrompt,
)

__all__ = [
    "INSUFFICIENT_EVIDENCE_PHRASE_EN",
    "INSUFFICIENT_EVIDENCE_PHRASE_FR",
    "PROMPT_TEMPLATES",
    "BuiltPrompt",
    "PromptBuilder",
    "escape_prompt_delimiters",
]
