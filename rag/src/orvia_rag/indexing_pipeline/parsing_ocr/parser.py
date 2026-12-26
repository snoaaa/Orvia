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
from orvia_rag.indexing_pipeline.parsing_ocr.office_text import extract_office_or_text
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
_MIME_KIND_MAP: dict[str, str] = {
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
    "application/vnd.oasis.opendocument.text": "odt",
    "application/vnd.oasis.opendocument.spreadsheet": "ods",
    "application/vnd.oasis.opendocument.presentation": "odp",
    "text/plain": "txt",
    "text/markdown": "md",
    "text/x-markdown": "md",
    "text/csv": "csv",
    "application/csv": "csv",
    "text/tab-separated-values": "csv",
    "application/msword": "doc",
    "application/vnd.ms-powerpoint": "ppt",
    "application/vnd.ms-excel": "xls",
}
_SUFFIX_KIND_MAP: dict[str, str] = {
    ".docx": "docx",
    ".pptx": "pptx",
    ".xlsx": "xlsx",
    ".odt": "odt",
    ".ods": "ods",
    ".odp": "odp",
    ".txt": "txt",
    ".md": "md",
    ".markdown": "md",
    ".csv": "csv",
    ".tsv": "csv",
    ".doc": "doc",
    ".ppt": "ppt",
    ".xls": "xls",
}
_STRUCTURED_TEXT_AND_OFFICE_KINDS = frozenset(
    {"docx", "pptx", "xlsx", "odt", "ods", "odp", "txt", "md", "csv", "doc", "ppt", "xls"}
)
_UNSUPPORTED_TEXT_MIME_TYPES = frozenset(
    {"text/html", "text/xml", "text/css", "text/javascript", "text/ecmascript", "text/rtf"}
)


def _detect_zip_container_kind(path: Path) -> str | None:
    import zipfile

    try:
        with zipfile.ZipFile(path, "r") as zf:
            names = set(zf.namelist())
            if "word/document.xml" in names:
                return "docx"
            if "ppt/presentation.xml" in names:
                return "pptx"
            if "xl/workbook.xml" in names:
                return "xlsx"
            if "mimetype" in names and "content.xml" in names:
                odf_mime = zf.read("mimetype").decode("ascii", errors="ignore").strip().lower()
                if odf_mime in _MIME_KIND_MAP:
                    return _MIME_KIND_MAP[odf_mime]
    except (zipfile.BadZipFile, OSError):
        return None
    return None


def _detect_ole2_kind(path: Path) -> str:
    """Classify a legacy OLE2 compound file by its stream names (mirrors backend sniffing)."""
    with path.open("rb") as handle:
        sample = handle.read(512 * 1024)
    for needle, kind in (
        ("WordDocument", "doc"),
        ("PowerPoint Document", "ppt"),
        ("Workbook", "xls"),
        ("Book", "xls"),
    ):
        if needle.encode("utf-16le") in sample or needle.encode("latin-1") in sample:
            return kind
    return "unknown"


def _looks_like_text(path: Path) -> bool:
    """Return True for a file whose leading bytes decode as UTF-8 without binary control bytes."""
    with path.open("rb") as handle:
        sample = handle.read(8192)
    if not sample or b"\x00" in sample:
        return False
    if any(b < 0x09 or 0x0D < b < 0x20 for b in sample):
        return False
    try:
        sample.decode("utf-8")
    except UnicodeDecodeError as exc:
        # Tolerate a multi-byte sequence cut at the sample boundary.
        return exc.start >= len(sample) - 3
    return True


def _detect_file_kind(path: Path, mime_type: str) -> str:
    lowered_mime = mime_type.strip().lower().split(";", 1)[0].strip()
    suffix = path.suffix.lower()
    if lowered_mime in _PDF_MIME_TYPES or suffix == ".pdf":
        return "pdf"
    if lowered_mime in _IMAGE_MIME_TYPES or suffix in _IMAGE_SUFFIXES:
        return "image"
    if lowered_mime in _MIME_KIND_MAP:
        return _MIME_KIND_MAP[lowered_mime]
    if suffix in _SUFFIX_KIND_MAP:
        return _SUFFIX_KIND_MAP[suffix]
    with path.open("rb") as handle:
        header = handle.read(16)
    if header.startswith(b"%PDF-"):
        return "pdf"
    if (
        header.startswith(b"\xff\xd8\xff")
        or header.startswith(b"\x89PNG\r\n\x1a\n")
        or header.startswith((b"II*\x00", b"MM\x00*"))
        or (header.startswith(b"RIFF") and header[8:12] == b"WEBP")
        or (
            len(header) >= 12
            and header[4:8] == b"ftyp"
            and header[8:12] in {b"heic", b"heix", b"heim", b"heis", b"mif1", b"msf1"}
        )
    ):
        return "image"
    if header.startswith(b"PK\x03\x04"):
        zip_kind = _detect_zip_container_kind(path)
        if zip_kind is not None:
            return zip_kind
    if header.startswith(b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1"):
        return _detect_ole2_kind(path)
    if lowered_mime not in _UNSUPPORTED_TEXT_MIME_TYPES and (
        lowered_mime.startswith("text/") or _looks_like_text(path)
    ):
        return "txt"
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
        elif kind in _STRUCTURED_TEXT_AND_OFFICE_KINDS:
            result = await extract_office_or_text(path, kind=kind, mime_type=mime_type)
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
