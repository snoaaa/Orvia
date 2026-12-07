"""Visual OCR engine (RapidOCR PP-OCRv6_tiny ONNX + Tesseract 5 fallback) (#229)."""

from __future__ import annotations

import asyncio
import io
import re
import shutil
import subprocess
import tempfile
import threading
import time
from collections.abc import Sequence
from pathlib import Path
from typing import Any, Literal

from PIL import Image

from orvia_rag.contracts import LanguageCode
from orvia_rag.core.config import RagSettings
from orvia_rag.indexing_pipeline.parsing_ocr.geometry import (
    merge_lines_into_blocks,
    normalize_bbox_to_citation_zone,
    sort_blocks_reading_order,
)
from orvia_rag.indexing_pipeline.parsing_ocr.models import (
    DocumentParseResult,
    ExtractedBlock,
    ExtractedPage,
    ExtractionSource,
    OcrRouteReason,
)
from orvia_rag.indexing_pipeline.parsing_ocr.preprocess import (
    ImagePreprocessingResult,
    load_image_with_exif_and_heic,
    map_quad_to_original_zone,
    prepare_image_for_ocr,
    rasterize_pdf_pages_rgb,
)
from orvia_rag.support.observability import get_logger, get_request_id

_logger = get_logger("orvia_rag.parsing.ocr")

_WHITESPACE_RE = re.compile(r"\s+")

_ENGINE_CACHE_LOCK = threading.Lock()
_RAPIDOCR_CACHE: dict[str, Any] = {}


def _build_rapidocr_instance(variant: str = "v6_tiny") -> Any:
    """Instantiate a RapidOCR v3 ONNX Runtime engine using PP-OCRv6_tiny/small or PP-OCRv5_latin."""
    from rapidocr import EngineType, LangRec, ModelType, OCRVersion, RapidOCR

    if variant == "v5_latin":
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
    if variant == "v6_small":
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


def get_cached_rapidocr(variant: str = "v6_tiny") -> Any:
    """Return process-scoped cached RapidOCR ONNX engine instance (thread-safe)."""
    with _ENGINE_CACHE_LOCK:
        engine = _RAPIDOCR_CACHE.get(variant)
        if engine is None:
            engine = _build_rapidocr_instance(variant)
            _RAPIDOCR_CACHE[variant] = engine
        return engine


def parse_tesseract_tsv(
    tsv_text: str,
    *,
    prep: ImagePreprocessingResult,
) -> list[ExtractedBlock]:
    """Aggregate Tesseract TSV word rows into line blocks with 0..1 original-frame zones."""
    line_groups: dict[tuple[int, int, int, int], list[tuple[int, int, int, int, float, str]]] = {}
    for row_idx, line in enumerate(tsv_text.splitlines()):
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
            page_n, block_n, par_n, line_n = (
                int(cols[1]),
                int(cols[2]),
                int(cols[3]),
                int(cols[4]),
            )
            left, top, width, height = int(cols[6]), int(cols[7]), int(cols[8]), int(cols[9])
        except ValueError:
            continue
        conf = max(0.0, min(1.0, conf_raw / 100.0))
        key = (page_n, block_n, par_n, line_n)
        line_groups.setdefault(key, []).append((left, top, left + width, top + height, conf, text))

    blocks: list[ExtractedBlock] = []
    for key in sorted(line_groups):
        items = line_groups[key]
        line_text = " ".join(it[5] for it in items).strip()
        if not line_text:
            continue
        x0 = float(min(it[0] for it in items))
        y0 = float(min(it[1] for it in items))
        x1 = float(max(it[2] for it in items))
        y1 = float(max(it[3] for it in items))
        quad = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]]
        zone = map_quad_to_original_zone(quad, prep) or normalize_bbox_to_citation_zone(
            x0, y0, x1, y1, float(prep.processed_width), float(prep.processed_height)
        )
        mean_line_conf = sum(it[4] for it in items) / len(items)
        blocks.append(
            ExtractedBlock(
                text=line_text,
                zone=zone,
                block_type="text",
                confidence=round(mean_line_conf, 4),
                source="ocr_tesseract",
            )
        )
    return sort_blocks_reading_order(blocks)


def _run_tesseract_on_prep(
    prep: ImagePreprocessingResult,
    *,
    lang: str = "fra+eng",
    timeout_seconds: float = 30.0,
) -> list[ExtractedBlock]:
    """Run Tesseract 5 CLI TSV extraction on a preprocessed RGB numpy image."""
    tesseract_bin = shutil.which("tesseract")
    if not tesseract_bin:
        raise RuntimeError("Tesseract binary is not installed on PATH")

    pil_img = Image.fromarray(prep.rgb_array, mode="RGB")
    buf = io.BytesIO()
    pil_img.save(buf, format="PNG")
    with tempfile.TemporaryDirectory(prefix="orvia_tess_") as tmp:
        img_path = Path(tmp) / "page.png"
        img_path.write_bytes(buf.getvalue())
        proc = subprocess.run(
            [tesseract_bin, str(img_path), "stdout", "-l", lang, "--psm", "3", "tsv"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=timeout_seconds,
            check=False,
        )
        if proc.returncode != 0:
            raise RuntimeError(f"Tesseract failed with exit code {proc.returncode}")
        return parse_tesseract_tsv(proc.stdout, prep=prep)


def _compute_confidence_summary(
    line_blocks: Sequence[ExtractedBlock],
    *,
    low_line_threshold: float,
) -> tuple[float | None, float]:
    """Return (char_weighted_mean_confidence, low_confidence_char_ratio)."""
    weighted_sum = 0.0
    total_chars = 0
    low_chars = 0
    for blk in line_blocks:
        chars = len(_WHITESPACE_RE.sub("", blk.text))
        if chars <= 0 or blk.confidence is None:
            continue
        conf = max(0.0, min(1.0, float(blk.confidence)))
        weighted_sum += conf * chars
        total_chars += chars
        if conf < low_line_threshold:
            low_chars += chars

    if total_chars == 0:
        return None, 1.0
    return round(weighted_sum / total_chars, 4), (low_chars / total_chars)


class VisualOcrExtractor:
    """Scans & phone photo OCR pipeline keeping 0..1 positions and confidence (#229)."""

    def __init__(
        self,
        *,
        engine_name: Literal["rapidocr", "tesseract"] = "rapidocr",
        rapidocr_variant: Literal["v6_tiny", "v6_small", "v5_latin"] = "v6_tiny",
        dpi: int = 200,
        max_image_dimension: int = 2400,
        min_image_dimension: int = 900,
        enable_deskew: bool = True,
        enable_denoise: bool = True,
        max_deskew_degrees: float = 15.0,
        low_confidence_threshold: float = 0.72,
        low_line_confidence_threshold: float = 0.60,
        min_acceptable_chars: int = 12,
        tesseract_fallback_enabled: bool = True,
        page_timeout_seconds: float = 30.0,
        rapidocr_engine: Any | None = None,
    ) -> None:
        self._engine_name = engine_name
        self._variant = rapidocr_variant
        self._dpi = dpi
        self._max_dim = max_image_dimension
        self._min_dim = min_image_dimension
        self._enable_deskew = enable_deskew
        self._enable_denoise = enable_denoise
        self._max_deskew_deg = max_deskew_degrees
        self._low_conf_threshold = low_confidence_threshold
        self._low_line_conf_threshold = low_line_confidence_threshold
        self._min_acceptable_chars = min_acceptable_chars
        self._tesseract_fallback_enabled = tesseract_fallback_enabled
        self._page_timeout_seconds = page_timeout_seconds
        self._injected_engine = rapidocr_engine

    @classmethod
    def from_settings(
        cls,
        settings: RagSettings,
        *,
        rapidocr_engine: Any | None = None,
    ) -> VisualOcrExtractor:
        """Instantiate VisualOcrExtractor configured from RagSettings."""
        return cls(
            engine_name=settings.ocr_engine,
            rapidocr_variant=settings.ocr_rapidocr_variant,
            dpi=settings.ocr_dpi,
            max_image_dimension=settings.ocr_max_image_dimension,
            min_image_dimension=settings.ocr_min_image_dimension,
            enable_deskew=settings.ocr_enable_deskew,
            enable_denoise=settings.ocr_enable_denoise,
            max_deskew_degrees=settings.ocr_max_deskew_degrees,
            low_confidence_threshold=settings.ocr_low_confidence_threshold,
            low_line_confidence_threshold=settings.ocr_low_line_confidence_threshold,
            min_acceptable_chars=settings.ocr_min_acceptable_chars,
            tesseract_fallback_enabled=settings.ocr_tesseract_fallback_enabled,
            page_timeout_seconds=settings.ocr_page_timeout_seconds,
            rapidocr_engine=rapidocr_engine,
        )

    def _get_rapidocr(self) -> Any:
        if self._injected_engine is not None:
            return self._injected_engine
        return get_cached_rapidocr(self._variant)

    def _run_rapidocr_lines(
        self,
        prep: ImagePreprocessingResult,
    ) -> list[ExtractedBlock]:
        engine = self._get_rapidocr()
        out = engine(prep.rgb_array)
        boxes = getattr(out, "boxes", None)
        txts = getattr(out, "txts", None)
        scores = getattr(out, "scores", None)

        line_blocks: list[ExtractedBlock] = []
        if boxes is not None and txts is not None:
            score_seq = list(scores) if scores is not None else [None] * len(txts)
            for quad, raw_text, raw_score in zip(boxes, txts, score_seq, strict=False):
                text = str(raw_text).strip()
                if not text:
                    continue
                conf = max(0.0, min(1.0, float(raw_score))) if raw_score is not None else None
                zone = map_quad_to_original_zone(quad, prep)
                line_blocks.append(
                    ExtractedBlock(
                        text=text,
                        zone=zone,
                        block_type="text",
                        confidence=round(conf, 4) if conf is not None else None,
                        source="ocr",
                    )
                )
        return sort_blocks_reading_order(line_blocks)

    def _ocr_single_pil_sync(
        self,
        img: Image.Image,
        *,
        page_number: int,
        page_or_image_id: str,
        ocr_reason: OcrRouteReason,
        exif_rotated: bool = False,
        heic_converted: bool = False,
        language_hint: LanguageCode | None = None,
    ) -> ExtractedPage:
        t0 = time.perf_counter()
        prep = prepare_image_for_ocr(
            img,
            max_dimension=self._max_dim,
            min_dimension=self._min_dim,
            enable_deskew=self._enable_deskew,
            enable_denoise=self._enable_denoise,
            max_deskew_degrees=self._max_deskew_deg,
            exif_rotated=exif_rotated,
            heic_converted=heic_converted,
        )

        used_source: ExtractionSource = "ocr"
        line_blocks: list[ExtractedBlock] = []
        if self._engine_name == "tesseract":
            tess_lang = (
                "fra+eng"
                if language_hint is None
                else f"{language_hint}+{'eng' if language_hint == 'fr' else 'fra'}"
            )
            line_blocks = _run_tesseract_on_prep(
                prep,
                lang=tess_lang,
                timeout_seconds=self._page_timeout_seconds,
            )
            used_source = "ocr_tesseract"
        else:
            try:
                line_blocks = self._run_rapidocr_lines(prep)
            except Exception as rapid_exc:
                if not self._tesseract_fallback_enabled or not shutil.which("tesseract"):
                    raise
                _logger.warning(
                    "RapidOCR inference failed on %s (%s); falling back to Tesseract",
                    page_or_image_id,
                    type(rapid_exc).__name__,
                    extra={
                        "request_id": get_request_id(),
                        "stage": "parse_ocr_fallback",
                        "page_or_image_id": page_or_image_id,
                        "result": "warning",
                    },
                )
                line_blocks = _run_tesseract_on_prep(
                    prep,
                    lang="fra+eng",
                    timeout_seconds=self._page_timeout_seconds,
                )
                used_source = "ocr_tesseract"

        mean_conf, low_char_ratio = _compute_confidence_summary(
            line_blocks,
            low_line_threshold=self._low_line_conf_threshold,
        )
        merged_blocks = merge_lines_into_blocks(line_blocks)
        for idx, block in enumerate(merged_blocks):
            block.block_id = f"p{page_number}-b{idx}"
            block.source = used_source

        full_text = "\n".join(b.text for b in merged_blocks if b.text.strip()).strip()
        visible_chars = len(_WHITESPACE_RE.sub("", full_text))

        needs_vision = (
            visible_chars < self._min_acceptable_chars
            or mean_conf is None
            or mean_conf < self._low_conf_threshold
            or low_char_ratio >= 0.40
        )

        elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 2)
        return ExtractedPage(
            page_number=page_number,
            page_or_image_id=page_or_image_id,
            width=float(prep.original_width),
            height=float(prep.original_height),
            text=full_text,
            blocks=merged_blocks,
            tables=[],
            source=used_source if full_text else "empty",
            has_text_layer=False,
            needs_ocr=True,
            ocr_reason=ocr_reason,
            mean_confidence=mean_conf,
            needs_vision_fallback=needs_vision,
            vision_fallback_used=False,
            elapsed_ms=elapsed_ms,
        )

    def _ocr_pdf_pages_sync(
        self,
        pdf_path: Path,
        page_numbers: Sequence[int],
        *,
        language_hint: LanguageCode | None = None,
    ) -> dict[int, ExtractedPage]:
        rendered = rasterize_pdf_pages_rgb(pdf_path, page_numbers, dpi=self._dpi)
        results: dict[int, ExtractedPage] = {}
        for page_no, img in rendered.items():
            try:
                results[page_no] = self._ocr_single_pil_sync(
                    img,
                    page_number=page_no,
                    page_or_image_id=f"page-{page_no}",
                    ocr_reason="no_text_layer",
                    language_hint=language_hint,
                )
            finally:
                img.close()
        return results

    async def ocr_pdf_pages(
        self,
        pdf_path: Path,
        page_numbers: Sequence[int],
        *,
        language_hint: LanguageCode | None = None,
    ) -> dict[int, ExtractedPage]:
        """Rasterize and OCR flagged PDF page numbers (implements PageOcrHandler)."""
        started = time.perf_counter()
        results = await asyncio.to_thread(
            self._ocr_pdf_pages_sync,
            pdf_path,
            page_numbers,
            language_hint=language_hint,
        )
        flagged = [p.page_number for p in results.values() if p.needs_vision_fallback]
        _logger.info(
            "Completed PDF OCR pass (%s pages, %s flagged for vision fallback)",
            len(results),
            len(flagged),
            extra={
                "request_id": get_request_id(),
                "stage": "parse_ocr",
                "page_count": len(results),
                "vision_flagged_count": len(flagged),
                "duration_ms": round((time.perf_counter() - started) * 1000.0, 2),
                "result": "ok",
            },
        )
        return results

    def _ocr_image_sync(
        self,
        image_path: Path,
        *,
        language_hint: LanguageCode | None = None,
    ) -> DocumentParseResult:
        t0 = time.perf_counter()
        img, exif_rotated, heic_converted = load_image_with_exif_and_heic(image_path)
        try:
            page = self._ocr_single_pil_sync(
                img,
                page_number=1,
                page_or_image_id="image-1",
                ocr_reason="image_document",
                exif_rotated=exif_rotated,
                heic_converted=heic_converted,
                language_hint=language_hint,
            )
        finally:
            img.close()

        elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 2)
        vision_flagged = [1] if page.needs_vision_fallback else []
        _logger.info(
            "Completed image OCR pass (confidence=%s, needs_vision=%s)",
            page.mean_confidence,
            page.needs_vision_fallback,
            extra={
                "request_id": get_request_id(),
                "stage": "parse_ocr",
                "page_count": 1,
                "mean_ocr_confidence": page.mean_confidence,
                "needs_vision_fallback": page.needs_vision_fallback,
                "duration_ms": elapsed_ms,
                "result": "ok",
            },
        )
        return DocumentParseResult(
            pages=[page],
            page_count=1,
            native_pages_count=0,
            ocr_routed_pages_count=1,
            ocr_completed_pages_count=1,
            mean_ocr_confidence=page.mean_confidence,
            vision_flagged_pages=vision_flagged,
            elapsed_ms=elapsed_ms,
        )

    async def ocr_image_file(
        self,
        image_path: Path | str,
        *,
        language_hint: LanguageCode | None = None,
    ) -> DocumentParseResult:
        """Decode (HEIC/EXIF), preprocess, and OCR a single scan or phone photo."""
        return await asyncio.to_thread(
            self._ocr_image_sync,
            Path(image_path),
            language_hint=language_hint,
        )
