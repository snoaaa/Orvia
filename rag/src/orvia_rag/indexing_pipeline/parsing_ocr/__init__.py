"""Parsing & OCR box: DeepDoc-inspired PDF extraction, OCR bounding boxes, language (#228-#230)."""

from orvia_rag.indexing_pipeline.parsing_ocr.geometry import (
    merge_lines_into_blocks,
    normalize_bbox_to_citation_zone,
    point_in_bbox,
    sort_blocks_reading_order,
    union_zones,
)
from orvia_rag.indexing_pipeline.parsing_ocr.language import (
    LanguageDetectionResult,
    PageLanguageDetector,
    detect_text_language,
)
from orvia_rag.indexing_pipeline.parsing_ocr.models import (
    BlockType,
    DetectedPageLanguage,
    DocumentCorruptedError,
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
from orvia_rag.indexing_pipeline.parsing_ocr.ocr_engine import (
    VisualOcrExtractor,
    get_cached_rapidocr,
    parse_tesseract_tsv,
)
from orvia_rag.indexing_pipeline.parsing_ocr.office_text import extract_office_or_text
from orvia_rag.indexing_pipeline.parsing_ocr.parser import DocumentParserService
from orvia_rag.indexing_pipeline.parsing_ocr.preprocess import (
    ImagePreprocessingResult,
    VisualExtractionError,
    estimate_skew_angle_degrees,
    load_image_with_exif_and_heic,
    map_quad_to_original_zone,
    prepare_image_for_ocr,
    rasterize_pdf_pages_rgb,
)
from orvia_rag.indexing_pipeline.parsing_ocr.vision_fallback import VisionPageFallbackService

__all__ = [
    "BlockType",
    "DetectedPageLanguage",
    "DocumentCorruptedError",
    "DocumentParseResult",
    "DocumentParserService",
    "ExtractedBlock",
    "ExtractedPage",
    "ExtractionSource",
    "ImagePreprocessingResult",
    "LanguageDetectionResult",
    "NativePdfExtractor",
    "OcrRouteReason",
    "PageLanguageDetector",
    "PageOcrHandler",
    "PdfExtractionError",
    "UnsupportedDocumentFormatError",
    "VisionPageFallbackService",
    "VisualExtractionError",
    "VisualOcrExtractor",
    "detect_text_language",
    "estimate_skew_angle_degrees",
    "extract_office_or_text",
    "get_cached_rapidocr",
    "load_image_with_exif_and_heic",
    "map_quad_to_original_zone",
    "merge_lines_into_blocks",
    "normalize_bbox_to_citation_zone",
    "parse_tesseract_tsv",
    "point_in_bbox",
    "prepare_image_for_ocr",
    "rasterize_pdf_pages_rgb",
    "sort_blocks_reading_order",
    "union_zones",
]
