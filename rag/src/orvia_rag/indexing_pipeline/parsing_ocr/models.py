"""Domain models and OCR routing protocols for PDF & visual extraction (#228-#230)."""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Literal, Protocol

from orvia_rag.contracts import CitationZone, LanguageCode
from orvia_rag.indexing_pipeline.worker.models import PermanentJobError

BlockType = Literal["heading", "text", "table", "caption"]
ExtractionSource = Literal[
    "native_pdf",
    "pypdf_fallback",
    "ocr",
    "ocr_tesseract",
    "vision_model",
    "office_xml",
    "opendocument",
    "structured_text",
    "office_legacy",
    "empty",
]
OcrRouteReason = Literal[
    "no_text_layer",
    "low_text_density",
    "broken_font_encoding",
    "pdf_extraction_error",
    "image_document",
]
DetectedPageLanguage = Literal["fr", "en", "other"]


class PdfExtractionError(PermanentJobError):
    """Non-retryable failure raised when a PDF is encrypted, unreadable, or corrupt."""

    def __init__(self, message: str, *, error_code: str = "RAG_PDF_CORRUPTED") -> None:
        super().__init__(message, error_code=error_code)


class DocumentCorruptedError(PermanentJobError):
    """Non-retryable failure raised when an Office/OpenDocument/text container cannot be read."""

    def __init__(self, message: str, *, error_code: str = "RAG_DOCUMENT_CORRUPTED") -> None:
        super().__init__(message, error_code=error_code)


class UnsupportedDocumentFormatError(PermanentJobError):
    """Non-retryable failure raised when a document MIME/signature cannot be parsed."""

    def __init__(self, mime_type: str) -> None:
        super().__init__(
            f"Unsupported document format for parsing/OCR: '{mime_type}'.",
            error_code="RAG_UNSUPPORTED_DOCUMENT_FORMAT",
        )


@dataclass(slots=True)
class ExtractedBlock:
    """Single reading-order text, heading, or table block with normalized 0..1 zone."""

    text: str
    zone: CitationZone | None = None
    block_type: BlockType = "text"
    confidence: float | None = None
    source: ExtractionSource = "native_pdf"
    block_id: str = ""
    heading_level: int | None = None
    font_size: float | None = None
    is_bold: bool = False
    table_rows: tuple[tuple[str, ...], ...] | None = None


@dataclass(slots=True)
class ExtractedPage:
    """Structured per-page output produced by native PDF, OCR, or vision extractors."""

    page_number: int
    page_or_image_id: str
    width: float
    height: float
    text: str
    blocks: list[ExtractedBlock] = field(default_factory=list)
    tables: list[list[list[str]]] = field(default_factory=list)
    language: DetectedPageLanguage | None = None
    language_confidence: float | None = None
    language_scores: dict[str, float] = field(default_factory=dict)
    source: ExtractionSource = "native_pdf"
    has_text_layer: bool = True
    needs_ocr: bool = False
    ocr_reason: OcrRouteReason | None = None
    mean_confidence: float | None = None
    needs_vision_fallback: bool = False
    vision_fallback_used: bool = False
    elapsed_ms: float = 0.0


@dataclass(slots=True)
class DocumentParseResult:
    """Document-level extraction result feeding language, chunking, and worker telemetry."""

    pages: list[ExtractedPage]
    page_count: int
    native_pages_count: int = 0
    ocr_routed_pages_count: int = 0
    ocr_completed_pages_count: int = 0
    mean_ocr_confidence: float | None = None
    vision_flagged_pages: list[int] = field(default_factory=list)
    vision_completed_pages: list[int] = field(default_factory=list)
    vision_cost_usd: float = 0.0
    vision_tokens_in: int = 0
    vision_tokens_out: int = 0
    vision_budget_exhausted: bool = False
    primary_language: DetectedPageLanguage | None = None
    language_counts: dict[str, int] = field(default_factory=dict)
    elapsed_ms: float = 0.0


class PageOcrHandler(Protocol):
    """Async protocol plugged into native PDF extraction to OCR scanned/low-text pages."""

    async def ocr_pdf_pages(
        self,
        pdf_path: Path,
        page_numbers: Sequence[int],
        *,
        language_hint: LanguageCode | None = None,
    ) -> dict[int, ExtractedPage]:
        """Rasterize and OCR the requested 1-based PDF page numbers."""
        ...
