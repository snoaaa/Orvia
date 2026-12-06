"""Tests for DeepSeek V4 Flash integration, fast mode, pricing, and contract errors (#222)."""

from __future__ import annotations

import json
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient
from pydantic import SecretStr

from orvia_rag.contracts import ContractErrorCode
from orvia_rag.core import RagSettings, clear_settings_cache, get_settings
from orvia_rag.main import create_app
from orvia_rag.model_providers import (
    AllProvidersFailedError,
    GenerationMessage,
    ModelRoleChainConfig,
    ModelTargetConfig,
    ProviderAttemptRecord,
    ProviderCreditExhaustedError,
    ProviderRateLimitError,
    ProviderTimeoutError,
    ProviderUnavailableError,
    build_model_router,
    map_model_error_to_contract_error,
)

_AUTH_HEADERS = {"Authorization": "Bearer test-rag-service-token-222"}


def test_deepseek_env_config_fast_mode_and_key_injection(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    clear_settings_cache()
    monkeypatch.setenv("DEEPSEEK_API_KEY", "sk-deepseek-env-secret-222")
    monkeypatch.setenv("RAG_GENERATION_TEMPERATURE", "0.25")
    monkeypatch.setenv("RAG_GENERATION_MAX_TOKENS", "768")
    monkeypatch.setenv("RAG_GENERATION__PRIMARY__MODEL_NAME", "deepseek-v4-flash-custom")
    monkeypatch.setenv("RAG_GENERATION__PRIMARY__INPUT_PRICE_PER_1M_TOKENS", "0.20")
    monkeypatch.setenv("RAG_GENERATION__PRIMARY__OUTPUT_PRICE_PER_1M_TOKENS", "0.80")

    settings = get_settings()
    assert settings.generation_temperature == 0.25
    assert settings.generation_max_tokens == 768
    assert settings.generation_fast_mode is True
    assert "sk-deepseek-env-secret-222" not in repr(settings)

    suite = settings.build_model_suite_config()
    assert suite.generation.primary.provider == "deepseek"
    assert suite.generation.primary.model_name == "deepseek-v4-flash-custom"
    assert suite.generation.primary.timeout_seconds == 8.0
    assert suite.generation.primary.resolved_api_key() == "sk-deepseek-env-secret-222"
    assert suite.generation.primary.extra_params.get("fast_mode") is True
    assert suite.query_rewriter.primary.resolved_api_key() == "sk-deepseek-env-secret-222"

    # Disabling fast mode stays purely configuration-driven.
    slow = RagSettings(_env_file=None, generation_fast_mode=False).build_model_suite_config()
    assert slow.generation.primary.extra_params.get("fast_mode") is False
    clear_settings_cache()


async def test_deepseek_generation_sends_fast_mode_calculates_tokens_and_cost(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    clear_settings_cache()
    monkeypatch.setenv("DEEPSEEK_API_KEY", "sk-deepseek-live-token-222")
    monkeypatch.setenv("RAG_GENERATION_TEMPERATURE", "0.2")
    monkeypatch.setenv("RAG_GENERATION_MAX_TOKENS", "640")
    monkeypatch.setenv("RAG_GENERATION__PRIMARY__INPUT_PRICE_PER_1M_TOKENS", "0.20")
    monkeypatch.setenv("RAG_GENERATION__PRIMARY__OUTPUT_PRICE_PER_1M_TOKENS", "0.80")

    settings = get_settings()
    suite = settings.build_model_suite_config()
    captured: list[dict[str, Any]] = []
    captured_headers: list[dict[str, str]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        captured.append(json.loads(request.content.decode()))
        captured_headers.append(dict(request.headers))
        return httpx.Response(
            200,
            json={
                "choices": [
                    {
                        "index": 0,
                        "message": {
                            "role": "assistant",
                            "content": "<think>internal step</think>La réponse est [1].",
                        },
                        "finish_reason": "stop",
                    }
                ],
                "usage": {"prompt_tokens": 500, "completion_tokens": 250, "total_tokens": 750},
            },
        )

    transport = httpx.MockTransport(handler)
    async with httpx.AsyncClient(transport=transport) as client:
        router = build_model_router(
            suite,
            http_client=client,
            default_temperature=settings.generation_temperature,
            default_max_tokens=settings.generation_max_tokens,
        )
        res = await router.generate_answer(
            [GenerationMessage(role="user", content="Explique le passage [1].")]
        )

    assert len(captured) == 1
    assert captured_headers[0]["authorization"] == "Bearer sk-deepseek-live-token-222"
    assert captured[0]["model"] == "deepseek-chat"
    assert captured[0]["temperature"] == 0.2
    assert captured[0]["max_tokens"] == 640
    assert captured[0]["thinking"] == {"type": "disabled"}

    assert res.content == "La réponse est [1]."
    assert res.model_used == "deepseek-chat"
    assert res.provider_used == "deepseek"
    assert res.usage.tokens_in == 500
    assert res.usage.tokens_out == 250
    assert res.usage.total_tokens == 750
    # 500 * 0.20/1M + 250 * 0.80/1M = 0.0001 + 0.0002 = 0.0003
    assert res.usage.cost_usd == pytest.approx(0.0003)
    clear_settings_cache()


def test_map_model_error_to_contract_error_and_fastapi_handler() -> None:
    rate_err = map_model_error_to_contract_error(
        ProviderRateLimitError(
            "429 with Bearer sk-secret-rate",
            role="generation",
            provider="deepseek",
            model="deepseek-chat",
            error_code="RATE_LIMITED",
            status_code=429,
        )
    )
    assert rate_err.error_code == ContractErrorCode.RAG_BUDGET_EXCEEDED
    assert rate_err.http_status == 429
    assert rate_err.retryable is True
    assert "sk-secret-rate" not in rate_err.message

    budget_err = map_model_error_to_contract_error(
        ProviderCreditExhaustedError(
            "402 insufficient balance",
            role="generation",
            provider="deepseek",
            model="deepseek-chat",
            error_code="CREDIT_EXHAUSTED",
            status_code=402,
        )
    )
    assert budget_err.error_code == ContractErrorCode.RAG_BUDGET_EXCEEDED
    assert budget_err.http_status == 429

    timeout_err = map_model_error_to_contract_error(
        ProviderTimeoutError(
            "Timed out after 8s",
            role="generation",
            provider="deepseek",
            model="deepseek-chat",
            error_code="TIMEOUT",
        )
    )
    assert timeout_err.error_code == ContractErrorCode.RAG_TIMEOUT
    assert timeout_err.http_status == 504

    server_err = map_model_error_to_contract_error(
        ProviderUnavailableError(
            "503 server error",
            role="generation",
            provider="deepseek",
            model="deepseek-chat",
            error_code="HTTP_503",
            status_code=503,
        )
    )
    assert server_err.error_code == ContractErrorCode.RAG_MODEL_UNAVAILABLE
    assert server_err.http_status == 503

    all_timeout = map_model_error_to_contract_error(
        AllProvidersFailedError(
            "generation",
            (
                ProviderAttemptRecord(
                    role="generation",
                    provider="deepseek",
                    model="deepseek-chat",
                    deployment_type="remote",
                    status="failed",
                    latency_ms=8000.0,
                    error_code="TIMEOUT",
                    error_detail="timed out Bearer sk-leak-test-9999",
                ),
            ),
        )
    )
    assert all_timeout.error_code == ContractErrorCode.RAG_TIMEOUT
    assert "sk-leak-test-9999" not in all_timeout.details[0].reason

    # Verify live FastAPI route outage turns into ContractErrorResponse cleanly (never crashes/500).
    mode: dict[str, str] = {"mode": "rate_limit"}

    def failing_handler(request: httpx.Request) -> httpx.Response:
        del request
        if mode["mode"] == "rate_limit":
            return httpx.Response(429, json={"error": {"message": "Rate limit reached"}})
        if mode["mode"] == "timeout":
            raise httpx.ReadTimeout("8s SLA timeout exceeded")
        return httpx.Response(503, json={"error": {"message": "DeepSeek upstream outage"}})

    settings = RagSettings(
        _env_file=None,
        app_env="test",
        service_token=SecretStr("test-rag-service-token-222"),
        deepseek_api_key=SecretStr("sk-test-deepseek-222"),
    )
    app = create_app(settings=settings, probes=[])
    suite = settings.build_model_suite_config().model_copy(
        update={
            "generation": ModelRoleChainConfig(
                role="generation",
                primary=ModelTargetConfig(
                    provider="deepseek",
                    model_name="deepseek-chat",
                    base_url="https://api.deepseek.com/v1",
                    api_key=settings.deepseek_api_key,
                    timeout_seconds=8.0,
                ),
            )
        }
    )
    transport = httpx.MockTransport(failing_handler)

    @app.get("/internal/v1/_test/deepseek-probe")
    async def _probe_route() -> dict[str, str]:
        async with httpx.AsyncClient(transport=transport) as mock_client:
            router = build_model_router(suite, http_client=mock_client)
            res = await router.generate_answer([GenerationMessage(role="user", content="Ping")])
            return {"content": res.content}

    with TestClient(app) as client:
        r_rate = client.get(
            "/internal/v1/_test/deepseek-probe",
            headers={**_AUTH_HEADERS, "X-Request-Id": "req-ds-429"},
        )
        assert r_rate.status_code == 429
        assert r_rate.headers["X-Request-Id"] == "req-ds-429"
        assert r_rate.json()["errorCode"] == "RAG_BUDGET_EXCEEDED"
        assert r_rate.json()["requestId"] == "req-ds-429"
        assert r_rate.json()["retryable"] is True

        mode["mode"] = "timeout"
        r_timeout = client.get(
            "/internal/v1/_test/deepseek-probe",
            headers={**_AUTH_HEADERS, "X-Request-Id": "req-ds-504"},
        )
        assert r_timeout.status_code == 504
        assert r_timeout.json()["errorCode"] == "RAG_TIMEOUT"
        assert r_timeout.json()["requestId"] == "req-ds-504"

        mode["mode"] = "outage"
        r_outage = client.get(
            "/internal/v1/_test/deepseek-probe",
            headers={**_AUTH_HEADERS, "X-Request-Id": "req-ds-503"},
        )
        assert r_outage.status_code == 503
        assert r_outage.json()["errorCode"] == "RAG_MODEL_UNAVAILABLE"
        assert r_outage.json()["requestId"] == "req-ds-503"
