"""Maps model provider failures into canonical ContractError responses (#222)."""

from __future__ import annotations

from orvia_rag.contracts.errors import (
    ContractError,
    ContractErrorCode,
    ContractErrorDetail,
)
from orvia_rag.model_providers.types import (
    AllProvidersFailedError,
    ModelProviderError,
    ProviderCreditExhaustedError,
    ProviderRateLimitError,
    ProviderTimeoutError,
)
from orvia_rag.support.observability import redact_credentials

_BUDGET_AND_RATE_CODES: frozenset[str] = frozenset({"CREDIT_EXHAUSTED", "RATE_LIMITED"})


def map_model_error_to_contract_error(exc: ModelProviderError) -> ContractError:
    """Translate any ModelProviderError into a non-crashing canonical ContractError."""
    if isinstance(exc, (ProviderCreditExhaustedError, ProviderRateLimitError)):
        return ContractError(
            ContractErrorCode.RAG_BUDGET_EXCEEDED,
            redact_credentials(str(exc)),
            retryable=True,
            details=[
                ContractErrorDetail(
                    field=exc.role,
                    code=exc.error_code,
                    reason=f"{exc.provider}/{exc.model} rate limit or budget exhausted",
                )
            ],
        )

    if isinstance(exc, ProviderTimeoutError):
        return ContractError(
            ContractErrorCode.RAG_TIMEOUT,
            redact_credentials(str(exc)),
            retryable=True,
            details=[
                ContractErrorDetail(
                    field=exc.role,
                    code=exc.error_code,
                    reason=f"{exc.provider}/{exc.model} exceeded configured timeout",
                )
            ],
        )

    if isinstance(exc, AllProvidersFailedError):
        details = [
            ContractErrorDetail(
                field=attempt.role,
                code=attempt.error_code or "MODEL_FAILED",
                reason=redact_credentials(
                    attempt.error_detail or f"{attempt.provider}/{attempt.model} failed"
                )[:300],
            )
            for attempt in exc.attempts
        ]
        codes = [attempt.error_code or "" for attempt in exc.attempts]
        if codes and all(code == "TIMEOUT" for code in codes):
            contract_code = ContractErrorCode.RAG_TIMEOUT
        elif codes and (
            codes[-1] in _BUDGET_AND_RATE_CODES
            or all(code in _BUDGET_AND_RATE_CODES for code in codes)
        ):
            contract_code = ContractErrorCode.RAG_BUDGET_EXCEEDED
        else:
            contract_code = ContractErrorCode.RAG_MODEL_UNAVAILABLE
        return ContractError(
            contract_code,
            redact_credentials(str(exc)),
            retryable=True,
            details=details,
        )

    return ContractError(
        ContractErrorCode.RAG_MODEL_UNAVAILABLE,
        redact_credentials(str(exc)),
        retryable=True,
    )
