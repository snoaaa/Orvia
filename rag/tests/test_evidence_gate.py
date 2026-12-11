"""Tests for the post-rerank no-evidence gate (#248)."""

from __future__ import annotations

import logging
from datetime import UTC, datetime
from typing import Literal
from uuid import uuid4

import pytest
from pydantic import SecretStr

from orvia_rag.contracts import (
    SUPPORTED_CONTRACT_VERSION,
    AccessFilter,
    CitationZone,
    MessageCitation,
    RagAnswerResponse,
    RagQueryRequest,
    RagRequestMetricsPayload,
)
from orvia_rag.core.config import RagSettings
from orvia_rag.eval import load_sample_corpus
from orvia_rag.model_providers.base import ProviderEntry
from orvia_rag.model_providers.config import ModelRoleChainConfig, ModelTargetConfig
from orvia_rag.model_providers.generation import FakeGenerationProvider
from orvia_rag.model_providers.reranker import FakeRerankerProvider, FallbackRerankerClient
from orvia_rag.model_providers.types import GenerationMessage, GenerationRequest
from orvia_rag.query_pipeline.request_receiver.models import (
    PreparedQueryContext,
    QueryTimer,
    ResolvedCollection,
    hash_access_filter,
)
from orvia_rag.query_pipeline.reranking import (
    CrossEncoderRerankerService,
    EvidenceGateDecision,
    EvidenceGateService,
    RerankPipelineResult,
    calibrate_evidence_thresholds,
)
from orvia_rag.query_pipeline.retrieval.models import RetrievedChunkCandidate
from orvia_rag.support.observability import JsonLogFormatter, bind_request_id


def _make_context(
    *,
    question: str,
    language: str = "fr",
    trace: bool = True,
    request_id: str = "req-evidence-248",
) -> PreparedQueryContext:
    lang: Literal["fr", "en"] = "en" if language == "en" else "fr"
    af = AccessFilter(user_id=str(uuid4()), school_ids=[str(uuid4())])
    req = RagQueryRequest(
        request_id=request_id,
        conversation_id=str(uuid4()),
        message_id=str(uuid4()),
        question=question,
        space_ids=[str(uuid4())],
        language=lang,
        access_filter=af,
        trace=trace,
    )
    return PreparedQueryContext(
        request_id=request_id,
        request=req,
        access_filter_sha256=hash_access_filter(af, req.space_ids),
        has_access=True,
        empty_access_reason=None,
        collection=ResolvedCollection(
            collection_name="orvia_chunks_v1",
            collection_names=("orvia_chunks_v1",),
            config_version="v1",
            embedding_model="BAAI/bge-m3",
            embedding_model_version="v1",
            embedding_dimension=1024,
        ),
        timer=QueryTimer(),
    )


def _cand(
    chunk_id: str,
    text: str,
    *,
    rerank_score: float | None = None,
    dense_score: float | None = None,
    fused_score: float | None = 0.015,
    doc_id: str | None = None,
) -> RetrievedChunkCandidate:
    score = (
        rerank_score
        if rerank_score is not None
        else (dense_score if dense_score is not None else (fused_score or 0.0))
    )
    return RetrievedChunkCandidate(
        chunk_id=chunk_id,
        score=score,
        document_id=doc_id or str(uuid4()),
        version_id=str(uuid4()),
        document_name="doc.pdf",
        version_number=1,
        school_id=str(uuid4()),
        space_id=str(uuid4()),
        language="fr",
        page_number=1,
        page_or_image_id="page-1",
        pages=(1,),
        page_or_image_ids=("page-1",),
        block_ids=("b-1-1",),
        section_title="Section",
        is_table=False,
        chunk_index=0,
        zone=CitationZone(x=0.1, y=0.1, width=0.8, height=0.1),
        text=text,
        dense_score=dense_score,
        fused_score=fused_score,
        rerank_score=rerank_score,
    )


@pytest.mark.asyncio
async def test_gate_refuses_low_evidence_without_calling_llm() -> None:
    gate = EvidenceGateService(
        min_top_rerank_score=0.40,
        min_passage_rerank_score=0.25,
        min_passages=2,
    )
    gen_target = ModelTargetConfig(
        provider="fake",
        deployment_type="remote",
        model_name="deepseek-chat",
    )
    fake_gen = FakeGenerationProvider(gen_target)

    async def _generate(
        cands: object,
        decision: EvidenceGateDecision,
    ) -> RagAnswerResponse:
        await fake_gen.generate(
            GenerationRequest(messages=[GenerationMessage(role="user", content="answer")])
        )
        raise AssertionError("generate_fn must not be called when evidence is insufficient")

    gate_logger = logging.getLogger("orvia_rag.query.evidence_gate")
    gate_logger.setLevel(logging.INFO)
    records: list[logging.LogRecord] = []

    class _CaptureHandler(logging.Handler):
        def emit(self, record: logging.LogRecord) -> None:
            records.append(record)

    handler = _CaptureHandler()
    gate_logger.addHandler(handler)
    try:
        with bind_request_id("req-gate-248"):
            # 1. No candidates (FR)
            ctx_empty = _make_context(
                question="Quel est le code secret Wi-Fi inconnu ?",
                language="fr",
                request_id="req-gate-248",
            )
            res_empty = await gate.gate_or_generate(ctx_empty, candidates=(), generate_fn=_generate)
            assert res_empty.not_enough_evidence is True
            assert res_empty.citations == []
            assert res_empty.metrics is not None
            assert res_empty.metrics.insufficient_evidence is True
            assert res_empty.metrics.generation_ms == 0.0
            assert res_empty.parameters is not None
            assert res_empty.parameters["insufficientEvidenceReason"] == "no_candidates"
            assert "[1]" not in res_empty.content

            # 2. Top score below threshold (EN)
            ctx_low = _make_context(
                question="What is the salary of the director?",
                language="en",
                request_id="req-gate-248",
            )
            low_cands = [_cand("c-low-1", "Unrelated canteen text", rerank_score=0.18)]
            res_low = await gate.gate_or_generate(
                ctx_low, candidates=low_cands, generate_fn=_generate
            )
            assert res_low.not_enough_evidence is True
            assert res_low.citations == []
            assert res_low.parameters is not None
            assert res_low.parameters["insufficientEvidenceReason"] == "top_score_below_threshold"

            # 3. Top-1 passes top_threshold (0.75) but min_passages=2 is not met (second is 0.12)
            ctx_count = _make_context(question="Multi-passage rule?", language="en")
            one_good = [
                _cand("c-good", "Relevant passage", rerank_score=0.75),
                _cand("c-weak", "Weak distractor", rerank_score=0.12),
            ]
            res_count = await gate.gate_or_generate(
                ctx_count,
                candidates=one_good,
                retrieval_ms=14.5,
                rerank_ms=41.2,
                generate_fn=_generate,
            )
            assert res_count.not_enough_evidence is True
            assert res_count.citations == []
            assert res_count.parameters is not None
            assert (
                res_count.parameters["insufficientEvidenceReason"]
                == "insufficient_supporting_passages"
            )
            assert res_count.metrics is not None
            assert res_count.metrics.retrieval_ms == 14.5
            assert res_count.metrics.rerank_ms == 41.2
            assert res_count.trace is not None
            assert res_count.trace.final_context_tokens == 0
    finally:
        gate_logger.removeHandler(handler)

    assert len(fake_gen.calls) == 0

    formatter = JsonLogFormatter()
    serialized = "\n".join(formatter.format(rec) for rec in records)
    assert records
    assert "Wi-Fi inconnu" not in serialized
    assert "salary" not in serialized
    assert "req-gate-248" in serialized


def test_gate_handles_rerank_fallback_dense_and_fused_modes_accurately() -> None:
    gate = EvidenceGateService(
        min_top_rerank_score=0.35,
        min_passage_rerank_score=0.20,
        min_passages=1,
        min_top_dense_score=0.45,
        min_passage_dense_score=0.30,
        min_top_fused_score=0.005,
    )
    fallback_meta = RerankPipelineResult(
        candidates=(),
        scored_input_count=2,
        fallback_used=True,
        fallback_reason="timeout",
        model_used=None,
        provider_used=None,
        elapsed_ms=3001.0,
    )

    # Strong dense similarity survives rerank timeout without false refusal
    good_dense = [_cand("d-1", "Le règlement fixe le délai à 15 jours.", dense_score=0.78)]
    dec_ok = gate.evaluate(good_dense, rerank_result=fallback_meta)
    assert dec_ok.has_sufficient_evidence is True
    assert dec_ok.score_mode == "dense_fallback"
    assert len(dec_ok.qualifying_passages) == 1

    # Low dense similarity is refused cleanly even on fallback
    weak_dense = [_cand("d-2", "Menu de la cantine", dense_score=0.22)]
    dec_no = gate.evaluate(weak_dense, rerank_result=fallback_meta)
    assert dec_no.has_sufficient_evidence is False
    assert dec_no.score_mode == "dense_fallback"

    # Sparse-only fused fallback mode
    sparse_only = [_cand("s-1", "Code EXACT-99", dense_score=None, fused_score=0.008)]
    dec_fused = gate.evaluate(sparse_only, rerank_result=fallback_meta)
    assert dec_fused.has_sufficient_evidence is True
    assert dec_fused.score_mode == "fused_fallback"


@pytest.mark.asyncio
async def test_all_18_unanswerable_corpus_questions_refuse_while_positive_questions_pass() -> None:
    bundle = load_sample_corpus()
    assert len(bundle.unanswerable) >= 18

    rerank_target = ModelTargetConfig(
        provider="fake",
        deployment_type="self_hosted",
        model_name="BAAI/bge-reranker-v2-m3",
    )

    # Map each corpus question to its ground-truth expected excerpts so our mock cross-encoder
    # mirrors a real reranker: high logit (+2.0..+3.5) only when the passage actually contains
    # the answering evidence, and realistic distractor logits (-2.2..-1.0 -> sigmoid < 0.27)
    # even when unanswerable questions share topic nouns (e.g. SPL-210) with a distractor doc.
    expected_excerpts_by_q: dict[str, tuple[str, ...]] = {
        q.question: tuple(c.expected_excerpt.lower() for c in q.expected_citations)
        for q in bundle.questions
    }

    def _corpus_cross_encoder(query: str, doc: str) -> float:
        q_tokens = {w.lower().strip("?.,'\"") for w in query.split() if len(w) > 3}
        d_lower = doc.lower()
        overlap = sum(1 for tok in q_tokens if tok in d_lower) / max(1, len(q_tokens))
        excerpts = expected_excerpts_by_q.get(query, ())
        if excerpts and any(exc in d_lower for exc in excerpts):
            return 2.0 + 1.5 * overlap
        return -2.2 + 1.1 * overlap

    fake_reranker = FakeRerankerProvider(rerank_target, scorer=_corpus_cross_encoder)
    rerank_client = FallbackRerankerClient(
        ModelRoleChainConfig(role="reranker", primary=rerank_target),
        [ProviderEntry(target=rerank_target, provider=fake_reranker)],
    )
    settings = RagSettings(
        app_env="test",
        service_token=SecretStr("test-token-248"),
        backend_callback_token=SecretStr("test-cb-248"),
    )
    rerank_svc = CrossEncoderRerankerService.from_settings(settings, reranker_client=rerank_client)
    gate = EvidenceGateService.from_settings(settings)

    gen_target = ModelTargetConfig(
        provider="fake",
        deployment_type="remote",
        model_name="deepseek-chat",
    )
    fake_gen = FakeGenerationProvider(gen_target)

    docs_by_id = {d.document_id: d for d in bundle.documents}
    neg_scores: list[float] = []
    pos_scores: list[float] = []

    # Verify every negative / absent question from unanswerable.json skips LLM and citations
    for item in bundle.unanswerable:
        distractor_doc = (
            docs_by_id[item.distractor_doc_id]
            if item.distractor_doc_id and item.distractor_doc_id in docs_by_id
            else bundle.documents[0]
        )
        cands = (
            []
            if item.reason_category == "deleted_source"
            else [
                _cand(
                    f"dist-{item.id}-{idx}",
                    p.text[:600],
                    fused_score=0.014,
                    doc_id=distractor_doc.document_id,
                )
                for idx, p in enumerate(distractor_doc.pages[:2])
                if p.text.strip()
            ]
        )
        rerank_res = await rerank_svc.rerank(query=item.question, candidates=cands)
        top_score = rerank_res.candidates[0].rerank_score or 0.0 if rerank_res.candidates else 0.0
        neg_scores.append(top_score)

        ctx = _make_context(question=item.question, language=item.language)

        async def _should_not_run(
            passages: object,
            decision: EvidenceGateDecision,
        ) -> RagAnswerResponse:
            await fake_gen.generate(
                GenerationRequest(messages=[GenerationMessage(role="user", content="fail")])
            )
            raise AssertionError("LLM called on unanswerable question")

        resp = await gate.gate_or_generate(
            ctx,
            candidates=rerank_res.candidates,
            rerank_result=rerank_res,
            generate_fn=_should_not_run,
        )
        assert resp.not_enough_evidence is True
        assert resp.citations == []
        assert "[1]" not in resp.content

    assert len(fake_gen.calls) == 0

    # Verify positive corpus questions pass the gate and invoke generation
    for q in bundle.questions[:5]:
        expected = q.expected_citations[0]
        target_doc = docs_by_id[expected.document_id]
        target_page = next(
            (p for p in target_doc.pages if p.page_or_image_id == expected.page_or_image_id),
            target_doc.pages[0],
        )
        cands = [
            _cand(
                f"pos-{q.id}",
                target_page.text[:800],
                fused_score=0.018,
                doc_id=target_doc.document_id,
            )
        ]
        rerank_res = await rerank_svc.rerank(query=q.question, candidates=cands)
        pos_scores.append(rerank_res.candidates[0].rerank_score or 0.0)

        ctx = _make_context(question=q.question, language=q.language)

        async def _run_gen(
            passages: object,
            decision: EvidenceGateDecision,
            *,
            _ctx: PreparedQueryContext = ctx,
            _doc_id: str = target_doc.document_id,
            _doc_name: str = target_doc.filename,
            _page_id: str = target_page.page_or_image_id,
            _excerpt: str = expected.expected_excerpt,
        ) -> RagAnswerResponse:
            gen_res = await fake_gen.generate(
                GenerationRequest(
                    messages=[GenerationMessage(role="user", content=_ctx.request.question)]
                )
            )
            now = datetime.now(tz=UTC)
            return RagAnswerResponse(
                contract_version=SUPPORTED_CONTRACT_VERSION,
                request_id=_ctx.request_id,
                id=_ctx.request.message_id,
                conversation_id=_ctx.request.conversation_id,
                role="assistant",
                content=f"{gen_res.content} [1]",
                model_used=gen_res.model_used,
                status="done",
                not_enough_evidence=False,
                citations=[
                    MessageCitation(
                        id=str(uuid4()),
                        marker=1,
                        document_id=_doc_id,
                        version_id=str(uuid4()),
                        document_name=_doc_name,
                        version_number=1,
                        page_or_image_id=_page_id,
                        excerpt=_excerpt,
                        available=True,
                    )
                ],
                metrics=RagRequestMetricsPayload(
                    model_used=gen_res.model_used,
                    latency_total_ms=15.0,
                    insufficient_evidence=False,
                ),
                created_at=now,
                updated_at=now,
            )

        resp = await gate.gate_or_generate(
            ctx,
            candidates=rerank_res.candidates,
            rerank_result=rerank_res,
            generate_fn=_run_gen,
        )
        assert resp.not_enough_evidence is False
        assert len(resp.citations) == 1

    assert len(fake_gen.calls) == 5

    calib = calibrate_evidence_thresholds(pos_scores, neg_scores)
    assert calib.positive_recall == 1.0
    assert calib.negative_refusal_rate == 1.0
    assert 0.15 <= calib.top_threshold <= 0.90
