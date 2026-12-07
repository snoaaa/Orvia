"""Transactional repository helpers over the derived RAG relational store (#214, #225, #233)."""

from collections.abc import Mapping, Sequence
from datetime import UTC, datetime
from typing import Any
from uuid import uuid4

from sqlalchemy import delete, func, inspect, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session, sessionmaker

from orvia_rag.stores.relational_store.engine import session_scope
from orvia_rag.stores.relational_store.models import (
    RagCollectionConfig,
    RagIndexCounter,
    RagIndexingJob,
    RagIndexRegistry,
    RagReindexRun,
    RagStatusCallbackOutbox,
    utc_now,
)
from orvia_rag.support.observability import get_request_id, redact_credentials


def _as_utc(value: datetime | None) -> datetime | None:
    if value is None:
        return None
    if value.tzinfo is None:
        return value.replace(tzinfo=UTC)
    return value.astimezone(UTC)


_CALLBACK_STATUS_RANK: dict[str, int] = {
    "pending": 0,
    "ocr": 1,
    "segmentation": 2,
    "indexing": 3,
    "available": 4,
    "error": 5,
}


class RelationalStoreRepository:
    """Repository managing derived collection configs, counters, jobs, and registry state."""

    def __init__(self, session_factory: sessionmaker[Session]) -> None:
        self._session_factory = session_factory

    def list_table_names(self) -> list[str]:
        """Inspect existing physical tables on the connected database."""
        with session_scope(self._session_factory) as session:
            bind = session.get_bind()
            return sorted(inspect(bind).get_table_names())

    def upsert_collection_config(
        self,
        *,
        collection_name: str,
        config_version: str,
        embedding_model: str,
        embedding_dimension: int,
        chunk_size_tokens: int,
        chunk_overlap_tokens: int,
        prompt_version: str,
        chunking_strategy: str = "ragflow_layout_v1",
        rerank_model: str | None = None,
        extra_params: Mapping[str, Any] | None = None,
        activate: bool = False,
    ) -> RagCollectionConfig:
        """Create or update a named collection configuration, optionally marking it active."""
        with session_scope(self._session_factory) as session:
            existing = session.scalar(
                select(RagCollectionConfig).where(
                    RagCollectionConfig.collection_name == collection_name
                )
            )
            if activate:
                session.execute(update(RagCollectionConfig).values(is_active=False))

            params_dict = dict(extra_params or {})
            if existing is None:
                record = RagCollectionConfig(
                    id=str(uuid4()),
                    collection_name=collection_name,
                    config_version=config_version,
                    embedding_model=embedding_model,
                    embedding_dimension=embedding_dimension,
                    chunk_size_tokens=chunk_size_tokens,
                    chunk_overlap_tokens=chunk_overlap_tokens,
                    chunking_strategy=chunking_strategy,
                    prompt_version=prompt_version,
                    rerank_model=rerank_model,
                    extra_params=params_dict,
                    is_active=activate,
                )
                try:
                    with session.begin_nested():
                        session.add(record)
                        session.flush()
                    return record
                except IntegrityError:
                    raced = session.scalar(
                        select(RagCollectionConfig).where(
                            RagCollectionConfig.collection_name == collection_name
                        )
                    )
                    if raced is None:
                        raise
                    existing = raced

            existing.config_version = config_version
            existing.embedding_model = embedding_model
            existing.embedding_dimension = embedding_dimension
            existing.chunk_size_tokens = chunk_size_tokens
            existing.chunk_overlap_tokens = chunk_overlap_tokens
            existing.chunking_strategy = chunking_strategy
            existing.prompt_version = prompt_version
            existing.rerank_model = rerank_model
            existing.extra_params = params_dict
            if activate:
                existing.is_active = True
            existing.updated_at = utc_now()
            session.flush()
            return existing

    def get_active_collection_config(self) -> RagCollectionConfig | None:
        """Return the active collection configuration or None when unconfigured."""
        with session_scope(self._session_factory) as session:
            return session.scalar(
                select(RagCollectionConfig).where(RagCollectionConfig.is_active.is_(True))
            )

    def list_collection_names(self) -> list[str]:
        """Return distinct configured collection names ordered active-first."""
        with session_scope(self._session_factory) as session:
            rows = list(
                session.scalars(
                    select(RagCollectionConfig).order_by(
                        RagCollectionConfig.is_active.desc(),
                        RagCollectionConfig.created_at.asc(),
                    )
                )
            )
            seen: set[str] = set()
            ordered: list[str] = []
            for row in rows:
                name = row.collection_name.strip()
                if name and name not in seen:
                    seen.add(name)
                    ordered.append(name)
            return ordered

    def ensure_active_collection_config(
        self,
        *,
        collection_name: str,
        config_version: str,
        embedding_model: str,
        embedding_dimension: int,
        chunk_size_tokens: int,
        chunk_overlap_tokens: int,
        prompt_version: str,
        rerank_model: str | None = None,
    ) -> RagCollectionConfig:
        """Return the active collection config or atomically bootstrap the default one."""
        active = self.get_active_collection_config()
        if active is not None:
            return active
        return self.upsert_collection_config(
            collection_name=collection_name,
            config_version=config_version,
            embedding_model=embedding_model,
            embedding_dimension=embedding_dimension,
            chunk_size_tokens=chunk_size_tokens,
            chunk_overlap_tokens=chunk_overlap_tokens,
            prompt_version=prompt_version,
            rerank_model=rerank_model,
            activate=True,
        )

    def get_current_index_version(self, scope_key: str = "global") -> int:
        """Read current monotonic index version counter (0 if never initialized)."""
        with session_scope(self._session_factory) as session:
            row = session.scalar(
                select(RagIndexCounter).where(RagIndexCounter.scope_key == scope_key)
            )
            return int(row.current_version) if row is not None else 0

    def next_index_version(self, scope_key: str = "global") -> int:
        """Atomically increment and return the monotonic index version counter."""
        with session_scope(self._session_factory) as session:
            return self._increment_counter(session, scope_key)

    def bump_access_metadata_version(
        self,
        *,
        document_id: str,
        counter_scope: str = "global",
    ) -> int:
        """Atomically bump index_version counter and non-deleted doc registry rows (#237)."""
        with session_scope(self._session_factory) as session:
            new_version = self._increment_counter(session, counter_scope)
            session.execute(
                update(RagIndexRegistry)
                .where(
                    RagIndexRegistry.document_id == document_id,
                    RagIndexRegistry.deleted.is_(False),
                )
                .values(index_version=new_version, updated_at=utc_now())
            )
            session.flush()
            return new_version

    def _increment_counter(self, session: Session, scope_key: str) -> int:
        row = session.scalar(
            select(RagIndexCounter).where(RagIndexCounter.scope_key == scope_key).with_for_update()
        )
        if row is None:
            try:
                with session.begin_nested():
                    session.add(RagIndexCounter(scope_key=scope_key, current_version=1))
                    session.flush()
                return 1
            except IntegrityError:
                row = session.scalar(
                    select(RagIndexCounter)
                    .where(RagIndexCounter.scope_key == scope_key)
                    .with_for_update()
                )
                assert row is not None
        row.current_version += 1
        row.updated_at = utc_now()
        session.flush()
        return row.current_version

    def create_or_reuse_indexing_job(
        self,
        *,
        idempotency_key: str,
        action: str,
        document_id: str,
        version_id: str,
        school_id: str,
        space_id: str,
        collection_id: str,
        request_id: str | None = None,
        max_attempts: int = 3,
    ) -> tuple[RagIndexingJob, bool]:
        """Idempotently create a job by idempotency_key; returns (job, created)."""
        resolved_request_id = request_id or get_request_id()
        with session_scope(self._session_factory) as session:
            existing = session.scalar(
                select(RagIndexingJob).where(RagIndexingJob.idempotency_key == idempotency_key)
            )
            if existing is not None:
                return existing, False

            job = RagIndexingJob(
                id=str(uuid4()),
                idempotency_key=idempotency_key,
                request_id=resolved_request_id,
                action=action,
                document_id=document_id,
                version_id=version_id,
                school_id=school_id,
                space_id=space_id,
                collection_id=collection_id,
                status="pending",
                max_attempts=max_attempts,
            )
            try:
                with session.begin_nested():
                    session.add(job)
                    session.flush()
                return job, True
            except IntegrityError:
                raced = session.scalar(
                    select(RagIndexingJob).where(RagIndexingJob.idempotency_key == idempotency_key)
                )
                assert raced is not None
                return raced, False

    def get_job(self, job_id: str) -> RagIndexingJob | None:
        """Fetch an indexing job ledger row by id."""
        with session_scope(self._session_factory) as session:
            return session.get(RagIndexingJob, job_id)

    def delete_pending_job_if_unclaimed(self, job_id: str) -> bool:
        """Roll back an unclaimed pending job (e.g. if initial queue dispatch fails)."""
        with session_scope(self._session_factory) as session:
            res = session.execute(
                delete(RagIndexingJob).where(
                    RagIndexingJob.id == job_id,
                    RagIndexingJob.status == "pending",
                    RagIndexingJob.attempt_count == 0,
                )
            )
            raw_count = getattr(res, "rowcount", 0)
            return isinstance(raw_count, int) and raw_count > 0

    def _cancel_active_jobs(
        self,
        *,
        document_id: str | None = None,
        space_id: str | None = None,
        exclude_job_id: str | None = None,
        exclude_version_id: str | None = None,
        actions: Sequence[str] = ("index", "reindex", "update_access"),
        reason: str = "Superseded or canceled by newer ingestion request",
    ) -> list[str]:
        action_tuple = tuple(actions)
        if not action_tuple:
            return []
        safe_reason = redact_credentials(reason)[:2000]
        with session_scope(self._session_factory) as session:
            stmt = select(RagIndexingJob).where(
                RagIndexingJob.status.in_(("pending", "running", "retrying")),
                RagIndexingJob.action.in_(action_tuple),
            )
            if document_id is not None:
                stmt = stmt.where(RagIndexingJob.document_id == document_id)
            if space_id is not None:
                stmt = stmt.where(RagIndexingJob.space_id == space_id)
            if exclude_job_id is not None:
                stmt = stmt.where(RagIndexingJob.id != exclude_job_id)
            if exclude_version_id is not None:
                stmt = stmt.where(RagIndexingJob.version_id != exclude_version_id)

            matches = list(session.scalars(stmt.with_for_update()))
            if not matches:
                return []

            now = utc_now()
            canceled_ids: list[str] = []
            for job in matches:
                job.status = "canceled"
                job.error_code = "RAG_JOB_CANCELED"
                job.error_message = safe_reason
                job.worker_id = None
                job.heartbeat_at = None
                job.finished_at = now
                job.updated_at = now
                canceled_ids.append(job.id)
            session.flush()
            return canceled_ids

    def cancel_active_jobs_for_document(
        self,
        *,
        document_id: str,
        exclude_job_id: str | None = None,
        exclude_version_id: str | None = None,
        actions: Sequence[str] = ("index", "reindex", "update_access"),
        reason: str = "Superseded or canceled by newer ingestion request",
    ) -> list[str]:
        """Mark active/queued document jobs canceled so workers abort obsolete work (#225, #226)."""
        return self._cancel_active_jobs(
            document_id=document_id,
            exclude_job_id=exclude_job_id,
            exclude_version_id=exclude_version_id,
            actions=actions,
            reason=reason,
        )

    def cancel_active_jobs_for_space(
        self,
        *,
        space_id: str,
        exclude_job_id: str | None = None,
        actions: Sequence[str] = ("index", "reindex", "update_access"),
        reason: str = "Canceled by space deletion request",
    ) -> list[str]:
        """Mark active/queued space-level jobs canceled when an entire space is deleted (#236)."""
        return self._cancel_active_jobs(
            space_id=space_id,
            exclude_job_id=exclude_job_id,
            actions=actions,
            reason=reason,
        )

    def is_job_canceled(self, job_id: str) -> bool:
        """Database fallback check matching RAGFlow defaultCancelCheck (#225, #226)."""
        with session_scope(self._session_factory) as session:
            status = session.scalar(
                select(RagIndexingJob.status).where(RagIndexingJob.id == job_id)
            )
            return status == "canceled"

    def cancel_job_if_active(
        self,
        job_id: str,
        *,
        reason: str = "Canceled by superseding version or document deletion",
    ) -> bool:
        """Idempotently transition an active/queued job to canceled status."""
        safe_reason = redact_credentials(reason)[:2000]
        with session_scope(self._session_factory) as session:
            job = session.scalar(
                select(RagIndexingJob).where(RagIndexingJob.id == job_id).with_for_update()
            )
            if job is None or job.status not in {"pending", "running", "retrying"}:
                return False
            now = utc_now()
            job.status = "canceled"
            job.error_code = "RAG_JOB_CANCELED"
            job.error_message = safe_reason
            job.worker_id = None
            job.heartbeat_at = None
            job.finished_at = now
            job.updated_at = now
            session.flush()
            return True

    def claim_indexing_job(self, job_id: str, *, worker_id: str) -> RagIndexingJob:
        """Atomically claim a pending/retrying job attempt for execution."""
        with session_scope(self._session_factory) as session:
            job = session.scalar(
                select(RagIndexingJob).where(RagIndexingJob.id == job_id).with_for_update()
            )
            if job is None:
                raise KeyError(f"Unknown RAG indexing job '{job_id}'")
            if job.attempt_count >= job.max_attempts:
                raise RuntimeError(
                    f"RAG indexing job '{job_id}' exhausted max attempts ({job.max_attempts})"
                )
            now = utc_now()
            job.attempt_count += 1
            job.worker_id = worker_id
            job.heartbeat_at = now
            if job.started_at is None:
                job.started_at = now
            job.status = "running"
            job.updated_at = now
            session.flush()
            return job

    def try_claim_indexing_job(
        self,
        job_id: str,
        *,
        worker_id: str,
        stale_before: datetime | None = None,
    ) -> tuple[RagIndexingJob | None, str]:
        """Atomically claim a pending/retrying/stale-running job with terminal & lease guards."""
        with session_scope(self._session_factory) as session:
            job = session.scalar(
                select(RagIndexingJob).where(RagIndexingJob.id == job_id).with_for_update()
            )
            if job is None:
                return None, "not_found"
            if job.status in {"available", "dead_letter", "canceled"}:
                return job, "terminal"

            now = utc_now()
            if job.status == "running" and job.worker_id != worker_id:
                if stale_before is None:
                    return job, "active_elsewhere"
                hb = _as_utc(job.heartbeat_at) or _as_utc(job.updated_at)
                cutoff = _as_utc(stale_before)
                assert cutoff is not None
                if hb is not None and hb > cutoff:
                    return job, "active_elsewhere"

            if job.attempt_count >= job.max_attempts:
                job.status = "dead_letter"
                job.worker_id = None
                job.heartbeat_at = None
                if job.finished_at is None:
                    job.finished_at = now
                if not job.error_code:
                    job.error_code = "MAX_ATTEMPTS_EXHAUSTED"
                job.updated_at = now
                session.flush()
                return job, "exhausted"

            job.attempt_count += 1
            job.worker_id = worker_id
            job.heartbeat_at = now
            if job.started_at is None:
                job.started_at = now
            job.status = "running"
            job.error_code = None
            job.error_message = None
            job.updated_at = now
            session.flush()
            return job, "claimed"

    def touch_job_heartbeat(
        self,
        job_id: str,
        *,
        worker_id: str,
        expected_attempt: int,
    ) -> bool:
        """Renew DB heartbeat fenced to the owning (worker_id, attempt_count)."""
        now = utc_now()
        with session_scope(self._session_factory) as session:
            res = session.execute(
                update(RagIndexingJob)
                .where(
                    RagIndexingJob.id == job_id,
                    RagIndexingJob.status == "running",
                    RagIndexingJob.worker_id == worker_id,
                    RagIndexingJob.attempt_count == expected_attempt,
                )
                .values(heartbeat_at=now, updated_at=now)
            )
            raw_count = getattr(res, "rowcount", 0)
            return isinstance(raw_count, int) and raw_count > 0

    def record_job_progress(
        self,
        job_id: str,
        *,
        worker_id: str,
        expected_attempt: int,
        stage_timings_ms: Mapping[str, float] | None = None,
        page_count: int | None = None,
        chunk_count: int | None = None,
        ocr_confidence: float | None = None,
    ) -> bool:
        """Persist intermediate stage durations and page/chunk counts fenced to the active claim."""
        with session_scope(self._session_factory) as session:
            job = session.scalar(
                select(RagIndexingJob).where(RagIndexingJob.id == job_id).with_for_update()
            )
            if (
                job is None
                or job.status != "running"
                or job.worker_id != worker_id
                or job.attempt_count != expected_attempt
            ):
                return False

            now = utc_now()
            if stage_timings_ms is not None:
                merged = dict(job.stage_timings_ms)
                merged.update({k: float(v) for k, v in stage_timings_ms.items()})
                job.stage_timings_ms = merged
            if page_count is not None:
                job.page_count = page_count
            if chunk_count is not None:
                job.chunk_count = chunk_count
            if ocr_confidence is not None:
                job.ocr_confidence = ocr_confidence
            job.heartbeat_at = now
            job.updated_at = now
            session.flush()
            return True

    def finish_job_attempt(
        self,
        job_id: str,
        *,
        worker_id: str,
        expected_attempt: int,
        status: str,
        stage_timings_ms: Mapping[str, float] | None = None,
        page_count: int | None = None,
        chunk_count: int | None = None,
        ocr_confidence: float | None = None,
        error_code: str | None = None,
        error_message: str | None = None,
        clear_worker_lease: bool = False,
        refund_attempt: bool = False,
        status_callback_payloads: Sequence[Mapping[str, object]] | None = None,
        status_callback_request_id: str | None = None,
        status_callback_now: datetime | None = None,
    ) -> bool:
        """Finalize an attempt (available, retrying, dead_letter, error) fenced to owner."""
        with session_scope(self._session_factory) as session:
            job = session.scalar(
                select(RagIndexingJob).where(RagIndexingJob.id == job_id).with_for_update()
            )
            if (
                job is None
                or job.status != "running"
                or job.worker_id != worker_id
                or job.attempt_count != expected_attempt
            ):
                return False

            now = utc_now()
            job.status = status
            if refund_attempt and job.attempt_count > 0:
                job.attempt_count -= 1
            if status in {"available", "error", "dead_letter", "canceled"}:
                job.finished_at = now
            if stage_timings_ms is not None:
                merged = dict(job.stage_timings_ms)
                merged.update({k: float(v) for k, v in stage_timings_ms.items()})
                job.stage_timings_ms = merged
            if page_count is not None:
                job.page_count = page_count
            if chunk_count is not None:
                job.chunk_count = chunk_count
            if ocr_confidence is not None:
                job.ocr_confidence = ocr_confidence
            job.error_code = error_code
            job.error_message = (
                redact_credentials(error_message)[:2000] if error_message is not None else None
            )
            if clear_worker_lease or status in {
                "retrying",
                "dead_letter",
                "available",
                "error",
                "canceled",
            }:
                job.heartbeat_at = None
                if status in {"retrying", "dead_letter", "canceled"}:
                    job.worker_id = None
            job.updated_at = now
            if status_callback_payloads:
                self._enqueue_callbacks_in_session(
                    session,
                    job=job,
                    payloads=status_callback_payloads,
                    request_id=status_callback_request_id,
                    now=status_callback_now or now,
                )
            session.flush()
            return True

    def _enqueue_callbacks_in_session(
        self,
        session: Session,
        *,
        job: RagIndexingJob,
        payloads: Sequence[Mapping[str, object]],
        request_id: str | None = None,
        now: datetime | None = None,
    ) -> list[RagStatusCallbackOutbox]:
        existing_rows = list(
            session.scalars(
                select(RagStatusCallbackOutbox)
                .where(RagStatusCallbackOutbox.job_id == job.id)
                .order_by(RagStatusCallbackOutbox.sequence_no.asc())
            )
        )
        max_seq = existing_rows[-1].sequence_no if existing_rows else 0
        has_terminal = any(row.is_terminal for row in existing_rows)
        highest_non_terminal_rank = 0
        for row in existing_rows:
            if not row.is_terminal:
                highest_non_terminal_rank = max(
                    highest_non_terminal_rank,
                    _CALLBACK_STATUS_RANK.get(row.status, 0),
                )

        ts = now or utc_now()
        created_rows: list[RagStatusCallbackOutbox] = []
        for raw_payload in payloads:
            if has_terminal:
                break
            status_val = str(raw_payload.get("status", "")).strip()
            rank = _CALLBACK_STATUS_RANK.get(status_val)
            if rank is None:
                raise ValueError(f"Unsupported callback status '{status_val}'")
            is_terminal = status_val in {"available", "error"}
            if not is_terminal and rank <= highest_non_terminal_rank:
                continue

            max_seq += 1
            if is_terminal:
                has_terminal = True
            else:
                highest_non_terminal_rank = rank

            raw_req = raw_payload.get("requestId") or request_id or job.request_id
            cleaned_req = str(raw_req).strip()[:128] if raw_req else None
            row = RagStatusCallbackOutbox(
                job_id=job.id,
                sequence_no=max_seq,
                request_id=cleaned_req,
                document_id=str(raw_payload.get("documentId") or job.document_id),
                version_id=str(raw_payload.get("versionId") or job.version_id),
                status=status_val,
                is_terminal=is_terminal,
                payload_json=dict(raw_payload),
                delivery_state="pending",
                attempt_count=0,
                next_retry_at=ts,
                created_at=ts,
                updated_at=ts,
            )
            session.add(row)
            created_rows.append(row)

        if created_rows:
            session.flush()
        return created_rows

    def enqueue_status_callbacks(
        self,
        job_id: str,
        payloads: Sequence[Mapping[str, object]],
        *,
        request_id: str | None = None,
        now: datetime | None = None,
    ) -> list[RagStatusCallbackOutbox]:
        """Atomically append monotonic ordered status callbacks for a job (#234)."""
        if not payloads:
            return []
        with session_scope(self._session_factory) as session:
            job = session.scalar(
                select(RagIndexingJob).where(RagIndexingJob.id == job_id).with_for_update()
            )
            if job is None:
                return []
            return self._enqueue_callbacks_in_session(
                session,
                job=job,
                payloads=payloads,
                request_id=request_id,
                now=now,
            )

    def get_highest_callback_status(self, job_id: str) -> str | None:
        """Return the highest-ranked callback status queued for a job, if any."""
        with session_scope(self._session_factory) as session:
            rows = list(
                session.scalars(
                    select(RagStatusCallbackOutbox)
                    .where(RagStatusCallbackOutbox.job_id == job_id)
                    .order_by(RagStatusCallbackOutbox.sequence_no.asc())
                )
            )
            if not rows:
                return None
            return max(rows, key=lambda row: _CALLBACK_STATUS_RANK.get(row.status, 0)).status

    def claim_next_pending_callback_for_job(
        self,
        job_id: str,
        *,
        now: datetime | None = None,
    ) -> RagStatusCallbackOutbox | None:
        """Return the earliest un-delivered callback for job_id only if its retry window is due."""
        cutoff = _as_utc(now) or utc_now()
        with session_scope(self._session_factory) as session:
            head = session.scalar(
                select(RagStatusCallbackOutbox)
                .where(
                    RagStatusCallbackOutbox.job_id == job_id,
                    RagStatusCallbackOutbox.delivery_state == "pending",
                )
                .order_by(RagStatusCallbackOutbox.sequence_no.asc())
                .limit(1)
            )
            if head is None:
                return None
            due_at = _as_utc(head.next_retry_at)
            if due_at is not None and due_at > cutoff:
                return None
            return head

    def list_job_ids_with_due_callbacks(
        self,
        *,
        limit: int = 50,
        now: datetime | None = None,
    ) -> list[str]:
        """List distinct jobs whose earliest pending (head-of-line) callback is due."""
        cutoff = _as_utc(now) or utc_now()
        head_seq_subq = (
            select(
                RagStatusCallbackOutbox.job_id.label("job_id"),
                func.min(RagStatusCallbackOutbox.sequence_no).label("min_seq"),
            )
            .where(RagStatusCallbackOutbox.delivery_state == "pending")
            .group_by(RagStatusCallbackOutbox.job_id)
            .subquery()
        )
        with session_scope(self._session_factory) as session:
            stmt = (
                select(RagStatusCallbackOutbox.job_id)
                .join(
                    head_seq_subq,
                    (RagStatusCallbackOutbox.job_id == head_seq_subq.c.job_id)
                    & (RagStatusCallbackOutbox.sequence_no == head_seq_subq.c.min_seq),
                )
                .where(
                    RagStatusCallbackOutbox.delivery_state == "pending",
                    RagStatusCallbackOutbox.next_retry_at <= cutoff,
                )
                .order_by(RagStatusCallbackOutbox.next_retry_at.asc())
                .limit(limit)
            )
            return list(session.scalars(stmt))

    def record_callback_delivery_result(
        self,
        callback_id: str,
        *,
        delivered: bool,
        permanent_failure: bool = False,
        http_status: int | None = None,
        error_message: str | None = None,
        next_retry_at: datetime | None = None,
        now: datetime | None = None,
    ) -> RagStatusCallbackOutbox | None:
        """Update attempt counters, delivery status, and next retry schedule for an outbox item."""
        ts = _as_utc(now) or utc_now()
        with session_scope(self._session_factory) as session:
            row = session.scalar(
                select(RagStatusCallbackOutbox)
                .where(RagStatusCallbackOutbox.id == callback_id)
                .with_for_update()
            )
            if row is None or row.delivery_state == "delivered":
                return row
            row.attempt_count += 1
            row.last_http_status = http_status
            row.updated_at = ts
            if delivered:
                row.delivery_state = "delivered"
                row.delivered_at = ts
                row.last_error = None
            elif permanent_failure:
                row.delivery_state = "failed"
                row.last_error = (
                    redact_credentials(error_message)[:512] if error_message is not None else None
                )
            else:
                row.delivery_state = "pending"
                row.last_error = (
                    redact_credentials(error_message)[:512] if error_message is not None else None
                )
                row.next_retry_at = _as_utc(next_retry_at) or ts
            session.flush()
            return row

    def list_callbacks_for_job(self, job_id: str) -> list[RagStatusCallbackOutbox]:
        """Return all persisted callback outbox rows for a job in ascending sequence order."""
        with session_scope(self._session_factory) as session:
            return list(
                session.scalars(
                    select(RagStatusCallbackOutbox)
                    .where(RagStatusCallbackOutbox.job_id == job_id)
                    .order_by(RagStatusCallbackOutbox.sequence_no.asc())
                )
            )

    def mark_registry_error_if_inactive(
        self,
        *,
        version_id: str,
        collection_id: str,
        error_code: str,
        error_message: str,
    ) -> bool:
        """Record failure metadata on an inactive registry row without touching active versions."""
        with session_scope(self._session_factory) as session:
            existing = session.scalar(
                select(RagIndexRegistry)
                .where(
                    RagIndexRegistry.version_id == version_id,
                    RagIndexRegistry.collection_id == collection_id,
                )
                .with_for_update()
            )
            if existing is None or existing.is_active:
                return False
            existing.index_state = "error"
            existing.last_error_code = error_code[:64]
            existing.last_error_message = redact_credentials(error_message)[:2000]
            existing.updated_at = utc_now()
            session.flush()
            return True

    def update_job_stage(
        self,
        job_id: str,
        *,
        status: str,
        stage_timings_ms: Mapping[str, float] | None = None,
        page_count: int | None = None,
        chunk_count: int | None = None,
        ocr_confidence: float | None = None,
        error_code: str | None = None,
        error_message: str | None = None,
        worker_id: str | None = None,
    ) -> RagIndexingJob:
        """Persist job state transitions, stage timings, counts, and redacted errors."""
        with session_scope(self._session_factory) as session:
            job = session.get(RagIndexingJob, job_id)
            if job is None:
                raise KeyError(f"Unknown RAG indexing job '{job_id}'")
            now = utc_now()
            job.status = status
            if job.started_at is None and status != "pending":
                job.started_at = now
            if status in {"available", "error", "dead_letter", "canceled"}:
                job.finished_at = now
            if stage_timings_ms is not None:
                merged = dict(job.stage_timings_ms)
                merged.update({k: float(v) for k, v in stage_timings_ms.items()})
                job.stage_timings_ms = merged
            if page_count is not None:
                job.page_count = page_count
            if chunk_count is not None:
                job.chunk_count = chunk_count
            if ocr_confidence is not None:
                job.ocr_confidence = ocr_confidence
            if worker_id is not None:
                job.worker_id = worker_id
                job.heartbeat_at = now
            job.error_code = error_code
            job.error_message = (
                redact_credentials(error_message)[:2000] if error_message is not None else None
            )
            job.updated_at = now
            session.flush()
            return job

    def upsert_registry_entry(
        self,
        *,
        document_id: str,
        version_id: str,
        school_id: str,
        space_id: str,
        collection_id: str,
        checksum: str,
        index_state: str = "pending",
    ) -> RagIndexRegistry:
        """Create or update derived registry state without marking a partial write active."""
        with session_scope(self._session_factory) as session:
            existing = session.scalar(
                select(RagIndexRegistry).where(
                    RagIndexRegistry.version_id == version_id,
                    RagIndexRegistry.collection_id == collection_id,
                )
            )
            if existing is None:
                entry = RagIndexRegistry(
                    id=str(uuid4()),
                    document_id=document_id,
                    version_id=version_id,
                    school_id=school_id,
                    space_id=space_id,
                    collection_id=collection_id,
                    checksum=checksum,
                    index_state=index_state,
                    is_active=False,
                    deleted=False,
                )
                session.add(entry)
                session.flush()
                return entry

            existing.checksum = checksum
            existing.index_state = index_state
            existing.updated_at = utc_now()
            session.flush()
            return existing

    def get_registry_entry(self, version_id: str, collection_id: str) -> RagIndexRegistry | None:
        """Fetch derived registry status by backend version_id and collection_id."""
        with session_scope(self._session_factory) as session:
            return session.scalar(
                select(RagIndexRegistry).where(
                    RagIndexRegistry.version_id == version_id,
                    RagIndexRegistry.collection_id == collection_id,
                )
            )

    def get_active_registry_entry(
        self, document_id: str, collection_id: str
    ) -> RagIndexRegistry | None:
        """Fetch the currently active indexed version for a backend document."""
        with session_scope(self._session_factory) as session:
            return session.scalar(
                select(RagIndexRegistry).where(
                    RagIndexRegistry.document_id == document_id,
                    RagIndexRegistry.collection_id == collection_id,
                    RagIndexRegistry.is_active.is_(True),
                    RagIndexRegistry.deleted.is_(False),
                )
            )

    def activate_indexed_version(
        self,
        *,
        document_id: str,
        version_id: str,
        collection_id: str,
        page_count: int,
        chunk_count: int,
        embedding_model: str | None = None,
        embedding_model_version: str | None = None,
        embedding_dimension: int | None = None,
        index_version_override: int | None = None,
        counter_scope: str = "global",
    ) -> RagIndexRegistry:
        """Atomically activate an indexed version and supersede prior versions for the document."""
        if page_count < 0 or chunk_count < 0:
            raise ValueError("page_count and chunk_count must be non-negative")
        with session_scope(self._session_factory) as session:
            # Canonical lock ordering: counter row first, then registry rows to prevent deadlocks.
            new_index_version = (
                index_version_override
                if index_version_override is not None
                else self._increment_counter(session, counter_scope)
            )
            target = session.scalar(
                select(RagIndexRegistry)
                .where(
                    RagIndexRegistry.version_id == version_id,
                    RagIndexRegistry.collection_id == collection_id,
                )
                .with_for_update()
            )
            if target is None:
                raise KeyError(
                    f"Registry entry missing for version '{version_id}' in '{collection_id}'"
                )

            now = utc_now()
            session.execute(
                update(RagIndexRegistry)
                .where(
                    RagIndexRegistry.document_id == document_id,
                    RagIndexRegistry.collection_id == collection_id,
                    RagIndexRegistry.id != target.id,
                    RagIndexRegistry.is_active.is_(True),
                )
                .values(is_active=False, index_state="superseded", updated_at=now)
            )

            target.index_state = "indexed"
            target.is_active = True
            target.deleted = False
            target.page_count = page_count
            target.chunk_count = chunk_count
            if embedding_model is not None:
                target.embedding_model = embedding_model[:128]
            if embedding_model_version is not None:
                target.embedding_model_version = embedding_model_version[:64]
            if embedding_dimension is not None:
                target.embedding_dimension = embedding_dimension
            target.index_version = new_index_version
            target.last_error_code = None
            target.last_error_message = None
            target.indexed_at = now
            target.updated_at = now
            session.flush()
            return target

    def mark_deleted(
        self,
        *,
        document_id: str | None = None,
        version_id: str | None = None,
        space_id: str | None = None,
        counter_scope: str = "global",
    ) -> int:
        """Idempotently mark derived registry rows deleted by document, version, or space."""
        if not any((document_id, version_id, space_id)):
            raise ValueError("Provide at least one of document_id, version_id, or space_id")
        with session_scope(self._session_factory) as session:
            # Canonical lock ordering matches activate_indexed_version.
            self._increment_counter(session, counter_scope)
            stmt = update(RagIndexRegistry).values(
                deleted=True,
                is_active=False,
                index_state="deleted",
                updated_at=utc_now(),
            )
            if document_id is not None:
                stmt = stmt.where(RagIndexRegistry.document_id == document_id)
            if version_id is not None:
                stmt = stmt.where(RagIndexRegistry.version_id == version_id)
            if space_id is not None:
                stmt = stmt.where(RagIndexRegistry.space_id == space_id)

            res = session.execute(stmt)
            raw_count = getattr(res, "rowcount", 0)
            return raw_count if isinstance(raw_count, int) else 0

    def record_registry_embedding_metadata(
        self,
        *,
        version_id: str,
        collection_id: str,
        embedding_model: str,
        embedding_model_version: str,
        embedding_dimension: int,
    ) -> bool:
        """Persist embedding model, version, and dimension on a registry row (#232)."""
        with session_scope(self._session_factory) as session:
            row = session.scalar(
                select(RagIndexRegistry)
                .where(
                    RagIndexRegistry.version_id == version_id,
                    RagIndexRegistry.collection_id == collection_id,
                )
                .with_for_update()
            )
            if row is None:
                return False
            row.embedding_model = embedding_model[:128]
            row.embedding_model_version = embedding_model_version[:64]
            row.embedding_dimension = embedding_dimension
            row.updated_at = utc_now()
            session.flush()
            return True

    def detect_embedding_model_change(
        self,
        *,
        collection_id: str,
        embedding_model: str,
        embedding_model_version: str,
        embedding_dimension: int,
    ) -> dict[str, object]:
        """Compare active collection config & indexed rows against configured embedding specs."""
        with session_scope(self._session_factory) as session:
            cfg = session.get(RagCollectionConfig, collection_id)
            config_changed = False
            recorded_model: str | None = None
            recorded_version: str | None = None
            recorded_dim: int | None = None
            if cfg is not None:
                recorded_model = cfg.embedding_model
                recorded_dim = cfg.embedding_dimension
                raw_ver = (cfg.extra_params or {}).get("embedding_model_version")
                recorded_version = str(raw_ver) if raw_ver is not None else None
                config_changed = (
                    cfg.embedding_model != embedding_model
                    or cfg.embedding_dimension != embedding_dimension
                    or (
                        recorded_version is not None and recorded_version != embedding_model_version
                    )
                )

            active_rows = list(
                session.scalars(
                    select(RagIndexRegistry).where(
                        RagIndexRegistry.collection_id == collection_id,
                        RagIndexRegistry.is_active.is_(True),
                        RagIndexRegistry.deleted.is_(False),
                    )
                )
            )
            stale_version_ids: list[str] = []
            for row in active_rows:
                if row.embedding_model is None:
                    continue
                if (
                    row.embedding_model != embedding_model
                    or row.embedding_dimension != embedding_dimension
                    or (
                        row.embedding_model_version is not None
                        and row.embedding_model_version != embedding_model_version
                    )
                ):
                    stale_version_ids.append(row.version_id)

            return {
                "config_changed": config_changed,
                "recorded_model": recorded_model,
                "recorded_model_version": recorded_version,
                "recorded_dimension": recorded_dim,
                "active_entries_checked": len(active_rows),
                "stale_version_ids": stale_version_ids,
                "requires_reindex": config_changed or bool(stale_version_ids),
            }

    def resolve_spaces_registry(
        self,
        space_ids: Sequence[str],
    ) -> dict[str, tuple[bool, RagCollectionConfig | None]]:
        """Look up registry presence and active collection config per space_id (#239)."""
        cleaned = list(dict.fromkeys(s.strip().lower() for s in space_ids if s.strip()))
        if not cleaned:
            return {}
        with session_scope(self._session_factory) as session:
            rows = list(
                session.scalars(
                    select(RagIndexRegistry)
                    .where(RagIndexRegistry.space_id.in_(cleaned))
                    .order_by(
                        RagIndexRegistry.is_active.desc(),
                        RagIndexRegistry.deleted.asc(),
                        RagIndexRegistry.updated_at.desc(),
                    )
                )
            )
            collection_ids = {row.collection_id for row in rows if row.collection_id}
            configs_by_id: dict[str, RagCollectionConfig] = {}
            if collection_ids:
                for cfg in session.scalars(
                    select(RagCollectionConfig).where(RagCollectionConfig.id.in_(collection_ids))
                ):
                    configs_by_id[cfg.id] = cfg

            result: dict[str, tuple[bool, RagCollectionConfig | None]] = {
                sid: (False, None) for sid in cleaned
            }
            for row in rows:
                sid = row.space_id.lower()
                seen_any, existing_cfg = result.get(sid, (False, None))
                if not seen_any:
                    resolved_cfg: RagCollectionConfig | None = (
                        configs_by_id.get(row.collection_id)
                        if (row.is_active and not row.deleted)
                        else None
                    )
                    result[sid] = (True, resolved_cfg)
                elif existing_cfg is None and row.is_active and not row.deleted:
                    result[sid] = (True, configs_by_id.get(row.collection_id))
            return result

    def get_collection_config(self, collection_id: str) -> RagCollectionConfig | None:
        """Fetch a collection configuration row by primary key."""
        with session_scope(self._session_factory) as session:
            return session.get(RagCollectionConfig, collection_id)

    def get_collection_config_by_name(self, collection_name: str) -> RagCollectionConfig | None:
        """Fetch a collection configuration row by unique Qdrant collection name."""
        with session_scope(self._session_factory) as session:
            return session.scalar(
                select(RagCollectionConfig).where(
                    RagCollectionConfig.collection_name == collection_name
                )
            )

    def activate_collection_config(
        self,
        collection_id: str,
        *,
        counter_scope: str = "global",
    ) -> RagCollectionConfig:
        """Atomically promote collection_id to active while retiring prior configs (#238)."""
        with session_scope(self._session_factory) as session:
            self._increment_counter(session, counter_scope)
            target = session.scalar(
                select(RagCollectionConfig)
                .where(RagCollectionConfig.id == collection_id)
                .with_for_update()
            )
            if target is None:
                raise KeyError(f"Unknown collection configuration '{collection_id}'")
            now = utc_now()
            session.execute(
                update(RagCollectionConfig)
                .where(RagCollectionConfig.id != collection_id)
                .values(is_active=False, updated_at=now)
            )
            target.is_active = True
            target.updated_at = now
            session.flush()
            return target

    def mark_collection_entries_deleted(
        self,
        collection_id: str,
        *,
        counter_scope: str = "global",
    ) -> int:
        """Mark all registry rows in an obsolete collection deleted after cutover (#238)."""
        with session_scope(self._session_factory) as session:
            self._increment_counter(session, counter_scope)
            res = session.execute(
                update(RagIndexRegistry)
                .where(
                    RagIndexRegistry.collection_id == collection_id,
                    RagIndexRegistry.deleted.is_(False),
                )
                .values(deleted=True, is_active=False, index_state="deleted", updated_at=utc_now())
            )
            raw_count = getattr(res, "rowcount", 0)
            return raw_count if isinstance(raw_count, int) else 0

    def list_active_indexed_entries(
        self,
        *,
        school_id: str | None = None,
        space_id: str | None = None,
        document_id: str | None = None,
        version_id: str | None = None,
        collection_id: str | None = None,
    ) -> list[RagIndexRegistry]:
        """List non-deleted active registry entries scoped by school/space/doc/collection."""
        with session_scope(self._session_factory) as session:
            stmt = select(RagIndexRegistry).where(
                RagIndexRegistry.deleted.is_(False),
                RagIndexRegistry.is_active.is_(True),
            )
            if school_id is not None:
                stmt = stmt.where(RagIndexRegistry.school_id == school_id)
            if space_id is not None:
                stmt = stmt.where(RagIndexRegistry.space_id == space_id)
            if document_id is not None:
                stmt = stmt.where(RagIndexRegistry.document_id == document_id)
            if version_id is not None:
                stmt = stmt.where(RagIndexRegistry.version_id == version_id)
            if collection_id is not None:
                stmt = stmt.where(RagIndexRegistry.collection_id == collection_id)
            return list(session.scalars(stmt.order_by(RagIndexRegistry.created_at.asc())))

    def create_or_reuse_reindex_run(
        self,
        *,
        scope: str,
        build_mode: str,
        source_collection_id: str | None,
        target_collection_id: str | None,
        alias_name: str | None = None,
        school_id: str | None = None,
        space_id: str | None = None,
        job_ids: Sequence[str] = (),
        expected_total_jobs: int = 0,
        auto_cutover: bool = True,
        delete_old_collection: bool = True,
        status: str = "queued",
        idempotency_key: str | None = None,
        request_id: str | None = None,
        requested_by_user_id: str | None = None,
        requested_by_role: str | None = None,
    ) -> tuple[RagReindexRun, bool]:
        """Create a reindex run ledger row idempotently or return the existing row (#238)."""
        with session_scope(self._session_factory) as session:
            if idempotency_key:
                existing = session.scalar(
                    select(RagReindexRun).where(RagReindexRun.idempotency_key == idempotency_key)
                )
                if existing is not None:
                    return existing, False
            cleaned_req = (request_id or get_request_id() or "").strip()[:128] or None
            row = RagReindexRun(
                id=str(uuid4()),
                idempotency_key=idempotency_key,
                request_id=cleaned_req,
                scope=scope,
                build_mode=build_mode,
                school_id=school_id,
                space_id=space_id,
                source_collection_id=source_collection_id,
                target_collection_id=target_collection_id,
                alias_name=alias_name,
                status=status,
                auto_cutover=auto_cutover,
                delete_old_collection=delete_old_collection,
                old_collection_deleted=False,
                job_ids=list(job_ids),
                expected_total_jobs=max(0, expected_total_jobs),
                requested_by_user_id=requested_by_user_id,
                requested_by_role=requested_by_role,
            )
            try:
                with session.begin_nested():
                    session.add(row)
                    session.flush()
                return row, True
            except IntegrityError:
                if not idempotency_key:
                    raise
                raced = session.scalar(
                    select(RagReindexRun).where(RagReindexRun.idempotency_key == idempotency_key)
                )
                if raced is None:
                    raise
                return raced, False

    def get_reindex_run(self, reindex_id: str) -> RagReindexRun | None:
        """Fetch a persisted reindex run by id."""
        with session_scope(self._session_factory) as session:
            return session.get(RagReindexRun, reindex_id)

    def get_reindex_run_by_idempotency_key(self, idempotency_key: str) -> RagReindexRun | None:
        """Fetch an existing reindex run by scoped idempotency key."""
        with session_scope(self._session_factory) as session:
            return session.scalar(
                select(RagReindexRun).where(RagReindexRun.idempotency_key == idempotency_key)
            )

    def list_active_blue_green_runs(self) -> list[RagReindexRun]:
        """Return non-terminal blue/green reindex runs awaiting completion or cutover."""
        with session_scope(self._session_factory) as session:
            return list(
                session.scalars(
                    select(RagReindexRun).where(
                        RagReindexRun.build_mode == "blue_green",
                        RagReindexRun.status.in_(
                            ("queued", "running", "ready_to_cutover", "cutting_over")
                        ),
                    )
                )
            )

    def update_reindex_run(
        self,
        reindex_id: str,
        *,
        status: str | None = None,
        job_ids: Sequence[str] | None = None,
        expected_total_jobs: int | None = None,
        old_collection_deleted: bool | None = None,
        cutover_at: datetime | None = None,
        finished_at: datetime | None = None,
        error_code: str | None = None,
        error_message: str | None = None,
    ) -> RagReindexRun:
        """Update tracked job IDs, status, cutover timestamps, or errors on a reindex run."""
        with session_scope(self._session_factory) as session:
            row = session.scalar(
                select(RagReindexRun).where(RagReindexRun.id == reindex_id).with_for_update()
            )
            if row is None:
                raise KeyError(f"Unknown reindex run '{reindex_id}'")
            if status is not None:
                row.status = status
            if job_ids is not None:
                row.job_ids = list(job_ids)
            if expected_total_jobs is not None:
                row.expected_total_jobs = max(0, expected_total_jobs)
            if old_collection_deleted is not None:
                row.old_collection_deleted = old_collection_deleted
            if cutover_at is not None:
                row.cutover_at = _as_utc(cutover_at)
            if finished_at is not None:
                row.finished_at = _as_utc(finished_at)
            if error_code is not None:
                row.error_code = error_code[:64]
            if error_message is not None:
                row.error_message = redact_credentials(error_message)[:2000]
            row.updated_at = utc_now()
            session.flush()
            return row

    def get_jobs_status_summary(self, job_ids: Sequence[str]) -> dict[str, int]:
        """Count indexing jobs by status across a reindex batch (#238)."""
        cleaned = [jid for jid in job_ids if jid]
        counts: dict[str, int] = {
            "pending": 0,
            "running": 0,
            "retrying": 0,
            "available": 0,
            "error": 0,
            "dead_letter": 0,
            "canceled": 0,
        }
        if not cleaned:
            return counts
        with session_scope(self._session_factory) as session:
            rows = list(
                session.execute(
                    select(RagIndexingJob.status, func.count())
                    .where(RagIndexingJob.id.in_(cleaned))
                    .group_by(RagIndexingJob.status)
                )
            )
            for status_val, cnt in rows:
                counts[str(status_val)] = int(cnt)
        return counts
