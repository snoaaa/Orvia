"""Document indexing & status callback contracts (#224, #225, #234)."""

import re
from datetime import datetime
from typing import Annotated, Any, Literal, Self

from pydantic import BeforeValidator, ConfigDict, Field, field_validator, model_validator

from orvia_rag.contracts.base import (
    SUPPORTED_CONTRACT_VERSION,
    ContractBaseModel,
    ContractVersionStr,
    LanguageCode,
    LowercaseUUID,
    TrimmedNonEmptyStr,
    strip_non_empty,
)

DocumentProcessingStatus = Literal[
    "pending",
    "ocr",
    "segmentation",
    "indexing",
    "available",
    "error",
]
IngestAction = Literal["index", "reindex", "delete", "update_access"]
DocumentAccessTargetType = Literal["school", "role", "class", "group", "user"]

_SHA256_HEX_RE = re.compile(r"^[a-fA-F0-9]{64}$")
_MIME_TYPE_RE = re.compile(r"^[a-z0-9!#$&^_.+-]+/[a-z0-9!#$&^_.+-]+$")


class AccessRuleSnapshot(ContractBaseModel):
    """Access target metadata stored as vector filter metadata (#109, #214, #237)."""

    type: DocumentAccessTargetType
    target_id: LowercaseUUID


class RagIngestRequest(ContractBaseModel):
    """Internal Backend -> RAG document indexing request (#224, #225)."""

    contract_version: ContractVersionStr = SUPPORTED_CONTRACT_VERSION
    request_id: TrimmedNonEmptyStr | None = Field(default=None, max_length=128)
    action: IngestAction = "index"
    idempotency_key: TrimmedNonEmptyStr = Field(max_length=128)
    school_id: LowercaseUUID
    space_id: LowercaseUUID
    document_id: LowercaseUUID
    version_id: LowercaseUUID
    version_no: int = Field(ge=1)
    storage_key: TrimmedNonEmptyStr = Field(max_length=512)
    mime_type: Annotated[str, BeforeValidator(strip_non_empty)] = Field(
        max_length=255,
        pattern=r"^[A-Za-z0-9!#$&^_.+-]+/[A-Za-z0-9!#$&^_.+-]+$",
    )
    checksum: Annotated[str, BeforeValidator(strip_non_empty)] = Field(
        min_length=64,
        max_length=64,
        pattern=r"^[a-fA-F0-9]{64}$",
    )
    language_hint: LanguageCode | None = Field(
        default=None,
        description="Optional ISO 639-1 language hint derived from the space settings (#224).",
    )
    access_rules: list[AccessRuleSnapshot] = Field(default_factory=list, max_length=200)

    @field_validator("storage_key")
    @classmethod
    def _validate_safe_storage_key(cls, value: str) -> str:
        if value.startswith("/") or "\\" in value:
            raise ValueError("storageKey must be a relative forward-slash storage key")
        if ".." in value.split("/"):
            raise ValueError("storageKey must not contain '..' traversal segments")
        return value

    @field_validator("mime_type")
    @classmethod
    def _validate_mime_type(cls, value: str) -> str:
        lowered = value.lower()
        if not _MIME_TYPE_RE.match(lowered):
            raise ValueError("mimeType must be a valid MIME type (e.g. application/pdf)")
        return lowered

    @field_validator("checksum")
    @classmethod
    def _validate_sha256_checksum(cls, value: str) -> str:
        if not _SHA256_HEX_RE.match(value):
            raise ValueError("checksum must be a 64-character SHA-256 hex digest")
        return value.lower()


class RagIngestAcceptedResponse(ContractBaseModel):
    """Immediate 202 Accepted response when an indexing request creates/reuses a job (#225)."""

    contract_version: ContractVersionStr = SUPPORTED_CONTRACT_VERSION
    request_id: TrimmedNonEmptyStr | None = Field(default=None, max_length=128)
    job_id: TrimmedNonEmptyStr = Field(max_length=128)
    document_id: LowercaseUUID
    version_id: LowercaseUUID
    status: Literal["pending"] = "pending"
    deduplicated: bool = False
    accepted_at: datetime


def _apply_status_callback_constraints(schema: dict[str, Any]) -> None:
    all_of = schema.get("allOf")
    rules = list(all_of) if isinstance(all_of, list) else []
    rules.append(
        {
            "if": {
                "properties": {"status": {"const": "error"}},
                "required": ["status"],
            },
            "then": {
                "properties": {"reason": {"type": "string", "minLength": 1, "maxLength": 2000}},
                "required": ["reason"],
            },
        }
    )
    schema["allOf"] = rules


class RagVersionStatusCallback(ContractBaseModel):
    """RAG -> Backend internal processing status webhook contract (#234, §3.1)."""

    model_config = ConfigDict(json_schema_extra=_apply_status_callback_constraints)

    contract_version: ContractVersionStr = SUPPORTED_CONTRACT_VERSION
    request_id: TrimmedNonEmptyStr | None = Field(default=None, max_length=128)
    job_id: TrimmedNonEmptyStr = Field(max_length=128)
    document_id: LowercaseUUID
    version_id: LowercaseUUID
    status: DocumentProcessingStatus
    duration_ms: float | None = Field(default=None, ge=0.0)
    page_count: int | None = Field(default=None, ge=0)
    chunk_count: int | None = Field(default=None, ge=0)
    ocr_confidence: float | None = Field(default=None, ge=0.0, le=1.0)
    reason: TrimmedNonEmptyStr | None = Field(default=None, max_length=2000)

    @model_validator(mode="after")
    def _require_reason_on_error(self) -> Self:
        if self.status == "error" and not self.reason:
            raise ValueError("reason is required when status is 'error'")
        return self
