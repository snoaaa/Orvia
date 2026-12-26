"""Structured Office, OpenDocument, CSV, Markdown, and legacy OLE2 extractors (#150, #228)."""

from __future__ import annotations

import asyncio
import contextlib
import csv
import io
import re
import shutil
import subprocess
import tempfile
import time
import zipfile
from collections.abc import Sequence
from pathlib import Path
from typing import Any
from xml.etree import ElementTree as ET

from orvia_rag.contracts import CitationZone
from orvia_rag.indexing_pipeline.parsing_ocr.models import (
    BlockType,
    DocumentCorruptedError,
    DocumentParseResult,
    ExtractedBlock,
    ExtractedPage,
    ExtractionSource,
    UnsupportedDocumentFormatError,
)
from orvia_rag.indexing_pipeline.worker.models import JobProcessingError
from orvia_rag.support.observability import get_logger, get_request_id

_logger = get_logger("orvia_rag.parsing.office_text")

_DEFAULT_PAGE_WIDTH = 1000.0
_DEFAULT_PAGE_HEIGHT = 1414.0
_SLIDE_WIDTH = 1280.0
_SLIDE_HEIGHT = 720.0
_MAX_ZIP_XML_BYTES = 64 * 1024 * 1024
_MAX_SPREADSHEET_ROWS_PER_SHEET = 5000
_MAX_SPREADSHEET_COLS = 64
_ROWS_PER_TABLE_PAGE = 40
_CHARS_PER_TEXT_PAGE = 2800
_SUPPORTED_KINDS = frozenset(
    {"docx", "pptx", "xlsx", "odt", "ods", "odp", "txt", "md", "csv", "doc", "ppt", "xls"}
)

_WHITESPACE_RE = re.compile(r"\s+")
_MD_HEADING_RE = re.compile(r"^(#{1,6})\s+(.+?)\s*$")
_MD_TABLE_SEP_RE = re.compile(r"^\s*\|?(?:\s*:?-{2,}:?\s*\|)+\s*:?-{0,}:?\s*$")
_UTF16LE_RUN_RE = re.compile(rb"(?:[ -~\x80-\xff]\x00){4,}")
_ASCII_RUN_RE = re.compile(rb"[A-Za-z0-9\x80-\xff][ -~\x80-\xff]{5,}")

_ODF_TEXT_NS = "urn:oasis:names:tc:opendocument:xmlns:text:1.0"
_ODF_TABLE_NS = "urn:oasis:names:tc:opendocument:xmlns:table:1.0"
_ODF_DRAW_NS = "urn:oasis:names:tc:opendocument:xmlns:drawing:1.0"
_WORD_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"


def _clamp01(value: float) -> float:
    return round(min(1.0, max(0.0, float(value))), 6)


def _format_grid_rows(raw_rows: Sequence[Sequence[object]]) -> tuple[list[list[str]], str]:
    cleaned: list[list[str]] = []
    for row in raw_rows:
        cells = [_WHITESPACE_RE.sub(" ", "" if c is None else str(c)).strip() for c in row]
        if any(cells):
            cleaned.append(cells)
    if not cleaned:
        return [], ""
    col_count = max(len(r) for r in cleaned)
    padded = [r + [""] * (col_count - len(r)) for r in cleaned]
    keep_cols = [c for c in range(col_count) if any(r[c] for r in padded)]
    if not keep_cols:
        return [], ""
    final_rows = [[r[c] for c in keep_cols] for r in padded]
    return final_rows, "\n".join(" | ".join(r) for r in final_rows)


def _build_page_from_items(
    items: Sequence[tuple[BlockType, str, int | None, list[list[str]] | None, CitationZone | None]],
    *,
    page_number: int,
    page_or_image_id: str,
    width: float,
    height: float,
    source: ExtractionSource,
) -> ExtractedPage:
    n = max(1, len(items))
    blocks: list[ExtractedBlock] = []
    tables: list[list[list[str]]] = []
    text_parts: list[str] = []

    for idx, (b_type, raw_text, heading_level, tbl_rows, explicit_zone) in enumerate(items):
        cleaned = raw_text.strip()
        if not cleaned:
            continue
        if explicit_zone is not None:
            zone = explicit_zone
        else:
            y = _clamp01(0.04 + (idx / n) * 0.90)
            h = _clamp01(max(0.025, min(0.88 / n, 0.22)))
            zone = CitationZone(x=0.05, y=y, width=0.90, height=min(h, round(1.0 - y, 6)))
        table_tuple = tuple(tuple(r) for r in tbl_rows) if tbl_rows else None
        if tbl_rows:
            tables.append(tbl_rows)
        blocks.append(
            ExtractedBlock(
                text=cleaned,
                zone=zone,
                block_type=b_type,
                confidence=1.0,
                source=source,
                block_id=f"p{page_number}-b{idx + 1}",
                heading_level=heading_level,
                is_bold=(b_type == "heading"),
                table_rows=table_tuple,
            )
        )
        text_parts.append(cleaned)

    return ExtractedPage(
        page_number=page_number,
        page_or_image_id=page_or_image_id,
        width=width,
        height=height,
        text="\n\n".join(text_parts),
        blocks=blocks,
        tables=tables,
        source=source if blocks else "empty",
        has_text_layer=bool(blocks),
        needs_ocr=False,
        mean_confidence=1.0 if blocks else 0.0,
    )


def _chunk_items_into_pages(
    items: Sequence[tuple[BlockType, str, int | None, list[list[str]] | None, CitationZone | None]],
    *,
    page_prefix: str = "page",
    source: ExtractionSource,
    max_chars: int = _CHARS_PER_TEXT_PAGE,
    explicit_breaks: set[int] | None = None,
) -> list[ExtractedPage]:
    if not items:
        return []
    pages: list[ExtractedPage] = []
    bucket: list[
        tuple[BlockType, str, int | None, list[list[str]] | None, CitationZone | None]
    ] = []
    acc_chars = 0

    for idx, entry in enumerate(items):
        text_len = len(entry[1])
        should_break = bucket and (
            (explicit_breaks is not None and idx in explicit_breaks)
            or (acc_chars + text_len > max_chars)
        )
        if should_break:
            pno = len(pages) + 1
            pages.append(
                _build_page_from_items(
                    bucket,
                    page_number=pno,
                    page_or_image_id=f"{page_prefix}-{pno}",
                    width=_DEFAULT_PAGE_WIDTH,
                    height=_DEFAULT_PAGE_HEIGHT,
                    source=source,
                )
            )
            bucket = []
            acc_chars = 0
        bucket.append(entry)
        acc_chars += text_len

    if bucket:
        pno = len(pages) + 1
        pages.append(
            _build_page_from_items(
                bucket,
                page_number=pno,
                page_or_image_id=f"{page_prefix}-{pno}",
                width=_DEFAULT_PAGE_WIDTH,
                height=_DEFAULT_PAGE_HEIGHT,
                source=source,
            )
        )
    return pages


def _safe_read_zip_member(zf: zipfile.ZipFile, member: str) -> bytes:
    info = zf.getinfo(member)
    if info.file_size > _MAX_ZIP_XML_BYTES:
        raise ValueError(f"Archive member '{member}' exceeds maximum safe uncompressed size")
    data = zf.read(info)
    if len(data) > _MAX_ZIP_XML_BYTES:
        raise ValueError(f"Archive member '{member}' expanded past safe size limit")
    return data


def _extract_docx_sync(path: Path) -> list[ExtractedPage]:
    from docx import Document
    from docx.table import Table
    from docx.text.paragraph import Paragraph

    doc = Document(str(path))
    items: list[tuple[BlockType, str, int | None, list[list[str]] | None, CitationZone | None]] = []
    explicit_breaks: set[int] = set()

    def _iter_block_elements(parent: Any) -> Any:
        # Content controls (w:sdt) wrap whole paragraphs/tables in templates, forms, covers and
        # tables of contents; descend into their w:sdtContent so that text is not silently lost.
        for el in parent.iterchildren():
            if el.tag == f"{{{_WORD_NS}}}sdt":
                content = el.find(f"{{{_WORD_NS}}}sdtContent")
                if content is not None:
                    yield from _iter_block_elements(content)
            else:
                yield el

    body = doc.element.body
    for child in _iter_block_elements(body):
        tag = child.tag
        if tag.endswith("}p"):
            para = Paragraph(child, doc)
            has_page_break = any(
                br.get(f"{{{_WORD_NS}}}type") == "page"
                for br in child.findall(f".//{{{_WORD_NS}}}br")
            )
            txt = _WHITESPACE_RE.sub(" ", para.text or "").strip()
            if has_page_break and items:
                explicit_breaks.add(len(items))
            if not txt:
                continue
            style_name = (para.style.name if para.style is not None else "") or ""
            lowered = style_name.lower()
            if "heading" in lowered or "titre" in lowered or lowered.startswith("title"):
                lvl_match = re.search(r"(\d+)", style_name)
                lvl = min(6, max(1, int(lvl_match.group(1)))) if lvl_match else 1
                items.append(("heading", txt, lvl, None, None))
            else:
                items.append(("text", txt, None, None, None))
        elif tag.endswith("}tbl"):
            tbl = Table(child, doc)
            raw_rows = [[cell.text for cell in row.cells] for row in tbl.rows]
            grid, formatted = _format_grid_rows(raw_rows)
            if grid and formatted:
                items.append(("table", formatted, None, grid, None))

    return _chunk_items_into_pages(
        items,
        page_prefix="page",
        source="office_xml",
        explicit_breaks=explicit_breaks,
    )


def _extract_pptx_sync(path: Path) -> list[ExtractedPage]:
    from pptx import Presentation
    from pptx.enum.shapes import MSO_SHAPE_TYPE

    group_shape_type = MSO_SHAPE_TYPE.GROUP
    prs = Presentation(str(path))
    slide_w = float(prs.slide_width or _SLIDE_WIDTH)
    slide_h = float(prs.slide_height or _SLIDE_HEIGHT)
    pages: list[ExtractedPage] = []

    for idx, slide in enumerate(prs.slides, start=1):
        items: list[
            tuple[BlockType, str, int | None, list[list[str]] | None, CitationZone | None]
        ] = []
        title_shape = getattr(slide.shapes, "title", None)
        ordered_shapes = sorted(
            slide.shapes,
            key=lambda s: (int(getattr(s, "top", 0) or 0), int(getattr(s, "left", 0) or 0)),
        )

        def _flatten(shapes: Any, anchor: Any | None) -> Any:
            # Grouped shapes keep their text in nested .shapes; child offsets live in the group's
            # own coordinate space, so anchor citation zones on the outermost group's box.
            for s in shapes:
                nested = getattr(s, "shapes", None)
                if nested is not None and getattr(s, "shape_type", None) == group_shape_type:
                    yield from _flatten(nested, anchor if anchor is not None else s)
                else:
                    yield s, (anchor if anchor is not None else s)

        for shp, geom in _flatten(ordered_shapes, None):
            zone: CitationZone | None = None
            try:
                sx = _clamp01(float(geom.left) / slide_w)
                sy = _clamp01(float(geom.top) / slide_h)
                sw = min(_clamp01(1.0 - sx), max(0.02, _clamp01(float(geom.width) / slide_w)))
                sh = min(_clamp01(1.0 - sy), max(0.02, _clamp01(float(geom.height) / slide_h)))
                if sw > 0 and sh > 0:
                    zone = CitationZone(x=sx, y=sy, width=sw, height=sh)
            except (TypeError, ValueError, ZeroDivisionError):
                zone = None

            if getattr(shp, "has_table", False):
                tbl = shp.table
                raw_rows = [[cell.text for cell in row.cells] for row in tbl.rows]
                grid, formatted = _format_grid_rows(raw_rows)
                if grid and formatted:
                    items.append(("table", formatted, None, grid, zone))
            elif getattr(shp, "has_text_frame", False):
                lines = [
                    _WHITESPACE_RE.sub(" ", p.text or "").strip() for p in shp.text_frame.paragraphs
                ]
                joined = "\n".join(line for line in lines if line)
                if not joined:
                    continue
                is_title = title_shape is not None and shp == title_shape
                items.append(
                    (
                        "heading" if is_title else "text",
                        joined,
                        1 if is_title else None,
                        None,
                        zone,
                    )
                )

        if getattr(slide, "has_notes_slide", False):
            notes_tf = getattr(slide.notes_slide, "notes_text_frame", None)
            if notes_tf is not None:
                notes_txt = _WHITESPACE_RE.sub(" ", notes_tf.text or "").strip()
                if notes_txt:
                    items.append(("caption", f"Speaker notes: {notes_txt}", None, None, None))

        pages.append(
            _build_page_from_items(
                items,
                page_number=idx,
                page_or_image_id=f"slide-{idx}",
                width=_SLIDE_WIDTH,
                height=_SLIDE_HEIGHT,
                source="office_xml",
            )
        )

    return [p for p in pages if p.blocks]


def _extract_xlsx_sync(path: Path) -> list[ExtractedPage]:
    from openpyxl import load_workbook

    wb = load_workbook(filename=str(path), read_only=True, data_only=True)
    pages: list[ExtractedPage] = []
    try:
        for sheet_name in wb.sheetnames:
            ws = wb[sheet_name]
            raw_rows: list[list[object]] = []
            for row_idx, row in enumerate(
                ws.iter_rows(max_col=_MAX_SPREADSHEET_COLS, values_only=True), start=1
            ):
                if row_idx > _MAX_SPREADSHEET_ROWS_PER_SHEET:
                    break
                if any(cell is not None and str(cell).strip() != "" for cell in row):
                    raw_rows.append(list(row))

            grid, _ = _format_grid_rows(raw_rows)
            if not grid:
                continue

            header = grid[0] if len(grid) > 1 else None
            data_rows = grid[1:] if header else grid
            chunks = [
                data_rows[i : i + _ROWS_PER_TABLE_PAGE]
                for i in range(0, len(data_rows), _ROWS_PER_TABLE_PAGE)
            ] or [[]]
            for sub_idx, chunk_rows in enumerate(chunks, start=1):
                table_slice = [header, *chunk_rows] if header else chunk_rows
                formatted = "\n".join(" | ".join(r) for r in table_slice)
                sheet_title = (
                    f"Sheet: {sheet_name}"
                    if len(chunks) == 1
                    else f"Sheet: {sheet_name} (part {sub_idx}/{len(chunks)})"
                )
                pno = len(pages) + 1
                pages.append(
                    _build_page_from_items(
                        [
                            ("heading", sheet_title, 1, None, None),
                            ("table", formatted, None, table_slice, None),
                        ],
                        page_number=pno,
                        page_or_image_id=f"sheet-{pno}",
                        width=_DEFAULT_PAGE_WIDTH,
                        height=_DEFAULT_PAGE_HEIGHT,
                        source="office_xml",
                    )
                )
    finally:
        wb.close()
    return pages


def _odf_element_text(el: ET.Element) -> str:
    return _WHITESPACE_RE.sub(" ", "".join(el.itertext())).strip()


def _extract_odf_table(tbl_el: ET.Element) -> tuple[list[list[str]], str]:
    raw_rows: list[list[str]] = []
    for row_el in tbl_el.findall(f".//{{{_ODF_TABLE_NS}}}table-row"):
        cells: list[str] = []
        for cell_el in row_el.findall(f"./{{{_ODF_TABLE_NS}}}table-cell"):
            repeat_raw = cell_el.get(f"{{{_ODF_TABLE_NS}}}number-columns-repeated")
            repeat = min(16, int(repeat_raw)) if repeat_raw and repeat_raw.isdigit() else 1
            txt = _odf_element_text(cell_el)
            if txt or len(cells) < 20:
                cells.extend([txt] * repeat)
        while cells and cells[-1] == "":
            cells.pop()
        if any(cells):
            raw_rows.append(cells)
        if len(raw_rows) >= _MAX_SPREADSHEET_ROWS_PER_SHEET:
            break
    return _format_grid_rows(raw_rows)


def _extract_opendocument_sync(path: Path, kind: str) -> list[ExtractedPage]:
    with zipfile.ZipFile(path, "r") as zf:
        xml_bytes = _safe_read_zip_member(zf, "content.xml")
    root = ET.fromstring(xml_bytes)

    if kind == "odp":
        draw_pages = root.findall(f".//{{{_ODF_DRAW_NS}}}page")
        pages: list[ExtractedPage] = []
        for idx, slide_el in enumerate(draw_pages, start=1):
            items: list[
                tuple[BlockType, str, int | None, list[list[str]] | None, CitationZone | None]
            ] = []
            for h_el in slide_el.findall(f".//{{{_ODF_TEXT_NS}}}h"):
                txt = _odf_element_text(h_el)
                if txt:
                    items.append(("heading", txt, 1, None, None))
            for p_el in slide_el.findall(f".//{{{_ODF_TEXT_NS}}}p"):
                txt = _odf_element_text(p_el)
                if txt:
                    items.append(("text", txt, None, None, None))
            for tbl_el in slide_el.findall(f".//{{{_ODF_TABLE_NS}}}table"):
                grid, fmt = _extract_odf_table(tbl_el)
                if grid and fmt:
                    items.append(("table", fmt, None, grid, None))
            if items:
                pages.append(
                    _build_page_from_items(
                        items,
                        page_number=idx,
                        page_or_image_id=f"slide-{idx}",
                        width=_SLIDE_WIDTH,
                        height=_SLIDE_HEIGHT,
                        source="opendocument",
                    )
                )
        return pages

    if kind == "ods":
        sheet_els = root.findall(f".//{{{_ODF_TABLE_NS}}}table")
        pages = []
        for sheet_el in sheet_els:
            name = sheet_el.get(f"{{{_ODF_TABLE_NS}}}name") or f"Sheet {len(pages) + 1}"
            grid, fmt = _extract_odf_table(sheet_el)
            if grid and fmt:
                pno = len(pages) + 1
                pages.append(
                    _build_page_from_items(
                        [
                            ("heading", f"Sheet: {name}", 1, None, None),
                            ("table", fmt, None, grid, None),
                        ],
                        page_number=pno,
                        page_or_image_id=f"sheet-{pno}",
                        width=_DEFAULT_PAGE_WIDTH,
                        height=_DEFAULT_PAGE_HEIGHT,
                        source="opendocument",
                    )
                )
        return pages

    # ODT document flow
    items_odt: list[
        tuple[BlockType, str, int | None, list[list[str]] | None, CitationZone | None]
    ] = []
    found_body = root.find(f".//{{{_ODF_TEXT_NS}}}h/..")
    body_text = found_body if found_body is not None else root
    for child in list(body_text):
        if child.tag == f"{{{_ODF_TEXT_NS}}}h":
            txt = _odf_element_text(child)
            if txt:
                lvl_raw = child.get(f"{{{_ODF_TEXT_NS}}}outline-level")
                lvl = min(6, max(1, int(lvl_raw))) if lvl_raw and lvl_raw.isdigit() else 1
                items_odt.append(("heading", txt, lvl, None, None))
        elif child.tag == f"{{{_ODF_TEXT_NS}}}p":
            txt = _odf_element_text(child)
            if txt:
                items_odt.append(("text", txt, None, None, None))
        elif child.tag == f"{{{_ODF_TABLE_NS}}}table":
            grid, fmt = _extract_odf_table(child)
            if grid and fmt:
                items_odt.append(("table", fmt, None, grid, None))
    if not items_odt:
        for p_el in root.findall(f".//{{{_ODF_TEXT_NS}}}p"):
            txt = _odf_element_text(p_el)
            if txt:
                items_odt.append(("text", txt, None, None, None))
    return _chunk_items_into_pages(items_odt, page_prefix="page", source="opendocument")


def _decode_text_bytes(raw: bytes) -> str:
    for enc in ("utf-8-sig", "utf-8", "cp1252", "latin-1"):
        try:
            return raw.decode(enc)
        except UnicodeDecodeError:
            continue
    return raw.decode("utf-8", errors="replace")


def _extract_structured_text_sync(path: Path, kind: str) -> list[ExtractedPage]:
    raw_text = _decode_text_bytes(path.read_bytes())
    if not raw_text.strip():
        return []

    if kind == "csv":
        sample = raw_text[:4096]
        dialect: Any = csv.excel
        with contextlib.suppress(csv.Error):
            dialect = csv.Sniffer().sniff(sample, delimiters=",;\t|")
        reader = csv.reader(io.StringIO(raw_text), dialect=dialect)
        rows = [row for idx, row in enumerate(reader) if idx < _MAX_SPREADSHEET_ROWS_PER_SHEET]
        grid, _ = _format_grid_rows(rows)
        if not grid:
            return []
        header = grid[0] if len(grid) > 1 else None
        data_rows = grid[1:] if header else grid
        chunks = [
            data_rows[i : i + _ROWS_PER_TABLE_PAGE]
            for i in range(0, len(data_rows), _ROWS_PER_TABLE_PAGE)
        ] or [[]]
        pages: list[ExtractedPage] = []
        for idx, chunk in enumerate(chunks, start=1):
            slice_rows = [header, *chunk] if header else chunk
            table_text = "\n".join(" | ".join(r) for r in slice_rows)
            pages.append(
                _build_page_from_items(
                    [("table", table_text, None, slice_rows, None)],
                    page_number=idx,
                    page_or_image_id=f"sheet-{idx}",
                    width=_DEFAULT_PAGE_WIDTH,
                    height=_DEFAULT_PAGE_HEIGHT,
                    source="structured_text",
                )
            )
        return pages

    items: list[tuple[BlockType, str, int | None, list[list[str]] | None, CitationZone | None]] = []
    if kind == "markdown":
        lines = raw_text.splitlines()
        i = 0
        para_buf: list[str] = []

        def _flush_para() -> None:
            if para_buf:
                joined = _WHITESPACE_RE.sub(" ", " ".join(para_buf)).strip()
                if joined:
                    items.append(("text", joined, None, None, None))
                para_buf.clear()

        while i < len(lines):
            line = lines[i]
            h_match = _MD_HEADING_RE.match(line)
            if h_match:
                _flush_para()
                items.append(
                    ("heading", h_match.group(2).strip(), len(h_match.group(1)), None, None)
                )
                i += 1
                continue
            if "|" in line and i + 1 < len(lines) and _MD_TABLE_SEP_RE.match(lines[i + 1]):
                _flush_para()
                tbl_lines = [line]
                j = i + 2
                while j < len(lines) and "|" in lines[j] and lines[j].strip():
                    tbl_lines.append(lines[j])
                    j += 1
                raw_rows = [
                    [cell.strip() for cell in row.strip().strip("|").split("|")]
                    for row in tbl_lines
                ]
                grid, fmt = _format_grid_rows(raw_rows)
                if grid and fmt:
                    items.append(("table", fmt, None, grid, None))
                i = j
                continue
            if not line.strip():
                _flush_para()
                i += 1
                continue
            para_buf.append(line.strip())
            i += 1
        _flush_para()
    else:
        for para in re.split(r"\r?\n\s*\r?\n", raw_text):
            cleaned = _WHITESPACE_RE.sub(" ", para).strip()
            if cleaned:
                items.append(("text", cleaned, None, None, None))

    return _chunk_items_into_pages(items, page_prefix="page", source="structured_text")


def _extract_ole2_legacy_sync(path: Path) -> list[ExtractedPage]:
    soffice = shutil.which("libreoffice") or shutil.which("soffice")
    if soffice:
        suffix = path.suffix.lower()
        target_ext = {".doc": "docx", ".ppt": "pptx", ".xls": "xlsx"}.get(suffix, "docx")
        with tempfile.TemporaryDirectory(prefix="orvia-ole2-") as tmpdir:
            try:
                proc = subprocess.run(
                    [
                        soffice,
                        "--headless",
                        "--convert-to",
                        target_ext,
                        "--outdir",
                        tmpdir,
                        str(path),
                    ],
                    capture_output=True,
                    timeout=30,
                    check=False,
                )
            except (subprocess.TimeoutExpired, OSError):
                # Conversion hung or could not start: fall back to binary string scraping below.
                proc = None
            converted = Path(tmpdir) / f"{path.stem}.{target_ext}"
            if proc is not None and proc.returncode == 0 and converted.is_file():
                if target_ext == "docx":
                    return _extract_docx_sync(converted)
                if target_ext == "pptx":
                    return _extract_pptx_sync(converted)
                return _extract_xlsx_sync(converted)

    raw = path.read_bytes()
    snippets: list[str] = []
    seen: set[str] = set()
    for match in _UTF16LE_RUN_RE.finditer(raw):
        txt = _WHITESPACE_RE.sub(" ", match.group(0).decode("utf-16le", errors="ignore")).strip()
        if len(txt) >= 8 and any(ch.isalpha() for ch in txt) and txt not in seen:
            seen.add(txt)
            snippets.append(txt)
    if not snippets:
        for match in _ASCII_RUN_RE.finditer(raw):
            txt = _WHITESPACE_RE.sub(" ", match.group(0).decode("latin-1", errors="ignore")).strip()
            if len(txt) >= 8 and sum(c.isalpha() for c in txt) >= 4 and txt not in seen:
                seen.add(txt)
                snippets.append(txt)
    items: list[tuple[BlockType, str, int | None, list[list[str]] | None, CitationZone | None]] = [
        ("text", s, None, None, None) for s in snippets
    ]
    return _chunk_items_into_pages(items, page_prefix="page", source="office_legacy")


def extract_office_or_text_sync(path: Path, *, kind: str, mime_type: str) -> DocumentParseResult:
    """Extract structured reading-order pages from Office, OpenDocument, Text, and OLE2 files."""
    started = time.perf_counter()
    if kind not in _SUPPORTED_KINDS:
        raise UnsupportedDocumentFormatError(mime_type)
    try:
        if kind == "docx":
            pages = _extract_docx_sync(path)
        elif kind == "pptx":
            pages = _extract_pptx_sync(path)
        elif kind == "xlsx":
            pages = _extract_xlsx_sync(path)
        elif kind in {"odt", "ods", "odp"}:
            pages = _extract_opendocument_sync(path, kind)
        elif kind in {"txt", "md", "csv"}:
            text_kind = "csv" if kind == "csv" else ("markdown" if kind == "md" else "txt")
            pages = _extract_structured_text_sync(path, text_kind)
        else:
            pages = _extract_ole2_legacy_sync(path)
    except (JobProcessingError, OSError, MemoryError):
        # Already classified, or an environment fault (disk/IO/memory) worth retrying.
        raise
    except Exception as exc:
        # Parsing a verified local file is deterministic: a corrupt/truncated container fails
        # identically on every retry, so report it permanently instead of burning attempts.
        raise DocumentCorruptedError(
            f"Could not parse {kind} document: {type(exc).__name__}",
        ) from exc

    elapsed_ms = round((time.perf_counter() - started) * 1000.0, 2)
    confs = [p.mean_confidence for p in pages if p.mean_confidence is not None]
    mean_conf = round(sum(confs) / len(confs), 4) if confs else None

    _logger.info(
        "Extracted structured non-PDF document",
        extra={
            "request_id": get_request_id(),
            "stage": "office_text_extraction",
            "result": "ok",
            "format_kind": kind,
            "page_count": len(pages),
            "duration_ms": elapsed_ms,
        },
    )
    return DocumentParseResult(
        pages=pages,
        page_count=len(pages),
        native_pages_count=len(pages),
        ocr_routed_pages_count=0,
        ocr_completed_pages_count=0,
        mean_ocr_confidence=mean_conf,
        elapsed_ms=elapsed_ms,
    )


async def extract_office_or_text(
    path: Path,
    *,
    kind: str,
    mime_type: str,
) -> DocumentParseResult:
    """Async thread-offloaded extraction for Office, OpenDocument, Text, and OLE2 formats."""
    return await asyncio.to_thread(
        extract_office_or_text_sync,
        path,
        kind=kind,
        mime_type=mime_type,
    )
