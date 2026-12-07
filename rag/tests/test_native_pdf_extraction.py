"""Tests for native PDF extraction, reading order, tables, and OCR triage (#228)."""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
from collections.abc import Sequence
from datetime import UTC, datetime
from pathlib import Path
from uuid import uuid4

import pytest
from PIL import Image, ImageDraw
from reportlab.lib.pagesizes import A4
from reportlab.pdfgen import canvas as rl_canvas
from reportlab.platypus import Table, TableStyle

from orvia_rag.contracts import CitationZone, LanguageCode
from orvia_rag.core import RagSettings
from orvia_rag.eval.corpus import load_sample_corpus
from orvia_rag.indexing_pipeline.loader import ObjectStorageDocumentLoader
from orvia_rag.indexing_pipeline.parsing_ocr import (
    DocumentParserService,
    ExtractedBlock,
    ExtractedPage,
    NativePdfExtractor,
    PdfExtractionError,
)
from orvia_rag.indexing_pipeline.trigger import RagIngestQueueMessage
from orvia_rag.indexing_pipeline.worker import (
    DefaultIndexingJobExecutor,
    IndexingJobProcessor,
    InMemoryWorkerQueue,
)
from orvia_rag.stores.relational_store import (
    RelationalStoreRepository,
    create_rag_engine,
    create_session_factory,
    run_upgrade,
)
from orvia_rag.support.observability import JsonLogFormatter

_CORPUS_DOCS_DIR = Path(__file__).resolve().parents[1] / "eval" / "corpus" / "documents"


class _RecordingOcrHandler:
    def __init__(self, *, text_prefix: str = "OCR recovered text") -> None:
        self.calls: list[tuple[Path, list[int], LanguageCode | None]] = []
        self._text_prefix = text_prefix

    async def ocr_pdf_pages(
        self,
        pdf_path: Path,
        page_numbers: Sequence[int],
        *,
        language_hint: LanguageCode | None = None,
    ) -> dict[int, ExtractedPage]:
        pages_list = list(page_numbers)
        self.calls.append((pdf_path, pages_list, language_hint))
        out: dict[int, ExtractedPage] = {}
        for page_no in pages_list:
            text = f"{self._text_prefix} on page {page_no}"
            out[page_no] = ExtractedPage(
                page_number=page_no,
                page_or_image_id=f"page-{page_no}",
                width=595.0,
                height=842.0,
                text=text,
                blocks=[
                    ExtractedBlock(
                        text=text,
                        zone=CitationZone(x=0.1, y=0.15, width=0.8, height=0.05),
                        block_type="text",
                        confidence=0.93,
                        source="ocr",
                        block_id=f"p{page_no}-b0",
                    )
                ],
                source="ocr",
                has_text_layer=False,
                needs_ocr=True,
                mean_confidence=0.93,
            )
        return out


def _build_mixed_pdf(pdf_path: Path, tmp_dir: Path) -> None:
    """Create a 4-page mixed PDF: native(1), pure image scan(2), watermark scan(3), native(4)."""
    page_w, page_h = A4
    scan_img_path = tmp_dir / "scan_page.png"
    img = Image.new("RGB", (800, 1100), color="white")
    draw = ImageDraw.Draw(img)
    draw.rectangle([40, 40, 760, 180], outline="black", width=3)
    draw.text((60, 80), "SCANNED RECEIPT IMAGE", fill="black")
    img.save(scan_img_path, format="PNG")

    c = rl_canvas.Canvas(str(pdf_path), pagesize=A4)

    # Page 1: native heading + paragraph + table.
    c.setFont("Helvetica-Bold", 16)
    c.drawString(52, page_h - 60, "Chapitre 1 : Procédure Native")
    c.setFont("Helvetica", 10.5)
    c.drawString(
        52,
        page_h - 95,
        "Ce document natif contient du texte lisible avec accents français et un tableau.",
    )
    table = Table(
        [
            ["Code", "Service", "Délai"],
            ["ADM-01", "Scolarité", "2 jours"],
            ["BIB-02", "Bibliothèque", "5 jours"],
        ]
    )
    table.setStyle(
        TableStyle(
            [
                ("GRID", (0, 0), (-1, -1), 0.75, "black"),
                ("FONTNAME", (0, 0), (-1, 0), "Helvetica-Bold"),
            ]
        )
    )
    _, th = table.wrapOn(c, page_w - 104, 300)
    table.drawOn(c, 52, page_h - 125 - th)
    c.showPage()

    # Page 2: pure bitmap scan (zero text layer).
    c.drawImage(str(scan_img_path), 20, 20, width=page_w - 40, height=page_h - 40)
    c.showPage()

    # Page 3: image-dominant scan with only a tiny scanner footer watermark ("Page 3").
    c.drawImage(str(scan_img_path), 20, 60, width=page_w - 40, height=page_h - 100)
    c.setFont("Helvetica", 8)
    c.drawString(52, 24, "Page 3")
    c.showPage()

    # Page 4: native conclusion page.
    c.setFont("Helvetica-Bold", 15)
    c.drawString(52, page_h - 60, "Section 2 : Conclusion")
    c.setFont("Helvetica", 10.5)
    c.drawString(
        52,
        page_h - 95,
        "Les règles de sécurité restent applicables sur l'ensemble du campus académique.",
    )
    c.showPage()
    c.save()


async def test_native_corpus_pdfs_extract_pages_headings_tables_and_zones() -> None:
    bundle = load_sample_corpus()
    corpus_dir = _CORPUS_DOCS_DIR
    extractor = NativePdfExtractor()
    ocr_handler = _RecordingOcrHandler()

    native_docs = [doc for doc in bundle.documents if doc.format == "native_pdf"]
    assert len(native_docs) >= 6

    for doc in native_docs:
        res = await extractor.extract(corpus_dir / doc.filename, ocr_handler=ocr_handler)
        assert res.page_count == doc.page_count
        assert res.native_pages_count == doc.page_count
        assert res.ocr_routed_pages_count == 0
        assert [p.page_number for p in res.pages] == list(range(1, doc.page_count + 1))

        for truth_page, extracted_page in zip(doc.pages, res.pages, strict=True):
            assert extracted_page.has_text_layer is True
            assert extracted_page.needs_ocr is False
            assert extracted_page.source == "native_pdf"
            assert len(extracted_page.blocks) > 0
            assert all(b.zone is not None for b in extracted_page.blocks)
            assert any(b.block_type == "heading" for b in extracted_page.blocks)

            # Verify reading order is top-to-bottom non-decreasing across lines/bands.
            ys = [b.zone.y for b in extracted_page.blocks if b.zone is not None]
            assert all(ys[i] <= ys[i + 1] + 0.015 for i in range(len(ys) - 1))

            # Verify structured tables are formatted cleanly as readable pipe rows.
            if truth_page.tables:
                table_blocks = [b for b in extracted_page.blocks if b.block_type == "table"]
                assert len(table_blocks) == len(truth_page.tables)
                assert all("|" in tb.text for tb in table_blocks)
                expected_cells = [
                    cell.strip() for row in truth_page.tables[0] for cell in row if cell.strip()
                ]
                got_cells = [
                    cell.strip() for row in extracted_page.tables[0] for cell in row if cell.strip()
                ]
                matched = sum(1 for c in expected_cells if any(c in g for g in got_cells))
                assert matched / len(expected_cells) >= 0.90

    # No native PDF page ever triggered OCR fallback.
    assert ocr_handler.calls == []


async def test_scanned_corpus_pdfs_automatically_route_all_pages_to_ocr() -> None:
    bundle = load_sample_corpus()
    corpus_dir = _CORPUS_DOCS_DIR
    extractor = NativePdfExtractor()
    ocr_handler = _RecordingOcrHandler(text_prefix="Scanned OCR line")

    scanned_docs = [doc for doc in bundle.documents if doc.format == "scanned_pdf"]
    assert len(scanned_docs) >= 4

    for doc in scanned_docs:
        res = await extractor.extract(
            corpus_dir / doc.filename,
            ocr_handler=ocr_handler,
            language_hint=doc.language,
        )
        assert res.page_count == doc.page_count
        assert res.native_pages_count == 0
        assert res.ocr_routed_pages_count == doc.page_count
        assert res.ocr_completed_pages_count == doc.page_count
        assert res.mean_ocr_confidence == pytest.approx(0.93)
        for page in res.pages:
            assert page.needs_ocr is True
            assert page.source == "ocr"
            assert "Scanned OCR line" in page.text

    assert len(ocr_handler.calls) == len(scanned_docs)


async def test_mixed_pdf_routes_only_scanned_and_watermark_pages_to_ocr(tmp_path: Path) -> None:
    mixed_pdf = tmp_path / "mixed.pdf"
    _build_mixed_pdf(mixed_pdf, tmp_path)

    extractor = NativePdfExtractor()
    ocr_handler = _RecordingOcrHandler(text_prefix="OCR fallback page")
    result = await extractor.extract(mixed_pdf, ocr_handler=ocr_handler, language_hint="fr")

    assert result.page_count == 4
    assert result.native_pages_count == 2
    assert result.ocr_routed_pages_count == 2
    assert result.ocr_completed_pages_count == 2
    assert len(ocr_handler.calls) == 1
    assert ocr_handler.calls[0][1] == [2, 3]
    assert ocr_handler.calls[0][2] == "fr"

    p1, p2, p3, p4 = result.pages
    assert p1.source == "native_pdf" and p1.needs_ocr is False
    assert "Chapitre 1 : Procédure Native" in p1.text
    assert "ADM-01 | Scolarité | 2 jours" in p1.text
    assert any(b.block_type == "heading" for b in p1.blocks)
    assert any(b.block_type == "table" for b in p1.blocks)
    # Table rows should not be duplicated outside table block.
    assert sum(1 for b in p1.blocks if "ADM-01" in b.text) == 1

    assert p2.source == "ocr" and p2.needs_ocr is True
    assert p2.ocr_reason == "no_text_layer"
    assert "OCR fallback page on page 2" in p2.text

    assert p3.source == "ocr" and p3.needs_ocr is True
    assert p3.ocr_reason == "low_text_density"
    assert "OCR fallback page on page 3" in p3.text

    assert p4.source == "native_pdf" and p4.needs_ocr is False
    assert "Section 2 : Conclusion" in p4.text


async def test_multicolumn_gutter_split_and_pypdf_fallback(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # 1. Two-column native PDF preserves left/right blocks separately without merging across gutter.
    col_pdf = tmp_path / "twocol.pdf"
    c = rl_canvas.Canvas(str(col_pdf), pagesize=A4)
    c.setFont("Helvetica", 10.5)
    c.drawString(50, 740, "Colonne gauche ligne 1")
    c.drawString(320, 740, "Right column line 1")
    c.drawString(50, 725, "Colonne gauche ligne 2")
    c.drawString(320, 725, "Right column line 2")
    c.showPage()
    c.save()

    extractor = NativePdfExtractor()
    col_res = await extractor.extract(col_pdf)
    assert col_res.page_count == 1
    block_texts = [b.text for b in col_res.pages[0].blocks]
    assert any(
        "Colonne gauche ligne 1" in t and "Right column line 1" not in t for t in block_texts
    )
    assert any(
        "Right column line 1" in t and "Colonne gauche ligne 1" not in t for t in block_texts
    )

    # 2. pypdf fallback activates cleanly when pdfplumber raises an extraction error.
    import pdfplumber

    def _boom(*_args: object, **_kwargs: object) -> object:
        raise RuntimeError("simulated pdfplumber stream error")

    monkeypatch.setattr(pdfplumber, "open", _boom)
    fallback_res = await extractor.extract(col_pdf)
    assert fallback_res.page_count == 1
    assert fallback_res.pages[0].source == "pypdf_fallback"
    assert "Colonne gauche ligne 1" in fallback_res.pages[0].text


async def test_broken_font_cmap_encrypted_and_corrupted_pdf_handling(tmp_path: Path) -> None:
    # 1. Broken CMap / CID glyph gibberish routes to OCR cleanly.
    cid_pdf = tmp_path / "broken_cmap.pdf"
    c = rl_canvas.Canvas(str(cid_pdf), pagesize=A4)
    c.setFont("Helvetica", 11)
    c.drawString(52, 750, "(cid:12)(cid:45)(cid:88)(cid:99)(cid:104)(cid:7) ok")
    c.showPage()
    c.save()

    extractor = NativePdfExtractor()
    no_ocr = await extractor.extract(cid_pdf)
    assert no_ocr.ocr_routed_pages_count == 1
    assert no_ocr.pages[0].needs_ocr is True
    assert no_ocr.pages[0].ocr_reason == "broken_font_encoding"

    # 2. Encrypted PDF raises permanent RAG_PDF_ENCRYPTED.
    plain_pdf = tmp_path / "plain.pdf"
    c2 = rl_canvas.Canvas(str(plain_pdf), pagesize=A4)
    c2.drawString(52, 750, "Secret document content")
    c2.showPage()
    c2.save()

    from pypdf import PdfReader, PdfWriter

    reader = PdfReader(str(plain_pdf))
    writer = PdfWriter()
    writer.add_page(reader.pages[0])
    writer.encrypt("secret-pass")
    enc_pdf = tmp_path / "encrypted.pdf"
    with enc_pdf.open("wb") as handle:
        writer.write(handle)

    with pytest.raises(PdfExtractionError) as exc_enc:
        await extractor.extract(enc_pdf)
    assert exc_enc.value.error_code == "RAG_PDF_ENCRYPTED"

    # 3. Corrupted PDF bytes raise permanent RAG_PDF_CORRUPTED.
    bad_pdf = tmp_path / "corrupt.pdf"
    bad_pdf.write_bytes(b"%PDF-1.7\nnot a valid xref or stream at all\n%%EOF")
    with pytest.raises(PdfExtractionError) as exc_bad:
        await extractor.extract(bad_pdf)
    assert exc_bad.value.error_code == "RAG_PDF_CORRUPTED"


async def test_worker_executor_runs_native_pdf_extraction_and_logs_without_text_leak(
    tmp_path: Path,
) -> None:
    sample_pdf = _CORPUS_DOCS_DIR / "doc_fr_reglement_interieur.pdf"
    raw_bytes = await asyncio.to_thread(sample_pdf.read_bytes)
    checksum = hashlib.sha256(raw_bytes).hexdigest()

    storage_root = tmp_path / "storage"
    rel_key = "spaces/space-1/docs/doc-1/v1.pdf"
    target_file = storage_root / rel_key
    target_file.parent.mkdir(parents=True, exist_ok=True)
    target_file.write_bytes(raw_bytes)

    db_path = tmp_path / "worker_pdf.db"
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
        request_id="req-pdf-worker-228",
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
            request_id="req-pdf-worker-228",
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

    observed_pages: list[ExtractedPage] = []

    async def _inspect_chunking(_msg: RagIngestQueueMessage, ctx: object) -> None:
        from orvia_rag.indexing_pipeline.worker.models import StageExecutionContext

        assert isinstance(ctx, StageExecutionContext)
        assert ctx.parsed_pages is not None
        observed_pages.extend(ctx.parsed_pages)

    temp_dir = tmp_path / "tmp_loader"
    settings = RagSettings(
        _env_file=None,
        app_env="test",
        relational_store_url=dsn,
        worker_id="worker-pdf-test",
        worker_concurrency=1,
        worker_queue_poll_seconds=0.05,
    )
    loader = ObjectStorageDocumentLoader(
        mode="local", local_root=str(storage_root), temp_dir=temp_dir
    )
    parser = DocumentParserService.from_settings(settings)
    executor = DefaultIndexingJobExecutor(
        document_loader=loader,
        document_parser=parser,
        stage_hooks={"chunking": _inspect_chunking},
    )

    logger = logging.getLogger("orvia_rag.parsing.native_pdf")
    records: list[logging.LogRecord] = []

    class _CaptureHandler(logging.Handler):
        def emit(self, record: logging.LogRecord) -> None:
            records.append(record)

    capture = _CaptureHandler()
    logger.addHandler(capture)
    logger.setLevel(logging.INFO)
    try:
        processor = IndexingJobProcessor(
            settings=settings,
            repository=repo,
            queue=queue,
            handler=executor,
        )
        await processor.run_until_stopped(asyncio.Event(), max_empty_polls=3)
    finally:
        logger.removeHandler(capture)
        engine.dispose()

    assert len(observed_pages) == 3
    done_job = repo.get_job(job.id)
    assert done_job is not None
    assert done_job.status == "available"
    assert done_job.page_count == 3
    assert "parse_ocr" in done_job.stage_timings_ms
    assert list(temp_dir.iterdir()) == []

    formatter = JsonLogFormatter()
    formatted_logs = "\n".join(formatter.format(rec) for rec in records)
    parsed_log = json.loads(formatted_logs.splitlines()[-1])
    assert parsed_log["request_id"] == "req-pdf-worker-228"
    assert parsed_log["stage"] == "parse_pdf"
    assert parsed_log["page_count"] == 3
    assert "CODE-REG-2026" not in formatted_logs
