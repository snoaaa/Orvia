"""Tests for namespaced cache abstraction, embedding cache, zero-PII keys, and metrics (#261)."""

from __future__ import annotations

import json
import logging
from typing import Any

import pytest
from fastapi.testclient import TestClient
from pydantic import SecretStr
from redis.exceptions import ConnectionError as RedisConnectionError

from orvia_rag.core.config import RagSettings
from orvia_rag.main import create_app
from orvia_rag.model_providers.config import (
    ModelRoleChainConfig,
    ModelSuiteConfig,
    ModelTargetConfig,
)
from orvia_rag.model_providers.embedding.providers import FakeEmbeddingProvider
from orvia_rag.model_providers.registry import build_model_router
from orvia_rag.model_providers.types import EmbeddingRequest
from orvia_rag.support.cache import (
    CachedEmbeddingProvider,
    CacheRegistry,
    InMemoryCacheStore,
    RedisCacheStore,
    build_embedding_cache_key,
    build_namespaced_cache_key,
)
from orvia_rag.support.observability import JsonLogFormatter


def _embedding_target(
    *,
    provider: str = "fake",
    model_name: str = "bge-m3",
) -> ModelTargetConfig:
    return ModelTargetConfig(
        provider=provider,
        model_name=model_name,
        deployment_type="self_hosted",
        timeout_seconds=5.0,
    )


async def test_inmemory_cache_namespace_ttl_expiry_and_eviction() -> None:
    clock = [100.0]
    registry = CacheRegistry()
    store = InMemoryCacheStore(
        key_prefix="orvia:test",
        namespace="emb:v1",
        default_ttl_seconds=30,
        max_entries=2,
        registry=registry,
        clock_fn=lambda: clock[0],
    )

    k1 = store.build_key("a")
    k2 = store.build_key("b")
    k3 = store.build_key("c")
    assert await store.set_many({k1: "[1.0]", k2: "[2.0]"}) == 2
    assert await store.get(k1) == "[1.0]"

    # Adding k3 evicts oldest entry k1 when max_entries=2.
    await store.set(k3, "[3.0]")
    assert await store.get(k1) is None

    # Advance past TTL -> k2 and k3 expire automatically.
    clock[0] += 31.0
    assert await store.get(k2) is None
    assert await store.get(k3) is None

    snap = store.metrics.snapshot()
    assert snap.hits == 1
    assert snap.misses == 3
    assert snap.requests == 4
    assert snap.hit_rate == 0.25
    assert snap.writes == 3
    assert snap.evictions >= 2


def test_cache_keys_are_length_prefixed_hashed_and_contain_zero_pii() -> None:
    k_split_a = build_namespaced_cache_key("orvia:rag:cache", "emb:v1", "ab", "c")
    k_split_b = build_namespaced_cache_key("orvia:rag:cache", "emb:v1", "a", "bc")
    assert k_split_a != k_split_b

    store = InMemoryCacheStore(key_prefix="orvia:rag:cache", namespace="emb:v1")
    sensitive_text = (
        "Alice Dupont (alice.dupont@ecole-orvia.fr) asked about Tuition Fee Invoice #2026-991"
    )
    key = build_embedding_cache_key(
        store,
        provider="openai",
        model_name="text-embedding-3-large",
        input_type="query",
        normalize=True,
        text=sensitive_text,
    )
    assert key.startswith("orvia:rag:cache:emb:v1:")
    digest = key.removeprefix("orvia:rag:cache:emb:v1:")
    assert len(digest) == 64
    for forbidden in ("alice", "dupont", "ecole-orvia", "tuition", "invoice", "2026-991"):
        assert forbidden not in key.lower()

    # Changing model, provider, input_type, or normalize invalidates into distinct key.
    other_model_key = build_embedding_cache_key(
        store,
        provider="openai",
        model_name="bge-m3",
        input_type="query",
        normalize=True,
        text=sensitive_text,
    )
    other_type_key = build_embedding_cache_key(
        store,
        provider="openai",
        model_name="text-embedding-3-large",
        input_type="passage",
        normalize=True,
        text=sensitive_text,
    )
    dim_512_key = build_embedding_cache_key(
        store,
        provider="openai",
        model_name="text-embedding-3-large",
        input_type="query",
        normalize=True,
        text=sensitive_text,
        extra_params={"dimensions": 512},
    )
    dim_1024_key = build_embedding_cache_key(
        store,
        provider="openai",
        model_name="text-embedding-3-large",
        input_type="query",
        normalize=True,
        text=sensitive_text,
        extra_params={"dimensions": 1024},
    )
    assert len({key, other_model_key, other_type_key, dim_512_key, dim_1024_key}) == 5


async def test_cached_embedding_provider_partial_hits_and_single_embed_for_repeats(
    caplog: pytest.LogCaptureFixture,
) -> None:
    registry = CacheRegistry()
    cache = InMemoryCacheStore(namespace="emb:v1", registry=registry)
    fake = FakeEmbeddingProvider(_embedding_target(), dimensions=6)
    cached = CachedEmbeddingProvider(fake, cache=cache)

    # First call: batch contains intra-batch duplicate ("Marie Curie <marie@orvia.edu>").
    first = await cached.embed(
        EmbeddingRequest(
            texts=(
                "Marie Curie <marie@orvia.edu>",
                "Calendrier des examens S1",
                "Marie Curie <marie@orvia.edu>",
            )
        )
    )
    assert len(fake.calls) == 1
    # Intra-batch duplicate embedded strictly once!
    assert fake.calls[0].texts == (
        "Marie Curie <marie@orvia.edu>",
        "Calendrier des examens S1",
    )
    assert len(first.vectors) == 3
    assert first.vectors[0] == first.vectors[2]
    assert first.dimensions == 6

    # Check stored cache keys NEVER contain user name or email or question text.
    for stored_key in cache.live_keys():
        lowered = stored_key.lower()
        assert "marie" not in lowered
        assert "orvia.edu" not in lowered
        assert "calendrier" not in lowered

    # Second call: 1 hit ("Calendrier des examens S1") + 1 miss ("Guide stage PFE").
    with caplog.at_level(logging.INFO, logger="orvia_rag"):
        second = await cached.embed(
            EmbeddingRequest(
                texts=("Calendrier des examens S1", "Guide stage PFE"),
            )
        )
    assert len(fake.calls) == 2
    assert fake.calls[1].texts == ("Guide stage PFE",)
    assert second.vectors[0] == first.vectors[1]

    # Third call: 100% cache hit -> ZERO calls to upstream provider, zero cost/tokens spent.
    third = await cached.embed(
        EmbeddingRequest(
            texts=("Guide stage PFE", "Calendrier des examens S1"),
        )
    )
    assert len(fake.calls) == 2
    assert third.vectors[0] == second.vectors[1]
    assert third.vectors[1] == first.vectors[1]
    assert third.usage.tokens_in == 0
    assert third.usage.cost_usd == 0.0

    # Metrics: (2 misses) + (1 hit, 1 miss) + (2 hits) => 3 hits / 6 lookups = 0.5.
    snap = cached.metrics_snapshot()
    assert snap.hits == 3
    assert snap.misses == 3
    assert snap.requests == 6
    assert snap.hit_rate == 0.5

    formatter = JsonLogFormatter()
    cache_logs = [
        json.loads(formatter.format(rec))
        for rec in caplog.records
        if getattr(rec, "stage", None) == "embedding_cache"
    ]
    assert cache_logs
    assert "Calendrier des examens" not in json.dumps(cache_logs)


async def test_redis_cache_store_pipeline_and_outage_degradation() -> None:
    class _FakePipeline:
        def __init__(self, store_dict: dict[str, str], fail: bool) -> None:
            self._store = store_dict
            self._fail = fail
            self._ops: list[tuple[str, str]] = []

        async def __aenter__(self) -> _FakePipeline:
            return self

        async def __aexit__(self, *_exc: object) -> None:
            return None

        def set(self, key: str, value: str, *, ex: int) -> None:
            del ex
            self._ops.append((key, value))

        async def execute(self) -> list[bool]:
            if self._fail:
                raise RedisConnectionError("redis down")
            for k, v in self._ops:
                self._store[k] = v
            return [True] * len(self._ops)

    class _FakeRedis:
        def __init__(self) -> None:
            self.data: dict[str, str] = {}
            self.fail = False

        async def mget(self, keys: list[str]) -> list[str | None]:
            if self.fail:
                raise RedisConnectionError("redis down")
            return [self.data.get(k) for k in keys]

        def pipeline(self, *, transaction: bool = False) -> _FakePipeline:
            del transaction
            return _FakePipeline(self.data, self.fail)

        async def delete(self, key: str) -> int:
            return 1 if self.data.pop(key, None) is not None else 0

        async def aclose(self) -> None:
            return None

    fake_redis = _FakeRedis()
    registry = CacheRegistry()
    redis_store = RedisCacheStore(
        redis_client=fake_redis,  # type: ignore[arg-type]
        key_prefix="orvia:rag:cache",
        namespace="emb:v1",
        default_ttl_seconds=120,
        registry=registry,
    )
    fake_provider = FakeEmbeddingProvider(_embedding_target(), dimensions=4)
    cached = CachedEmbeddingProvider(fake_provider, cache=redis_store)

    # Corrupted cached entry falls back to live embedding cleanly and overwrites it.
    bad_key = build_embedding_cache_key(
        redis_store,
        provider="fake",
        model_name="bge-m3",
        input_type="passage",
        normalize=True,
        text="corrupt-case",
    )
    fake_redis.data[bad_key] = "not-json"
    res = await cached.embed(EmbeddingRequest(texts=("corrupt-case",)))
    assert len(res.vectors[0]) == 4
    assert len(fake_provider.calls) == 1
    assert json.loads(fake_redis.data[bad_key]) == list(res.vectors[0])

    # Redis outage degrades gracefully without raising errors.
    fake_redis.fail = True
    outage_res = await cached.embed(EmbeddingRequest(texts=("corrupt-case", "new-during-outage")))
    assert len(outage_res.vectors) == 2
    assert len(fake_provider.calls) == 2
    assert redis_store.metrics.snapshot().errors >= 2


async def test_model_router_wiring_and_metrics_endpoints() -> None:
    registry = CacheRegistry()
    mem_cache = InMemoryCacheStore(namespace="emb:v1", registry=registry)
    suite = ModelSuiteConfig(
        generation=ModelRoleChainConfig(
            role="generation",
            primary=_embedding_target(provider="fake", model_name="fake-gen"),
        ),
        query_rewriter=ModelRoleChainConfig(
            role="query_rewriter",
            primary=_embedding_target(provider="fake", model_name="fake-qr"),
        ),
        embedding=ModelRoleChainConfig(
            role="embedding",
            primary=_embedding_target(provider="fake", model_name="fake-embed"),
        ),
        reranker=ModelRoleChainConfig(
            role="reranker",
            primary=_embedding_target(provider="fake", model_name="fake-rerank"),
        ),
    )
    # Build ModelRouter with embedding cache attached cleanly.
    router = build_model_router(suite, embedding_cache_store=mem_cache)
    try:
        res1 = await router.embedding.embed(EmbeddingRequest(texts=("Repeat me",)))
        res2 = await router.embedding.embed(EmbeddingRequest(texts=("Repeat me",)))
        assert res1.vectors == res2.vectors
        assert res2.usage.tokens_in == 0
    finally:
        await router.aclose()

    settings = RagSettings(
        service_tokens=[SecretStr("test-rag-token")],
        cache_enabled=True,
        cache_embedding_namespace="emb:v1",
    )
    app = create_app(
        settings=settings,
        probes=[],
        cache_registry=registry,
        embedding_cache_store=mem_cache,
    )
    with TestClient(app) as client:
        unauth = client.get("/internal/v1/metrics")
        assert unauth.status_code == 401

        headers = {
            "Authorization": "Bearer test-rag-token",
            "X-Request-Id": "req-metrics-261",
        }
        metrics_res = client.get("/internal/v1/metrics", headers=headers)
        assert metrics_res.status_code == 200
        body: dict[str, Any] = metrics_res.json()
        assert body["request_id"] == "req-metrics-261"
        assert body["cache_enabled"] is True
        assert body["caches"]["emb:v1"]["hits"] == 1
        assert body["caches"]["emb:v1"]["misses"] == 1
        assert body["caches"]["emb:v1"]["hit_rate"] == 0.5

        prom_res = client.get("/internal/v1/metrics/prometheus", headers=headers)
        assert prom_res.status_code == 200
        assert 'orvia_rag_cache_hit_rate{namespace="emb:v1"} 0.5' in prom_res.text
