"""Conditional follow-up question rewriter with bilingual heuristics & timeout fallback (#240)."""

from __future__ import annotations

import asyncio
import re
import time
from collections.abc import Sequence

from orvia_rag.contracts import ConversationTurn, RagQueryRequest
from orvia_rag.core.config import RagSettings
from orvia_rag.model_providers.query_rewriter.providers import FallbackQueryRewriterClient
from orvia_rag.model_providers.types import (
    GenerationMessage,
    QueryRewriteRequest,
)
from orvia_rag.query_pipeline.query_preprocessor.models import QueryRewriteOutcome
from orvia_rag.support.observability import (
    get_logger,
    get_request_id,
    redact_credentials,
    text_fingerprint,
)

_logger = get_logger("orvia_rag.query.preprocessor.rewrite")

_WORD_RE = re.compile(r"[^\W_]+", re.UNICODE)

# Ellipsis or continuation starters in French and English.
_CONTINUATION_PREFIX_RE = re.compile(
    r"^\s*(?:"
    r"et\s+pour|et\s+le|et\s+la|et\s+les|et\s+l['\u2019]|et\s+si|et\s+en|et\s+à|et\b|"
    r"ou\s+bien|sinon|puis|ensuite|alors|concernant|à\s+propos|quid\b|qu'en\b|"
    r"and\s+for|and\s+the|and\s+what|and\s+how|and\b|"
    r"what\s+about|how\s+about|what\s+if|regarding|as\s+for|also|then|or\b|but\b|so\b"
    r")",
    re.IGNORECASE | re.UNICODE,
)

# Anaphoric pronouns, demonstratives, and elliptical references (avoiding plain articles le/la/les).
_ANAPHORA_RE = re.compile(
    r"(?:"
    r"\b(?:celui|celle|ceux|celles|ceci|cela|ça|lui|leur|y|là-bas|là|dedans|d'après|"
    r"aussi|également|pareil)\b|"
    r"\b(?:il|elle|ils|elles)\b|"
    r"\b(?:ce|cet|cette|ces)\s+(?:période|cas|règle|tarif|cycle|examen|service|document|"
    r"cours|module|étape|procédure|date|délai|derni(?:er|ère)s?|salle|bâtiment|bourses?)\b|"
    r"\b(?:le|la|les)\s+(?:même|mêmes|suivant|suivante|suivants|suivantes|précédent|"
    r"précédente|premi(?:er|ère)|deuxième|second|seconde|troisième)\b|"
    r"\b(?:it|its|they|them|their|theirs|he|him|his|she|her|hers|there|here|former|"
    r"latter|same|above|previous|first\s+one|second\s+one|other\s+one|that\s+one|this\s+one)\b|"
    r"\b(?:this|that|these|those)\s+(?:period|case|rule|fee|cycle|exam|service|document|"
    r"course|module|step|procedure|date|deadline|room|building|grant|fellowship|policy)\b|"
    r"\.\.\.|…"
    r")",
    re.IGNORECASE | re.UNICODE,
)


def needs_query_rewrite(
    question: str,
    recent_turns: Sequence[ConversationTurn],
    rolling_summary: str | None = None,
    *,
    short_word_threshold: int = 6,
) -> tuple[bool, str]:
    """Decide cheaply whether a question needs contextual rewriting before hitting an LLM (#240)."""
    has_history = bool(recent_turns) or bool(rolling_summary and rolling_summary.strip())
    if not has_history:
        return False, "no_history"

    cleaned = question.strip()
    if not cleaned:
        return False, "empty_question"

    if _CONTINUATION_PREFIX_RE.search(cleaned):
        return True, "continuation_prefix"

    if _ANAPHORA_RE.search(cleaned):
        return True, "anaphoric_reference"

    words = _WORD_RE.findall(cleaned)
    if len(words) <= short_word_threshold:
        return True, "short_follow_up"

    return False, "standalone_question"


class FollowUpQueryRewriter:
    """Rewrites contextual follow-up questions via ModelRouter.query_rewriter (#240)."""

    def __init__(
        self,
        rewriter_client: FallbackQueryRewriterClient | None,
        *,
        enabled: bool = True,
        timeout_seconds: float = 2.5,
        short_word_threshold: int = 6,
        max_recent_turns: int = 8,
    ) -> None:
        self._client = rewriter_client
        self._enabled = enabled
        self._timeout_seconds = max(0.1, float(timeout_seconds))
        self._short_word_threshold = max(1, int(short_word_threshold))
        self._max_recent_turns = max(1, int(max_recent_turns))

    @classmethod
    def from_settings(
        cls,
        settings: RagSettings,
        *,
        rewriter_client: FallbackQueryRewriterClient | None,
    ) -> FollowUpQueryRewriter:
        """Instantiate FollowUpQueryRewriter from RagSettings."""
        return cls(
            rewriter_client,
            enabled=settings.query_rewrite_enabled,
            timeout_seconds=settings.query_rewrite_timeout_seconds,
            short_word_threshold=settings.query_rewrite_short_word_threshold,
            max_recent_turns=settings.memory_recent_turns_max,
        )

    def _build_history(
        self,
        request: RagQueryRequest,
        *,
        turns: Sequence[ConversationTurn] | None = None,
    ) -> tuple[GenerationMessage, ...]:
        messages: list[GenerationMessage] = []
        if request.rolling_summary and request.rolling_summary.strip():
            messages.append(
                GenerationMessage(
                    role="system",
                    content=f"Earlier conversation summary: {request.rolling_summary.strip()}",
                )
            )
        selected_turns = (
            turns if turns is not None else request.recent_turns[-self._max_recent_turns :]
        )
        for turn in selected_turns:
            messages.append(GenerationMessage(role=turn.role, content=turn.content))
        return tuple(messages)

    async def rewrite(self, request: RagQueryRequest) -> QueryRewriteOutcome:
        """Conditionally rewrite follow-ups; skip standalone queries and fail open on error."""
        started = time.perf_counter()
        orig = request.question.strip()
        orig_sha, orig_len = text_fingerprint(orig)

        if not self._enabled:
            return QueryRewriteOutcome(
                original_question=orig,
                rewritten_query=orig,
                language=request.language,
                was_rewritten=False,
                skipped_reason="disabled",
                latency_ms=0.0,
            )

        bounded_turns = request.recent_turns[-self._max_recent_turns :]
        should_rewrite, trigger_reason = needs_query_rewrite(
            orig,
            bounded_turns,
            request.rolling_summary,
            short_word_threshold=self._short_word_threshold,
        )
        if not should_rewrite:
            return QueryRewriteOutcome(
                original_question=orig,
                rewritten_query=orig,
                language=request.language,
                was_rewritten=False,
                skipped_reason=trigger_reason,
                latency_ms=round((time.perf_counter() - started) * 1000.0, 2),
            )

        if self._client is None:
            return QueryRewriteOutcome(
                original_question=orig,
                rewritten_query=orig,
                language=request.language,
                was_rewritten=False,
                skipped_reason="rewriter_unconfigured",
                latency_ms=round((time.perf_counter() - started) * 1000.0, 2),
            )

        rewrite_req = QueryRewriteRequest(
            question=orig,
            history=self._build_history(request, turns=bounded_turns),
            preferred_language=request.language,
            max_expanded_queries=1,
        )
        try:
            res = await asyncio.wait_for(
                self._client.rewrite(rewrite_req),
                timeout=self._timeout_seconds,
            )
        except TimeoutError:
            elapsed = round((time.perf_counter() - started) * 1000.0, 2)
            _logger.warning(
                "Query rewrite timed out; continuing with original question",
                extra={
                    "request_id": get_request_id() or request.request_id,
                    "stage": "query_rewrite",
                    "result": "fallback",
                    "reason": "timeout",
                    "trigger": trigger_reason,
                    "question_sha256": orig_sha,
                    "question_length": orig_len,
                    "duration_ms": elapsed,
                },
            )
            return QueryRewriteOutcome(
                original_question=orig,
                rewritten_query=orig,
                language=request.language,
                was_rewritten=False,
                fallback_used=True,
                fallback_reason="timeout",
                latency_ms=elapsed,
            )
        except Exception as exc:
            elapsed = round((time.perf_counter() - started) * 1000.0, 2)
            _logger.warning(
                "Query rewrite failed (%s); continuing with original question",
                redact_credentials(type(exc).__name__),
                extra={
                    "request_id": get_request_id() or request.request_id,
                    "stage": "query_rewrite",
                    "result": "fallback",
                    "reason": "provider_error",
                    "trigger": trigger_reason,
                    "question_sha256": orig_sha,
                    "question_length": orig_len,
                    "duration_ms": elapsed,
                },
            )
            return QueryRewriteOutcome(
                original_question=orig,
                rewritten_query=orig,
                language=request.language,
                was_rewritten=False,
                fallback_used=True,
                fallback_reason=redact_credentials(type(exc).__name__),
                latency_ms=elapsed,
            )

        rewritten = res.standalone_query.strip() or orig
        rewritten_sha, rewritten_len = text_fingerprint(rewritten)
        elapsed = round((time.perf_counter() - started) * 1000.0, 2)
        changed = rewritten.casefold() != orig.casefold()

        _logger.info(
            "Completed follow-up query rewrite",
            extra={
                "request_id": get_request_id() or request.request_id,
                "stage": "query_rewrite",
                "result": "ok",
                "trigger": trigger_reason,
                "query_rewritten": changed,
                "provider_used": res.provider_used,
                "model_used": res.model_used,
                "tokens_in": res.usage.tokens_in,
                "tokens_out": res.usage.tokens_out,
                "question_sha256": orig_sha,
                "question_length": orig_len,
                "rewritten_query_sha256": rewritten_sha,
                "rewritten_query_length": rewritten_len,
                "duration_ms": elapsed,
            },
        )
        return QueryRewriteOutcome(
            original_question=orig,
            rewritten_query=rewritten,
            language=request.language,
            was_rewritten=changed,
            provider_used=res.provider_used,
            model_used=res.model_used,
            tokens_in=res.usage.tokens_in,
            tokens_out=res.usage.tokens_out,
            cost_usd=res.usage.cost_usd,
            latency_ms=elapsed,
        )
