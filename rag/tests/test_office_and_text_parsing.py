"""Multi-format extraction tests for Office OpenXML, OpenDocument, Text/CSV/MD, and OLE2 (#150)."""

from __future__ import annotations

import zipfile
from pathlib import Path
from uuid import uuid4

import pytest

from orvia_rag.core import RagSettings
from orvia_rag.indexing_pipeline.chunking import DocumentChunker
from orvia_rag.indexing_pipeline.parsing_ocr import (
    DocumentParserService,
    PageLanguageDetector,
    UnsupportedDocumentFormatError,
)


def _create_sample_docx(path: Path) -> None:
    from docx import Document

    doc = Document()
    doc.add_heading("Règlement de la bibliothèque", level=1)
    doc.add_paragraph(
        "La bibliothèque universitaire est ouverte du lundi au vendredi de 08h00 à 19h30."
    )
    tbl = doc.add_table(rows=2, cols=2)
    tbl.rows[0].cells[0].text = "Service"
    tbl.rows[0].cells[1].text = "Horaires"
    tbl.rows[1].cells[0].text = "Prêt"
    tbl.rows[1].cells[1].text = "09h00 - 18h00"
    doc.save(str(path))


def _create_sample_pptx(path: Path) -> None:
    from pptx import Presentation
    from pptx.util import Inches

    prs = Presentation()
    slide1 = prs.slides.add_slide(prs.slide_layouts[1])
    if slide1.shapes.title is not None:
        slide1.shapes.title.text = "Campus Safety Orientation"
    body = slide1.placeholders[1]
    body.text = "Emergency exit assembly point is Building North Courtyard."
    notes_tf = slide1.notes_slide.notes_text_frame
    if notes_tf is not None:
        notes_tf.text = "Remind students about badge access after 20:00."

    slide2 = prs.slides.add_slide(prs.slide_layouts[5])
    if slide2.shapes.title is not None:
        slide2.shapes.title.text = "Emergency Contacts"
    tbl_shape = slide2.shapes.add_table(2, 2, Inches(1), Inches(2), Inches(6), Inches(2))
    tbl_shape.table.cell(0, 0).text = "Desk"
    tbl_shape.table.cell(0, 1).text = "Extension"
    tbl_shape.table.cell(1, 0).text = "Security"
    tbl_shape.table.cell(1, 1).text = "4411"
    prs.save(str(path))


def _create_sample_xlsx(path: Path) -> None:
    from openpyxl import Workbook

    wb = Workbook()
    ws = wb.active
    assert ws is not None
    ws.title = "Frais_2026"
    ws.append(["Cycle", "Frais annuels", "Devise"])
    ws.append(["Licence", "450000", "XAF"])
    ws.append(["Master", "650000", "XAF"])
    wb.save(str(path))


def _create_sample_odt(path: Path) -> None:
    xml_body = """<?xml version="1.0" encoding="UTF-8"?>
<office:document-content
  xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"
  xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"
  xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0">
  <office:body><office:text>
    <text:h text:outline-level="1">Calendrier Académique</text:h>
    <text:p>La rentrée des classes aura lieu le 15 septembre.</text:p>
    <table:table table:name="Dates">
      <table:table-row>
        <table:table-cell><text:p>Semestre</text:p></table:table-cell>
        <table:table-cell><text:p>Début</text:p></table:table-cell>
      </table:table-row>
      <table:table-row>
        <table:table-cell><text:p>S1</text:p></table:table-cell>
        <table:table-cell><text:p>15/09/2026</text:p></table:table-cell>
      </table:table-row>
    </table:table>
  </office:text></office:body>
</office:document-content>"""
    with zipfile.ZipFile(path, "w") as zf:
        zf.writestr("mimetype", "application/vnd.oasis.opendocument.text")
        zf.writestr("content.xml", xml_body.encode("utf-8"))


def _create_sample_ods(path: Path) -> None:
    xml_body = """<?xml version="1.0" encoding="UTF-8"?>
<office:document-content
  xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"
  xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"
  xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0">
  <office:body><office:spreadsheet>
    <table:table table:name="Quotas">
      <table:table-row>
        <table:table-cell><text:p>Role</text:p></table:table-cell>
        <table:table-cell><text:p>MaxPages</text:p></table:table-cell>
      </table:table-row>
      <table:table-row>
        <table:table-cell><text:p>Student</text:p></table:table-cell>
        <table:table-cell><text:p>100</text:p></table:table-cell>
      </table:table-row>
    </table:table>
  </office:spreadsheet></office:body>
</office:document-content>"""
    with zipfile.ZipFile(path, "w") as zf:
        zf.writestr("mimetype", "application/vnd.oasis.opendocument.spreadsheet")
        zf.writestr("content.xml", xml_body.encode("utf-8"))


def _create_sample_odp(path: Path) -> None:
    xml_body = """<?xml version="1.0" encoding="UTF-8"?>
<office:document-content
  xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"
  xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"
  xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0">
  <office:body><office:presentation>
    <draw:page draw:name="page1">
      <draw:frame><draw:text-box>
        <text:h>Wifi Onboarding</text:h>
        <text:p>Connect to Orvia-Campus with SSO.</text:p>
      </draw:text-box></draw:frame>
    </draw:page>
  </office:presentation></office:body>
</office:document-content>"""
    with zipfile.ZipFile(path, "w") as zf:
        zf.writestr("mimetype", "application/vnd.oasis.opendocument.presentation")
        zf.writestr("content.xml", xml_body.encode("utf-8"))


async def test_parser_handles_office_opendocument_markdown_csv_txt_and_chunks(
    tmp_path: Path,
) -> None:
    settings = RagSettings(_env_file=None, vision_fallback_enabled=False)
    parser = DocumentParserService.from_settings(settings)
    detector = PageLanguageDetector()
    chunker = DocumentChunker.from_settings(settings)

    docx_path = tmp_path / "reglement.docx"
    pptx_path = tmp_path / "orientation.pptx"
    xlsx_path = tmp_path / "frais.xlsx"
    odt_path = tmp_path / "calendrier.odt"
    ods_path = tmp_path / "quotas.ods"
    odp_path = tmp_path / "wifi.odp"
    md_path = tmp_path / "guide.md"
    csv_path = tmp_path / "bourses.csv"
    txt_path = tmp_path / "note.txt"
    doc_path = tmp_path / "legacy.doc"

    _create_sample_docx(docx_path)
    _create_sample_pptx(pptx_path)
    _create_sample_xlsx(xlsx_path)
    _create_sample_odt(odt_path)
    _create_sample_ods(ods_path)
    _create_sample_odp(odp_path)
    md_path.write_text(
        "# Examen Final\n\nLes épreuves écrites durent deux heures.\n\n"
        "| Matière | Coefficient |\n| --- | --- |\n| Mathématiques | 4 |\n",
        encoding="utf-8",
    )
    csv_path.write_text("Code;Montant\nB-2026;150000\n", encoding="utf-8")
    txt_path.write_text(
        "The library accepts student cards at the front desk.\n\nNo food is permitted inside.",
        encoding="utf-8",
    )
    doc_payload = (
        b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1"
        + b"\x00" * 32
        + "Legacy Word regulation requires badge check-in before 18:00.".encode("utf-16le")
    )
    doc_path.write_bytes(doc_payload)

    docx_mime = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    pptx_mime = "application/vnd.openxmlformats-officedocument.presentationml.presentation"
    xlsx_mime = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    cases = [
        (docx_path, docx_mime, "Horaires", "page-1"),
        (pptx_path, pptx_mime, "4411", "slide-2"),
        (xlsx_path, xlsx_mime, "650000", "sheet-1"),
        (odt_path, "application/vnd.oasis.opendocument.text", "15 septembre", "page-1"),
        (ods_path, "application/vnd.oasis.opendocument.spreadsheet", "Student", "sheet-1"),
        (odp_path, "application/vnd.oasis.opendocument.presentation", "Orvia-Campus", "slide-1"),
        (md_path, "text/markdown", "Mathématiques", "page-1"),
        (csv_path, "text/csv", "B-2026", "sheet-1"),
        (txt_path, "text/plain", "student cards", "page-1"),
        (doc_path, "application/msword", "badge check-in", "page-1"),
    ]

    for file_path, mime, expected_substr, expected_page_id in cases:
        parsed = await parser.parse_file(file_path, mime_type=mime)
        assert parsed.page_count >= 1
        assert any(expected_substr in p.text for p in parsed.pages), file_path.name
        assert any(p.page_or_image_id == expected_page_id for p in parsed.pages), file_path.name
        for page in parsed.pages:
            for block in page.blocks:
                assert block.zone is not None
                assert 0.0 <= block.zone.x <= 1.0
                assert 0.0 <= block.zone.y <= 1.0
                assert block.zone.x + block.zone.width <= 1.00001
                assert block.zone.y + block.zone.height <= 1.00001

        detector.detect_document_pages(parsed)
        chunked = chunker.chunk_document(
            parsed,
            document_id=str(uuid4()),
            version_id=str(uuid4()),
            school_id=str(uuid4()),
            space_id=str(uuid4()),
            document_name=file_path.name,
        )
        assert chunked.chunk_count >= 1


async def test_parser_detects_zip_container_by_magic_without_extension_and_rejects_unknown(
    tmp_path: Path,
) -> None:
    settings = RagSettings(_env_file=None, vision_fallback_enabled=False)
    parser = DocumentParserService.from_settings(settings)

    zip_disguised = tmp_path / "payload.bin"
    _create_sample_docx(zip_disguised)
    parsed = await parser.parse_file(zip_disguised, mime_type="application/octet-stream")
    assert parsed.page_count >= 1
    assert "bibliothèque universitaire" in parsed.pages[0].text

    unknown_path = tmp_path / "random.bin"
    unknown_path.write_bytes(b"\x00\x01\x02\x03random-binary-garbage")
    with pytest.raises(UnsupportedDocumentFormatError):
        await parser.parse_file(unknown_path, mime_type="application/octet-stream")
