"""Context assembly: deduplication, neighbor merge, ordering, numbering & budget (#249)."""

from __future__ import annotations

import re
import time
from collections.abc import Callable, Sequence
from dataclasses import dataclass, replace

from orvia_rag.core.config import RagSettings
from orvia_rag.indexing_pipeline.chunking.chunker import estimate_chunk_tokens
from orvia_rag.indexing_pipeline.parsing_ocr.geometry import union_zones
from orvia_rag.query_pipeline.context_assembly.models import (
    AssembledContext,
    AssembledPassage,
    ContextOrderingMode,
    format_passage_block,
)
from orvia_rag.query_pipeline.query_preprocessor.expander import fold_accents
from orvia_rag.query_pipeline.retrieval.models import ChunkSpanInfo, RetrievedChunkCandidate
from orvia_rag.support.observability import get_logger, get_request_id

_logger = get_logger("orvia_rag.query.context_assembly")

_WORD_RE = re.compile(r"[^\W_]+", re.UNICODE)
_WS_RE = re.compile(r"\s+")


@dataclass(slots=True)
class _MergedPassageUnit:
    """Intermediate passage unit before numbering and budget packing."""

    primary: RetrievedChunkCandidate
    source_chunk_ids: tuple[str, ...]
    block_ids: tuple[str, ...]
    chunk_index: int
    text: str
    score: float
    is_table: bool
    section_title: str | None
    zone: object  # CitationZone | None
    block_spans: tuple[ChunkSpanInfo, ...] = ()


def _candidate_spans(c: RetrievedChunkCandidate) -> tuple[ChunkSpanInfo, ...]:
    if c.page_zones:
        return tuple(
            ChunkSpanInfo(
                page_number=sp.page_number,
                page_or_image_id=sp.page_or_image_id,
                block_ids=sp.block_ids,
                zone=sp.zone,
                text=sp.text or c.text.strip(),
                score=float(c.score) if sp.score is None else sp.score,
            )
            for sp in c.page_zones
        )
    return (
        ChunkSpanInfo(
            page_number=c.page_number,
            page_or_image_id=c.page_or_image_id,
            block_ids=c.block_ids,
            zone=c.zone,
            text=c.text.strip(),
            score=float(c.score),
        ),
    )


def _normalize_for_dedup(text: str) -> str:
    folded = fold_accents(text).lower()
    return _WS_RE.sub(" ", folded).strip()


def _shingle_set(normalized_text: str) -> set[str]:
    words = _WORD_RE.findall(normalized_text)
    if len(words) < 3:
        return set(words)
    return {" ".join(words[i : i + 3]) for i in range(len(words) - 2)}


def _is_near_duplicate(
    cand_norm: str,
    cand_shingles: set[str],
    accepted: Sequence[tuple[str, set[str]]],
    *,
    jaccard_threshold: float,
) -> bool:
    if not cand_norm:
        return True
    for existing_norm, existing_shingles in accepted:
        if cand_norm == existing_norm:
            return True
        if not cand_shingles or not existing_shingles:
            continue
        inter = len(cand_shingles & existing_shingles)
        if inter == 0:
            continue
        union = len(cand_shingles | existing_shingles)
        jaccard = inter / union if union > 0 else 0.0
        if jaccard >= jaccard_threshold:
            return True
        smaller = min(len(cand_shingles), len(existing_shingles))
        if smaller >= 4 and (inter / smaller) >= max(0.88, jaccard_threshold):
            return True
    return False


def _merge_overlapping_text(left_text: str, right_text: str) -> str:
    """Concatenate adjacent chunk text while removing shared suffix/prefix overlap."""
    left_clean = left_text.strip()
    right_clean = right_text.strip()
    if not left_clean:
        return right_clean
    if not right_clean:
        return left_clean
    if right_clean in left_clean:
        return left_clean

    left_words = left_clean.split()
    right_words = right_clean.split()
    max_overlap = min(len(left_words), len(right_words), 96)
    overlap_len = 0
    for k in range(max_overlap, 2, -1):
        left_tail = [fold_accents(w).lower() for w in left_words[-k:]]
        right_head = [fold_accents(w).lower() for w in right_words[:k]]
        if left_tail == right_head:
            overlap_len = k
            break

    if overlap_len > 0:
        remainder = " ".join(right_words[overlap_len:]).strip()
        return f"{left_clean} {remainder}".strip() if remainder else left_clean
    return f"{left_clean}\n{right_clean}"


def _build_passage_block_tokens(
    unit: _MergedPassageUnit,
    *,
    number: int,
    token_counter: Callable[[str], int],
) -> tuple[str, int]:
    block = format_passage_block(
        number=number,
        document_name=unit.primary.document_name,
        version_number=unit.primary.version_number,
        page_or_image_id=unit.primary.page_or_image_id,
        section_title=unit.section_title,
        text=unit.text,
    )
    return block, token_counter(block)


def _unit_to_assembled_passage(
    unit: _MergedPassageUnit,
    *,
    number: int,
    token_count: int,
) -> AssembledPassage:
    p = unit.primary
    return AssembledPassage(
        number=number,
        chunk_id=p.chunk_id,
        source_chunk_ids=unit.source_chunk_ids,
        document_id=p.document_id,
        version_id=p.version_id,
        document_name=p.document_name,
        version_number=p.version_number,
        school_id=p.school_id,
        space_id=p.space_id,
        language=p.language,
        page_number=p.page_number,
        page_or_image_id=p.page_or_image_id,
        pages=p.pages,
        page_or_image_ids=p.page_or_image_ids,
        block_ids=unit.block_ids,
        section_title=unit.section_title,
        is_table=unit.is_table,
        chunk_index=unit.chunk_index,
        zone=unit.zone if unit.zone is not None else p.zone,  # type: ignore[arg-type]
        text=unit.text,
        score=unit.score,
        token_count=token_count,
        compressed=False,
        compression_method="none",
        block_spans=unit.block_spans,
    )


class ContextAssembler:
    """Deduplicates, merges neighbors, orders, numbers, and budgets context (#249)."""

    def __init__(
        self,
        *,
        default_token_budget: int = 3000,
        default_ordering: ContextOrderingMode = "relevance",
        near_dup_jaccard_threshold: float = 0.82,
        merge_adjacent_chunks: bool = True,
        token_counter: Callable[[str], int] | None = None,
    ) -> None:
        self._default_token_budget = max(64, int(default_token_budget))
        self._default_ordering: ContextOrderingMode = default_ordering
        self._near_dup_threshold = min(1.0, max(0.5, float(near_dup_jaccard_threshold)))
        self._merge_adjacent = bool(merge_adjacent_chunks)
        self._token_counter = token_counter or estimate_chunk_tokens

    @property
    def default_token_budget(self) -> int:
        """Return default context token budget."""
        return self._default_token_budget

    @property
    def default_ordering(self) -> ContextOrderingMode:
        """Return default passage ordering strategy."""
        return self._default_ordering

    @property
    def merge_adjacent_chunks(self) -> bool:
        """Return whether contiguous same-page chunks are merged."""
        return self._merge_adjacent

    @classmethod
    def from_settings(
        cls,
        settings: RagSettings,
        *,
        token_counter: Callable[[str], int] | None = None,
    ) -> ContextAssembler:
        """Build ContextAssembler from RagSettings."""
        return cls(
            default_token_budget=settings.context_token_budget,
            default_ordering=settings.context_ordering,
            near_dup_jaccard_threshold=settings.context_near_dup_jaccard_threshold,
            merge_adjacent_chunks=settings.context_merge_adjacent_chunks,
            token_counter=token_counter,
        )

    def _merge_same_page_neighbors(
        self,
        candidates: Sequence[RetrievedChunkCandidate],
        *,
        token_budget: int,
        merge_adjacent: bool,
    ) -> tuple[list[_MergedPassageUnit], int]:
        if not merge_adjacent or len(candidates) <= 1:
            units = [
                _MergedPassageUnit(
                    primary=c,
                    source_chunk_ids=(c.chunk_id,),
                    block_ids=c.block_ids,
                    chunk_index=c.chunk_index,
                    text=c.text.strip(),
                    score=float(c.score),
                    is_table=c.is_table,
                    section_title=c.section_title,
                    zone=c.zone,
                    block_spans=_candidate_spans(c),
                )
                for c in candidates
            ]
            return units, 0

        # Group by (document_id, version_id, page_or_image_id) and merge adjacent chunk_index runs.
        groups: dict[tuple[str, str, str], list[RetrievedChunkCandidate]] = {}
        for cand in candidates:
            key = (cand.document_id, cand.version_id, cand.page_or_image_id)
            groups.setdefault(key, []).append(cand)

        merged_units: list[_MergedPassageUnit] = []
        merge_count = 0

        for group in groups.values():
            ordered = sorted(group, key=lambda c: (c.chunk_index, -float(c.score), c.chunk_id))
            current = _MergedPassageUnit(
                primary=ordered[0],
                source_chunk_ids=(ordered[0].chunk_id,),
                block_ids=ordered[0].block_ids,
                chunk_index=ordered[0].chunk_index,
                text=ordered[0].text.strip(),
                score=float(ordered[0].score),
                is_table=ordered[0].is_table,
                section_title=ordered[0].section_title,
                zone=ordered[0].zone,
                block_spans=_candidate_spans(ordered[0]),
            )
            last_idx = ordered[0].chunk_index

            for nxt in ordered[1:]:
                if nxt.chunk_index == last_idx + 1:
                    combined_text = _merge_overlapping_text(current.text, nxt.text)
                    cand_block = format_passage_block(
                        number=1,
                        document_name=current.primary.document_name,
                        version_number=current.primary.version_number,
                        page_or_image_id=current.primary.page_or_image_id,
                        section_title=current.section_title or nxt.section_title,
                        text=combined_text,
                    )
                    if self._token_counter(cand_block) <= token_budget:
                        zones = [z for z in (current.zone, nxt.zone) if z is not None]
                        merged_zone = (
                            union_zones(zones)  # type: ignore[arg-type]
                            if zones
                            else None
                        )
                        best_primary = nxt if float(nxt.score) > current.score else current.primary
                        current = _MergedPassageUnit(
                            primary=best_primary,
                            source_chunk_ids=(*current.source_chunk_ids, nxt.chunk_id),
                            block_ids=tuple(dict.fromkeys([*current.block_ids, *nxt.block_ids])),
                            chunk_index=min(current.chunk_index, nxt.chunk_index),
                            text=combined_text,
                            score=max(current.score, float(nxt.score)),
                            is_table=current.is_table or nxt.is_table,
                            section_title=current.section_title or nxt.section_title,
                            zone=merged_zone,
                            block_spans=(*current.block_spans, *_candidate_spans(nxt)),
                        )
                        last_idx = max(last_idx, nxt.chunk_index)
                        merge_count += 1
                        continue

                merged_units.append(current)
                current = _MergedPassageUnit(
                    primary=nxt,
                    source_chunk_ids=(nxt.chunk_id,),
                    block_ids=nxt.block_ids,
                    chunk_index=nxt.chunk_index,
                    text=nxt.text.strip(),
                    score=float(nxt.score),
                    is_table=nxt.is_table,
                    section_title=nxt.section_title,
                    zone=nxt.zone,
                    block_spans=_candidate_spans(nxt),
                )
                last_idx = nxt.chunk_index

            merged_units.append(current)

        return merged_units, merge_count

    def _dedup_near_duplicates(
        self,
        units: Sequence[_MergedPassageUnit],
    ) -> tuple[list[_MergedPassageUnit], int]:
        ranked = sorted(
            units,
            key=lambda u: (-u.score, u.primary.document_id, u.primary.page_number, u.chunk_index),
        )
        accepted_units: list[_MergedPassageUnit] = []
        accepted_sigs: list[tuple[str, set[str]]] = []
        removed = 0

        for unit in ranked:
            norm = _normalize_for_dedup(unit.text)
            shingles = _shingle_set(norm)
            if _is_near_duplicate(
                norm,
                shingles,
                accepted_sigs,
                jaccard_threshold=self._near_dup_threshold,
            ):
                removed += 1
                continue
            accepted_units.append(unit)
            accepted_sigs.append((norm, shingles))

        return accepted_units, removed

    def finalize_passages(
        self,
        passages: Sequence[AssembledPassage],
        *,
        token_budget: int,
        ordering: ContextOrderingMode,
        dedup_removed_count: int = 0,
        merged_neighbor_count: int = 0,
        dropped_budget_count: int = 0,
        compressed_count: int = 0,
        started_at: float | None = None,
    ) -> AssembledContext:
        """Renumber passages sequentially [1..n] and verify formatted context <= budget."""
        ordered = list(passages)
        if ordering == "document_page":
            ordered.sort(
                key=lambda p: (
                    p.document_name.lower(),
                    p.document_id,
                    p.version_number,
                    p.page_number,
                    p.chunk_index,
                )
            )
        else:
            ordered.sort(key=lambda p: (-p.score, p.document_id, p.page_number, p.chunk_index))

        numbered: list[AssembledPassage] = []
        blocks: list[str] = []
        dropped = dropped_budget_count

        for idx, passage in enumerate(ordered, start=1):
            renumbered = passage.with_number(idx)
            block = renumbered.to_formatted_block()
            candidate_context = "\n\n".join([*blocks, block]) if blocks else block
            if self._token_counter(candidate_context) > token_budget:
                dropped += len(ordered) - (idx - 1)
                break
            block_tokens = self._token_counter(block)
            numbered.append(replace(renumbered, token_count=block_tokens))
            blocks.append(block)

        formatted = "\n\n".join(blocks)
        total_tokens = self._token_counter(formatted) if formatted else 0
        elapsed_ms = round((time.perf_counter() - started_at) * 1000.0, 2) if started_at else 0.0
        return AssembledContext(
            passages=tuple(numbered),
            formatted_context=formatted,
            total_tokens=total_tokens,
            token_budget=token_budget,
            dedup_removed_count=dedup_removed_count,
            merged_neighbor_count=merged_neighbor_count,
            dropped_budget_count=dropped,
            compressed_count=compressed_count,
            ordering=ordering,
            elapsed_ms=elapsed_ms,
        )

    def assemble(
        self,
        candidates: Sequence[RetrievedChunkCandidate],
        *,
        token_budget: int | None = None,
        ordering: ContextOrderingMode | None = None,
        merge_adjacent: bool | None = None,
        request_id: str | None = None,
    ) -> AssembledContext:
        """Deduplicate, merge page neighbors, order, number [1..n], and fit token budget."""
        started = time.perf_counter()
        resolved_req = request_id or get_request_id()
        raw_budget = token_budget if token_budget is not None else self._default_token_budget
        effective_budget = max(1, int(raw_budget))
        effective_ordering: ContextOrderingMode = ordering or self._default_ordering
        effective_merge = self._merge_adjacent if merge_adjacent is None else bool(merge_adjacent)

        # 1. Exact chunk_id dedup keeping highest score
        by_chunk_id: dict[str, RetrievedChunkCandidate] = {}
        exact_dups = 0
        for cand in candidates:
            if not cand.text.strip():
                continue
            existing = by_chunk_id.get(cand.chunk_id)
            if existing is None:
                by_chunk_id[cand.chunk_id] = cand
            else:
                exact_dups += 1
                if float(cand.score) > float(existing.score):
                    by_chunk_id[cand.chunk_id] = cand

        if not by_chunk_id:
            return AssembledContext(
                passages=(),
                formatted_context="",
                total_tokens=0,
                token_budget=effective_budget,
                dedup_removed_count=exact_dups,
                merged_neighbor_count=0,
                dropped_budget_count=0,
                compressed_count=0,
                ordering=effective_ordering,
                elapsed_ms=0.0,
            )

        # 2. Merge contiguous chunks on the same (document_id, version_id, page_or_image_id)
        merged_units, merge_count = self._merge_same_page_neighbors(
            list(by_chunk_id.values()),
            token_budget=effective_budget,
            merge_adjacent=effective_merge,
        )

        # 3. Remove near-duplicate passages keeping highest relevance score
        unique_units, near_dups = self._dedup_near_duplicates(merged_units)
        total_dedup_removed = exact_dups + near_dups

        # 4. Pack highest-relevance units within token_budget
        packed: list[AssembledPassage] = []
        running_blocks: list[str] = []
        dropped_budget = 0

        for unit in unique_units:
            tentative_num = len(packed) + 1
            block, block_tokens = _build_passage_block_tokens(
                unit,
                number=tentative_num,
                token_counter=self._token_counter,
            )
            tentative_ctx = "\n\n".join([*running_blocks, block]) if running_blocks else block
            if self._token_counter(tentative_ctx) > effective_budget:
                dropped_budget += 1
                continue
            packed.append(
                _unit_to_assembled_passage(unit, number=tentative_num, token_count=block_tokens)
            )
            running_blocks.append(block)

        # 5. Finalize ordering and stable [1..n] numbering
        assembled = self.finalize_passages(
            packed,
            token_budget=effective_budget,
            ordering=effective_ordering,
            dedup_removed_count=total_dedup_removed,
            merged_neighbor_count=merge_count,
            dropped_budget_count=dropped_budget,
            compressed_count=0,
            started_at=started,
        )

        _logger.info(
            "Assembled grounded context within token budget",
            extra={
                "request_id": resolved_req,
                "stage": "context_assembly",
                "result": "ok",
                "input_count": len(candidates),
                "output_count": len(assembled.passages),
                "dedup_removed": assembled.dedup_removed_count,
                "merged_neighbors": assembled.merged_neighbor_count,
                "dropped_budget": assembled.dropped_budget_count,
                "total_tokens": assembled.total_tokens,
                "token_budget": assembled.token_budget,
                "ordering": assembled.ordering,
                "duration_ms": assembled.elapsed_ms,
            },
        )
        return assembled
