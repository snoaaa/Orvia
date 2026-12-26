"""Regression tests for ingestion coverage gaps found in the RAG pipeline audit.

Covers: DOCX content controls, PPTX grouped shapes, corrupt Office files failing permanently,
magic-byte sniffing for TIFF/WebP/text, heading-only noise chunks, and zero-chunk versions.
"""

from __future__ import annotations

from datetime import UTC, datetime
from pathlib import Path
from uuid import uuid4

import pytest

from orvia_rag.contracts import CitationZone
from orvia_rag.core import RagSettings
from orvia_rag.indexing_pipeline.chunking import DocumentChunker
from orvia_rag.indexing_pipeline.parsing_ocr import (
    DocumentCorruptedError,
    DocumentParseResult,
    DocumentParserService,
    ExtractedBlock,
    ExtractedPage,
)
from orvia_rag.indexing_pipeline.parsing_ocr.parser import _detect_file_kind
from orvia_rag.indexing_pipeline.trigger.queue import RagIngestQueueMessage
from orvia_rag.indexing_pipeline.worker.executor import DefaultIndexingJobExecutor
from orvia_rag.indexing_pipeline.worker.models import PermanentJobError, StageExecutionContext

_W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"


def _parser() -> DocumentParserService:
    return DocumentParserService.from_settings(
        RagSettings(_env_file=None, vision_fallback_enabled=False)
    )


def _wrap_last_paragraph_in_sdt(doc: object) -> None:
    from docx.oxml import parse_xml

    body = doc.element.body  # type: ignore[attr-defined]
    para = body.findall(f"{{{_W_NS}}}p")[-1]
    sdt = parse_xml(f'<w:sdt xmlns:w="{_W_NS}"><w:sdtPr/><w:sdtContent/></w:sdt>')
    para.addprevious(sdt)
    sdt.find(f"{{{_W_NS}}}sdtContent").append(para)


async def test_docx_text_inside_content_controls_is_extracted(tmp_path: Path) -> None:
    from docx import Document

    doc = Document()
    doc.add_paragraph("Introduction visible au niveau du corps.")
    doc.add_paragraph("Frais d'inscription annuels : 450 euros, payables en deux fois.")
    _wrap_last_paragraph_in_sdt(doc)
    path = tmp_path / "form.docx"
    doc.save(str(path))

    parsed = await _parser().parse_file(
        path,
        mime_type="application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    )
    full_text = "\n".join(p.text for p in parsed.pages)
    assert "Introduction visible" in full_text
    assert "450 euros" in full_text


async def test_pptx_text_inside_grouped_shapes_is_extracted(tmp_path: Path) -> None:
    from pptx import Presentation
    from pptx.util import Inches

    prs = Presentation()
    slide = prs.slides.add_slide(prs.slide_layouts[6])
    group = slide.shapes.add_group_shape()
    box = group.shapes.add_textbox(Inches(1), Inches(1), Inches(4), Inches(1))
    box.text_frame.text = "Assembly point: North Courtyard gate B"
    path = tmp_path / "grouped.pptx"
    prs.save(str(path))

    parsed = await _parser().parse_file(
        path,
        mime_type="application/vnd.openxmlformats-officedocument.presentationml.presentation",
    )
    assert parsed.page_count == 1
    assert "North Courtyard gate B" in parsed.pages[0].text
    zone = parsed.pages[0].blocks[0].zone
    assert zone is not None and 0.0 <= zone.x <= 1.0 and 0.0 <= zone.y <= 1.0


async def test_corrupt_office_file_fails_permanently_not_retryably(tmp_path: Path) -> None:
    path = tmp_path / "truncated.docx"
    path.write_bytes(b"PK\x03\x04" + b"\x00" * 64)
    with pytest.raises(DocumentCorruptedError) as exc_info:
        await _parser().parse_file(
            path,
            mime_type="application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        )
    assert isinstance(exc_info.value, PermanentJobError)
    assert exc_info.value.error_code == "RAG_DOCUMENT_CORRUPTED"


@pytest.mark.parametrize(
    ("payload", "expected"),
    [
        (b"II*\x00" + b"\x00" * 32, "image"),
        (b"MM\x00*" + b"\x00" * 32, "image"),
        (b"RIFF\x24\x00\x00\x00WEBPVP8 " + b"\x00" * 16, "image"),
        ("Règlement intérieur\nArticle 1 : horaires.\n".encode(), "txt"),
        (b"\x00\x01\x02binary", "unknown"),
    ],
)
def test_magic_sniffing_without_extension_or_specific_mime(
    tmp_path: Path, payload: bytes, expected: str
) -> None:
    path = tmp_path / "blob"
    path.write_bytes(payload)
    assert _detect_file_kind(path, "application/octet-stream") == expected


def test_unsupported_text_markup_mimes_are_rejected(tmp_path: Path) -> None:
    path = tmp_path / "page.html"
    path.write_text("<html><body>Hello</body></html>", encoding="utf-8")
    assert _detect_file_kind(path, "text/html") == "unknown"


def _page(blocks: list[ExtractedBlock], *, number: int = 1) -> ExtractedPage:
    return ExtractedPage(
        page_number=number,
        page_or_image_id=f"page-{number}",
        width=1000.0,
        height=1414.0,
        text="\n\n".join(b.text for b in blocks),
        blocks=blocks,
        language="fr",
    )


_ZONE = CitationZone(x=0.05, y=0.1, width=0.9, height=0.2)


def _chunk(pages: list[ExtractedPage]) -> list[str]:
    result = DocumentChunker().chunk_document(
        DocumentParseResult(pages=pages, page_count=len(pages)),
        document_id=str(uuid4()),
        version_id=str(uuid4()),
        school_id=str(uuid4()),
        space_id=str(uuid4()),
    )
    return [c.raw_text for c in result.chunks]


def test_heading_followed_by_table_does_not_emit_heading_only_chunk() -> None:
    rows = (("Service", "Horaires"), ("Prêt", "09h00 - 18h00"))
    texts = _chunk(
        [
            _page(
                [
                    ExtractedBlock(
                        text="Sheet: Horaires", zone=_ZONE, block_type="heading", block_id="h1"
                    ),
                    ExtractedBlock(
                        text="Service | Horaires\nPrêt | 09h00 - 18h00",
                        zone=_ZONE,
                        block_type="table",
                        block_id="t1",
                        table_rows=rows,
                    ),
                ]
            )
        ]
    )
    assert "Sheet: Horaires" not in texts
    assert len(texts) == 1 and "09h00 - 18h00" in texts[0]


def test_consecutive_headings_keep_body_and_drop_empty_heading_chunk() -> None:
    texts = _chunk(
        [
            _page(
                [
                    ExtractedBlock(
                        text="Chapitre 1", zone=_ZONE, block_type="heading", block_id="h1"
                    ),
                    ExtractedBlock(
                        text="Section 1.1", zone=_ZONE, block_type="heading", block_id="h2"
                    ),
                    ExtractedBlock(
                        text="La bibliothèque ferme à 19h30 en semaine.",
                        zone=_ZONE,
                        block_id="b1",
                    ),
                ]
            )
        ]
    )
    assert "Chapitre 1" not in texts
    assert any("19h30" in t for t in texts)


def test_document_with_only_a_heading_still_yields_one_chunk() -> None:
    texts = _chunk(
        [
            _page(
                [
                    ExtractedBlock(
                        text="Avis de fermeture exceptionnelle",
                        zone=_ZONE,
                        block_type="heading",
                        block_id="h1",
                    )
                ]
            )
        ]
    )
    assert texts == ["Avis de fermeture exceptionnelle"]


async def test_version_with_no_extractable_text_fails_instead_of_reporting_available() -> None:
    blank = DocumentParseResult(
        pages=[
            ExtractedPage(
                page_number=1,
                page_or_image_id="page-1",
                width=1000.0,
                height=1414.0,
                text="",
                has_text_layer=False,
                source="empty",
            )
        ],
        page_count=1,
    )

    async def _fake_parse(_msg: RagIngestQueueMessage, ctx: StageExecutionContext) -> None:
        ctx.set_parse_result(blank)

    executor = DefaultIndexingJobExecutor(stage_hooks={"parse_ocr": _fake_parse})
    msg = RagIngestQueueMessage(
        job_id=str(uuid4()),
        idempotency_key="idem-blank-scan",
        request_id="req-blank-scan",
        action="index",
        school_id=str(uuid4()),
        space_id=str(uuid4()),
        document_id=str(uuid4()),
        version_id=str(uuid4()),
        version_no=1,
        collection_id=str(uuid4()),
        storage_key="schools/x/blank-scan.pdf",
        mime_type="application/pdf",
        checksum="0" * 64,
        enqueued_at=datetime.now(tz=UTC),
    )
    ctx = StageExecutionContext(
        job_id=msg.job_id,
        request_id=msg.request_id,
        worker_id="worker-test",
        attempt=1,
        max_attempts=3,
        document_id=msg.document_id,
        version_id=msg.version_id,
    )
    with pytest.raises(PermanentJobError) as exc_info:
        await executor.execute(msg, ctx)
    assert exc_info.value.error_code == "RAG_NO_EXTRACTABLE_TEXT"
    assert "blank-scan.pdf" in str(exc_info.value)


def test_document_sparse_vectors_keep_full_chunk_vocabulary() -> None:
    from orvia_rag.model_providers.embedding.providers import (
        DOCUMENT_SPARSE_MAX_TERMS,
        compute_lexical_sparse_weights,
    )

    words = [f"terme{chr(97 + i // 26)}{chr(97 + i % 26)}" for i in range(300)]
    text = " ".join(words)
    assert len(compute_lexical_sparse_weights(text)) == 128  # query-side cap unchanged
    doc_weights = compute_lexical_sparse_weights(text, max_terms=DOCUMENT_SPARSE_MAX_TERMS)
    assert len(doc_weights) == 300


async def test_idf_applies_only_to_lexical_sparse_collections() -> None:
    from qdrant_client import models

    from orvia_rag.stores.vector_store.qdrant_store import QdrantVectorStore

    store = QdrantVectorStore.in_memory(quantization_enabled=False)
    try:
        await store.ensure_collection(
            "idf_lexical", vector_size=8, sparse_enabled=True, sparse_idf=True
        )
        await store.ensure_collection("idf_learned", vector_size=8, sparse_enabled=True)
        lexical = (await store.client.get_collection("idf_lexical")).config.params.sparse_vectors
        learned = (await store.client.get_collection("idf_learned")).config.params.sparse_vectors
        assert lexical is not None and learned is not None
        assert lexical["sparse"].modifier == models.Modifier.IDF
        # Learned sparse weights (BGE-M3 on the VPS) already encode term importance.
        assert learned["sparse"].modifier in (None, models.Modifier.NONE)
    finally:
        await store.aclose()
