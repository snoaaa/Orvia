"""Shared pytest helpers and fake store probes."""

from orvia_rag.contracts import StoreHealthReport, StoreStatus


class StaticProbe:
    """Configurable test probe returning a deterministic health report."""

    def __init__(
        self,
        name: str,
        *,
        status: StoreStatus = "ok",
        required: bool = True,
        detail: str | None = "ok",
    ) -> None:
        self.name = name
        self.required = required
        self._status: StoreStatus = status
        self._detail = detail

    async def check(self) -> StoreHealthReport:
        return StoreHealthReport(
            name=self.name,
            required=self.required,
            status=self._status,
            latency_ms=1.0,
            detail=self._detail,
        )
