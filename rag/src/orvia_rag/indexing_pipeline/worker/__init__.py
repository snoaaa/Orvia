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

__all__ = [
    "DeadLetterQueueEntry",
    "DefaultIndexingJobExecutor",
    "InMemoryWorkerQueue",
    "IndexingJobHandler",
    "IndexingJobProcessor",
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
    "compute_job_timeout_seconds",
    "compute_retry_delay_seconds",
]
