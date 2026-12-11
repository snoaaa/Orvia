"""Extractive-first + model-fallback context compression within token budgets (#250)."""

from __future__ import annotations

import asyncio
import time
from collections.abc import Callable, Sequence
from dataclasses import dataclass, replace

from orvia_rag.contracts import LanguageCode
from orvia_rag.core.config import RagSettings
from orvia_rag.indexing_pipeline.chunking.chunker import (
    estimate_chunk_tokens,
    split_sentences,
)
from orvia_rag.model_providers.embedding.providers import analyze_bilingual_sparse_terms
from orvia_rag.model_providers.generation.providers import FallbackGenerationClient
from orvia_rag.model_providers.types import (
    GenerationMessage,
    GenerationRequest,
    ModelProviderError,
)
from orvia_rag.query_pipeline.context_assembly.assembler import (
    ContextAssembler,
    _MergedPassageUnit,
    _unit_to_assembled_passage,
)
from orvia_rag.query_pipeline.context_assembly.models import (
    AssembledContext,
    AssembledPassage,
    CompressionMethod,
    ContextOrderingMode,
    format_passage_block,
)
from orvia_rag.query_pipeline.retrieval.models import RetrievedChunkCandidate
from orvia_rag.support.observability import get_logger, get_request_id, redact_credentials

_logger = get_logger("orvia_rag.query.context_compression")


@dataclass(slots=True, frozen=True)
class CompressionOutcome:
    """Output of budget-driven context compression preserving [1..n] citations (#250)."""

    context: AssembledContext
    compression_applied: bool
    extractive_compressed_count: int
    model_compressed_count: int
    model_calls: int
    original_tokens: int
    compressed_tokens: int
    elapsed_ms: float


def _split_lines_and_sentences(text: str, *, is_table: bool) -> list[str]:
    lines = [ln.strip() for ln in text.splitlines() if ln.strip()]
    if is_table:
        return lines
    out: list[str] = []
    for line in lines:
        out.extend(split_sentences(line))
    return out


def _score_sentence(
    sentence: str,
    *,
    query_weights: dict[str, float],
    index: int,
    total_sentences: int,
) -> float:
    sent_terms = analyze_bilingual_sparse_terms(sentence, language="auto")
    if not query_weights or not sent_terms:
        return 0.0
    total_q = sum(query_weights.values()) or 1.0
    matched = sum(
        min(weight, sent_terms[term])
        for term, weight in query_weights.items()
        if term in sent_terms
    )
    overlap = matched / total_q
    # Slight preference for lead sentence and numeric/fact density when scores tie.
    lead_bonus = 0.04 * (1.0 - (index / max(1, total_sentences)))
    digit_bonus = 0.03 if any(ch.isdigit() for ch in sentence) else 0.0
    return overlap + lead_bonus + digit_bonus


def _clamp_text_to_tokens(
    text: str,
    *,
    max_tokens: int,
    token_counter: Callable[[str], int],
) -> str:
    cleaned = text.strip()
    if not cleaned or max_tokens <= 0:
        return ""
    if token_counter(cleaned) <= max_tokens:
        return cleaned
    words = cleaned.split()
    kept: list[str] = []
    for word in words:
        cand = " ".join([*kept, word])
        if kept and token_counter(cand) > max_tokens:
            break
        kept.append(word)
    if not kept:
        # Single long token fallback: slice proportionally by characters.
        approx_chars = max(4, max_tokens * 3)
        return cleaned[:approx_chars].strip()
    return " ".join(kept).strip()


def compress_text_extractive(
    text: str,
    *,
    query: str,
    max_tokens: int,
    is_table: bool = False,
    token_counter: Callable[[str], int] = estimate_chunk_tokens,
) -> tuple[str, bool]:
    """Select the highest-relevance sentences first to fit within max_tokens (#250)."""
    cleaned = text.strip()
    if not cleaned:
        return "", False
    if token_counter(cleaned) <= max_tokens:
        return cleaned, False

    sentences = _split_lines_and_sentences(cleaned, is_table=is_table)
    if len(sentences) <= 1:
        # Single sentence/block still exceeds budget: leave signal for model/clamp.
        return cleaned, False

    query_weights = analyze_bilingual_sparse_terms(query, language="auto")

    scored: list[tuple[float, int, str]] = []
    for idx, sent in enumerate(sentences):
        sc = _score_sentence(
            sent,
            query_weights=query_weights,
            index=idx,
            total_sentences=len(sentences),
        )
        scored.append((sc, idx, sent))

    selected_indices: set[int] = set()
    # Preserve table header row when compressing pipe-formatted tables.
    if is_table and "|" in sentences[0] and token_counter(sentences[0]) < max_tokens:
        selected_indices.add(0)

    scored.sort(key=lambda item: (-item[0], item[1]))
    for _, idx, _ in scored:
        if idx in selected_indices:
            continue
        trial_indices = sorted([*selected_indices, idx])
        trial_text = (
            "\n".join(sentences[i] for i in trial_indices)
            if is_table
            else " ".join(sentences[i] for i in trial_indices)
        )
        if token_counter(trial_text) <= max_tokens:
            selected_indices.add(idx)

    if not selected_indices:
        # Even the single highest-scoring sentence exceeds max_tokens; return that best sentence
        # so Stage 2 model compression (or final safety clamp) only processes relevant content.
        best_idx = scored[0][1]
        return sentences[best_idx], True

    ordered_idx = sorted(selected_indices)
    separator = "\n" if is_table else " "
    compressed = separator.join(sentences[i] for i in ordered_idx).strip()
    return compressed, len(ordered_idx) < len(sentences) or len(compressed) < len(cleaned)


class ContextCompressor:
    """Compresses over-budget contexts via extractive selection and model fallback (#250)."""

    def __init__(
        self,
        *,
        generation_client: FallbackGenerationClient | None = None,
        enabled: bool = True,
        model_fallback_enabled: bool = True,
        timeout_seconds: float = 4.0,
        min_passage_tokens: int = 32,
        token_counter: Callable[[str], int] | None = None,
    ) -> None:
        self._client = generation_client
        self._enabled = bool(enabled)
        self._model_fallback = bool(model_fallback_enabled)
        self._timeout_seconds = max(0.1, float(timeout_seconds))
        self._min_passage_tokens = max(8, int(min_passage_tokens))
        self._token_counter = token_counter or estimate_chunk_tokens

    @classmethod
    def from_settings(
        cls,
        settings: RagSettings,
        *,
        generation_client: FallbackGenerationClient | None = None,
        token_counter: Callable[[str], int] | None = None,
    ) -> ContextCompressor:
        """Build ContextCompressor from RagSettings."""
        return cls(
            generation_client=generation_client,
            enabled=settings.context_compression_enabled,
            model_fallback_enabled=settings.context_compression_model_fallback,
            timeout_seconds=settings.context_compression_timeout_seconds,
            min_passage_tokens=settings.context_compression_min_passage_tokens,
            token_counter=token_counter,
        )

    async def _compress_with_model(
        self,
        *,
        query: str,
        text: str,
        language: LanguageCode,
        max_tokens: int,
        request_id: str | None,
    ) -> tuple[str, bool]:
        if not self._model_fallback or self._client is None:
            return text, False

        lang_label = "English" if language == "en" else "French"
        prompt = (
            f"Condense the following source excerpt in {lang_label} to at most {max_tokens} tokens "
            "while strictly preserving facts, dates, numbers, reference codes, and rules relevant "
            "to the user question. Do not invent information or add citation markers.\n\n"
            f"Question: {query.strip()}\n\nExcerpt:\n{text.strip()}"
        )
        req = GenerationRequest(
            messages=[
                GenerationMessage(
                    role="system",
                    content=(
                        "You are a precise extractive summarizer. Preserve exact facts, codes, "
                        "and numbers without adding commentary."
                    ),
                ),
                GenerationMessage(role="user", content=prompt),
            ],
            temperature=0.0,
            max_tokens=max(24, max_tokens),
        )
        try:
            res = await asyncio.wait_for(
                self._client.generate(req),
                timeout=self._timeout_seconds,
            )
            condensed = res.content.strip()
            if condensed:
                return condensed, True
        except (TimeoutError, ModelProviderError, RuntimeError, ValueError) as exc:
            _logger.warning(
                "Model context compression failed (%s); applying deterministic trim",
                redact_credentials(type(exc).__name__),
                extra={
                    "request_id": request_id,
                    "stage": "context_compression",
                    "result": "fallback",
                },
            )
        return text, False

    def _prepare_unique_units(
        self,
        candidates: Sequence[RetrievedChunkCandidate],
        *,
        assembler: ContextAssembler,
        effective_budget: int,
        merge_adjacent: bool | None,
    ) -> tuple[list[_MergedPassageUnit], int, int]:
        by_id: dict[str, RetrievedChunkCandidate] = {}
        exact_dups = 0
        for cand in candidates:
            if not cand.text.strip():
                continue
            existing = by_id.get(cand.chunk_id)
            if existing is None:
                by_id[cand.chunk_id] = cand
            else:
                exact_dups += 1
                if float(cand.score) > float(existing.score):
                    by_id[cand.chunk_id] = cand

        if not by_id:
            return [], exact_dups, 0

        use_merge = (
            assembler.merge_adjacent_chunks if merge_adjacent is None else bool(merge_adjacent)
        )
        merged, merge_count = assembler._merge_same_page_neighbors(
            list(by_id.values()),
            token_budget=effective_budget,
            merge_adjacent=use_merge,
        )
        unique, near_dups = assembler._dedup_near_duplicates(merged)
        return unique, exact_dups + near_dups, merge_count

    async def compress_if_needed(
        self,
        *,
        query: str,
        candidates: Sequence[RetrievedChunkCandidate],
        assembler: ContextAssembler | None = None,
        token_budget: int | None = None,
        ordering: ContextOrderingMode | None = None,
        merge_adjacent: bool | None = None,
        language: LanguageCode = "fr",
        request_id: str | None = None,
    ) -> CompressionOutcome:
        """Assemble context and compress passages when total tokens exceed the budget (#250)."""
        started = time.perf_counter()
        resolved_req = request_id or get_request_id()
        active_assembler = assembler or ContextAssembler(token_counter=self._token_counter)
        raw_budget = (
            token_budget if token_budget is not None else active_assembler.default_token_budget
        )
        effective_budget = max(1, int(raw_budget))
        effective_ordering: ContextOrderingMode = ordering or active_assembler.default_ordering

        units, dedup_removed, merge_count = self._prepare_unique_units(
            candidates,
            assembler=active_assembler,
            effective_budget=effective_budget,
            merge_adjacent=merge_adjacent,
        )
        if not units:
            empty_ctx = active_assembler.finalize_passages(
                (),
                token_budget=effective_budget,
                ordering=effective_ordering,
                dedup_removed_count=dedup_removed,
                merged_neighbor_count=merge_count,
                started_at=started,
            )
            return CompressionOutcome(
                context=empty_ctx,
                compression_applied=False,
                extractive_compressed_count=0,
                model_compressed_count=0,
                model_calls=0,
                original_tokens=0,
                compressed_tokens=0,
                elapsed_ms=empty_ctx.elapsed_ms,
            )

        raw_passages = [
            _unit_to_assembled_passage(
                unit,
                number=idx,
                token_count=self._token_counter(
                    format_passage_block(
                        number=idx,
                        document_name=unit.primary.document_name,
                        version_number=unit.primary.version_number,
                        page_or_image_id=unit.primary.page_or_image_id,
                        section_title=unit.section_title,
                        text=unit.text,
                    )
                ),
            )
            for idx, unit in enumerate(units, start=1)
        ]
        raw_formatted = "\n\n".join(p.to_formatted_block() for p in raw_passages)
        original_tokens = self._token_counter(raw_formatted)

        # Fast path: uncompressed passages already fit cleanly inside token_budget.
        if original_tokens <= effective_budget or not self._enabled:
            assembled = active_assembler.assemble(
                candidates,
                token_budget=effective_budget,
                ordering=effective_ordering,
                merge_adjacent=merge_adjacent,
                request_id=resolved_req,
            )
            return CompressionOutcome(
                context=assembled,
                compression_applied=False,
                extractive_compressed_count=0,
                model_compressed_count=0,
                model_calls=0,
                original_tokens=original_tokens,
                compressed_tokens=assembled.total_tokens,
                elapsed_ms=assembled.elapsed_ms,
            )

        # Keep as many top-relevant passages as can each hold at least min_passage_tokens + wrapper.
        sample_wrapper = format_passage_block(
            number=1,
            document_name=raw_passages[0].document_name,
            version_number=raw_passages[0].version_number,
            page_or_image_id=raw_passages[0].page_or_image_id,
            section_title=raw_passages[0].section_title,
            text="",
        )
        wrapper_overhead = self._token_counter(sample_wrapper) + 4
        min_slot = wrapper_overhead + self._min_passage_tokens
        max_keep = max(1, min(len(raw_passages), effective_budget // max(1, min_slot)))
        target_passages = raw_passages[:max_keep]
        dropped_budget = max(0, len(raw_passages) - len(target_passages))

        total_wrapper_tokens = sum(
            self._token_counter(
                format_passage_block(
                    number=p.number,
                    document_name=p.document_name,
                    version_number=p.version_number,
                    page_or_image_id=p.page_or_image_id,
                    section_title=p.section_title,
                    text="",
                )
            )
            + 2
            for p in target_passages
        )
        remaining_text_budget = max(8, effective_budget - total_wrapper_tokens)
        per_passage_text_budget = max(8, remaining_text_budget // len(target_passages))

        # Stage 1: Extractive sentence selection first (zero LLM calls).
        extractive_count = 0
        stage1_passages: list[AssembledPassage] = []
        for p in target_passages:
            new_text, changed = compress_text_extractive(
                p.text,
                query=query,
                max_tokens=per_passage_text_budget,
                is_table=p.is_table,
                token_counter=self._token_counter,
            )
            if changed:
                extractive_count += 1
            stage1_passages.append(
                replace(
                    p,
                    text=new_text,
                    compressed=changed,
                    compression_method="extractive" if changed else "none",
                )
            )

        stage1_formatted = "\n\n".join(p.to_formatted_block() for p in stage1_passages)
        stage1_tokens = self._token_counter(stage1_formatted)

        # Stage 2: Use model compression ONLY if still over budget after extractive pass.
        model_count = 0
        model_calls = 0
        final_passages: list[AssembledPassage] = []
        if stage1_tokens > effective_budget:
            for p in stage1_passages:
                text_budget = max(8, per_passage_text_budget)
                if self._token_counter(p.text) > text_budget:
                    condensed, used_model = await self._compress_with_model(
                        query=query,
                        text=p.text,
                        language=language,
                        max_tokens=text_budget,
                        request_id=resolved_req,
                    )
                    if self._model_fallback and self._client is not None:
                        model_calls += 1
                    clamped = _clamp_text_to_tokens(
                        condensed,
                        max_tokens=text_budget,
                        token_counter=self._token_counter,
                    )
                    if not clamped:
                        clamped = _clamp_text_to_tokens(
                            p.text,
                            max_tokens=text_budget,
                            token_counter=self._token_counter,
                        )
                    method: CompressionMethod
                    if used_model:
                        model_count += 1
                        method = "model"
                    else:
                        method = "extractive"
                        if not p.compressed:
                            extractive_count += 1
                    final_passages.append(
                        replace(
                            p,
                            text=clamped,
                            compressed=True,
                            compression_method=method,
                        )
                    )
                else:
                    final_passages.append(p)
        else:
            final_passages = stage1_passages

        compressed_count = sum(1 for p in final_passages if p.compressed)
        assembled = active_assembler.finalize_passages(
            final_passages,
            token_budget=effective_budget,
            ordering=effective_ordering,
            dedup_removed_count=dedup_removed,
            merged_neighbor_count=merge_count,
            dropped_budget_count=dropped_budget,
            compressed_count=compressed_count,
            started_at=started,
        )

        _logger.info(
            "Compressed over-budget context preserving citations",
            extra={
                "request_id": resolved_req,
                "stage": "context_compression",
                "result": "ok",
                "original_tokens": original_tokens,
                "compressed_tokens": assembled.total_tokens,
                "token_budget": effective_budget,
                "extractive_compressed_count": extractive_count,
                "model_compressed_count": model_count,
                "model_calls": model_calls,
                "passage_count": len(assembled.passages),
                "duration_ms": assembled.elapsed_ms,
            },
        )
        return CompressionOutcome(
            context=assembled,
            compression_applied=compressed_count > 0,
            extractive_compressed_count=extractive_count,
            model_compressed_count=model_count,
            model_calls=model_calls,
            original_tokens=original_tokens,
            compressed_tokens=assembled.total_tokens,
            elapsed_ms=assembled.elapsed_ms,
        )
