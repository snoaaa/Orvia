"""Tests for structure-aware chunking with controlled overlap & provenance (#231)."""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
from datetime import UTC, datetime
from pathlib import Path
from typing import Any
from uuid import UUID, uuid4

import httpx
import pytest
from pydantic import SecretStr

from orvia_rag.contracts import CitationZone
from orvia_rag.core.backend_client import BackendCallbackClient
from orvia_rag.core.config import RagSettings
from orvia_rag.indexing_pipeline.chunking import DocumentChunker, estimate_chunk_tokens
from orvia_rag.indexing_pipeline.loader import ObjectStorageDocumentLoader
from orvia_rag.indexing_pipeline.parsing_ocr import (
    DocumentParseResult,
    DocumentParserService,
    ExtractedBlock,
    ExtractedPage,
    PageLanguageDetector,
    union_zones,
)
from orvia_rag.indexing_pipeline.trigger.queue import RagIngestQueueMessage
from orvia_rag.indexing_pipeline.worker import (
    DefaultIndexingJobExecutor,
    IndexingJobProcessor,
    IndexingStatusReporter,
    InMemoryWorkerQueue,
    JobExecutionResult,
    StageExecutionContext,
)
from orvia_rag.stores.relational_store import (
    RelationalStoreRepository,
    create_rag_engine,
    create_session_factory,
    run_upgrade,
)
from orvia_rag.support.observability import JsonLogFormatter, bind_request_id

ROOT_DIR = Path(__file__).resolve().parents[2]
CORPUS_DOCS_DIR = ROOT_DIR / "rag" / "eval" / "corpus" / "documents"


def _make_sample_multi_section_doc() -> DocumentParseResult:
    p1 = ExtractedPage(
        page_number=1,
        page_or_image_id="page-1",
        width=595.0,
        height=842.0,
        language="fr",
        text="",
        blocks=[
            ExtractedBlock(
                text="Chapitre 1 : Assiduité et Ponctualité",
                zone=CitationZone(x=0.08, y=0.06, width=0.60, height=0.04),
                block_type="heading",
                heading_level=1,
                block_id="p1-b0",
            ),
            ExtractedBlock(
                text=(
                    "La présence aux travaux dirigés et travaux pratiques est strictement "
                    "obligatoire pour valider chaque unité d'enseignement. Tout retard "
                    "supérieur à dix minutes peut entraîner un refus d'accès en salle."
                ),
                zone=CitationZone(x=0.08, y=0.12, width=0.82, height=0.08),
                block_type="text",
                block_id="p1-b1",
            ),
            ExtractedBlock(
                text=(
                    "En cas d'absence justifiée par un certificat médical officiel, "
                    "l'étudiant dispose de quarante-huit heures pour déposer son justificatif "
                    "auprès du secrétariat pédagogique concerné."
                ),
                zone=CitationZone(x=0.08, y=0.22, width=0.82, height=0.08),
                block_type="text",
                block_id="p1-b2",
            ),
            ExtractedBlock(
                text=(
                    "Au-delà de trois absences non justifiées sur un semestre, la note "
                    "finale de contrôle continu peut être ramenée à zéro après audition."
                ),
                zone=CitationZone(x=0.08, y=0.32, width=0.82, height=0.08),
                block_type="text",
                block_id="p1-b3",
            ),
            ExtractedBlock(
                text="Chapitre 2 : Barème des Pénalités",
                zone=CitationZone(x=0.08, y=0.45, width=0.50, height=0.04),
                block_type="heading",
                heading_level=1,
                block_id="p1-b4",
            ),
            ExtractedBlock(
                text=(
                    "Des retards répétés sans motif valable peuvent déclencher un "
                    "avertissement écrit."
                ),
                zone=CitationZone(x=0.08, y=0.51, width=0.80, height=0.05),
                block_type="text",
                block_id="p1-b5",
            ),
        ],
    )
    return DocumentParseResult(pages=[p1], page_count=1, primary_language="fr")


def test_chunking_boundaries_overlap_and_no_cross_section_bleed() -> None:
    doc = _make_sample_multi_section_doc()
    chunker = DocumentChunker(chunk_size_tokens=72, chunk_overlap_tokens=18)
    result = chunker.chunk_document(
        doc,
        document_id="doc-1",
        version_id="ver-1",
        school_id="sch-1",
        space_id="spc-1",
        document_name="reglement.pdf",
    )

    chunks = result.chunks
    assert len(chunks) >= 3
    for idx, chunk in enumerate(chunks):
        assert chunk.chunk_index == idx
        assert UUID(chunk.chunk_id)  # valid deterministic UUIDv5
        assert chunk.document_id == "doc-1"
        assert chunk.version_id == "ver-1"
        assert chunk.zone is not None
        assert 0.0 <= chunk.zone.x <= 1.0
        assert 0.0 <= chunk.zone.y <= 1.0
        assert chunk.block_ids

    # Chapitre 1 continuation chunk must have overlap, whereas Chapitre 2 must reset cleanly.
    ch1_chunks = [c for c in chunks if c.section_title == "Chapitre 1 : Assiduité et Ponctualité"]
    ch2_chunks = [c for c in chunks if c.section_title == "Chapitre 2 : Barème des Pénalités"]
    assert len(ch1_chunks) >= 2
    assert len(ch2_chunks) == 1
    assert ch1_chunks[1].has_overlap is True
    # Last sentence/phrase of ch1[0] must overlap into ch1[1].raw_text.
    ch1_tail_words = ch1_chunks[0].raw_text.split()[-4:]
    assert " ".join(ch1_tail_words) in ch1_chunks[1].raw_text
    # Section boundary: Chapitre 2 must NOT carry Chapitre 1 overlap!
    assert ch2_chunks[0].has_overlap is False
    assert "audition" not in ch2_chunks[0].raw_text


def test_position_merging_single_page_and_multi_page_spans() -> None:
    z1 = CitationZone(x=0.10, y=0.12, width=0.40, height=0.06)
    z2 = CitationZone(x=0.12, y=0.22, width=0.70, height=0.08)
    z3 = CitationZone(x=0.08, y=0.07, width=0.75, height=0.07)

    doc = DocumentParseResult(
        pages=[
            ExtractedPage(
                page_number=1,
                page_or_image_id="p-1",
                width=595.0,
                height=842.0,
                language="fr",
                text="",
                blocks=[
                    ExtractedBlock(
                        text="Premier paragraphe court sur la première page.",
                        zone=z1,
                        block_type="text",
                        block_id="p1-b0",
                    ),
                    ExtractedBlock(
                        text="Deuxième paragraphe qui continue sur la première page.",
                        zone=z2,
                        block_type="text",
                        block_id="p1-b1",
                    ),
                ],
            ),
            ExtractedPage(
                page_number=2,
                page_or_image_id="p-2",
                width=595.0,
                height=842.0,
                language="fr",
                text="",
                blocks=[
                    ExtractedBlock(
                        text="Troisième paragraphe situé en haut de la deuxième page.",
                        zone=z3,
                        block_type="text",
                        block_id="p2-b0",
                    ),
                ],
            ),
        ],
        page_count=2,
        primary_language="fr",
    )

    chunker = DocumentChunker(
        chunk_size_tokens=256, chunk_overlap_tokens=32, merge_across_pages=True
    )
    res = chunker.chunk_document(
        doc,
        document_id="doc-mp",
        version_id="ver-mp",
        school_id="sch-1",
        space_id="spc-1",
    )

    assert len(res.chunks) == 1
    c = res.chunks[0]
    assert res.multi_page_chunks_count == 1
    assert c.pages == (1, 2)
    assert c.page_or_image_ids == ("p-1", "p-2")
    assert c.block_ids == ("p1-b0", "p1-b1", "p2-b0")
    assert len(c.page_zones) == 2

    expected_p1_zone = union_zones([z1, z2])
    assert expected_p1_zone is not None
    assert c.zone == expected_p1_zone
    assert c.page_zones[0].zone == expected_p1_zone
    assert c.page_zones[0].block_ids == ("p1-b0", "p1-b1")
    assert c.page_zones[1].zone == z3
    assert c.page_zones[1].block_ids == ("p2-b0",)


def test_oversized_table_repeats_header_row_and_deterministic_chunk_ids() -> None:
    rows = [("Filière", "Droits annuels", "Échéance")]
    for i in range(1, 26):
        rows.append((f"Programme Spécialisé Niveau {i}", f"{2500 + i * 50} EUR", "15 Octobre"))

    table_zone = CitationZone(x=0.06, y=0.15, width=0.88, height=0.72)
    doc = DocumentParseResult(
        pages=[
            ExtractedPage(
                page_number=1,
                page_or_image_id="p1",
                width=595.0,
                height=842.0,
                language="fr",
                text="",
                blocks=[
                    ExtractedBlock(
                        text="Droits de Scolarité",
                        zone=CitationZone(x=0.06, y=0.06, width=0.50, height=0.04),
                        block_type="heading",
                        heading_level=1,
                        block_id="p1-b0",
                    ),
                    ExtractedBlock(
                        text="\n".join(" | ".join(r) for r in rows),
                        zone=table_zone,
                        block_type="table",
                        table_rows=tuple(rows),
                        block_id="p1-b1",
                    ),
                ],
            )
        ],
        page_count=1,
        primary_language="fr",
    )

    chunker = DocumentChunker(chunk_size_tokens=96, chunk_overlap_tokens=16)
    r1 = chunker.chunk_document(
        doc,
        document_id="doc-tbl",
        version_id="ver-1",
        school_id="sch-1",
        space_id="spc-1",
    )
    r2 = chunker.chunk_document(
        doc,
        document_id="doc-tbl",
        version_id="ver-1",
        school_id="sch-1",
        space_id="spc-1",
    )
    r_v2 = chunker.chunk_document(
        doc,
        document_id="doc-tbl",
        version_id="ver-2",
        school_id="sch-1",
        space_id="spc-1",
    )

    table_chunks = [c for c in r1.chunks if c.is_table]
    assert len(table_chunks) >= 2
    for tc in table_chunks:
        assert "Filière | Droits annuels | Échéance" in tc.raw_text
        assert tc.section_title == "Droits de Scolarité"
        assert tc.zone == table_zone
        assert tc.token_count <= 96

    # Deterministic IDs on same version; distinct IDs on new version.
    assert [c.chunk_id for c in r1.chunks] == [c.chunk_id for c in r2.chunks]
    assert set(c.chunk_id for c in r1.chunks).isdisjoint(c.chunk_id for c in r_v2.chunks)


@pytest.mark.asyncio
async def test_chunker_on_real_bilingual_and_table_corpus_pdfs() -> None:
    settings = RagSettings(_env_file=None, app_env="test")
    parser = DocumentParserService.from_settings(settings)
    detector = PageLanguageDetector()
    chunker = DocumentChunker.from_settings(settings)

    # 1) Bilingual PDF: mixed page chunks resolve FR vs EN accurately.
    bi_parsed = await parser.parse_file(
        CORPUS_DOCS_DIR / "doc_bi_exchange_guide.pdf", mime_type="application/pdf"
    )
    detector.detect_document_pages(bi_parsed)
    bi_res = chunker.chunk_document(
        bi_parsed,
        document_id="doc-bi",
        version_id="ver-bi",
        school_id="sch-1",
        space_id="spc-1",
        document_name="doc_bi_exchange_guide.pdf",
    )
    assert bi_res.chunk_count >= 2
    assert all(c.zone is not None and len(c.pages) >= 1 for c in bi_res.chunks)
    assert any(c.language == "en" for c in bi_res.chunks)

    # 2) Fee schedule PDF preserves table provenance + citation zones.
    tarifs_parsed = await parser.parse_file(
        CORPUS_DOCS_DIR / "doc_fr_tarifs_scolarite.pdf", mime_type="application/pdf"
    )
    detector.detect_document_pages(tarifs_parsed)
    tarifs_res = chunker.chunk_document(
        tarifs_parsed,
        document_id="doc-tarifs",
        version_id="ver-tarifs",
        school_id="sch-1",
        space_id="spc-1",
        document_name="doc_fr_tarifs_scolarite.pdf",
    )
    assert tarifs_res.table_chunks_count >= 1
    assert all(c.language == "fr" and c.token_count >= 1 for c in tarifs_res.chunks)
    assert estimate_chunk_tokens(tarifs_res.chunks[0].text) == tarifs_res.chunks[0].token_count


@pytest.mark.asyncio
async def test_worker_e2e_chunking_updates_progress_callbacks_and_logs(tmp_path: Path) -> None:
    src_pdf = CORPUS_DOCS_DIR / "doc_fr_tarifs_scolarite.pdf"
    raw_bytes = await asyncio.to_thread(src_pdf.read_bytes)
    checksum = hashlib.sha256(raw_bytes).hexdigest()

    storage_root = tmp_path / "storage"
    rel_key = "spaces/space-fr/docs/doc-tarifs/v1.pdf"
    target = storage_root / rel_key
    target.parent.mkdir(parents=True, exist_ok=True)
    await asyncio.to_thread(target.write_bytes, raw_bytes)

    db_path = tmp_path / "worker_chunk.db"
    dsn = f"sqlite:///{db_path.as_posix()}"
    run_upgrade(dsn)
    engine = create_rag_engine(dsn)
    repo = RelationalStoreRepository(create_session_factory(engine))
    queue = InMemoryWorkerQueue()

    cfg = repo.ensure_active_collection_config(
        collection_name="orvia_chunks_v1",
        config_version="v1",
        embedding_model="BAAI/bge-m3",
        embedding_dimension=1024,
        chunk_size_tokens=512,
        chunk_overlap_tokens=64,
        prompt_version="prompt-v1",
    )
    doc_id = str(uuid4())
    ver_id = str(uuid4())
    school_id = str(uuid4())
    space_id = str(uuid4())
    idem = f"ingest:{doc_id}:{ver_id}:1"
    job, _ = repo.create_or_reuse_indexing_job(
        idempotency_key=idem,
        action="index",
        document_id=doc_id,
        version_id=ver_id,
        school_id=school_id,
        space_id=space_id,
        collection_id=cfg.id,
        request_id="req-chunk-231",
        max_attempts=2,
    )
    repo.upsert_registry_entry(
        document_id=doc_id,
        version_id=ver_id,
        school_id=school_id,
        space_id=space_id,
        collection_id=cfg.id,
        checksum=checksum,
        index_state="pending",
    )
    await queue.enqueue(
        RagIngestQueueMessage(
            job_id=job.id,
            idempotency_key=idem,
            request_id="req-chunk-231",
            action="index",
            school_id=school_id,
            space_id=space_id,
            document_id=doc_id,
            version_id=ver_id,
            version_no=1,
            collection_id=cfg.id,
            storage_key=rel_key,
            mime_type="application/pdf",
            checksum=checksum,
            enqueued_at=datetime.now(tz=UTC),
        )
    )

    settings = RagSettings(
        _env_file=None,
        app_env="test",
        relational_store_url=dsn,
        backend_callback_url="http://backend.local/internal/v1/ingest/status",
        backend_callback_token=SecretStr("cb-tok-231"),
        worker_id="worker-chunk-test",
        worker_concurrency=1,
        worker_queue_poll_seconds=0.05,
        default_chunk_size_tokens=256,
        default_chunk_overlap_tokens=32,
    )
    temp_dir = tmp_path / "tmp_chunk"
    loader = ObjectStorageDocumentLoader(
        mode="local", local_root=str(storage_root), temp_dir=temp_dir
    )
    parser = DocumentParserService.from_settings(settings)
    chunker = DocumentChunker.from_settings(settings)

    captured_chunks_count = 0
    captured_ids: list[str] = []

    class CapturingExecutor(DefaultIndexingJobExecutor):
        async def execute(
            self, message: RagIngestQueueMessage, ctx: StageExecutionContext
        ) -> JobExecutionResult:
            async def _capture(
                _msg: RagIngestQueueMessage, inner_ctx: StageExecutionContext
            ) -> None:
                nonlocal captured_chunks_count, captured_ids
                captured_chunks_count = len(inner_ctx.chunks)
                captured_ids = [c.chunk_id for c in inner_ctx.chunks]
                assert all(c.zone is not None and c.language == "fr" for c in inner_ctx.chunks)

            self._hooks["chunk_embedding"] = _capture
            return await super().execute(message, ctx)

    logger = logging.getLogger("orvia_rag.indexing.chunking")
    formatter = JsonLogFormatter()
    formatted_lines: list[str] = []

    class _CaptureHandler(logging.Handler):
        def emit(self, record: logging.LogRecord) -> None:
            formatted_lines.append(formatter.format(record))

    sent_callbacks: list[dict[str, Any]] = []

    def _callback_handler(request: httpx.Request) -> httpx.Response:
        sent_callbacks.append(json.loads(request.content.decode("utf-8")))
        return httpx.Response(200, json={"accepted": True})

    capture = _CaptureHandler()
    logger.addHandler(capture)
    logger.setLevel(logging.INFO)
    try:
        async with httpx.AsyncClient(
            transport=httpx.MockTransport(_callback_handler)
        ) as cb_http_client:
            callback_client = BackendCallbackClient(settings, http_client=cb_http_client)
            reporter = IndexingStatusReporter(
                settings=settings, repository=repo, backend_client=callback_client
            )
            processor = IndexingJobProcessor(
                settings=settings,
                repository=repo,
                queue=queue,
                handler=CapturingExecutor(
                    document_loader=loader, document_parser=parser, chunker=chunker
                ),
                status_reporter=reporter,
            )
            with bind_request_id("req-chunk-231"):
                await processor.run_until_stopped(asyncio.Event(), max_empty_polls=3)
    finally:
        logger.removeHandler(capture)

    done_job = repo.get_job(job.id)
    assert done_job is not None
    assert done_job.chunk_count is not None and done_job.chunk_count == captured_chunks_count
    assert captured_chunks_count >= 2
    assert len(set(captured_ids)) == captured_chunks_count

    assert [cb["status"] for cb in sent_callbacks] == [
        "ocr",
        "segmentation",
        "indexing",
        "available",
    ]
    seg_payload = sent_callbacks[1]
    assert seg_payload["requestId"] == "req-chunk-231"
    assert seg_payload["chunkCount"] == captured_chunks_count
    engine.dispose()

    formatted = "\n".join(formatted_lines)
    assert "req-chunk-231" in formatted
    assert "chunking" in formatted
    assert "Droits d'Inscription" not in formatted
