"""Structure-aware chunker respecting headings, paragraphs, tables & provenance (#231)."""

from __future__ import annotations

import hashlib
import math
import re
import uuid
from collections.abc import Callable
from dataclasses import dataclass

from orvia_rag.contracts import CitationZone, LanguageCode
from orvia_rag.core.config import RagSettings
from orvia_rag.indexing_pipeline.chunking.models import (
    ChunkPageSpan,
    DocumentChunk,
    DocumentChunkResult,
)
from orvia_rag.indexing_pipeline.parsing_ocr.geometry import union_zones
from orvia_rag.indexing_pipeline.parsing_ocr.language import detect_text_language
from orvia_rag.indexing_pipeline.parsing_ocr.models import (
    DetectedPageLanguage,
    DocumentParseResult,
    ExtractedBlock,
    ExtractedPage,
)

# Fixed project UUID namespace so deterministic chunk_id generation is identical across machines.
_ORVIA_CHUNK_NAMESPACE = uuid.UUID("a34e8c92-6e1b-4c28-9a43-59b2d714a101")
_FULL_PAGE_ZONE = CitationZone(x=0.0, y=0.0, width=1.0, height=1.0)
_TOKEN_UNIT_RE = re.compile(r"\S+")
_SENTENCE_SPLIT_RE = re.compile(r"(?<=[.!?…])\s+(?=[A-ZÀ-ÖØ-Þ0-9\"«(])")


def estimate_chunk_tokens(text: str) -> int:
    """Fast deterministic token estimator aligned with subword models (~4 chars/token)."""
    stripped = text.strip()
    if not stripped:
        return 0
    return sum(max(1, math.ceil(len(tok) / 4)) for tok in _TOKEN_UNIT_RE.findall(stripped))


def compute_deterministic_chunk_id(
    *,
    document_id: str,
    version_id: str,
    chunk_index: int,
    text: str,
    pages: tuple[int, ...],
) -> str:
    """Derive a stable UUIDv5 so re-running the same version overwrites cleanly."""
    content_digest = hashlib.sha256(text.encode("utf-8")).hexdigest()
    page_sig = ",".join(str(p) for p in pages)
    key = f"{document_id.lower()}:{version_id.lower()}:{chunk_index}:{page_sig}:{content_digest}"
    return str(uuid.uuid5(_ORVIA_CHUNK_NAMESPACE, key))


@dataclass(slots=True)
class _TextAtom:
    """Atomic text piece retaining its source page, block ID, language & bounding box."""

    text: str
    page_number: int
    page_or_image_id: str
    block_id: str
    zone: CitationZone
    language: DetectedPageLanguage
    is_mixed_page: bool
    section_title: str | None
    is_heading: bool = False


def split_sentences(text: str) -> list[str]:
    """Split bilingual FR/EN text into clean non-empty sentences or lines."""
    cleaned = text.strip()
    if not cleaned:
        return []
    parts = [p.strip() for p in _SENTENCE_SPLIT_RE.split(cleaned) if p.strip()]
    if len(parts) <= 1 and "\n" in cleaned:
        parts = [ln.strip() for ln in cleaned.splitlines() if ln.strip()]
    return parts or [cleaned]


_split_sentences = split_sentences


def _split_oversized_sentence(
    sentence: str,
    max_tokens: int,
    token_counter: Callable[[str], int],
) -> list[str]:
    words = sentence.split()
    if not words:
        return []
    slices: list[str] = []
    cur: list[str] = []
    for word in words:
        candidate = " ".join([*cur, word])
        if cur and token_counter(candidate) > max_tokens:
            slices.append(" ".join(cur))
            cur = [word]
        else:
            cur.append(word)
    if cur:
        slices.append(" ".join(cur))
    return slices


def _format_table_rows(rows: tuple[tuple[str, ...], ...]) -> str:
    return "\n".join(" | ".join(cell.strip() for cell in row) for row in rows if any(row))


class DocumentChunker:
    """Splits parsed, language-tagged pages into structure-aware overlapping chunks (#231)."""

    def __init__(
        self,
        *,
        chunk_size_tokens: int = 512,
        chunk_overlap_tokens: int = 64,
        min_chunk_tokens: int = 16,
        merge_across_pages: bool = True,
        token_counter: Callable[[str], int] | None = None,
    ) -> None:
        if chunk_size_tokens < 16:
            raise ValueError("chunk_size_tokens must be >= 16")
        if chunk_overlap_tokens < 0 or chunk_overlap_tokens >= chunk_size_tokens:
            raise ValueError("chunk_overlap_tokens must be in [0, chunk_size_tokens)")
        self.chunk_size_tokens = chunk_size_tokens
        self.chunk_overlap_tokens = chunk_overlap_tokens
        self.min_chunk_tokens = max(1, min_chunk_tokens)
        self.merge_across_pages = merge_across_pages
        self._count_tokens = token_counter or estimate_chunk_tokens

    @classmethod
    def from_settings(cls, settings: RagSettings) -> DocumentChunker:
        """Instantiate chunker configured by RagSettings default chunk size & overlap."""
        return cls(
            chunk_size_tokens=settings.default_chunk_size_tokens,
            chunk_overlap_tokens=settings.default_chunk_overlap_tokens,
        )

    def _effective_page_blocks(
        self,
        page: ExtractedPage,
        *,
        default_lang: DetectedPageLanguage,
    ) -> list[tuple[ExtractedBlock, str, DetectedPageLanguage, bool]]:
        page_lang: DetectedPageLanguage = page.language or default_lang
        is_mixed = page.language_scores.get("mixed", 0.0) >= 0.5

        if page.blocks:
            items: list[tuple[ExtractedBlock, str, DetectedPageLanguage, bool]] = []
            for idx, block in enumerate(page.blocks):
                txt = block.text.strip()
                if not txt and not block.table_rows:
                    continue
                if block.table_rows and not txt:
                    txt = _format_table_rows(block.table_rows)
                bid = block.block_id.strip() or f"p{page.page_number}-b{idx}"
                blk = (
                    block
                    if block.block_id == bid and block.zone is not None
                    else ExtractedBlock(
                        text=txt,
                        zone=block.zone or _FULL_PAGE_ZONE,
                        block_type=block.block_type,
                        confidence=block.confidence,
                        source=block.source,
                        block_id=bid,
                        heading_level=block.heading_level,
                        font_size=block.font_size,
                        is_bold=block.is_bold,
                        table_rows=block.table_rows,
                    )
                )
                items.append((blk, bid, page_lang, is_mixed))
            return items

        raw_page_text = page.text.strip()
        if not raw_page_text:
            return []
        bid = f"p{page.page_number}-b0"
        synth = ExtractedBlock(
            text=raw_page_text,
            zone=_FULL_PAGE_ZONE,
            block_type="text",
            confidence=page.mean_confidence,
            source=page.source,
            block_id=bid,
        )
        return [(synth, bid, page_lang, is_mixed)]

    def _resolve_chunk_language(
        self,
        raw_text: str,
        atoms: list[_TextAtom],
        *,
        fallback_language: DetectedPageLanguage,
    ) -> DetectedPageLanguage:
        langs = {a.language for a in atoms}
        has_mixed_page = any(a.is_mixed_page for a in atoms)
        if len(langs) == 1 and not has_mixed_page:
            return next(iter(langs))
        detected = detect_text_language(raw_text, fallback_language=fallback_language)
        return detected.language

    def _build_provenance_spans(
        self,
        atoms: list[_TextAtom],
    ) -> tuple[
        tuple[int, ...],
        tuple[str, ...],
        tuple[str, ...],
        CitationZone,
        tuple[ChunkPageSpan, ...],
    ]:
        # Preserve reading order of pages and deduplicated block_ids while merging boxes per page.
        page_order: list[int] = []
        page_to_id: dict[int, str] = {}
        page_block_ids: dict[int, list[str]] = {}
        page_zones_map: dict[int, list[CitationZone]] = {}
        all_block_ids: list[str] = []
        seen_blocks: set[str] = set()

        for atom in atoms:
            pno = atom.page_number
            if pno not in page_to_id:
                page_order.append(pno)
                page_to_id[pno] = atom.page_or_image_id
                page_block_ids[pno] = []
                page_zones_map[pno] = []
            if atom.block_id not in seen_blocks:
                seen_blocks.add(atom.block_id)
                all_block_ids.append(atom.block_id)
            if atom.block_id not in page_block_ids[pno]:
                page_block_ids[pno].append(atom.block_id)
            page_zones_map[pno].append(atom.zone)

        spans: list[ChunkPageSpan] = []
        for pno in page_order:
            merged_zone = union_zones(page_zones_map[pno]) or _FULL_PAGE_ZONE
            spans.append(
                ChunkPageSpan(
                    page_number=pno,
                    page_or_image_id=page_to_id[pno],
                    block_ids=tuple(page_block_ids[pno]),
                    zone=merged_zone,
                )
            )

        primary_span = spans[0]
        return (
            tuple(page_order),
            tuple(page_to_id[p] for p in page_order),
            tuple(all_block_ids),
            primary_span.zone,
            tuple(spans),
        )

    def _finalize_chunk(
        self,
        *,
        atoms: list[_TextAtom],
        raw_text: str,
        chunk_index: int,
        document_id: str,
        version_id: str,
        school_id: str,
        space_id: str,
        document_name: str,
        version_number: int,
        section_title: str | None,
        is_table: bool,
        has_overlap: bool,
        fallback_language: DetectedPageLanguage,
    ) -> DocumentChunk:
        (
            pages,
            page_or_image_ids,
            block_ids,
            primary_zone,
            page_zones,
        ) = self._build_provenance_spans(atoms)
        lang = self._resolve_chunk_language(raw_text, atoms, fallback_language=fallback_language)

        cleaned_raw = raw_text.strip()
        if section_title and not cleaned_raw.startswith(section_title):
            contextual = f"{section_title}\n{cleaned_raw}"
        else:
            contextual = cleaned_raw

        chunk_id = compute_deterministic_chunk_id(
            document_id=document_id,
            version_id=version_id,
            chunk_index=chunk_index,
            text=contextual,
            pages=pages,
        )
        return DocumentChunk(
            chunk_id=chunk_id,
            chunk_index=chunk_index,
            document_id=document_id,
            version_id=version_id,
            school_id=school_id,
            space_id=space_id,
            document_name=document_name,
            version_number=version_number,
            text=contextual,
            raw_text=cleaned_raw,
            token_count=self._count_tokens(contextual),
            page_number=pages[0],
            page_or_image_id=page_or_image_ids[0],
            pages=pages,
            page_or_image_ids=page_or_image_ids,
            block_ids=block_ids,
            zone=primary_zone,
            page_zones=page_zones,
            language=lang,
            section_title=section_title,
            is_table=is_table,
            has_overlap=has_overlap,
        )

    def _select_overlap_atoms(
        self,
        atoms: list[_TextAtom],
        *,
        target_overlap_tokens: int,
    ) -> list[_TextAtom]:
        if target_overlap_tokens <= 0 or not atoms:
            return []
        selected: list[_TextAtom] = []
        used_tokens = 0
        # Walk backwards collecting whole trailing atoms within overlap budget.
        for atom in reversed(atoms):
            atom_tok = self._count_tokens(atom.text)
            if selected and used_tokens + atom_tok > target_overlap_tokens:
                break
            if not selected and atom_tok > target_overlap_tokens:
                # Trim only tail words if the single trailing atom is larger than overlap budget.
                words = atom.text.split()
                tail_words: list[str] = []
                for word in reversed(words):
                    candidate = " ".join([word, *tail_words])
                    if tail_words and self._count_tokens(candidate) > target_overlap_tokens:
                        break
                    tail_words.insert(0, word)
                tail_text = " ".join(tail_words).strip()
                if tail_text:
                    selected.insert(
                        0,
                        _TextAtom(
                            text=tail_text,
                            page_number=atom.page_number,
                            page_or_image_id=atom.page_or_image_id,
                            block_id=atom.block_id,
                            zone=atom.zone,
                            language=atom.language,
                            is_mixed_page=atom.is_mixed_page,
                            section_title=atom.section_title,
                        ),
                    )
                break
            selected.insert(0, atom)
            used_tokens += atom_tok
            if used_tokens >= target_overlap_tokens:
                break
        return selected

    def _chunk_table_block(
        self,
        block: ExtractedBlock,
        *,
        block_id: str,
        page_number: int,
        page_or_image_id: str,
        page_lang: DetectedPageLanguage,
        is_mixed_page: bool,
        section_title: str | None,
        document_id: str,
        version_id: str,
        school_id: str,
        space_id: str,
        document_name: str,
        version_number: int,
        start_index: int,
        fallback_language: DetectedPageLanguage,
    ) -> list[DocumentChunk]:
        zone = block.zone or _FULL_PAGE_ZONE
        rows = block.table_rows
        if rows is None or len(rows) < 2:
            raw = block.text.strip()
            atom = _TextAtom(
                text=raw,
                page_number=page_number,
                page_or_image_id=page_or_image_id,
                block_id=block_id,
                zone=zone,
                language=page_lang,
                is_mixed_page=is_mixed_page,
                section_title=section_title,
            )
            return [
                self._finalize_chunk(
                    atoms=[atom],
                    raw_text=raw,
                    chunk_index=start_index,
                    document_id=document_id,
                    version_id=version_id,
                    school_id=school_id,
                    space_id=space_id,
                    document_name=document_name,
                    version_number=version_number,
                    section_title=section_title,
                    is_table=True,
                    has_overlap=False,
                    fallback_language=fallback_language,
                )
            ]

        prefix_overhead = self._count_tokens(section_title) + 2 if section_title else 0
        budget = max(32, self.chunk_size_tokens - prefix_overhead)

        full_text = _format_table_rows(rows)
        if self._count_tokens(full_text) <= budget:
            atom = _TextAtom(
                text=full_text,
                page_number=page_number,
                page_or_image_id=page_or_image_id,
                block_id=block_id,
                zone=zone,
                language=page_lang,
                is_mixed_page=is_mixed_page,
                section_title=section_title,
            )
            return [
                self._finalize_chunk(
                    atoms=[atom],
                    raw_text=full_text,
                    chunk_index=start_index,
                    document_id=document_id,
                    version_id=version_id,
                    school_id=school_id,
                    space_id=space_id,
                    document_name=document_name,
                    version_number=version_number,
                    section_title=section_title,
                    is_table=True,
                    has_overlap=False,
                    fallback_language=fallback_language,
                )
            ]

        # Oversized table: repeat header row at the top of each row-bounded split chunk.
        header = rows[0]
        header_line = " | ".join(cell.strip() for cell in header)
        table_chunks: list[DocumentChunk] = []
        current_lines: list[str] = [header_line]
        idx = start_index

        for row in rows[1:]:
            row_line = " | ".join(cell.strip() for cell in row)
            candidate = "\n".join([*current_lines, row_line])
            if len(current_lines) > 1 and self._count_tokens(candidate) > budget:
                body = "\n".join(current_lines)
                atom = _TextAtom(
                    text=body,
                    page_number=page_number,
                    page_or_image_id=page_or_image_id,
                    block_id=block_id,
                    zone=zone,
                    language=page_lang,
                    is_mixed_page=is_mixed_page,
                    section_title=section_title,
                )
                table_chunks.append(
                    self._finalize_chunk(
                        atoms=[atom],
                        raw_text=body,
                        chunk_index=idx,
                        document_id=document_id,
                        version_id=version_id,
                        school_id=school_id,
                        space_id=space_id,
                        document_name=document_name,
                        version_number=version_number,
                        section_title=section_title,
                        is_table=True,
                        has_overlap=idx > start_index,
                        fallback_language=fallback_language,
                    )
                )
                idx += 1
                current_lines = [header_line, row_line]
            else:
                current_lines.append(row_line)

        if len(current_lines) > 1 or not table_chunks:
            body = "\n".join(current_lines)
            atom = _TextAtom(
                text=body,
                page_number=page_number,
                page_or_image_id=page_or_image_id,
                block_id=block_id,
                zone=zone,
                language=page_lang,
                is_mixed_page=is_mixed_page,
                section_title=section_title,
            )
            table_chunks.append(
                self._finalize_chunk(
                    atoms=[atom],
                    raw_text=body,
                    chunk_index=idx,
                    document_id=document_id,
                    version_id=version_id,
                    school_id=school_id,
                    space_id=space_id,
                    document_name=document_name,
                    version_number=version_number,
                    section_title=section_title,
                    is_table=True,
                    has_overlap=idx > start_index,
                    fallback_language=fallback_language,
                )
            )
        return table_chunks

    def chunk_document(
        self,
        parse_result: DocumentParseResult,
        *,
        document_id: str,
        version_id: str,
        school_id: str,
        space_id: str,
        document_name: str = "document",
        version_number: int = 1,
        language_hint: LanguageCode | None = None,
    ) -> DocumentChunkResult:
        """Split all parsed pages into structure-aware overlapping chunks with full provenance."""
        fallback_lang: DetectedPageLanguage = parse_result.primary_language or language_hint or "fr"
        chunks: list[DocumentChunk] = []

        current_section: str | None = None
        buffer: list[_TextAtom] = []
        buffer_has_overlap = False
        buffer_section: str | None = None

        def _buffer_body(atoms: list[_TextAtom]) -> str:
            return "\n\n".join(a.text for a in atoms if a.text.strip())

        def _body_budget(sec_title: str | None) -> int:
            overhead = self._count_tokens(sec_title) + 2 if sec_title else 0
            return max(16, self.chunk_size_tokens - overhead)

        def _flush_buffer(*, allow_overlap_carry: bool, drop_heading_only: bool = False) -> None:
            nonlocal buffer, buffer_has_overlap, buffer_section
            if not buffer:
                return
            if drop_heading_only and all(a.is_heading for a in buffer):
                # A heading with no body before the next heading/table carries no retrievable
                # facts on its own; it already prefixes the following chunks as section_title,
                # so emitting it would only add a near-empty noise vector to the index.
                buffer = []
                buffer_has_overlap = False
                return
            raw_text = _buffer_body(buffer)
            if not raw_text:
                buffer = []
                buffer_has_overlap = False
                return
            chunks.append(
                self._finalize_chunk(
                    atoms=buffer,
                    raw_text=raw_text,
                    chunk_index=len(chunks),
                    document_id=document_id,
                    version_id=version_id,
                    school_id=school_id,
                    space_id=space_id,
                    document_name=document_name,
                    version_number=version_number,
                    section_title=buffer_section,
                    is_table=False,
                    has_overlap=buffer_has_overlap,
                    fallback_language=fallback_lang,
                )
            )
            if allow_overlap_carry and self.chunk_overlap_tokens > 0:
                overlap_atoms = self._select_overlap_atoms(
                    buffer, target_overlap_tokens=self.chunk_overlap_tokens
                )
                buffer = overlap_atoms
                buffer_has_overlap = bool(overlap_atoms)
            else:
                buffer = []
                buffer_has_overlap = False

        for page in parse_result.pages:
            items = self._effective_page_blocks(page, default_lang=fallback_lang)
            if not items:
                continue

            if not self.merge_across_pages and buffer:
                _flush_buffer(allow_overlap_carry=False)

            for block, block_id, page_lang, is_mixed in items:
                zone = block.zone or _FULL_PAGE_ZONE
                if block.block_type == "heading":
                    # A new heading begins a fresh logical section; do not overlap across sections.
                    _flush_buffer(allow_overlap_carry=False, drop_heading_only=True)
                    heading_text = " ".join(block.text.split())
                    current_section = heading_text or current_section
                    buffer_section = current_section
                    buffer.append(
                        _TextAtom(
                            text=heading_text,
                            page_number=page.page_number,
                            page_or_image_id=page.page_or_image_id,
                            block_id=block_id,
                            zone=zone,
                            language=page_lang,
                            is_mixed_page=is_mixed,
                            section_title=current_section,
                            is_heading=True,
                        )
                    )
                    continue

                if block.block_type == "table" or block.table_rows is not None:
                    _flush_buffer(allow_overlap_carry=False, drop_heading_only=True)
                    t_chunks = self._chunk_table_block(
                        block,
                        block_id=block_id,
                        page_number=page.page_number,
                        page_or_image_id=page.page_or_image_id,
                        page_lang=page_lang,
                        is_mixed_page=is_mixed,
                        section_title=current_section,
                        document_id=document_id,
                        version_id=version_id,
                        school_id=school_id,
                        space_id=space_id,
                        document_name=document_name,
                        version_number=version_number,
                        start_index=len(chunks),
                        fallback_language=fallback_lang,
                    )
                    chunks.extend(t_chunks)
                    buffer_section = current_section
                    continue

                # Prose or caption block: break into sentence atoms so long blocks split gracefully.
                budget = _body_budget(current_section)
                if buffer and buffer_section != current_section:
                    _flush_buffer(allow_overlap_carry=False)
                buffer_section = current_section

                raw_sentences = _split_sentences(block.text)
                sentence_atoms: list[_TextAtom] = []
                for sent in raw_sentences:
                    if self._count_tokens(sent) > budget:
                        for sub in _split_oversized_sentence(sent, budget, self._count_tokens):
                            sentence_atoms.append(
                                _TextAtom(
                                    text=sub,
                                    page_number=page.page_number,
                                    page_or_image_id=page.page_or_image_id,
                                    block_id=block_id,
                                    zone=zone,
                                    language=page_lang,
                                    is_mixed_page=is_mixed,
                                    section_title=current_section,
                                )
                            )
                    else:
                        sentence_atoms.append(
                            _TextAtom(
                                text=sent,
                                page_number=page.page_number,
                                page_or_image_id=page.page_or_image_id,
                                block_id=block_id,
                                zone=zone,
                                language=page_lang,
                                is_mixed_page=is_mixed,
                                section_title=current_section,
                            )
                        )

                # Try adding whole paragraph first if it fits budget, else split by sentence.
                candidate_whole = _TextAtom(
                    text=block.text.strip(),
                    page_number=page.page_number,
                    page_or_image_id=page.page_or_image_id,
                    block_id=block_id,
                    zone=zone,
                    language=page_lang,
                    is_mixed_page=is_mixed,
                    section_title=current_section,
                )
                whole_body = _buffer_body([*buffer, candidate_whole])
                if self._count_tokens(whole_body) <= budget:
                    buffer.append(candidate_whole)
                    continue

                for atom in sentence_atoms:
                    candidate_body = _buffer_body([*buffer, atom])
                    if buffer and self._count_tokens(candidate_body) > budget:
                        # Avoid flushing ONLY a lone heading before body content arrives.
                        only_overlap_or_heading = (
                            all(a.text == buffer_section for a in buffer) and len(buffer) == 1
                        )
                        if not only_overlap_or_heading:
                            _flush_buffer(allow_overlap_carry=True)
                            buffer_section = current_section
                            # Drop stale overlap if carrying it pushes the new atom past budget.
                            if (
                                buffer
                                and self._count_tokens(_buffer_body([*buffer, atom])) > budget
                            ):
                                buffer = []
                                buffer_has_overlap = False
                    buffer.append(atom)

        # Keep a trailing lone heading only when it is the document's sole content.
        _flush_buffer(allow_overlap_carry=False, drop_heading_only=bool(chunks))

        table_count = sum(1 for c in chunks if c.is_table)
        multi_page_count = sum(1 for c in chunks if len(c.pages) > 1)
        total_toks = sum(c.token_count for c in chunks)
        return DocumentChunkResult(
            chunks=chunks,
            chunk_count=len(chunks),
            table_chunks_count=table_count,
            multi_page_chunks_count=multi_page_count,
            total_tokens=total_toks,
        )
