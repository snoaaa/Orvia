"""Domain models for dense, sparse, and hybrid retrieval candidates (#244-#246)."""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass, replace
from typing import Literal

from qdrant_client import models

from orvia_rag.contracts import CitationZone, RetrievedPassageRecord

RetrievalChannel = Literal["dense", "sparse", "hybrid"]


def _parse_zone(raw_zone: object) -> CitationZone | None:
    if not isinstance(raw_zone, Mapping):
        return None
    try:
        return CitationZone.model_validate(dict(raw_zone))
    except Exception:
        return None


def _str_tuple(raw: object) -> tuple[str, ...]:
    if not isinstance(raw, (list, tuple)):
        return ()
    return tuple(str(item) for item in raw if str(item).strip())


def _int_tuple(raw: object) -> tuple[int, ...]:
    if not isinstance(raw, (list, tuple)):
        return ()
    out: list[int] = []
    for item in raw:
        if isinstance(item, int) and not isinstance(item, bool):
            out.append(item)
    return tuple(out)


@dataclass(slots=True, frozen=True)
class ChunkSpanInfo:
    """Per-block or per-page provenance span used for fine-grained citation mapping (#260)."""

    page_number: int
    page_or_image_id: str
    block_ids: tuple[str, ...]
    zone: CitationZone | None
    text: str | None = None
    score: float | None = None


def _parse_page_zones(raw: object, *, chunk_text: str, score: float) -> tuple[ChunkSpanInfo, ...]:
    if not isinstance(raw, (list, tuple)):
        return ()
    spans: list[ChunkSpanInfo] = []
    for item in raw:
        if not isinstance(item, Mapping):
            continue
        pno = int(item.get("page_number") or 1)
        pid = str(item.get("page_or_image_id") or f"page-{pno}")
        raw_text = item.get("text")
        span_text = (
            str(raw_text).strip() if isinstance(raw_text, str) and raw_text.strip() else None
        )
        spans.append(
            ChunkSpanInfo(
                page_number=pno,
                page_or_image_id=pid,
                block_ids=_str_tuple(item.get("block_ids")),
                zone=_parse_zone(item.get("zone")),
                text=span_text or (chunk_text if len(raw) == 1 else None),
                score=score,
            )
        )
    return tuple(spans)


@dataclass(slots=True, frozen=True)
class RetrievedChunkCandidate:
    """Retrieved Qdrant chunk carrying full citation provenance & channel scores (#244-#247)."""

    chunk_id: str
    score: float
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
    dense_score: float | None = None
    sparse_score: float | None = None
    fused_score: float | None = None
    rerank_score: float | None = None
    dense_rank: int | None = None
    sparse_rank: int | None = None
    sub_query_indices: tuple[int, ...] = ()
    page_zones: tuple[ChunkSpanInfo, ...] = ()

    @classmethod
    def from_qdrant_point(
        cls,
        point: models.ScoredPoint,
        *,
        channel: Literal["dense", "sparse"],
        rank: int,
        sub_query_index: int | None = None,
    ) -> RetrievedChunkCandidate:
        """Convert a Qdrant ScoredPoint into a typed RetrievedChunkCandidate."""
        payload = dict(point.payload or {})
        chunk_id = str(payload.get("chunk_id") or point.id)
        score = float(point.score)
        page_no = int(payload.get("page_number") or 1)
        page_id = str(payload.get("page_or_image_id") or f"page-{page_no}")
        pages = _int_tuple(payload.get("pages")) or (page_no,)
        page_ids = _str_tuple(payload.get("page_or_image_ids")) or (page_id,)
        raw_section = payload.get("section_title")
        section_title = (
            raw_section.strip() if isinstance(raw_section, str) and raw_section.strip() else None
        )
        text = str(payload.get("text") or "")
        return cls(
            chunk_id=chunk_id,
            score=score,
            document_id=str(payload.get("document_id") or ""),
            version_id=str(payload.get("version_id") or ""),
            document_name=str(payload.get("document_name") or "document"),
            version_number=max(1, int(payload.get("version_number") or 1)),
            school_id=str(payload.get("school_id") or ""),
            space_id=str(payload.get("space_id") or ""),
            language=str(payload.get("language") or "fr"),
            page_number=page_no,
            page_or_image_id=page_id,
            pages=pages,
            page_or_image_ids=page_ids,
            block_ids=_str_tuple(payload.get("block_ids")),
            section_title=section_title,
            is_table=bool(payload.get("is_table", False)),
            chunk_index=max(0, int(payload.get("chunk_index") or 0)),
            zone=_parse_zone(payload.get("zone")),
            text=text,
            dense_score=score if channel == "dense" else None,
            sparse_score=score if channel == "sparse" else None,
            dense_rank=rank if channel == "dense" else None,
            sparse_rank=rank if channel == "sparse" else None,
            sub_query_indices=(sub_query_index,) if sub_query_index is not None else (),
            page_zones=_parse_page_zones(
                payload.get("page_zones"),
                chunk_text=text,
                score=score,
            ),
        )

    def with_scores(
        self,
        *,
        score: float | None = None,
        dense_score: float | None = None,
        sparse_score: float | None = None,
        fused_score: float | None = None,
        rerank_score: float | None = None,
        dense_rank: int | None = None,
        sparse_rank: int | None = None,
        sub_query_indices: tuple[int, ...] | None = None,
    ) -> RetrievedChunkCandidate:
        """Return a copy updated with fusion/rerank/sub-query scores."""
        return replace(
            self,
            score=self.score if score is None else score,
            dense_score=self.dense_score if dense_score is None else dense_score,
            sparse_score=self.sparse_score if sparse_score is None else sparse_score,
            fused_score=self.fused_score if fused_score is None else fused_score,
            rerank_score=self.rerank_score if rerank_score is None else rerank_score,
            dense_rank=self.dense_rank if dense_rank is None else dense_rank,
            sparse_rank=self.sparse_rank if sparse_rank is None else sparse_rank,
            sub_query_indices=(
                self.sub_query_indices if sub_query_indices is None else sub_query_indices
            ),
        )

    def to_retrieved_passage_record(self) -> RetrievedPassageRecord:
        """Project to backend RetrievedPassageRecord contract."""
        return RetrievedPassageRecord(
            chunk_id=self.chunk_id,
            score=max(0.0, float(self.score)),
            document_id=self.document_id or None,
            version_id=self.version_id or None,
            page_or_image_id=self.page_or_image_id or None,
        )


@dataclass(slots=True, frozen=True)
class RetrievalChannelResult:
    """Output produced by a single retrieval channel or hybrid fusion stage (#244-#246)."""

    collection_name: str
    channel: RetrievalChannel
    candidates: tuple[RetrievedChunkCandidate, ...]
    elapsed_ms: float
    access_filter_sha256: str
