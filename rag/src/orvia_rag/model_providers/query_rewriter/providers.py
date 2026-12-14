"""Query Rewriter model role providers adapted from RAGFlow query rewriting (#221, #240)."""

from __future__ import annotations

import json
import re
from collections.abc import Callable, Sequence

import httpx

from orvia_rag.model_providers.base import (
    GenerationProvider,
    ProviderEntry,
    QueryRewriterProvider,
    build_initial_meta,
    build_usage,
    execute_with_fallback,
)
from orvia_rag.model_providers.config import ModelRoleChainConfig, ModelTargetConfig
from orvia_rag.model_providers.generation.providers import (
    OllamaGenerationProvider,
    OpenAICompatibleGenerationProvider,
)
from orvia_rag.model_providers.types import (
    GenerationMessage,
    GenerationRequest,
    LanguageCode,
    ProviderUnavailableError,
    QueryRewriteRequest,
    QueryRewriteResult,
    estimate_tokens,
)

_FENCE_RE = re.compile(r"^```(?:json)?\s*|\s*```$", re.IGNORECASE)

_REWRITE_SYSTEM_PROMPT = (
    "You are a bilingual (French/English) RAG query rewriting assistant. "
    "Rewrite follow-up user questions into a clear standalone retrieval query preserving exact "
    "domain terms, document titles, course codes, and acronyms. "
    "Never invent or extrapolate numbered or lettered variant names (for example, do not turn "
    "'Cycle A' + 'next cycle' into 'Cycle B', and do not attach Route 1's name when the user "
    "asks about a 'second route'); keep the open descriptor ('next cycle', 'second route') "
    "alongside the shared domain topic. "
    "Always write standalone_query and search_queries in the user's language "
    "(matching Preferred language or the Current question). "
    "Return ONLY valid JSON with keys: "
    '"standalone_query" (string), '
    '"search_queries" (non-empty array of 1..5 concise retrieval queries), '
    '"detected_language" ("fr" or "en"), '
    '"is_follow_up" (boolean).'
)


def build_rewrite_generation_request(request: QueryRewriteRequest) -> GenerationRequest:
    """Construct a structured RAGFlow-style query rewrite prompt."""
    summary_lines = [
        f"{msg.role.upper()}: {msg.content}" for msg in request.history if msg.role == "system"
    ]
    turn_lines = [
        f"{msg.role.upper()}: {msg.content}" for msg in request.history if msg.role != "system"
    ]
    history_lines = [*summary_lines, *turn_lines[-20:]]
    parts: list[str] = []
    if history_lines:
        parts.append("Conversation history:\n" + "\n".join(history_lines))
    if request.preferred_language:
        parts.append(f"Preferred language: {request.preferred_language}")
    parts.append(f"Max expanded search queries: {request.max_expanded_queries}")
    parts.append(f"Current question: {request.question}")

    return GenerationRequest(
        messages=[
            GenerationMessage(role="system", content=_REWRITE_SYSTEM_PROMPT),
            GenerationMessage(role="user", content="\n\n".join(parts)),
        ],
        temperature=0.0,
        max_tokens=512,
        json_mode=True,
    )


def _extract_json_object(raw_content: str) -> str:
    cleaned = _FENCE_RE.sub("", raw_content.strip()).strip()
    if cleaned.startswith("{") and cleaned.endswith("}"):
        return cleaned
    start = cleaned.find("{")
    end = cleaned.rfind("}")
    if start != -1 and end > start:
        return cleaned[start : end + 1]
    return cleaned


def parse_rewrite_json(
    raw_content: str,
    *,
    request: QueryRewriteRequest,
    target: ModelTargetConfig,
) -> tuple[str, tuple[str, ...], LanguageCode, bool]:
    """Parse JSON output produced by a generation backend into validated rewrite fields."""
    cleaned = _extract_json_object(raw_content)
    try:
        loaded = json.loads(cleaned)
    except json.JSONDecodeError as exc:
        raise ProviderUnavailableError(
            f"{target.provider}/{target.model_name} returned non-JSON rewrite payload",
            role="query_rewriter",
            provider=target.provider,
            model=target.model_name,
            error_code="INVALID_REWRITE_JSON",
        ) from exc

    if not isinstance(loaded, dict):
        raise ProviderUnavailableError(
            f"{target.provider}/{target.model_name} rewrite payload must be a JSON object",
            role="query_rewriter",
            provider=target.provider,
            model=target.model_name,
            error_code="INVALID_REWRITE_SHAPE",
        )

    standalone = loaded.get("standalone_query")
    if not isinstance(standalone, str) or not standalone.strip():
        standalone = request.question
    standalone = standalone.strip()

    raw_queries = loaded.get("search_queries")
    queries: list[str] = []
    if isinstance(raw_queries, list):
        for item in raw_queries:
            if isinstance(item, str) and item.strip() and item.strip() not in queries:
                queries.append(item.strip())
    if standalone not in queries:
        queries.insert(0, standalone)
    queries = queries[: request.max_expanded_queries]

    lang_raw = loaded.get("detected_language")
    detected_language: LanguageCode = (
        "en"
        if lang_raw == "en"
        else ("fr" if lang_raw == "fr" else request.preferred_language or "fr")
    )
    is_follow_up = bool(loaded.get("is_follow_up", bool(request.history)))
    return standalone, tuple(queries), detected_language, is_follow_up


class _GenerationBackedQueryRewriter:
    """Shared QueryRewriter implementation delegating to a role-tagged GenerationProvider."""

    def __init__(self, target: ModelTargetConfig, backend: GenerationProvider) -> None:
        self.target = target
        self._backend = backend

    async def rewrite(self, request: QueryRewriteRequest) -> QueryRewriteResult:
        gen_req = build_rewrite_generation_request(request)
        try:
            gen_res = await self._backend.generate(gen_req)
        except Exception as exc:
            if hasattr(exc, "role"):
                exc.role = "query_rewriter"
            raise

        standalone, search_queries, detected_lang, is_follow_up = parse_rewrite_json(
            gen_res.content, request=request, target=self.target
        )
        base_meta = build_initial_meta("query_rewriter", self.target, gen_res.usage)
        return QueryRewriteResult(
            **base_meta.model_dump(),
            standalone_query=standalone,
            search_queries=search_queries,
            detected_language=detected_lang,
            is_follow_up=is_follow_up,
        )


class OpenAICompatibleQueryRewriterProvider(_GenerationBackedQueryRewriter):
    """Remote OpenAI/DeepSeek/OpenRouter or self-hosted vLLM query rewriter."""

    def __init__(
        self,
        target: ModelTargetConfig,
        http_client: httpx.AsyncClient,
        *,
        fallback_on_auth_error: bool = True,
    ) -> None:
        backend = OpenAICompatibleGenerationProvider(
            target, http_client, fallback_on_auth_error=fallback_on_auth_error
        )
        super().__init__(target, backend)


class OllamaQueryRewriterProvider(_GenerationBackedQueryRewriter):
    """Self-hosted Ollama /api/chat query rewriter."""

    def __init__(
        self,
        target: ModelTargetConfig,
        http_client: httpx.AsyncClient,
        *,
        fallback_on_auth_error: bool = True,
    ) -> None:
        backend = OllamaGenerationProvider(
            target, http_client, fallback_on_auth_error=fallback_on_auth_error
        )
        super().__init__(target, backend)


class FakeQueryRewriterProvider:
    """Deterministic fake query rewriter for tests and fallback verification."""

    def __init__(
        self,
        target: ModelTargetConfig,
        *,
        rewriter: Callable[[QueryRewriteRequest], tuple[str, tuple[str, ...]]] | None = None,
        error_to_raise: Exception | None = None,
    ) -> None:
        self.target = target
        self._rewriter = rewriter
        self._error_to_raise = error_to_raise
        self.calls: list[QueryRewriteRequest] = []

    async def rewrite(self, request: QueryRewriteRequest) -> QueryRewriteResult:
        self.calls.append(request)
        if self._error_to_raise is not None:
            raise self._error_to_raise

        if self._rewriter is not None:
            standalone, expanded = self._rewriter(request)
        else:
            prefix = f"{request.history[-1].content} -> " if request.history else ""
            standalone = f"{prefix}{request.question}".strip()
            expanded = (standalone, request.question)[: request.max_expanded_queries]

        t_in = estimate_tokens(request.question) + sum(
            estimate_tokens(m.content) for m in request.history
        )
        t_out = sum(estimate_tokens(q) for q in expanded)
        usage = build_usage(
            target=self.target, tokens_in=t_in, tokens_out=t_out, usage_estimated=False
        )
        base_meta = build_initial_meta("query_rewriter", self.target, usage)
        return QueryRewriteResult(
            **base_meta.model_dump(),
            standalone_query=standalone,
            search_queries=expanded,
            detected_language=request.preferred_language or "fr",
            is_follow_up=bool(request.history),
        )


class FallbackQueryRewriterClient:
    """Executes query rewriting across a configured primary + fallback chain."""

    def __init__(
        self,
        chain_config: ModelRoleChainConfig,
        entries: Sequence[ProviderEntry[QueryRewriterProvider]],
    ) -> None:
        self.chain_config = chain_config
        self._entries = tuple(entries)

    async def rewrite(self, request: QueryRewriteRequest) -> QueryRewriteResult:
        """Rewrite query with automatic fallback, provenance, and cost/token accounting."""
        return await execute_with_fallback(
            role="query_rewriter",
            chain_config=self.chain_config,
            entries=self._entries,
            invoke=lambda provider: provider.rewrite(request),
        )
