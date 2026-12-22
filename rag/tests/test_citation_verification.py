"""Unit and adversarial tests for #256 citation verification post-processing."""

from __future__ import annotations

import logging

import pytest

from orvia_rag.contracts import LanguageCode
from orvia_rag.query_pipeline.context_assembly import ContextAssembler
from orvia_rag.query_pipeline.generation import GeneratedAnswer
from orvia_rag.query_pipeline.post_processor import CitationVerifierService
from orvia_rag.query_pipeline.prompt_builder import (
    INSUFFICIENT_EVIDENCE_PHRASE_EN,
    INSUFFICIENT_EVIDENCE_PHRASE_FR,
    BuiltPrompt,
    PromptBuilder,
)
from orvia_rag.query_pipeline.request_receiver import QueryTimer
from orvia_rag.query_pipeline.retrieval import RetrievedChunkCandidate
from orvia_rag.support.observability import JsonLogFormatter, bind_request_id


def _build_prompt(language: str = "fr") -> BuiltPrompt:
    lang: LanguageCode = "en" if language == "en" else "fr"
    cands = [
        RetrievedChunkCandidate(
            chunk_id="c-ver-1",
            score=0.91,
            document_id="11111111-1111-4111-8111-111111111111",
            version_id="22222222-2222-4222-8222-222222222222",
            document_name="reglement.pdf",
            version_number=1,
            school_id="33333333-3333-4333-8333-333333333333",
            space_id="44444444-4444-4444-8444-444444444444",
            language=lang,
            page_number=1,
            page_or_image_id="page-1",
            pages=(1,),
            page_or_image_ids=("page-1",),
            block_ids=("b-1",),
            section_title="Retards",
            is_table=False,
            chunk_index=0,
            zone=None,
            text="Seuil de retard fixé à 15 minutes.",
            rerank_score=0.91,
        ),
        RetrievedChunkCandidate(
            chunk_id="c-ver-2",
            score=0.86,
            document_id="11111111-1111-4111-8111-111111111111",
            version_id="22222222-2222-4222-8222-222222222222",
            document_name="reglement.pdf",
            version_number=1,
            school_id="33333333-3333-4333-8333-333333333333",
            space_id="44444444-4444-4444-8444-444444444444",
            language=lang,
            page_number=2,
            page_or_image_id="page-2",
            pages=(2,),
            page_or_image_ids=("page-2",),
            block_ids=("b-2",),
            section_title="Absences",
            is_table=False,
            chunk_index=1,
            zone=None,
            text="Convocation après 3 absences injustifiées.",
            rerank_score=0.86,
        ),
    ]
    ctx = ContextAssembler().assemble(cands)
    return PromptBuilder().build(
        question="Règles de retard et d'absence ?",
        context=ctx,
        language=lang,
    )


def test_verifier_strips_fabricated_markers_keeps_valid_and_preserves_code() -> None:
    verifier = CitationVerifierService()
    timer = QueryTimer()

    cv_logger = logging.getLogger("orvia_rag.query.citation_verifier")
    cv_logger.setLevel(logging.INFO)
    records: list[logging.LogRecord] = []

    class _CaptureHandler(logging.Handler):
        def emit(self, record: logging.LogRecord) -> None:
            records.append(record)

    handler = _CaptureHandler()
    cv_logger.addHandler(handler)
    try:
        with bind_request_id("req-cite-256"):
            res = verifier.verify(
                answer_text="Le seuil est 15 minutes [1, 99]. Voir aussi [2] et `arr[42]` [88].",
                allowed_markers=[1, 2],
                language="fr",
                timer=timer,
            )
    finally:
        cv_logger.removeHandler(handler)

    assert res.not_enough_evidence is False
    assert res.text == "Le seuil est 15 minutes [1]. Voir aussi [2] et `arr[42]`."
    assert res.valid_markers == (1, 2)
    assert res.invalid_markers == (99, 88)
    assert res.citations_valid == 2
    assert res.citations_invalid == 2
    assert res.removed_occurrences == 2
    assert res.metadata["citationsValid"] == 2
    assert res.metadata["citationsInvalid"] == 2
    assert "citation_verify" in timer.stage_timings_ms

    serialized = "\n".join(JsonLogFormatter().format(rec) for rec in records)
    assert "req-cite-256" in serialized
    assert "Le seuil est 15 minutes" not in serialized


def test_verifier_returns_insufficient_evidence_when_only_fabricated_or_zero_citations() -> None:
    verifier = CitationVerifierService()

    only_fake = verifier.verify(
        answer_text="Le directeur s'appelle Jean Dupont [99].",
        allowed_markers=[1, 2],
        language="fr",
    )
    assert only_fake.not_enough_evidence is True
    assert only_fake.text == INSUFFICIENT_EVIDENCE_PHRASE_FR
    assert only_fake.valid_markers == ()
    assert only_fake.invalid_markers == (99,)
    assert only_fake.citations_valid == 0
    assert only_fake.citations_invalid == 1

    uncited_factual = verifier.verify(
        answer_text="The campus closes at 20:00 on Fridays.",
        allowed_markers=[1, 2],
        language="en",
    )
    assert uncited_factual.not_enough_evidence is True
    assert uncited_factual.text == INSUFFICIENT_EVIDENCE_PHRASE_EN
    assert uncited_factual.valid_markers == ()
    assert uncited_factual.citations_valid == 0


@pytest.mark.asyncio
async def test_verifier_regenerates_at_most_once_and_counts_invalid() -> None:
    verifier = CitationVerifierService()
    prompt = _build_prompt("fr")
    initial = GeneratedAnswer(
        text="Le seuil est de 15 minutes [99].",
        model_used="deepseek-chat",
        provider_used="deepseek",
        fallback_used=False,
        finish_reason="stop",
        tokens_in=50,
        tokens_out=12,
        cost_usd=0.0001,
        generation_ms=42.0,
    )

    calls = 0

    async def _regenerate_once(p: BuiltPrompt, bad_markers: tuple[int, ...]) -> GeneratedAnswer:
        nonlocal calls
        calls += 1
        assert bad_markers == (99,)
        assert p.passage_markers == (1, 2)
        return GeneratedAnswer(
            text="Le seuil de retard est fixé à 15 minutes [1].",
            model_used="deepseek-chat",
            provider_used="deepseek",
            fallback_used=False,
            finish_reason="stop",
            tokens_in=60,
            tokens_out=14,
            cost_usd=0.00012,
            generation_ms=39.0,
        )

    res = await verifier.verify_or_regenerate(
        answer=initial,
        prompt=prompt,
        regenerate_fn=_regenerate_once,
    )
    assert calls == 1
    assert res.regenerated is True
    assert res.not_enough_evidence is False
    assert res.text == "Le seuil de retard est fixé à 15 minutes [1]."
    assert res.valid_markers == (1,)
    assert res.invalid_markers == (99,)
    assert res.citations_valid == 1
    assert res.citations_invalid == 1
