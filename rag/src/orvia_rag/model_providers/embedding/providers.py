"""Embedding model role providers: OpenAI-compatible (OpenAI/Jina/vLLM), Ollama, TEI, Fake."""

from __future__ import annotations

import asyncio
import hashlib
import math
import os
import re
import struct
import unicodedata
import zipfile
from collections import Counter
from collections.abc import Iterator, Sequence
from pathlib import Path
from typing import Any

import httpx

from orvia_rag.model_providers.base import (
    EmbeddingProvider,
    ProviderEntry,
    build_initial_meta,
    build_usage,
    execute_with_fallback,
)
from orvia_rag.model_providers.config import ModelRoleChainConfig, ModelTargetConfig
from orvia_rag.model_providers.http_helpers import build_auth_headers, post_json, post_json_any
from orvia_rag.model_providers.types import (
    EmbeddingRequest,
    EmbeddingResult,
    ProviderConfigurationError,
    ProviderUnavailableError,
    estimate_tokens,
)


def _iter_batches[T](items: Sequence[T], batch_size: int) -> Iterator[Sequence[T]]:
    for start in range(0, len(items), batch_size):
        yield items[start : start + batch_size]


_SPARSE_CODE_RE = re.compile(r"\b[A-Za-z0-9]+(?:[-_/][A-Za-z0-9]+)+\b")
_SPARSE_NUMBER_RE = re.compile(r"\b\d+(?:[.,]\d+)?\b")
_SPARSE_TOKEN_RE = re.compile(r"[^\W_]{2,}", re.UNICODE)

_FR_STOPWORDS: frozenset[str] = frozenset(
    {
        "alors",
        "au",
        "aucun",
        "aussi",
        "autre",
        "aux",
        "avec",
        "avoir",
        "car",
        "ce",
        "cela",
        "ces",
        "cet",
        "cette",
        "ceux",
        "chaque",
        "chez",
        "comme",
        "comment",
        "dans",
        "de",
        "des",
        "donc",
        "du",
        "elle",
        "elles",
        "en",
        "encore",
        "entre",
        "est",
        "et",
        "etre",
        "eu",
        "fait",
        "il",
        "ils",
        "je",
        "la",
        "le",
        "les",
        "leur",
        "leurs",
        "lui",
        "ma",
        "mais",
        "me",
        "mes",
        "moi",
        "mon",
        "ne",
        "nos",
        "notre",
        "nous",
        "on",
        "ou",
        "par",
        "pas",
        "pour",
        "quand",
        "que",
        "quel",
        "quelle",
        "quelles",
        "quels",
        "qui",
        "quoi",
        "sa",
        "sans",
        "se",
        "ses",
        "si",
        "son",
        "sont",
        "sous",
        "sur",
        "ta",
        "te",
        "tes",
        "toi",
        "ton",
        "tous",
        "tout",
        "toute",
        "toutes",
        "tu",
        "un",
        "une",
        "vos",
        "votre",
        "vous",
    }
)

_EN_STOPWORDS: frozenset[str] = frozenset(
    {
        "about",
        "after",
        "all",
        "also",
        "an",
        "and",
        "any",
        "are",
        "as",
        "at",
        "be",
        "because",
        "been",
        "before",
        "being",
        "between",
        "both",
        "but",
        "by",
        "can",
        "could",
        "did",
        "do",
        "does",
        "doing",
        "done",
        "during",
        "each",
        "for",
        "from",
        "further",
        "had",
        "has",
        "have",
        "having",
        "he",
        "her",
        "here",
        "hers",
        "him",
        "his",
        "how",
        "if",
        "in",
        "into",
        "is",
        "it",
        "its",
        "just",
        "may",
        "more",
        "most",
        "must",
        "no",
        "nor",
        "not",
        "now",
        "of",
        "on",
        "once",
        "only",
        "or",
        "other",
        "our",
        "ours",
        "out",
        "over",
        "own",
        "same",
        "she",
        "should",
        "so",
        "some",
        "such",
        "than",
        "that",
        "the",
        "their",
        "theirs",
        "them",
        "then",
        "there",
        "these",
        "they",
        "this",
        "those",
        "through",
        "to",
        "too",
        "under",
        "until",
        "up",
        "very",
        "was",
        "we",
        "were",
        "what",
        "when",
        "where",
        "which",
        "while",
        "who",
        "whom",
        "why",
        "will",
        "with",
        "would",
        "you",
        "your",
        "yours",
    }
)


def _fold_accents(text: str) -> str:
    decomposed = unicodedata.normalize("NFKD", text)
    return "".join(ch for ch in decomposed if not unicodedata.combining(ch))


def _light_stem_token(token: str, language: str) -> str:
    """Apply conservative FR/EN suffix normalization without corrupting short roots."""
    if any(ch.isdigit() for ch in token) or len(token) < 5:
        return token

    lang = language.strip().lower()
    if lang in {"fr", "auto"}:
        if token.endswith(("ements", "ations")) and len(token) >= 8:
            return token[:-5]
        if token.endswith(("ement", "ation")) and len(token) >= 7:
            return token[:-4]
        if token.endswith(("euses", "ieres")) and len(token) >= 7:
            return token[:-2]
        if token.endswith("aux") and len(token) >= 6:
            return f"{token[:-3]}al"
        if token.endswith(("ies", "es", "s", "x")) and len(token) >= 5:
            if token.endswith("ies") and len(token) >= 6:
                return f"{token[:-3]}ie" if lang == "fr" else f"{token[:-3]}y"
            if token.endswith("s") and not token.endswith(("ss", "us", "is")):
                return token[:-1]
            if token.endswith("x") and lang == "fr":
                return token[:-1]

    if lang in {"en", "auto"}:
        if token.endswith("ments") and len(token) >= 7:
            return token[:-5]
        if token.endswith("ment") and len(token) >= 6:
            return token[:-4]
        if token.endswith("ings") and len(token) >= 7:
            return token[:-4]
        if token.endswith("ing") and len(token) >= 6:
            return token[:-3]
        if token.endswith("ies") and len(token) >= 6:
            return f"{token[:-3]}y"
        if token.endswith("ied") and len(token) >= 6:
            return f"{token[:-3]}y"
        if token.endswith("ed") and len(token) >= 5 and not token.endswith("eed"):
            return token[:-2]
        if (
            token.endswith("es")
            and len(token) >= 5
            and (token[-3] in "sxzho" or token.endswith(("ches", "shes")))
        ):
            return token[:-2]
        if token.endswith("s") and len(token) >= 5 and not token.endswith(("ss", "us", "is")):
            return token[:-1]

    return token


def analyze_bilingual_sparse_terms(
    text: str,
    *,
    language: str = "auto",
) -> dict[str, float]:
    """Extract accent-folded, stemmed FR/EN terms with boosted exact codes & numbers (#245)."""
    folded = _fold_accents(text).lower()
    lang = language.strip().lower() or "auto"
    stopwords = (
        _FR_STOPWORDS
        if lang == "fr"
        else (_EN_STOPWORDS if lang == "en" else (_FR_STOPWORDS | _EN_STOPWORDS))
    )

    term_scores: dict[str, float] = {}

    # 1. Preserve exact hyphen/slash/underscore codes (e.g. PUMP-402, SEC-2026-01) with boost.
    for match in _SPARSE_CODE_RE.finditer(folded):
        code = match.group(0)
        if any(ch.isdigit() for ch in code):
            term_scores[code] = max(term_scores.get(code, 0.0), 1.75)
        else:
            term_scores[code] = max(term_scores.get(code, 0.0), 1.35)

    # 2. Preserve standalone numbers (e.g. 4200, 72, 10.0) with moderate boost.
    for match in _SPARSE_NUMBER_RE.finditer(folded):
        num_tok = match.group(0).replace(",", ".")
        term_scores[num_tok] = max(term_scores.get(num_tok, 0.0), 1.25)

    # 3. Extract regular tokens, fold accents, remove stopwords, stem, and apply sublinear TF.
    raw_tokens = _SPARSE_TOKEN_RE.findall(folded)
    content_tokens = [tok for tok in raw_tokens if tok not in stopwords]
    if not content_tokens:
        content_tokens = raw_tokens

    stemmed_counts: Counter[str] = Counter()
    for tok in content_tokens:
        stemmed = _light_stem_token(tok, lang)
        if stemmed:
            stemmed_counts[stemmed] += 1

    for tok, freq in stemmed_counts.items():
        tf_weight = round(1.0 + math.log1p(freq - 1), 6) if freq > 1 else 1.0
        if tf_weight > term_scores.get(tok, 0.0):
            term_scores[tok] = tf_weight

    return term_scores


# Document chunks need their full vocabulary in the lexical index: a ~512-token chunk holds
# 150-250 distinct stems, and truncating ties by hash id drops terms at random.
DOCUMENT_SPARSE_MAX_TERMS = 2048


def compute_lexical_sparse_weights(
    text: str,
    *,
    max_terms: int = 128,
    language: str = "auto",
) -> dict[int, float]:
    """Compute accent-folded FR/EN stemmed sparse weights for Qdrant (#232, #245)."""
    term_scores = analyze_bilingual_sparse_terms(text, language=language)
    if not term_scores:
        return {}
    weights_by_id: dict[int, float] = {}
    for tok, weight in term_scores.items():
        idx = int.from_bytes(hashlib.blake2b(tok.encode("utf-8"), digest_size=4).digest(), "big")
        # Map into [1, 2_000_000_000] positive 31-bit integer bucket compatible with Qdrant.
        sparse_id = (idx % 1_999_999_999) + 1
        prev = weights_by_id.get(sparse_id, 0.0)
        if weight > prev:
            weights_by_id[sparse_id] = weight

    if len(weights_by_id) > max_terms:
        top_items = sorted(weights_by_id.items(), key=lambda kv: (-kv[1], kv[0]))[:max_terms]
        return dict(top_items)
    return dict(sorted(weights_by_id.items()))


def resolve_onnx_execution_providers(device: str = "cpu") -> list[str]:
    """Select ONNX Runtime execution providers cleanly for 'cpu', 'cuda', or 'auto' (#232)."""
    cleaned = device.strip().lower()
    if cleaned not in {"auto", "cpu", "cuda"}:
        raise ValueError(f"Unsupported embedding device '{device}'; expected auto, cpu, or cuda")
    if cleaned == "cpu":
        return ["CPUExecutionProvider"]
    try:
        import onnxruntime as ort  # type: ignore[import-untyped]

        available = list(ort.get_available_providers())
    except ImportError:
        return ["CPUExecutionProvider"]

    if "CUDAExecutionProvider" in available:
        return ["CUDAExecutionProvider", "CPUExecutionProvider"]
    return ["CPUExecutionProvider"]


def _normalize_vector(
    raw: Sequence[float],
    *,
    normalize: bool,
    target: ModelTargetConfig,
) -> tuple[float, ...]:
    floats = [float(v) for v in raw]
    if not floats or any(not math.isfinite(v) for v in floats):
        raise ProviderUnavailableError(
            f"{target.provider}/{target.model_name} returned empty or non-finite vector",
            role="embedding",
            provider=target.provider,
            model=target.model_name,
            error_code="INVALID_EMBEDDING_VECTOR",
        )
    if not normalize:
        return tuple(floats)
    norm = math.sqrt(sum(v * v for v in floats))
    if norm == 0.0:
        return tuple(floats)
    return tuple(v / norm for v in floats)


def _validate_consistent_dimensions(
    vectors: list[tuple[float, ...]],
    *,
    target: ModelTargetConfig,
) -> int:
    dims = {len(vec) for vec in vectors}
    if len(dims) != 1:
        raise ProviderUnavailableError(
            f"{target.provider}/{target.model_name} inconsistent vector dims: {sorted(dims)}",
            role="embedding",
            provider=target.provider,
            model=target.model_name,
            error_code="INCONSISTENT_DIMENSIONS",
        )
    return next(iter(dims))


class OpenAICompatibleEmbeddingProvider:
    """Remote OpenAI/Jina/OpenRouter or self-hosted vLLM/Infinity /embeddings adapter."""

    def __init__(
        self,
        target: ModelTargetConfig,
        http_client: httpx.AsyncClient,
        *,
        fallback_on_auth_error: bool = True,
    ) -> None:
        if not target.base_url:
            raise ProviderConfigurationError(
                f"{target.provider}/{target.model_name} requires base_url"
            )
        self.target = target
        self._client = http_client
        self._fallback_on_auth_error = fallback_on_auth_error

    async def embed(self, request: EmbeddingRequest) -> EmbeddingResult:
        headers = build_auth_headers(self.target, role="embedding", require_api_key=True)
        endpoint_path = str(self.target.extra_params.get("endpoint_path", "/embeddings"))
        url = f"{self.target.base_url}{endpoint_path}"

        vectors: list[tuple[float, ...]] = []
        total_tokens_in = 0
        estimated = False

        for batch in _iter_batches(request.texts, self.target.batch_size):
            payload: dict[str, Any] = {
                **{k: v for k, v in self.target.extra_params.items() if k != "endpoint_path"},
                "model": self.target.model_name,
                "input": list(batch),
            }
            data = await post_json(
                self._client,
                url=url,
                payload=payload,
                target=self.target,
                role="embedding",
                headers=headers,
                fallback_on_auth_error=self._fallback_on_auth_error,
            )
            items = data.get("data")
            if not isinstance(items, list) or len(items) != len(batch):
                raise ProviderUnavailableError(
                    f"{self.target.provider}/{self.target.model_name} embedding count mismatch",
                    role="embedding",
                    provider=self.target.provider,
                    model=self.target.model_name,
                    error_code="EMBEDDING_COUNT_MISMATCH",
                )
            dict_items = [item for item in items if isinstance(item, dict)]
            if len(dict_items) != len(batch) or any(
                not isinstance(item.get("index"), int) or isinstance(item.get("index"), bool)
                for item in dict_items
            ):
                raise ProviderUnavailableError(
                    f"{self.target.provider}/{self.target.model_name} malformed embedding items",
                    role="embedding",
                    provider=self.target.provider,
                    model=self.target.model_name,
                    error_code="INVALID_EMBEDDING_SHAPE",
                )
            ordered = sorted(dict_items, key=lambda item: int(item["index"]))
            if [int(item["index"]) for item in ordered] != list(range(len(batch))):
                raise ProviderUnavailableError(
                    f"{self.target.provider}/{self.target.model_name} duplicate/missing indices",
                    role="embedding",
                    provider=self.target.provider,
                    model=self.target.model_name,
                    error_code="INVALID_EMBEDDING_SHAPE",
                )
            for item in ordered:
                raw_vec = item.get("embedding")
                if not isinstance(raw_vec, list):
                    raise ProviderUnavailableError(
                        f"{self.target.provider}/{self.target.model_name} missing embedding array",
                        role="embedding",
                        provider=self.target.provider,
                        model=self.target.model_name,
                        error_code="INVALID_EMBEDDING_SHAPE",
                    )
                vectors.append(
                    _normalize_vector(raw_vec, normalize=request.normalize, target=self.target)
                )

            raw_usage = data.get("usage")
            if isinstance(raw_usage, dict) and isinstance(raw_usage.get("prompt_tokens"), int):
                total_tokens_in += max(0, int(raw_usage["prompt_tokens"]))
            else:
                estimated = True
                total_tokens_in += sum(estimate_tokens(txt) for txt in batch)

        dimensions = _validate_consistent_dimensions(vectors, target=self.target)
        usage = build_usage(
            target=self.target,
            tokens_in=total_tokens_in,
            tokens_out=0,
            usage_estimated=estimated,
        )
        base_meta = build_initial_meta("embedding", self.target, usage)
        return EmbeddingResult(
            **base_meta.model_dump(),
            vectors=tuple(vectors),
            dimensions=dimensions,
        )


class OllamaEmbeddingProvider:
    """Self-hosted Ollama /api/embed batch embedding adapter."""

    def __init__(
        self,
        target: ModelTargetConfig,
        http_client: httpx.AsyncClient,
        *,
        fallback_on_auth_error: bool = True,
    ) -> None:
        if not target.base_url:
            raise ProviderConfigurationError(f"ollama/{target.model_name} requires base_url")
        self.target = target
        self._client = http_client
        self._fallback_on_auth_error = fallback_on_auth_error

    async def embed(self, request: EmbeddingRequest) -> EmbeddingResult:
        headers = build_auth_headers(self.target, role="embedding", require_api_key=False)
        endpoint_path = str(self.target.extra_params.get("endpoint_path", "/api/embed"))
        url = f"{self.target.base_url}{endpoint_path}"
        vectors: list[tuple[float, ...]] = []
        total_tokens_in = 0
        estimated = False

        for batch in _iter_batches(request.texts, self.target.batch_size):
            payload: dict[str, Any] = {
                **{k: v for k, v in self.target.extra_params.items() if k != "endpoint_path"},
                "model": self.target.model_name,
                "input": list(batch),
            }
            data = await post_json(
                self._client,
                url=url,
                payload=payload,
                target=self.target,
                role="embedding",
                headers=headers,
                fallback_on_auth_error=self._fallback_on_auth_error,
            )
            raw_vectors = data.get("embeddings")
            if not isinstance(raw_vectors, list) or len(raw_vectors) != len(batch):
                raise ProviderUnavailableError(
                    f"ollama/{self.target.model_name} returned mismatched embedding count",
                    role="embedding",
                    provider=self.target.provider,
                    model=self.target.model_name,
                    error_code="EMBEDDING_COUNT_MISMATCH",
                )
            for raw_vec in raw_vectors:
                if not isinstance(raw_vec, list):
                    raise ProviderUnavailableError(
                        f"ollama/{self.target.model_name} returned non-list vector",
                        role="embedding",
                        provider=self.target.provider,
                        model=self.target.model_name,
                        error_code="INVALID_EMBEDDING_SHAPE",
                    )
                vectors.append(
                    _normalize_vector(raw_vec, normalize=request.normalize, target=self.target)
                )

            raw_count = data.get("prompt_eval_count")
            if isinstance(raw_count, int):
                total_tokens_in += max(0, raw_count)
            else:
                estimated = True
                total_tokens_in += sum(estimate_tokens(txt) for txt in batch)

        dimensions = _validate_consistent_dimensions(vectors, target=self.target)
        usage = build_usage(
            target=self.target,
            tokens_in=total_tokens_in,
            tokens_out=0,
            usage_estimated=estimated,
        )
        base_meta = build_initial_meta("embedding", self.target, usage)
        return EmbeddingResult(
            **base_meta.model_dump(),
            vectors=tuple(vectors),
            dimensions=dimensions,
        )


class TeiEmbeddingProvider:
    """Self-hosted HuggingFace Text Embeddings Inference (TEI) /embed adapter."""

    def __init__(
        self,
        target: ModelTargetConfig,
        http_client: httpx.AsyncClient,
        *,
        fallback_on_auth_error: bool = True,
    ) -> None:
        if not target.base_url:
            raise ProviderConfigurationError(f"tei/{target.model_name} requires base_url")
        self.target = target
        self._client = http_client
        self._fallback_on_auth_error = fallback_on_auth_error

    async def embed(self, request: EmbeddingRequest) -> EmbeddingResult:
        headers = build_auth_headers(self.target, role="embedding", require_api_key=False)
        endpoint_path = str(self.target.extra_params.get("endpoint_path", "/embed"))
        url = f"{self.target.base_url}{endpoint_path}"
        vectors: list[tuple[float, ...]] = []
        sparse_rows: list[dict[int, float]] | None = (
            [] if self.target.extra_params.get("sparse_endpoint_path") else None
        )
        total_tokens_in = 0
        sparse_ep = self.target.extra_params.get("sparse_endpoint_path")

        for batch in _iter_batches(request.texts, self.target.batch_size):
            payload: dict[str, Any] = {
                **{
                    k: v
                    for k, v in self.target.extra_params.items()
                    if k not in {"endpoint_path", "sparse_endpoint_path"}
                },
                "inputs": list(batch),
                "normalize": request.normalize,
            }
            data = await post_json_any(
                self._client,
                url=url,
                payload=payload,
                target=self.target,
                role="embedding",
                headers=headers,
                fallback_on_auth_error=self._fallback_on_auth_error,
            )
            if not isinstance(data, list) or len(data) != len(batch):
                raise ProviderUnavailableError(
                    f"tei/{self.target.model_name} returned unexpected /embed payload",
                    role="embedding",
                    provider=self.target.provider,
                    model=self.target.model_name,
                    error_code="EMBEDDING_COUNT_MISMATCH",
                )
            for raw_vec in data:
                if not isinstance(raw_vec, list):
                    raise ProviderUnavailableError(
                        f"tei/{self.target.model_name} returned non-list vector",
                        role="embedding",
                        provider=self.target.provider,
                        model=self.target.model_name,
                        error_code="INVALID_EMBEDDING_SHAPE",
                    )
                vectors.append(
                    _normalize_vector(raw_vec, normalize=request.normalize, target=self.target)
                )

            if sparse_rows is not None and sparse_ep:
                sparse_url = f"{self.target.base_url}{sparse_ep}"
                sparse_data = await post_json_any(
                    self._client,
                    url=sparse_url,
                    payload={"inputs": list(batch)},
                    target=self.target,
                    role="embedding",
                    headers=headers,
                    fallback_on_auth_error=self._fallback_on_auth_error,
                )
                if not isinstance(sparse_data, list) or len(sparse_data) != len(batch):
                    raise ProviderUnavailableError(
                        f"tei/{self.target.model_name} returned unexpected sparse payload",
                        role="embedding",
                        provider=self.target.provider,
                        model=self.target.model_name,
                        error_code="EMBEDDING_COUNT_MISMATCH",
                    )
                for row_items in sparse_data:
                    weights: dict[int, float] = {}
                    if isinstance(row_items, list):
                        for entry in row_items:
                            if (
                                isinstance(entry, dict)
                                and isinstance(entry.get("index"), int)
                                and isinstance(entry.get("value"), (int, float))
                                and float(entry["value"]) > 0.0
                            ):
                                weights[int(entry["index"])] = round(float(entry["value"]), 6)
                    sparse_rows.append(weights)

            total_tokens_in += sum(estimate_tokens(txt) for txt in batch)

        dimensions = _validate_consistent_dimensions(vectors, target=self.target)
        usage = build_usage(
            target=self.target,
            tokens_in=total_tokens_in,
            tokens_out=0,
            usage_estimated=True,
        )
        base_meta = build_initial_meta("embedding", self.target, usage)
        return EmbeddingResult(
            **base_meta.model_dump(),
            vectors=tuple(vectors),
            dimensions=dimensions,
            sparse_vectors=tuple(sparse_rows) if sparse_rows is not None else None,
        )


def _load_sparse_linear(pt_path: Path) -> tuple[list[float], float]:
    with zipfile.ZipFile(pt_path, "r") as zf:
        raw_weight = zf.read("sparse_linear/data/0")
        raw_bias = zf.read("sparse_linear/data/1")
    if len(raw_weight) != 2048:
        raise ValueError(f"Expected 2048 bytes in sparse_linear/data/0, got {len(raw_weight)}")
    weights = list(struct.unpack("<1024e", raw_weight))
    bias_val = float(struct.unpack("<e", raw_bias[:2])[0])
    return weights, bias_val


class OnnxBgeM3EmbeddingProvider:
    """Self-hosted in-process BGE-M3 ONNX dense+sparse embedder with CPU/GPU device selection."""

    def __init__(self, target: ModelTargetConfig) -> None:
        self.target = target
        self._device = str(target.extra_params.get("device", "cpu"))
        self._session: Any = None
        self._tokenizer: Any = None
        self._input_names: set[str] = set()
        self._special_ids: set[int] = set()
        self._sparse_weights: tuple[Any, float] | None = None

    def _ensure_loaded(self) -> None:
        if self._session is not None:
            return
        try:
            import numpy as np
            import onnxruntime as ort
            from tokenizers import Tokenizer  # type: ignore[import-not-found]
        except ImportError as exc:
            raise ProviderConfigurationError(
                f"Local ONNX BGE-M3 provider requires onnxruntime and tokenizers: {exc}"
            ) from exc

        model_path_raw = str(self.target.extra_params.get("model_path", "")).strip()
        tok_path_raw = str(self.target.extra_params.get("tokenizer_path", "")).strip()
        sparse_raw = str(self.target.extra_params.get("sparse_linear_path", "")).strip()

        if not model_path_raw or not Path(model_path_raw).is_file():
            raise ProviderConfigurationError(
                "bge_m3_onnx target requires extra_params.model_path pointing to an ONNX file"
            )
        if not tok_path_raw or not Path(tok_path_raw).is_file():
            raise ProviderConfigurationError(
                "bge_m3_onnx target requires extra_params.tokenizer_path pointing to tokenizer.json"
            )

        tok = Tokenizer.from_file(tok_path_raw)
        max_len = int(self.target.extra_params.get("max_length", 512))
        tok.enable_truncation(max_length=max_len)
        pad_id = tok.token_to_id("<pad>") or tok.token_to_id("[PAD]") or 0
        tok.enable_padding(pad_id=pad_id)

        opts = ort.SessionOptions()
        opts.intra_op_num_threads = max(1, min(os.cpu_count() or 2, 4))
        opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
        providers = resolve_onnx_execution_providers(self._device)
        sess = ort.InferenceSession(model_path_raw, sess_options=opts, providers=providers)

        self._tokenizer = tok
        self._session = sess
        self._input_names = {inp.name for inp in sess.get_inputs()}
        self._special_ids = {
            int(tid)
            for t in ("<s>", "</s>", "<pad>", "<unk>", "[CLS]", "[SEP]", "[PAD]", "[UNK]")
            if (tid := tok.token_to_id(t)) is not None
        }
        if sparse_raw and Path(sparse_raw).is_file():
            w_list, b_val = _load_sparse_linear(Path(sparse_raw))
            self._sparse_weights = (np.asarray(w_list, dtype=np.float32), b_val)

    def _run_sync(self, request: EmbeddingRequest) -> EmbeddingResult:
        import numpy as np

        self._ensure_loaded()
        vectors: list[tuple[float, ...]] = []
        sparse_rows: list[dict[int, float]] | None = (
            [] if self._sparse_weights is not None else None
        )
        tokens_in = 0

        for batch in _iter_batches(request.texts, self.target.batch_size):
            encodings = self._tokenizer.encode_batch(list(batch))
            input_ids = np.asarray([e.ids for e in encodings], dtype=np.int64)
            attention_mask = np.asarray([e.attention_mask for e in encodings], dtype=np.int64)
            tokens_in += int(np.sum(attention_mask))

            feeds: dict[str, Any] = {
                "input_ids": input_ids,
                "attention_mask": attention_mask,
            }
            if "token_type_ids" in self._input_names:
                feeds["token_type_ids"] = np.zeros_like(input_ids, dtype=np.int64)

            outputs = self._session.run(None, feeds)
            last_hidden = np.asarray(outputs[0], dtype=np.float32)
            pooled = last_hidden[:, 0, :]
            for row in pooled:
                vectors.append(
                    _normalize_vector(row.tolist(), normalize=request.normalize, target=self.target)
                )

            if self._sparse_weights is not None and sparse_rows is not None:
                sw, sb = self._sparse_weights
                scores = np.maximum(0.0, last_hidden @ sw + sb)
                for row_i in range(len(batch)):
                    tok_map: dict[int, float] = {}
                    for tid, m_val, s_val in zip(
                        encodings[row_i].ids,
                        encodings[row_i].attention_mask,
                        scores[row_i].tolist(),
                        strict=True,
                    ):
                        if m_val and s_val > 0.0 and tid not in self._special_ids:
                            prev = tok_map.get(int(tid), 0.0)
                            if s_val > prev:
                                tok_map[int(tid)] = round(float(s_val), 6)
                    sparse_rows.append(dict(sorted(tok_map.items())))

        dimensions = _validate_consistent_dimensions(vectors, target=self.target)
        usage = build_usage(
            target=self.target, tokens_in=tokens_in, tokens_out=0, usage_estimated=False
        )
        base_meta = build_initial_meta("embedding", self.target, usage)
        return EmbeddingResult(
            **base_meta.model_dump(),
            vectors=tuple(vectors),
            dimensions=dimensions,
            sparse_vectors=tuple(sparse_rows) if sparse_rows is not None else None,
        )

    async def embed(self, request: EmbeddingRequest) -> EmbeddingResult:
        return await asyncio.to_thread(self._run_sync, request)


class FakeEmbeddingProvider:
    """Deterministic fake embedding provider hashing text into fixed-dimension vectors."""

    def __init__(
        self,
        target: ModelTargetConfig,
        *,
        dimensions: int = 8,
        supports_sparse: bool = False,
        error_to_raise: Exception | None = None,
    ) -> None:
        self.target = target
        self._dimensions = int(target.extra_params.get("dimensions", dimensions))
        self._supports_sparse = bool(target.extra_params.get("supports_sparse", supports_sparse))
        self._error_to_raise = error_to_raise
        self.calls: list[EmbeddingRequest] = []

    async def embed(self, request: EmbeddingRequest) -> EmbeddingResult:
        self.calls.append(request)
        if self._error_to_raise is not None:
            raise self._error_to_raise

        vectors: list[tuple[float, ...]] = []
        sparse_rows: list[dict[int, float]] | None = [] if self._supports_sparse else None
        for text in request.texts:
            digest = hashlib.sha256(f"{self.target.model_name}:{text}".encode()).digest()
            raw = [
                (int.from_bytes(digest[(i * 2) % 32 : ((i * 2) % 32) + 2], "big") / 65535.0) - 0.5
                for i in range(self._dimensions)
            ]
            vectors.append(_normalize_vector(raw, normalize=request.normalize, target=self.target))
            if sparse_rows is not None:
                sparse_rows.append(compute_lexical_sparse_weights(text))

        tokens_in = sum(estimate_tokens(txt) for txt in request.texts)
        usage = build_usage(
            target=self.target, tokens_in=tokens_in, tokens_out=0, usage_estimated=False
        )
        base_meta = build_initial_meta("embedding", self.target, usage)
        return EmbeddingResult(
            **base_meta.model_dump(),
            vectors=tuple(vectors),
            dimensions=self._dimensions,
            sparse_vectors=tuple(sparse_rows) if sparse_rows is not None else None,
        )


class FallbackEmbeddingClient:
    """Executes embedding calls across a configured primary + fallback chain."""

    def __init__(
        self,
        chain_config: ModelRoleChainConfig,
        entries: Sequence[ProviderEntry[EmbeddingProvider]],
    ) -> None:
        self.chain_config = chain_config
        self._entries = tuple(entries)

    @property
    def entries(self) -> tuple[ProviderEntry[EmbeddingProvider], ...]:
        """Expose configured provider entries for read-only telemetry inspection."""
        return self._entries

    async def embed(self, request: EmbeddingRequest) -> EmbeddingResult:
        """Compute embeddings with automatic fallback, provenance, and token/cost accounting."""
        return await execute_with_fallback(
            role="embedding",
            chain_config=self.chain_config,
            entries=self._entries,
            invoke=lambda provider: provider.embed(request),
        )
