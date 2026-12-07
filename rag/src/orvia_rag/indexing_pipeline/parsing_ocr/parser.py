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

_PDF_MIME_TYPES = frozenset({"application/pdf", "application/x-pdf"})


def _has_pdf_signature(path: Path) -> bool:
    with path.open("rb") as handle:
        return handle.read(5) == b"%PDF-"


class DocumentParserService:
    """Routes verified loaded documents to native PDF extraction or visual OCR (#228, #229)."""

    def __init__(
        self,
        *,
        pdf_extractor: NativePdfExtractor,
        ocr_handler: PageOcrHandler | None = None,
    ) -> None:
        self._pdf_extractor = pdf_extractor
        self._ocr_handler = ocr_handler

    @classmethod
    def from_settings(
        cls,
        settings: RagSettings,
        *,
        ocr_handler: PageOcrHandler | None = None,
    ) -> DocumentParserService:
        return cls(
            pdf_extractor=NativePdfExtractor.from_settings(settings),
            ocr_handler=ocr_handler,
        )

    @property
    def pdf_extractor(self) -> NativePdfExtractor:
        return self._pdf_extractor

    @property
    def ocr_handler(self) -> PageOcrHandler | None:
        return self._ocr_handler

    async def parse_file(
        self,
        file_path: Path | str,
        *,
        mime_type: str,
        language_hint: LanguageCode | None = None,
    ) -> DocumentParseResult:
        """Parse a raw document into reading-order pages with 0..1 block coordinates."""
        path = Path(file_path)
        lowered_mime = mime_type.strip().lower()
        is_pdf = lowered_mime in _PDF_MIME_TYPES or path.suffix.lower() == ".pdf"
        if not is_pdf:
            is_pdf = await asyncio.to_thread(_has_pdf_signature, path)

        if is_pdf:
            return await self._pdf_extractor.extract(
                path,
                ocr_handler=self._ocr_handler,
                language_hint=language_hint,
            )

        raise UnsupportedDocumentFormatError(mime_type)
