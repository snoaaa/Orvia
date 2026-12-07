"""Base contract model configuration, versioning, and shared validators."""

import re
from typing import Annotated, Literal
from uuid import UUID

from pydantic import (
    AfterValidator,
    BaseModel,
    BeforeValidator,
    ConfigDict,
    StringConstraints,
    WithJsonSchema,
)
from pydantic.alias_generators import to_camel

LanguageCode = Literal["fr", "en"]

_HYPHENATED_UUID_RE = re.compile(
    r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$"
)

SUPPORTED_CONTRACT_VERSION = "1.0"
SUPPORTED_CONTRACT_VERSIONS: frozenset[str] = frozenset({SUPPORTED_CONTRACT_VERSION})


def _validate_contract_version(value: object) -> str:
    if not isinstance(value, str):
        raise ValueError("unsupported_contract_version: contractVersion must be a string")
    cleaned = value.strip()
    if cleaned not in SUPPORTED_CONTRACT_VERSIONS:
        supported = ", ".join(sorted(SUPPORTED_CONTRACT_VERSIONS))
        raise ValueError(
            f"unsupported_contract_version: '{cleaned}' is not supported (expected {supported})"
        )
    return cleaned


def _parse_lowercase_uuid(value: object) -> str:
    if isinstance(value, UUID):
        return str(value).lower()
    if isinstance(value, str):
        cleaned = value.strip()
        if not _HYPHENATED_UUID_RE.match(cleaned):
            raise ValueError("Invalid UUID value: expected canonical 36-character hyphenated UUID")
        return str(UUID(cleaned)).lower()
    raise ValueError("Invalid UUID value")


def strip_non_empty(value: object) -> str:
    """Trim whitespace and reject empty or non-string values."""
    if not isinstance(value, str):
        raise ValueError("Value must be a string")
    cleaned = value.strip()
    if not cleaned:
        raise ValueError("Value cannot be empty or whitespace")
    return cleaned


ContractVersionStr = Annotated[
    str,
    AfterValidator(_validate_contract_version),
    WithJsonSchema(
        {
            "type": "string",
            "enum": sorted(SUPPORTED_CONTRACT_VERSIONS),
            "description": "Shared internal contract version identifier.",
        }
    ),
]

LowercaseUUID = Annotated[
    str,
    BeforeValidator(_parse_lowercase_uuid),
    WithJsonSchema(
        {
            "type": "string",
            "format": "uuid",
        }
    ),
]

TrimmedNonEmptyStr = Annotated[
    str,
    BeforeValidator(strip_non_empty),
    StringConstraints(min_length=1),
]


class ContractBaseModel(BaseModel):
    """Strict base model serializing camelCase wire payloads matching NestJS #119 contracts."""

    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
        alias_generator=to_camel,
    )
