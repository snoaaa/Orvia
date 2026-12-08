"""Tests for cross-encoder reranking and fail-open fusion fallback (#247)."""

from __future__ import annotations

import asyncio
import json
import logging
from typing import Literal
from uuid import uuid4

import httpx
import pytest

from orvia_rag.contracts import CitationZone
from orvia_rag.model_providers.base import ProviderEntry
from orvia_rag.model_providers.config import ModelRoleChainConfig, ModelTargetConfig
from orvia_rag.model_providers.reranker import (
    FakeRerankerProvider,
    FallbackRerankerClient,
    TeiRerankerProvider,
)
from orvia_rag.model_providers.types import (
    ProviderUnavailableError,
    RerankRequest,
    RerankResult,
)
from orvia_rag.query_pipeline.reranking import CrossEncoderRerankerService
from orvia_rag.query_pipeline.retrieval.models import RetrievedChunkCandidate
from orvia_rag.support.observability import JsonLogFormatter, bind_request_id


def _make_fused_candidate(
    chunk_id: str,
    text: str,
    fused_score: float,
    *,
    section_title: str | None = "Règlement",
) -> RetrievedChunkCandidate:
    return RetrievedChunkCandidate(
        chunk_id=chunk_id,
        score=fused_score,
        document_id=str(uuid4()),
        version_id=str(uuid4()),
        document_name="reglement.pdf",
        version_number=1,
        school_id=str(uuid4()),
        space_id=str(uuid4()),
        language="fr",
        page_number=2,
        page_or_image_id="page-2",
        pages=(2,),
        page_or_image_ids=("page-2",),
        block_ids=("b-2-1",),
        section_title=section_title,
        is_table=False,
        chunk_index=0,
        zone=CitationZone(x=0.1, y=0.2, width=0.7, height=0.2),
        text=text,
        fused_score=fused_score,
    )


def _target(
    provider: Literal["fake", "tei"] = "fake",
    model_name: str = "BAAI/bge-reranker-v2-m3",
) -> ModelTargetConfig:
    return ModelTargetConfig(
        provider=provider,
        deployment_type="self_hosted",
        model_name=model_name,
        base_url="http://127.0.0.1:8082",
        timeout_seconds=3.0,
    )


@pytest.mark.asyncio
async def test_reranker_beats_fusion_order_respects_candidate_and_top_n_bounds() -> None:
    target = _target()

    def _cross_encoder_scorer(query: str, doc: str) -> float:
        if "quarante-huit heures" in doc.lower():
            return 4.5
        if "bibliothèque" in doc.lower():
            return 1.2
        return -1.5

    fake = FakeRerankerProvider(target, scorer=_cross_encoder_scorer)
    client = FallbackRerankerClient(
        ModelRoleChainConfig(role="reranker", primary=target),
        [ProviderEntry(target=target, provider=fake)],
    )
    service = CrossEncoderRerankerService(
        reranker_client=client,
        candidate_limit=40,
        default_top_n=8,
        timeout_seconds=3.0,
    )

    # 45 candidates where fusion ranks distractors #0-#11 ahead of the exact answer at #12,
    # plus a 42nd tail item beyond candidate_limit=40.
    candidates: list[RetrievedChunkCandidate] = []
    for i in range(45):
        score = round(0.02 - i * 0.0002, 6)
        if i == 12:
            text = "Le prêt de matériel dure quarante-huit heures maximum."
            cid = "true-answer-12"
        elif i == 42:
            text = "Le prêt de matériel dure quarante-huit heures aussi (hors top 40)."
            cid = "beyond-limit-42"
        elif i < 5:
            text = "La bibliothèque ferme à dix-huit heures le vendredi."
            cid = f"distractor-{i}"
        else:
            text = f"Note administrative générique numéro {i}."
            cid = f"noise-{i}"
        candidates.append(_make_fused_candidate(cid, text, score))

    result = await service.rerank(
        query="Quelle est la durée maximale du prêt de matériel ?",
        candidates=candidates,
    )

    assert result.fallback_used is False
    assert result.scored_input_count == 40
    assert len(result.candidates) == 8
    assert len(fake.calls[0].documents) == 40
    assert result.candidates[0].chunk_id == "true-answer-12"
    assert result.candidates[0].rerank_score is not None
    assert result.candidates[0].rerank_score > 0.9
    assert "beyond-limit-42" not in [c.chunk_id for c in result.candidates]
    assert result.elapsed_ms < 8000.0


@pytest.mark.asyncio
async def test_reranker_falls_back_to_fusion_order_on_timeout_error_or_disabled(
    caplog: pytest.LogCaptureFixture,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    target = _target()
    candidates = [
        _make_fused_candidate(f"c-{i}", f"Secret passage {i}", 0.05 - i * 0.005) for i in range(10)
    ]

    # 1. Timeout fails open cleanly preserving fusion order
    slow_provider = FakeRerankerProvider(target)

    async def _slow_rerank(req: RerankRequest) -> RerankResult:
        await asyncio.sleep(0.4)
        raise AssertionError("unreachable")

    monkeypatch.setattr(slow_provider, "rerank", _slow_rerank)
    timeout_client = FallbackRerankerClient(
        ModelRoleChainConfig(role="reranker", primary=target),
        [ProviderEntry(target=target, provider=slow_provider)],
    )
    timeout_svc = CrossEncoderRerankerService(
        reranker_client=timeout_client,
        default_top_n=5,
        timeout_seconds=0.1,
    )
    caplog.set_level(logging.WARNING, logger="orvia_rag.query.reranking")
    with bind_request_id("req-rerank-timeout-247"):
        timed_out = await timeout_svc.rerank(query="Secret query text", candidates=candidates)

    assert timed_out.fallback_used is True
    assert timed_out.fallback_reason == "timeout"
    assert [c.chunk_id for c in timed_out.candidates] == [f"c-{i}" for i in range(5)]

    # 2. Provider error fails open preserving fusion order
    err_provider = FakeRerankerProvider(
        target,
        error_to_raise=ProviderUnavailableError(
            "sidecar down",
            role="reranker",
            provider="tei",
            model="BAAI/bge-reranker-v2-m3",
            error_code="HTTP_503",
        ),
    )
    err_client = FallbackRerankerClient(
        ModelRoleChainConfig(role="reranker", primary=target),
        [ProviderEntry(target=target, provider=err_provider)],
    )
    err_svc = CrossEncoderRerankerService(reranker_client=err_client, default_top_n=6)
    failed = await err_svc.rerank(query="Secret query text", candidates=candidates)
    assert failed.fallback_used is True
    assert failed.fallback_reason == "provider_error"
    assert [c.chunk_id for c in failed.candidates] == [f"c-{i}" for i in range(6)]

    # 3. Disabled skips network call completely
    disabled_svc = CrossEncoderRerankerService(
        reranker_client=err_client,
        enabled=False,
        default_top_n=4,
    )
    disabled = await disabled_svc.rerank(query="Secret query text", candidates=candidates)
    assert disabled.fallback_used is True
    assert disabled.fallback_reason == "disabled"
    assert [c.chunk_id for c in disabled.candidates] == [f"c-{i}" for i in range(4)]

    # Privacy redaction check across logs
    formatter = JsonLogFormatter()
    serialized = "\n".join(
        formatter.format(rec) for rec in caplog.records if rec.name.startswith("orvia_rag")
    )
    parsed = [json.loads(line) for line in serialized.splitlines() if line.strip()]
    assert parsed
    assert "Secret query text" not in serialized
    assert "Secret passage" not in serialized
    assert "req-rerank-timeout-247" in serialized


@pytest.mark.asyncio
async def test_tei_reranker_http_integration_normalizes_scores_and_preserves_order() -> None:
    target = _target(provider="tei")

    def _handler(request: httpx.Request) -> httpx.Response:
        assert str(request.url).endswith("/rerank")
        payload = json.loads(request.content.decode("utf-8"))
        assert len(payload["texts"]) == 3
        return httpx.Response(
            200,
            json=[
                {"index": 2, "score": 3.0},
                {"index": 0, "score": -1.0},
                {"index": 1, "score": 0.5},
            ],
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(_handler)) as http_client:
        tei = TeiRerankerProvider(target, http_client)
        client = FallbackRerankerClient(
            ModelRoleChainConfig(role="reranker", primary=target),
            [ProviderEntry(target=target, provider=tei)],
        )
        svc = CrossEncoderRerankerService(reranker_client=client, default_top_n=2)
        cands = [
            _make_fused_candidate("first-in-fusion", "Irrelevant intro", 0.015),
            _make_fused_candidate("second-in-fusion", "Partial context", 0.012),
            _make_fused_candidate("third-in-fusion", "Exact cross-encoder match", 0.008),
        ]
        res = await svc.rerank(query="exact match", candidates=cands)

    assert res.fallback_used is False
    assert [c.chunk_id for c in res.candidates] == ["third-in-fusion", "second-in-fusion"]
    assert res.candidates[0].rerank_score is not None
    assert 0.9 < res.candidates[0].rerank_score <= 1.0
