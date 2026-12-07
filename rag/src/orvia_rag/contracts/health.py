"""Typed health and readiness contract schemas for /internal/v1."""

from typing import Literal

from pydantic import BaseModel, ConfigDict

StoreStatus = Literal["ok", "unreachable", "misconfigured"]


class StoreHealthReport(BaseModel):
    """Health result for an individual RAG backing store or dependency."""

    model_config = ConfigDict(extra="forbid")

    name: str
    required: bool = True
    status: StoreStatus
    latency_ms: float
    detail: str | None = None


class HealthResponse(BaseModel):
    """Liveness response returned by GET /internal/v1/health."""

    model_config = ConfigDict(extra="forbid")

    status: Literal["ok"] = "ok"
    service: str
    version: str
    environment: str
    api_prefix: str
    contract_version: str
    request_id: str | None = None


class ReadinessResponse(BaseModel):
    """Aggregated readiness response returned by GET /internal/v1/ready."""

    model_config = ConfigDict(extra="forbid")

    status: Literal["ready", "not_ready"]
    service: str
    version: str
    request_id: str | None = None
    stores: dict[str, StoreHealthReport]


class CacheNamespaceMetricsResponse(BaseModel):
    """Per-namespace cache counters and hit rate returned by GET /internal/v1/metrics (#261)."""

    model_config = ConfigDict(extra="forbid")

    namespace: str
    hits: int
    misses: int
    requests: int
    hit_rate: float
    writes: int
    errors: int
    evictions: int


class ServiceMetricsResponse(BaseModel):
    """Operational metrics snapshot exposed internally under /internal/v1/metrics (#261)."""

    model_config = ConfigDict(extra="forbid")

    service: str
    version: str
    environment: str
    contract_version: str
    request_id: str | None = None
    cache_enabled: bool
    caches: dict[str, CacheNamespaceMetricsResponse]
