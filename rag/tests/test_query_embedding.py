"""Tests for query embedding (dense+sparse), caching, and index-model mismatch guard (#243)."""

from __future__ import annotations

import json
import logging

import httpx
import pytest

from orvia_rag.core import RagSettings
from orvia_rag.model_providers.base import ProviderEntry
from orvia_rag.model_providers.config import ModelRoleChainConfig, ModelTargetConfig
from orvia_rag.model_providers.embedding.providers import (
    FakeEmbeddingProvider,
    FallbackEmbeddingClient,
    TeiEmbeddingProvider,
)
from orvia_rag.query_pipeline.query_embedding import (
    QueryEmbeddingMismatchError,
    QueryEmbeddingService,
)
from orvia_rag.query_pipeline.query_preprocessor import QueryExpander
from orvia_rag.query_pipeline.request_receiver import ResolvedCollection
from orvia_rag.support.cache import CacheRegistry, InMemoryCacheStore
from orvia_rag.support.observability import JsonLogFormatter, bind_request_id


def _make_collection(
    *,
    model: str = "BAAI/bge-m3",
    version: str = "v1",
    dimension: int = 16,
) -> ResolvedCollection:
    return ResolvedCollection(
        collection_name="orvia_chunks_v1",
        collection_names=("orvia_chunks_v1",),
        config_version="v1",
        embedding_model=model,
        embedding_model_version=version,
        embedding_dimension=dimension,
        resolved_from="active_config",
    )


@pytest.mark.asyncio
async def test_repeated_query_embedded_once_via_cache_with_dense_and_sparse() -> None:
    target = ModelTargetConfig(
        provider="fake",
        deployment_type="self_hosted",
        model_name="BAAI/bge-m3",
        extra_params={"dimensions": 16, "supports_sparse": True},
    )
    fake_provider = FakeEmbeddingProvider(target)
    client = FallbackEmbeddingClient(
        ModelRoleChainConfig(role="embedding", primary=target),
        entries=[ProviderEntry(target=target, provider=fake_provider)],
    )
    registry = CacheRegistry()
    cache = InMemoryCacheStore(namespace="emb:v1", registry=registry)
    svc = QueryEmbeddingService(
        client,
        model_version="v1",
        sparse_enabled=True,
        expected_dimension=16,
        cache_store=cache,
    )
    col = _make_collection(model="BAAI/bge-m3", version="v1", dimension=16)

    emb_logger = logging.getLogger("orvia_rag.query.embedding")
    records: list[logging.LogRecord] = []

    class _Capture(logging.Handler):
        def emit(self, record: logging.LogRecord) -> None:
            records.append(record)

    handler = _Capture()
    emb_logger.addHandler(handler)
    try:
        with bind_request_id("req-qemb-243"):
            first = await svc.embed_query("Quel est le code SEC-2026-01 ?", collection=col)
            second = await svc.embed_query("Quel est le code SEC-2026-01 ?", collection=col)
    finally:
        emb_logger.removeHandler(handler)

    assert len(fake_provider.calls) == 1
    assert first.cache_hit is False
    assert second.cache_hit is True
    assert first.dense_vector == second.dense_vector
    assert first.sparse_vector == second.sparse_vector
    assert len(first.dense_vector) == 16
    assert first.sparse_vector is not None
    assert len(first.sparse_vector.indices) > 0
    assert first.sparse_source == "model"

    formatter = JsonLogFormatter()
    for rec in records:
        line = formatter.format(rec)
        assert "SEC-2026-01" not in line
        parsed = json.loads(line)
        assert parsed["request_id"] == "req-qemb-243"


@pytest.mark.asyncio
async def test_refuses_model_version_and_dimension_mismatches() -> None:
    target = ModelTargetConfig(
        provider="fake",
        deployment_type="self_hosted",
        model_name="Snowflake/snowflake-arctic-embed-m-v2.0",
        extra_params={"dimensions": 16, "supports_sparse": False},
    )
    fake_provider = FakeEmbeddingProvider(target)
    client = FallbackEmbeddingClient(
        ModelRoleChainConfig(role="embedding", primary=target),
        entries=[ProviderEntry(target=target, provider=fake_provider)],
    )
    svc = QueryEmbeddingService(client, model_version="v1", expected_dimension=16)

    # 1) Model name mismatch -> refused before calling provider.
    wrong_model_col = _make_collection(model="BAAI/bge-m3", version="v1", dimension=16)
    with pytest.raises(QueryEmbeddingMismatchError) as exc_model:
        await svc.embed_query("test", collection=wrong_model_col)
    assert exc_model.value.details[0].code == "embedding_model_mismatch"
    assert fake_provider.calls == []

    # 2) Model version mismatch -> refused before calling provider.
    wrong_ver_col = _make_collection(
        model="Snowflake/snowflake-arctic-embed-m-v2.0",
        version="v2",
        dimension=16,
    )
    with pytest.raises(QueryEmbeddingMismatchError) as exc_ver:
        await svc.embed_query("test", collection=wrong_ver_col)
    assert exc_ver.value.details[0].code == "embedding_model_version_mismatch"
    assert fake_provider.calls == []

    # 3) Dimension mismatch -> refused after response dimension check.
    wrong_dim_col = _make_collection(
        model="Snowflake/snowflake-arctic-embed-m-v2.0",
        version="v1",
        dimension=1024,
    )
    with pytest.raises(QueryEmbeddingMismatchError) as exc_dim:
        await svc.embed_query("test", collection=wrong_dim_col)
    assert exc_dim.value.details[0].code == "embedding_dimension_mismatch"

    # 4) Fallback to a differently named model -> refused post-embed.
    failing_primary = ModelTargetConfig(
        provider="fake",
        deployment_type="self_hosted",
        model_name="BAAI/bge-m3",
        extra_params={"dimensions": 16},
    )
    fallback_target = ModelTargetConfig(
        provider="fake",
        deployment_type="self_hosted",
        model_name="other-model",
        extra_params={"dimensions": 16},
    )
    fb_client = FallbackEmbeddingClient(
        ModelRoleChainConfig(
            role="embedding",
            primary=failing_primary,
            fallbacks=(fallback_target,),
        ),
        entries=[
            ProviderEntry(
                target=failing_primary,
                provider=FakeEmbeddingProvider(
                    failing_primary,
                    error_to_raise=RuntimeError("boom"),
                ),
            ),
            ProviderEntry(
                target=fallback_target,
                provider=FakeEmbeddingProvider(fallback_target),
            ),
        ],
    )
    fb_svc = QueryEmbeddingService(fb_client, model_version="v1", expected_dimension=16)
    with pytest.raises(QueryEmbeddingMismatchError) as exc_fb:
        await fb_svc.embed_query(
            "test",
            collection=_make_collection(model="BAAI/bge-m3", version="v1", dimension=16),
        )
    assert exc_fb.value.details[0].code == "embedding_model_mismatch"


@pytest.mark.asyncio
async def test_tei_dense_sparse_and_weighted_expansion_blending() -> None:
    def _handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content.decode("utf-8"))
        inputs = body["inputs"]
        if request.url.path == "/embed_sparse":
            return httpx.Response(
                200,
                json=[[{"index": 100 + i, "value": 1.2 + i}] for i in range(len(inputs))],
            )
        return httpx.Response(
            200,
            json=[[1.0 if j == i else 0.0 for j in range(4)] for i in range(len(inputs))],
        )

    target = ModelTargetConfig(
        provider="tei",
        deployment_type="self_hosted",
        model_name="BAAI/bge-m3",
        base_url="http://bge-m3-embedder:8081",
        extra_params={"sparse_endpoint_path": "/embed_sparse"},
    )
    async with httpx.AsyncClient(transport=httpx.MockTransport(_handler)) as http_client:
        tei = TeiEmbeddingProvider(target, http_client)
        client = FallbackEmbeddingClient(
            ModelRoleChainConfig(role="embedding", primary=target),
            entries=[ProviderEntry(target=target, provider=tei)],
        )
        settings = RagSettings(_env_file=None, app_env="test", default_embedding_dimension=4)
        svc = QueryEmbeddingService.from_settings(settings, embedding_client=client)
        expander = QueryExpander(enabled=True, mode="rules", original_weight=1.0, term_weight=0.35)
        expansion = await expander.expand("Quel est le tarif ?", language="fr")

        col = _make_collection(model="BAAI/bge-m3", version="v1", dimension=4)
        vec = await svc.embed_query("Quel est le tarif ?", collection=col, expansion=expansion)

    assert vec.sparse_source == "model"
    assert vec.dense_vector[0] > vec.dense_vector[1]
    assert vec.sparse_vector is not None
    # Original sparse index 100 (1.2 * 1.0) outweighs expansion index 101 (2.2 * 0.35 = 0.77).
    weights = dict(zip(vec.sparse_vector.indices, vec.sparse_vector.values, strict=True))
    assert weights[100] > weights[101]
