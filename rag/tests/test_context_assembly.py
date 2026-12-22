"""Tests for context assembly: dedup, neighbor merge, ordering, numbering & budget (#249)."""

from __future__ import annotations

import logging
from uuid import uuid4

from orvia_rag.contracts import CitationZone
from orvia_rag.indexing_pipeline.chunking.chunker import estimate_chunk_tokens
from orvia_rag.query_pipeline.context_assembly import ContextAssembler
from orvia_rag.query_pipeline.retrieval.models import RetrievedChunkCandidate
from orvia_rag.support.observability import JsonLogFormatter, bind_request_id


def _make_cand(
    chunk_id: str,
    text: str,
    *,
    score: float,
    doc_id: str | None = None,
    version_id: str | None = None,
    doc_name: str = "reglement.pdf",
    version_number: int = 1,
    page_number: int = 1,
    chunk_index: int = 0,
    zone: CitationZone | None = None,
    section_title: str | None = "Règlement",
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
        block_ids=(f"b-{page_number}-{chunk_index}",),
        section_title=section_title,
        is_table=False,
        chunk_index=chunk_index,
        zone=zone or CitationZone(x=0.1, y=0.1, width=0.6, height=0.15),
        text=text,
        rerank_score=score,
    )


def test_context_assembler_merges_same_page_neighbors_and_removes_near_duplicates() -> None:
    doc_a = str(uuid4())
    ver_a = str(uuid4())
    doc_b = str(uuid4())
    ver_b = str(uuid4())

    # Adjacent chunks 0 & 1 on doc_a page 2 with 6-word overlap from #231
    c0 = _make_cand(
        "c-a-0",
        "Les étudiants doivent badger à l'entrée principale avant huit heures trente.",
        score=0.72,
        doc_id=doc_a,
        version_id=ver_a,
        doc_name="reglement.pdf",
        version_number=2,
        page_number=2,
        chunk_index=0,
        zone=CitationZone(x=0.1, y=0.1, width=0.5, height=0.1),
    )
    c1 = _make_cand(
        "c-a-1",
        "principale avant huit heures trente. "
        "Tout retard supérieur à quinze minutes exige un passage.",
        score=0.89,
        doc_id=doc_a,
        version_id=ver_a,
        doc_name="reglement.pdf",
        version_number=2,
        page_number=2,
        chunk_index=1,
        zone=CitationZone(x=0.1, y=0.22, width=0.7, height=0.12),
    )
    # Near-duplicate from another document (accent variation) with lower score
    c_dup = _make_cand(
        "c-dup",
        "Les etudiants doivent badger a l'entree principale avant huit heures trente.",
        score=0.55,
        doc_id=doc_b,
        version_id=ver_b,
        doc_name="copie_reglement.pdf",
        version_number=1,
        page_number=5,
        chunk_index=0,
    )
    # Distinct passage from doc_b
    c_distinct = _make_cand(
        "c-b-0",
        "La bibliothèque reste ouverte jusqu'à vingt heures du lundi au vendredi.",
        score=0.68,
        doc_id=doc_b,
        version_id=ver_b,
        doc_name="bibliotheque.pdf",
        version_number=3,
        page_number=4,
        chunk_index=0,
    )

    assembler = ContextAssembler(default_token_budget=1500, default_ordering="relevance")
    ctx = assembler.assemble([c0, c1, c_dup, c_distinct])

    assert ctx.merged_neighbor_count == 1
    assert ctx.dedup_removed_count >= 1
    assert len(ctx.passages) == 2
    assert ctx.total_tokens <= 1500
    assert estimate_chunk_tokens(ctx.formatted_context) <= 1500

    p1 = ctx.get_passage(1)
    p2 = ctx.get_passage(2)
    assert p1 is not None and p2 is not None
    assert p1.document_id == doc_a
    assert p1.version_id == ver_a
    assert p1.version_number == 2
    assert p1.page_or_image_id == "page-2"
    assert set(p1.source_chunk_ids) == {"c-a-0", "c-a-1"}
    # Overlap phrase appears once after merge, not duplicated
    assert p1.text.count("avant huit heures trente") == 1
    # Merged bounding box spans both neighbor zones
    assert p1.zone is not None
    assert p1.zone.y == 0.1
    assert p1.zone.width >= 0.7
    assert p1.zone.height >= 0.23
    assert p2.document_id == doc_b


def test_context_assembler_never_exceeds_budget_and_keeps_1_to_1_numbering() -> None:
    doc_id = str(uuid4())
    ver_id = str(uuid4())
    candidates = [
        _make_cand(
            f"chunk-{i}",
            f"Article {i}: " + ("Procédure administrative détaillée. " * 6),
            score=0.95 - i * 0.05,
            doc_id=doc_id,
            version_id=ver_id,
            doc_name="guide.pdf",
            version_number=4,
            page_number=10 - i,
            chunk_index=i * 2,  # non-adjacent so no neighbor merge
        )
        for i in range(8)
    ]

    assembler = ContextAssembler(default_token_budget=220, default_ordering="document_page")

    ctx_logger = logging.getLogger("orvia_rag.query.context_assembly")
    ctx_logger.setLevel(logging.INFO)
    records: list[logging.LogRecord] = []

    class _CaptureHandler(logging.Handler):
        def emit(self, record: logging.LogRecord) -> None:
            records.append(record)

    handler = _CaptureHandler()
    ctx_logger.addHandler(handler)
    try:
        with bind_request_id("req-ctx-249"):
            ctx = assembler.assemble(candidates)
    finally:
        ctx_logger.removeHandler(handler)

    assert 1 <= len(ctx.passages) < len(candidates)
    assert ctx.dropped_budget_count > 0
    assert ctx.total_tokens <= 220
    assert estimate_chunk_tokens(ctx.formatted_context) <= 220

    # Ordered by page_number ascending after relevance budget selection
    pages = [p.page_number for p in ctx.passages]
    assert pages == sorted(pages)

    # Strict 1..n numbering and 1:1 provenance mapping
    numbers = [p.number for p in ctx.passages]
    assert numbers == list(range(1, len(ctx.passages) + 1))
    assert set(ctx.passage_map.keys()) == set(numbers)
    for num, passage in ctx.passage_map.items():
        assert f'id="[{num}]"' in ctx.formatted_context
        cit = passage.to_citation()
        assert cit.marker == num
        assert cit.document_id == doc_id
        assert cit.version_id == ver_id
        assert cit.version_number == 4
        assert cit.page_or_image_id == f"page-{passage.page_number}"

    formatter = JsonLogFormatter()
    serialized = "\n".join(formatter.format(r) for r in records)
    assert "Procédure administrative" not in serialized
    assert "req-ctx-249" in serialized
