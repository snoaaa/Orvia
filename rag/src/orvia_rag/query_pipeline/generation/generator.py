"""Grounded LLM answer generation service with fallback & cost/timing tracking (#255)."""

from __future__ import annotations

import asyncio
import time
from typing import Any

from orvia_rag.contracts.errors import ContractError, ContractErrorCode
from orvia_rag.core.config import RagSettings
from orvia_rag.model_providers.contract_errors import map_model_error_to_contract_error
from orvia_rag.model_providers.registry import ModelRouter
from orvia_rag.model_providers.types import (
    GenerationRequest,
    ModelProviderError,
    ProviderTimeoutError,
)
from orvia_rag.query_pipeline.generation.models import GeneratedAnswer
from orvia_rag.query_pipeline.prompt_builder.models import BuiltPrompt
from orvia_rag.query_pipeline.request_receiver.models import QueryTimer
from orvia_rag.support.observability import get_logger, get_request_id

_logger = get_logger("orvia_rag.query.generation")


class AnswerGeneratorService:
    """Executes ModelRouter.generation from BuiltPrompt and collects usage/timings (#255)."""

    def __init__(
        self,
        *,
        model_router: ModelRouter,
        temperature: float = 0.1,
        max_tokens: int = 1024,
        timeout_seconds: float | None = 15.0,
    ) -> None:
        self._router = model_router
        self._temperature = float(temperature)
        self._max_tokens = int(max_tokens)
        self._timeout_seconds = timeout_seconds

    @classmethod
    def from_settings(
        cls,
        settings: RagSettings,
        model_router: ModelRouter,
    ) -> AnswerGeneratorService:
        """Build AnswerGeneratorService configured from RagSettings."""
        return cls(
            model_router=model_router,
            temperature=settings.generation_temperature,
            max_tokens=settings.generation_max_tokens,
            timeout_seconds=settings.generation.primary.timeout_seconds,
        )

    async def generate(
        self,
        prompt: BuiltPrompt,
        *,
        timer: QueryTimer | None = None,
        temperature: float | None = None,
        max_tokens: int | None = None,
        timeout_seconds: float | None = None,
        request_id: str | None = None,
    ) -> GeneratedAnswer:
        """Call configured generation model/fallback and capture tokens, cost & timings."""
        resolved_req = request_id or get_request_id()
        effective_temp = self._temperature if temperature is None else float(temperature)
        effective_max_tokens = self._max_tokens if max_tokens is None else int(max_tokens)
        effective_timeout = self._timeout_seconds if timeout_seconds is None else timeout_seconds

        gen_request = GenerationRequest(
            messages=list(prompt.messages),
            temperature=effective_temp,
            max_tokens=effective_max_tokens,
        )

        started = time.perf_counter()
        try:
            call = self._router.generation.generate(gen_request)
            if effective_timeout is not None and effective_timeout > 0:
                result = await asyncio.wait_for(call, timeout=effective_timeout)
            else:
                result = await call
        except TimeoutError:
            elapsed_ms = round((time.perf_counter() - started) * 1000.0, 2)
            if timer is not None:
                timer.record_stage("generation", elapsed_ms)
            primary = self._router.generation.chain_config.primary
            timeout_exc = ProviderTimeoutError(
                f"Generation exceeded overall timeout ({effective_timeout}s)",
                role="generation",
                provider=primary.provider,
                model=primary.model_name,
                error_code="TIMEOUT",
            )
            _logger.warning(
                "Generation timed out",
                extra={
                    "request_id": resolved_req,
                    "stage": "generation",
                    "result": "timeout",
                    "duration_ms": elapsed_ms,
                    "error_code": ContractErrorCode.RAG_TIMEOUT.value,
                },
            )
            raise map_model_error_to_contract_error(timeout_exc) from None
        except ModelProviderError as exc:
            elapsed_ms = round((time.perf_counter() - started) * 1000.0, 2)
            if timer is not None:
                timer.record_stage("generation", elapsed_ms)
            contract_err = map_model_error_to_contract_error(exc)
            _logger.warning(
                "Generation provider failed",
                extra={
                    "request_id": resolved_req,
                    "stage": "generation",
                    "result": "error",
                    "duration_ms": elapsed_ms,
                    "error_code": contract_err.error_code.value,
                },
            )
            raise contract_err from exc

        elapsed_ms = round((time.perf_counter() - started) * 1000.0, 2)
        if timer is not None:
            timer.record_stage("generation", elapsed_ms)

        cleaned_text = result.content.strip()
        if not cleaned_text:
            _logger.warning(
                "Generation provider returned blank content",
                extra={
                    "request_id": resolved_req,
                    "stage": "generation",
                    "result": "error",
                    "model_used": result.model_used,
                    "duration_ms": elapsed_ms,
                    "error_code": ContractErrorCode.RAG_MODEL_UNAVAILABLE.value,
                },
            )
            raise ContractError(
                ContractErrorCode.RAG_MODEL_UNAVAILABLE,
                "Generation provider returned empty response content",
                retryable=True,
            )

        parameters: dict[str, Any] = {
            **prompt.to_metadata(),
            "temperature": effective_temp,
            "maxTokens": effective_max_tokens,
            "providerUsed": result.provider_used,
            "fallbackUsed": result.fallback_used,
            "attemptCount": result.attempt_count,
        }

        tokens_in = int(result.usage.tokens_in)
        tokens_out = int(result.usage.tokens_out)
        cost_usd = float(result.usage.cost_usd)

        _logger.info(
            "Generated grounded RAG answer",
            extra={
                "request_id": resolved_req,
                "stage": "generation",
                "result": "fallback" if result.fallback_used else "ok",
                "model_used": result.model_used,
                "provider_used": result.provider_used,
                "fallback_used": result.fallback_used,
                "tokens_in": tokens_in,
                "tokens_out": tokens_out,
                "cost_usd": cost_usd,
                "prompt_version": prompt.prompt_version,
                "duration_ms": elapsed_ms,
            },
        )
        return GeneratedAnswer(
            text=cleaned_text,
            model_used=result.model_used,
            provider_used=result.provider_used,
            fallback_used=result.fallback_used,
            finish_reason=result.finish_reason,
            tokens_in=tokens_in,
            tokens_out=tokens_out,
            cost_usd=cost_usd,
            generation_ms=elapsed_ms,
            parameters=parameters,
        )


__all__ = ["AnswerGeneratorService"]
