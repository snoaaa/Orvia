"""Native PDF text, heading, table, and 0..1 bounding-box extractor using pdfplumber (#228)."""

from __future__ import annotations

import asyncio
import re
import statistics
import time
from collections.abc import Sequence
from pathlib import Path
from typing import Any

from orvia_rag.contracts import LanguageCode
from orvia_rag.core.config import RagSettings
from orvia_rag.indexing_pipeline.parsing_ocr.geometry import (
    merge_lines_into_blocks,
    normalize_bbox_to_citation_zone,
    point_in_bbox,
    sort_blocks_reading_order,
)
from orvia_rag.indexing_pipeline.parsing_ocr.models import (
    DocumentParseResult,
    ExtractedBlock,
    ExtractedPage,
    OcrRouteReason,
    PageOcrHandler,
    PdfExtractionError,
)
from orvia_rag.support.observability import get_logger, get_request_id

_logger = get_logger("orvia_rag.parsing.native_pdf")

_CID_TOKEN_RE = re.compile(r"\(cid:\d+\)")
_WHITESPACE_RE = re.compile(r"\s+")
_WORD_RE = re.compile(r"[0-9A-Za-zÀ-ÖØ-öø-ÿŒœ]+", re.UNICODE)
_HEADING_NUMBERED_RE = re.compile(
    r"^(?:chapitre|article|section|annexe|partie|titre|chapter|part|appendix|"
    r"rule|regulation|procedure)\b|\d+(?:\.\d+){0,3}[\).:\s-]+[A-ZÀ-ÖØ-Þ]",
    re.IGNORECASE,
)


def _is_bold_font(fontname: str | None) -> bool:
    if not fontname:
        return False
    lowered = fontname.lower()
    bold_markers = ("bold", "black", "heavy", "demi", "semibold", "-bd")
    return any(marker in lowered for marker in bold_markers)


def _clean_cell_text(raw: object) -> str:
    if raw is None:
        return ""
    return _WHITESPACE_RE.sub(" ", str(raw)).strip()


def _format_table_rows(raw_rows: Sequence[Sequence[object]]) -> tuple[list[list[str]], str]:
    """Convert raw table cell grids into normalized 2D rows and readable pipe text rows."""
    cleaned_rows: list[list[str]] = []
    for row in raw_rows:
        cells = [_clean_cell_text(cell) for cell in row]
        if any(cells):
            cleaned_rows.append(cells)

    if not cleaned_rows:
        return [], ""

    col_count = max(len(r) for r in cleaned_rows)
    padded_rows = [r + [""] * (col_count - len(r)) for r in cleaned_rows]

    # Trim columns that are completely empty across every row.
    keep_cols = [c for c in range(col_count) if any(r[c] for r in padded_rows)]
    if not keep_cols:
        return [], ""

    final_rows = [[r[c] for c in keep_cols] for r in padded_rows]
    # Require >= 2 rows and >= 2 columns so decorative borders are not treated as tables.
    if len(final_rows) < 2 or len(keep_cols) < 2:
        return [], ""
    readable_lines = [" | ".join(cell for cell in row) for row in final_rows]
    return final_rows, "\n".join(readable_lines)


def _split_row_words_by_gutter(
    row_words: list[dict[str, Any]],
) -> list[list[dict[str, Any]]]:
    """Split horizontally separated column segments on the same baseline without breaking prose."""
    if len(row_words) <= 1:
        return [row_words] if row_words else []
    ordered = sorted(row_words, key=lambda w: float(w["x0"]))
    segments: list[list[dict[str, Any]]] = [[ordered[0]]]
    for word in ordered[1:]:
        prev = segments[-1][-1]
        gap = float(word["x0"]) - float(prev["x1"])
        word_h = max(6.0, float(prev["bottom"]) - float(prev["top"]))
        gutter_threshold = max(24.0, word_h * 2.5)
        if gap > gutter_threshold:
            segments.append([word])
        else:
            segments[-1].append(word)
    return segments


def _detect_heading(
    *,
    text: str,
    font_size: float | None,
    median_body_size: float | None,
    is_bold: bool,
    scale_ratio: float,
) -> tuple[bool, int | None]:
    stripped = text.strip()
    if not stripped or len(stripped) > 140:
        return False, None

    if (
        font_size is not None
        and median_body_size is not None
        and median_body_size > 0.0
        and font_size >= median_body_size * scale_ratio
    ):
        if font_size >= median_body_size * (scale_ratio + 0.25):
            return True, 1
        return True, 2

    if (
        is_bold
        and not stripped.endswith((",", ";"))
        and len(stripped) <= 95
        and (_HEADING_NUMBERED_RE.match(stripped) or len(stripped.split()) <= 10)
    ):
        return True, 2 if len(stripped.split()) <= 6 else 3

    return False, None


def _broken_glyph_ratio(text: str) -> float:
    """Estimate the fraction of extracted characters representing broken PDF CMap glyphs."""
    stripped = _WHITESPACE_RE.sub("", text)
    if not stripped:
        return 0.0
    cid_chars = sum(len(m.group(0)) for m in _CID_TOKEN_RE.finditer(stripped))
    replacement_chars = stripped.count("\ufffd")
    control_chars = sum(1 for ch in stripped if ord(ch) < 32)
    return min(1.0, (cid_chars + replacement_chars + control_chars) / len(stripped))


class NativePdfExtractor:
    """DeepDoc-inspired native PDF extractor using pdfplumber with pypdf fallback & OCR triage."""

    def __init__(
        self,
        *,
        min_chars_for_native_page: int = 20,
        min_words_for_native_page: int = 3,
        broken_glyph_ratio_threshold: float = 0.25,
        heading_font_scale_ratio: float = 1.15,
        image_dominant_area_ratio: float = 0.40,
        image_dominant_max_chars: int = 80,
    ) -> None:
        self._min_chars = max(0, min_chars_for_native_page)
        self._min_words = max(0, min_words_for_native_page)
        self._broken_threshold = broken_glyph_ratio_threshold
        self._heading_scale = heading_font_scale_ratio
        self._img_area_ratio = image_dominant_area_ratio
        self._img_max_chars = image_dominant_max_chars

    @classmethod
    def from_settings(cls, settings: RagSettings) -> NativePdfExtractor:
        """Instantiate NativePdfExtractor configured from RagSettings."""
        return cls(
            min_chars_for_native_page=settings.pdf_min_chars_for_native_page,
            min_words_for_native_page=settings.pdf_min_words_for_native_page,
            broken_glyph_ratio_threshold=settings.pdf_broken_glyph_ratio_threshold,
            heading_font_scale_ratio=settings.pdf_heading_font_scale_ratio,
            image_dominant_area_ratio=settings.pdf_image_dominant_area_ratio,
            image_dominant_max_chars=settings.pdf_image_dominant_max_chars,
        )

    def _assess_ocr_need(
        self,
        *,
        char_count: int,
        text: str,
        raw_page_chars_len: int,
        page_area: float,
        images: Sequence[dict[str, Any]],
    ) -> tuple[bool, OcrRouteReason | None]:
        if raw_page_chars_len == 0:
            return True, "no_text_layer"

        if _broken_glyph_ratio(text) >= self._broken_threshold:
            return True, "broken_font_encoding"

        visible_chars = len(_WHITESPACE_RE.sub("", text))
        word_count = len(_WORD_RE.findall(text))
        if visible_chars < self._min_chars or word_count < self._min_words:
            return True, "low_text_density"

        if page_area > 0.0 and images and visible_chars <= self._img_max_chars:
            covered_area = 0.0
            for img in images:
                w = float(img.get("width", 0.0) or 0.0)
                h = float(img.get("height", 0.0) or 0.0)
                if w > 0.0 and h > 0.0:
                    covered_area += w * h
            if (covered_area / page_area) >= self._img_area_ratio:
                return True, "low_text_density"

        _ = char_count
        return False, None

    def _extract_single_page_pdfplumber(
        self,
        page: Any,
        page_number: int,
    ) -> ExtractedPage:
        t0 = time.perf_counter()
        page_w = float(page.width or 0.0)
        page_h = float(page.height or 0.0)
        clean_page = page.dedupe_chars()

        # 1. Extract tables first with exact bboxes so table text is never duplicated in prose.
        table_blocks: list[ExtractedBlock] = []
        extracted_tables: list[list[list[str]]] = []
        table_bboxes: list[tuple[float, float, float, float]] = []

        for table_obj in clean_page.find_tables() or []:
            bbox = tuple(float(v) for v in table_obj.bbox)
            raw_rows = table_obj.extract() or []
            rows, readable_table = _format_table_rows(raw_rows)
            if not rows or not readable_table:
                continue
            table_bbox = (bbox[0], bbox[1], bbox[2], bbox[3])
            table_bboxes.append(table_bbox)
            extracted_tables.append(rows)
            table_zone = normalize_bbox_to_citation_zone(
                bbox[0], bbox[1], bbox[2], bbox[3], page_w, page_h
            )
            table_blocks.append(
                ExtractedBlock(
                    text=readable_table,
                    zone=table_zone,
                    block_type="table",
                    confidence=1.0,
                    source="native_pdf",
                    table_rows=tuple(tuple(cell for cell in r) for r in rows),
                )
            )

        # 2. Extract non-table words with typography attributes.
        raw_words: list[dict[str, Any]] = clean_page.extract_words(
            keep_blank_chars=False,
            use_text_flow=True,
            extra_attrs=["fontname", "size"],
        )
        non_table_words: list[dict[str, Any]] = []
        for word in raw_words:
            cx = (float(word["x0"]) + float(word["x1"])) / 2.0
            cy = (float(word["top"]) + float(word["bottom"])) / 2.0
            if any(point_in_bbox(cx, cy, tb, margin=1.5) for tb in table_bboxes):
                continue
            non_table_words.append(word)

        # Fallback: if table detection filtered everything or missed text, ensure raw words exist.
        word_sizes = [
            float(w["size"])
            for w in non_table_words
            if isinstance(w.get("size"), (int, float)) and float(w["size"]) > 0.0
        ]
        median_body_size = statistics.median(word_sizes) if word_sizes else None

        # Group words into visual horizontal lines by vertical coordinate proximity.
        lines_buckets: list[tuple[float, list[dict[str, Any]]]] = []
        for word in non_table_words:
            w_top = float(word["top"])
            w_height = max(4.0, float(word["bottom"]) - w_top)
            line_tol = max(3.5, w_height * 0.45)
            placed = False
            for line_top, bucket in lines_buckets:
                if abs(w_top - line_top) <= line_tol:
                    bucket.append(word)
                    placed = True
                    break
            if not placed:
                lines_buckets.append((w_top, [word]))

        line_blocks: list[ExtractedBlock] = []
        for _, row_words in sorted(lines_buckets, key=lambda pair: pair[0]):
            for seg_words in _split_row_words_by_gutter(row_words):
                line_text = " ".join(str(w["text"]) for w in seg_words).strip()
                if not line_text:
                    continue
                x0 = min(float(w["x0"]) for w in seg_words)
                top = min(float(w["top"]) for w in seg_words)
                x1 = max(float(w["x1"]) for w in seg_words)
                bottom = max(float(w["bottom"]) for w in seg_words)
                zone = normalize_bbox_to_citation_zone(x0, top, x1, bottom, page_w, page_h)

                sizes = [
                    float(w["size"])
                    for w in seg_words
                    if isinstance(w.get("size"), (int, float)) and float(w["size"]) > 0.0
                ]
                line_font_size = statistics.median(sizes) if sizes else None
                bold_count = sum(1 for w in seg_words if _is_bold_font(w.get("fontname")))
                line_is_bold = bold_count > (len(seg_words) / 2.0)

                is_heading, heading_lvl = _detect_heading(
                    text=line_text,
                    font_size=line_font_size,
                    median_body_size=median_body_size,
                    is_bold=line_is_bold,
                    scale_ratio=self._heading_scale,
                )
                line_blocks.append(
                    ExtractedBlock(
                        text=line_text,
                        zone=zone,
                        block_type="heading" if is_heading else "text",
                        confidence=1.0,
                        source="native_pdf",
                        heading_level=heading_lvl,
                        font_size=line_font_size,
                        is_bold=line_is_bold,
                    )
                )

        merged_prose = merge_lines_into_blocks(line_blocks)
        all_blocks = sort_blocks_reading_order([*merged_prose, *table_blocks])
        for idx, block in enumerate(all_blocks):
            block.block_id = f"p{page_number}-b{idx}"

        full_text = "\n".join(b.text for b in all_blocks if b.text.strip()).strip()
        raw_chars_len = len(getattr(clean_page, "chars", ()) or ())
        needs_ocr, ocr_reason = self._assess_ocr_need(
            char_count=len(full_text),
            text=full_text,
            raw_page_chars_len=raw_chars_len,
            page_area=page_w * page_h,
            images=getattr(page, "images", ()) or (),
        )
        elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 2)
        return ExtractedPage(
            page_number=page_number,
            page_or_image_id=f"page-{page_number}",
            width=page_w,
            height=page_h,
            text=full_text,
            blocks=all_blocks,
            tables=extracted_tables,
            source="native_pdf",
            has_text_layer=not needs_ocr and bool(raw_chars_len > 0),
            needs_ocr=needs_ocr,
            ocr_reason=ocr_reason,
            mean_confidence=1.0 if not needs_ocr and full_text else None,
            elapsed_ms=elapsed_ms,
        )

    def _extract_page_pypdf_fallback(
        self,
        pdf_path: Path,
        page_number: int,
    ) -> ExtractedPage:
        from pypdf import PdfReader
        from pypdf.errors import FileNotDecryptedError, PdfReadError

        t0 = time.perf_counter()
        try:
            reader = PdfReader(str(pdf_path))
            if reader.is_encrypted:
                raise PdfExtractionError(
                    "PDF document is encrypted and cannot be indexed.",
                    error_code="RAG_PDF_ENCRYPTED",
                )
            page = reader.pages[page_number - 1]
            raw_text = (page.extract_text() or "").strip()
            media_box = page.mediabox
            page_w = float(media_box.width) if media_box else 0.0
            page_h = float(media_box.height) if media_box else 0.0
        except FileNotDecryptedError as exc:
            raise PdfExtractionError(
                "PDF document is encrypted and cannot be indexed.",
                error_code="RAG_PDF_ENCRYPTED",
            ) from exc
        except PdfReadError as exc:
            raise PdfExtractionError(
                f"Corrupted PDF page {page_number}: {exc}",
                error_code="RAG_PDF_CORRUPTED",
            ) from exc

        lines = [line.strip() for line in raw_text.splitlines() if line.strip()]
        blocks = [
            ExtractedBlock(
                text=line,
                zone=None,
                block_type="text",
                confidence=0.9 if raw_text else None,
                source="pypdf_fallback",
                block_id=f"p{page_number}-b{idx}",
            )
            for idx, line in enumerate(lines)
        ]
        needs_ocr, ocr_reason = self._assess_ocr_need(
            char_count=len(raw_text),
            text=raw_text,
            raw_page_chars_len=len(raw_text),
            page_area=page_w * page_h,
            images=(),
        )
        if not raw_text:
            needs_ocr = True
            ocr_reason = "pdf_extraction_error"
        return ExtractedPage(
            page_number=page_number,
            page_or_image_id=f"page-{page_number}",
            width=page_w,
            height=page_h,
            text=raw_text,
            blocks=blocks,
            tables=[],
            source="pypdf_fallback",
            has_text_layer=not needs_ocr,
            needs_ocr=needs_ocr,
            ocr_reason=ocr_reason,
            mean_confidence=0.9 if not needs_ocr else None,
            elapsed_ms=round((time.perf_counter() - t0) * 1000.0, 2),
        )

    def extract_sync(self, pdf_path: Path | str) -> list[ExtractedPage]:
        """Extract all pages synchronously via pdfplumber with per-page pypdf fallback."""
        import pdfplumber
        from pdfminer.pdfdocument import PDFPasswordIncorrect
        from pdfminer.pdfparser import PDFSyntaxError
        from pypdf import PdfReader
        from pypdf.errors import FileNotDecryptedError, PdfReadError

        path = Path(pdf_path)
        pages: list[ExtractedPage] = []

        try:
            with pdfplumber.open(str(path)) as pdf:
                for page_number, page in enumerate(pdf.pages, start=1):
                    try:
                        pages.append(self._extract_single_page_pdfplumber(page, page_number))
                    except PDFPasswordIncorrect as exc:
                        raise PdfExtractionError(
                            "PDF document is encrypted and cannot be indexed.",
                            error_code="RAG_PDF_ENCRYPTED",
                        ) from exc
                    except Exception:
                        pages.append(self._extract_page_pypdf_fallback(path, page_number))
                return pages
        except PdfExtractionError:
            raise
        except PDFPasswordIncorrect as exc:
            raise PdfExtractionError(
                "PDF document is encrypted and cannot be indexed.",
                error_code="RAG_PDF_ENCRYPTED",
            ) from exc
        except (PDFSyntaxError, OSError, ValueError, Exception) as exc:
            # Attempt full pypdf fallback before declaring the PDF corrupted.
            try:
                reader = PdfReader(str(path))
                if reader.is_encrypted:
                    raise PdfExtractionError(
                        "PDF document is encrypted and cannot be indexed.",
                        error_code="RAG_PDF_ENCRYPTED",
                    ) from exc
                num_pages = len(reader.pages)
                if num_pages == 0:
                    raise PdfExtractionError(
                        "PDF contains zero pages.",
                        error_code="RAG_PDF_CORRUPTED",
                    )
                return [
                    self._extract_page_pypdf_fallback(path, page_no)
                    for page_no in range(1, num_pages + 1)
                ]
            except PdfExtractionError:
                raise
            except FileNotDecryptedError as enc_exc:
                raise PdfExtractionError(
                    "PDF document is encrypted and cannot be indexed.",
                    error_code="RAG_PDF_ENCRYPTED",
                ) from enc_exc
            except (PdfReadError, Exception) as fallback_exc:
                raise PdfExtractionError(
                    f"Failed to parse PDF document: {type(fallback_exc).__name__}",
                    error_code="RAG_PDF_CORRUPTED",
                ) from exc

    async def extract(
        self,
        pdf_path: Path | str,
        *,
        ocr_handler: PageOcrHandler | None = None,
        language_hint: LanguageCode | None = None,
    ) -> DocumentParseResult:
        """Extract native PDF pages and automatically route low-text/scanned pages to OCR."""
        started = time.perf_counter()
        path = Path(pdf_path)
        pages = await asyncio.to_thread(self.extract_sync, path)

        flagged_page_numbers = [p.page_number for p in pages if p.needs_ocr]
        ocr_completed_count = 0

        if flagged_page_numbers and ocr_handler is not None:
            ocr_pages = await ocr_handler.ocr_pdf_pages(
                path,
                flagged_page_numbers,
                language_hint=language_hint,
            )
            updated_pages: list[ExtractedPage] = []
            for page in pages:
                replacement = ocr_pages.get(page.page_number)
                if replacement is not None:
                    replacement.needs_ocr = True
                    if replacement.ocr_reason is None:
                        replacement.ocr_reason = page.ocr_reason
                    updated_pages.append(replacement)
                    ocr_completed_count += 1
                else:
                    updated_pages.append(page)
            pages = updated_pages

        ocr_confs = [
            p.mean_confidence for p in pages if p.needs_ocr and p.mean_confidence is not None
        ]
        mean_ocr_conf = round(sum(ocr_confs) / len(ocr_confs), 4) if ocr_confs else None
        elapsed_ms = round((time.perf_counter() - started) * 1000.0, 2)
        native_count = sum(1 for p in pages if not p.needs_ocr)

        _logger.info(
            "Extracted PDF pages (%s total, %s native, %s routed to OCR)",
            len(pages),
            native_count,
            len(flagged_page_numbers),
            extra={
                "request_id": get_request_id(),
                "stage": "parse_pdf",
                "page_count": len(pages),
                "native_pages_count": native_count,
                "ocr_routed_pages_count": len(flagged_page_numbers),
                "ocr_completed_pages_count": ocr_completed_count,
                "duration_ms": elapsed_ms,
                "result": "ok",
            },
        )
        return DocumentParseResult(
            pages=pages,
            page_count=len(pages),
            native_pages_count=native_count,
            ocr_routed_pages_count=len(flagged_page_numbers),
            ocr_completed_pages_count=ocr_completed_count,
            mean_ocr_confidence=mean_ocr_conf,
            vision_flagged_pages=[p.page_number for p in pages if p.needs_vision_fallback],
            elapsed_ms=elapsed_ms,
        )
