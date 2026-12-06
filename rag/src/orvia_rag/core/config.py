"""Typed environment configuration for the internal Orvia RAG service."""

from functools import lru_cache
from typing import Literal

from pydantic import Field, SecretStr, field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

from orvia_rag.contracts.base import SUPPORTED_CONTRACT_VERSION, SUPPORTED_CONTRACT_VERSIONS


class RagSettings(BaseSettings):
    """Strongly-typed runtime settings loaded from RAG_* environment variables."""

    model_config = SettingsConfigDict(
        env_prefix="RAG_",
        env_file=".env",
        env_file_encoding="utf-8",
        extra="ignore",
    )

    app_env: Literal["local", "test", "staging", "production"] = "local"
    service_name: str = Field(default="orvia-rag", min_length=1)
    service_version: str = Field(default="0.1.0", min_length=1)
    host: str = Field(default="127.0.0.1", min_length=1)
    port: int = Field(default=8090, ge=1, le=65535)
    log_level: Literal["DEBUG", "INFO", "WARNING", "ERROR"] = "INFO"

    api_prefix: str = "/internal/v1"
    contract_version: str = Field(default=SUPPORTED_CONTRACT_VERSION, min_length=1)
    readiness_timeout_seconds: float = Field(default=2.0, gt=0.0, le=30.0)

    # Reserved for #216 service-to-service token enforcement.
    service_token: SecretStr | None = Field(default=None, repr=False)
    backend_callback_token: SecretStr | None = Field(default=None, repr=False)
    backend_callback_url: str | None = None

    # Store endpoints checked by /internal/v1/ready.
    relational_store_url: str | None = "mysql://127.0.0.1:3306/orvia_rag"
    vector_store_url: str | None = "http://127.0.0.1:6333"
    vector_store_health_path: str = "/healthz"
    redis_url: str | None = "redis://127.0.0.1:6379/0"

    object_storage_mode: Literal["local", "s3"] = "local"
    object_storage_url: str | None = "http://127.0.0.1:9000"
    object_storage_health_path: str = "/minio/health/live"
    object_storage_root: str = "../api/storage"

    clamav_enabled: bool = False
    clamav_host: str = "127.0.0.1"
    clamav_port: int = Field(default=3310, ge=1, le=65535)

    @field_validator("api_prefix")
    @classmethod
    def _normalize_api_prefix(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned.startswith("/"):
            raise ValueError("api_prefix must start with '/'")
        normalized = cleaned.rstrip("/")
        if not normalized:
            raise ValueError("api_prefix cannot be root '/'")
        return normalized

    @field_validator("contract_version")
    @classmethod
    def _validate_supported_contract_version(cls, value: str) -> str:
        cleaned = value.strip()
        if cleaned not in SUPPORTED_CONTRACT_VERSIONS:
            supported = ", ".join(sorted(SUPPORTED_CONTRACT_VERSIONS))
            raise ValueError(
                f"contract_version '{cleaned}' is not supported (expected {supported})"
            )
        return cleaned

    @field_validator("vector_store_health_path", "object_storage_health_path")
    @classmethod
    def _normalize_health_path(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned.startswith("/"):
            return f"/{cleaned}"
        return cleaned


@lru_cache(maxsize=1)
def get_settings() -> RagSettings:
    """Return cached runtime settings instance."""
    return RagSettings()


def clear_settings_cache() -> None:
    """Reset cached settings (primarily for unit tests)."""
    get_settings.cache_clear()
