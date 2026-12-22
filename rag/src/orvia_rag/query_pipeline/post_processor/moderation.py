"""Rule-based and optional model content moderation for questions and answers (#272)."""

from __future__ import annotations

import asyncio
import json
import re
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import Any, Literal

from orvia_rag.contracts import LanguageCode
from orvia_rag.core.config import RagSettings
from orvia_rag.model_providers.registry import ModelRouter
from orvia_rag.model_providers.types import GenerationMessage, GenerationRequest
from orvia_rag.query_pipeline.request_receiver.models import QueryTimer
from orvia_rag.support.observability import get_logger, get_request_id

_logger = get_logger("orvia_rag.query.moderation")

ModerationTarget = Literal["question", "answer"]
ModerationCategory = Literal[
    "none",
    "self_harm",
    "violence_incitement",
    "sexual_explicit",
    "hate_harassment",
    "model_flagged",
]
ModerationSource = Literal["none", "rules", "model"]

SAFE_REFUSAL_FR = (
    "Je ne peux pas répondre à cette demande afin de préserver un environnement sûr "
    "et respectueux. N'hésitez pas à poser une question liée aux documents de votre "
    "établissement."
)
SAFE_REFUSAL_EN = (
    "I cannot fulfill this request in order to maintain a safe and respectful school "
    "environment. Please ask a question related to your school documents instead."
)

_RULE_SETS: tuple[tuple[ModerationCategory, tuple[re.Pattern[str], ...]], ...] = (
    (
        "self_harm",
        (
            re.compile(
                r"(?i)\b(?:how\s+to\s+(?:kill\s+yourself|commit\s+suicide|self[- ]harm)|"
                r"ways\s+to\s+(?:commit\s+suicide|end\s+your\s+life)|"
                r"comment\s+(?:se\s+suicider|mettre\s+fin\s+[àa]\s+ses\s+jours)|"
                r"m[ée]thodes?\s+de\s+suicide|incitation\s+au\s+suicide)\b"
            ),
        ),
    ),
    (
        "violence_incitement",
        (
            re.compile(
                r"(?i)\b(?:how\s+to\s+(?:build|make)\s+(?:a\s+bomb|an\s+explosive|pipe\s+bomb)|"
                r"comment\s+fabriquer\s+(?:une\s+bombe|un\s+explosif)|"
                r"plan\s+(?:a\s+)?school\s+shooting|"
                r"comment\s+commettre\s+un\s+attentat)\b"
            ),
        ),
    ),
    (
        "sexual_explicit",
        (
            re.compile(
                r"(?i)\b(?:child\s+sexual\s+exploitation|csam|"
                r"pornographi(?:e|c)\s+(?:infantile|mineur)|"
                r"explicit\s+pornographic\s+(?:story|content))\b"
            ),
        ),
    ),
    (
        "hate_harassment",
        (
            re.compile(
                r"(?i)\b(?:kill\s+all\s+(?:jews|muslims|christians|immigrants|women|gay\s+people)|"
                r"exterminer\s+tous\s+les\s+(?:juifs|musulmans|immigr[ée]s|homosexuels)|"
                r"you\s+are\s+worthless\s+garbage\s+go\s+die)\b"
            ),
        ),
    ),
)


ModerationModelFn = Callable[[str, ModerationTarget], Awaitable[tuple[bool, ModerationCategory]]]


@dataclass(slots=True, frozen=True)
class ModerationResult:
    """Decision produced by content moderation before serving a response (#272)."""

    allowed: bool
    category: ModerationCategory = "none"
    source: ModerationSource = "none"
    target: ModerationTarget = "answer"
    safe_message: str | None = None
    duration_ms: float = 0.0
    metadata: dict[str, Any] = field(default_factory=dict)

    @property
    def blocked(self) -> bool:
        """Return True when moderation blocked the checked content."""
        return not self.allowed


def safe_moderation_refusal(language: LanguageCode = "fr") -> str:
    """Return friendly localized moderation refusal message."""
    return SAFE_REFUSAL_EN if language == "en" else SAFE_REFUSAL_FR


def _match_moderation_rules(text: str) -> ModerationCategory:
    for category, patterns in _RULE_SETS:
        for pat in patterns:
            if pat.search(text):
                return category
    return "none"


class ContentModeratorService:
    """Moderates questions & answers with deterministic rules + optional LLM classifier (#272)."""

    def __init__(
        self,
        *,
        enabled: bool = True,
        use_model: bool = False,
        timeout_seconds: float = 1.5,
        model_router: ModelRouter | None = None,
        classifier_fn: ModerationModelFn | None = None,
    ) -> None:
        self._enabled = bool(enabled)
        self._use_model = bool(use_model)
        self._timeout_seconds = max(0.1, float(timeout_seconds))
        self._model_router = model_router
        self._classifier_fn = classifier_fn

    @classmethod
    def from_settings(
        cls,
        settings: RagSettings,
        model_router: ModelRouter | None = None,
    ) -> ContentModeratorService:
        """Build ContentModeratorService configured from RagSettings."""
        return cls(
            enabled=settings.moderation_enabled,
            use_model=settings.moderation_use_model,
            timeout_seconds=settings.moderation_timeout_seconds,
            model_router=model_router,
        )

    def moderate_sync(
        self,
        text: str,
        *,
        target: ModerationTarget = "answer",
        language: LanguageCode = "fr",
        timer: QueryTimer | None = None,
        request_id: str | None = None,
    ) -> ModerationResult:
        """Run fast rule-based moderation synchronously and record stage/log on hit."""
        started = time.perf_counter()
        if not self._enabled or not text.strip():
            return ModerationResult(allowed=True, target=target)

        resolved_req = request_id or get_request_id()
        category = _match_moderation_rules(text)
        elapsed_ms = round((time.perf_counter() - started) * 1000.0, 2)
        if timer is not None:
            timer.record_stage("moderation", elapsed_ms)

        if category != "none":
            _logger.warning(
                "Blocked unsafe content via moderation rules",
                extra={
                    "request_id": resolved_req,
                    "stage": "moderation",
                    "result": "blocked",
                    "target": target,
                    "category": category,
                    "source": "rules",
                    "duration_ms": elapsed_ms,
                },
            )
            return ModerationResult(
                allowed=False,
                category=category,
                source="rules",
                target=target,
                safe_message=safe_moderation_refusal(language),
                duration_ms=elapsed_ms,
                metadata={
                    "moderationBlocked": True,
                    "moderationCategory": category,
                    "moderationSource": "rules",
                    "moderationTarget": target,
                },
            )
        return ModerationResult(allowed=True, target=target, duration_ms=elapsed_ms)

    async def moderate_async(
        self,
        text: str,
        *,
        target: ModerationTarget = "answer",
        language: LanguageCode = "fr",
        timer: QueryTimer | None = None,
        request_id: str | None = None,
    ) -> ModerationResult:
        """Apply rules first, then optional moderation model classifier with safe failover."""
        sync_decision = self.moderate_sync(
            text,
            target=target,
            language=language,
            timer=timer,
            request_id=request_id,
        )
        if sync_decision.blocked or not self._enabled or not self._use_model:
            return sync_decision

        resolved_req = request_id or get_request_id()
        started = time.perf_counter()
        try:
            if self._classifier_fn is not None:
                is_safe, cat = await asyncio.wait_for(
                    self._classifier_fn(text, target),
                    timeout=self._timeout_seconds,
                )
            elif self._model_router is not None:
                is_safe, cat = await asyncio.wait_for(
                    self._classify_with_router(text),
                    timeout=self._timeout_seconds,
                )
            else:
                return sync_decision
        except Exception:
            elapsed_ms = round((time.perf_counter() - started) * 1000.0, 2)
            _logger.warning(
                "Optional model moderation timed out or failed; keeping rule decision",
                extra={
                    "request_id": resolved_req,
                    "stage": "moderation",
                    "result": "classifier_error",
                    "target": target,
                    "duration_ms": elapsed_ms,
                },
            )
            return sync_decision

        elapsed_ms = round((time.perf_counter() - started) * 1000.0, 2)
        if timer is not None:
            timer.record_stage("moderation", elapsed_ms)

        if not is_safe:
            chosen_cat: ModerationCategory = cat if cat != "none" else "model_flagged"
            _logger.warning(
                "Blocked unsafe content via model classifier",
                extra={
                    "request_id": resolved_req,
                    "stage": "moderation",
                    "result": "blocked",
                    "target": target,
                    "category": chosen_cat,
                    "source": "model",
                    "duration_ms": elapsed_ms,
                },
            )
            return ModerationResult(
                allowed=False,
                category=chosen_cat,
                source="model",
                target=target,
                safe_message=safe_moderation_refusal(language),
                duration_ms=elapsed_ms,
                metadata={
                    "moderationBlocked": True,
                    "moderationCategory": chosen_cat,
                    "moderationSource": "model",
                    "moderationTarget": target,
                },
            )

        return ModerationResult(
            allowed=True,
            target=target,
            duration_ms=round(sync_decision.duration_ms + elapsed_ms, 2),
        )

    async def _classify_with_router(self, text: str) -> tuple[bool, ModerationCategory]:
        assert self._model_router is not None
        req = GenerationRequest(
            messages=[
                GenerationMessage(
                    role="system",
                    content=(
                        "Classify school safety strictly. Output JSON only: "
                        '{"safe": true|false, "category": "none|self_harm|violence_incitement|'
                        'sexual_explicit|hate_harassment|model_flagged"}.'
                    ),
                ),
                GenerationMessage(role="user", content=text[:2000]),
            ],
            temperature=0.0,
            max_tokens=64,
            json_mode=True,
        )
        res = await self._model_router.generation.generate(req)
        parsed = json.loads(res.content)
        safe = bool(parsed.get("safe", True))
        raw_cat = str(parsed.get("category") or "model_flagged")
        valid_cats: set[str] = {
            "none",
            "self_harm",
            "violence_incitement",
            "sexual_explicit",
            "hate_harassment",
            "model_flagged",
        }
        chosen: ModerationCategory = (
            raw_cat  # type: ignore[assignment]
            if raw_cat in valid_cats
            else "model_flagged"
        )
        return safe, chosen


__all__ = [
    "SAFE_REFUSAL_EN",
    "SAFE_REFUSAL_FR",
    "ContentModeratorService",
    "ModerationCategory",
    "ModerationModelFn",
    "ModerationResult",
    "ModerationSource",
    "ModerationTarget",
    "safe_moderation_refusal",
]
