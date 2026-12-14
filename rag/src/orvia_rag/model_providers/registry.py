"""Config-driven model provider registry and router across all 4 Orvia RAG roles (#221)."""

from __future__ import annotations

from collections.abc import Callable
from decimal import ROUND_HALF_UP, Decimal
from typing import TYPE_CHECKING, Any

import httpx

if TYPE_CHECKING:
    from orvia_rag.support.cache.store import CacheStore

from orvia_rag.model_providers.base import (
    EmbeddingProvider,
    GenerationProvider,
    ProviderEntry,
    QueryRewriterProvider,
    RerankerProvider,
    VisionProvider,
)
from orvia_rag.model_providers.config import (
    ModelRoleChainConfig,
    ModelSuiteConfig,
    ModelTargetConfig,
)
from orvia_rag.model_providers.embedding.providers import (
    FakeEmbeddingProvider,
    FallbackEmbeddingClient,
    OllamaEmbeddingProvider,
    OnnxBgeM3EmbeddingProvider,
    OpenAICompatibleEmbeddingProvider,
    TeiEmbeddingProvider,
)
from orvia_rag.model_providers.generation.deepseek import DeepSeekGenerationProvider
from orvia_rag.model_providers.generation.providers import (
    FakeGenerationProvider,
    FallbackGenerationClient,
    OllamaGenerationProvider,
    OpenAICompatibleGenerationProvider,
)
from orvia_rag.model_providers.query_rewriter.providers import (
    FakeQueryRewriterProvider,
    FallbackQueryRewriterClient,
    OllamaQueryRewriterProvider,
    OpenAICompatibleQueryRewriterProvider,
)
from orvia_rag.model_providers.reranker.providers import (
    FakeRerankerProvider,
    FallbackRerankerClient,
    OpenAICompatibleRerankerProvider,
    TeiRerankerProvider,
)
from orvia_rag.model_providers.types import (
    GenerationMessage,
    GenerationRequest,
    GenerationResult,
    ModelRole,
    ModelUsage,
    ProviderConfigurationError,
    ProviderResponseMeta,
)
from orvia_rag.model_providers.vision.providers import (
    FakeVisionProvider,
    FallbackVisionClient,
    OllamaVisionProvider,
    OpenAICompatibleVisionProvider,
)

type ProviderBuilder[P] = Callable[[ModelTargetConfig, httpx.AsyncClient, bool], P]

_OPENAI_COMPATIBLE_ALIASES: tuple[str, ...] = (
    "openai_compatible",
    "openai",
    "openrouter",
    "vllm",
)
_EMBEDDING_COMPATIBLE_ALIASES: tuple[str, ...] = (
    *_OPENAI_COMPATIBLE_ALIASES,
    "deepseek",
    "jina",
    "infinity",
)
_RERANK_COMPATIBLE_ALIASES: tuple[str, ...] = (
    *_OPENAI_COMPATIBLE_ALIASES,
    "deepseek",
    "jina",
    "cohere",
    "siliconflow",
    "infinity",
)


def aggregate_usage(*metas: ProviderResponseMeta) -> ModelUsage:
    """Sum token counts and exact USD cost across multiple role calls in one request."""
    tokens_in = sum(m.usage.tokens_in for m in metas)
    tokens_out = sum(m.usage.tokens_out for m in metas)
    total_cost = sum((Decimal(str(m.usage.cost_usd)) for m in metas), Decimal("0")).quantize(
        Decimal("0.00000001"), rounding=ROUND_HALF_UP
    )
    estimated = any(m.usage.usage_estimated for m in metas)
    return ModelUsage(
        tokens_in=tokens_in,
        tokens_out=tokens_out,
        total_tokens=tokens_in + tokens_out,
        cost_usd=float(total_cost),
        usage_estimated=estimated,
    )


class ModelProviderRegistry:
    """Extensible registry mapping (role, provider_name) -> concrete provider builder."""

    def __init__(self) -> None:
        self._generation: dict[str, ProviderBuilder[GenerationProvider]] = {}
        self._query_rewriter: dict[str, ProviderBuilder[QueryRewriterProvider]] = {}
        self._embedding: dict[str, ProviderBuilder[EmbeddingProvider]] = {}
        self._reranker: dict[str, ProviderBuilder[RerankerProvider]] = {}
        self._vision: dict[str, ProviderBuilder[VisionProvider]] = {}

    def register_generation(self, name: str, builder: ProviderBuilder[GenerationProvider]) -> None:
        self._generation[name.strip().lower()] = builder

    def register_query_rewriter(
        self, name: str, builder: ProviderBuilder[QueryRewriterProvider]
    ) -> None:
        self._query_rewriter[name.strip().lower()] = builder

    def register_embedding(self, name: str, builder: ProviderBuilder[EmbeddingProvider]) -> None:
        self._embedding[name.strip().lower()] = builder

    def register_reranker(self, name: str, builder: ProviderBuilder[RerankerProvider]) -> None:
        self._reranker[name.strip().lower()] = builder

    def register_vision(self, name: str, builder: ProviderBuilder[VisionProvider]) -> None:
        self._vision[name.strip().lower()] = builder

    def _build_entries[P](
        self,
        *,
        role: ModelRole,
        chain_config: ModelRoleChainConfig,
        registry: dict[str, ProviderBuilder[P]],
        http_client: httpx.AsyncClient,
    ) -> tuple[ProviderEntry[P], ...]:
        entries: list[ProviderEntry[P]] = []
        for target in chain_config.chain:
            builder = registry.get(target.provider)
            if builder is None:
                supported = ", ".join(sorted(registry.keys()))
                raise ProviderConfigurationError(
                    f"Unsupported provider '{target.provider}' for role '{role}' "
                    f"(supported: {supported})"
                )
            provider = builder(target, http_client, chain_config.fallback_on_auth_error)
            entries.append(ProviderEntry(target=target, provider=provider))
        return tuple(entries)

    def build_generation_client(
        self, chain_config: ModelRoleChainConfig, http_client: httpx.AsyncClient
    ) -> FallbackGenerationClient:
        entries = self._build_entries(
            role="generation",
            chain_config=chain_config,
            registry=self._generation,
            http_client=http_client,
        )
        return FallbackGenerationClient(chain_config, entries)

    def build_query_rewriter_client(
        self, chain_config: ModelRoleChainConfig, http_client: httpx.AsyncClient
    ) -> FallbackQueryRewriterClient:
        entries = self._build_entries(
            role="query_rewriter",
            chain_config=chain_config,
            registry=self._query_rewriter,
            http_client=http_client,
        )
        return FallbackQueryRewriterClient(chain_config, entries)

    def build_embedding_client(
        self,
        chain_config: ModelRoleChainConfig,
        http_client: httpx.AsyncClient,
        *,
        embedding_cache: CacheStore | None = None,
        embedding_cache_ttl_seconds: int | None = None,
    ) -> FallbackEmbeddingClient:
        entries = self._build_entries(
            role="embedding",
            chain_config=chain_config,
            registry=self._embedding,
            http_client=http_client,
        )
        if embedding_cache is not None:
            from orvia_rag.support.cache.embedding_cache import CachedEmbeddingProvider

            entries = tuple(
                ProviderEntry(
                    target=entry.target,
                    provider=CachedEmbeddingProvider(
                        entry.provider,
                        cache=embedding_cache,
                        ttl_seconds=embedding_cache_ttl_seconds,
                    ),
                )
                for entry in entries
            )
        return FallbackEmbeddingClient(chain_config, entries)

    def build_reranker_client(
        self, chain_config: ModelRoleChainConfig, http_client: httpx.AsyncClient
    ) -> FallbackRerankerClient:
        entries = self._build_entries(
            role="reranker",
            chain_config=chain_config,
            registry=self._reranker,
            http_client=http_client,
        )
        return FallbackRerankerClient(chain_config, entries)

    def build_vision_client(
        self, chain_config: ModelRoleChainConfig, http_client: httpx.AsyncClient
    ) -> FallbackVisionClient:
        entries = self._build_entries(
            role="vision",
            chain_config=chain_config,
            registry=self._vision,
            http_client=http_client,
        )
        return FallbackVisionClient(chain_config, entries)


def create_default_provider_registry() -> ModelProviderRegistry:
    """Create the default registry wired with remote API, self-hosted, and fake providers."""
    registry = ModelProviderRegistry()

    for alias in _OPENAI_COMPATIBLE_ALIASES:
        registry.register_generation(
            alias,
            lambda tgt, client, fb: OpenAICompatibleGenerationProvider(
                tgt, client, fallback_on_auth_error=fb
            ),
        )
        registry.register_query_rewriter(
            alias,
            lambda tgt, client, fb: OpenAICompatibleQueryRewriterProvider(
                tgt, client, fallback_on_auth_error=fb
            ),
        )

    registry.register_generation(
        "deepseek",
        lambda tgt, client, fb: DeepSeekGenerationProvider(tgt, client, fallback_on_auth_error=fb),
    )
    registry.register_generation(
        "ollama",
        lambda tgt, client, fb: OllamaGenerationProvider(tgt, client, fallback_on_auth_error=fb),
    )
    registry.register_generation("fake", lambda tgt, _client, _fb: FakeGenerationProvider(tgt))

    registry.register_query_rewriter(
        "deepseek",
        lambda tgt, client, fb: OpenAICompatibleQueryRewriterProvider(
            tgt, client, fallback_on_auth_error=fb
        ),
    )
    registry.register_query_rewriter(
        "ollama",
        lambda tgt, client, fb: OllamaQueryRewriterProvider(tgt, client, fallback_on_auth_error=fb),
    )
    registry.register_query_rewriter(
        "fake", lambda tgt, _client, _fb: FakeQueryRewriterProvider(tgt)
    )

    for alias in _EMBEDDING_COMPATIBLE_ALIASES:
        registry.register_embedding(
            alias,
            lambda tgt, client, fb: OpenAICompatibleEmbeddingProvider(
                tgt, client, fallback_on_auth_error=fb
            ),
        )
    registry.register_embedding(
        "ollama",
        lambda tgt, client, fb: OllamaEmbeddingProvider(tgt, client, fallback_on_auth_error=fb),
    )
    registry.register_embedding(
        "tei",
        lambda tgt, client, fb: TeiEmbeddingProvider(tgt, client, fallback_on_auth_error=fb),
    )
    registry.register_embedding(
        "bge_m3_onnx",
        lambda tgt, _client, _fb: OnnxBgeM3EmbeddingProvider(tgt),
    )
    registry.register_embedding(
        "local_onnx",
        lambda tgt, _client, _fb: OnnxBgeM3EmbeddingProvider(tgt),
    )
    registry.register_embedding("fake", lambda tgt, _client, _fb: FakeEmbeddingProvider(tgt))

    for alias in _RERANK_COMPATIBLE_ALIASES:
        registry.register_reranker(
            alias,
            lambda tgt, client, fb: OpenAICompatibleRerankerProvider(
                tgt, client, fallback_on_auth_error=fb
            ),
        )
    registry.register_reranker(
        "tei",
        lambda tgt, client, fb: TeiRerankerProvider(tgt, client, fallback_on_auth_error=fb),
    )
    registry.register_reranker("fake", lambda tgt, _client, _fb: FakeRerankerProvider(tgt))

    for alias in _OPENAI_COMPATIBLE_ALIASES:
        registry.register_vision(
            alias,
            lambda tgt, client, fb: OpenAICompatibleVisionProvider(
                tgt, client, fallback_on_auth_error=fb
            ),
        )
    registry.register_vision(
        "ollama",
        lambda tgt, client, fb: OllamaVisionProvider(tgt, client, fallback_on_auth_error=fb),
    )
    registry.register_vision("fake", lambda tgt, _client, _fb: FakeVisionProvider(tgt))

    return registry


class ModelRouter:
    """Unified entry point holding configured fallback-enabled clients for all 4 RAG model roles."""

    def __init__(
        self,
        *,
        suite_config: ModelSuiteConfig,
        generation: FallbackGenerationClient,
        query_rewriter: FallbackQueryRewriterClient,
        embedding: FallbackEmbeddingClient,
        reranker: FallbackRerankerClient,
        vision: FallbackVisionClient | None = None,
        summarizer: FallbackGenerationClient | None = None,
        owned_client: httpx.AsyncClient | None = None,
        default_temperature: float = 0.1,
        default_max_tokens: int = 1024,
    ) -> None:
        self.suite_config = suite_config
        self.generation = generation
        self.query_rewriter = query_rewriter
        self.embedding = embedding
        self.reranker = reranker
        self.vision = vision
        self.summarizer = summarizer
        self._owned_client = owned_client
        self.default_temperature = default_temperature
        self.default_max_tokens = default_max_tokens

    async def generate_answer(
        self,
        messages: list[GenerationMessage],
        *,
        temperature: float | None = None,
        max_tokens: int | None = None,
        stop: tuple[str, ...] = (),
        json_mode: bool = False,
    ) -> GenerationResult:
        """Invoke generation model using configured temperature and max_tokens defaults."""
        request = GenerationRequest(
            messages=messages,
            temperature=self.default_temperature if temperature is None else temperature,
            max_tokens=self.default_max_tokens if max_tokens is None else max_tokens,
            stop=stop,
            json_mode=json_mode,
        )
        return await self.generation.generate(request)

    async def aclose(self) -> None:
        """Close the internal AsyncClient if owned by this router."""
        if self._owned_client is not None:
            await self._owned_client.aclose()

    async def __aenter__(self) -> ModelRouter:
        return self

    async def __aexit__(self, *_exc: Any) -> None:
        await self.aclose()


def build_model_router(
    suite_config: ModelSuiteConfig,
    *,
    registry: ModelProviderRegistry | None = None,
    http_client: httpx.AsyncClient | None = None,
    default_temperature: float = 0.1,
    default_max_tokens: int = 1024,
    embedding_cache_store: CacheStore | None = None,
    embedding_cache_ttl_seconds: int | None = None,
) -> ModelRouter:
    """Instantiate all 4 model role fallback clients from configuration."""
    resolved_registry = registry or create_default_provider_registry()
    owned_client = httpx.AsyncClient() if http_client is None else None
    client = http_client if http_client is not None else owned_client
    assert client is not None

    summarizer: FallbackGenerationClient | None = None
    try:
        summarizer = resolved_registry.build_generation_client(
            suite_config.query_rewriter.model_copy(update={"role": "generation"}),
            client,
        )
    except ProviderConfigurationError:
        summarizer = None

    return ModelRouter(
        suite_config=suite_config,
        generation=resolved_registry.build_generation_client(suite_config.generation, client),
        query_rewriter=resolved_registry.build_query_rewriter_client(
            suite_config.query_rewriter, client
        ),
        embedding=resolved_registry.build_embedding_client(
            suite_config.embedding,
            client,
            embedding_cache=embedding_cache_store,
            embedding_cache_ttl_seconds=embedding_cache_ttl_seconds,
        ),
        reranker=resolved_registry.build_reranker_client(suite_config.reranker, client),
        vision=(
            resolved_registry.build_vision_client(suite_config.vision, client)
            if suite_config.vision is not None
            else None
        ),
        summarizer=summarizer,
        owned_client=owned_client,
        default_temperature=default_temperature,
        default_max_tokens=default_max_tokens,
    )
