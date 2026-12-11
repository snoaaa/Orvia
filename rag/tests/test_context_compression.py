"""Tests for budget-driven extractive & model context compression (#250)."""

from __future__ import annotations

import logging
from uuid import uuid4

import pytest

from orvia_rag.contracts import CitationZone
from orvia_rag.eval import load_sample_corpus
from orvia_rag.indexing_pipeline.chunking.chunker import estimate_chunk_tokens
from orvia_rag.model_providers.base import ProviderEntry
from orvia_rag.model_providers.config import ModelRoleChainConfig, ModelTargetConfig
from orvia_rag.model_providers.generation import FakeGenerationProvider, FallbackGenerationClient
from orvia_rag.model_providers.types import ProviderTimeoutError
from orvia_rag.query_pipeline.context_assembly import (
    ContextAssembler,
    ContextCompressor,
    compress_text_extractive,
)
from orvia_rag.query_pipeline.retrieval.models import RetrievedChunkCandidate
from orvia_rag.support.observability import JsonLogFormatter, bind_request_id


def _make_cand(
    chunk_id: str,
    text: str,
    *,
    score: float = 0.9,
    doc_id: str | None = None,
    version_id: str | None = None,
    doc_name: str = "reglement.pdf",
    version_number: int = 2,
    page_number: int = 3,
    is_table: bool = False,
) -> RetrievedChunkCandidate:
    return RetrievedChunkCandidate(
        chunk_id=chunk_id,
        score=score,
        document_id=doc_id or str(uuid4()),
        version_id=version_id or str(uuid4()),
        document_name=doc_name,
        version_number=version_number,
        school_id=str(uuid4()),
        space_id=str(uuid4()),
        language="fr",
        page_number=page_number,
        page_or_image_id=f"page-{page_number}",
        pages=(page_number,),
        page_or_image_ids=(f"page-{page_number}",),
        block_ids=(f"b-{page_number}-1",),
        section_title="Règlement",
        is_table=is_table,
        chunk_index=0,
        zone=CitationZone(x=0.1, y=0.2, width=0.7, height=0.2),
        text=text,
        rerank_score=score,
    )


@pytest.mark.asyncio
async def test_under_budget_skips_compression_and_extractive_avoids_model_calls() -> None:
    target = ModelTargetConfig(
        provider="fake",
        deployment_type="remote",
        model_name="deepseek-chat",
    )
    fake_gen = FakeGenerationProvider(target)
    client = FallbackGenerationClient(
        ModelRoleChainConfig(role="generation", primary=target),
        [ProviderEntry(target=target, provider=fake_gen)],
    )
    compressor = ContextCompressor(generation_client=client, min_passage_tokens=16)

    doc_id = str(uuid4())
    ver_id = str(uuid4())
    short_cand = _make_cand(
        "c-short",
        "Le délai de rendu est de cinq jours ouvrés.",
        doc_id=doc_id,
        version_id=ver_id,
    )
    under = await compressor.compress_if_needed(
        query="Quel est le délai de rendu ?",
        candidates=[short_cand],
        token_budget=500,
    )
    assert under.compression_applied is False
    assert under.model_calls == 0
    assert len(fake_gen.calls) == 0

    # Multi-sentence verbose passage over tight budget -> Stage 1 extractive handles it with 0 LLM
    long_text = (
        "Introduction générale sur l'histoire du campus et la vie associative depuis 1998. "
        "Les bâtiments sont ouverts du lundi au vendredi selon le planning annuel affiché. "
        "Le code d'accès de sécurité BADGE-404 permet d'entrer après vingt heures en laboratoire. "
        "Des réunions d'information sont organisées chaque semestre dans l'amphithéâtre nord. "
        "Les affiches culturelles doivent être validées par le service communication."
    )
    verbose_cand = _make_cand(
        "c-verbose",
        long_text,
        doc_id=doc_id,
        version_id=ver_id,
        doc_name="securite.pdf",
        version_number=5,
        page_number=7,
    )
    tight_budget = 85
    outcome = await compressor.compress_if_needed(
        query="Quel code permet d'entrer après vingt heures BADGE-404 ?",
        candidates=[verbose_cand],
        token_budget=tight_budget,
    )
    assert outcome.compression_applied is True
    assert outcome.extractive_compressed_count == 1
    assert outcome.model_calls == 0
    assert outcome.compressed_tokens <= tight_budget < outcome.original_tokens
    assert estimate_chunk_tokens(outcome.context.formatted_context) <= tight_budget
    p1 = outcome.context.get_passage(1)
    assert p1 is not None
    assert "BADGE-404" in p1.text
    assert p1.document_id == doc_id
    assert p1.version_id == ver_id
    assert p1.version_number == 5
    assert p1.page_or_image_id == "page-7"
    assert p1.zone is not None


def test_extractive_compression_preserves_table_header_row() -> None:
    table_text = (
        "Catégorie | Tarif Annuel | Échéance\n"
        "Cycle Préparatoire | 4200 EUR | 15 septembre\n"
        "Cycle Ingénieur | 5800 EUR | 10 janvier\n"
        "Auditeur Libre | 1200 EUR | 01 octobre\n"
        "Option Sport | 90 EUR | 30 septembre"
    )
    compressed, changed = compress_text_extractive(
        table_text,
        query="Quel est le tarif annuel du Cycle Ingénieur ?",
        max_tokens=30,
        is_table=True,
    )
    assert changed is True
    assert "Catégorie | Tarif Annuel | Échéance" in compressed
    assert "Cycle Ingénieur | 5800 EUR" in compressed


@pytest.mark.asyncio
async def test_model_compression_runs_only_when_extractive_still_exceeds_budget() -> None:
    target = ModelTargetConfig(
        provider="fake",
        deployment_type="remote",
        model_name="deepseek-chat",
    )
    fake_gen = FakeGenerationProvider(
        target,
        responder=lambda req: "Délai maximal: 48 heures ouvrées (BADGE-404).",
    )
    client = FallbackGenerationClient(
        ModelRoleChainConfig(role="generation", primary=target),
        [ProviderEntry(target=target, provider=fake_gen)],
    )
    compressor = ContextCompressor(generation_client=client, min_passage_tokens=12)

    # Single massive sentence (no sentence breaks) forces Stage 2 model compression
    single_long_sentence = " ".join(
        ["Information réglementaire complémentaire sur la procédure interne"] * 12
    )
    cand = _make_cand("c-mono", single_long_sentence, doc_name="notice.pdf", page_number=9)

    comp_logger = logging.getLogger("orvia_rag.query.context_compression")
    comp_logger.setLevel(logging.INFO)
    records: list[logging.LogRecord] = []

    class _CaptureHandler(logging.Handler):
        def emit(self, record: logging.LogRecord) -> None:
            records.append(record)

    handler = _CaptureHandler()
    comp_logger.addHandler(handler)
    try:
        with bind_request_id("req-comp-250"):
            outcome = await compressor.compress_if_needed(
                query="Quel est le délai BADGE-404 ?",
                candidates=[cand],
                token_budget=65,
            )
    finally:
        comp_logger.removeHandler(handler)

    assert outcome.compression_applied is True
    assert outcome.model_calls == 1
    assert outcome.model_compressed_count == 1
    assert outcome.compressed_tokens <= 65
    p1 = outcome.context.get_passage(1)
    assert p1 is not None
    assert p1.compression_method == "model"
    assert "BADGE-404" in p1.text
    assert p1.document_name == "notice.pdf"
    assert p1.page_or_image_id == "page-9"

    # Model timeout still safely clamps to budget without crashing
    err_gen = FakeGenerationProvider(
        target,
        error_to_raise=ProviderTimeoutError(
            "timed out",
            role="generation",
            provider="deepseek",
            model="deepseek-chat",
            error_code="TIMEOUT",
        ),
    )
    err_client = FallbackGenerationClient(
        ModelRoleChainConfig(role="generation", primary=target),
        [ProviderEntry(target=target, provider=err_gen)],
    )
    err_compressor = ContextCompressor(generation_client=err_client, min_passage_tokens=12)
    fallback_out = await err_compressor.compress_if_needed(
        query="Quel est le délai ?",
        candidates=[cand],
        token_budget=65,
    )
    assert fallback_out.compressed_tokens <= 65
    assert len(fallback_out.context.passages) == 1

    formatter = JsonLogFormatter()
    serialized = "\n".join(formatter.format(r) for r in records)
    assert "Information réglementaire" not in serialized
    assert "req-comp-250" in serialized


@pytest.mark.asyncio
async def test_evaluation_compares_corpus_answers_with_and_without_compression() -> None:
    bundle = load_sample_corpus()
    docs_by_id = {d.document_id: d for d in bundle.documents}
    sample_questions = [q for q in bundle.questions if q.category != "cross_language"][:6]

    assembler = ContextAssembler(default_token_budget=3000)
    compressor = ContextCompressor(model_fallback_enabled=False, min_passage_tokens=20)

    uncompressed_hits = 0
    compressed_hits = 0
    total_uncompressed_tokens = 0
    total_compressed_tokens = 0

    for q in sample_questions:
        exp = q.expected_citations[0]
        doc = docs_by_id[exp.document_id]
        page = next(
            (p for p in doc.pages if p.page_or_image_id == exp.page_or_image_id),
            doc.pages[0],
        )
        # Surround real page text with extra filler paragraphs from the same document
        filler = " ".join(p.text for p in doc.pages if p.page_or_image_id != page.page_or_image_id)
        padded_text = f"{filler[:900]}\n{page.text}\n{filler[900:1500]}"
        cand = _make_cand(
            f"eval-{q.id}",
            padded_text,
            score=0.92,
            doc_id=doc.document_id,
            doc_name=doc.filename,
            page_number=page.page_number,
        )

        # Without compression (large budget)
        uncompressed = assembler.assemble([cand], token_budget=3000)
        # With compression (tight budget forcing reduction)
        tight_budget = 140
        compressed = await compressor.compress_if_needed(
            query=q.question,
            candidates=[cand],
            assembler=assembler,
            token_budget=tight_budget,
            language=q.language,
        )

        total_uncompressed_tokens += uncompressed.total_tokens
        total_compressed_tokens += compressed.compressed_tokens
        assert compressed.compressed_tokens <= tight_budget
        assert len(compressed.context.passages) == 1
        cit = compressed.context.passages[0].to_citation()
        assert cit.marker == 1
        assert cit.document_id == doc.document_id
        assert cit.page_or_image_id == page.page_or_image_id

        needle = exp.expected_excerpt.lower()
        if needle in uncompressed.formatted_context.lower():
            uncompressed_hits += 1
        if needle in compressed.context.formatted_context.lower():
            compressed_hits += 1

    assert total_compressed_tokens < total_uncompressed_tokens
    assert compressed_hits == uncompressed_hits
    assert compressed_hits >= len(sample_questions) - 1
