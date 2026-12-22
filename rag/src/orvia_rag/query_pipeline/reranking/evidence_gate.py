"""Post-rerank no-evidence gate refusing ungrounded queries before generation (#248)."""

from __future__ import annotations

import time
from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Literal

from orvia_rag.contracts import (
    SUPPORTED_CONTRACT_VERSION,
    RagAnswerResponse,
    RagRequestMetricsPayload,
    RagTracePayload,
)
from orvia_rag.core.config import RagSettings
from orvia_rag.query_pipeline.request_receiver.models import PreparedQueryContext
from orvia_rag.query_pipeline.reranking.reranker import RerankPipelineResult
from orvia_rag.query_pipeline.retrieval.models import RetrievedChunkCandidate
from orvia_rag.support.observability import get_logger, get_request_id

_logger = get_logger("orvia_rag.query.evidence_gate")

EvidenceScoreMode = Literal["rerank", "dense_fallback", "fused_fallback", "disabled"]

_REASON_TEXT_FR: dict[str, str] = {
    "no_candidates": "aucun passage pertinent n'a été trouvé dans les documents autorisés",
    "top_score_below_threshold": (
        "les passages retrouvés ne présentent pas un niveau de pertinence suffisant"
    ),
    "insufficient_supporting_passages": (
        "trop peu de passages fiables confirment cette information"
    ),
}

_REASON_TEXT_EN: dict[str, str] = {
    "no_candidates": "no relevant passage was found in the authorized documents",
    "top_score_below_threshold": "the retrieved passages did not reach sufficient relevance",
    "insufficient_supporting_passages": "too few supporting passages met the evidence threshold",
}


@dataclass(slots=True, frozen=True)
class EvidenceGateDecision:
    """Result of evaluating post-rerank passage relevance against calibrated thresholds (#248)."""

    has_sufficient_evidence: bool
    reason: str
    score_mode: EvidenceScoreMode
    top_score: float
    top_threshold_used: float
    passage_threshold_used: float
    qualifying_passages: tuple[RetrievedChunkCandidate, ...]
    qualifying_count: int
    required_count: int
    elapsed_ms: float


@dataclass(slots=True, frozen=True)
class CalibrationSummary:
    """Threshold calibration metrics over positive and unanswerable score sets (#248)."""

    top_threshold: float
    passage_threshold: float
    positive_recall: float
    negative_refusal_rate: float
    f1_score: float


def _candidate_score_for_mode(
    candidate: RetrievedChunkCandidate,
    mode: EvidenceScoreMode,
) -> float:
    if mode == "rerank":
        return float(candidate.rerank_score or 0.0)
    if mode == "dense_fallback":
        return float(
            candidate.dense_score if candidate.dense_score is not None else candidate.score
        )
    if mode == "fused_fallback":
        return float(
            candidate.fused_score if candidate.fused_score is not None else candidate.score
        )
    return float(candidate.score)


def _infer_score_mode(
    candidates: Sequence[RetrievedChunkCandidate],
    rerank_result: RerankPipelineResult | None,
) -> EvidenceScoreMode:
    if not candidates:
        fallback = rerank_result is not None and rerank_result.fallback_used
        return "dense_fallback" if fallback else "rerank"
    has_rerank_scores = any(c.rerank_score is not None for c in candidates)
    rerank_scores_valid = (
        rerank_result is None
        or not rerank_result.fallback_used
        or rerank_result.fallback_reason == "provider_fallback"
    )
    if has_rerank_scores and rerank_scores_valid:
        return "rerank"
    if any(c.dense_score is not None for c in candidates):
        return "dense_fallback"
    return "fused_fallback"


def calibrate_evidence_thresholds(
    positive_top_scores: Sequence[float],
    negative_top_scores: Sequence[float],
    *,
    candidate_steps: int = 40,
) -> CalibrationSummary:
    """Sweep thresholds in [0, 1] maximizing refusal of negatives without dropping positives."""
    if not positive_top_scores or not negative_top_scores:
        return CalibrationSummary(
            top_threshold=0.35,
            passage_threshold=0.20,
            positive_recall=1.0,
            negative_refusal_rate=1.0,
            f1_score=1.0,
        )

    best: CalibrationSummary | None = None
    steps = max(5, int(candidate_steps))
    for i in range(1, steps):
        thresh = round(i / steps, 4)
        tp = sum(1 for s in positive_top_scores if s >= thresh)
        tn = sum(1 for s in negative_top_scores if s < thresh)
        fn = len(positive_top_scores) - tp
        fp = len(negative_top_scores) - tn

        pos_recall = tp / len(positive_top_scores)
        neg_refusal = tn / len(negative_top_scores)
        denom = (2 * tp) + fp + fn
        f1 = (2 * tp / denom) if denom > 0 else 0.0

        cand = CalibrationSummary(
            top_threshold=thresh,
            passage_threshold=round(max(0.05, thresh * 0.6), 4),
            positive_recall=round(pos_recall, 4),
            negative_refusal_rate=round(neg_refusal, 4),
            f1_score=round(f1, 4),
        )
        if best is None or (
            cand.f1_score,
            cand.negative_refusal_rate,
            cand.positive_recall,
            -cand.top_threshold,
        ) > (
            best.f1_score,
            best.negative_refusal_rate,
            best.positive_recall,
            -best.top_threshold,
        ):
            best = cand

    assert best is not None
    return best


def build_insufficient_evidence_answer(
    context: PreparedQueryContext,
    *,
    decision: EvidenceGateDecision,
    retrieved_candidates: Sequence[RetrievedChunkCandidate] = (),
    retrieval_ms: float = 0.0,
    rerank_ms: float = 0.0,
) -> RagAnswerResponse:
    """Build a strict zero-citation refusal answer without invoking generation (#248)."""
    now = datetime.now(tz=UTC)
    req = context.request
    col = context.collection
    if req.language == "en":
        reason_detail = _REASON_TEXT_EN.get(
            decision.reason,
            "the available documents did not contain enough supporting evidence",
        )
        content = (
            "I do not have enough verified evidence in the authorized documents to answer "
            f"this question ({reason_detail})."
        )
    else:
        reason_detail = _REASON_TEXT_FR.get(
            decision.reason,
            "les documents autorisés ne contiennent pas assez d'éléments vérifiés",
        )
        content = (
            "Je ne dispose pas de suffisamment d'éléments vérifiés dans les documents autorisés "
            f"pour répondre à cette question ({reason_detail})."
        )

    total_ms = context.timer.total_ms()
    trace_payload = (
        RagTracePayload(
            config_version=col.config_version if col else None,
            collection=col.collection_name if col else None,
            retrieved_chunk_ids=[c.chunk_id for c in retrieved_candidates],
            reranked_chunk_ids=[
                c.chunk_id for c in retrieved_candidates if c.rerank_score is not None
            ],
            final_context_tokens=0,
            stage_timings_ms=dict(context.timer.stage_timings_ms),
        )
        if req.trace
        else None
    )
    passages = [c.to_retrieved_passage_record() for c in retrieved_candidates]
    return RagAnswerResponse(
        contract_version=SUPPORTED_CONTRACT_VERSION,
        request_id=context.request_id,
        id=req.message_id,
        conversation_id=req.conversation_id,
        role="assistant",
        content=content,
        model_used="policy-no-evidence",
        parameters={
            "insufficientEvidenceReason": decision.reason,
            "evidenceScoreMode": decision.score_mode,
            "evidenceTopScore": round(decision.top_score, 6),
            "evidenceThreshold": round(decision.top_threshold_used, 6),
            "qualifyingPassages": decision.qualifying_count,
        },
        status="done",
        not_enough_evidence=True,
        citations=[],
        retrieved_passages=passages,
        metrics=RagRequestMetricsPayload(
            model_used="policy-no-evidence",
            latency_total_ms=total_ms,
            retrieval_ms=round(max(0.0, retrieval_ms), 2),
            rerank_ms=round(max(0.0, rerank_ms), 2),
            generation_ms=0.0,
            tokens_in=0,
            tokens_out=0,
            cost=0.0,
            chunks_retrieved=len(retrieved_candidates),
            chunks_used=0,
            citations_valid=0,
            citations_invalid=0,
            insufficient_evidence=True,
            status="success",
        ),
        trace=trace_payload,
        created_at=now,
        updated_at=now,
    )


class EvidenceGateService:
    """Evaluates reranked candidates and skips generation on low evidence (#248)."""

    def __init__(
        self,
        *,
        enabled: bool = True,
        min_top_rerank_score: float = 0.35,
        min_passage_rerank_score: float = 0.20,
        min_passages: int = 1,
        min_top_dense_score: float = 0.35,
        min_passage_dense_score: float = 0.25,
        min_top_fused_score: float = 0.004,
    ) -> None:
        self._enabled = enabled
        self._min_top_rerank_score = float(min_top_rerank_score)
        self._min_passage_rerank_score = float(min_passage_rerank_score)
        self._min_passages = max(1, int(min_passages))
        self._min_top_dense_score = float(min_top_dense_score)
        self._min_passage_dense_score = float(min_passage_dense_score)
        self._min_top_fused_score = float(min_top_fused_score)

    @classmethod
    def from_settings(cls, settings: RagSettings) -> EvidenceGateService:
        """Build EvidenceGateService from RagSettings."""
        return cls(
            enabled=settings.evidence_gate_enabled,
            min_top_rerank_score=settings.evidence_min_top_rerank_score,
            min_passage_rerank_score=settings.evidence_min_passage_rerank_score,
            min_passages=settings.evidence_min_passages,
            min_top_dense_score=settings.evidence_min_top_dense_score,
            min_passage_dense_score=settings.evidence_min_passage_dense_score,
            min_top_fused_score=settings.evidence_min_top_fused_score,
        )

    def _thresholds_for_mode(self, mode: EvidenceScoreMode) -> tuple[float, float]:
        if mode == "rerank":
            return self._min_top_rerank_score, self._min_passage_rerank_score
        if mode == "dense_fallback":
            return self._min_top_dense_score, self._min_passage_dense_score
        if mode == "fused_fallback":
            return self._min_top_fused_score, self._min_top_fused_score * 0.75
        return 0.0, 0.0

    def evaluate(
        self,
        candidates: Sequence[RetrievedChunkCandidate],
        *,
        rerank_result: RerankPipelineResult | None = None,
        request_id: str | None = None,
    ) -> EvidenceGateDecision:
        """Decide whether retrieved passages justify generation or trigger early refusal."""
        started = time.perf_counter()
        resolved_req = request_id or get_request_id()
        cand_tuple = tuple(candidates)

        if not self._enabled:
            elapsed = round((time.perf_counter() - started) * 1000.0, 2)
            return EvidenceGateDecision(
                has_sufficient_evidence=bool(cand_tuple),
                reason="gate_disabled" if cand_tuple else "no_candidates",
                score_mode="disabled",
                top_score=(
                    _candidate_score_for_mode(cand_tuple[0], "disabled") if cand_tuple else 0.0
                ),
                top_threshold_used=0.0,
                passage_threshold_used=0.0,
                qualifying_passages=cand_tuple,
                qualifying_count=len(cand_tuple),
                required_count=self._min_passages,
                elapsed_ms=elapsed,
            )

        mode = _infer_score_mode(cand_tuple, rerank_result)
        top_thresh, passage_thresh = self._thresholds_for_mode(mode)

        if not cand_tuple:
            elapsed = round((time.perf_counter() - started) * 1000.0, 2)
            _logger.info(
                "Evidence gate refused query: no retrieved candidates",
                extra={
                    "request_id": resolved_req,
                    "stage": "evidence_gate",
                    "result": "insufficient_evidence",
                    "reason": "no_candidates",
                    "score_mode": mode,
                    "top_score": 0.0,
                    "top_threshold": top_thresh,
                    "qualifying_count": 0,
                    "duration_ms": elapsed,
                },
            )
            return EvidenceGateDecision(
                has_sufficient_evidence=False,
                reason="no_candidates",
                score_mode=mode,
                top_score=0.0,
                top_threshold_used=top_thresh,
                passage_threshold_used=passage_thresh,
                qualifying_passages=(),
                qualifying_count=0,
                required_count=self._min_passages,
                elapsed_ms=elapsed,
            )

        scored = [(_candidate_score_for_mode(cand, mode), cand) for cand in cand_tuple]
        top_score = max(score for score, _ in scored)
        qualifying = tuple(cand for score, cand in scored if score >= passage_thresh)

        if top_score < top_thresh:
            reason = "top_score_below_threshold"
            sufficient = False
        elif len(qualifying) < self._min_passages:
            reason = "insufficient_supporting_passages"
            sufficient = False
        else:
            reason = "sufficient_evidence"
            sufficient = True

        elapsed = round((time.perf_counter() - started) * 1000.0, 2)
        _logger.info(
            "Evaluated post-rerank evidence gate",
            extra={
                "request_id": resolved_req,
                "stage": "evidence_gate",
                "result": "ok" if sufficient else "insufficient_evidence",
                "reason": reason,
                "score_mode": mode,
                "top_score": round(top_score, 6),
                "top_threshold": top_thresh,
                "passage_threshold": passage_thresh,
                "qualifying_count": len(qualifying),
                "required_count": self._min_passages,
                "duration_ms": elapsed,
            },
        )
        return EvidenceGateDecision(
            has_sufficient_evidence=sufficient,
            reason=reason,
            score_mode=mode,
            top_score=top_score,
            top_threshold_used=top_thresh,
            passage_threshold_used=passage_thresh,
            qualifying_passages=qualifying if sufficient else (),
            qualifying_count=len(qualifying),
            required_count=self._min_passages,
            elapsed_ms=elapsed,
        )

    async def gate_or_generate(
        self,
        context: PreparedQueryContext,
        *,
        candidates: Sequence[RetrievedChunkCandidate],
        rerank_result: RerankPipelineResult | None = None,
        retrieval_ms: float = 0.0,
        rerank_ms: float = 0.0,
        generate_fn: Callable[
            [Sequence[RetrievedChunkCandidate], EvidenceGateDecision],
            Awaitable[RagAnswerResponse],
        ],
    ) -> RagAnswerResponse:
        """Invoke generate_fn ONLY when evidence is sufficient; otherwise return refusal."""
        with context.timer.measure("evidence_gate"):
            decision = self.evaluate(
                candidates,
                rerank_result=rerank_result,
                request_id=context.request_id,
            )
        if not decision.has_sufficient_evidence:
            return build_insufficient_evidence_answer(
                context,
                decision=decision,
                retrieved_candidates=candidates,
                retrieval_ms=retrieval_ms,
                rerank_ms=rerank_ms,
            )
        return await generate_fn(decision.qualifying_passages, decision)
