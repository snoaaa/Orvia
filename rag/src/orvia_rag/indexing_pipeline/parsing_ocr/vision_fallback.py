"""Optional budget-guarded vision model fallback for unreadable pages (#271)."""

from __future__ import annotations

import asyncio
import base64
import io
import time
from pathlib import Path

from PIL import Image

from orvia_rag.contracts import CitationZone, LanguageCode
from orvia_rag.core.config import RagSettings
from orvia_rag.indexing_pipeline.parsing_ocr.models import (
    DocumentParseResult,
    ExtractedBlock,
    ExtractedPage,
)
from orvia_rag.indexing_pipeline.parsing_ocr.preprocess import (
    load_image_with_exif_and_heic,
    rasterize_pdf_pages_rgb,
)
from orvia_rag.model_providers.types import ModelProviderError, ProviderCallError, VisionOCRRequest
from orvia_rag.model_providers.vision.providers import FallbackVisionClient
from orvia_rag.support.observability import get_logger, get_request_id

_logger = get_logger("orvia_rag.parsing.vision_fallback")


def _encode_pil_to_jpeg_base64(image: Image.Image, *, max_dimension: int) -> str:
    rgb = image.convert("RGB")
    w, h = rgb.size
    longest = max(w, h)
    if longest > max_dimension and max_dimension > 0:
        scale = max_dimension / float(longest)
        resized = rgb.resize(
            (max(1, round(w * scale)), max(1, round(h * scale))),
            Image.Resampling.LANCZOS,
        )
    else:
        resized = rgb

    buf = io.BytesIO()
    resized.save(buf, format="JPEG", quality=85, optimize=True)
    return base64.b64encode(buf.getvalue()).decode("ascii")


def _render_page_jpeg_base64(
    file_path: Path,
    *,
    page_number: int,
    is_pdf: bool,
    max_dimension: int,
) -> str:
    if is_pdf:
        rendered = rasterize_pdf_pages_rgb(file_path, [page_number], dpi=180)
        pil_img = rendered.get(page_number)
        if pil_img is None:
            raise ValueError(f"PDF page {page_number} could not be rasterized for vision fallback")
    else:
        pil_img, _exif_rotated, _heic = load_image_with_exif_and_heic(file_path)
    return _encode_pil_to_jpeg_base64(pil_img, max_dimension=max_dimension)


def _extract_table_rows(text: str) -> tuple[tuple[str, ...], ...] | None:
    rows: list[tuple[str, ...]] = []
    for line in text.splitlines():
        if "|" not in line:
            continue
        cells = tuple(cell.strip() for cell in line.strip("| ").split("|"))
        if any(cells) and not all(set(c) <= {"-", ":"} for c in cells if c):
            rows.append(cells)
    return tuple(rows) if len(rows) >= 2 else None


def _recompute_mean_ocr_confidence(pages: list[ExtractedPage]) -> float | None:
    confs = [p.mean_confidence for p in pages if p.needs_ocr and p.mean_confidence is not None]
    if not confs:
        return None
    return round(sum(confs) / len(confs), 4)


class VisionPageFallbackService:
    """Routes ONLY OCR-flagged low-confidence pages to a vision model within budget (#271)."""

    def __init__(
        self,
        vision_client: FallbackVisionClient | None,
        *,
        enabled: bool = False,
        max_pages_per_doc: int = 5,
        max_cost_usd_per_doc: float = 0.05,
        max_image_dimension: int = 1600,
        max_output_tokens: int = 2048,
    ) -> None:
        self._vision_client = vision_client
        self.enabled = enabled
        self.max_pages_per_doc = max(1, max_pages_per_doc)
        self.max_cost_usd_per_doc = max(0.0, max_cost_usd_per_doc)
        self.max_image_dimension = max(512, max_image_dimension)
        self.max_output_tokens = max(128, max_output_tokens)

    @classmethod
    def from_settings(
        cls,
        settings: RagSettings,
        *,
        vision_client: FallbackVisionClient | None = None,
    ) -> VisionPageFallbackService:
        """Build a VisionPageFallbackService from runtime settings and optional vision client."""
        return cls(
            vision_client,
            enabled=settings.vision_fallback_enabled,
            max_pages_per_doc=settings.vision_fallback_max_pages_per_doc,
            max_cost_usd_per_doc=settings.vision_fallback_max_cost_usd_per_doc,
            max_image_dimension=settings.vision_fallback_max_image_dimension,
            max_output_tokens=settings.vision_fallback_max_output_tokens,
        )

    async def enhance_flagged_pages(
        self,
        file_path: Path,
        result: DocumentParseResult,
        *,
        is_pdf: bool,
        language_hint: LanguageCode | None = None,
    ) -> DocumentParseResult:
        """Read flagged low-confidence pages via vision fallback, skipping readable pages."""
        if not self.enabled or self._vision_client is None or not result.vision_flagged_pages:
            return result

        flagged_set = set(result.vision_flagged_pages)
        candidate_pages = [
            page
            for page in result.pages
            if page.needs_vision_fallback and page.page_number in flagged_set
        ]
        if not candidate_pages:
            return result

        t_start = time.perf_counter()
        attempted = 0
        total_cost = 0.0
        total_in = 0
        total_out = 0
        budget_exhausted = False
        last_provider: str | None = None
        last_model: str | None = None

        for page in candidate_pages:
            if attempted >= self.max_pages_per_doc:
                budget_exhausted = True
                break
            if self.max_cost_usd_per_doc > 0.0 and total_cost >= self.max_cost_usd_per_doc:
                budget_exhausted = True
                break

            attempted += 1
            try:
                image_b64 = await asyncio.to_thread(
                    _render_page_jpeg_base64,
                    file_path,
                    page_number=page.page_number,
                    is_pdf=is_pdf,
                    max_dimension=self.max_image_dimension,
                )
                vision_res = await self._vision_client.extract_page_text(
                    VisionOCRRequest(
                        image_base64=image_b64,
                        mime_type="image/jpeg",
                        language_hint=language_hint,
                        page_number=page.page_number,
                        max_tokens=self.max_output_tokens,
                    )
                )
            except (ModelProviderError, ValueError, OSError) as exc:
                error_code = (
                    exc.error_code if isinstance(exc, ProviderCallError) else type(exc).__name__
                )
                _logger.warning(
                    "Vision fallback skipped page after error (%s)",
                    error_code,
                    extra={
                        "request_id": get_request_id(),
                        "stage": "vision_fallback",
                        "result": "degraded",
                        "page_number": page.page_number,
                        "error_code": error_code,
                    },
                )
                continue

            total_cost = round(total_cost + vision_res.usage.cost_usd, 8)
            total_in += vision_res.usage.tokens_in
            total_out += vision_res.usage.tokens_out
            last_provider = vision_res.provider_used
            last_model = vision_res.model_used

            if vision_res.raw_text.strip():
                new_blocks: list[ExtractedBlock] = []
                new_tables: list[list[list[str]]] = []
                for idx, vblock in enumerate(vision_res.blocks):
                    table_rows = (
                        _extract_table_rows(vblock.text) if vblock.block_type == "table" else None
                    )
                    if table_rows is not None:
                        new_tables.append([list(row) for row in table_rows])
                    zone = CitationZone(
                        x=vblock.x,
                        y=vblock.y,
                        width=vblock.width,
                        height=vblock.height,
                    )
                    new_blocks.append(
                        ExtractedBlock(
                            text=vblock.text,
                            zone=zone,
                            block_type=vblock.block_type,
                            confidence=vision_res.confidence,
                            source="vision_model",
                            block_id=f"p{page.page_number}-b{idx}",
                            heading_level=2 if vblock.block_type == "heading" else None,
                            table_rows=table_rows,
                        )
                    )

                page.blocks = new_blocks
                page.tables = new_tables
                page.text = vision_res.raw_text.strip()
                page.source = "vision_model"
                page.vision_fallback_used = True
                page.needs_vision_fallback = False
                page.mean_confidence = vision_res.confidence
                result.vision_completed_pages.append(page.page_number)

            # Stop before exceeding budget on next page if paid usage hit cap.
            if self.max_cost_usd_per_doc == 0.0 and total_cost > 0.0:
                budget_exhausted = attempted < len(candidate_pages)
                break

        result.vision_cost_usd = round(result.vision_cost_usd + total_cost, 8)
        result.vision_tokens_in += total_in
        result.vision_tokens_out += total_out
        result.vision_budget_exhausted = result.vision_budget_exhausted or budget_exhausted
        if result.vision_completed_pages:
            result.mean_ocr_confidence = _recompute_mean_ocr_confidence(result.pages)

        elapsed_ms = round((time.perf_counter() - t_start) * 1000.0, 2)
        result.elapsed_ms = round(result.elapsed_ms + elapsed_ms, 2)
        _logger.info(
            "Vision page fallback finished",
            extra={
                "request_id": get_request_id(),
                "stage": "vision_fallback",
                "result": "ok",
                "vision_pages_flagged": len(candidate_pages),
                "vision_pages_attempted": attempted,
                "vision_pages_completed": len(result.vision_completed_pages),
                "vision_tokens_in": total_in,
                "vision_tokens_out": total_out,
                "vision_cost_usd": result.vision_cost_usd,
                "vision_budget_exhausted": result.vision_budget_exhausted,
                "provider_used": last_provider,
                "model_used": last_model,
                "latency_ms": elapsed_ms,
            },
        )
        return result
