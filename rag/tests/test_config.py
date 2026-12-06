"""Tests for typed environment configuration."""

import pytest
from pydantic import ValidationError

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
    with pytest.raises(ValidationError):
        RagSettings(_env_file=None, api_prefix="internal/v1")

    with pytest.raises(ValidationError):
        RagSettings(_env_file=None, port=70000)
