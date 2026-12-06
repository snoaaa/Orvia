"""Tests for typed environment configuration."""

from pathlib import Path

import pytest
from pydantic import SecretStr, ValidationError

from orvia_rag.core import RagSettings, clear_settings_cache, get_settings


def test_settings_defaults_bind_privately_with_internal_v1_prefix() -> None:
    clear_settings_cache()
    settings = RagSettings(_env_file=None)
    assert settings.host == "127.0.0.1"
    assert settings.port == 8090
    assert settings.api_prefix == "/internal/v1"
    assert settings.readiness_timeout_seconds == 2.0
    assert settings.clamav_enabled is False


def test_settings_load_overrides_from_environment(monkeypatch: pytest.MonkeyPatch) -> None:
    clear_settings_cache()
    monkeypatch.setenv("RAG_APP_ENV", "staging")
    monkeypatch.setenv("RAG_PORT", "9095")
    monkeypatch.setenv("RAG_API_PREFIX", "/internal/v1/")
    monkeypatch.setenv("RAG_SERVICE_TOKEN", "super-secret-value")

    settings = get_settings()
    assert settings.app_env == "staging"
    assert settings.port == 9095
    assert settings.api_prefix == "/internal/v1"
    assert settings.service_token is not None
    assert settings.service_token.get_secret_value() == "super-secret-value"
    assert "super-secret-value" not in repr(settings)
    clear_settings_cache()


def test_settings_reject_invalid_prefix_and_port() -> None:
    for bad_prefix in ("internal/v1", "/v1", "/internal", "/internal/v0"):
        with pytest.raises(ValidationError):
            RagSettings(_env_file=None, api_prefix=bad_prefix)

    with pytest.raises(ValidationError):
        RagSettings(_env_file=None, port=70000)


def test_settings_enforce_private_host_binding_and_distinct_tokens(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    # Private IPs, IPv6 loopback, and internal hostnames are valid.
    for valid_host in ("127.0.0.1", "::1", "localhost", "rag", "rag.internal", "172.18.0.4"):
        cfg = RagSettings(_env_file=None, host=valid_host)
        assert cfg.host == valid_host

    # Wildcard binds fail unless explicitly opted in inside an isolated container network.
    for wildcard in ("0.0.0.0", "::"):
        with pytest.raises(ValidationError):
            RagSettings(_env_file=None, host=wildcard)
        allowed = RagSettings(_env_file=None, host=wildcard, allow_wildcard_bind=True)
        assert allowed.host == wildcard

    # Public IPs and public DNS FQDNs are forbidden.
    for public_host in ("8.8.8.8", "203.0.113.10", "rag.example.com", "http://127.0.0.1"):
        with pytest.raises(ValidationError):
            RagSettings(_env_file=None, host=public_host)

    # Comma-separated and JSON token lists parse for rotation.
    clear_settings_cache()
    monkeypatch.setenv("RAG_SERVICE_TOKENS", "tok-a, tok-b , tok-a")
    settings = get_settings()
    assert settings.accepted_service_tokens() == ("tok-a", "tok-b")
    monkeypatch.delenv("RAG_SERVICE_TOKENS", raising=False)
    clear_settings_cache()

    # Backend callback token must strictly differ from inbound service tokens.
    with pytest.raises(ValidationError):
        RagSettings(
            _env_file=None,
            service_token=SecretStr("shared-secret"),
            backend_callback_token=SecretStr("shared-secret"),
        )

    token_file = tmp_path / "service-tokens.txt"
    token_file.write_text("file-tok-1\n", encoding="utf-8")
    with pytest.raises(ValidationError):
        RagSettings(
            _env_file=None,
            service_token_file=token_file,
            backend_callback_token=SecretStr("file-tok-1"),
        )

    # Production requires an inbound service token.
    with pytest.raises(ValidationError):
        RagSettings(_env_file=None, app_env="production")

    prod = RagSettings(
        _env_file=None,
        app_env="production",
        service_token=SecretStr("prod-inbound-1"),
    )
    assert prod.accepted_service_tokens() == ("prod-inbound-1",)
