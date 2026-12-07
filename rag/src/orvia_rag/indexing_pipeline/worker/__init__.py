"""Background indexing worker queue, backoff retries, timeouts, and DLQ (#226)."""

from orvia_rag.indexing_pipeline.worker.executor import (
    DefaultIndexingJobExecutor,
    IndexingJobHandler,
    StageCallable,
)
from orvia_rag.indexing_pipeline.worker.models import (
    DeadLetterQueueEntry,
    JobCanceledError,
    JobExecutionResult,
    JobProcessingError,
    JobTimeoutError,
    PermanentJobError,
    QueuedJobLease,
    RetryableJobError,
    StageExecutionContext,
    compute_job_timeout_seconds,
    compute_retry_delay_seconds,
)
from orvia_rag.indexing_pipeline.worker.processor import IndexingJobProcessor
from orvia_rag.indexing_pipeline.worker.queue import (
    InMemoryWorkerQueue,
    RedisWorkerQueue,
    WorkerQueue,
)
from orvia_rag.indexing_pipeline.worker.status_reporter import (
    STAGE_TO_BACKEND_STATUS,
    IndexingStatusReporter,
    compute_cumulative_duration_ms,
)

__all__ = [
    "STAGE_TO_BACKEND_STATUS",
    "DeadLetterQueueEntry",
    "DefaultIndexingJobExecutor",
    "InMemoryWorkerQueue",
    "IndexingJobHandler",
    "IndexingJobProcessor",
    "IndexingStatusReporter",
    "JobCanceledError",
    "JobExecutionResult",
    "JobProcessingError",
    "JobTimeoutError",
    "PermanentJobError",
    "QueuedJobLease",
    "RedisWorkerQueue",
    "RetryableJobError",
    "StageCallable",
    "StageExecutionContext",
    "WorkerQueue",
    "compute_cumulative_duration_ms",
    "compute_job_timeout_seconds",
    "compute_retry_delay_seconds",
]
