"""Shared HTTP request handling and error taxonomy classification (#221)."""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any

import httpx

from orvia_rag.model_providers.config import ModelTargetConfig
from orvia_rag.model_providers.types import (
    ModelRole,
    ProviderAuthError,
    ProviderCallError,
    ProviderCreditExhaustedError,
    ProviderRateLimitError,
    ProviderTimeoutError,
    ProviderUnavailableError,
)
from orvia_rag.support.observability import redact_credentials

_CREDIT_MARKERS: tuple[str, ...] = (
    "insufficient_quota",
    "insufficient_balance",
    "insufficient balance",
    "credit",
    "credits",
    "billing",
    "payment required",
    "quota exceeded",
    "exceeded your current quota",
    "balance is insufficient",
)


def classify_http_error(
    *,
    status_code: int,
    response_text: str,
    role: ModelRole,
    provider: str,
    model: str,
    fallback_on_auth_error: bool = True,
) -> ProviderCallError:
    """Classify an HTTP error status & upstream body into a typed fallback-aware exception."""
    sanitized_body = redact_credentials(response_text)[:400]
    lowered = sanitized_body.lower()

    if status_code == 402 or any(marker in lowered for marker in _CREDIT_MARKERS):
        return ProviderCreditExhaustedError(
            f"{provider}/{model} credit or quota exhausted (HTTP {status_code}): {sanitized_body}",
            role=role,
            provider=provider,
            model=model,
            error_code="CREDIT_EXHAUSTED",
            status_code=status_code,
            retryable_fallback=True,
        )

    if status_code == 429:
        return ProviderRateLimitError(
            f"{provider}/{model} rate limited (HTTP 429): {sanitized_body}",
            role=role,
            provider=provider,
            model=model,
            error_code="RATE_LIMITED",
            status_code=status_code,
            retryable_fallback=True,
        )

    if status_code in (401, 403):
        return ProviderAuthError(
            f"{provider}/{model} authentication failed (HTTP {status_code})",
            role=role,
            provider=provider,
            model=model,
            error_code="AUTH_FAILED",
            status_code=status_code,
            retryable_fallback=fallback_on_auth_error,
        )

    if status_code >= 500 or status_code == 408:
        return ProviderUnavailableError(
            f"{provider}/{model} unavailable (HTTP {status_code}): {sanitized_body}",
            role=role,
            provider=provider,
            model=model,
            error_code=f"HTTP_{status_code}",
            status_code=status_code,
            retryable_fallback=True,
        )

    return ProviderUnavailableError(
        f"{provider}/{model} rejected request (HTTP {status_code}): {sanitized_body}",
        role=role,
        provider=provider,
        model=model,
        error_code=f"HTTP_{status_code}",
        status_code=status_code,
        retryable_fallback=False,
    )


def build_auth_headers(
    target: ModelTargetConfig,
    *,
    role: ModelRole = "generation",
    require_api_key: bool = False,
) -> dict[str, str]:
    """Assemble safe HTTP headers with bearer authorization and extra custom headers."""
    headers: dict[str, str] = {"Content-Type": "application/json", **target.extra_headers}
    api_key = target.resolved_api_key()
    if require_api_key and api_key is None and target.deployment_type == "remote":
        raise ProviderAuthError(
            f"{target.provider}/{target.model_name} requires api_key for remote deployment",
            role=role,
            provider=target.provider,
            model=target.model_name,
            error_code="MISSING_API_KEY",
            retryable_fallback=True,
        )
    if api_key is not None and "Authorization" not in headers:
        headers["Authorization"] = f"Bearer {api_key}"
    return headers


async def post_json_any(
    client: httpx.AsyncClient,
    *,
    url: str,
    payload: Mapping[str, Any],
    target: ModelTargetConfig,
    role: ModelRole,
    headers: Mapping[str, str],
    fallback_on_auth_error: bool = True,
) -> Any:
    """Execute POST JSON request returning decoded JSON object or list with error normalization."""
    try:
        response = await client.post(
            url,
            json=dict(payload),
            headers=dict(headers),
            timeout=httpx.Timeout(target.timeout_seconds),
        )
    except httpx.TimeoutException as exc:
        raise ProviderTimeoutError(
            f"{target.provider}/{target.model_name} timed out after {target.timeout_seconds}s",
            role=role,
            provider=target.provider,
            model=target.model_name,
            error_code="TIMEOUT",
            retryable_fallback=True,
        ) from exc
    except httpx.HTTPError as exc:
        raise ProviderUnavailableError(
            f"{target.provider}/{target.model_name} transport error: "
            f"{redact_credentials(str(exc))}",
            role=role,
            provider=target.provider,
            model=target.model_name,
            error_code="TRANSPORT_ERROR",
            retryable_fallback=True,
        ) from exc

    if response.status_code >= 400:
        raise classify_http_error(
            status_code=response.status_code,
            response_text=response.text,
            role=role,
            provider=target.provider,
            model=target.model_name,
            fallback_on_auth_error=fallback_on_auth_error,
        )

    try:
        return response.json()
    except ValueError as exc:
        raise ProviderUnavailableError(
            f"{target.provider}/{target.model_name} returned invalid JSON payload",
            role=role,
            provider=target.provider,
            model=target.model_name,
            error_code="INVALID_JSON",
            retryable_fallback=True,
        ) from exc


async def post_json(
    client: httpx.AsyncClient,
    *,
    url: str,
    payload: Mapping[str, Any],
    target: ModelTargetConfig,
    role: ModelRole,
    headers: Mapping[str, str],
    fallback_on_auth_error: bool = True,
) -> dict[str, Any]:
    """Execute a typed POST JSON request requiring a JSON object root."""
    data = await post_json_any(
        client,
        url=url,
        payload=payload,
        target=target,
        role=role,
        headers=headers,
        fallback_on_auth_error=fallback_on_auth_error,
    )
    if not isinstance(data, dict):
        raise ProviderUnavailableError(
            f"{target.provider}/{target.model_name} returned non-object JSON payload",
            role=role,
            provider=target.provider,
            model=target.model_name,
            error_code="INVALID_PAYLOAD_SHAPE",
            retryable_fallback=True,
        )
    return data
