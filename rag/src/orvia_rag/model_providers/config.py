"""Configuration schema for the 4 model roles and ordered fallback chains (#221)."""

from __future__ import annotations

import math
from typing import Any
from urllib.parse import urlsplit

from pydantic import BaseModel, ConfigDict, Field, SecretStr, field_validator, model_validator

from orvia_rag.model_providers.types import DeploymentType, ModelRole


class ModelTargetConfig(BaseModel):
    """Single configured remote API or self-hosted endpoint for one model role."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    provider: str = Field(min_length=1, max_length=64)
    deployment_type: DeploymentType = "remote"
    model_name: str = Field(min_length=1, max_length=128)
    base_url: str | None = None
    api_key: SecretStr | None = Field(default=None, repr=False)
    timeout_seconds: float = Field(default=30.0, gt=0.0, le=300.0)
    input_price_per_1m_tokens: float = Field(default=0.0, ge=0.0)
    output_price_per_1m_tokens: float = Field(default=0.0, ge=0.0)
    request_price_usd: float = Field(default=0.0, ge=0.0)
    batch_size: int = Field(default=32, ge=1, le=512)
    extra_headers: dict[str, str] = Field(default_factory=dict)
    extra_params: dict[str, Any] = Field(default_factory=dict)

    @field_validator("provider", "model_name")
    @classmethod
    def _strip_non_empty(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("Field cannot be blank")
        return cleaned

    @field_validator("provider")
    @classmethod
    def _normalize_provider(cls, value: str) -> str:
        return value.lower()

    @field_validator("base_url")
    @classmethod
    def _validate_base_url(cls, value: str | None) -> str | None:
        if value is None:
            return None
        cleaned = value.strip()
        if not cleaned:
            return None
        parsed = urlsplit(cleaned)
        if parsed.scheme not in {"http", "https"} or not parsed.hostname:
            raise ValueError("base_url must be a valid http:// or https:// URL")
        if parsed.username or parsed.password:
            raise ValueError("base_url must not embed credentials; set api_key instead")
        return cleaned.rstrip("/")

    @field_validator(
        "timeout_seconds",
        "input_price_per_1m_tokens",
        "output_price_per_1m_tokens",
        "request_price_usd",
    )
    @classmethod
    def _validate_finite_numbers(cls, value: float) -> float:
        if not math.isfinite(value):
            raise ValueError("Numeric configuration value must be finite")
        return value

    def resolved_api_key(self) -> str | None:
        """Return trimmed secret API key without modifying frozen config."""
        if self.api_key is None:
            return None
        cleaned = self.api_key.get_secret_value().strip()
        return cleaned or None


class ModelRoleChainConfig(BaseModel):
    """Primary model target plus ordered fallback chain for a single role."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    role: ModelRole
    primary: ModelTargetConfig
    fallbacks: tuple[ModelTargetConfig, ...] = ()
    fallback_on_auth_error: bool = True

    @field_validator("fallbacks", mode="before")
    @classmethod
    def _blank_fallbacks_to_empty(cls, value: object) -> object:
        if isinstance(value, str) and not value.strip():
            return ()
        return value

    @property
    def chain(self) -> tuple[ModelTargetConfig, ...]:
        """Return ordered execution candidates: (primary, *fallbacks)."""
        return (self.primary, *self.fallbacks)


class ModelSuiteConfig(BaseModel):
    """Complete configuration driving the Orvia RAG model roles."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    generation: ModelRoleChainConfig
    query_rewriter: ModelRoleChainConfig
    embedding: ModelRoleChainConfig
    reranker: ModelRoleChainConfig
    vision: ModelRoleChainConfig | None = None

    @model_validator(mode="after")
    def _validate_matching_roles(self) -> ModelSuiteConfig:
        expected: list[tuple[ModelRole, ModelRoleChainConfig]] = [
            ("generation", self.generation),
            ("query_rewriter", self.query_rewriter),
            ("embedding", self.embedding),
            ("reranker", self.reranker),
        ]
        if self.vision is not None:
            expected.append(("vision", self.vision))
        for role_name, chain_cfg in expected:
            if chain_cfg.role != role_name:
                raise ValueError(
                    f"ModelSuiteConfig.{role_name} must declare role='{role_name}', "
                    f"got '{chain_cfg.role}'"
                )
        return self
