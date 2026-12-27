"""Typed environment configuration for the internal Orvia RAG service."""

import hashlib
import hmac
import ipaddress
import json
import os
import re
import tempfile
from functools import lru_cache
from pathlib import Path
from typing import Annotated, Literal, Self
from urllib.parse import urlsplit

from pydantic import Field, SecretStr, field_validator, model_validator
from pydantic_settings import BaseSettings, NoDecode, SettingsConfigDict

from orvia_rag.contracts.base import SUPPORTED_CONTRACT_VERSION, SUPPORTED_CONTRACT_VERSIONS
from orvia_rag.model_providers.config import (
    ModelRoleChainConfig,
    ModelSuiteConfig,
    ModelTargetConfig,
)

_PRIVATE_HOSTNAME_SUFFIXES = (".local", ".internal", ".localhost", ".lan", ".home.arpa")
_INTERNAL_VERSIONED_PREFIX_RE = re.compile(r"^/internal/v[1-9]\d*(?:/[A-Za-z0-9_-]+)*$")
_ALLOWED_PRIVATE_NETWORKS = (
    ipaddress.ip_network("127.0.0.0/8"),
    ipaddress.ip_network("10.0.0.0/8"),
    ipaddress.ip_network("172.16.0.0/12"),
    ipaddress.ip_network("192.168.0.0/16"),
    ipaddress.ip_network("169.254.0.0/16"),
    ipaddress.ip_network("100.64.0.0/10"),
    ipaddress.ip_network("::1/128"),
    ipaddress.ip_network("fc00::/7"),
    ipaddress.ip_network("fe80::/10"),
)


def _constant_time_token_equal(left: str, right: str) -> bool:
    left_digest = hashlib.sha256(left.encode("utf-8")).digest()
    right_digest = hashlib.sha256(right.encode("utf-8")).digest()
    return hmac.compare_digest(left_digest, right_digest)


def _read_tokens_from_file(path: Path | None) -> list[str]:
    if path is None or not path.is_file():
        return []
    tokens: list[str] = []
    for raw_line in path.read_text(encoding="utf-8").splitlines():
        cleaned = raw_line.strip()
        if cleaned and not cleaned.startswith("#"):
            tokens.append(cleaned)
    return tokens


def _default_generation_chain() -> ModelRoleChainConfig:
    return ModelRoleChainConfig(
        role="generation",
        primary=ModelTargetConfig(
            provider="deepseek",
            deployment_type="remote",
            model_name="deepseek-chat",
            base_url="https://api.deepseek.com/v1",
            timeout_seconds=8.0,
            input_price_per_1m_tokens=0.14,
            output_price_per_1m_tokens=0.28,
        ),
    )


def _default_query_rewriter_chain() -> ModelRoleChainConfig:
    return ModelRoleChainConfig(
        role="query_rewriter",
        primary=ModelTargetConfig(
            provider="deepseek",
            deployment_type="remote",
            model_name="deepseek-chat",
            base_url="https://api.deepseek.com/v1",
            timeout_seconds=6.0,
            input_price_per_1m_tokens=0.14,
            output_price_per_1m_tokens=0.28,
        ),
    )


def _default_embedding_chain() -> ModelRoleChainConfig:
    return ModelRoleChainConfig(
        role="embedding",
        primary=ModelTargetConfig(
            provider="tei",
            deployment_type="self_hosted",
            model_name="BAAI/bge-m3",
            base_url="http://127.0.0.1:8081",
            timeout_seconds=15.0,
            input_price_per_1m_tokens=0.0,
            output_price_per_1m_tokens=0.0,
        ),
    )


def _default_reranker_chain() -> ModelRoleChainConfig:
    return ModelRoleChainConfig(
        role="reranker",
        primary=ModelTargetConfig(
            provider="tei",
            deployment_type="self_hosted",
            model_name="BAAI/bge-reranker-v2-m3",
            base_url="http://127.0.0.1:8082",
            timeout_seconds=15.0,
            input_price_per_1m_tokens=0.0,
            output_price_per_1m_tokens=0.0,
        ),
    )


def _default_vision_chain() -> ModelRoleChainConfig:
    return ModelRoleChainConfig(
        role="vision",
        primary=ModelTargetConfig(
            provider="ollama",
            deployment_type="self_hosted",
            model_name="qwen2.5vl:7b",
            base_url="http://127.0.0.1:11434",
            timeout_seconds=30.0,
            input_price_per_1m_tokens=0.0,
            output_price_per_1m_tokens=0.0,
        ),
    )


class RagSettings(BaseSettings):
    """Strongly-typed runtime settings loaded from RAG_* environment variables."""

    model_config = SettingsConfigDict(
        env_prefix="RAG_",
        env_nested_delimiter="__",
        nested_model_default_partial_update=True,
        env_file=".env",
        env_file_encoding="utf-8",
        extra="ignore",
    )

    app_env: Literal["local", "test", "staging", "production"] = "local"
    service_name: str = Field(default="orvia-rag", min_length=1)
    service_version: str = Field(default="0.1.0", min_length=1)
    host: str = Field(default="127.0.0.1", min_length=1)
    allow_wildcard_bind: bool = False
    port: int = Field(default=8090, ge=1, le=65535)
    log_level: Literal["DEBUG", "INFO", "WARNING", "ERROR"] = "INFO"

    api_prefix: str = "/internal/v1"
    contract_version: str = Field(default=SUPPORTED_CONTRACT_VERSION, min_length=1)
    readiness_timeout_seconds: float = Field(default=2.0, gt=0.0, le=30.0)

    # Service-to-service auth & rotation (#216).
    service_token: SecretStr | None = Field(default=None, repr=False)
    service_token_previous: SecretStr | None = Field(default=None, repr=False)
    service_tokens: Annotated[list[SecretStr], NoDecode] = Field(
        default_factory=list,
        repr=False,
    )
    service_token_file: Path | None = None

    # Outbound RAG -> Backend credentials (strictly distinct from inbound tokens).
    backend_callback_token: SecretStr | None = Field(default=None, repr=False)
    backend_callback_url: str | None = None
    backend_callback_timeout_seconds: float = Field(default=5.0, gt=0.0, le=60.0)
    backend_callback_max_attempts: int = Field(default=8, ge=1, le=50)
    backend_callback_retry_base_delay_seconds: float = Field(default=1.0, ge=0.0, le=300.0)
    backend_callback_retry_max_delay_seconds: float = Field(default=60.0, ge=0.0, le=3600.0)
    backend_callback_retry_jitter_ratio: float = Field(default=0.2, ge=0.0, le=1.0)
    backend_callback_batch_limit: int = Field(default=50, ge=1, le=500)

    # Store endpoints checked by /internal/v1/ready.
    relational_store_url: str | None = "mysql://127.0.0.1:3306/orvia_rag"
    relational_store_verify_schema: bool = False
    vector_store_url: str | None = "http://127.0.0.1:6333"
    vector_store_health_path: str = "/healthz"
    redis_url: str | None = "redis://127.0.0.1:6379/0"

    object_storage_mode: Literal["local", "s3"] = "local"
    object_storage_url: str | None = "http://127.0.0.1:9000"
    object_storage_health_path: str = "/minio/health/live"
    object_storage_root: str = "../api/storage"
    object_storage_bucket: str = Field(default="orvia-documents", min_length=1)
    object_storage_access_key: str | None = None
    object_storage_secret_key: SecretStr | None = Field(default=None, repr=False)
    object_storage_region: str = Field(default="us-east-1", min_length=1)
    object_storage_require_credentials: bool = False

    clamav_enabled: bool = False
    clamav_host: str = "127.0.0.1"
    clamav_port: int = Field(default=3310, ge=1, le=65535)
    clamav_timeout_seconds: float = Field(default=30.0, gt=0.1, le=600.0)
    clamav_fail_open: bool = False

    # Streaming raw document loader settings (#227).
    loader_chunk_size_bytes: int = Field(default=65_536, ge=4096, le=4_194_304)
    loader_max_file_bytes: int = Field(default=209_715_200, ge=1024, le=2_147_483_648)
    loader_timeout_seconds: float = Field(default=60.0, gt=0.1, le=3600.0)
    loader_temp_dir: Path | None = None

    # Native PDF parsing & OCR routing thresholds (#228).
    pdf_min_chars_for_native_page: int = Field(default=20, ge=0, le=1000)
    pdf_min_words_for_native_page: int = Field(default=3, ge=0, le=200)
    pdf_broken_glyph_ratio_threshold: float = Field(default=0.25, ge=0.05, le=1.0)
    pdf_heading_font_scale_ratio: float = Field(default=1.15, ge=1.0, le=3.0)
    pdf_image_dominant_area_ratio: float = Field(default=0.40, ge=0.1, le=1.0)
    pdf_image_dominant_max_chars: int = Field(default=80, ge=0, le=1000)

    # Visual OCR & image preparation settings (#229).
    ocr_engine: Literal["rapidocr", "tesseract"] = "rapidocr"
    ocr_rapidocr_variant: Literal["v6_tiny", "v6_small", "v5_latin"] = "v6_tiny"
    ocr_dpi: int = Field(default=200, ge=72, le=400)
    ocr_max_image_dimension: int = Field(default=2400, ge=512, le=8192)
    ocr_min_image_dimension: int = Field(default=900, ge=200, le=2000)
    ocr_enable_deskew: bool = True
    ocr_enable_denoise: bool = True
    ocr_max_deskew_degrees: float = Field(default=15.0, ge=1.0, le=45.0)
    ocr_low_confidence_threshold: float = Field(default=0.72, ge=0.0, le=1.0)
    ocr_low_line_confidence_threshold: float = Field(default=0.60, ge=0.0, le=1.0)
    ocr_min_acceptable_chars: int = Field(default=12, ge=0, le=500)
    ocr_tesseract_fallback_enabled: bool = True
    ocr_page_timeout_seconds: float = Field(default=30.0, gt=0.5, le=300.0)

    # Optional Vision Model Fallback settings (#271; disabled by default for privacy & cost).
    vision_fallback_enabled: bool = False
    vision_fallback_max_pages_per_doc: int = Field(default=5, ge=1, le=50)
    vision_fallback_max_cost_usd_per_doc: float = Field(default=0.05, ge=0.0, le=10.0)
    vision_fallback_max_image_dimension: int = Field(default=1600, ge=512, le=4096)
    vision_fallback_max_output_tokens: int = Field(default=2048, ge=128, le=8192)

    # Ingestion trigger & Redis queue settings (#225, #226).
    ingest_queue_key: str = Field(default="orvia:rag:ingest:queue", min_length=1)
    ingest_dedup_prefix: str = Field(default="orvia:rag:ingest:enqueued:", min_length=1)
    ingest_cancel_prefix: str = Field(default="orvia:rag:ingest:cancel:", min_length=1)
    ingest_dedup_ttl_seconds: int = Field(default=604800, ge=60, le=31_536_000)
    ingest_processing_hash_key: str = Field(
        default="orvia:rag:ingest:processing:items", min_length=1
    )
    ingest_processing_zset_key: str = Field(
        default="orvia:rag:ingest:processing:leases", min_length=1
    )
    ingest_retry_zset_key: str = Field(default="orvia:rag:ingest:retry", min_length=1)
    ingest_dlq_key: str = Field(default="orvia:rag:ingest:dlq", min_length=1)
    ingest_job_max_attempts: int = Field(default=3, ge=1, le=20)
    default_collection_name: str = Field(default="orvia_chunks_v1", min_length=1)
    default_collection_config_version: str = Field(default="v1", min_length=1)
    default_embedding_dimension: int = Field(default=1024, ge=1, le=16384)
    default_chunk_size_tokens: int = Field(default=512, ge=32, le=8192)
    default_chunk_overlap_tokens: int = Field(default=64, ge=0, le=4096)
    default_prompt_version: str = Field(default="prompt-v1", min_length=1)
    embedding_device: Literal["auto", "cpu", "cuda"] = "cpu"
    embedding_batch_size: int = Field(default=32, ge=1, le=256)
    embedding_model_version: str = Field(default="v1", min_length=1, max_length=64)
    embedding_sparse_enabled: bool = True

    # Vector Store & Qdrant Index Writer settings (#210, #233, #238, #239).
    vector_store_api_key: SecretStr | None = Field(default=None, repr=False)
    vector_collection_alias: str | None = None
    school_collection_map: dict[str, str] = Field(default_factory=dict)
    space_collection_map: dict[str, str] = Field(default_factory=dict)
    known_space_ids: list[str] | None = None
    vector_upsert_batch_size: int = Field(default=64, ge=1, le=512)
    vector_quantization_enabled: bool = True
    vector_quantization_always_ram: bool = True
    vector_hnsw_m: int = Field(default=16, ge=4, le=64)
    vector_hnsw_ef_construct: int = Field(default=100, ge=16, le=512)
    vector_write_timeout_seconds: float = Field(default=30.0, gt=0.5, le=300.0)

    # Query preprocessor & retrieval pipeline settings (#240-#242).
    query_rewrite_enabled: bool = True
    query_rewrite_timeout_seconds: float = Field(default=2.5, gt=0.1, le=30.0)
    query_rewrite_short_word_threshold: int = Field(default=6, ge=1, le=20)
    query_expansion_enabled: bool = False
    query_expansion_mode: Literal["rules", "model", "hybrid"] = "rules"
    query_expansion_max_terms: int = Field(default=4, ge=1, le=12)
    query_expansion_original_weight: float = Field(default=1.0, gt=0.0, le=5.0)
    query_expansion_term_weight: float = Field(default=0.35, gt=0.0, lt=1.0)
    query_expansion_timeout_seconds: float = Field(default=2.0, gt=0.1, le=30.0)
    query_decomposition_enabled: bool = True
    query_decomposition_max_sub_questions: int = Field(default=3, ge=2, le=6)
    query_decomposition_use_model: bool = False
    query_decomposition_timeout_seconds: float = Field(default=2.5, gt=0.1, le=30.0)
    retrieval_dense_top_k: int = Field(default=30, ge=1, le=200)
    retrieval_sparse_top_k: int = Field(default=30, ge=1, le=200)
    retrieval_hybrid_top_k: int = Field(default=40, ge=1, le=200)
    retrieval_rrf_k: int = Field(default=60, ge=1, le=1000)
    retrieval_dense_weight: float = Field(default=0.70, ge=0.5, le=0.95)
    retrieval_sparse_weight: float = Field(default=0.30, ge=0.05, le=0.5)
    retrieval_timeout_seconds: float = Field(default=5.0, gt=0.1, le=30.0)
    rerank_enabled: bool = True
    rerank_candidate_limit: int = Field(default=40, ge=5, le=100)
    rerank_top_n: int = Field(default=8, ge=1, le=20)
    rerank_timeout_seconds: float = Field(default=3.0, gt=0.1, le=30.0)
    evidence_gate_enabled: bool = True
    evidence_min_top_rerank_score: float = Field(default=0.18, ge=0.0, le=1.0)
    evidence_min_passage_rerank_score: float = Field(default=0.08, ge=0.0, le=1.0)
    evidence_min_passages: int = Field(default=1, ge=1, le=20)
    evidence_min_top_dense_score: float = Field(default=0.35, ge=0.0, le=1.0)
    evidence_min_passage_dense_score: float = Field(default=0.25, ge=0.0, le=1.0)
    evidence_min_top_fused_score: float = Field(default=0.004, ge=0.0, le=1.0)
    context_token_budget: int = Field(default=3000, ge=64, le=32000)
    context_ordering: Literal["relevance", "document_page"] = "relevance"
    context_near_dup_jaccard_threshold: float = Field(default=0.82, ge=0.5, le=1.0)
    context_merge_adjacent_chunks: bool = True
    context_compression_enabled: bool = True
    context_compression_model_fallback: bool = True
    context_compression_timeout_seconds: float = Field(default=4.0, gt=0.1, le=30.0)
    context_compression_min_passage_tokens: int = Field(default=32, ge=8, le=500)

    # Conversation memory & preferred document boosting settings (#252).
    memory_recent_turns_max: int = Field(default=8, ge=1, le=20)
    memory_summary_interval_turns: int = Field(default=4, ge=2, le=20)
    memory_summary_max_chars: int = Field(default=1200, ge=200, le=4000)
    memory_summary_timeout_seconds: float = Field(default=2.5, gt=0.1, le=15.0)
    memory_preferred_doc_boost: float = Field(default=0.08, ge=0.0, le=0.25)

    # Async worker runtime, execution & healthcheck settings (#213, #226).
    worker_id: str = Field(default="worker-local", min_length=1)
    worker_concurrency: int = Field(default=2, ge=1, le=64)
    worker_queue_poll_seconds: float = Field(default=0.5, gt=0.01, le=60.0)
    worker_poll_interval_seconds: float = Field(default=10.0, gt=0.1, le=300.0)
    worker_heartbeat_path: Path = Field(
        default_factory=lambda: Path(tempfile.gettempdir()) / "orvia-rag-worker-heartbeat.json"
    )
    worker_heartbeat_max_age_seconds: float = Field(default=45.0, gt=1.0, le=600.0)
    worker_lease_timeout_seconds: float = Field(default=60.0, gt=0.05, le=86400.0)
    worker_lease_renew_interval_seconds: float = Field(default=15.0, gt=0.01, le=3600.0)
    worker_retry_base_delay_seconds: float = Field(default=2.0, ge=0.0, le=3600.0)
    worker_retry_max_delay_seconds: float = Field(default=60.0, ge=0.0, le=86400.0)
    worker_retry_jitter_ratio: float = Field(default=0.2, ge=0.0, le=1.0)
    worker_job_base_timeout_seconds: float = Field(default=60.0, gt=0.05, le=86400.0)
    worker_job_per_page_timeout_seconds: float = Field(default=2.0, ge=0.0, le=600.0)
    worker_job_max_timeout_seconds: float = Field(default=1800.0, gt=0.05, le=86400.0)
    worker_shutdown_grace_seconds: float = Field(default=25.0, ge=0.0, le=600.0)

    # Cache layer settings (#261, #262).
    cache_enabled: bool = True
    cache_key_prefix: str = Field(default="orvia:rag:cache", min_length=1)
    cache_embedding_namespace: str = Field(default="emb:v1", min_length=1)
    cache_embedding_ttl_seconds: int = Field(default=604_800, ge=1, le=31_536_000)
    cache_answer_enabled: bool = True
    cache_answer_namespace: str = Field(default="ans:v1", min_length=1)
    cache_answer_ttl_seconds: int = Field(default=300, ge=5, le=86_400)
    cache_redis_timeout_seconds: float = Field(default=1.0, gt=0.05, le=30.0)

    # Shared Model Provider layer & DeepSeek V4 Flash generation settings (#221, #222).
    deepseek_api_key: SecretStr | None = Field(default=None, repr=False)
    generation_temperature: float = Field(default=0.1, ge=0.0, le=2.0)
    generation_max_tokens: int = Field(default=1024, ge=1, le=32768)
    generation_fast_mode: bool = True

    # Moderation guardrail settings (#272).
    moderation_enabled: bool = True
    moderation_use_model: bool = False
    moderation_timeout_seconds: float = Field(default=1.5, gt=0.1, le=15.0)

    # Optional claim-level groundedness checker settings (#270).
    groundedness_check_enabled: bool = False
    groundedness_check_mode: Literal["hybrid", "llm", "heuristic"] = "hybrid"
    groundedness_check_timeout_seconds: float = Field(default=4.0, gt=0.1, le=20.0)
    groundedness_min_supported_ratio: float = Field(default=0.85, ge=0.0, le=1.0)
    groundedness_on_failure: Literal["regenerate", "soften"] = "regenerate"
    groundedness_max_tokens: int = Field(default=256, ge=64, le=1024)

    # Observability, OpenTelemetry-ready tracing & slow request thresholds (#263).
    tracing_enabled: bool = True
    tracing_service_name: str = Field(default="orvia-rag", min_length=1)
    slow_query_threshold_ms: float = Field(default=4000.0, ge=1.0, le=60000.0)
    model_suite_file: Path | None = None
    generation: ModelRoleChainConfig = Field(default_factory=_default_generation_chain)
    query_rewriter: ModelRoleChainConfig = Field(default_factory=_default_query_rewriter_chain)
    embedding: ModelRoleChainConfig = Field(default_factory=_default_embedding_chain)
    reranker: ModelRoleChainConfig = Field(default_factory=_default_reranker_chain)
    vision: ModelRoleChainConfig | None = None

    @field_validator("host")
    @classmethod
    def _validate_private_host(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned or any(ch.isspace() for ch in cleaned) or "/" in cleaned or ":" in cleaned:
            # Allow IPv6 literals while rejecting scheme://host or host:port strings.
            if ":" in cleaned and "://" not in cleaned:
                ip_part = cleaned.split("%", 1)[0]
                try:
                    ipaddress.ip_address(ip_part)
                except ValueError as exc:
                    raise ValueError(
                        "host must be a private/loopback IP or internal hostname"
                    ) from exc
            else:
                raise ValueError("host must be a private/loopback IP or internal hostname")

        ip_part = cleaned.split("%", 1)[0]
        try:
            ip = ipaddress.ip_address(ip_part)
        except ValueError:
            lowered = cleaned.lower()
            if (
                lowered != "localhost"
                and "." in lowered
                and not lowered.endswith(_PRIVATE_HOSTNAME_SUFFIXES)
            ):
                raise ValueError(
                    f"host '{cleaned}' appears public; bind only to loopback or private network"
                ) from None
            return cleaned

        if not ip.is_unspecified and not any(ip in net for net in _ALLOWED_PRIVATE_NETWORKS):
            raise ValueError(f"host '{cleaned}' must be a loopback or private network IP")
        return cleaned

    @field_validator("service_token_file", "model_suite_file", "loader_temp_dir", mode="before")
    @classmethod
    def _empty_path_str_to_none(cls, value: object) -> object:
        if isinstance(value, str) and not value.strip():
            return None
        return value

    @field_validator("worker_heartbeat_path", mode="before")
    @classmethod
    def _default_worker_heartbeat_path(cls, value: object) -> object:
        if value is None or (isinstance(value, str) and not value.strip()):
            return Path(tempfile.gettempdir()) / "orvia-rag-worker-heartbeat.json"
        return value

    @field_validator("object_storage_access_key", mode="before")
    @classmethod
    def _normalize_optional_access_key(cls, value: object) -> object:
        if isinstance(value, str):
            cleaned = value.strip()
            return cleaned or None
        return value

    @field_validator("school_collection_map", "space_collection_map")
    @classmethod
    def _normalize_collection_map(cls, value: dict[str, str]) -> dict[str, str]:
        normalized: dict[str, str] = {}
        for raw_key, raw_col in value.items():
            key = raw_key.strip().lower()
            col = raw_col.strip()
            if not key or not col:
                raise ValueError("Collection map keys and collection names must be non-empty")
            normalized[key] = col
        return normalized

    @field_validator("known_space_ids")
    @classmethod
    def _normalize_known_spaces(cls, value: list[str] | None) -> list[str] | None:
        if value is None:
            return None
        return list(dict.fromkeys(item.strip().lower() for item in value if item.strip()))

    @field_validator("object_storage_bucket", "object_storage_region", "worker_id")
    @classmethod
    def _strip_non_empty_identifier(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("Setting cannot be blank")
        return cleaned

    @field_validator("service_tokens", mode="before")
    @classmethod
    def _parse_service_tokens(cls, value: object) -> object:
        if isinstance(value, str):
            stripped = value.strip()
            if not stripped:
                return []
            if stripped.startswith("["):
                loaded = json.loads(stripped)
                if not isinstance(loaded, list):
                    raise ValueError("service_tokens JSON must be an array")
                return [str(item).strip() for item in loaded if str(item).strip()]
            return [item.strip() for item in stripped.split(",") if item.strip()]
        return value

    @field_validator("api_prefix")
    @classmethod
    def _normalize_api_prefix(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned.startswith("/"):
            raise ValueError("api_prefix must start with '/'")
        normalized = cleaned.rstrip("/")
        if not normalized:
            raise ValueError("api_prefix cannot be root '/'")
        if not _INTERNAL_VERSIONED_PREFIX_RE.match(normalized):
            raise ValueError("api_prefix must use a versioned internal path such as '/internal/v1'")
        return normalized

    @field_validator("contract_version")
    @classmethod
    def _validate_supported_contract_version(cls, value: str) -> str:
        cleaned = value.strip()
        if cleaned not in SUPPORTED_CONTRACT_VERSIONS:
            supported = ", ".join(sorted(SUPPORTED_CONTRACT_VERSIONS))
            raise ValueError(
                f"contract_version '{cleaned}' is not supported (expected {supported})"
            )
        return cleaned

    @field_validator("vector_store_health_path", "object_storage_health_path")
    @classmethod
    def _normalize_health_path(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned.startswith("/"):
            return f"/{cleaned}"
        return cleaned

    @model_validator(mode="before")
    @classmethod
    def _merge_nested_model_defaults(cls, raw_data: object) -> object:
        if not isinstance(raw_data, dict):
            return raw_data
        defaults = {
            "generation": _default_generation_chain,
            "query_rewriter": _default_query_rewriter_chain,
            "embedding": _default_embedding_chain,
            "reranker": _default_reranker_chain,
            "vision": _default_vision_chain,
        }
        updated = dict(raw_data)
        for role_key, factory in defaults.items():
            incoming = updated.get(role_key)
            if isinstance(incoming, dict):
                base_dict = factory().model_dump()
                primary_override = incoming.get("primary")
                merged_primary = (
                    {**base_dict["primary"], **primary_override}
                    if isinstance(primary_override, dict)
                    else base_dict["primary"]
                )
                updated[role_key] = {
                    **base_dict,
                    **incoming,
                    "role": incoming.get("role", role_key),
                    "primary": merged_primary,
                }
        return updated

    @model_validator(mode="after")
    def _validate_security_boundaries(self) -> Self:
        ip_part = self.host.split("%", 1)[0]
        try:
            ip = ipaddress.ip_address(ip_part)
        except ValueError:
            ip = None

        if ip is not None and ip.is_unspecified and not self.allow_wildcard_bind:
            raise ValueError(
                "Wildcard binding ('0.0.0.0' or '::') is forbidden unless "
                "RAG_ALLOW_WILDCARD_BIND=true inside a private container network."
            )

        if self.backend_callback_url is not None:
            cleaned_url = self.backend_callback_url.strip()
            if not cleaned_url:
                self.backend_callback_url = None
            else:
                parsed = urlsplit(cleaned_url)
                if parsed.scheme not in {"http", "https"} or not parsed.hostname:
                    raise ValueError("backend_callback_url must be a valid http/https URL")
                if parsed.username or parsed.password:
                    raise ValueError("backend_callback_url must not embed credentials")
                self.backend_callback_url = cleaned_url.rstrip("/")

        callback_secret = self.resolved_backend_callback_token()
        inbound = self.raw_inbound_tokens()
        if callback_secret is not None:
            for candidate in inbound:
                if _constant_time_token_equal(callback_secret, candidate):
                    raise ValueError(
                        "backend_callback_token must be distinct from inbound RAG service tokens"
                    )

        if self.app_env == "production" and not inbound:
            raise ValueError(
                "Production deployments must configure at least one inbound service token"
            )

        if self.default_chunk_overlap_tokens >= self.default_chunk_size_tokens:
            raise ValueError(
                "default_chunk_overlap_tokens must be strictly less than default_chunk_size_tokens"
            )
        if self.query_expansion_term_weight >= self.query_expansion_original_weight:
            raise ValueError(
                "query_expansion_term_weight must be strictly less than "
                "query_expansion_original_weight"
            )
        if self.evidence_min_passage_rerank_score > self.evidence_min_top_rerank_score:
            raise ValueError(
                "evidence_min_passage_rerank_score must be <= evidence_min_top_rerank_score"
            )
        if self.evidence_min_passage_dense_score > self.evidence_min_top_dense_score:
            raise ValueError(
                "evidence_min_passage_dense_score must be <= evidence_min_top_dense_score"
            )

        for field_name in (
            "cache_key_prefix",
            "cache_embedding_namespace",
            "ingest_queue_key",
            "ingest_dedup_prefix",
            "ingest_cancel_prefix",
            "ingest_processing_hash_key",
            "ingest_processing_zset_key",
            "ingest_retry_zset_key",
            "ingest_dlq_key",
        ):
            raw_val = getattr(self, field_name).strip()
            if not raw_val or any(ch.isspace() for ch in raw_val):
                raise ValueError(f"{field_name} must be non-empty and contain no whitespace")
            setattr(self, field_name, raw_val)

        if self.worker_lease_renew_interval_seconds >= self.worker_lease_timeout_seconds:
            raise ValueError(
                "worker_lease_renew_interval_seconds must be strictly less than "
                "worker_lease_timeout_seconds"
            )
        if self.worker_retry_max_delay_seconds < self.worker_retry_base_delay_seconds:
            raise ValueError(
                "worker_retry_max_delay_seconds must be >= worker_retry_base_delay_seconds"
            )
        if self.worker_job_max_timeout_seconds < self.worker_job_base_timeout_seconds:
            raise ValueError(
                "worker_job_max_timeout_seconds must be >= worker_job_base_timeout_seconds"
            )
        if (
            self.backend_callback_retry_max_delay_seconds
            < self.backend_callback_retry_base_delay_seconds
        ):
            raise ValueError(
                "backend_callback_retry_max_delay_seconds must be >= "
                "backend_callback_retry_base_delay_seconds"
            )
        if (
            self.object_storage_require_credentials
            and self.object_storage_mode == "s3"
            and self.resolved_object_storage_credentials() is None
        ):
            raise ValueError(
                "S3/MinIO object storage requires both RAG_OBJECT_STORAGE_ACCESS_KEY "
                "and RAG_OBJECT_STORAGE_SECRET_KEY when credentials are required"
            )
        return self

    def resolved_object_storage_credentials(self) -> tuple[str, str] | None:
        """Return (access_key, secret_key) for read-only S3/MinIO access if configured."""
        access_key = (self.object_storage_access_key or "").strip()
        secret_key = (
            self.object_storage_secret_key.get_secret_value().strip()
            if self.object_storage_secret_key is not None
            else ""
        )
        if not access_key or not secret_key:
            return None
        return access_key, secret_key

    def raw_inbound_tokens(self) -> list[str]:
        """Return all configured inbound service tokens before callback-collision filtering."""
        candidates: list[str] = []
        for secret in (self.service_token, self.service_token_previous, *self.service_tokens):
            if secret is None:
                continue
            val = secret.get_secret_value().strip()
            if val and val not in candidates:
                candidates.append(val)
        for file_tok in _read_tokens_from_file(self.service_token_file):
            if file_tok not in candidates:
                candidates.append(file_tok)
        return candidates

    def resolved_backend_callback_token(self) -> str | None:
        """Return trimmed outbound RAG -> Backend callback token if configured."""
        if self.backend_callback_token is None:
            return None
        cleaned = self.backend_callback_token.get_secret_value().strip()
        return cleaned or None

    def accepted_service_tokens(self) -> tuple[str, ...]:
        """Return active inbound service tokens supporting zero-downtime rotation."""
        callback_secret = self.resolved_backend_callback_token()
        filtered: list[str] = []
        for token in self.raw_inbound_tokens():
            if callback_secret is not None and _constant_time_token_equal(callback_secret, token):
                continue
            filtered.append(token)
        return tuple(filtered)

    def _resolved_deepseek_api_key(self) -> SecretStr | None:
        if self.deepseek_api_key is not None and self.deepseek_api_key.get_secret_value().strip():
            return self.deepseek_api_key
        env_key = os.getenv("DEEPSEEK_API_KEY", "").strip()
        return SecretStr(env_key) if env_key else None

    def _inject_env_secrets_and_defaults(self, chain: ModelRoleChainConfig) -> ModelRoleChainConfig:
        """Apply DEEPSEEK_API_KEY and generation fast_mode policy when not overridden."""
        env_deepseek = self._resolved_deepseek_api_key()

        def _enrich_target(
            target: ModelTargetConfig, *, is_generation_primary: bool
        ) -> ModelTargetConfig:
            updates: dict[str, object] = {}
            if (
                target.provider == "deepseek"
                and target.resolved_api_key() is None
                and env_deepseek is not None
            ):
                updates["api_key"] = env_deepseek
            if (
                is_generation_primary
                and target.provider == "deepseek"
                and "fast_mode" not in target.extra_params
            ):
                updates["extra_params"] = {
                    **target.extra_params,
                    "fast_mode": self.generation_fast_mode,
                }
            return target.model_copy(update=updates) if updates else target

        return chain.model_copy(
            update={
                "primary": _enrich_target(
                    chain.primary, is_generation_primary=chain.role == "generation"
                ),
                "fallbacks": tuple(
                    _enrich_target(fb, is_generation_primary=False) for fb in chain.fallbacks
                ),
            }
        )

    def embedding_provides_model_sparse(self) -> bool:
        """Return whether the primary embedding provider returns learned sparse vectors."""
        extra = self.embedding.primary.extra_params or {}
        return bool(extra.get("sparse_endpoint_path") or extra.get("supports_sparse"))

    def build_model_suite_config(self) -> ModelSuiteConfig:
        """Load the configured model chains from model_suite_file or env settings."""
        if self.model_suite_file is not None:
            if not self.model_suite_file.is_file():
                raise ValueError(
                    f"Configured model_suite_file does not exist: {self.model_suite_file}"
                )
            raw_json = self.model_suite_file.read_text(encoding="utf-8")
            suite = ModelSuiteConfig.model_validate_json(raw_json)
        else:
            effective_vision = (
                self.vision
                if self.vision is not None
                else (_default_vision_chain() if self.vision_fallback_enabled else None)
            )
            suite = ModelSuiteConfig(
                generation=self.generation,
                query_rewriter=self.query_rewriter,
                embedding=self.embedding,
                reranker=self.reranker,
                vision=effective_vision,
            )
        return suite.model_copy(
            update={
                "generation": self._inject_env_secrets_and_defaults(suite.generation),
                "query_rewriter": self._inject_env_secrets_and_defaults(suite.query_rewriter),
                "vision": (
                    self._inject_env_secrets_and_defaults(suite.vision)
                    if suite.vision is not None
                    else None
                ),
            }
        )


@lru_cache(maxsize=1)
def get_settings() -> RagSettings:
    """Return cached runtime settings instance."""
    return RagSettings()


def clear_settings_cache() -> None:
    """Reset cached settings (primarily for unit tests)."""
    get_settings.cache_clear()
