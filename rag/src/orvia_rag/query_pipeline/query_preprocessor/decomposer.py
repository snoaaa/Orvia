"""Multi-part question detection, decomposition, and parallel candidate merging (#242)."""

from __future__ import annotations

import asyncio
import re
import time
from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass
from typing import Any

from orvia_rag.contracts import LanguageCode, RagQueryRequest
from orvia_rag.core.config import RagSettings
from orvia_rag.model_providers.query_rewriter.providers import FallbackQueryRewriterClient
from orvia_rag.model_providers.types import QueryRewriteRequest
from orvia_rag.query_pipeline.query_preprocessor.models import (
    DecompositionMethod,
    QueryDecompositionOutcome,
)
from orvia_rag.support.observability import (
    get_logger,
    get_request_id,
    redact_credentials,
    text_fingerprint,
)

_logger = get_logger("orvia_rag.query.preprocessor.decompose")

_WORD_RE = re.compile(r"[^\W_]+", re.UNICODE)

# Conjunction followed by an optional preposition and explicit interrogative word in FR or EN.
_COMPOUND_INTERROGATIVE_RE = re.compile(
    r"\s+(?:et|puis|ainsi\s+que|and|then|also)\s+"
    r"(?=(?:(?:à|de|en|pour|par|sur|at|in|for|by|on)\s+)?"
    r"(?:quel|quels|quelle|quelles|comment|quand|o[uù]|combien|pourquoi|qui|que|"
    r"est-ce|peut-on|what|when|where|how|why|who|which|can|does|do|is|are|must|should)\b)",
    re.IGNORECASE | re.UNICODE,
)

# Two-part coordinator splitting distinct clauses containing verbs or long topics.
_SEMI_SPLIT_RE = re.compile(r"\s*[;\n]+\s*")
_MULTI_QUESTION_MARK_RE = re.compile(r"\?\s+(?=\S)")

# Shared-stem topic lists: e.g. "Comment se déroulent X, Y et Z ?" or "rules for A and B?"
_STEM_LIST_RE = re.compile(
    r"^(?P<stem>(?:comment\s+(?:se\s+d[ée]roulent?|sont|fonctionnent?)|"
    r"quelles?\s+(?:sont\s+les\s+r[èe]gles|r[èe]gles\s+s'appliquent|"
    r"sont\s+les\s+conditions|proc[ée]dures?)|"
    r"que\s+pr[ée]voit\s+.+?\s+sur|"
    r"explain\s+(?:the\s+)?|what\s+(?:rules|steps|conditions)\s+(?:apply|govern)\s+(?:to|for)?|"
    r"how\s+do\s+.+?\s+differ\s+between)"
    r"[^,?;]{0,80}?)"
    r"(?P<items>.+?)[?!.]?\s*$",
    re.IGNORECASE | re.UNICODE,
)

_CONJ_PAIR_RE = re.compile(r"\s+(?:et|and)\s+", re.IGNORECASE | re.UNICODE)
_COMMA_CONJ_RE = re.compile(r"\s*,\s*|\s+(?:et|and)\s+", re.IGNORECASE | re.UNICODE)


def _strip_trailing_punct(text: str) -> str:
    return text.strip().rstrip("?.!;,").strip()


def _ensure_question_punct(text: str, *, original_had_qmark: bool) -> str:
    cleaned = text.strip()
    if not cleaned:
        return cleaned
    if cleaned.endswith(("?", "!", ".")):
        return cleaned
    return f"{cleaned} ?" if original_had_qmark else f"{cleaned}."


def needs_decomposition(query: str) -> tuple[bool, str]:
    """Return (True, reason) only for genuinely multi-part questions (#242)."""
    cleaned = query.strip()
    if len(_WORD_RE.findall(cleaned)) < 6:
        return False, "too_short"

    if _MULTI_QUESTION_MARK_RE.search(cleaned):
        parts = [p.strip() for p in re.split(r"\?\s*", cleaned) if len(_WORD_RE.findall(p)) >= 3]
        if len(parts) >= 2:
            return True, "multiple_questions"

    if _COMPOUND_INTERROGATIVE_RE.search(cleaned):
        return True, "compound_interrogatives"

    semi_parts = [p.strip() for p in _SEMI_SPLIT_RE.split(cleaned) if p.strip()]
    if len(semi_parts) >= 2 and all(len(_WORD_RE.findall(p)) >= 3 for p in semi_parts):
        return True, "semicolon_clauses"

    stem_match = _STEM_LIST_RE.match(cleaned)
    if stem_match and "," in stem_match.group("items"):
        items_raw = stem_match.group("items")
        pieces = [p.strip() for p in _COMMA_CONJ_RE.split(items_raw) if p.strip()]
        substantial = [p for p in pieces if len(_WORD_RE.findall(p)) >= 2]
        if len(pieces) >= 3 and len(substantial) >= 2:
            return True, "multi_topic_enumeration"

    return False, "simple_question"


def split_compound_question(
    query: str,
    *,
    max_sub_questions: int = 3,
) -> tuple[str, ...]:
    """Deterministically split a multi-part question into self-contained sub-questions (#242)."""
    cleaned = query.strip()
    had_qmark = cleaned.endswith("?")

    if _MULTI_QUESTION_MARK_RE.search(cleaned):
        raw_parts = [p.strip() for p in re.split(r"\?\s*", cleaned) if p.strip()]
        parts = [f"{_strip_trailing_punct(p)} ?" for p in raw_parts if _WORD_RE.findall(p)]
        if len(parts) >= 2:
            return tuple(dict.fromkeys(parts))[:max_sub_questions]

    if _COMPOUND_INTERROGATIVE_RE.search(cleaned):
        raw_parts = _COMPOUND_INTERROGATIVE_RE.split(cleaned)
        parts = [
            _ensure_question_punct(_strip_trailing_punct(p), original_had_qmark=had_qmark)
            for p in raw_parts
            if len(_WORD_RE.findall(p)) >= 3
        ]
        if len(parts) >= 2:
            return tuple(dict.fromkeys(parts))[:max_sub_questions]

    semi_parts = [p.strip() for p in _SEMI_SPLIT_RE.split(cleaned) if p.strip()]
    if len(semi_parts) >= 2:
        parts = [
            _ensure_question_punct(_strip_trailing_punct(p), original_had_qmark=had_qmark)
            for p in semi_parts
            if len(_WORD_RE.findall(p)) >= 3
        ]
        if len(parts) >= 2:
            return tuple(dict.fromkeys(parts))[:max_sub_questions]

    stem_match = _STEM_LIST_RE.match(cleaned)
    if stem_match:
        stem = stem_match.group("stem").strip()
        items_raw = stem_match.group("items").strip()
        pieces = [p.strip() for p in _COMMA_CONJ_RE.split(items_raw) if p.strip()]
        if len(pieces) >= 2:
            rebuilt = [
                _ensure_question_punct(
                    f"{stem} {_strip_trailing_punct(item)}".strip(),
                    original_had_qmark=had_qmark,
                )
                for item in pieces
            ]
            deduped = tuple(dict.fromkeys(rebuilt))
            if len(deduped) >= 2:
                return deduped[:max_sub_questions]

    return (cleaned,)


class QuestionDecomposer:
    """Detects complex multi-part questions and splits them into bounded sub-questions (#242)."""

    def __init__(
        self,
        *,
        enabled: bool = True,
        max_sub_questions: int = 3,
        use_model: bool = False,
        timeout_seconds: float = 2.5,
        rewriter_client: FallbackQueryRewriterClient | None = None,
    ) -> None:
        self._enabled = enabled
        self._max_sub_questions = max(2, int(max_sub_questions))
        self._use_model = use_model
        self._timeout_seconds = max(0.1, float(timeout_seconds))
        self._rewriter_client = rewriter_client

    @classmethod
    def from_settings(
        cls,
        settings: RagSettings,
        *,
        rewriter_client: FallbackQueryRewriterClient | None = None,
    ) -> QuestionDecomposer:
        """Instantiate QuestionDecomposer from RagSettings."""
        return cls(
            enabled=settings.query_decomposition_enabled,
            max_sub_questions=settings.query_decomposition_max_sub_questions,
            use_model=settings.query_decomposition_use_model,
            timeout_seconds=settings.query_decomposition_timeout_seconds,
            rewriter_client=rewriter_client,
        )

    async def decompose(
        self,
        query: str,
        *,
        request: RagQueryRequest | None = None,
        language: LanguageCode = "fr",
    ) -> QueryDecompositionOutcome:
        """Return 1 sub-question for simple queries or up to max_sub_questions for multi-part."""
        started = time.perf_counter()
        cleaned = query.strip()
        effective_lang = request.language if request is not None else language

        if not self._enabled or not cleaned:
            return QueryDecompositionOutcome(
                original_query=cleaned,
                sub_questions=(cleaned,) if cleaned else (),
                was_decomposed=False,
                trigger_reason="disabled",
                method="none",
                latency_ms=0.0,
            )

        should_split, reason = needs_decomposition(cleaned)
        if not should_split:
            return QueryDecompositionOutcome(
                original_query=cleaned,
                sub_questions=(cleaned,),
                was_decomposed=False,
                trigger_reason=reason,
                method="none",
                latency_ms=round((time.perf_counter() - started) * 1000.0, 2),
            )

        sub_questions: tuple[str, ...] = ()
        method: DecompositionMethod = "heuristic"
        fallback_used = False

        if self._use_model and self._rewriter_client is not None:
            prompt_q = (
                f"Decompose this multi-part question into at most "
                f"{self._max_sub_questions} independent sub-questions: {cleaned}"
            )
            try:
                res = await asyncio.wait_for(
                    self._rewriter_client.rewrite(
                        QueryRewriteRequest(
                            question=prompt_q,
                            preferred_language=effective_lang,
                            max_expanded_queries=self._max_sub_questions,
                        )
                    ),
                    timeout=self._timeout_seconds,
                )
                candidates = tuple(
                    dict.fromkeys(
                        q.strip()
                        for q in res.search_queries
                        if q.strip() and q.strip().casefold() != prompt_q.casefold()
                    )
                )[: self._max_sub_questions]
                if len(candidates) >= 2:
                    sub_questions = candidates
                    method = "model"
            except Exception as exc:
                fallback_used = True
                _logger.warning(
                    "Model question decomposition failed (%s); using deterministic splitter",
                    redact_credentials(type(exc).__name__),
                    extra={
                        "request_id": get_request_id() or (request.request_id if request else None),
                        "stage": "query_decompose",
                        "result": "fallback",
                    },
                )

        if len(sub_questions) < 2:
            sub_questions = split_compound_question(
                cleaned, max_sub_questions=self._max_sub_questions
            )
            if len(sub_questions) < 2:
                sub_questions = (cleaned,)
                method = "none"

        was_decomposed = len(sub_questions) >= 2
        elapsed_ms = round((time.perf_counter() - started) * 1000.0, 2)
        q_sha, q_len = text_fingerprint(cleaned)
        _logger.info(
            "Evaluated question decomposition",
            extra={
                "request_id": get_request_id() or (request.request_id if request else None),
                "stage": "query_decompose",
                "result": "ok",
                "was_decomposed": was_decomposed,
                "trigger": reason,
                "method": method,
                "sub_question_count": len(sub_questions),
                "question_sha256": q_sha,
                "question_length": q_len,
                "duration_ms": elapsed_ms,
            },
        )
        return QueryDecompositionOutcome(
            original_query=cleaned,
            sub_questions=sub_questions,
            was_decomposed=was_decomposed,
            trigger_reason=reason,
            method=method,
            fallback_used=fallback_used,
            latency_ms=elapsed_ms,
        )


@dataclass(slots=True, frozen=True)
class SubQueryCandidateHit:
    """Candidate chunk merged across parallel sub-question retrievals (#242)."""

    chunk_id: str
    score: float
    best_rank: int
    matched_sub_question_indices: tuple[int, ...]
    payload: Mapping[str, Any]


async def retrieve_and_merge_subqueries(
    sub_questions: Sequence[str],
    retrieve_fn: Callable[[str], Awaitable[Sequence[Mapping[str, Any]]]],
    *,
    limit: int = 30,
) -> list[SubQueryCandidateHit]:
    """Run retrieval for each sub-question in parallel and merge round-robin before reranking."""
    cleaned_qs = [q.strip() for q in sub_questions if q.strip()]
    if not cleaned_qs:
        return []

    per_subquery_lists = await asyncio.gather(*(retrieve_fn(q) for q in cleaned_qs))

    # Interleave by rank across sub-questions so every part contributes top candidates
    # before deduplication and reranking, while tracking max score and all matched parts.
    merged_by_id: dict[str, dict[str, Any]] = {}
    ordered_ids: list[str] = []
    max_len = max((len(lst) for lst in per_subquery_lists), default=0)

    for rank in range(max_len):
        for sub_idx, hits in enumerate(per_subquery_lists):
            if rank >= len(hits):
                continue
            item = hits[rank]
            chunk_id = str(item.get("chunk_id") or item.get("id") or "").strip()
            if not chunk_id:
                continue
            score = float(item.get("score", 0.0))
            existing = merged_by_id.get(chunk_id)
            if existing is None:
                merged_by_id[chunk_id] = {
                    "chunk_id": chunk_id,
                    "score": score,
                    "best_rank": rank,
                    "sub_indices": [sub_idx],
                    "payload": item,
                }
                ordered_ids.append(chunk_id)
            else:
                if score > float(existing["score"]):
                    existing["score"] = score
                    existing["payload"] = item
                if rank < int(existing["best_rank"]):
                    existing["best_rank"] = rank
                sub_list: list[int] = existing["sub_indices"]
                if sub_idx not in sub_list:
                    sub_list.append(sub_idx)

    merged: list[SubQueryCandidateHit] = []
    for cid in ordered_ids[:limit]:
        entry = merged_by_id[cid]
        merged.append(
            SubQueryCandidateHit(
                chunk_id=cid,
                score=float(entry["score"]),
                best_rank=int(entry["best_rank"]),
                matched_sub_question_indices=tuple(entry["sub_indices"]),
                payload=entry["payload"],
            )
        )
    return merged
