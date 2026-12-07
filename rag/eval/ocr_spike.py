"""Comparative OCR and PDF text extraction spike harness (#208, §5.2, §4.1).

Adapts InfiniFlow RAGFlow DeepDoc patterns:
- Machine-readable PDF character/line extraction via ``pdfplumber`` (``dedupe_chars``,
  table extraction, and top-left ``0..1`` bounding box normalization).
- Reading-order sorting (``sort_Y_firstly``) and vertical line-to-block consolidation
  (inspired by ``deepdoc/vision/recognizer.py`` and ``_concat_downward``).
- ONNX-based detection + recognition (``RapidOCR`` Latin vs default), ``PaddleOCR``,
  and ``Tesseract`` (``fra+eng``), plus ``PyMuPDF`` (AGPL) and ``pypdf`` baselines.

All heavy optional packages are imported lazily so core ``orvia_rag`` unit tests run
with zero extra runtime bloat.
"""

from __future__ import annotations

import argparse
import io
import json
import os
import platform
import re
import statistics
import subprocess
import sys
import tempfile
import time
import unicodedata
from collections import Counter
from collections.abc import Callable
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any, Literal

if sys.platform != "win32":  # pragma: no cover
    import resource
else:
    resource = None

from PIL import Image, ImageOps

try:
    from pillow_heif import register_heif_opener
except ImportError:  # pragma: no cover - eval extra optional at runtime
    register_heif_opener = None  # type: ignore[assignment]

from orvia_rag.contracts import CitationZone
from orvia_rag.eval.corpus import (
    CorpusDocumentPage,
    CorpusDocumentSpec,
    load_sample_corpus,
)

_WHITESPACE_RE = re.compile(r"\s+")
_WORD_RE = re.compile(r"[0-9A-Za-zÀ-ÖØ-öø-ÿŒœ]+", re.UNICODE)
_FRENCH_DIACRITICS = frozenset("àâäéèêëîïôöùûüÿçœæÀÂÄÉÈÊËÎÏÔÖÙÛÜŸÇŒÆ")


EngineKind = Literal["native_pdf", "ocr"]


@dataclass(frozen=True)
class ExtractedBlock:
    """One extracted text block or line with normalized 0..1 page geometry."""

    text: str
    zone: CitationZone | None = None
    confidence: float | None = None
    block_type: Literal["text", "table"] = "text"


@dataclass(frozen=True)
class PageExtractionResult:
    """Structured per-page output produced by an extraction engine."""

    page_number: int
    text: str
    blocks: list[ExtractedBlock] = field(default_factory=list)
    tables: list[list[list[str]]] = field(default_factory=list)
    elapsed_seconds: float = 0.0
    mean_confidence: float | None = None
    has_text_layer: bool = True


@dataclass(frozen=True)
class PageAccuracyMetrics:
    """Accuracy and spatial fidelity metrics for one page against #207 ground truth."""

    filename: str
    page_number: int
    fmt: str
    language: str
    char_accuracy: float
    word_accuracy: float
    token_recall: float
    token_f1: float
    accent_f1: float
    zone_valid_rate: float
    raw_box_mean_iou: float
    merged_box_mean_iou: float
    box_containment_rate: float
    table_cell_recall: float | None
    elapsed_seconds: float
    mean_confidence: float | None
    extracted_char_count: int
    reference_char_count: int


def normalize_for_eval(text: str) -> str:
    """Normalize Unicode compatibility forms and collapse whitespace."""
    nfkc = unicodedata.normalize("NFKC", text)
    return _WHITESPACE_RE.sub(" ", nfkc).strip()


def compute_levenshtein(seq_a: str | list[str], seq_b: str | list[str]) -> int:
    """Compute space-efficient Levenshtein edit distance on chars or token lists."""
    len_a = len(seq_a)
    len_b = len(seq_b)
    if len_a == 0:
        return len_b
    if len_b == 0:
        return len_a
    if len_a < len_b:
        return compute_levenshtein(seq_b, seq_a)

    prev = list(range(len_b + 1))
    for i, item_a in enumerate(seq_a, start=1):
        curr = [i]
        for j, item_b in enumerate(seq_b, start=1):
            cost = 0 if item_a == item_b else 1
            curr.append(min(curr[-1] + 1, prev[j] + 1, prev[j - 1] + cost))
        prev = curr
    return prev[-1]


def compute_cer(reference: str, hypothesis: str) -> float:
    """Return Character Error Rate (clamped to >= 0.0; lower is better)."""
    ref = normalize_for_eval(reference)
    hyp = normalize_for_eval(hypothesis)
    if not ref:
        return 0.0 if not hyp else 1.0
    return compute_levenshtein(ref, hyp) / len(ref)


def compute_wer(reference: str, hypothesis: str) -> float:
    """Return Word Error Rate (case-preserved normalized whitespace split)."""
    ref_words = normalize_for_eval(reference).split()
    hyp_words = normalize_for_eval(hypothesis).split()
    if not ref_words:
        return 0.0 if not hyp_words else 1.0
    return compute_levenshtein(ref_words, hyp_words) / len(ref_words)


def compute_token_f1_and_recall(reference: str, hypothesis: str) -> tuple[float, float]:
    """Return (token_f1, reference_token_recall) preserving word/number matching."""
    ref_tokens = [
        m.group(0).lower() for m in _WORD_RE.finditer(unicodedata.normalize("NFKC", reference))
    ]
    hyp_tokens = [
        m.group(0).lower() for m in _WORD_RE.finditer(unicodedata.normalize("NFKC", hypothesis))
    ]
    if not ref_tokens and not hyp_tokens:
        return (1.0, 1.0)
    if not ref_tokens or not hyp_tokens:
        return (0.0, 0.0 if ref_tokens else 1.0)
    ref_counts = Counter(ref_tokens)
    hyp_counts = Counter(hyp_tokens)
    overlap = sum((ref_counts & hyp_counts).values())
    if overlap == 0:
        return (0.0, 0.0)
    precision = overlap / len(hyp_tokens)
    recall = overlap / len(ref_tokens)
    return (2.0 * precision * recall / (precision + recall), recall)


def compute_token_f1(reference: str, hypothesis: str) -> float:
    """Compute multiset token F1 (measures keyword/number retention regardless of line order)."""
    return compute_token_f1_and_recall(reference, hypothesis)[0]


def compute_accent_f1(reference: str, hypothesis: str) -> float:
    """Compute multiset F1 strictly across French diacritic characters."""
    ref_acc = Counter(
        ch for ch in unicodedata.normalize("NFC", reference) if ch in _FRENCH_DIACRITICS
    )
    hyp_acc = Counter(
        ch for ch in unicodedata.normalize("NFC", hypothesis) if ch in _FRENCH_DIACRITICS
    )
    total_ref = sum(ref_acc.values())
    total_hyp = sum(hyp_acc.values())
    if total_ref == 0:
        return 1.0 if total_hyp == 0 else max(0.0, 1.0 - total_hyp * 0.05)
    if total_hyp == 0:
        return 0.0
    overlap = sum((ref_acc & hyp_acc).values())
    if overlap == 0:
        return 0.0
    precision = overlap / total_hyp
    recall = overlap / total_ref
    return 2.0 * precision * recall / (precision + recall)


def normalize_bbox_to_citation_zone(
    x0: float,
    top: float,
    x1: float,
    bottom: float,
    page_width: float,
    page_height: float,
) -> CitationZone | None:
    """Normalize top-left coordinates to clamped [0..1] CitationZone per Orvia contract (#119)."""
    if page_width <= 0.0 or page_height <= 0.0:
        return None
    nx0 = max(0.0, min(1.0, x0 / page_width))
    ny0 = max(0.0, min(1.0, top / page_height))
    nx1 = max(0.0, min(1.0, x1 / page_width))
    ny1 = max(0.0, min(1.0, bottom / page_height))
    width = round(nx1 - nx0, 6)
    height = round(ny1 - ny0, 6)
    if width <= 1e-6 or height <= 1e-6:
        return None
    nx0_r = round(nx0, 6)
    ny0_r = round(ny0, 6)
    # Clamp rounding drift so x + width <= 1.0 and y + height <= 1.0 strictly hold.
    if nx0_r + width > 1.0:
        width = max(1e-6, round(1.0 - nx0_r, 6))
    if ny0_r + height > 1.0:
        height = max(1e-6, round(1.0 - ny0_r, 6))
    if width <= 1e-6 or height <= 1e-6:
        return None
    return CitationZone(x=nx0_r, y=ny0_r, width=width, height=height)


def compute_zone_iou(zone_a: CitationZone, zone_b: CitationZone) -> float:
    """Return Intersection-over-Union between two normalized 0..1 CitationZone boxes."""
    ax2 = zone_a.x + zone_a.width
    ay2 = zone_a.y + zone_a.height
    bx2 = zone_b.x + zone_b.width
    by2 = zone_b.y + zone_b.height

    ix1 = max(zone_a.x, zone_b.x)
    iy1 = max(zone_a.y, zone_b.y)
    ix2 = min(ax2, bx2)
    iy2 = min(ay2, by2)
    inter = max(0.0, ix2 - ix1) * max(0.0, iy2 - iy1)
    if inter <= 0.0:
        return 0.0
    union = zone_a.width * zone_a.height + zone_b.width * zone_b.height - inter
    return inter / union if union > 0.0 else 0.0


def union_zones(zones: list[CitationZone]) -> CitationZone | None:
    """Return the enclosing normalized bounding box over multiple CitationZones."""
    if not zones:
        return None
    x0 = min(z.x for z in zones)
    y0 = min(z.y for z in zones)
    x1 = max(z.x + z.width for z in zones)
    y1 = max(z.y + z.height for z in zones)
    return normalize_bbox_to_citation_zone(x0, y0, x1, y1, 1.0, 1.0)


def sort_blocks_reading_order(
    blocks: list[ExtractedBlock],
    *,
    line_tol: float = 0.012,
) -> list[ExtractedBlock]:
    """Sort blocks top-to-bottom, grouping horizontal neighbors per RAGFlow sort_Y_firstly."""
    if len(blocks) <= 1:
        return list(blocks)

    with_geo = [b for b in blocks if b.zone is not None]
    without_geo = [b for b in blocks if b.zone is None]
    with_geo.sort(key=lambda b: (b.zone.y if b.zone else 0.0, b.zone.x if b.zone else 0.0))

    rows: list[list[ExtractedBlock]] = []
    for block in with_geo:
        assert block.zone is not None
        if not rows:
            rows.append([block])
            continue
        prev_row_y = sum(item.zone.y for item in rows[-1] if item.zone is not None) / len(rows[-1])
        prev_row_h = max(item.zone.height for item in rows[-1] if item.zone is not None)
        adaptive_tol = max(line_tol, prev_row_h * 0.55)
        if abs(block.zone.y - prev_row_y) <= adaptive_tol:
            rows[-1].append(block)
        else:
            rows.append([block])

    ordered: list[ExtractedBlock] = []
    for row in rows:
        row.sort(key=lambda b: b.zone.x if b.zone else 0.0)
        ordered.extend(row)
    ordered.extend(without_geo)
    return ordered


def merge_lines_into_blocks(lines: list[ExtractedBlock]) -> list[ExtractedBlock]:
    """Consolidate adjacent lines into paragraph blocks (RAGFlow _concat_downward style)."""
    positioned = sort_blocks_reading_order(lines)
    if len(positioned) <= 1:
        return positioned

    heights = [b.zone.height for b in positioned if b.zone is not None and b.zone.height > 0]
    median_h = statistics.median(heights) if heights else 0.02

    merged: list[ExtractedBlock] = []
    acc_texts: list[str] = []
    acc_zones: list[CitationZone] = []
    acc_confs: list[float] = []

    def _flush() -> None:
        if not acc_texts:
            return
        combined_text = "\n".join(acc_texts).strip()
        combined_zone = union_zones(acc_zones) if acc_zones else None
        mean_conf = (sum(acc_confs) / len(acc_confs)) if acc_confs else None
        merged.append(ExtractedBlock(text=combined_text, zone=combined_zone, confidence=mean_conf))

    for block in positioned:
        if block.zone is None or not acc_zones:
            if not acc_texts:
                acc_texts.append(block.text)
                if block.zone is not None:
                    acc_zones.append(block.zone)
                if block.confidence is not None:
                    acc_confs.append(block.confidence)
                continue
            if block.zone is None:
                _flush()
                acc_texts = [block.text]
                acc_zones = []
                acc_confs = [block.confidence] if block.confidence is not None else []
                continue

        prev_zone = acc_zones[-1]
        assert block.zone is not None
        prev_bottom = prev_zone.y + prev_zone.height
        vertical_gap = block.zone.y - prev_bottom
        # Large vertical gaps or sharp left-margin shifts split paragraphs cleanly.
        same_line_band = vertical_gap < 0.0 and abs(block.zone.y - prev_zone.y) <= median_h * 0.65
        close_below = -0.006 <= vertical_gap <= max(0.022, median_h * 1.45)
        horizontal_overlap = (
            min(prev_zone.x + prev_zone.width, block.zone.x + block.zone.width)
            - max(prev_zone.x, block.zone.x)
        ) > -0.15

        if (same_line_band or close_below) and horizontal_overlap:
            if same_line_band and acc_texts:
                acc_texts[-1] = f"{acc_texts[-1]} {block.text}".strip()
            else:
                acc_texts.append(block.text)
            acc_zones.append(block.zone)
            if block.confidence is not None:
                acc_confs.append(block.confidence)
        else:
            _flush()
            acc_texts = [block.text]
            acc_zones = [block.zone]
            acc_confs = [block.confidence] if block.confidence is not None else []

    _flush()
    return merged


def _evaluate_zone_alignment(
    expected_boxes: dict[str, CitationZone],
    blocks: list[ExtractedBlock],
) -> tuple[float, float, float, float]:
    """Measure box validity, raw line best-IoU, merged-block IoU, and center containment."""
    valid_boxes = [b.zone for b in blocks if b.zone is not None]
    if blocks:
        zone_valid_rate = len(valid_boxes) / len(blocks)
    else:
        zone_valid_rate = 1.0 if not expected_boxes else 0.0
    if not expected_boxes or not valid_boxes:
        return (zone_valid_rate, 0.0, 0.0, 0.0)

    merged_blocks = merge_lines_into_blocks(blocks)
    merged_boxes = [b.zone for b in merged_blocks if b.zone is not None]

    raw_ious: list[float] = []
    merged_ious: list[float] = []
    contained = 0

    for exp_zone in expected_boxes.values():
        best_raw = max(compute_zone_iou(exp_zone, cand) for cand in valid_boxes)
        raw_ious.append(best_raw)

        # Evaluate union of extracted boxes whose vertical center hits the expected band.
        band_top = exp_zone.y - 0.015
        band_bottom = exp_zone.y + exp_zone.height + 0.015
        overlapping = [
            cand
            for cand in valid_boxes
            if band_top <= (cand.y + cand.height / 2.0) <= band_bottom
            and min(exp_zone.x + exp_zone.width, cand.x + cand.width) > max(exp_zone.x, cand.x)
        ]
        band_union = union_zones(overlapping)
        band_iou = compute_zone_iou(exp_zone, band_union) if band_union is not None else 0.0
        best_merged = max([compute_zone_iou(exp_zone, c) for c in merged_boxes] + [band_iou])
        merged_ious.append(best_merged)

        # Check center containment or >= 0.30 intersection over ground truth box.
        exp_area = exp_zone.width * exp_zone.height
        covered_area = 0.0
        if band_union is not None:
            ix1 = max(exp_zone.x, band_union.x)
            iy1 = max(exp_zone.y, band_union.y)
            ix2 = min(exp_zone.x + exp_zone.width, band_union.x + band_union.width)
            iy2 = min(exp_zone.y + exp_zone.height, band_union.y + band_union.height)
            covered_area = max(0.0, ix2 - ix1) * max(0.0, iy2 - iy1)
        if exp_area > 0.0 and (covered_area / exp_area) >= 0.35:
            contained += 1

    return (
        zone_valid_rate,
        sum(raw_ious) / len(raw_ious),
        sum(merged_ious) / len(merged_ious),
        contained / len(expected_boxes),
    )


def _evaluate_table_recall(
    expected_tables: list[list[list[str]]],
    extracted_tables: list[list[list[str]]],
    extracted_text: str,
) -> float | None:
    """Measure non-empty table cell recall cleanly from structured tables (or fallback text)."""
    expected_cells = [
        normalize_for_eval(cell).lower()
        for table in expected_tables
        for row in table
        for cell in row
        if normalize_for_eval(cell)
    ]
    if not expected_cells:
        return None
    if extracted_tables:
        got_cells = {
            normalize_for_eval(cell).lower()
            for table in extracted_tables
            for row in table
            for cell in row
            if normalize_for_eval(cell)
        }
        hits = sum(1 for c in expected_cells if c in got_cells or any(c in g for g in got_cells))
        return hits / len(expected_cells)
    # Engines without structured tables return 0.0 cell recall; raw text still scores CER/WER.
    _ = extracted_text
    return 0.0


def score_page_against_ground_truth(
    doc: CorpusDocumentSpec,
    truth: CorpusDocumentPage,
    result: PageExtractionResult,
) -> PageAccuracyMetrics:
    """Score extracted page output against #207 ground truth."""
    cer = compute_cer(truth.text, result.text)
    wer = compute_wer(truth.text, result.text)
    token_f1, token_recall = compute_token_f1_and_recall(truth.text, result.text)
    accent_f1 = compute_accent_f1(truth.text, result.text)
    zone_valid, raw_iou, merged_iou, containment = _evaluate_zone_alignment(
        truth.expected_zone_boxes, result.blocks
    )
    table_recall = _evaluate_table_recall(truth.tables, result.tables, result.text)
    return PageAccuracyMetrics(
        filename=doc.filename,
        page_number=truth.page_number,
        fmt=doc.format,
        language=doc.language,
        char_accuracy=round(max(0.0, 1.0 - cer), 4),
        word_accuracy=round(max(0.0, 1.0 - wer), 4),
        token_recall=round(token_recall, 4),
        token_f1=round(token_f1, 4),
        accent_f1=round(accent_f1, 4),
        zone_valid_rate=round(zone_valid, 4),
        raw_box_mean_iou=round(raw_iou, 4),
        merged_box_mean_iou=round(merged_iou, 4),
        box_containment_rate=round(containment, 4),
        table_cell_recall=round(table_recall, 4) if table_recall is not None else None,
        elapsed_seconds=round(result.elapsed_seconds, 4),
        mean_confidence=round(result.mean_confidence, 4)
        if result.mean_confidence is not None
        else None,
        extracted_char_count=len(normalize_for_eval(result.text)),
        reference_char_count=len(normalize_for_eval(truth.text)),
    )


# ---------------------------------------------------------------------------
# Native PDF extractors (pdfplumber MIT, PyMuPDF AGPL-3.0, pypdf BSD-3-Clause)
# ---------------------------------------------------------------------------


def extract_pdf_pdfplumber(pdf_path: Path | str) -> list[PageExtractionResult]:
    """Extract PDF text, deduped word lines, tables, and 0..1 CitationZones via pdfplumber (MIT)."""
    import pdfplumber  # type: ignore[import-not-found]

    results: list[PageExtractionResult] = []
    with pdfplumber.open(str(pdf_path)) as pdf:
        for page_num, page in enumerate(pdf.pages, start=1):
            t0 = time.perf_counter()
            clean_page = page.dedupe_chars()
            words = clean_page.extract_words(keep_blank_chars=False, use_text_flow=True)
            lines_map: list[tuple[float, list[dict[str, Any]]]] = []
            for word in words:
                w_top = float(word["top"])
                placed = False
                for line_top, bucket in lines_map:
                    if abs(w_top - line_top) <= 3.5:
                        bucket.append(word)
                        placed = True
                        break
                if not placed:
                    lines_map.append((w_top, [word]))

            blocks: list[ExtractedBlock] = []
            for _, row_words in sorted(lines_map, key=lambda pair: pair[0]):
                row_words.sort(key=lambda w: float(w["x0"]))
                text = " ".join(str(w["text"]) for w in row_words).strip()
                if not text:
                    continue
                x0 = min(float(w["x0"]) for w in row_words)
                top = min(float(w["top"]) for w in row_words)
                x1 = max(float(w["x1"]) for w in row_words)
                bottom = max(float(w["bottom"]) for w in row_words)
                zone = normalize_bbox_to_citation_zone(
                    x0, top, x1, bottom, float(page.width), float(page.height)
                )
                blocks.append(ExtractedBlock(text=text, zone=zone))

            raw_tables = clean_page.extract_tables() or []
            cleaned_tables = [
                [[str(cell or "").strip() for cell in row] for row in table] for table in raw_tables
            ]
            full_text = "\n".join(b.text for b in blocks)
            elapsed = time.perf_counter() - t0
            results.append(
                PageExtractionResult(
                    page_number=page_num,
                    text=full_text,
                    blocks=blocks,
                    tables=cleaned_tables,
                    elapsed_seconds=elapsed,
                    has_text_layer=bool(clean_page.chars),
                )
            )
    return results


def extract_pdf_pymupdf(pdf_path: Path | str) -> list[PageExtractionResult]:
    """Extract PDF blocks, tables, and 0..1 CitationZones via PyMuPDF (AGPL-3.0)."""
    import pymupdf  # type: ignore[import-not-found]

    results: list[PageExtractionResult] = []
    with pymupdf.open(str(pdf_path)) as doc:
        for page_num, page in enumerate(doc, start=1):
            t0 = time.perf_counter()
            page_w = float(page.rect.width)
            page_h = float(page.rect.height)
            blocks: list[ExtractedBlock] = []
            for raw_block in page.get_text("blocks", sort=True):
                x0, y0, x1, y1, block_text, _block_no, block_type = raw_block
                if int(block_type) != 0:
                    continue
                cleaned = str(block_text).strip()
                if not cleaned:
                    continue
                zone = normalize_bbox_to_citation_zone(
                    float(x0), float(y0), float(x1), float(y1), page_w, page_h
                )
                blocks.append(ExtractedBlock(text=cleaned, zone=zone))

            tables: list[list[list[str]]] = []
            finder = page.find_tables()
            for tab in finder.tables:
                tables.append([[str(cell or "").strip() for cell in row] for row in tab.extract()])

            full_text = "\n".join(b.text for b in blocks)
            elapsed = time.perf_counter() - t0
            results.append(
                PageExtractionResult(
                    page_number=page_num,
                    text=full_text,
                    blocks=blocks,
                    tables=tables,
                    elapsed_seconds=elapsed,
                    has_text_layer=bool(blocks),
                )
            )
    return results


def extract_pdf_pypdf(pdf_path: Path | str) -> list[PageExtractionResult]:
    """Extract plain PDF text via pypdf (BSD-3-Clause baseline; no block boxes/tables)."""
    from pypdf import PdfReader  # type: ignore[import-not-found]

    reader = PdfReader(str(pdf_path))
    results: list[PageExtractionResult] = []
    for page_num, page in enumerate(reader.pages, start=1):
        t0 = time.perf_counter()
        text = (page.extract_text() or "").strip()
        elapsed = time.perf_counter() - t0
        blocks = [
            ExtractedBlock(text=line.strip(), zone=None)
            for line in text.splitlines()
            if line.strip()
        ]
        results.append(
            PageExtractionResult(
                page_number=page_num,
                text=text,
                blocks=blocks,
                tables=[],
                elapsed_seconds=elapsed,
                has_text_layer=bool(text),
            )
        )
    return results


# ---------------------------------------------------------------------------
# Visual rasterization + OCR extractors (RapidOCR ONNX, PaddleOCR, Tesseract)
# ---------------------------------------------------------------------------


def rasterize_document_to_rgb_pages(
    doc_path: Path | str, fmt: str, *, dpi: int = 200
) -> list[Image.Image]:
    """Render PDF pages via pypdfium2 or load JPEG/PNG/HEIC with EXIF transpose."""
    path = Path(doc_path)
    if register_heif_opener is not None:
        register_heif_opener()

    if fmt in {"native_pdf", "scanned_pdf"} or path.suffix.lower() == ".pdf":
        import pypdfium2 as pdfium  # type: ignore[import-not-found]

        pdf = pdfium.PdfDocument(str(path))
        images: list[Image.Image] = []
        scale = dpi / 72.0
        for page in pdf:
            bitmap = page.render(scale=scale)
            pil_img = bitmap.to_pil().convert("RGB")
            images.append(pil_img)
        pdf.close()
        return images

    with Image.open(path) as img:
        transposed = ImageOps.exif_transpose(img)
        return [transposed.convert("RGB")]


def _quad_to_zone(
    quad: Any,
    img_width: int,
    img_height: int,
) -> CitationZone | None:
    xs = [float(pt[0]) for pt in quad]
    ys = [float(pt[1]) for pt in quad]
    return normalize_bbox_to_citation_zone(
        min(xs), min(ys), max(xs), max(ys), float(img_width), float(img_height)
    )


def build_rapidocr_engine(variant: str = "v6_tiny") -> Any:
    """Create a RapidOCR v3 (ONNX Runtime) engine for PP-OCRv6 tiny/small or PP-OCRv5 Latin."""
    from rapidocr import (  # type: ignore[import-not-found]
        EngineType,
        LangRec,
        ModelType,
        OCRVersion,
        RapidOCR,
    )

    if variant in {"v5_latin", "latin"}:
        return RapidOCR(
            params={
                "Det.engine_type": EngineType.ONNXRUNTIME,
                "Det.ocr_version": OCRVersion.PPOCRV5,
                "Det.model_type": ModelType.MOBILE,
                "Rec.engine_type": EngineType.ONNXRUNTIME,
                "Rec.ocr_version": OCRVersion.PPOCRV5,
                "Rec.lang_type": LangRec.LATIN,
                "Rec.model_type": ModelType.MOBILE,
                "Global.use_cls": True,
            }
        )
    if variant == "v6_tiny":
        return RapidOCR(
            params={
                "Det.engine_type": EngineType.ONNXRUNTIME,
                "Det.ocr_version": OCRVersion.PPOCRV6,
                "Det.model_type": ModelType.TINY,
                "Rec.engine_type": EngineType.ONNXRUNTIME,
                "Rec.ocr_version": OCRVersion.PPOCRV6,
                "Rec.model_type": ModelType.TINY,
                "Global.use_cls": True,
            }
        )
    return RapidOCR(
        params={
            "Det.engine_type": EngineType.ONNXRUNTIME,
            "Det.ocr_version": OCRVersion.PPOCRV6,
            "Det.model_type": ModelType.SMALL,
            "Rec.engine_type": EngineType.ONNXRUNTIME,
            "Rec.ocr_version": OCRVersion.PPOCRV6,
            "Rec.model_type": ModelType.SMALL,
            "Global.use_cls": True,
        }
    )


def run_rapidocr_on_images(engine: Any, images: list[Image.Image]) -> list[PageExtractionResult]:
    """Run RapidOCR ONNX inference across pre-rasterized RGB PIL pages."""
    import numpy as np  # type: ignore[import-not-found,unused-ignore]

    results: list[PageExtractionResult] = []
    for page_num, img in enumerate(images, start=1):
        t0 = time.perf_counter()
        arr = np.asarray(img)
        out = engine(arr)
        blocks: list[ExtractedBlock] = []
        confs: list[float] = []
        boxes = getattr(out, "boxes", None)
        txts = getattr(out, "txts", None)
        scores = getattr(out, "scores", None)
        if boxes is not None and txts is not None:
            score_seq = list(scores) if scores is not None else [None] * len(txts)
            for quad, raw_text, raw_score in zip(boxes, txts, score_seq, strict=False):
                text = str(raw_text).strip()
                if not text:
                    continue
                conf = float(raw_score) if raw_score is not None else None
                if conf is not None:
                    confs.append(conf)
                zone = _quad_to_zone(quad, img.width, img.height)
                blocks.append(ExtractedBlock(text=text, zone=zone, confidence=conf))

        ordered = sort_blocks_reading_order(blocks)
        full_text = "\n".join(b.text for b in ordered)
        elapsed = time.perf_counter() - t0
        results.append(
            PageExtractionResult(
                page_number=page_num,
                text=full_text,
                blocks=ordered,
                elapsed_seconds=elapsed,
                mean_confidence=(sum(confs) / len(confs)) if confs else None,
                has_text_layer=False,
            )
        )
    return results


def build_paddleocr_engine(
    *,
    lang: str = "fr",
    enable_mkldnn: bool = False,
) -> Any:
    """Create PaddleOCR 3.x engine targeting French & English.

    ``enable_mkldnn`` defaults to False because PaddlePaddle 3.3.x raises
    ``ConvertPirAttribute2RuntimeAttribute`` on CPU under oneDNN PIR mode.
    """
    os.environ.setdefault("PADDLE_PDX_DISABLE_MODEL_SOURCE_CHECK", "True")
    from paddleocr import PaddleOCR  # type: ignore[import-not-found]

    return PaddleOCR(
        lang=lang,
        use_doc_orientation_classify=False,
        use_doc_unwarping=False,
        enable_mkldnn=enable_mkldnn,
    )


def run_paddleocr_on_images(engine: Any, images: list[Image.Image]) -> list[PageExtractionResult]:
    """Run PaddleOCR inference across pre-rasterized RGB PIL pages."""
    import numpy as np  # type: ignore[import-not-found,unused-ignore]

    results: list[PageExtractionResult] = []
    for page_num, img in enumerate(images, start=1):
        t0 = time.perf_counter()
        arr = np.asarray(img)
        preds = list(engine.predict(arr))
        blocks: list[ExtractedBlock] = []
        confs: list[float] = []
        for pred in preds:
            rec_texts = (
                pred.get("rec_texts", [])
                if isinstance(pred, dict)
                else getattr(pred, "rec_texts", [])
            )
            rec_scores = (
                pred.get("rec_scores", [])
                if isinstance(pred, dict)
                else getattr(pred, "rec_scores", [])
            )
            rec_polys = (
                pred.get("dt_polys", [])
                if isinstance(pred, dict)
                else getattr(pred, "dt_polys", [])
            )
            if not rec_polys and isinstance(pred, dict):
                rec_polys = pred.get("rec_polys", [])
            for poly, raw_text, raw_score in zip(rec_polys, rec_texts, rec_scores, strict=False):
                text = str(raw_text).strip()
                if not text:
                    continue
                conf = float(raw_score)
                confs.append(conf)
                zone = _quad_to_zone(poly, img.width, img.height)
                blocks.append(ExtractedBlock(text=text, zone=zone, confidence=conf))

        ordered = sort_blocks_reading_order(blocks)
        full_text = "\n".join(b.text for b in ordered)
        elapsed = time.perf_counter() - t0
        results.append(
            PageExtractionResult(
                page_number=page_num,
                text=full_text,
                blocks=ordered,
                elapsed_seconds=elapsed,
                mean_confidence=(sum(confs) / len(confs)) if confs else None,
                has_text_layer=False,
            )
        )
    return results


def parse_tesseract_tsv(
    tsv_text: str,
    img_width: int,
    img_height: int,
) -> tuple[list[ExtractedBlock], float | None]:
    """Aggregate Tesseract TSV word rows into line ExtractedBlocks with normalized CitationZones."""
    line_groups: dict[tuple[int, int, int, int], list[tuple[int, int, int, int, float, str]]] = {}
    confs: list[float] = []
    lines = tsv_text.splitlines()
    for row_idx, line in enumerate(lines):
        if row_idx == 0 and line.startswith("level\t"):
            continue
        cols = line.split("\t")
        if len(cols) < 12:
            continue
        text = cols[11].strip()
        if not text:
            continue
        try:
            conf_raw = float(cols[10])
            if conf_raw < 0:
                continue
            page_n, block_n, par_n, line_n = int(cols[1]), int(cols[2]), int(cols[3]), int(cols[4])
            left, top, width, height = int(cols[6]), int(cols[7]), int(cols[8]), int(cols[9])
        except ValueError:
            continue
        conf = max(0.0, min(1.0, conf_raw / 100.0))
        confs.append(conf)
        key = (page_n, block_n, par_n, line_n)
        line_groups.setdefault(key, []).append((left, top, left + width, top + height, conf, text))

    blocks: list[ExtractedBlock] = []
    for key in sorted(line_groups):
        items = line_groups[key]
        line_text = " ".join(it[5] for it in items).strip()
        if not line_text:
            continue
        x0 = min(it[0] for it in items)
        y0 = min(it[1] for it in items)
        x1 = max(it[2] for it in items)
        y1 = max(it[3] for it in items)
        zone = normalize_bbox_to_citation_zone(
            float(x0), float(y0), float(x1), float(y1), float(img_width), float(img_height)
        )
        mean_line_conf = sum(it[4] for it in items) / len(items)
        blocks.append(ExtractedBlock(text=line_text, zone=zone, confidence=mean_line_conf))

    ordered = sort_blocks_reading_order(blocks)
    return ordered, (sum(confs) / len(confs)) if confs else None


def run_tesseract_on_images(
    images: list[Image.Image],
    *,
    lang: str = "fra+eng",
    psm: int = 6,
) -> list[PageExtractionResult]:
    """Run Tesseract CLI TSV extraction across RGB PIL images."""
    results: list[PageExtractionResult] = []
    with tempfile.TemporaryDirectory() as tmp:
        tmp_dir = Path(tmp)
        for page_num, img in enumerate(images, start=1):
            t0 = time.perf_counter()
            img_path = tmp_dir / f"page_{page_num}.png"
            buf = io.BytesIO()
            img.save(buf, format="PNG")
            img_path.write_bytes(buf.getvalue())
            proc = subprocess.run(
                ["tesseract", str(img_path), "stdout", "-l", lang, "--psm", str(psm), "tsv"],
                check=True,
                capture_output=True,
                text=True,
                encoding="utf-8",
            )
            blocks, mean_conf = parse_tesseract_tsv(proc.stdout, img.width, img.height)
            full_text = "\n".join(b.text for b in blocks)
            elapsed = time.perf_counter() - t0
            results.append(
                PageExtractionResult(
                    page_number=page_num,
                    text=full_text,
                    blocks=blocks,
                    elapsed_seconds=elapsed,
                    mean_confidence=mean_conf,
                    has_text_layer=False,
                )
            )
    return results


def _peak_rss_mb() -> float:
    """Measure process peak resident memory in MiB cleanly on Linux and Windows."""
    try:
        import psutil  # type: ignore[import-untyped]

        mem_info = psutil.Process().memory_info()
        peak = getattr(mem_info, "peak_wset", None) or mem_info.rss
        return round(float(peak) / (1024 * 1024), 2)
    except ImportError:
        if resource is not None:
            rss = float(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss)
            if platform.system() == "Darwin":
                return round(rss / (1024 * 1024), 2)
            return round(rss / 1024.0, 2)
        return 0.0


_RAPIDOCR_VARIANTS = {
    "rapidocr_latin": "v5_latin",
    "rapidocr_v5_latin": "v5_latin",
    "rapidocr_v6_tiny": "v6_tiny",
    "rapidocr_v6_small": "v6_small",
    "rapidocr_default": "v6_small",
}


def _init_ocr_engine(engine_name: str) -> Any:
    if engine_name in _RAPIDOCR_VARIANTS:
        return build_rapidocr_engine(variant=_RAPIDOCR_VARIANTS[engine_name])
    if engine_name == "paddleocr_fr":
        return build_paddleocr_engine(lang="fr")
    if engine_name in {"tesseract_fra_eng", "tesseract_fra_eng_psm3"}:
        return engine_name
    raise ValueError(f"Unsupported benchmark engine: {engine_name}")


def _run_ocr_pages(
    engine_name: str,
    engine_obj: Any,
    images: list[Image.Image],
) -> list[PageExtractionResult]:
    if engine_name in _RAPIDOCR_VARIANTS:
        return run_rapidocr_on_images(engine_obj, images)
    if engine_name == "paddleocr_fr":
        return run_paddleocr_on_images(engine_obj, images)
    psm = 3 if engine_name == "tesseract_fra_eng_psm3" else 6
    return run_tesseract_on_images(images, psm=psm)


def benchmark_engine(
    engine_name: str,
    corpus_dir: Path | None = None,
    *,
    dpi: int = 200,
) -> dict[str, Any]:
    """Run an isolated full benchmark for one extraction/OCR engine on #207 sample corpus."""
    bundle = load_sample_corpus(corpus_dir)
    root = corpus_dir or (Path(__file__).resolve().parents[1] / "eval" / "corpus")
    docs_dir = root / "documents"

    native_extractors: dict[str, Callable[[Path], list[PageExtractionResult]]] = {
        "pdfplumber": extract_pdf_pdfplumber,
        "pymupdf": extract_pdf_pymupdf,
        "pypdf": extract_pdf_pypdf,
    }

    init_t0 = time.perf_counter()
    engine_obj: Any = None
    if engine_name not in native_extractors:
        engine_obj = _init_ocr_engine(engine_name)
    init_seconds = time.perf_counter() - init_t0

    per_page: list[PageAccuracyMetrics] = []
    scanned_text_layer_flags: list[tuple[str, bool]] = []

    if engine_name in native_extractors:
        fn = native_extractors[engine_name]
        # Extract each native PDF page and verify scanned PDFs report empty text layers.
        for doc in bundle.documents:
            path = docs_dir / doc.filename
            if doc.format == "native_pdf":
                res_pages = fn(path)
                for truth_p, res_p in zip(doc.pages, res_pages, strict=True):
                    per_page.append(score_page_against_ground_truth(doc, truth_p, res_p))
            elif doc.format == "scanned_pdf":
                res_pages = fn(path)
                scanned_text_layer_flags.append(
                    (doc.filename, any(p.has_text_layer for p in res_pages))
                )
    else:
        for doc in bundle.documents:
            if doc.format == "native_pdf":
                continue
            path = docs_dir / doc.filename
            t_rast0 = time.perf_counter()
            images = rasterize_document_to_rgb_pages(path, doc.format, dpi=dpi)
            rast_s = time.perf_counter() - t_rast0
            per_img_rast = rast_s / max(1, len(images))
            res_pages = _run_ocr_pages(engine_name, engine_obj, images)
            for truth_p, res_p in zip(doc.pages, res_pages, strict=True):
                res_with_rast = PageExtractionResult(
                    page_number=res_p.page_number,
                    text=res_p.text,
                    blocks=res_p.blocks,
                    tables=res_p.tables,
                    elapsed_seconds=res_p.elapsed_seconds + per_img_rast,
                    mean_confidence=res_p.mean_confidence,
                    has_text_layer=res_p.has_text_layer,
                )
                per_page.append(score_page_against_ground_truth(doc, truth_p, res_with_rast))

    def _agg(rows: list[PageAccuracyMetrics]) -> dict[str, Any]:
        if not rows:
            return {}
        tab_scores = [r.table_cell_recall for r in rows if r.table_cell_recall is not None]
        confs = [r.mean_confidence for r in rows if r.mean_confidence is not None]
        total_time = sum(r.elapsed_seconds for r in rows)
        sec_per_page = total_time / len(rows)
        return {
            "pages": len(rows),
            "char_accuracy": round(sum(r.char_accuracy for r in rows) / len(rows), 4),
            "word_accuracy": round(sum(r.word_accuracy for r in rows) / len(rows), 4),
            "token_recall": round(sum(r.token_recall for r in rows) / len(rows), 4),
            "token_f1": round(sum(r.token_f1 for r in rows) / len(rows), 4),
            "accent_f1": round(sum(r.accent_f1 for r in rows) / len(rows), 4),
            "zone_valid_rate": round(sum(r.zone_valid_rate for r in rows) / len(rows), 4),
            "raw_box_mean_iou": round(sum(r.raw_box_mean_iou for r in rows) / len(rows), 4),
            "merged_box_mean_iou": round(sum(r.merged_box_mean_iou for r in rows) / len(rows), 4),
            "box_containment_rate": round(sum(r.box_containment_rate for r in rows) / len(rows), 4),
            "table_cell_recall": (
                round(sum(tab_scores) / len(tab_scores), 4) if tab_scores else None
            ),
            "mean_confidence": round(sum(confs) / len(confs), 4) if confs else None,
            "total_seconds": round(total_time, 3),
            "seconds_per_page": round(sec_per_page, 4),
            "projected_20_pages_seconds": round(sec_per_page * 20.0, 2),
        }

    scan_rows = [r for r in per_page if r.fmt == "scanned_pdf"]
    photo_rows = [r for r in per_page if r.fmt in {"jpeg", "png", "heic"}]
    fr_rows = [r for r in per_page if r.language in {"fr", "bi"}]
    en_rows = [r for r in per_page if r.language == "en"]

    return {
        "engine": engine_name,
        "platform": platform.platform(),
        "cpu_count": os.cpu_count(),
        "dpi": dpi,
        "init_seconds": round(init_seconds, 3),
        "peak_rss_mb": _peak_rss_mb(),
        "scanned_text_layer_false_positives": sum(
            1 for _, has_txt in scanned_text_layer_flags if has_txt
        ),
        "overall": _agg(per_page),
        "by_split": {
            "scanned_pdf": _agg(scan_rows),
            "phone_photos": _agg(photo_rows),
            "french_or_bilingual": _agg(fr_rows),
            "english": _agg(en_rows),
        },
        "pages": [asdict(r) for r in per_page],
    }


def benchmark_20page_scan_file(
    engine_name: str, pdf_path: Path, *, dpi: int = 200
) -> dict[str, Any]:
    """Time a real 20-page scanned PDF end-to-end (cold init + rasterize + OCR)."""
    if not pdf_path.is_file():
        raise FileNotFoundError(f"20-page scan PDF not found: {pdf_path}")
    t_total0 = time.perf_counter()
    images = rasterize_document_to_rgb_pages(pdf_path, "scanned_pdf", dpi=dpi)
    t_after_rast = time.perf_counter()

    engine_obj = _init_ocr_engine(engine_name)
    res = _run_ocr_pages(engine_name, engine_obj, images)
    total_s = time.perf_counter() - t_total0
    ocr_s = time.perf_counter() - t_after_rast
    return {
        "engine": engine_name,
        "pages": len(res),
        "dpi": dpi,
        "rasterize_seconds": round(t_after_rast - t_total0, 3),
        "init_plus_ocr_seconds": round(ocr_s, 3),
        "total_seconds": round(total_s, 3),
        "seconds_per_page": round(total_s / max(1, len(res)), 4),
        "peak_rss_mb": _peak_rss_mb(),
        "total_chars": sum(len(r.text) for r in res),
        "cpu_count": os.cpu_count(),
    }


def _main() -> int:
    parser = argparse.ArgumentParser(description="Run #208 OCR / PDF extraction spike benchmark.")
    parser.add_argument("--engine", required=True)
    parser.add_argument("--dpi", type=int, default=200)
    parser.add_argument("--scan-20-pdf", type=Path, default=None)
    parser.add_argument("--out", type=Path, default=None)
    args = parser.parse_args()

    payload = (
        benchmark_20page_scan_file(args.engine, args.scan_20_pdf, dpi=args.dpi)
        if args.scan_20_pdf is not None
        else benchmark_engine(args.engine, dpi=args.dpi)
    )
    rendered = json.dumps(payload, indent=2, ensure_ascii=False)
    if args.out is not None:
        args.out.parent.mkdir(parents=True, exist_ok=True)
        args.out.write_text(rendered + "\n", encoding="utf-8")
    else:
        print(rendered)
    return 0


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(_main())
