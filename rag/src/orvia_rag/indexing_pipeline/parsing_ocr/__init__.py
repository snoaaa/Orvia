"""Parsing & OCR box: DeepDoc-inspired PDF extraction, OCR bounding boxes, language (#228-#230)."""

from orvia_rag.indexing_pipeline.parsing_ocr.geometry import (
    merge_lines_into_blocks,
    normalize_bbox_to_citation_zone,
    point_in_bbox,
    sort_blocks_reading_order,
    union_zones,
)
from orvia_rag.indexing_pipeline.parsing_ocr.models import (
    BlockType,
    DetectedPageLanguage,
    DocumentParseResult,
    ExtractedBlock,
    ExtractedPage,
    ExtractionSource,
    OcrRouteReason,
    PageOcrHandler,
    PdfExtractionError,
    UnsupportedDocumentFormatError,
)
from orvia_rag.indexing_pipeline.parsing_ocr.native_pdf import NativePdfExtractor
from orvia_rag.indexing_pipeline.parsing_ocr.parser import DocumentParserService

__all__ = [
    "BlockType",
    "DetectedPageLanguage",
    "DocumentParseResult",
    "DocumentParserService",
    "ExtractedBlock",
    "ExtractedPage",
    "ExtractionSource",
    "NativePdfExtractor",
    "OcrRouteReason",
    "PageOcrHandler",
    "PdfExtractionError",
    "UnsupportedDocumentFormatError",
    "merge_lines_into_blocks",
    "normalize_bbox_to_citation_zone",
    "point_in_bbox",
    "sort_blocks_reading_order",
    "union_zones",
]
