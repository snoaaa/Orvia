"""OpenTelemetry-ready span tracing, canonical per-stage timings & slow query logs (#263)."""

from __future__ import annotations

import secrets
import time
from collections.abc import Iterator, Mapping, Sequence
from contextlib import contextmanager
from dataclasses import dataclass, field
from typing import Any, Literal, Protocol

from orvia_rag.support.observability.logger import get_logger
from orvia_rag.support.observability.privacy import sanitize_log_fields
from orvia_rag.support.observability.request_context import get_request_id

_logger = get_logger("orvia_rag.observability.tracing")

CANONICAL_QUERY_STAGES: tuple[str, ...] = (
    "receive",
    "rewrite",
    "embed",
    "dense",
    "sparse",
    "fusion",
    "rerank",
    "assemble",
    "generate",
    "verify",
)

_STAGE_ALIAS_MAP: dict[str, str] = {
    "receive": "receive",
    "request_receive": "receive",
    "collection_resolve": "receive",
    "rewrite": "rewrite",
    "query_rewrite": "rewrite",
    "query_expand": "rewrite",
    "query_decompose": "rewrite",
    "embed": "embed",
    "query_embedding": "embed",
    "dense": "dense",
    "retrieval_dense": "dense",
    "sparse": "sparse",
    "retrieval_sparse": "sparse",
    "fusion": "fusion",
    "retrieval": "fusion",
    "retrieval_fusion": "fusion",
    "rerank": "rerank",
    "assemble": "assemble",
    "context_assembly": "assemble",
    "context_compression": "assemble",
    "prompt_build": "assemble",
    "generate": "generate",
    "generation": "generate",
    "verify": "verify",
    "citation_verify": "verify",
    "citation_mapping": "verify",
}


def normalize_stage_timings(
    raw_timings: Mapping[str, float],
    *,
    include_all_canonical: bool = True,
) -> dict[str, float]:
    """Normalize internal stage timings to canonical query stages (#263).

    Accumulates stage durations cleanly onto the 10 canonical stages while retaining any
    additional sub-stage names present in ``raw_timings``.
    """
    normalized: dict[str, float] = {}
    if include_all_canonical:
        for stage in CANONICAL_QUERY_STAGES:
            normalized[stage] = 0.0

    for raw_name, raw_ms in raw_timings.items():
        val = max(0.0, round(float(raw_ms), 2))
        canonical = _STAGE_ALIAS_MAP.get(raw_name)
        if canonical is not None:
            normalized[canonical] = round(normalized.get(canonical, 0.0) + val, 2)
        if raw_name not in normalized:
            normalized[raw_name] = val
    return normalized


@dataclass(slots=True, frozen=True)
class TraceSpan:
    """OpenTelemetry/OTLP-compatible trace span capturing request & stage timings (#263)."""

    trace_id: str
    span_id: str
    parent_span_id: str | None
    name: str
    start_time_unix_nano: int
    end_time_unix_nano: int
    duration_ms: float
    status_code: Literal["UNSET", "OK", "ERROR"] = "OK"
    attributes: dict[str, object] = field(default_factory=dict)

    def to_otlp_dict(self) -> dict[str, Any]:
        """Serialize span into an OTLP JSON ExportTraceServiceRequest-compatible span dict."""
        otlp_attrs = [
            {"key": str(k), "value": {"stringValue": str(v)}}
            for k, v in sorted(self.attributes.items())
        ]
        out: dict[str, Any] = {
            "traceId": self.trace_id,
            "spanId": self.span_id,
            "name": self.name,
            "startTimeUnixNano": str(self.start_time_unix_nano),
            "endTimeUnixNano": str(self.end_time_unix_nano),
            "durationMs": self.duration_ms,
            "status": {"code": self.status_code},
            "attributes": otlp_attrs,
        }
        if self.parent_span_id is not None:
            out["parentSpanId"] = self.parent_span_id
        return out


class TraceExporter(Protocol):
    """Pluggable exporter interface ready for OpenTelemetry OTLP / Jaeger / Tempo backends."""

    def export_spans(self, spans: Sequence[TraceSpan]) -> None: ...


class InMemoryTraceExporter:
    """In-memory exporter capturing OTLP-ready TraceSpans for tests and inspections."""

    def __init__(self) -> None:
        self.spans: list[TraceSpan] = []

    def export_spans(self, spans: Sequence[TraceSpan]) -> None:
        self.spans.extend(spans)

    def clear(self) -> None:
        self.spans.clear()


class OtlpJsonLogTraceExporter:
    """Exports completed TraceSpans as privacy-redacted structured JSON logs."""

    def export_spans(self, spans: Sequence[TraceSpan]) -> None:
        if not spans:
            return
        root = spans[-1]
        _logger.info(
            "Exported RAG trace spans",
            extra={
                "request_id": get_request_id(),
                "stage": "trace_export",
                "trace_id": root.trace_id,
                "span_count": len(spans),
                "duration_ms": root.duration_ms,
                "result": "ok",
            },
        )


def _new_trace_id() -> str:
    return secrets.token_hex(16)


def _new_span_id() -> str:
    return secrets.token_hex(8)


class QueryTraceRecorder:
    """Tracks parent + per-stage child spans, logs slow queries, and exports OTLP spans (#263)."""

    def __init__(
        self,
        *,
        request_id: str | None = None,
        service_name: str = "orvia-rag",
        exporter: TraceExporter | None = None,
        slow_threshold_ms: float = 4000.0,
        enabled: bool = True,
    ) -> None:
        self.enabled = bool(enabled)
        self.trace_id = _new_trace_id()
        self.root_span_id = _new_span_id()
        self.request_id = request_id or get_request_id()
        self.service_name = service_name
        self._exporter = exporter
        self._slow_threshold_ms = max(1.0, float(slow_threshold_ms))
        self._started_ns = time.time_ns()
        self._started_perf = time.perf_counter()
        self._spans: list[TraceSpan] = []

    @contextmanager
    def span(
        self,
        name: str,
        *,
        attributes: Mapping[str, object] | None = None,
    ) -> Iterator[None]:
        """Record a timed child span around a query stage with automatic privacy redaction."""
        start_ns = time.time_ns()
        t0 = time.perf_counter()
        status_code: Literal["UNSET", "OK", "ERROR"] = "OK"
        try:
            yield
        except Exception:
            status_code = "ERROR"
            raise
        finally:
            if self.enabled:
                end_ns = time.time_ns()
                elapsed_ms = max(0.0, round((time.perf_counter() - t0) * 1000.0, 2))
                safe_attrs = sanitize_log_fields(dict(attributes or {}))
                if self.request_id:
                    safe_attrs["request.id"] = self.request_id
                self._spans.append(
                    TraceSpan(
                        trace_id=self.trace_id,
                        span_id=_new_span_id(),
                        parent_span_id=self.root_span_id,
                        name=name,
                        start_time_unix_nano=start_ns,
                        end_time_unix_nano=end_ns,
                        duration_ms=elapsed_ms,
                        status_code=status_code,
                        attributes=safe_attrs,
                    )
                )

    def finalize_from_timings(
        self,
        stage_timings_ms: Mapping[str, float],
        *,
        total_ms: float | None = None,
        status_code: Literal["UNSET", "OK", "ERROR"] = "OK",
        extra_attributes: Mapping[str, object] | None = None,
    ) -> dict[str, float]:
        """Emit synthetic child spans if missing, log slow requests, and export OTLP spans."""
        normalized = normalize_stage_timings(stage_timings_ms, include_all_canonical=True)
        resolved_total = (
            max(0.0, round(float(total_ms), 2))
            if total_ms is not None
            else max(0.0, round((time.perf_counter() - self._started_perf) * 1000.0, 2))
        )
        end_ns = time.time_ns()

        if self.enabled:
            recorded_names = {sp.name for sp in self._spans}
            cursor_ns = self._started_ns
            for stage in CANONICAL_QUERY_STAGES:
                if stage in recorded_names:
                    continue
                stage_ms = normalized.get(stage, 0.0)
                if stage_ms <= 0.0:
                    continue
                span_ns = int(stage_ms * 1_000_000)
                self._spans.append(
                    TraceSpan(
                        trace_id=self.trace_id,
                        span_id=_new_span_id(),
                        parent_span_id=self.root_span_id,
                        name=f"rag.stage.{stage}",
                        start_time_unix_nano=cursor_ns,
                        end_time_unix_nano=cursor_ns + span_ns,
                        duration_ms=stage_ms,
                        status_code="OK",
                        attributes={"stage": stage},
                    )
                )
                cursor_ns += span_ns

            root_attrs = sanitize_log_fields(dict(extra_attributes or {}))
            root_attrs["service.name"] = self.service_name
            if self.request_id:
                root_attrs["request.id"] = self.request_id
            root_span = TraceSpan(
                trace_id=self.trace_id,
                span_id=self.root_span_id,
                parent_span_id=None,
                name="rag.query",
                start_time_unix_nano=self._started_ns,
                end_time_unix_nano=end_ns,
                duration_ms=resolved_total,
                status_code=status_code,
                attributes=root_attrs,
            )
            exported_batch = [*self._spans, root_span]
            if self._exporter is not None:
                self._exporter.export_spans(exported_batch)

        if resolved_total >= self._slow_threshold_ms:
            slowest_stage = max(CANONICAL_QUERY_STAGES, key=lambda st: normalized.get(st, 0.0))
            _logger.warning(
                "Slow RAG query detected",
                extra={
                    "request_id": self.request_id or get_request_id(),
                    "stage": "slow_query",
                    "trace_id": self.trace_id,
                    "duration_ms": resolved_total,
                    "threshold_ms": self._slow_threshold_ms,
                    "slowest_stage": slowest_stage,
                    "slowest_stage_ms": normalized.get(slowest_stage, 0.0),
                    "stage_timings_ms": normalized,
                    "result": "slow",
                },
            )
        return normalized


__all__ = [
    "CANONICAL_QUERY_STAGES",
    "InMemoryTraceExporter",
    "OtlpJsonLogTraceExporter",
    "QueryTraceRecorder",
    "TraceExporter",
    "TraceSpan",
    "normalize_stage_timings",
]
