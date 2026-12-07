"""Unified document parsing & OCR orchestration service for indexing workers (#228, #229)."""

from __future__ import annotations

import asyncio
from pathlib import Path

from orvia_rag.contracts import LanguageCode
from orvia_rag.core.config import RagSettings
from orvia_rag.indexing_pipeline.parsing_ocr.models import (
    DocumentParseResult,
    PageOcrHandler,
    UnsupportedDocumentFormatError,
)
from orvia_rag.indexing_pipeline.parsing_ocr.native_pdf import NativePdfExtractor
from orvia_rag.indexing_pipeline.parsing_ocr.ocr_engine import VisualOcrExtractor
from orvia_rag.indexing_pipeline.parsing_ocr.vision_fallback import VisionPageFallbackService
from orvia_rag.model_providers.vision.providers import FallbackVisionClient

_PDF_MIME_TYPES = frozenset({"application/pdf", "application/x-pdf"})
_IMAGE_MIME_TYPES = frozenset(
    {
        "image/jpeg",
        "image/jpg",
        "image/png",
        "image/heic",
        "image/heif",
        "image/webp",
        "image/tiff",
    }
)
_IMAGE_SUFFIXES = frozenset({".jpg", ".jpeg", ".png", ".heic", ".heif", ".webp", ".tiff", ".tif"})


def _detect_file_kind(path: Path, mime_type: str) -> str:
    lowered_mime = mime_type.strip().lower()
    suffix = path.suffix.lower()
    if lowered_mime in _PDF_MIME_TYPES or suffix == ".pdf":
        return "pdf"
    if lowered_mime in _IMAGE_MIME_TYPES or suffix in _IMAGE_SUFFIXES:
        return "image"
    with path.open("rb") as handle:
        header = handle.read(16)
    if header.startswith(b"%PDF-"):
        return "pdf"
    if (
        header.startswith(b"\xff\xd8\xff")
        or header.startswith(b"\x89PNG\r\n\x1a\n")
        or (
            len(header) >= 12
            and header[4:8] == b"ftyp"
            and header[8:12] in {b"heic", b"heix", b"mif1"}
        )
    ):
        return "image"
    return "unknown"


class DocumentParserService:
    """Routes verified loaded documents to native PDF extraction or visual OCR (#228, #229)."""

    def __init__(
        self,
        *,
        pdf_extractor: NativePdfExtractor,
        ocr_handler: PageOcrHandler | None = None,
        visual_ocr: VisualOcrExtractor | None = None,
        vision_fallback: VisionPageFallbackService | None = None,
    ) -> None:
        self._pdf_extractor = pdf_extractor
        self._visual_ocr = visual_ocr
        self._ocr_handler = ocr_handler if ocr_handler is not None else visual_ocr
        self._vision_fallback = vision_fallback

    @classmethod
    def from_settings(
        cls,
        settings: RagSettings,
        *,
        ocr_handler: PageOcrHandler | None = None,
        visual_ocr: VisualOcrExtractor | None = None,
        vision_fallback: VisionPageFallbackService | None = None,
        vision_client: FallbackVisionClient | None = None,
    ) -> DocumentParserService:
        resolved_visual = visual_ocr or VisualOcrExtractor.from_settings(settings)
        resolved_vision = vision_fallback or VisionPageFallbackService.from_settings(
            settings,
            vision_client=vision_client,
        )
        return cls(
            pdf_extractor=NativePdfExtractor.from_settings(settings),
            ocr_handler=ocr_handler,
            visual_ocr=resolved_visual,
            vision_fallback=resolved_vision,
        )

    @property
    def pdf_extractor(self) -> NativePdfExtractor:
        return self._pdf_extractor

    @property
    def ocr_handler(self) -> PageOcrHandler | None:
        return self._ocr_handler

    @property
    def visual_ocr(self) -> VisualOcrExtractor | None:
        return self._visual_ocr

    @property
    def vision_fallback(self) -> VisionPageFallbackService | None:
        return self._vision_fallback

    async def parse_file(
        self,
        file_path: Path | str,
        *,
        mime_type: str,
        language_hint: LanguageCode | None = None,
    ) -> DocumentParseResult:
        """Parse a raw document into reading-order pages with 0..1 block coordinates."""
        path = Path(file_path)
        kind = await asyncio.to_thread(_detect_file_kind, path, mime_type)

        if kind == "pdf":
            result = await self._pdf_extractor.extract(
                path,
                ocr_handler=self._ocr_handler,
                language_hint=language_hint,
            )
        elif kind == "image" and self._visual_ocr is not None:
            result = await self._visual_ocr.ocr_image_file(
                path,
                language_hint=language_hint,
            )
        else:
            raise UnsupportedDocumentFormatError(mime_type)

        if self._vision_fallback is not None and result.vision_flagged_pages:
            result = await self._vision_fallback.enhance_flagged_pages(
                path,
                result,
                is_pdf=(kind == "pdf"),
                language_hint=language_hint,
            )
        return result
