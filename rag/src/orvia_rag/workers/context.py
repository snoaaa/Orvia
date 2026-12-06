"""Worker job correlation context propagating request_id across queued tasks (#220, #226)."""

from collections.abc import Awaitable, Callable
from dataclasses import dataclass

from orvia_rag.support.observability import (
    async_log_stage,
    bind_request_id,
    get_logger,
    log_stage,
    sanitize_request_id,
)

_logger = get_logger("orvia_rag.worker")


@dataclass(frozen=True, slots=True)
class WorkerJobContext:
    """Correlation metadata bound while executing a queued RAG indexing or query job."""

    job_id: str
    request_id: str
    worker_id: str = "worker-local"
    document_id: str | None = None
    version_id: str | None = None

    @classmethod
    def from_incoming(
        cls,
        *,
        job_id: str,
        request_id: str | None = None,
        worker_id: str = "worker-local",
        document_id: str | None = None,
        version_id: str | None = None,
    ) -> "WorkerJobContext":
        return cls(
            job_id=job_id,
            request_id=sanitize_request_id(request_id),
            worker_id=worker_id,
            document_id=document_id,
            version_id=version_id,
        )

    def to_log_extra(self) -> dict[str, object]:
        extra: dict[str, object] = {
            "job_id": self.job_id,
            "worker_id": self.worker_id,
        }
        if self.document_id is not None:
            extra["document_id"] = self.document_id
        if self.version_id is not None:
            extra["version_id"] = self.version_id
        return extra


def run_worker_job[T](
    ctx: WorkerJobContext,
    stage: str,
    fn: Callable[[], T],
) -> T:
    """Execute a synchronous worker stage with request_id bound and structured timing logs."""
    with bind_request_id(ctx.request_id), log_stage(_logger, stage, extra=ctx.to_log_extra()):
        return fn()


async def run_async_worker_job[T](
    ctx: WorkerJobContext,
    stage: str,
    fn: Callable[[], Awaitable[T]],
) -> T:
    """Execute an async worker stage with request_id bound and structured timing logs."""
    with bind_request_id(ctx.request_id):
        async with async_log_stage(_logger, stage, extra=ctx.to_log_extra()):
            return await fn()
