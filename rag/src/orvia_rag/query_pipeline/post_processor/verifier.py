"""Citation verification post-processor preventing fabricated [n] markers (#256)."""

from __future__ import annotations

import re
import time
from collections.abc import Awaitable, Callable, Collection
from dataclasses import dataclass, field
from typing import Any

from orvia_rag.contracts import LanguageCode
from orvia_rag.contracts.chat import _extract_inline_citation_markers
from orvia_rag.query_pipeline.generation.models import GeneratedAnswer
from orvia_rag.query_pipeline.prompt_builder.models import (
    INSUFFICIENT_EVIDENCE_PHRASE_EN,
    INSUFFICIENT_EVIDENCE_PHRASE_FR,
    BuiltPrompt,
)
from orvia_rag.query_pipeline.request_receiver.models import QueryTimer
from orvia_rag.support.observability import get_logger, get_request_id

_logger = get_logger("orvia_rag.query.citation_verifier")

_SEGMENT_SPLIT_RE = re.compile(r"(```[\s\S]*?```|`[^`\n]*`|\[[^\]]+\]\([^)]+\))")
_CITATION_GROUP_RE = re.compile(r"\[(\d+(?:\s*,\s*\d+)*)\]")
_SPACE_BEFORE_PUNCT_RE = re.compile(r"[ \t]+([.,;:!?])")
_MULTI_SPACE_RE = re.compile(r"[ \t]{2,}")

RegenerateAnswerFn = Callable[[BuiltPrompt, tuple[int, ...]], Awaitable[GeneratedAnswer]]


@dataclass(slots=True, frozen=True)
class CitationVerificationResult:
    """Result of verifying every [n] marker against retrieved passages (#256)."""

    text: str
    not_enough_evidence: bool
    valid_markers: tuple[int, ...]
    invalid_markers: tuple[int, ...]
    citations_valid: int
    citations_invalid: int
    removed_occurrences: int = 0
    regenerated: bool = False
    generated_answer: GeneratedAnswer | None = None
    metadata: dict[str, Any] = field(default_factory=dict)


def _strip_invalid_markers(
    content: str,
    allowed_markers: frozenset[int],
) -> tuple[str, tuple[int, ...], tuple[int, ...], int]:
    """Filter out any numeric bracket markers outside allowed_markers (preserving code/links)."""
    parts = _SEGMENT_SPLIT_RE.split(content)
    valid_seen: list[int] = []
    invalid_seen: list[int] = []
    removed_occurrences = 0

    def _replace_group(match: re.Match[str]) -> str:
        nonlocal removed_occurrences
        raw_nums = [part.strip() for part in match.group(1).split(",") if part.strip().isdigit()]
        kept: list[int] = []
        for raw_num in raw_nums:
            num = int(raw_num)
            if num in allowed_markers:
                if num not in kept:
                    kept.append(num)
                if num not in valid_seen:
                    valid_seen.append(num)
            else:
                removed_occurrences += 1
                if num not in invalid_seen:
                    invalid_seen.append(num)
        if not kept:
            return ""
        if len(kept) > 1 and "," not in match.group(1):
            return "".join(f"[{n}]" for n in kept)
        return f"[{', '.join(str(n) for n in kept)}]"

    rebuilt_parts: list[str] = []
    for idx, part in enumerate(parts):
        if idx % 2 == 1:
            rebuilt_parts.append(part)
        else:
            rebuilt_parts.append(_CITATION_GROUP_RE.sub(_replace_group, part))

    cleaned = "".join(rebuilt_parts)
    cleaned = _MULTI_SPACE_RE.sub(" ", cleaned)
    cleaned = _SPACE_BEFORE_PUNCT_RE.sub(r"\1", cleaned)
    cleaned = "\n".join(line.strip() for line in cleaned.splitlines()).strip()

    valid_ordered = tuple(dict.fromkeys(valid_seen))
    invalid_ordered = tuple(dict.fromkeys(invalid_seen))
    return cleaned, valid_ordered, invalid_ordered, removed_occurrences


def _refusal_phrase_for(language: LanguageCode) -> str:
    return INSUFFICIENT_EVIDENCE_PHRASE_EN if language == "en" else INSUFFICIENT_EVIDENCE_PHRASE_FR


def _looks_like_explicit_refusal(text: str) -> bool:
    lowered = text.strip().lower()
    return (
        INSUFFICIENT_EVIDENCE_PHRASE_FR.lower() in lowered
        or INSUFFICIENT_EVIDENCE_PHRASE_EN.lower() in lowered
    )


class CitationVerifierService:
    """Post-processor ensuring every [n] citation marker matches a sent passage (#256)."""

    def verify(
        self,
        *,
        answer_text: str,
        allowed_markers: Collection[int],
        language: LanguageCode = "fr",
        timer: QueryTimer | None = None,
        request_id: str | None = None,
        regenerated: bool = False,
        generated_answer: GeneratedAnswer | None = None,
        prior_invalid_markers: tuple[int, ...] = (),
    ) -> CitationVerificationResult:
        """Verify markers synchronously, strip fabricated ones, and enforce evidence fallback."""
        started = time.perf_counter()
        resolved_req = request_id or get_request_id()
        allowed_set = frozenset(int(m) for m in allowed_markers if int(m) >= 1)
        refusal_phrase = _refusal_phrase_for(language)

        cleaned, valid_markers, invalid_markers, removed_count = _strip_invalid_markers(
            answer_text,
            allowed_set,
        )
        all_invalid = tuple(dict.fromkeys((*prior_invalid_markers, *invalid_markers)))

        # Double-check remaining markers with the canonical contract extractor.
        remaining_inline = _extract_inline_citation_markers(cleaned)
        valid_set = set(valid_markers)
        if not valid_set.issubset(allowed_set) or not remaining_inline.issubset(allowed_set):
            cleaned = refusal_phrase
            valid_markers = ()

        explicit_refusal = _looks_like_explicit_refusal(cleaned)
        not_enough_evidence = explicit_refusal or len(valid_markers) == 0 or not cleaned.strip()

        if not_enough_evidence:
            final_text = refusal_phrase
            final_valid: tuple[int, ...] = ()
        else:
            final_text = cleaned
            final_valid = valid_markers

        citations_valid = len(final_valid)
        citations_invalid = len(all_invalid)
        elapsed_ms = round((time.perf_counter() - started) * 1000.0, 2)
        if timer is not None:
            timer.record_stage("citation_verify", elapsed_ms)

        log_fn = _logger.warning if citations_invalid > 0 else _logger.info
        log_fn(
            "Verified answer citation markers",
            extra={
                "request_id": resolved_req,
                "stage": "citation_verify",
                "result": "not_enough_evidence" if not_enough_evidence else "ok",
                "citations_valid": citations_valid,
                "citations_invalid": citations_invalid,
                "removed_occurrences": removed_count,
                "regenerated": regenerated,
                "duration_ms": elapsed_ms,
            },
        )
        return CitationVerificationResult(
            text=final_text,
            not_enough_evidence=not_enough_evidence,
            valid_markers=final_valid,
            invalid_markers=all_invalid,
            citations_valid=citations_valid,
            citations_invalid=citations_invalid,
            removed_occurrences=removed_count,
            regenerated=regenerated,
            generated_answer=generated_answer,
            metadata={
                "citationsValid": citations_valid,
                "citationsInvalid": citations_invalid,
                "citationRegenerated": regenerated,
            },
        )

    async def verify_or_regenerate(
        self,
        *,
        answer: GeneratedAnswer,
        prompt: BuiltPrompt,
        regenerate_fn: RegenerateAnswerFn | None = None,
        timer: QueryTimer | None = None,
        request_id: str | None = None,
    ) -> CitationVerificationResult:
        """Verify citations and optionally trigger at most one corrective regeneration (#256)."""
        allowed_set = frozenset(prompt.passage_markers)
        first_cleaned, first_valid, first_invalid, first_removed = _strip_invalid_markers(
            answer.text,
            allowed_set,
        )

        if first_invalid and regenerate_fn is not None and prompt.passage_markers:
            regen_answer = await regenerate_fn(prompt, first_invalid)
            return self.verify(
                answer_text=regen_answer.text,
                allowed_markers=prompt.passage_markers,
                language=prompt.language,
                timer=timer,
                request_id=request_id,
                regenerated=True,
                generated_answer=regen_answer,
                prior_invalid_markers=first_invalid,
            )

        _ = (first_cleaned, first_valid, first_removed)
        return self.verify(
            answer_text=answer.text,
            allowed_markers=prompt.passage_markers,
            language=prompt.language,
            timer=timer,
            request_id=request_id,
            regenerated=False,
            generated_answer=answer,
        )


__all__ = [
    "CitationVerificationResult",
    "CitationVerifierService",
    "RegenerateAnswerFn",
]
