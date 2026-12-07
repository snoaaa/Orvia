"""Configurable FR/EN query expansion with higher original-term weighting (#241)."""

from __future__ import annotations

import asyncio
import math
import re
import time
import unicodedata
from collections.abc import Mapping, Sequence

from orvia_rag.contracts import LanguageCode, RagQueryRequest
from orvia_rag.core.config import RagSettings
from orvia_rag.model_providers.query_rewriter.providers import FallbackQueryRewriterClient
from orvia_rag.model_providers.types import QueryRewriteRequest
from orvia_rag.query_pipeline.query_preprocessor.models import (
    ExpansionMode,
    QueryExpansionOutcome,
    WeightedQueryTerm,
)
from orvia_rag.support.observability import get_logger, get_request_id, redact_credentials

_logger = get_logger("orvia_rag.query.preprocessor.expand")
_TOKEN_RE = re.compile(r"[^\W_]{2,}", re.UNICODE)

# Curated bilingual FR/EN academic, campus & safety domain synonyms (accent-folded keys).
_FR_SYNONYMS: dict[str, tuple[str, ...]] = {
    "tarif": ("frais scolarite", "cout annuel"),
    "tarifs": ("frais scolarite", "cout annuel"),
    "frais": ("tarif", "scolarite"),
    "scolarite": ("tarif annuel", "inscription"),
    "bourse": ("aide financiere", "boursier"),
    "bourses": ("aide financiere", "boursier"),
    "boursier": ("bourse", "reduction"),
    "note": ("evaluation", "resultat examen"),
    "notes": ("evaluation", "resultat examen"),
    "contestation": ("recours note", "reclamation"),
    "contester": ("recours note", "reclamation"),
    "recours": ("contestation", "procedure appel"),
    "examen": ("partiel", "epreuve"),
    "examens": ("partiels", "epreuves"),
    "partiel": ("examen", "semestre"),
    "partiels": ("examens", "semestre"),
    "navette": ("transport campus", "bus"),
    "bus": ("navette", "itineraire"),
    "bibliotheque": ("emprunt livre", "pret"),
    "emprunt": ("pret livre", "bibliotheque"),
    "emprunter": ("pret livre", "bibliotheque"),
    "cantine": ("restaurant universitaire", "repas"),
    "repas": ("restaurant universitaire", "cantine"),
    "epi": ("equipement protection", "securite atelier"),
    "securite": ("equipement protection", "consigne"),
    "stage": ("alternance", "convention stage"),
    "delai": ("echeance", "duree limite"),
    "inscription": ("admission", "dossier"),
    "absence": ("assiduite", "justificatif"),
    "retard": ("ponctualite", "assiduite"),
    "salle": ("batiment", "amphitheatre"),
}

_EN_SYNONYMS: dict[str, tuple[str, ...]] = {
    "tuition": ("annual fee", "school cost"),
    "fee": ("tuition", "charge"),
    "fees": ("tuition", "charges"),
    "stipend": ("grant", "fellowship"),
    "grant": ("stipend", "scholarship"),
    "scholarship": ("fellowship", "grant"),
    "fellowship": ("stipend", "mobility grant"),
    "grade": ("mark", "assessment score"),
    "grades": ("marks", "assessment"),
    "appeal": ("regrade", "grade dispute"),
    "exam": ("midterm", "assessment"),
    "exams": ("midterms", "assessments"),
    "internship": ("industrial placement", "practicum"),
    "ppe": ("protective equipment", "safety gear"),
    "safety": ("protective equipment", "lab procedure"),
    "shuttle": ("campus bus", "transit"),
    "bus": ("shuttle", "route"),
    "library": ("book loan", "archive"),
    "borrow": ("check out", "loan"),
    "canteen": ("dining hall", "meal"),
    "meal": ("dining hall", "canteen"),
    "deadline": ("cutoff date", "time limit"),
    "badge": ("clearance", "access card"),
    "temperature": ("cold-aisle range", "thermal"),
    "absence": ("attendance", "excused leave"),
}


def fold_accents(text: str) -> str:
    """Fold diacritics cleanly for bilingual French/English lexical matching."""
    decomposed = unicodedata.normalize("NFKD", text)
    return "".join(ch for ch in decomposed if not unicodedata.combining(ch))


def extract_rule_expansions(
    query: str,
    *,
    language: LanguageCode,
    max_terms: int = 4,
) -> tuple[str, ...]:
    """Return deduplicated domain synonyms not already present in the query."""
    folded_query = fold_accents(query).lower()
    tokens = _TOKEN_RE.findall(folded_query)
    primary_map = _FR_SYNONYMS if language == "fr" else _EN_SYNONYMS
    secondary_map = _EN_SYNONYMS if language == "fr" else _FR_SYNONYMS

    candidates: list[str] = []
    seen_folded: set[str] = set()

    for tok in tokens:
        synonyms = primary_map.get(tok) or secondary_map.get(tok) or ()
        for syn in synonyms:
            syn_folded = fold_accents(syn).lower().strip()
            if not syn_folded or syn_folded in folded_query or syn_folded in seen_folded:
                continue
            seen_folded.add(syn_folded)
            candidates.append(syn)
            if len(candidates) >= max_terms:
                return tuple(candidates)
    return tuple(candidates)


def blend_weighted_sparse_vectors(
    original_sparse: Mapping[int, float],
    expansion_sparse: Mapping[int, float],
    *,
    original_weight: float = 1.0,
    expansion_weight: float = 0.35,
) -> dict[int, float]:
    """Combine original and expansion sparse weights keeping original terms strictly higher."""
    blended: dict[int, float] = {}
    for idx, val in expansion_sparse.items():
        if val > 0.0:
            blended[idx] = round(float(val) * expansion_weight, 6)
    for idx, val in original_sparse.items():
        if val > 0.0:
            orig_scaled = round(float(val) * original_weight, 6)
            blended[idx] = max(blended.get(idx, 0.0), orig_scaled)
    return dict(sorted(blended.items()))


def blend_weighted_dense_vectors(
    original_dense: Sequence[float],
    expansion_dense: Sequence[float] | None,
    *,
    original_weight: float = 1.0,
    expansion_weight: float = 0.35,
) -> tuple[float, ...]:
    """Blend original dense query vector with optional expansion vector and L2-normalize."""
    if not expansion_dense or len(expansion_dense) != len(original_dense):
        return tuple(float(v) for v in original_dense)
    combined = [
        (float(o) * original_weight) + (float(e) * expansion_weight)
        for o, e in zip(original_dense, expansion_dense, strict=True)
    ]
    norm = math.sqrt(sum(v * v for v in combined))
    if norm <= 0.0:
        return tuple(float(v) for v in original_dense)
    return tuple(v / norm for v in combined)


class QueryExpander:
    """Adds weighted synonyms/related terms via rules or rewriter model (#241)."""

    def __init__(
        self,
        *,
        enabled: bool = False,
        mode: ExpansionMode = "rules",
        max_terms: int = 4,
        original_weight: float = 1.0,
        term_weight: float = 0.35,
        timeout_seconds: float = 2.0,
        rewriter_client: FallbackQueryRewriterClient | None = None,
    ) -> None:
        if term_weight >= original_weight:
            raise ValueError("term_weight must be strictly less than original_weight")
        self._enabled = enabled
        self._mode: ExpansionMode = mode
        self._max_terms = max(1, int(max_terms))
        self._original_weight = float(original_weight)
        self._term_weight = float(term_weight)
        self._timeout_seconds = max(0.1, float(timeout_seconds))
        self._rewriter_client = rewriter_client

    @classmethod
    def from_settings(
        cls,
        settings: RagSettings,
        *,
        rewriter_client: FallbackQueryRewriterClient | None = None,
    ) -> QueryExpander:
        """Build QueryExpander configured from RagSettings."""
        return cls(
            enabled=settings.query_expansion_enabled,
            mode=settings.query_expansion_mode,
            max_terms=settings.query_expansion_max_terms,
            original_weight=settings.query_expansion_original_weight,
            term_weight=settings.query_expansion_term_weight,
            timeout_seconds=settings.query_expansion_timeout_seconds,
            rewriter_client=rewriter_client,
        )

    def _build_outcome(
        self,
        *,
        query: str,
        terms: Sequence[str],
        enabled: bool,
        skipped_reason: str | None = None,
        fallback_used: bool = False,
        latency_ms: float = 0.0,
    ) -> QueryExpansionOutcome:
        cleaned_terms = tuple(dict.fromkeys(t.strip() for t in terms if t.strip()))[
            : self._max_terms
        ]
        weighted: list[WeightedQueryTerm] = [
            WeightedQueryTerm(text=query, weight=self._original_weight, is_original=True)
        ]
        for term in cleaned_terms:
            weighted.append(
                WeightedQueryTerm(text=term, weight=self._term_weight, is_original=False)
            )
        expanded_query = f"{query} {' '.join(cleaned_terms)}".strip() if cleaned_terms else query
        return QueryExpansionOutcome(
            original_query=query,
            expanded_query=expanded_query,
            expanded_terms=cleaned_terms,
            weighted_terms=tuple(weighted),
            enabled=enabled,
            mode=self._mode,
            was_expanded=bool(cleaned_terms),
            original_weight=self._original_weight,
            term_weight=self._term_weight,
            skipped_reason=skipped_reason,
            fallback_used=fallback_used,
            latency_ms=latency_ms,
        )

    async def expand(
        self,
        query: str,
        *,
        request: RagQueryRequest | None = None,
        language: LanguageCode = "fr",
        enabled_override: bool | None = None,
    ) -> QueryExpansionOutcome:
        """Expand query if enabled by config or per-request setting, keeping original > synonyms."""
        started = time.perf_counter()
        cleaned_query = query.strip()
        effective_enabled = (
            enabled_override
            if enabled_override is not None
            else (
                request.expand_query
                if (request is not None and request.expand_query is not None)
                else self._enabled
            )
        )
        effective_lang = request.language if request is not None else language

        if not effective_enabled:
            return self._build_outcome(
                query=cleaned_query,
                terms=(),
                enabled=False,
                skipped_reason="disabled",
                latency_ms=0.0,
            )

        terms: list[str] = []
        fallback_used = False
        if self._mode in {"rules", "hybrid"}:
            terms.extend(
                extract_rule_expansions(
                    cleaned_query,
                    language=effective_lang,
                    max_terms=self._max_terms,
                )
            )

        if self._mode in {"model", "hybrid"} and self._rewriter_client is not None:
            folded_orig = fold_accents(cleaned_query).lower()
            try:
                res = await asyncio.wait_for(
                    self._rewriter_client.rewrite(
                        QueryRewriteRequest(
                            question=cleaned_query,
                            preferred_language=effective_lang,
                            max_expanded_queries=min(5, self._max_terms + 1),
                        )
                    ),
                    timeout=self._timeout_seconds,
                )
                for candidate in res.search_queries:
                    cand_clean = candidate.strip()
                    cand_folded = fold_accents(cand_clean).lower()
                    if cand_clean and cand_folded != folded_orig and cand_clean not in terms:
                        terms.append(cand_clean)
            except Exception as exc:
                fallback_used = True
                _logger.warning(
                    "Model query expansion failed (%s); falling back to rules/original",
                    redact_credentials(type(exc).__name__),
                    extra={
                        "request_id": get_request_id() or (request.request_id if request else None),
                        "stage": "query_expand",
                        "result": "fallback",
                        "mode": self._mode,
                    },
                )

        elapsed_ms = round((time.perf_counter() - started) * 1000.0, 2)
        outcome = self._build_outcome(
            query=cleaned_query,
            terms=terms,
            enabled=True,
            skipped_reason=None if terms else "no_matching_terms",
            fallback_used=fallback_used,
            latency_ms=elapsed_ms,
        )
        _logger.info(
            "Evaluated query expansion",
            extra={
                "request_id": get_request_id() or (request.request_id if request else None),
                "stage": "query_expand",
                "result": "ok",
                "mode": self._mode,
                "was_expanded": outcome.was_expanded,
                "expansion_count": len(outcome.expanded_terms),
                "original_weight": self._original_weight,
                "term_weight": self._term_weight,
                "duration_ms": elapsed_ms,
            },
        )
        return outcome
