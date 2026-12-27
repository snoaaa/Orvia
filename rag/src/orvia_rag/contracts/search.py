"""Search-only retrieval contracts without answer generation (#280)."""

import math
from datetime import datetime
from typing import Any, Literal

from pydantic import ConfigDict, Field, field_validator

from orvia_rag.contracts.base import (
    SUPPORTED_CONTRACT_VERSION,
    ContractBaseModel,
    ContractVersionStr,
    LanguageCode,
    LowercaseUUID,
    TrimmedNonEmptyStr,
)
from orvia_rag.contracts.chat import (
    QUESTION_MAX_LENGTH,
    QUESTION_MAX_SPACES,
    AccessFilter,
    CitationZone,
)

# The API resolves the type, date and access filters to document ids (#281).
SEARCH_MAX_DOCUMENTS = 1000


def _apply_search_schema_constraints(schema: dict[str, Any]) -> None:
    props = schema.get("properties")
    if not isinstance(props, dict):
        return
    for key in ("spaceIds", "documentIds", "languages"):
        field_schema = props.get(key)
        if isinstance(field_schema, dict):
            field_schema["uniqueItems"] = True
    query_schema = props.get("query")
    if isinstance(query_schema, dict):
        query_schema["pattern"] = r"\S"


class RagSearchRequest(ContractBaseModel):
    """Internal Backend -> RAG search-only retrieval request (#280)."""

    model_config = ConfigDict(json_schema_extra=_apply_search_schema_constraints)

    contract_version: ContractVersionStr = SUPPORTED_CONTRACT_VERSION
    request_id: TrimmedNonEmptyStr | None = Field(default=None, max_length=128)
    query: TrimmedNonEmptyStr = Field(min_length=1, max_length=QUESTION_MAX_LENGTH)
    access_filter: AccessFilter
    space_ids: list[LowercaseUUID] = Field(default_factory=list, max_length=QUESTION_MAX_SPACES)
    document_ids: list[LowercaseUUID] = Field(default_factory=list, max_length=SEARCH_MAX_DOCUMENTS)
    languages: list[LanguageCode] = Field(default_factory=list, max_length=10)
    language: LanguageCode = "fr"
    top_k: int = Field(default=8, ge=1, le=50)
    expand_query: bool | None = None
    rerank: bool = True

    @field_validator("space_ids", "document_ids", "languages")
    @classmethod
    def _dedupe_filters(cls, values: list[str]) -> list[str]:
        return list(dict.fromkeys(values))


class RagSearchHit(ContractBaseModel):
    """Ranked retrieved chunk returned by POST /internal/v1/search (#280)."""

    chunk_id: TrimmedNonEmptyStr = Field(max_length=255)
    document_id: LowercaseUUID
    version_id: LowercaseUUID
    document_name: TrimmedNonEmptyStr = Field(max_length=255)
    version_number: int = Field(ge=1)
    school_id: LowercaseUUID
    space_id: LowercaseUUID
    language: Literal["fr", "en", "other"] = "fr"
    page_number: int = Field(ge=1)
    page_or_image_id: TrimmedNonEmptyStr = Field(max_length=128)
    pages: list[int] = Field(default_factory=list)
    page_or_image_ids: list[TrimmedNonEmptyStr] = Field(default_factory=list)
    block_ids: list[TrimmedNonEmptyStr] = Field(default_factory=list)
    section_title: TrimmedNonEmptyStr | None = Field(default=None, max_length=500)
    is_table: bool = False
    zone: CitationZone | None = None
    excerpt: TrimmedNonEmptyStr = Field(max_length=8000)
    score: float = Field(ge=0.0)
    dense_score: float | None = None
    sparse_score: float | None = None
    fused_score: float | None = None
    rerank_score: float | None = None

    @field_validator("score")
    @classmethod
    def _validate_finite_score(cls, value: float) -> float:
        if not math.isfinite(value):
            raise ValueError("score must be finite")
        return value


class RagSearchResponse(ContractBaseModel):
    """Internal RAG -> Backend search-only passage response (#280)."""

    contract_version: ContractVersionStr = SUPPORTED_CONTRACT_VERSION
    request_id: TrimmedNonEmptyStr
    hits: list[RagSearchHit] = Field(default_factory=list)
    total_hits: int = Field(ge=0)
    reranked: bool = False
    rerank_fallback_used: bool = False
    empty_access: bool = False
    collection: TrimmedNonEmptyStr | None = None
    latency_ms: float = Field(ge=0.0)
    stage_timings_ms: dict[str, float] = Field(default_factory=dict)
    created_at: datetime
