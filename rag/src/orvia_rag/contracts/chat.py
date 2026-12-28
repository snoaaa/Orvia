"""Q&A, citation, access filter, telemetry, and trace contracts (#119, #215, #219, #239)."""

import math
import re
from datetime import datetime
from typing import Any, Literal, Self

from pydantic import ConfigDict, Field, field_validator, model_validator

from orvia_rag.contracts.base import (
    SUPPORTED_CONTRACT_VERSION,
    ContractBaseModel,
    ContractVersionStr,
    LanguageCode,
    LowercaseUUID,
    TrimmedNonEmptyStr,
)

QUESTION_MAX_LENGTH = 4000
QUESTION_MAX_SPACES = 10
CONVERSATION_TURNS_MAX = 20

MessageGenerationStatus = Literal["pending", "generating", "done", "failed"]
MessageRole = Literal["user", "assistant", "system"]
MetricStatus = Literal["success", "fallback", "timeout", "error"]

_ZONE_BOUNDS_EPSILON = 1e-9
_CODE_FENCE_RE = re.compile(r"```[\s\S]*?```|`[^`\n]*`")
_MARKDOWN_LINK_RE = re.compile(r"\[[^\]]+\]\([^)]+\)")
_CITATION_GROUP_RE = re.compile(r"\[(\d+(?:\s*,\s*\d+)*)\]")


def _extract_inline_citation_markers(content: str) -> set[int]:
    """Extract numeric citation markers such as [1] or [1, 2] outside code and links."""
    stripped = _CODE_FENCE_RE.sub(" ", content)
    stripped = _MARKDOWN_LINK_RE.sub(" ", stripped)
    markers: set[int] = set()
    for match in _CITATION_GROUP_RE.finditer(stripped):
        for raw_num in match.group(1).split(","):
            cleaned = raw_num.strip()
            if cleaned.isdigit():
                markers.add(int(cleaned))
    return markers


class CitationZone(ContractBaseModel):
    """Fractional 0..1 bounding box of a cited passage from top-left of a page or image (#119)."""

    x: float = Field(ge=0.0, le=1.0)
    y: float = Field(ge=0.0, le=1.0)
    width: float = Field(gt=0.0, le=1.0)
    height: float = Field(gt=0.0, le=1.0)

    @model_validator(mode="after")
    def _validate_bounds(self) -> Self:
        coords = (self.x, self.y, self.width, self.height)
        if not all(math.isfinite(val) for val in coords):
            raise ValueError("Citation zone coordinates must be finite numbers")
        if self.x + self.width > 1.0 + _ZONE_BOUNDS_EPSILON:
            raise ValueError("x + width must be at most 1.0")
        if self.y + self.height > 1.0 + _ZONE_BOUNDS_EPSILON:
            raise ValueError("y + height must be at most 1.0")
        return self


class MessageCitation(ContractBaseModel):
    """Verifiable source reference attached to an assistant answer (#119, §4.2, §4.3)."""

    id: LowercaseUUID
    marker: int = Field(ge=1)
    document_id: LowercaseUUID
    version_id: LowercaseUUID
    document_name: TrimmedNonEmptyStr = Field(max_length=255)
    version_number: int = Field(ge=1)
    page_or_image_id: TrimmedNonEmptyStr = Field(max_length=128)
    excerpt: TrimmedNonEmptyStr = Field(max_length=8000)
    zone: CitationZone | None = None
    available: bool = True
    # Why the source cannot be opened (#279); null while it is available.
    unavailable_reason: Literal["reindexing", "removed"] | None = None


class RetrievedPassageRecord(ContractBaseModel):
    """Retrieved vector-store chunk reference persisted by backend retrieved_passages."""

    chunk_id: TrimmedNonEmptyStr = Field(max_length=255)
    score: float = Field(ge=0.0)
    document_id: LowercaseUUID | None = None
    version_id: LowercaseUUID | None = None
    page_or_image_id: TrimmedNonEmptyStr | None = Field(default=None, max_length=128)

    @field_validator("score")
    @classmethod
    def _validate_finite_score(cls, value: float) -> float:
        if not math.isfinite(value):
            raise ValueError("score must be a finite number")
        return value


class ConversationTurn(ContractBaseModel):
    """Prior conversation message carried for follow-up question rewriting (#240, #252)."""

    role: Literal["user", "assistant"]
    content: TrimmedNonEmptyStr = Field(max_length=8000)


class AccessFilter(ContractBaseModel):
    """Pre-retrieval ACL filter derived from the caller's active assignments (§4.7, #219)."""

    user_id: LowercaseUUID
    school_ids: list[LowercaseUUID] = Field(default_factory=list, max_length=100)
    role_names: list[TrimmedNonEmptyStr] = Field(default_factory=list, max_length=50)
    role_ids: list[LowercaseUUID] = Field(default_factory=list, max_length=50)
    group_ids: list[LowercaseUUID] = Field(default_factory=list, max_length=200)
    # Schools where the caller manages documents: every published one is readable (#281).
    managed_school_ids: list[LowercaseUUID] = Field(default_factory=list, max_length=100)
    allow_all_schools: bool = False

    @field_validator("school_ids", "role_ids", "group_ids", "managed_school_ids")
    @classmethod
    def _dedupe_uuid_lists(cls, items: list[str]) -> list[str]:
        return list(dict.fromkeys(items))

    @field_validator("role_names")
    @classmethod
    def _dedupe_roles(cls, items: list[str]) -> list[str]:
        return list(dict.fromkeys(items))

    def has_any_scope(self) -> bool:
        """Return whether at least one authorization scope is active for search."""
        return self.allow_all_schools or bool(
            self.school_ids or self.group_ids or self.role_names or self.role_ids
        )


def _apply_query_schema_constraints(schema: dict[str, Any]) -> None:
    props = schema.get("properties")
    if not isinstance(props, dict):
        return
    space_ids_schema = props.get("spaceIds")
    if isinstance(space_ids_schema, dict):
        space_ids_schema["uniqueItems"] = True
    question_schema = props.get("question")
    if isinstance(question_schema, dict):
        question_schema["pattern"] = r"\S"


def _apply_answer_schema_constraints(schema: dict[str, Any]) -> None:
    all_of = schema.get("allOf")
    rules = list(all_of) if isinstance(all_of, list) else []
    rules.extend(
        [
            {
                "if": {
                    "properties": {"notEnoughEvidence": {"const": True}},
                    "required": ["notEnoughEvidence"],
                },
                "then": {"properties": {"citations": {"maxItems": 0}}},
            },
            {
                "if": {
                    "properties": {"status": {"const": "done"}},
                    "required": ["status"],
                },
                "then": {"properties": {"content": {"minLength": 1, "pattern": r"\S"}}},
            },
        ]
    )
    schema["allOf"] = rules


class RagQueryRequest(ContractBaseModel):
    """Internal Backend -> RAG query contract (#119, #215, #217, #219, #239)."""

    model_config = ConfigDict(json_schema_extra=_apply_query_schema_constraints)

    contract_version: ContractVersionStr = SUPPORTED_CONTRACT_VERSION
    request_id: TrimmedNonEmptyStr | None = Field(default=None, max_length=128)
    conversation_id: LowercaseUUID
    message_id: LowercaseUUID
    question: TrimmedNonEmptyStr = Field(min_length=1, max_length=QUESTION_MAX_LENGTH)
    space_ids: list[LowercaseUUID] = Field(default_factory=list, max_length=QUESTION_MAX_SPACES)
    language: LanguageCode = "fr"
    access_filter: AccessFilter
    recent_turns: list[ConversationTurn] = Field(
        default_factory=list,
        max_length=CONVERSATION_TURNS_MAX,
    )
    rolling_summary: TrimmedNonEmptyStr | None = Field(default=None, max_length=4000)
    preferred_document_ids: list[LowercaseUUID] = Field(default_factory=list, max_length=20)
    expand_query: bool | None = None
    trace: bool = False
    stream: bool = False

    @field_validator("space_ids")
    @classmethod
    def _validate_unique_spaces(cls, value: list[str]) -> list[str]:
        if len(value) != len(set(value)):
            raise ValueError("spaceIds must not contain duplicate UUIDs")
        return value


class RagRequestMetricsPayload(ContractBaseModel):
    """Performance, token, citation, and cost telemetry for rag_request_metrics (#264)."""

    model_used: TrimmedNonEmptyStr = Field(max_length=128)
    latency_total_ms: float = Field(ge=0.0)
    retrieval_ms: float = Field(default=0.0, ge=0.0)
    rerank_ms: float = Field(default=0.0, ge=0.0)
    generation_ms: float = Field(default=0.0, ge=0.0)
    tokens_in: int = Field(default=0, ge=0)
    tokens_out: int = Field(default=0, ge=0)
    cost: float = Field(default=0.0, ge=0.0)
    chunks_retrieved: int = Field(default=0, ge=0)
    chunks_used: int = Field(default=0, ge=0)
    citations_valid: int = Field(default=0, ge=0)
    citations_invalid: int = Field(default=0, ge=0)
    insufficient_evidence: bool = False
    status: MetricStatus = "success"
    error_code: TrimmedNonEmptyStr | None = Field(default=None, max_length=64)

    @field_validator(
        "latency_total_ms",
        "retrieval_ms",
        "rerank_ms",
        "generation_ms",
        "cost",
    )
    @classmethod
    def _validate_finite_metrics(cls, value: float) -> float:
        if not math.isfinite(value):
            raise ValueError("Metric float values must be finite numbers")
        return value


class RagTracePayload(ContractBaseModel):
    """Diagnostic trace payload returned only when RagQueryRequest.trace is true."""

    config_version: TrimmedNonEmptyStr | None = Field(default=None, max_length=128)
    collection: TrimmedNonEmptyStr | None = Field(default=None, max_length=128)
    retrieved_chunk_ids: list[str] = Field(default_factory=list)
    reranked_chunk_ids: list[str] = Field(default_factory=list)
    final_context_tokens: int | None = Field(default=None, ge=0)
    stage_timings_ms: dict[str, float] = Field(default_factory=dict)

    @field_validator("stage_timings_ms")
    @classmethod
    def _validate_stage_timings(cls, value: dict[str, float]) -> dict[str, float]:
        for stage, duration in value.items():
            if not math.isfinite(duration) or duration < 0.0:
                raise ValueError(f"stageTimingsMs['{stage}'] must be a non-negative finite number")
        return value


class RagAnswerResponse(ContractBaseModel):
    """Internal RAG -> Backend answer contract aligning with NestJS MessageEntity (#119)."""

    model_config = ConfigDict(json_schema_extra=_apply_answer_schema_constraints)

    contract_version: ContractVersionStr = SUPPORTED_CONTRACT_VERSION
    request_id: TrimmedNonEmptyStr | None = Field(default=None, max_length=128)
    id: LowercaseUUID
    conversation_id: LowercaseUUID
    role: Literal["assistant"] = "assistant"
    content: str
    model_used: TrimmedNonEmptyStr = Field(max_length=128)
    parameters: dict[str, Any] | None = None
    status: MessageGenerationStatus
    not_enough_evidence: bool = False
    citations: list[MessageCitation] = Field(default_factory=list)
    retrieved_passages: list[RetrievedPassageRecord] = Field(default_factory=list)
    metrics: RagRequestMetricsPayload | None = None
    trace: RagTracePayload | None = None
    created_at: datetime
    updated_at: datetime

    @model_validator(mode="after")
    def _validate_evidence_and_citations(self) -> Self:
        inline_markers = _extract_inline_citation_markers(self.content)

        if self.status == "done" and not self.content.strip():
            raise ValueError("Completed answers (status='done') must have non-empty content")

        if self.not_enough_evidence:
            if self.citations:
                raise ValueError("notEnoughEvidence responses must have empty citations")
            if inline_markers:
                raise ValueError(
                    "notEnoughEvidence responses must not contain numeric citation markers"
                )
            if self.metrics is not None and not self.metrics.insufficient_evidence:
                raise ValueError("metrics.insufficientEvidence must be true when notEnoughEvidence")
            return self

        markers = [c.marker for c in self.citations]
        if len(markers) != len(set(markers)):
            raise ValueError("Citation markers must be unique within an answer")
        if markers != sorted(markers):
            raise ValueError("Citations must be ordered ascending by marker")

        if self.status == "done" and inline_markers:
            known_markers = set(markers)
            unknown = sorted(inline_markers - known_markers)
            if unknown:
                raise ValueError(f"Answer references unknown citation marker(s): {unknown}")

        return self
