"""Optional claim-level groundedness verification post-processor (#270)."""

from __future__ import annotations

import asyncio
import json
import re
import time
import unicodedata
from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass, field, replace
from typing import Any, Literal

from orvia_rag.contracts import LanguageCode
from orvia_rag.contracts.chat import _extract_inline_citation_markers
from orvia_rag.core.config import RagSettings
from orvia_rag.model_providers.registry import ModelRouter
from orvia_rag.model_providers.types import (
    GenerationMessage,
    GenerationRequest,
    ModelProviderError,
)
from orvia_rag.query_pipeline.context_assembly.models import AssembledContext, AssembledPassage
from orvia_rag.query_pipeline.generation.models import (
    GeneratedAnswer,
    combine_generated_answers,
)
from orvia_rag.query_pipeline.post_processor.verifier import (
    CitationVerificationResult,
    CitationVerifierService,
    _refusal_phrase_for,
)
from orvia_rag.query_pipeline.prompt_builder.models import BuiltPrompt
from orvia_rag.query_pipeline.request_receiver.models import QueryTimer
from orvia_rag.support.observability import get_logger, get_request_id

_logger = get_logger("orvia_rag.query.groundedness")

GroundednessMode = Literal["hybrid", "llm", "heuristic"]
GroundednessAction = Literal["skipped", "passed", "regenerated", "softened", "refused", "fail_open"]
GroundednessFailureAction = Literal["regenerate", "soften"]

GroundednessRegenerateFn = Callable[
    [BuiltPrompt, tuple[str, ...]],
    Awaitable[GeneratedAnswer],
]

_CODE_AND_LINK_RE = re.compile(r"```[\s\S]*?```|`[^`\n]*`|\[[^\]]+\]\([^)]+\)")
_SENTENCE_SPLIT_RE = re.compile(r"(?<=[.!?])\s+(?=[A-ZÀ-ÖØ-Þ0-9\"«(])|\n+")
_MARKER_BRACKET_RE = re.compile(r"\[(\d+(?:\s*,\s*\d+)*)\]")
_NUMBER_TOKEN_RE = re.compile(r"(?<!\d)\d+(?:[.,:/-]\d+)?")
_WORD_TOKEN_RE = re.compile(r"[a-z0-9]{3,}")
_JSON_FENCE_RE = re.compile(r"```(?:json)?\s*([\s\S]*?)```", re.IGNORECASE)

_STOPWORDS: frozenset[str] = frozenset(
    {
        # French
        "les",
        "des",
        "une",
        "pour",
        "par",
        "avec",
        "sans",
        "dans",
        "sur",
        "sous",
        "entre",
        "vers",
        "chez",
        "est",
        "sont",
        "etre",
        "avoir",
        "fait",
        "peut",
        "doit",
        "selon",
        "cette",
        "cet",
        "ces",
        "qui",
        "que",
        "quoi",
        "dont",
        "mais",
        "donc",
        "car",
        "aussi",
        "plus",
        "tres",
        "tout",
        "tous",
        "toute",
        "toutes",
        "leurs",
        "leur",
        "nous",
        "vous",
        "ils",
        "elles",
        "document",
        "documents",
        "passage",
        "passages",
        # English
        "the",
        "and",
        "for",
        "from",
        "with",
        "that",
        "this",
        "these",
        "those",
        "are",
        "was",
        "were",
        "been",
        "being",
        "have",
        "has",
        "had",
        "can",
        "could",
        "should",
        "would",
        "may",
        "might",
        "must",
        "into",
        "about",
        "according",
        "provided",
        "such",
        "than",
        "then",
        "there",
        "their",
        "they",
        "your",
        "our",
        "not",
        "only",
    }
)


def _fold_ascii(text: str) -> str:
    decomposed = unicodedata.normalize("NFKD", text)
    stripped = "".join(ch for ch in decomposed if not unicodedata.combining(ch))
    return stripped.lower()


def _content_tokens(text: str) -> set[str]:
    without_markers = _MARKER_BRACKET_RE.sub(" ", text)
    folded = _fold_ascii(without_markers)
    return {tok for tok in _WORD_TOKEN_RE.findall(folded) if tok not in _STOPWORDS}


def _numeric_tokens(text: str) -> set[str]:
    without_markers = _MARKER_BRACKET_RE.sub(" ", text)
    return {m.group(0).replace(",", ".") for m in _NUMBER_TOKEN_RE.finditer(without_markers)}


_CAVEAT_PHRASES: tuple[str, ...] = (
    "ne precisent pas",
    "ne mentionnent pas",
    "n'indiquent pas",
    "ne fournissent pas",
    "ne contiennent pas assez",
    "pas d'autres modalites",
    "do not specify",
    "does not specify",
    "do not mention",
    "does not mention",
    "do not indicate",
    "not specified in",
    "not enough verified evidence",
)


def _is_insufficient_evidence_caveat(claim: str) -> bool:
    if _extract_inline_citation_markers(claim) or _numeric_tokens(claim):
        return False
    folded = _fold_ascii(claim)
    return any(phrase in folded for phrase in _CAVEAT_PHRASES)


def _extract_claims(text: str) -> list[str]:
    cleaned = _CODE_AND_LINK_RE.sub(" ", text).strip()
    if not cleaned:
        return []
    raw_parts = _SENTENCE_SPLIT_RE.split(cleaned)
    claims: list[str] = []
    for raw in raw_parts:
        candidate = raw.strip()
        if not candidate:
            continue
        # Strip leading markdown list/heading bullets before checking length.
        stripped_prefix = re.sub(r"^(?:[-*•]+|\d+[.)]|#{1,6})\s*", "", candidate).strip()
        if len(stripped_prefix) < 12:
            continue
        # Skip short transition/header labels with no verb or number.
        if stripped_prefix.endswith(":") and not _extract_inline_citation_markers(stripped_prefix):
            continue
        claims.append(candidate)
    return claims


@dataclass(slots=True, frozen=True)
class HeuristicClaimAssessment:
    """Fast deterministic claim verification summary against cited passages."""

    total_claims: int
    supported_claims: int
    supported_ratio: float
    unsupported_claims: tuple[str, ...]
    needs_llm_escalation: bool


def assess_claims_heuristically(
    answer_text: str,
    passages: Sequence[AssembledPassage],
) -> HeuristicClaimAssessment:
    """Verify sentence-level claims deterministically against cited passages (#270)."""
    claims = _extract_claims(answer_text)
    if not claims:
        return HeuristicClaimAssessment(
            total_claims=0,
            supported_claims=0,
            supported_ratio=1.0,
            unsupported_claims=(),
            needs_llm_escalation=False,
        )

    passage_by_marker: dict[int, str] = {passage.number: passage.text for passage in passages}
    all_passage_text = "\n".join(p.text for p in passages)
    all_numbers = _numeric_tokens(all_passage_text)

    supported_count = 0
    unsupported: list[str] = []
    uncertain = False

    for claim in claims:
        markers = _extract_inline_citation_markers(claim)
        claim_numbers = _numeric_tokens(claim)
        claim_tokens = _content_tokens(claim)

        if not markers:
            if _is_insufficient_evidence_caveat(claim):
                supported_count += 1
                continue
            # An un-cited claim with concrete numbers or substantial factual content is risky.
            unverified_nums = {num for num in claim_numbers if num not in all_numbers}
            if unverified_nums or len(claim_tokens) >= 4:
                unsupported.append(claim)
                uncertain = True
            else:
                supported_count += 1
            continue

        cited_texts = [passage_by_marker[m] for m in markers if m in passage_by_marker]
        if not cited_texts:
            unsupported.append(claim)
            uncertain = True
            continue

        cited_blob = "\n".join(cited_texts)
        cited_numbers = _numeric_tokens(cited_blob)
        cited_tokens = _content_tokens(cited_blob)

        missing_nums = {
            num
            for num in claim_numbers
            if num not in cited_numbers and num.rstrip("%") not in cited_numbers
        }
        if missing_nums:
            unsupported.append(claim)
            uncertain = True
            continue

        if not claim_tokens:
            supported_count += 1
            continue

        matched = sum(
            1
            for tok in claim_tokens
            if tok in cited_tokens
            or any(
                pt.startswith(tok[:5]) or tok.startswith(pt[:5])
                for pt in cited_tokens
                if len(pt) >= 5 and len(tok) >= 5
            )
        )
        overlap_ratio = matched / len(claim_tokens)
        if overlap_ratio < 0.25 and len(claim_tokens) >= 4:
            unsupported.append(claim)
            uncertain = True
        else:
            supported_count += 1
            if overlap_ratio < 0.45:
                uncertain = True

    ratio = round(supported_count / len(claims), 4)
    return HeuristicClaimAssessment(
        total_claims=len(claims),
        supported_claims=supported_count,
        supported_ratio=ratio,
        unsupported_claims=tuple(unsupported),
        needs_llm_escalation=uncertain or bool(unsupported),
    )


def _strip_claim_or_soften(
    answer_text: str,
    unsupported_claims: Sequence[str],
    *,
    language: LanguageCode,
) -> tuple[str, bool]:
    """Remove unsupported claim lines/sentences; return refusal flag if nothing verified stays."""
    if not unsupported_claims:
        return answer_text, False

    targets = {
        _fold_ascii(_MARKER_BRACKET_RE.sub("", c).strip()) for c in unsupported_claims if c.strip()
    }
    kept_lines: list[str] = []
    for line in answer_text.splitlines():
        raw_line = line.strip()
        if not raw_line:
            continue
        sentences = _SENTENCE_SPLIT_RE.split(raw_line)
        kept_sentences: list[str] = []
        for sent in sentences:
            folded = _fold_ascii(_MARKER_BRACKET_RE.sub("", sent).strip())
            if not folded:
                continue
            is_bad = any(t and (t in folded or folded in t) for t in targets if len(t) >= 10)
            if not is_bad:
                kept_sentences.append(sent.strip())
        if kept_sentences:
            kept_lines.append(" ".join(kept_sentences))

    cleaned = "\n".join(kept_lines).strip()
    remaining_markers = _extract_inline_citation_markers(cleaned)
    if not cleaned or not remaining_markers:
        return _refusal_phrase_for(language), True
    return cleaned, False


def build_groundedness_regeneration_prompt(
    prompt: BuiltPrompt,
    unsupported_claims: Sequence[str],
) -> BuiltPrompt:
    """Append corrective instruction for a single grounded regeneration pass (#270)."""
    bad_preview = "; ".join(claim.strip()[:180] for claim in unsupported_claims[:4])
    if prompt.language == "fr":
        correction = (
            "VERIFICATION DE FIABILITE OBLIGATOIRE : La reponse precedente contenait des "
            f"affirmations non confirmees par les passages cites ({bad_preview}). "
            "Reecris une reponse STRICTEMENT fondee sur les passages [n] fournis. "
            "Supprime tout chiffre, date ou detail non present dans ces passages. "
            "Si les passages ne suffisent pas, reponds exactement : "
            f"{prompt.insufficient_evidence_phrase}"
        )
    else:
        correction = (
            "MANDATORY GROUNDEDNESS CORRECTION: The previous draft contained claims not "
            f"verified by the cited passages ({bad_preview}). Rewrite using ONLY facts "
            "explicitly present in the provided passages and cite [n] on every claim. "
            "Remove any unsupported number, date, or assertion, or answer exactly: "
            f"{prompt.insufficient_evidence_phrase}"
        )

    messages = (*prompt.messages, GenerationMessage(role="user", content=correction))
    return replace(
        prompt,
        messages=messages,
        user_prompt=f"{prompt.user_prompt}\n\n{correction}",
        estimated_input_tokens=prompt.estimated_input_tokens + max(24, len(correction) // 4),
    )


def _parse_llm_verdict(raw_text: str) -> tuple[bool, float, tuple[str, ...]] | None:
    stripped = raw_text.strip()
    if not stripped:
        return None
    fence_match = _JSON_FENCE_RE.search(stripped)
    if fence_match:
        stripped = fence_match.group(1).strip()
    else:
        first_brace = stripped.find("{")
        last_brace = stripped.rfind("}")
        if first_brace != -1 and last_brace > first_brace:
            stripped = stripped[first_brace : last_brace + 1]

    try:
        parsed = json.loads(stripped)
    except json.JSONDecodeError:
        return None
    if not isinstance(parsed, dict):
        return None

    grounded_raw = parsed.get("grounded")
    grounded = bool(grounded_raw) if isinstance(grounded_raw, bool) else True

    ratio_raw = parsed.get("supportedRatio", parsed.get("supported_ratio"))
    if isinstance(ratio_raw, (int, float)):
        ratio = max(0.0, min(1.0, float(ratio_raw)))
    else:
        ratio = 1.0 if grounded else 0.0

    bad_raw = parsed.get("unsupportedClaims", parsed.get("unsupported_claims"))
    unsupported: tuple[str, ...] = ()
    if isinstance(bad_raw, list):
        unsupported = tuple(str(item).strip() for item in bad_raw if str(item).strip())
    if unsupported and grounded and ratio == 1.0:
        ratio = max(0.0, 1.0 - 0.25 * len(unsupported))
        grounded = ratio >= 0.85
    return grounded, round(ratio, 4), unsupported


@dataclass(slots=True, frozen=True)
class GroundednessOutcome:
    """Outcome of running optional claim groundedness verification (#270)."""

    verification: CitationVerificationResult
    generated_answer: GeneratedAnswer
    action: GroundednessAction
    passed: bool
    supported_ratio: float
    unsupported_claims: tuple[str, ...] = ()
    check_ms: float = 0.0
    extra_tokens_in: int = 0
    extra_tokens_out: int = 0
    extra_cost_usd: float = 0.0
    model_used: str | None = None
    metadata: dict[str, Any] = field(default_factory=dict)


class GroundednessCheckerService:
    """Optional claim-vs-passage groundedness verifier with regen/soften recovery (#270)."""

    def __init__(
        self,
        *,
        enabled: bool = False,
        mode: GroundednessMode = "hybrid",
        timeout_seconds: float = 4.0,
        min_supported_ratio: float = 0.85,
        on_failure: GroundednessFailureAction = "regenerate",
        max_tokens: int = 256,
        model_router: ModelRouter | None = None,
        citation_verifier: CitationVerifierService | None = None,
    ) -> None:
        self._enabled = bool(enabled)
        self._mode: GroundednessMode = mode
        self._timeout_seconds = max(0.1, float(timeout_seconds))
        self._min_supported_ratio = max(0.0, min(1.0, float(min_supported_ratio)))
        self._on_failure: GroundednessFailureAction = on_failure
        self._max_tokens = max(64, int(max_tokens))
        self._router = model_router
        self._verifier = citation_verifier or CitationVerifierService()

    @classmethod
    def from_settings(
        cls,
        settings: RagSettings,
        *,
        model_router: ModelRouter | None = None,
        citation_verifier: CitationVerifierService | None = None,
    ) -> GroundednessCheckerService:
        """Instantiate GroundednessCheckerService from RagSettings."""
        return cls(
            enabled=settings.groundedness_check_enabled,
            mode=settings.groundedness_check_mode,
            timeout_seconds=settings.groundedness_check_timeout_seconds,
            min_supported_ratio=settings.groundedness_min_supported_ratio,
            on_failure=settings.groundedness_on_failure,
            max_tokens=settings.groundedness_max_tokens,
            model_router=model_router,
            citation_verifier=citation_verifier,
        )

    @property
    def enabled(self) -> bool:
        return self._enabled

    async def _run_llm_check(
        self,
        answer_text: str,
        passages: Sequence[AssembledPassage],
        *,
        language: LanguageCode,
    ) -> tuple[bool, float, tuple[str, ...], int, int, float, str] | None:
        if self._router is None:
            return None
        client = self._router.generation

        passages_block = "\n".join(
            f"[{p.number}] ({p.document_name}, {p.page_or_image_id}): {p.text}" for p in passages
        )
        system_msg = (
            "You are a strict RAG groundedness verifier. Check every factual claim in the "
            "assistant answer against ONLY the numbered passages [n]. A claim is supported only "
            "if its cited passage(s) explicitly state the fact, numbers, dates, and entities. "
            'Return ONLY valid JSON: {"grounded": boolean, "supportedRatio": float, '
            '"unsupportedClaims": [string]}. Empty unsupportedClaims if grounded.'
        )
        user_msg = (
            f"Language: {language}\nPassages:\n{passages_block}\n\nAnswer to verify:\n{answer_text}"
        )
        req = GenerationRequest(
            messages=[
                GenerationMessage(role="system", content=system_msg),
                GenerationMessage(role="user", content=user_msg),
            ],
            temperature=0.0,
            max_tokens=self._max_tokens,
            json_mode=True,
        )
        res = await asyncio.wait_for(
            client.generate(req),
            timeout=self._timeout_seconds,
        )
        parsed = _parse_llm_verdict(res.content)
        if parsed is None:
            return None
        grounded, ratio, unsupported = parsed
        return (
            grounded,
            ratio,
            unsupported,
            int(res.usage.tokens_in),
            int(res.usage.tokens_out),
            float(res.usage.cost_usd),
            res.model_used,
        )

    async def verify_and_enforce(
        self,
        *,
        verification: CitationVerificationResult,
        generated_answer: GeneratedAnswer,
        prompt: BuiltPrompt,
        context: AssembledContext,
        regenerate_fn: GroundednessRegenerateFn | None = None,
        timer: QueryTimer | None = None,
        request_id: str | None = None,
    ) -> GroundednessOutcome:
        """Optionally verify claims against cited passages and regenerate once or soften (#270)."""
        if not self._enabled or verification.not_enough_evidence or not context.passages:
            return GroundednessOutcome(
                verification=verification,
                generated_answer=generated_answer,
                action="skipped",
                passed=True,
                supported_ratio=1.0,
                metadata={"groundednessChecked": False},
            )

        resolved_req = request_id or get_request_id()
        started = time.perf_counter()

        heuristic = assess_claims_heuristically(verification.text, context.passages)
        supported_ratio = heuristic.supported_ratio
        unsupported = heuristic.unsupported_claims
        passed = supported_ratio >= self._min_supported_ratio and not (
            unsupported and self._min_supported_ratio >= 0.99
        )
        extra_in = 0
        extra_out = 0
        extra_cost = 0.0
        checker_model: str | None = None
        action: GroundednessAction = "passed"
        fail_open_reason: str | None = None

        should_call_llm = self._mode == "llm" or (
            self._mode == "hybrid" and heuristic.needs_llm_escalation
        )
        if should_call_llm and self._router is not None:
            try:
                llm_out = await self._run_llm_check(
                    verification.text,
                    context.passages,
                    language=prompt.language,
                )
                if llm_out is not None:
                    (
                        llm_grounded,
                        llm_ratio,
                        llm_unsupported,
                        tin,
                        tout,
                        cost,
                        model_used,
                    ) = llm_out
                    extra_in += tin
                    extra_out += tout
                    extra_cost += cost
                    checker_model = model_used
                    supported_ratio = llm_ratio
                    unsupported = llm_unsupported or unsupported
                    passed = (
                        llm_grounded
                        and (supported_ratio >= self._min_supported_ratio)
                        and not (llm_unsupported and not llm_grounded)
                    )
            except (TimeoutError, ModelProviderError, OSError) as exc:
                fail_open_reason = type(exc).__name__
                _logger.warning(
                    "Groundedness checker failed open: %s",
                    fail_open_reason,
                    extra={
                        "request_id": resolved_req,
                        "stage": "groundedness_check",
                        "result": "fallback",
                    },
                )

        current_ver = verification
        current_gen = generated_answer

        if not passed:
            did_regen = False
            if self._on_failure == "regenerate" and regenerate_fn is not None:
                did_regen = True
                regen_prompt = build_groundedness_regeneration_prompt(prompt, unsupported)
                regen_gen = await regenerate_fn(regen_prompt, unsupported)
                current_gen = combine_generated_answers(generated_answer, regen_gen)
                current_ver = self._verifier.verify(
                    answer_text=regen_gen.text,
                    allowed_markers=prompt.passage_markers,
                    language=prompt.language,
                    timer=timer,
                    request_id=resolved_req,
                    regenerated=True,
                    generated_answer=current_gen,
                )
                post_heur = assess_claims_heuristically(current_ver.text, context.passages)
                supported_ratio = post_heur.supported_ratio
                unsupported = post_heur.unsupported_claims
                passed = supported_ratio >= self._min_supported_ratio and not (
                    unsupported and self._min_supported_ratio >= 0.99
                )
                action = "regenerated"

            if not passed:
                softened_text, became_refusal = _strip_claim_or_soften(
                    current_ver.text,
                    unsupported,
                    language=prompt.language,
                )
                current_ver = self._verifier.verify(
                    answer_text=softened_text,
                    allowed_markers=prompt.passage_markers,
                    language=prompt.language,
                    timer=None,
                    request_id=resolved_req,
                    regenerated=did_regen or current_ver.regenerated,
                    generated_answer=current_gen,
                )
                if became_refusal:
                    current_ver = replace(current_ver, not_enough_evidence=True)
                    action = "refused"
                else:
                    action = "softened"
        elif fail_open_reason is not None:
            action = "fail_open"

        # Account checker LLM usage inside current_gen so metrics/cost match true spend.
        if extra_in > 0 or extra_out > 0 or extra_cost > 0.0:
            current_gen = replace(
                current_gen,
                tokens_in=current_gen.tokens_in + extra_in,
                tokens_out=current_gen.tokens_out + extra_out,
                cost_usd=round(current_gen.cost_usd + extra_cost, 8),
            )

        elapsed_ms = round((time.perf_counter() - started) * 1000.0, 2)
        if timer is not None:
            timer.record_stage("groundedness_check", elapsed_ms)

        metadata: dict[str, Any] = {
            "groundednessChecked": True,
            "groundednessMode": self._mode,
            "groundednessPassed": passed,
            "groundednessRatio": supported_ratio,
            "groundednessAction": action,
            "groundednessCheckMs": elapsed_ms,
            "groundednessCostUsd": round(extra_cost, 8),
        }
        if checker_model:
            metadata["groundednessModel"] = checker_model
        if unsupported:
            metadata["groundednessUnsupportedClaims"] = list(unsupported[:5])
        if fail_open_reason:
            metadata["groundednessFallbackReason"] = fail_open_reason

        _logger.info(
            "Completed claim groundedness check",
            extra={
                "request_id": resolved_req,
                "stage": "groundedness_check",
                "result": action,
                "duration_ms": elapsed_ms,
                "groundedness_ratio": supported_ratio,
                "groundedness_passed": passed,
                "groundedness_cost_usd": round(extra_cost, 8),
            },
        )
        return GroundednessOutcome(
            verification=current_ver,
            generated_answer=current_gen,
            action=action,
            passed=passed,
            supported_ratio=supported_ratio,
            unsupported_claims=unsupported,
            check_ms=elapsed_ms,
            extra_tokens_in=extra_in,
            extra_tokens_out=extra_out,
            extra_cost_usd=round(extra_cost, 8),
            model_used=checker_model,
            metadata=metadata,
        )


__all__ = [
    "GroundednessAction",
    "GroundednessCheckerService",
    "GroundednessFailureAction",
    "GroundednessMode",
    "GroundednessOutcome",
    "GroundednessRegenerateFn",
    "HeuristicClaimAssessment",
    "assess_claims_heuristically",
    "build_groundedness_regeneration_prompt",
]
