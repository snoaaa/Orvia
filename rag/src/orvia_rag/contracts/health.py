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
