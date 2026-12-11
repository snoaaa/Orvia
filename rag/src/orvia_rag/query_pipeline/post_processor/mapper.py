"""Citation mapper resolving verified [n] markers to full references and 0..1 zones (#260)."""

from __future__ import annotations

import math
import re
import time
from collections.abc import Sequence
from dataclasses import dataclass, field
from typing import Any
from uuid import NAMESPACE_URL, uuid4, uuid5

from orvia_rag.contracts import (
    CitationZone,
    LanguageCode,
    MessageCitation,
    RetrievedPassageRecord,
)
from orvia_rag.query_pipeline.context_assembly.models import AssembledContext, AssembledPassage
from orvia_rag.query_pipeline.post_processor.verifier import CitationVerificationResult
from orvia_rag.query_pipeline.query_preprocessor.expander import fold_accents
from orvia_rag.query_pipeline.request_receiver.models import QueryTimer
from orvia_rag.query_pipeline.retrieval.models import ChunkSpanInfo, RetrievedChunkCandidate
from orvia_rag.support.observability import get_logger, get_request_id

_logger = get_logger("orvia_rag.query.citation_mapper")

_TOKEN_RE = re.compile(r"[a-z0-9]+", re.IGNORECASE)
_CODE_TOKEN_RE = re.compile(r"\b[A-Z0-9]{2,}(?:-[A-Z0-9]+)+\b|\b\d+(?:[.,:]\d+)?\b")
_SENTENCE_SPLIT_RE = re.compile(r"(?<=[.!?])\s+|\n+")
_SPACE_BEFORE_CITATION_RE = re.compile(r"\s+\[(\d+(?:\s*,\s*\d+)*)\]")
_MULTI_SPACE_RE = re.compile(r"[ \t]{2,}")
_MULTI_NEWLINE_RE = re.compile(r"\n{3,}")


def clamp_citation_zone(zone: CitationZone | None) -> CitationZone | None:
    """Ensure every CitationZone coordinate stays strictly within normalized [0..1] page bounds."""
    if zone is None:
        return None
    coords = (zone.x, zone.y, zone.width, zone.height)
    if not all(math.isfinite(val) for val in coords):
        return None
    x = min(0.9999, max(0.0, float(zone.x)))
    y = min(0.9999, max(0.0, float(zone.y)))
    max_w = max(1e-4, 1.0 - x)
    max_h = max(1e-4, 1.0 - y)
    w = min(max_w, max(1e-4, float(zone.width)))
    h = min(max_h, max(1e-4, float(zone.height)))
    return CitationZone(x=round(x, 6), y=round(y, 6), width=round(w, 6), height=round(h, 6))


def _norm_tokens(text: str) -> set[str]:
    folded = fold_accents(text).lower()
    return {tok for tok in _TOKEN_RE.findall(folded) if len(tok) >= 2}


def _extract_claim_context(answer_text: str, marker: int) -> str:
    """Return the sentence/clause containing `[marker]` to anchor block & excerpt selection."""
    marker_token = f"[{marker}]"
    sentences = [s.strip() for s in _SENTENCE_SPLIT_RE.split(answer_text) if s.strip()]
    matched = [
        s for s in sentences if marker_token in s or re.search(rf"\[[^\]]*\b{marker}\b[^\]]*\]", s)
    ]
    if matched:
        return " ".join(matched)
    return answer_text


def _score_span_match(claim_text: str, span_text: str, prior_score: float) -> float:
    claim_tokens = _norm_tokens(claim_text)
    span_tokens = _norm_tokens(span_text)
    if not claim_tokens or not span_tokens:
        return max(0.0, prior_score * 0.1)

    overlap = len(claim_tokens & span_tokens)
    jaccard_recall = overlap / max(1, len(claim_tokens))

    claim_codes = {c.lower() for c in _CODE_TOKEN_RE.findall(claim_text)}
    span_codes = {c.lower() for c in _CODE_TOKEN_RE.findall(span_text)}
    code_bonus = 0.35 if (claim_codes and (claim_codes & span_codes)) else 0.0

    return round(jaccard_recall + code_bonus + min(0.05, max(0.0, prior_score) * 0.05), 6)


def _select_focused_excerpt(
    text: str,
    *,
    claim_text: str,
    fallback_label: str,
    max_chars: int = 800,
) -> str:
    cleaned = text.strip()
    if not cleaned:
        return fallback_label[:max_chars]
    if len(cleaned) <= max_chars:
        return cleaned

    sentences = [s.strip() for s in _SENTENCE_SPLIT_RE.split(cleaned) if s.strip()]
    if len(sentences) > 1 and claim_text.strip():
        best_idx = max(
            range(len(sentences)),
            key=lambda idx: _score_span_match(claim_text, sentences[idx], 0.0),
        )
        chosen: list[str] = [sentences[best_idx]]
        total_len = len(sentences[best_idx])
        offset = 1
        while total_len < max_chars:
            added = False
            for neighbor in (best_idx + offset, best_idx - offset):
                if 0 <= neighbor < len(sentences):
                    candidate = sentences[neighbor]
                    if total_len + 1 + len(candidate) <= max_chars:
                        if neighbor < best_idx:
                            chosen.insert(0, candidate)
                        else:
                            chosen.append(candidate)
                        total_len += 1 + len(candidate)
                        added = True
            if not added:
                break
            offset += 1
        joined = " ".join(chosen).strip()
        if joined:
            return joined[:max_chars]

    truncated = cleaned[:max_chars]
    last_space = truncated.rfind(" ")
    if last_space >= int(max_chars * 0.6):
        truncated = truncated[:last_space]
    return f"{truncated.rstrip()}..."


def format_answer_text(text: str, language: LanguageCode = "fr") -> str:
    """Normalize whitespace, citation bracket spacing, and punctuation consistency (#260)."""
    lines = [_MULTI_SPACE_RE.sub(" ", line).strip() for line in text.splitlines()]
    normalized = "\n".join(lines).strip()
    normalized = _MULTI_NEWLINE_RE.sub("\n\n", normalized)
    normalized = _SPACE_BEFORE_CITATION_RE.sub(r" [\1]", normalized)
    if language == "fr":
        normalized = re.sub(r"\s+([?!;:])", r" \1", normalized)
    else:
        normalized = re.sub(r"\s+([?!;:])", r"\1", normalized)
    normalized = re.sub(r"\s+([.,])", r"\1", normalized)
    return normalized.strip()


@dataclass(slots=True, frozen=True)
class MappedAnswerCitations:
    """Verified, formatted answer text mapped to ordered MessageCitation objects (#260)."""

    text: str
    language: LanguageCode
    not_enough_evidence: bool
    citations: tuple[MessageCitation, ...]
    retrieved_passages: tuple[RetrievedPassageRecord, ...]
    citation_scores: dict[int, float]
    selected_blocks: dict[int, tuple[str, ...]]
    metadata: dict[str, Any] = field(default_factory=dict)


class CitationMapperService:
    """Maps verified [n] markers to document, version, page, excerpt, 0..1 zone & score (#260)."""

    def map_citations(
        self,
        *,
        verification: CitationVerificationResult,
        context: AssembledContext,
        language: LanguageCode = "fr",
        question: str = "",
        message_id: str | None = None,
        source_candidates: Sequence[RetrievedChunkCandidate] = (),
        excerpt_max_chars: int = 800,
        timer: QueryTimer | None = None,
        request_id: str | None = None,
    ) -> MappedAnswerCitations:
        """Resolve each verified marker to its full UI citation and best-matching sub-block."""
        started = time.perf_counter()
        resolved_req = request_id or get_request_id()
        cand_by_id = {c.chunk_id: c for c in source_candidates}

        formatted_text = format_answer_text(verification.text, language=language)
        if verification.not_enough_evidence or not verification.valid_markers:
            elapsed_ms = round((time.perf_counter() - started) * 1000.0, 2)
            if timer is not None:
                timer.record_stage("citation_mapping", elapsed_ms)
            return MappedAnswerCitations(
                text=formatted_text,
                language=language,
                not_enough_evidence=True,
                citations=(),
                retrieved_passages=tuple(
                    c.to_retrieved_passage_record() for c in source_candidates
                ),
                citation_scores={},
                selected_blocks={},
                metadata={"citationScores": {}, "citationLanguage": language},
            )

        citations: list[MessageCitation] = []
        citation_scores: dict[int, float] = {}
        selected_blocks: dict[int, tuple[str, ...]] = {}

        for marker in sorted(verification.valid_markers):
            passage = context.get_passage(marker)
            if passage is None:
                continue

            claim_text = _extract_claim_context(formatted_text, marker)
            anchor_text = f"{claim_text} {question}".strip()

            best_span = self._pick_best_span(
                passage=passage,
                anchor_text=anchor_text,
                cand_by_id=cand_by_id,
            )
            span_text = (best_span.text or passage.text) if best_span is not None else passage.text
            page_or_image_id = (
                best_span.page_or_image_id
                if best_span is not None and best_span.page_or_image_id
                else passage.page_or_image_id
            )
            raw_zone = best_span.zone if best_span is not None else passage.zone
            bounded_zone = clamp_citation_zone(raw_zone)
            chosen_blocks = (
                best_span.block_ids
                if best_span is not None and best_span.block_ids
                else passage.block_ids
            )
            score_val = round(
                float(
                    best_span.score
                    if best_span is not None and best_span.score is not None
                    else passage.score
                ),
                6,
            )

            excerpt = _select_focused_excerpt(
                span_text,
                claim_text=anchor_text,
                fallback_label=page_or_image_id,
                max_chars=excerpt_max_chars,
            )
            citation_uuid = (
                str(uuid5(NAMESPACE_URL, f"orvia:citation:{message_id}:{marker}")).lower()
                if message_id
                else str(uuid4()).lower()
            )
            citations.append(
                MessageCitation(
                    id=citation_uuid,
                    marker=marker,
                    document_id=passage.document_id,
                    version_id=passage.version_id,
                    document_name=passage.document_name,
                    version_number=passage.version_number,
                    page_or_image_id=page_or_image_id,
                    excerpt=excerpt,
                    zone=bounded_zone,
                    available=True,
                )
            )
            citation_scores[marker] = score_val
            selected_blocks[marker] = chosen_blocks

        retrieved_records = tuple(c.to_retrieved_passage_record() for c in source_candidates)
        if not retrieved_records:
            retrieved_records = tuple(
                RetrievedPassageRecord(
                    chunk_id=p.chunk_id,
                    score=max(0.0, float(p.score)),
                    document_id=p.document_id,
                    version_id=p.version_id,
                    page_or_image_id=p.page_or_image_id,
                )
                for p in context.passages
            )

        elapsed_ms = round((time.perf_counter() - started) * 1000.0, 2)
        if timer is not None:
            timer.record_stage("citation_mapping", elapsed_ms)

        _logger.info(
            "Mapped verified citations to full references",
            extra={
                "request_id": resolved_req,
                "stage": "citation_mapping",
                "result": "ok",
                "mapped_count": len(citations),
                "language": language,
                "duration_ms": elapsed_ms,
            },
        )
        return MappedAnswerCitations(
            text=formatted_text,
            language=language,
            not_enough_evidence=False,
            citations=tuple(citations),
            retrieved_passages=retrieved_records,
            citation_scores=citation_scores,
            selected_blocks=selected_blocks,
            metadata={
                "citationScores": {str(k): v for k, v in citation_scores.items()},
                "citationLanguage": language,
            },
        )

    def _pick_best_span(
        self,
        *,
        passage: AssembledPassage,
        anchor_text: str,
        cand_by_id: dict[str, RetrievedChunkCandidate],
    ) -> ChunkSpanInfo | None:
        spans: list[ChunkSpanInfo] = list(passage.block_spans)
        if not spans:
            for cid in passage.source_chunk_ids:
                cand = cand_by_id.get(cid)
                if cand is None:
                    continue
                if cand.page_zones:
                    spans.extend(cand.page_zones)
                else:
                    spans.append(
                        ChunkSpanInfo(
                            page_number=cand.page_number,
                            page_or_image_id=cand.page_or_image_id,
                            block_ids=cand.block_ids,
                            zone=cand.zone,
                            text=cand.text,
                            score=float(cand.score),
                        )
                    )
        if not spans:
            return None
        if len(spans) == 1:
            return spans[0]

        best = spans[0]
        best_rank = -1.0
        for span in spans:
            span_text = span.text or passage.text
            prior = passage.score if span.score is None else float(span.score)
            match_score = _score_span_match(anchor_text, span_text, prior)
            if match_score > best_rank:
                best_rank = match_score
                best = span
        return best


__all__ = [
    "CitationMapperService",
    "MappedAnswerCitations",
    "clamp_citation_zone",
    "format_answer_text",
]
