"""Tests for config-driven model providers, fallback chains, and cost/token accounting (#221)."""

from __future__ import annotations

import json
import logging
import math
from pathlib import Path

import httpx
import pytest
from pydantic import SecretStr

from orvia_rag.core import RagSettings, clear_settings_cache, get_settings
from orvia_rag.model_providers import (
    AllProvidersFailedError,
    EmbeddingRequest,
    FakeEmbeddingProvider,
    FakeGenerationProvider,
    FakeQueryRewriterProvider,
    FakeRerankerProvider,
    FallbackEmbeddingClient,
    FallbackGenerationClient,
    FallbackQueryRewriterClient,
    FallbackRerankerClient,
    GenerationMessage,
    GenerationRequest,
    ModelRoleChainConfig,
    ModelSuiteConfig,
    ModelTargetConfig,
    OllamaEmbeddingProvider,
    ProviderConfigurationError,
    ProviderCreditExhaustedError,
    ProviderEntry,
    QueryRewriteRequest,
    RerankRequest,
    TeiEmbeddingProvider,
    aggregate_usage,
    build_model_router,
    create_default_provider_registry,
)
from orvia_rag.support.observability import JsonLogFormatter, bind_request_id


def _fake_suite_config() -> ModelSuiteConfig:
    return ModelSuiteConfig(
        generation=ModelRoleChainConfig(
            role="generation",
            primary=ModelTargetConfig(
                provider="fake",
                deployment_type="remote",
                model_name="primary-gen-v1",
                input_price_per_1m_tokens=1.0,
                output_price_per_1m_tokens=2.0,
            ),
            fallbacks=(
                ModelTargetConfig(
                    provider="fake",
                    deployment_type="self_hosted",
                    model_name="fallback-gen-local",
                    input_price_per_1m_tokens=0.0,
                    output_price_per_1m_tokens=0.0,
                ),
            ),
        ),
        query_rewriter=ModelRoleChainConfig(
            role="query_rewriter",
            primary=ModelTargetConfig(
                provider="fake",
                deployment_type="remote",
                model_name="primary-rewrite-v1",
                input_price_per_1m_tokens=0.5,
                output_price_per_1m_tokens=1.0,
            ),
            fallbacks=(
                ModelTargetConfig(
                    provider="fake",
                    deployment_type="self_hosted",
                    model_name="fallback-rewrite-local",
                ),
            ),
        ),
        embedding=ModelRoleChainConfig(
            role="embedding",
            primary=ModelTargetConfig(
                provider="fake",
                deployment_type="self_hosted",
                model_name="bge-m3-local",
            ),
            fallbacks=(
                ModelTargetConfig(
                    provider="fake",
                    deployment_type="remote",
                    model_name="embed-remote-fallback",
                    input_price_per_1m_tokens=0.1,
                ),
            ),
        ),
        reranker=ModelRoleChainConfig(
            role="reranker",
            primary=ModelTargetConfig(
                provider="fake",
                deployment_type="self_hosted",
                model_name="bge-reranker-local",
            ),
            fallbacks=(
                ModelTargetConfig(
                    provider="fake",
                    deployment_type="remote",
                    model_name="rerank-remote-fallback",
                    request_price_usd=0.002,
                ),
            ),
        ),
    )


def test_changing_models_is_purely_configuration_via_env_and_json_file(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    clear_settings_cache()
    monkeypatch.setenv("RAG_GENERATION__PRIMARY__PROVIDER", "ollama")
    monkeypatch.setenv("RAG_GENERATION__PRIMARY__DEPLOYMENT_TYPE", "self_hosted")
    monkeypatch.setenv("RAG_GENERATION__PRIMARY__MODEL_NAME", "qwen2.5:14b")
    monkeypatch.setenv("RAG_GENERATION__PRIMARY__BASE_URL", "http://ollama.internal:11434")
    monkeypatch.setenv("RAG_GENERATION__PRIMARY__TIMEOUT_SECONDS", "12.5")
    monkeypatch.setenv(
        "RAG_GENERATION__FALLBACKS",
        json.dumps(
            [
                {
                    "provider": "openai",
                    "deployment_type": "remote",
                    "model_name": "gpt-4o-mini",
                    "base_url": "https://api.openai.com/v1",
                    "api_key": "sk-super-secret-env-key",
                    "timeout_seconds": 20.0,
                    "input_price_per_1m_tokens": 0.15,
                    "output_price_per_1m_tokens": 0.60,
                }
            ]
        ),
    )

    settings = get_settings()
    suite = settings.build_model_suite_config()
    assert suite.generation.primary.provider == "ollama"
    assert suite.generation.primary.deployment_type == "self_hosted"
    assert suite.generation.primary.model_name == "qwen2.5:14b"
    assert suite.generation.primary.timeout_seconds == 12.5
    assert len(suite.generation.fallbacks) == 1
    assert suite.generation.fallbacks[0].model_name == "gpt-4o-mini"
    assert "sk-super-secret-env-key" not in repr(settings)
    assert "sk-super-secret-env-key" not in repr(suite)
    clear_settings_cache()

    # Single-field partial env override preserves role defaults cleanly.
    monkeypatch.delenv("RAG_GENERATION__PRIMARY__PROVIDER", raising=False)
    monkeypatch.delenv("RAG_GENERATION__PRIMARY__DEPLOYMENT_TYPE", raising=False)
    monkeypatch.delenv("RAG_GENERATION__PRIMARY__BASE_URL", raising=False)
    monkeypatch.delenv("RAG_GENERATION__PRIMARY__TIMEOUT_SECONDS", raising=False)
    monkeypatch.delenv("RAG_GENERATION__FALLBACKS", raising=False)
    monkeypatch.setenv("RAG_GENERATION__PRIMARY__MODEL_NAME", "deepseek-reasoner")
    partial = get_settings().build_model_suite_config()
    assert partial.generation.primary.model_name == "deepseek-reasoner"
    assert partial.generation.primary.provider == "openai_compatible"
    assert partial.generation.primary.timeout_seconds == 30.0
    clear_settings_cache()

    # Load all 4 roles declaratively from JSON file with zero Python changes.
    json_cfg = _fake_suite_config()
    cfg_file = tmp_path / "models.json"
    cfg_file.write_text(json_cfg.model_dump_json(), encoding="utf-8")
    loaded = RagSettings(_env_file=None, model_suite_file=cfg_file).build_model_suite_config()
    assert loaded.generation.primary.model_name == "primary-gen-v1"
    assert loaded.reranker.fallbacks[0].request_price_usd == 0.002

    with pytest.raises(ValueError, match="does not exist"):
        RagSettings(
            _env_file=None, model_suite_file=tmp_path / "missing.json"
        ).build_model_suite_config()

    # Loading actual repository .env.example (with blank secret/file fields) succeeds cleanly.
    monkeypatch.delenv("RAG_GENERATION__PRIMARY__MODEL_NAME", raising=False)
    example_env = Path(__file__).resolve().parents[1] / ".env.example"
    from_example = RagSettings(_env_file=example_env)
    example_suite = from_example.build_model_suite_config()
    assert example_suite.generation.primary.model_name == "deepseek-chat"
    assert example_suite.generation.primary.resolved_api_key() is None


async def test_fake_providers_across_all_4_roles_and_cost_token_rollup() -> None:
    suite = _fake_suite_config()
    async with build_model_router(suite) as router:
        rewrite_res = await router.query_rewriter.rewrite(
            QueryRewriteRequest(
                question="Quels sont les chapitres au programme ?",
                history=(GenerationMessage(role="user", content="Cours Algo IFE"),),
                preferred_language="fr",
            )
        )
        assert rewrite_res.model_used == "primary-rewrite-v1"
        assert rewrite_res.fallback_used is False
        assert rewrite_res.is_follow_up is True
        assert rewrite_res.usage.total_tokens > 0
        assert rewrite_res.usage.cost_usd > 0.0

        emb_res = await router.embedding.embed(
            EmbeddingRequest(texts=("Document chunk A", "Document chunk B"), input_type="passage")
        )
        assert emb_res.model_used == "bge-m3-local"
        assert emb_res.deployment_type == "self_hosted"
        assert emb_res.dimensions == 8
        assert len(emb_res.vectors) == 2
        assert math.isclose(math.sqrt(sum(v * v for v in emb_res.vectors[0])), 1.0, rel_tol=1e-6)
        assert emb_res.usage.tokens_in > 0
        assert emb_res.usage.cost_usd == 0.0

        rerank_res = await router.reranker.rerank(
            RerankRequest(
                query="algorithme tri rapide",
                documents=("Introduction SQL", "Cours algorithme tri rapide complexite"),
                top_n=1,
            )
        )
        assert rerank_res.model_used == "bge-reranker-local"
        assert len(rerank_res.results) == 1
        assert rerank_res.results[0].index == 1

        gen_res = await router.generation.generate(
            GenerationRequest(messages=[GenerationMessage(role="user", content="Explique [1]")])
        )
        assert gen_res.model_used == "primary-gen-v1"
        assert gen_res.to_metrics_status() == "success"
        assert gen_res.usage.tokens_in > 0
        assert gen_res.usage.tokens_out > 0
        assert gen_res.usage.cost_usd > 0.0

        total = aggregate_usage(rewrite_res, emb_res, rerank_res, gen_res)
        assert total.tokens_in == (
            rewrite_res.usage.tokens_in
            + emb_res.usage.tokens_in
            + rerank_res.usage.tokens_in
            + gen_res.usage.tokens_in
        )
        assert total.cost_usd >= gen_res.usage.cost_usd


async def test_fake_provider_fallback_when_credit_runs_out_reports_model_used(
    caplog: pytest.LogCaptureFixture,
) -> None:
    primary_cfg = ModelTargetConfig(
        provider="fake",
        deployment_type="remote",
        model_name="deepseek-chat",
        input_price_per_1m_tokens=0.14,
        output_price_per_1m_tokens=0.28,
    )
    fallback_cfg = ModelTargetConfig(
        provider="fake",
        deployment_type="remote",
        model_name="gpt-4o-mini",
        input_price_per_1m_tokens=0.15,
        output_price_per_1m_tokens=0.60,
    )
    chain_cfg = ModelRoleChainConfig(
        role="generation",
        primary=primary_cfg,
        fallbacks=(fallback_cfg,),
    )

    failing_primary = FakeGenerationProvider(
        primary_cfg,
        error_to_raise=ProviderCreditExhaustedError(
            "DeepSeek account out of credits Bearer sk-secret-primary",
            role="generation",
            provider="deepseek",
            model="deepseek-chat",
            error_code="CREDIT_EXHAUSTED",
            status_code=402,
        ),
    )
    healthy_fallback = FakeGenerationProvider(
        fallback_cfg,
        responder=lambda _req: "Reponse fiable avec [1].",
        tokens_in=1000,
        tokens_out=500,
    )

    client = FallbackGenerationClient(
        chain_cfg,
        (
            ProviderEntry(primary_cfg, failing_primary),
            ProviderEntry(fallback_cfg, healthy_fallback),
        ),
    )

    formatter = JsonLogFormatter()
    with (
        caplog.at_level(logging.INFO, logger="orvia_rag.model_providers"),
        bind_request_id("req-model-221-fb"),
    ):
        res = await client.generate(
            GenerationRequest(
                messages=[GenerationMessage(role="user", content="Secret prompt text test")]
            )
        )

    assert res.content == "Reponse fiable avec [1]."
    assert res.model_used == "gpt-4o-mini"
    assert res.provider_used == "fake"
    assert res.fallback_used is True
    assert res.attempt_count == 2
    assert res.to_metrics_status() == "fallback"
    assert res.attempts[0].status == "failed"
    assert res.attempts[0].error_code == "CREDIT_EXHAUSTED"
    assert "sk-secret-primary" not in (res.attempts[0].error_detail or "")
    assert res.attempts[1].status == "ok"
    assert res.attempts[1].model == "gpt-4o-mini"

    # 1000 * 0.15/1M + 500 * 0.60/1M = 0.00015 + 0.00030 = 0.00045
    assert res.usage.tokens_in == 1000
    assert res.usage.tokens_out == 500
    assert res.usage.total_tokens == 1500
    assert res.usage.cost_usd == pytest.approx(0.00045)

    json_logs = [json.loads(formatter.format(rec)) for rec in caplog.records]
    assert any(
        entry.get("request_id") == "req-model-221-fb"
        and entry.get("stage") == "model_provider_outcome"
        and entry.get("result") == "fallback"
        and entry.get("model_used") == "gpt-4o-mini"
        for entry in json_logs
    )


async def test_http_remote_and_self_hosted_providers_with_credit_timeout_and_fallback() -> None:
    calls: list[tuple[str, str]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append((request.method, str(request.url)))
        url = str(request.url)

        # Generation primary (DeepSeek -> 402 Insufficient Balance) -> Ollama local fallback.
        if url == "https://api.deepseek.com/v1/chat/completions":
            return httpx.Response(
                402,
                json={"error": {"message": "Insufficient Balance", "type": "insufficient_balance"}},
            )
        if url == "http://ollama.local:11434/api/chat":
            body = json.loads(request.content.decode())
            if body.get("format") == "json":
                rewrite_json = json.dumps(
                    {
                        "standalone_query": "Examen Algo 2026",
                        "search_queries": ["Examen Algo 2026", "bareme Algo"],
                        "detected_language": "fr",
                        "is_follow_up": True,
                    }
                )
                wrapped_rewrite = f"Voici le JSON :\n```json\n{rewrite_json}\n```\nMerci."
                return httpx.Response(
                    200,
                    json={
                        "message": {"content": wrapped_rewrite},
                        "prompt_eval_count": 40,
                        "eval_count": 25,
                    },
                )
            return httpx.Response(
                200,
                json={
                    "message": {"content": "Synthèse locale [1]."},
                    "prompt_eval_count": 120,
                    "eval_count": 30,
                    "done_reason": "stop",
                },
            )

        # Query rewriter primary OpenAI-compatible 429 quota exceeded -> self-hosted Ollama.
        if url == "https://api.openai.com/v1/chat/completions":
            return httpx.Response(
                429,
                json={
                    "error": {
                        "code": "insufficient_quota",
                        "message": "exceeded your current quota",
                    }
                },
            )

        # Embedding: primary remote OpenAI batching (batch_size=2 for 3 texts -> 2 HTTP calls).
        if url == "https://api.openai.com/v1/embeddings":
            body = json.loads(request.content.decode())
            inputs = body["input"]
            data = [
                {"index": idx, "embedding": [float(idx + 1), 0.0, 0.0, 1.0]}
                for idx in range(len(inputs))
            ]
            # Reverse order intentionally to verify index-sorting fidelity!
            return httpx.Response(
                200,
                json={"data": list(reversed(data)), "usage": {"prompt_tokens": 10 * len(inputs)}},
            )

        # Reranker: primary remote Cohere returns 503 -> self-hosted TEI succeeds with logit scores.
        if url == "https://api.cohere.com/v2/rerank":
            return httpx.Response(503, json={"message": "upstream overloaded"})
        if url == "http://tei-rerank.local:8082/rerank":
            return httpx.Response(
                200,
                json=[
                    {"index": 0, "score": -2.0},
                    {"index": 1, "score": 3.5},
                ],
            )
        if url == "http://tei-embed.local:8081/embed":
            return httpx.Response(200, json=[[3.0, 4.0]])
        if url == "http://ollama.local:11434/api/embed":
            return httpx.Response(200, json={"embeddings": [[1.0, 2.0]], "prompt_eval_count": 7})
        if url == "https://api.strict-auth.example/v1/chat/completions":
            return httpx.Response(401, json={"error": {"message": "invalid api key"}})

        raise AssertionError(f"Unexpected request URL: {url}")

    suite = ModelSuiteConfig(
        generation=ModelRoleChainConfig(
            role="generation",
            primary=ModelTargetConfig(
                provider="deepseek",
                deployment_type="remote",
                model_name="deepseek-chat",
                base_url="https://api.deepseek.com/v1",
                api_key=SecretStr("sk-deepseek-key"),
                input_price_per_1m_tokens=0.14,
                output_price_per_1m_tokens=0.28,
            ),
            fallbacks=(
                ModelTargetConfig(
                    provider="ollama",
                    deployment_type="self_hosted",
                    model_name="qwen2.5:14b",
                    base_url="http://ollama.local:11434",
                ),
            ),
        ),
        query_rewriter=ModelRoleChainConfig(
            role="query_rewriter",
            primary=ModelTargetConfig(
                provider="openai",
                deployment_type="remote",
                model_name="gpt-4o-mini",
                base_url="https://api.openai.com/v1",
                api_key=SecretStr("sk-openai-key"),
            ),
            fallbacks=(
                ModelTargetConfig(
                    provider="ollama",
                    deployment_type="self_hosted",
                    model_name="qwen2.5:7b",
                    base_url="http://ollama.local:11434",
                ),
            ),
        ),
        embedding=ModelRoleChainConfig(
            role="embedding",
            primary=ModelTargetConfig(
                provider="openai",
                deployment_type="remote",
                model_name="text-embedding-3-small",
                base_url="https://api.openai.com/v1",
                api_key=SecretStr("sk-openai-emb"),
                batch_size=2,
                input_price_per_1m_tokens=0.02,
            ),
        ),
        reranker=ModelRoleChainConfig(
            role="reranker",
            primary=ModelTargetConfig(
                provider="cohere",
                deployment_type="remote",
                model_name="rerank-v3.5",
                base_url="https://api.cohere.com",
                api_key=SecretStr("cohere-secret-key"),
                request_price_usd=0.002,
            ),
            fallbacks=(
                ModelTargetConfig(
                    provider="tei",
                    deployment_type="self_hosted",
                    model_name="BAAI/bge-reranker-v2-m3",
                    base_url="http://tei-rerank.local:8082",
                ),
            ),
        ),
    )

    transport = httpx.MockTransport(handler)
    async with httpx.AsyncClient(transport=transport) as client:
        router = build_model_router(suite, http_client=client)

        gen_res = await router.generation.generate(
            GenerationRequest(messages=[GenerationMessage(role="user", content="Résume [1]")])
        )
        assert gen_res.model_used == "qwen2.5:14b"
        assert gen_res.deployment_type == "self_hosted"
        assert gen_res.fallback_used is True
        assert gen_res.usage.tokens_in == 120
        assert gen_res.usage.tokens_out == 30
        assert gen_res.usage.cost_usd == 0.0

        rewrite_res = await router.query_rewriter.rewrite(
            QueryRewriteRequest(
                question="Et le bareme ?",
                history=(GenerationMessage(role="user", content="Examen Algo 2026"),),
            )
        )
        assert rewrite_res.model_used == "qwen2.5:7b"
        assert rewrite_res.fallback_used is True
        assert rewrite_res.standalone_query == "Examen Algo 2026"
        assert rewrite_res.search_queries == ("Examen Algo 2026", "bareme Algo")
        assert rewrite_res.detected_language == "fr"

        emb_res = await router.embedding.embed(
            EmbeddingRequest(texts=("Text 1", "Text 2", "Text 3"), input_type="passage")
        )
        assert emb_res.model_used == "text-embedding-3-small"
        assert emb_res.fallback_used is False
        assert len(emb_res.vectors) == 3
        assert emb_res.dimensions == 4
        assert emb_res.usage.tokens_in == 30
        # 30 tokens * $0.02 / 1M = 0.0000006 -> rounded 1e-8 = 6e-7
        assert emb_res.usage.cost_usd == pytest.approx(0.0000006)
        assert len([c for c in calls if c[1].endswith("/embeddings")]) == 2

        rerank_res = await router.reranker.rerank(
            RerankRequest(query="Algo", documents=("Bruit", "Exact Algo"), top_n=2)
        )
        assert rerank_res.model_used == "BAAI/bge-reranker-v2-m3"
        assert rerank_res.deployment_type == "self_hosted"
        assert rerank_res.fallback_used is True
        assert [item.index for item in rerank_res.results] == [1, 0]
        assert 0.0 < rerank_res.results[1].score < rerank_res.results[0].score < 1.0

        # Also validate self-hosted TEI & Ollama embedding adapters and auth no-fallback mode.
        tei_emb = await TeiEmbeddingProvider(
            ModelTargetConfig(
                provider="tei",
                deployment_type="self_hosted",
                model_name="BAAI/bge-m3",
                base_url="http://tei-embed.local:8081",
            ),
            client,
        ).embed(EmbeddingRequest(texts=("Bonjour",)))
        assert tei_emb.usage.usage_estimated is True
        assert tei_emb.vectors[0] == pytest.approx((0.6, 0.8))

        ollama_emb = await OllamaEmbeddingProvider(
            ModelTargetConfig(
                provider="ollama",
                deployment_type="self_hosted",
                model_name="nomic-embed-text",
                base_url="http://ollama.local:11434",
            ),
            client,
        ).embed(EmbeddingRequest(texts=("Salut",), normalize=False))
        assert ollama_emb.usage.tokens_in == 7
        assert ollama_emb.vectors[0] == (1.0, 2.0)

        strict_chain = create_default_provider_registry().build_generation_client(
            ModelRoleChainConfig(
                role="generation",
                primary=ModelTargetConfig(
                    provider="openai",
                    model_name="gpt-strict",
                    base_url="https://api.strict-auth.example/v1",
                    api_key=SecretStr("bad-key"),
                ),
                fallbacks=(
                    ModelTargetConfig(
                        provider="ollama",
                        deployment_type="self_hosted",
                        model_name="qwen2.5:14b",
                        base_url="http://ollama.local:11434",
                    ),
                ),
                fallback_on_auth_error=False,
            ),
            client,
        )
        with pytest.raises(AllProvidersFailedError) as exc_info:
            await strict_chain.generate(
                GenerationRequest(messages=[GenerationMessage(role="user", content="Ping")])
            )
        assert len(exc_info.value.attempts) == 1
        assert exc_info.value.attempts[0].error_code == "AUTH_FAILED"


async def test_registry_extensibility_and_all_providers_failed_error() -> None:
    # Unknown provider rejected eagerly at router construction.
    bad_suite = _fake_suite_config().model_copy(
        update={
            "generation": ModelRoleChainConfig(
                role="generation",
                primary=ModelTargetConfig(provider="unknown_vendor", model_name="x"),
            )
        }
    )
    with pytest.raises(ProviderConfigurationError, match="Unsupported provider 'unknown_vendor'"):
        build_model_router(bad_suite)

    # All providers fail raises AllProvidersFailedError summarizing attempts cleanly.
    t1 = ModelTargetConfig(provider="fake", model_name="m1")
    t2 = ModelTargetConfig(provider="fake", model_name="m2")
    chain_cfg = ModelRoleChainConfig(role="embedding", primary=t1, fallbacks=(t2,))
    client = FallbackEmbeddingClient(
        chain_cfg,
        (
            ProviderEntry(t1, FakeEmbeddingProvider(t1, error_to_raise=TimeoutError("t1"))),
            ProviderEntry(t2, FakeEmbeddingProvider(t2, error_to_raise=TimeoutError("t2"))),
        ),
    )
    with pytest.raises(AllProvidersFailedError, match="fake/m1:TimeoutError, fake/m2:TimeoutError"):
        await client.embed(EmbeddingRequest(texts=("hello",)))

    # Custom provider plugin registers cleanly via ModelProviderRegistry.
    registry = create_default_provider_registry()

    class CustomFakeRerank(FakeRerankerProvider):
        pass

    registry.register_reranker("custom_rerank", lambda tgt, _client, _fb: CustomFakeRerank(tgt))
    suite = _fake_suite_config().model_copy(
        update={
            "reranker": ModelRoleChainConfig(
                role="reranker",
                primary=ModelTargetConfig(provider="custom_rerank", model_name="custom-r1"),
            )
        }
    )
    async with build_model_router(suite, registry=registry) as router:
        res = await router.reranker.rerank(RerankRequest(query="hello", documents=("hello",)))
        assert res.provider_used == "custom_rerank"
        assert res.model_used == "custom-r1"


async def test_query_rewriter_and_reranker_fake_fallback_chains() -> None:
    rw1_cfg = ModelTargetConfig(provider="fake", model_name="rw-1")
    rw2_cfg = ModelTargetConfig(provider="fake", model_name="rw-2")
    rw_chain = FallbackQueryRewriterClient(
        ModelRoleChainConfig(role="query_rewriter", primary=rw1_cfg, fallbacks=(rw2_cfg,)),
        (
            ProviderEntry(
                rw1_cfg,
                FakeQueryRewriterProvider(
                    rw1_cfg,
                    error_to_raise=ProviderCreditExhaustedError(
                        "out of credit",
                        role="query_rewriter",
                        provider="fake",
                        model="rw-1",
                        error_code="CREDIT_EXHAUSTED",
                    ),
                ),
            ),
            ProviderEntry(rw2_cfg, FakeQueryRewriterProvider(rw2_cfg)),
        ),
    )
    rw_res = await rw_chain.rewrite(QueryRewriteRequest(question="What changed?"))
    assert rw_res.model_used == "rw-2"
    assert rw_res.fallback_used is True

    rr1_cfg = ModelTargetConfig(provider="fake", model_name="rr-1")
    rr2_cfg = ModelTargetConfig(provider="fake", model_name="rr-2", request_price_usd=0.001)
    rr_chain = FallbackRerankerClient(
        ModelRoleChainConfig(role="reranker", primary=rr1_cfg, fallbacks=(rr2_cfg,)),
        (
            ProviderEntry(rr1_cfg, FakeRerankerProvider(rr1_cfg, error_to_raise=OSError("down"))),
            ProviderEntry(rr2_cfg, FakeRerankerProvider(rr2_cfg)),
        ),
    )
    rr_res = await rr_chain.rerank(RerankRequest(query="notes", documents=("notes pdf",)))
    assert rr_res.model_used == "rr-2"
    assert rr_res.fallback_used is True
    assert rr_res.usage.cost_usd == pytest.approx(0.001)

    # Duplicate/malformed embedding indices raise ProviderUnavailableError rather than ValueError.
    def bad_emb_handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            json={
                "data": [
                    {"index": 0, "embedding": [1.0, 2.0]},
                    {"index": 0, "embedding": [3.0, 4.0]},
                ]
            },
        )

    bad_emb_client = httpx.AsyncClient(transport=httpx.MockTransport(bad_emb_handler))
    async with bad_emb_client:
        bad_emb_chain = create_default_provider_registry().build_embedding_client(
            ModelRoleChainConfig(
                role="embedding",
                primary=ModelTargetConfig(
                    provider="openai",
                    model_name="text-embedding-3-small",
                    base_url="https://api.openai.com/v1",
                    api_key=SecretStr("sk-emb-secret-123456"),
                ),
            ),
            bad_emb_client,
        )
        with pytest.raises(AllProvidersFailedError) as emb_exc:
            await bad_emb_chain.embed(EmbeddingRequest(texts=("one", "two")))
        assert emb_exc.value.attempts[0].error_code == "INVALID_EMBEDDING_SHAPE"
