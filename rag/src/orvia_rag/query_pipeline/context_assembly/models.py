"""Domain models for assembled, numbered, budget-bounded LLM context (#249, #250)."""

from __future__ import annotations

import html
from dataclasses import dataclass, replace
from typing import Literal
from uuid import uuid4

from orvia_rag.contracts import CitationZone, MessageCitation
from orvia_rag.query_pipeline.retrieval.models import ChunkSpanInfo

ContextOrderingMode = Literal["relevance", "document_page"]
CompressionMethod = Literal["none", "extractive", "model"]


def format_passage_block(
    *,
    number: int,
    document_name: str,
    version_number: int,
    page_or_image_id: str,
    section_title: str | None,
    text: str,
) -> str:
    """Format a numbered passage block with XML fencing and explicit provenance attributes."""
    doc_attr = html.escape(document_name, quote=True)
    page_attr = html.escape(page_or_image_id, quote=True)
    section_part = f' section="{html.escape(section_title, quote=True)}"' if section_title else ""
    body = text.strip()
    return (
        f'<passage id="[{number}]" doc="{doc_attr}" version="{version_number}" '
        f'page="{page_attr}"{section_part}>\n{body}\n</passage>'
    )


@dataclass(slots=True, frozen=True)
class AssembledPassage:
    """Single numbered context passage retaining complete source provenance (#249, #250)."""

    number: int
    chunk_id: str
    source_chunk_ids: tuple[str, ...]
    document_id: str
    version_id: str
    document_name: str
    version_number: int
    school_id: str
    space_id: str
    language: str
    page_number: int
    page_or_image_id: str
    pages: tuple[int, ...]
    page_or_image_ids: tuple[str, ...]
    block_ids: tuple[str, ...]
    section_title: str | None
    is_table: bool
    chunk_index: int
    zone: CitationZone | None
    text: str
    score: float
    token_count: int
    compressed: bool = False
    compression_method: CompressionMethod = "none"
    block_spans: tuple[ChunkSpanInfo, ...] = ()

    def to_formatted_block(self) -> str:
        """Render the fenced `<passage id="[n]" ...>` block for prompt assembly."""
        return format_passage_block(
            number=self.number,
            document_name=self.document_name,
            version_number=self.version_number,
            page_or_image_id=self.page_or_image_id,
            section_title=self.section_title,
            text=self.text,
        )

    def with_number(self, number: int) -> AssembledPassage:
        """Return a copy with an updated 1-based citation number."""
        return replace(self, number=number)

    def to_citation(
        self,
        *,
        citation_id: str | None = None,
        excerpt_max_chars: int = 800,
    ) -> MessageCitation:
        """Project this assembled passage to a verifiable MessageCitation."""
        cleaned = self.text.strip()
        excerpt = cleaned[:excerpt_max_chars] if cleaned else self.page_or_image_id
        return MessageCitation(
            id=(citation_id or str(uuid4())).lower(),
            marker=self.number,
            document_id=self.document_id,
            version_id=self.version_id,
            document_name=self.document_name,
            version_number=self.version_number,
            page_or_image_id=self.page_or_image_id,
            excerpt=excerpt,
            zone=self.zone,
            available=True,
        )


@dataclass(slots=True, frozen=True)
class AssembledContext:
    """Budget-compliant, deduplicated, numbered context ready for prompt building (#249, #250)."""

    passages: tuple[AssembledPassage, ...]
    formatted_context: str
    total_tokens: int
    token_budget: int
    dedup_removed_count: int
    merged_neighbor_count: int
    dropped_budget_count: int
    compressed_count: int
    ordering: ContextOrderingMode
    elapsed_ms: float

    @property
    def passage_map(self) -> dict[int, AssembledPassage]:
        """Return a strict 1-to-1 map from citation marker [n] to its AssembledPassage."""
        return {p.number: p for p in self.passages}

    def get_passage(self, number: int) -> AssembledPassage | None:
        """Look up a single passage by its 1-based [n] marker."""
        for passage in self.passages:
            if passage.number == number:
                return passage
        return None
