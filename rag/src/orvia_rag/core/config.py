"""Typed environment configuration for the internal Orvia RAG service."""

import hashlib
import hmac
import ipaddress
import json
import re
from functools import lru_cache
from pathlib import Path
from typing import Annotated, Literal, Self
from urllib.parse import urlsplit

from pydantic import Field, SecretStr, field_validator, model_validator
from pydantic_settings import BaseSettings, NoDecode, SettingsConfigDict

from orvia_rag.contracts.base import SUPPORTED_CONTRACT_VERSION, SUPPORTED_CONTRACT_VERSIONS

_PRIVATE_HOSTNAME_SUFFIXES = (".local", ".internal", ".localhost", ".lan", ".home.arpa")
_INTERNAL_VERSIONED_PREFIX_RE = re.compile(r"^/internal/v[1-9]\d*(?:/[A-Za-z0-9_-]+)*$")
_ALLOWED_PRIVATE_NETWORKS = (
    ipaddress.ip_network("127.0.0.0/8"),
    ipaddress.ip_network("10.0.0.0/8"),
    ipaddress.ip_network("172.16.0.0/12"),
    ipaddress.ip_network("192.168.0.0/16"),
    ipaddress.ip_network("169.254.0.0/16"),
    ipaddress.ip_network("100.64.0.0/10"),
    ipaddress.ip_network("::1/128"),
    ipaddress.ip_network("fc00::/7"),
    ipaddress.ip_network("fe80::/10"),
)


def _constant_time_token_equal(left: str, right: str) -> bool:
    left_digest = hashlib.sha256(left.encode("utf-8")).digest()
    right_digest = hashlib.sha256(right.encode("utf-8")).digest()
    return hmac.compare_digest(left_digest, right_digest)


def _read_tokens_from_file(path: Path | None) -> list[str]:
    if path is None or not path.is_file():
        return []
    tokens: list[str] = []
    for raw_line in path.read_text(encoding="utf-8").splitlines():
        cleaned = raw_line.strip()
        if cleaned and not cleaned.startswith("#"):
            tokens.append(cleaned)
    return tokens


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
    allow_wildcard_bind: bool = False
    port: int = Field(default=8090, ge=1, le=65535)
    log_level: Literal["DEBUG", "INFO", "WARNING", "ERROR"] = "INFO"

    api_prefix: str = "/internal/v1"
    contract_version: str = Field(default=SUPPORTED_CONTRACT_VERSION, min_length=1)
    readiness_timeout_seconds: float = Field(default=2.0, gt=0.0, le=30.0)

    # Service-to-service auth & rotation (#216).
    service_token: SecretStr | None = Field(default=None, repr=False)
    service_token_previous: SecretStr | None = Field(default=None, repr=False)
    service_tokens: Annotated[list[SecretStr], NoDecode] = Field(
        default_factory=list,
        repr=False,
    )
    service_token_file: Path | None = None

    # Outbound RAG -> Backend credentials (strictly distinct from inbound tokens).
    backend_callback_token: SecretStr | None = Field(default=None, repr=False)
    backend_callback_url: str | None = None
    backend_callback_timeout_seconds: float = Field(default=5.0, gt=0.0, le=60.0)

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

    @field_validator("host")
    @classmethod
    def _validate_private_host(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned or any(ch.isspace() for ch in cleaned) or "/" in cleaned or ":" in cleaned:
            # Allow IPv6 literals while rejecting scheme://host or host:port strings.
            if ":" in cleaned and "://" not in cleaned:
                ip_part = cleaned.split("%", 1)[0]
                try:
                    ipaddress.ip_address(ip_part)
                except ValueError as exc:
                    raise ValueError(
                        "host must be a private/loopback IP or internal hostname"
                    ) from exc
            else:
                raise ValueError("host must be a private/loopback IP or internal hostname")

        ip_part = cleaned.split("%", 1)[0]
        try:
            ip = ipaddress.ip_address(ip_part)
        except ValueError:
            lowered = cleaned.lower()
            if (
                lowered != "localhost"
                and "." in lowered
                and not lowered.endswith(_PRIVATE_HOSTNAME_SUFFIXES)
            ):
                raise ValueError(
                    f"host '{cleaned}' appears public; bind only to loopback or private network"
                ) from None
            return cleaned

        if not ip.is_unspecified and not any(ip in net for net in _ALLOWED_PRIVATE_NETWORKS):
            raise ValueError(f"host '{cleaned}' must be a loopback or private network IP")
        return cleaned

    @field_validator("service_tokens", mode="before")
    @classmethod
    def _parse_service_tokens(cls, value: object) -> object:
        if isinstance(value, str):
            stripped = value.strip()
            if not stripped:
                return []
            if stripped.startswith("["):
                loaded = json.loads(stripped)
                if not isinstance(loaded, list):
                    raise ValueError("service_tokens JSON must be an array")
                return [str(item).strip() for item in loaded if str(item).strip()]
            return [item.strip() for item in stripped.split(",") if item.strip()]
        return value

    @field_validator("api_prefix")
    @classmethod
    def _normalize_api_prefix(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned.startswith("/"):
            raise ValueError("api_prefix must start with '/'")
        normalized = cleaned.rstrip("/")
        if not normalized:
            raise ValueError("api_prefix cannot be root '/'")
        if not _INTERNAL_VERSIONED_PREFIX_RE.match(normalized):
            raise ValueError("api_prefix must use a versioned internal path such as '/internal/v1'")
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

    @model_validator(mode="after")
    def _validate_security_boundaries(self) -> Self:
        ip_part = self.host.split("%", 1)[0]
        try:
            ip = ipaddress.ip_address(ip_part)
        except ValueError:
            ip = None

        if ip is not None and ip.is_unspecified and not self.allow_wildcard_bind:
            raise ValueError(
                "Wildcard binding ('0.0.0.0' or '::') is forbidden unless "
                "RAG_ALLOW_WILDCARD_BIND=true inside a private container network."
            )

        if self.backend_callback_url is not None:
            cleaned_url = self.backend_callback_url.strip()
            if not cleaned_url:
                self.backend_callback_url = None
            else:
                parsed = urlsplit(cleaned_url)
                if parsed.scheme not in {"http", "https"} or not parsed.hostname:
                    raise ValueError("backend_callback_url must be a valid http/https URL")
                if parsed.username or parsed.password:
                    raise ValueError("backend_callback_url must not embed credentials")
                self.backend_callback_url = cleaned_url.rstrip("/")

        callback_secret = self.resolved_backend_callback_token()
        inbound = self.raw_inbound_tokens()
        if callback_secret is not None:
            for candidate in inbound:
                if _constant_time_token_equal(callback_secret, candidate):
                    raise ValueError(
                        "backend_callback_token must be distinct from inbound RAG service tokens"
                    )

        if self.app_env == "production" and not inbound:
            raise ValueError(
                "Production deployments must configure at least one inbound service token"
            )

        return self

    def raw_inbound_tokens(self) -> list[str]:
        """Return all configured inbound service tokens before callback-collision filtering."""
        candidates: list[str] = []
        for secret in (self.service_token, self.service_token_previous, *self.service_tokens):
            if secret is None:
                continue
            val = secret.get_secret_value().strip()
            if val and val not in candidates:
                candidates.append(val)
        for file_tok in _read_tokens_from_file(self.service_token_file):
            if file_tok not in candidates:
                candidates.append(file_tok)
        return candidates

    def resolved_backend_callback_token(self) -> str | None:
        """Return trimmed outbound RAG -> Backend callback token if configured."""
        if self.backend_callback_token is None:
            return None
        cleaned = self.backend_callback_token.get_secret_value().strip()
        return cleaned or None

    def accepted_service_tokens(self) -> tuple[str, ...]:
        """Return active inbound service tokens supporting zero-downtime rotation."""
        callback_secret = self.resolved_backend_callback_token()
        filtered: list[str] = []
        for token in self.raw_inbound_tokens():
            if callback_secret is not None and _constant_time_token_equal(callback_secret, token):
                continue
            filtered.append(token)
        return tuple(filtered)


@lru_cache(maxsize=1)
def get_settings() -> RagSettings:
    """Return cached runtime settings instance."""
    return RagSettings()


def clear_settings_cache() -> None:
    """Reset cached settings (primarily for unit tests)."""
    get_settings.cache_clear()
