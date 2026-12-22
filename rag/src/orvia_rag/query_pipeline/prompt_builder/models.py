"""Versioned prompt templates and domain models for grounded RAG generation (#253)."""

from __future__ import annotations

from dataclasses import dataclass, field

from orvia_rag.contracts import LanguageCode
from orvia_rag.model_providers.types import GenerationMessage

INSUFFICIENT_EVIDENCE_PHRASE_FR = (
    "Je ne dispose pas de suffisamment d'éléments vérifiés dans les documents "
    "fournis pour répondre à cette question."
)
INSUFFICIENT_EVIDENCE_PHRASE_EN = (
    "I do not have enough verified evidence in the provided documents to answer this question."
)


@dataclass(slots=True, frozen=True)
class BuiltPrompt:
    """Reproducible, versioned prompt payload ready for LLM generation (#253, #254)."""

    prompt_version: str
    language: LanguageCode
    messages: tuple[GenerationMessage, ...]
    system_prompt: str
    user_prompt: str
    passage_count: int
    passage_markers: tuple[int, ...]
    estimated_input_tokens: int
    insufficient_evidence_phrase: str
    sanitization_summary: dict[str, int] = field(default_factory=dict)
    question_attack_type: str = "none"

    def to_metadata(self) -> dict[str, object]:
        """Serialize prompt provenance for RagAnswerResponse.parameters (#253, #254)."""
        meta: dict[str, object] = {
            "promptVersion": self.prompt_version,
            "promptLanguage": self.language,
            "promptPassageCount": self.passage_count,
            "promptEstimatedTokens": self.estimated_input_tokens,
        }
        if self.sanitization_summary:
            meta["promptSanitization"] = dict(self.sanitization_summary)
        if self.question_attack_type != "none":
            meta["promptQuestionAttack"] = self.question_attack_type
        return meta
