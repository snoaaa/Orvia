"""Tests for #260 citation mapping: full provenance, best-block match & 0..1 zones."""

from __future__ import annotations

import logging
from datetime import UTC, datetime
from uuid import uuid4

from orvia_rag.contracts import CitationZone, RagAnswerResponse
from orvia_rag.query_pipeline.context_assembly import ContextAssembler
from orvia_rag.query_pipeline.post_processor import (
    CitationMapperService,
    CitationVerifierService,
    clamp_citation_zone,
)
from orvia_rag.query_pipeline.retrieval import ChunkSpanInfo, RetrievedChunkCandidate
from orvia_rag.support.observability import JsonLogFormatter, bind_request_id


def test_mapper_picks_best_matching_sub_block_and_clamps_zone_bounds() -> None:
    doc_id = str(uuid4())
    ver_id = str(uuid4())
    school_id = str(uuid4())
    space_id = str(uuid4())
    msg_id = str(uuid4())

    cand_b1 = RetrievedChunkCandidate(
        chunk_id="chunk-page1-b1",
        score=0.91,
        document_id=doc_id,
        version_id=ver_id,
        document_name="charte-campus.pdf",
        version_number=4,
        school_id=school_id,
        space_id=space_id,
        language="fr",
        page_number=1,
        page_or_image_id="page-1",
        pages=(1,),
        page_or_image_ids=("page-1",),
        block_ids=("blk-intro",),
        section_title="Accueil",
        is_table=False,
        chunk_index=0,
        zone=CitationZone(x=0.05, y=0.10, width=0.85, height=0.12),
        text="Le secrétariat accueille les étudiants de 08h30 à 17h00.",
        rerank_score=0.91,
    )
    cand_b2 = RetrievedChunkCandidate(
        chunk_id="chunk-page1-b2",
        score=0.89,
        document_id=doc_id,
        version_id=ver_id,
        document_name="charte-campus.pdf",
        version_number=4,
        school_id=school_id,
        space_id=space_id,
        language="fr",
        page_number=1,
        page_or_image_id="page-1",
        pages=(1,),
        page_or_image_ids=("page-1",),
        block_ids=("blk-badge",),
        section_title="Sécurité",
        is_table=False,
        chunk_index=1,
        zone=CitationZone(x=0.12, y=0.62, width=0.72, height=0.18),
        text="Le badge d'accès obligatoire pour la salle serveur utilise le protocole SR-402.",
        rerank_score=0.89,
    )
    cand_multi_zone = RetrievedChunkCandidate(
        chunk_id="chunk-page3-multi",
        score=0.84,
        document_id=doc_id,
        version_id=ver_id,
        document_name="charte-campus.pdf",
        version_number=4,
        school_id=school_id,
        space_id=space_id,
        language="fr",
        page_number=3,
        page_or_image_id="page-3",
        pages=(3, 4),
        page_or_image_ids=("page-3", "page-4"),
        block_ids=("blk-p3", "blk-p4"),
        section_title="Sanctions",
        is_table=False,
        chunk_index=5,
        zone=CitationZone(x=0.1, y=0.1, width=0.8, height=0.8),
        text=(
            "Des pénalités s'appliquent en cas d'infraction. "
            "Trois absences entraînent une convocation."
        ),
        rerank_score=0.84,
        page_zones=(
            ChunkSpanInfo(
                page_number=3,
                page_or_image_id="page-3",
                block_ids=("blk-p3",),
                zone=CitationZone(x=0.10, y=0.20, width=0.50, height=0.10),
                text="Des pénalités financières s'appliquent aux retards de retour de matériel.",
                score=0.84,
            ),
            ChunkSpanInfo(
                page_number=4,
                page_or_image_id="page-4",
                block_ids=("blk-p4",),
                zone=CitationZone(x=0.15, y=0.55, width=0.65, height=0.14),
                text="Trois absences non justifiées déclenchent une convocation disciplinaire.",
                score=0.88,
            ),
        ),
    )

    context = ContextAssembler().assemble([cand_b1, cand_b2, cand_multi_zone])
    # Adjacent chunk_index 0 & 1 merged into passage [1]; multi_zone is passage [2].
    assert len(context.passages) == 2

    verifier = CitationVerifierService()
    verification = verifier.verify(
        answer_text=(
            "Trois absences déclenchent une convocation [2] et le protocole SR-402 est requis [1]."
        ),
        allowed_markers=[1, 2],
        language="fr",
    )
    mapper = CitationMapperService()

    cm_logger = logging.getLogger("orvia_rag.query.citation_mapper")
    cm_logger.setLevel(logging.INFO)
    records: list[logging.LogRecord] = []

    class _CaptureHandler(logging.Handler):
        def emit(self, record: logging.LogRecord) -> None:
            records.append(record)

    handler = _CaptureHandler()
    cm_logger.addHandler(handler)
    try:
        with bind_request_id("req-map-260"):
            mapped = mapper.map_citations(
                verification=verification,
                context=context,
                language="fr",
                question="Quel protocole badge et quelle règle d'absence ?",
                message_id=msg_id,
                source_candidates=[cand_b1, cand_b2, cand_multi_zone],
            )
    finally:
        cm_logger.removeHandler(handler)

    # Citations sorted ascending [1, 2] matching RagAnswerResponse invariants
    assert [c.marker for c in mapped.citations] == [1, 2]
    cit1, cit2 = mapped.citations

    # Best-matching block inside merged passage [1] is blk-badge on y=0.62, NOT union box!
    assert cit1.document_id == doc_id
    assert cit1.version_id == ver_id
    assert cit1.document_name == "charte-campus.pdf"
    assert cit1.version_number == 4
    assert cit1.page_or_image_id == "page-1"
    assert "SR-402" in cit1.excerpt
    assert cit1.zone is not None
    assert abs(cit1.zone.y - 0.62) < 1e-4
    assert mapped.selected_blocks[1] == ("blk-badge",)

    # Best-matching block inside multi-zone passage [2] is page-4 blk-p4!
    assert cit2.page_or_image_id == "page-4"
    assert "convocation disciplinaire" in cit2.excerpt
    assert cit2.zone is not None
    assert abs(cit2.zone.y - 0.55) < 1e-4
    assert mapped.selected_blocks[2] == ("blk-p4",)

    assert mapped.citation_scores[1] > 0.0
    assert mapped.citation_scores[2] > 0.0
    assert len(mapped.retrieved_passages) == 3

    # Coordinates stay within 0..1 page bounds even under edge clamping
    clamped = clamp_citation_zone(CitationZone(x=0.95, y=0.95, width=0.05, height=0.05))
    assert clamped is not None
    assert 0.0 <= clamped.x <= 1.0
    assert 0.0 <= clamped.y <= 1.0
    assert clamped.x + clamped.width <= 1.0 + 1e-9
    assert clamped.y + clamped.height <= 1.0 + 1e-9

    now = datetime.now(tz=UTC)
    response = RagAnswerResponse(
        request_id="req-map-260",
        id=msg_id,
        conversation_id=str(uuid4()),
        content=mapped.text,
        model_used="deepseek-chat",
        status="done",
        not_enough_evidence=mapped.not_enough_evidence,
        citations=list(mapped.citations),
        retrieved_passages=list(mapped.retrieved_passages),
        parameters=mapped.metadata,
        created_at=now,
        updated_at=now,
    )
    assert len(response.citations) == 2

    serialized = "\n".join(JsonLogFormatter().format(rec) for rec in records)
    assert "req-map-260" in serialized
    assert "SR-402" not in serialized
    assert "convocation disciplinaire" not in serialized
