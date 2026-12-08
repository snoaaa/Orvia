"""Cross-encoder reranking with bounded timeout and fusion-order fallback (#247)."""

from __future__ import annotations

import asyncio
import time
from collections.abc import Sequence
from dataclasses import dataclass

from orvia_rag.core.config import RagSettings
from orvia_rag.model_providers.reranker import FallbackRerankerClient
from orvia_rag.model_providers.types import ModelProviderError, RerankRequest
from orvia_rag.query_pipeline.retrieval.models import RetrievedChunkCandidate
from orvia_rag.support.observability import get_logger, get_request_id

_logger = get_logger("orvia_rag.query.reranking")


@dataclass(slots=True, frozen=True)
class RerankPipelineResult:
    """Output produced by the cross-encoder reranking stage (#247)."""

    candidates: tuple[RetrievedChunkCandidate, ...]
    scored_input_count: int
    fallback_used: bool
    fallback_reason: str | None
    model_used: str | None
    provider_used: str | None
    elapsed_ms: float


def _candidate_rerank_text(candidate: RetrievedChunkCandidate) -> str:
    body = candidate.text.strip()
    if candidate.section_title:
        return f"{candidate.section_title}\n{body}" if body else candidate.section_title
    return body


class CrossEncoderRerankerService:
    """Rescore top fused candidates via ModelRouter.reranker with fail-open fallback (#247)."""

    def __init__(
        self,
        *,
        reranker_client: FallbackRerankerClient | None,
        enabled: bool = True,
        candidate_limit: int = 40,
        default_top_n: int = 8,
        timeout_seconds: float = 3.0,
    ) -> None:
        self._client = reranker_client
        self._enabled = enabled
        self._candidate_limit = max(1, int(candidate_limit))
        self._default_top_n = max(1, int(default_top_n))
        self._timeout_seconds = max(0.1, float(timeout_seconds))

    @classmethod
    def from_settings(
        cls,
        settings: RagSettings,
        *,
        reranker_client: FallbackRerankerClient | None,
    ) -> CrossEncoderRerankerService:
        """Instantiate CrossEncoderRerankerService from RagSettings."""
        return cls(
            reranker_client=reranker_client,
            enabled=settings.rerank_enabled,
            candidate_limit=settings.rerank_candidate_limit,
            default_top_n=settings.rerank_top_n,
            timeout_seconds=settings.rerank_timeout_seconds,
        )

    async def rerank(
        self,
        *,
        query: str,
        candidates: Sequence[RetrievedChunkCandidate],
        candidate_limit: int | None = None,
        top_n: int | None = None,
        request_id: str | None = None,
    ) -> RerankPipelineResult:
        """Rerank top fused candidates and fall back to fusion order on timeout or error."""
        started = time.perf_counter()
        resolved_req = request_id or get_request_id()

        deduped: dict[str, RetrievedChunkCandidate] = {}
        for cand in candidates:
            if cand.chunk_id not in deduped:
                deduped[cand.chunk_id] = cand
        unique = list(deduped.values())
        if not unique:
            return RerankPipelineResult(
                candidates=(),
                scored_input_count=0,
                fallback_used=False,
                fallback_reason=None,
                model_used=None,
                provider_used=None,
                elapsed_ms=0.0,
            )

        effective_top_n = max(
            1,
            min(len(unique), int(top_n if top_n is not None else self._default_top_n)),
        )
        effective_limit = max(
            effective_top_n,
            min(
                len(unique),
                int(candidate_limit if candidate_limit is not None else self._candidate_limit),
            ),
        )
        pool = unique[:effective_limit]

        def _fallback(reason: str) -> RerankPipelineResult:
            elapsed = round((time.perf_counter() - started) * 1000.0, 2)
            _logger.warning(
                "Reranker skipped or failed; preserving fusion order",
                extra={
                    "request_id": resolved_req,
                    "stage": "reranking",
                    "result": "fallback",
                    "fallback_reason": reason,
                    "input_count": len(pool),
                    "output_count": effective_top_n,
                    "duration_ms": elapsed,
                },
            )
            return RerankPipelineResult(
                candidates=tuple(pool[:effective_top_n]),
                scored_input_count=len(pool),
                fallback_used=True,
                fallback_reason=reason,
                model_used=None,
                provider_used=None,
                elapsed_ms=elapsed,
            )

        if not self._enabled:
            return _fallback("disabled")
        if self._client is None:
            return _fallback("unconfigured")
        cleaned_query = query.strip()
        if not cleaned_query:
            return _fallback("empty_query")

        rerank_req = RerankRequest(
            query=cleaned_query,
            documents=tuple(_candidate_rerank_text(c) for c in pool),
            top_n=effective_top_n,
        )
        try:
            response = await asyncio.wait_for(
                self._client.rerank(rerank_req),
                timeout=self._timeout_seconds,
            )
        except TimeoutError:
            return _fallback("timeout")
        except (ModelProviderError, RuntimeError, ValueError):
            return _fallback("provider_error")

        seen_idx: set[int] = set()
        reranked: list[RetrievedChunkCandidate] = []
        for item in response.results:
            if item.index < 0 or item.index >= len(pool) or item.index in seen_idx:
                continue
            seen_idx.add(item.index)
            cand = pool[item.index]
            score_val = float(item.score)
            reranked.append(cand.with_scores(score=score_val, rerank_score=score_val))

        if not reranked:
            return _fallback("invalid_response")

        reranked.sort(
            key=lambda c: (
                -(c.rerank_score if c.rerank_score is not None else -1.0),
                -(c.fused_score if c.fused_score is not None else c.score),
                c.chunk_id,
            )
        )
        selected = tuple(reranked[:effective_top_n])
        elapsed = round((time.perf_counter() - started) * 1000.0, 2)

        _logger.info(
            "Completed cross-encoder reranking",
            extra={
                "request_id": resolved_req,
                "stage": "reranking",
                "result": "ok",
                "model": response.model_used,
                "provider": response.provider_used,
                "provider_fallback_used": response.fallback_used,
                "input_count": len(pool),
                "output_count": len(selected),
                "top_score": round(selected[0].rerank_score or 0.0, 6),
                "duration_ms": elapsed,
            },
        )
        return RerankPipelineResult(
            candidates=selected,
            scored_input_count=len(pool),
            fallback_used=response.fallback_used,
            fallback_reason="provider_fallback" if response.fallback_used else None,
            model_used=response.model_used,
            provider_used=response.provider_used,
            elapsed_ms=elapsed,
        )
