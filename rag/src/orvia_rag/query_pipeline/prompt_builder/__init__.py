"""Prompt Builder box: fenced passages, citation instructions, injection defense (#253, #254)."""

from orvia_rag.query_pipeline.prompt_builder.builder import (
    PROMPT_TEMPLATES,
    PromptBuilder,
    escape_prompt_delimiters,
)
from orvia_rag.query_pipeline.prompt_builder.injection_defense import (
    InjectionSource,
    QuestionAttackType,
    SanitizationResult,
    assess_question_injection,
    is_output_safe_from_leakage,
    sanitize_untrusted_text,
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
    "InjectionSource",
    "PromptBuilder",
    "QuestionAttackType",
    "SanitizationResult",
    "assess_question_injection",
    "escape_prompt_delimiters",
    "is_output_safe_from_leakage",
    "sanitize_untrusted_text",
]
