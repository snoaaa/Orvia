"""Domain models for structure-aware document chunks and full provenance (#231)."""

from __future__ import annotations

from dataclasses import dataclass, field

from orvia_rag.contracts import CitationZone
from orvia_rag.indexing_pipeline.parsing_ocr.models import DetectedPageLanguage


@dataclass(slots=True, frozen=True)
class ChunkPageSpan:
    """Merged block IDs and [0..1] citation highlight box contributed by a single page."""

    page_number: int
    page_or_image_id: str
    block_ids: tuple[str, ...]
    zone: CitationZone


@dataclass(slots=True, frozen=True)
class DocumentChunk:
    """Structure-aware text/table chunk carrying deterministic ID and full provenance (#231)."""

    chunk_id: str
    chunk_index: int
    document_id: str
    version_id: str
    school_id: str
    space_id: str
    document_name: str
    version_number: int
    text: str
    raw_text: str
    token_count: int
    page_number: int
    page_or_image_id: str
    pages: tuple[int, ...]
    page_or_image_ids: tuple[str, ...]
    block_ids: tuple[str, ...]
    zone: CitationZone
    page_zones: tuple[ChunkPageSpan, ...]
    language: DetectedPageLanguage
    section_title: str | None = None
    is_table: bool = False
    has_overlap: bool = False


@dataclass(slots=True)
class DocumentChunkResult:
    """Output summary produced by DocumentChunker for indexing workers."""

    chunks: list[DocumentChunk] = field(default_factory=list)
    chunk_count: int = 0
    table_chunks_count: int = 0
    multi_page_chunks_count: int = 0
    total_tokens: int = 0
