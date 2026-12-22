"""Unit, fallback, timeout, cost, timing, and privacy tests for #255 answer generation."""

from __future__ import annotations

import asyncio
import logging

import pytest
from pydantic import SecretStr

from orvia_rag.contracts.errors import ContractError, ContractErrorCode
from orvia_rag.core.config import RagSettings
from orvia_rag.model_providers import (
    FakeGenerationProvider,
    FallbackGenerationClient,
    ModelRoleChainConfig,
    ModelRouter,
    ModelTargetConfig,
    ProviderEntry,
    build_model_router,
)
from orvia_rag.model_providers.types import (
    GenerationRequest,
    GenerationResult,
    ProviderRateLimitError,
    ProviderUnavailableError,
)
from orvia_rag.query_pipeline.context_assembly import ContextAssembler
from orvia_rag.query_pipeline.generation import (
    AnswerGeneratorService,
    build_generation_metrics_payload,
)
from orvia_rag.query_pipeline.prompt_builder import BuiltPrompt, PromptBuilder
from orvia_rag.query_pipeline.request_receiver import QueryTimer
from orvia_rag.query_pipeline.retrieval import RetrievedChunkCandidate
from orvia_rag.support.observability import JsonLogFormatter, bind_request_id


def _sample_prompt() -> BuiltPrompt:
    cand = RetrievedChunkCandidate(
        chunk_id="c-gen-1",
        score=0.92,
        document_id="11111111-1111-4111-8111-111111111111",
        version_id="22222222-2222-4222-8222-222222222222",
        document_name="guide.pdf",
        version_number=2,
        school_id="33333333-3333-4333-8333-333333333333",
        space_id="44444444-4444-4444-8444-444444444444",
        language="fr",
        page_number=1,
        page_or_image_id="page-1",
        pages=(1,),
        page_or_image_ids=("page-1",),
        block_ids=("b-1",),
        section_title="Horaires",
        is_table=False,
        chunk_index=0,
        zone=None,
        text="Le campus ouvre à 07h30 du lundi au vendredi.",
        rerank_score=0.92,
    )
    ctx = ContextAssembler().assemble([cand])
    return PromptBuilder().build(question="À quelle heure ouvre le campus ?", context=ctx)


def _router_with_client(client: FallbackGenerationClient) -> ModelRouter:
    settings = RagSettings(_env_file=None)
    router = build_model_router(settings.build_model_suite_config())
    router.generation = client
    return router


@pytest.mark.asyncio
async def test_answer_generation_collects_tokens_cost_timings_and_metadata() -> None:
    chain = ModelRoleChainConfig(
        role="generation",
        primary=ModelTargetConfig(
            provider="deepseek",
            deployment_type="remote",
            model_name="deepseek-chat",
            api_key=SecretStr("sk-secret-value"),
            input_price_per_1m_tokens=0.28,
            output_price_per_1m_tokens=0.42,
        ),
    )
    provider = FakeGenerationProvider(
        target=chain.primary,
        responder=lambda _req: "Le campus ouvre à 07h30 du lundi au vendredi [1].",
    )
    client = FallbackGenerationClient(
        chain_config=chain,
        entries=[ProviderEntry(target=chain.primary, provider=provider)],
    )
    router = _router_with_client(client)

    service = AnswerGeneratorService.from_settings(RagSettings(_env_file=None), router)
    prompt = _sample_prompt()
    timer = QueryTimer()
    timer.record_stage("retrieval", 18.4)
    timer.record_stage("rerank", 6.2)

    gen_logger = logging.getLogger("orvia_rag.query.generation")
    gen_logger.setLevel(logging.INFO)
    records: list[logging.LogRecord] = []

    class _CaptureHandler(logging.Handler):
        def emit(self, record: logging.LogRecord) -> None:
            records.append(record)

    handler = _CaptureHandler()
    gen_logger.addHandler(handler)
    try:
        with bind_request_id("req-gen-255"):
            answer = await service.generate(prompt, timer=timer)
    finally:
        gen_logger.removeHandler(handler)
        await router.aclose()

    assert answer.text == "Le campus ouvre à 07h30 du lundi au vendredi [1]."
    assert answer.model_used == "deepseek-chat"
    assert answer.provider_used == "deepseek"
    assert answer.fallback_used is False
    assert answer.tokens_in > 0
    assert answer.tokens_out > 0
    assert answer.cost_usd > 0.0
    assert answer.generation_ms >= 0.0
    assert answer.parameters["promptVersion"] == "prompt-v1"
    assert answer.parameters["promptLanguage"] == "fr"
    assert answer.parameters["fallbackUsed"] is False

    metrics = build_generation_metrics_payload(
        generated=answer,
        timer=timer,
        chunks_retrieved=12,
        chunks_used=1,
        citations_valid=1,
    )
    assert metrics.model_used == "deepseek-chat"
    assert metrics.retrieval_ms == 18.4
    assert metrics.rerank_ms == 6.2
    assert metrics.generation_ms == timer.stage_timings_ms["generation"]
    assert metrics.tokens_in == answer.tokens_in
    assert metrics.tokens_out == answer.tokens_out
    assert metrics.cost == round(answer.cost_usd, 8)
    assert metrics.status == "success"

    serialized = "\n".join(JsonLogFormatter().format(rec) for rec in records)
    assert "req-gen-255" in serialized
    assert "Le campus ouvre à 07h30" not in serialized
    assert "sk-secret-value" not in serialized


@pytest.mark.asyncio
async def test_answer_generation_falls_back_on_primary_failure_and_maps_errors() -> None:
    primary_target = ModelTargetConfig(
        provider="deepseek",
        deployment_type="remote",
        model_name="deepseek-chat",
        input_price_per_1m_tokens=0.28,
        output_price_per_1m_tokens=0.42,
    )
    fallback_target = ModelTargetConfig(
        provider="ollama",
        deployment_type="self_hosted",
        model_name="qwen2.5:7b-instruct",
        input_price_per_1m_tokens=0.0,
        output_price_per_1m_tokens=0.0,
    )
    chain = ModelRoleChainConfig(
        role="generation",
        primary=primary_target,
        fallbacks=(fallback_target,),
    )

    class _FailingPrimary(FakeGenerationProvider):
        async def generate(self, request: GenerationRequest) -> GenerationResult:
            raise ProviderUnavailableError(
                "503 upstream outage",
                role="generation",
                provider="deepseek",
                model="deepseek-chat",
                error_code="HTTP_503",
            )

    primary = _FailingPrimary(target=primary_target)
    fallback = FakeGenerationProvider(
        target=fallback_target,
        responder=lambda _req: "Le campus ouvre à 07h30 [1].",
    )
    client = FallbackGenerationClient(
        chain_config=chain,
        entries=[
            ProviderEntry(target=primary_target, provider=primary),
            ProviderEntry(target=fallback_target, provider=fallback),
        ],
    )
    router = _router_with_client(client)
    service = AnswerGeneratorService(model_router=router, timeout_seconds=5.0)
    timer = QueryTimer()

    try:
        answer = await service.generate(_sample_prompt(), timer=timer)
        assert answer.fallback_used is True
        assert answer.model_used == "qwen2.5:7b-instruct"
        assert answer.status == "fallback"
        assert answer.cost_usd == 0.0
    finally:
        await router.aclose()

    # Timeout maps cleanly to RAG_TIMEOUT
    class _SlowProvider(FakeGenerationProvider):
        async def generate(self, request: GenerationRequest) -> GenerationResult:
            await asyncio.sleep(0.2)
            return await super().generate(request)

    slow_chain = ModelRoleChainConfig(role="generation", primary=primary_target)
    slow_client = FallbackGenerationClient(
        chain_config=slow_chain,
        entries=[
            ProviderEntry(target=primary_target, provider=_SlowProvider(target=primary_target))
        ],
    )
    slow_router = _router_with_client(slow_client)
    slow_service = AnswerGeneratorService(model_router=slow_router, timeout_seconds=0.02)
    try:
        with pytest.raises(ContractError) as exc_info:
            await slow_service.generate(_sample_prompt(), timer=timer)
        assert exc_info.value.error_code == ContractErrorCode.RAG_TIMEOUT
    finally:
        await slow_router.aclose()

    # Rate limit maps cleanly to RAG_BUDGET_EXCEEDED
    class _RateLimitedProvider(FakeGenerationProvider):
        async def generate(self, request: GenerationRequest) -> GenerationResult:
            raise ProviderRateLimitError(
                "429 too many requests",
                role="generation",
                provider="deepseek",
                model="deepseek-chat",
                error_code="RATE_LIMITED",
            )

    rl_client = FallbackGenerationClient(
        chain_config=slow_chain,
        entries=[
            ProviderEntry(
                target=primary_target,
                provider=_RateLimitedProvider(target=primary_target),
            )
        ],
    )
    rl_router = _router_with_client(rl_client)
    rl_service = AnswerGeneratorService(model_router=rl_router)
    try:
        with pytest.raises(ContractError) as rl_exc:
            await rl_service.generate(_sample_prompt())
        assert rl_exc.value.error_code == ContractErrorCode.RAG_BUDGET_EXCEEDED
    finally:
        await rl_router.aclose()
