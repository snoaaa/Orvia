"""Derived RAG index state ORM models (#214): zero backend document/user/ACL duplication."""

from datetime import UTC, datetime
from typing import Any
from uuid import uuid4

from sqlalchemy import (
    JSON,
    BigInteger,
    Boolean,
    CheckConstraint,
    DateTime,
    Float,
    ForeignKey,
    Index,
    Integer,
    MetaData,
    String,
    UniqueConstraint,
)
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column

NAMING_CONVENTION: dict[str, str] = {
    "ix": "ix_%(column_0_label)s",
    "uq": "uq_%(table_name)s_%(column_0_name)s",
    "ck": "ck_%(table_name)s_%(constraint_name)s",
    "fk": "fk_%(table_name)s_%(column_0_name)s_%(referred_table_name)s",
    "pk": "pk_%(table_name)s",
}

# Backend-owned tables that must NEVER be duplicated inside the RAG relational schema.
FORBIDDEN_BACKEND_TABLES: frozenset[str] = frozenset(
    {
        "users",
        "schools",
        "roles",
        "groups",
        "spaces",
        "documents",
        "document_versions",
        "document_access",
        "conversations",
        "messages",
        "processing_jobs",
    }
)


def utc_now() -> datetime:
    """Return timezone-aware UTC timestamp for relational columns."""
    return datetime.now(tz=UTC)


_MYSQL_TABLE_OPTS: dict[str, str] = {
    "mysql_engine": "InnoDB",
    "mysql_charset": "utf8mb4",
    "mysql_collate": "utf8mb4_unicode_ci",
}


class RagRelationalBase(DeclarativeBase):
    """Base declarative class with deterministic MySQL/SQLite constraint naming."""

    metadata = MetaData(naming_convention=NAMING_CONVENTION)


class RagCollectionConfig(RagRelationalBase):
    """Configured vector collection & active blue/green indexing parameters (#214, #238)."""

    __tablename__ = "rag_collection_configs"
    __table_args__ = (
        CheckConstraint("embedding_dimension > 0", name="embedding_dimension_positive"),
        CheckConstraint("chunk_size_tokens > 0", name="chunk_size_positive"),
        CheckConstraint("chunk_overlap_tokens >= 0", name="chunk_overlap_nonnegative"),
        CheckConstraint("chunk_overlap_tokens < chunk_size_tokens", name="chunk_overlap_lt_size"),
        _MYSQL_TABLE_OPTS,
    )

    id: Mapped[str] = mapped_column(String(64), primary_key=True, default=lambda: str(uuid4()))
    collection_name: Mapped[str] = mapped_column(String(128), nullable=False, unique=True)
    config_version: Mapped[str] = mapped_column(String(64), nullable=False)
    embedding_model: Mapped[str] = mapped_column(String(128), nullable=False)
    embedding_dimension: Mapped[int] = mapped_column(Integer, nullable=False)
    chunk_size_tokens: Mapped[int] = mapped_column(Integer, nullable=False)
    chunk_overlap_tokens: Mapped[int] = mapped_column(Integer, nullable=False)
    chunking_strategy: Mapped[str] = mapped_column(
        String(64), nullable=False, default="ragflow_layout_v1"
    )
    prompt_version: Mapped[str] = mapped_column(String(64), nullable=False)
    rerank_model: Mapped[str | None] = mapped_column(String(128), nullable=True)
    extra_params: Mapped[dict[str, Any]] = mapped_column(JSON, nullable=False, default=dict)
    is_active: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, default=utc_now
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, default=utc_now, onupdate=utc_now
    )


class RagIndexCounter(RagRelationalBase):
    """Monotonic index version counter used for atomic vector generation tracking (#214, #233)."""

    __tablename__ = "rag_index_counters"
    __table_args__ = (
        CheckConstraint("current_version >= 0", name="counter_nonnegative"),
        _MYSQL_TABLE_OPTS,
    )

    scope_key: Mapped[str] = mapped_column(String(128), primary_key=True)
    current_version: Mapped[int] = mapped_column(BigInteger, nullable=False, default=0)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, default=utc_now, onupdate=utc_now
    )


class RagIndexRegistry(RagRelationalBase):
    """Derived per-version index status keyed by backend document_id and version_id (#214, #236)."""

    __tablename__ = "rag_index_registry"
    __table_args__ = (
        UniqueConstraint(
            "version_id",
            "collection_id",
            name="uq_rag_registry_version_collection",
        ),
        Index("ix_rag_index_registry_doc_active", "document_id", "is_active"),
        Index("ix_rag_index_registry_space_deleted", "space_id", "deleted"),
        Index("ix_rag_index_registry_state", "index_state"),
        CheckConstraint("page_count >= 0", name="registry_page_count_nonnegative"),
        CheckConstraint("chunk_count >= 0", name="registry_chunk_count_nonnegative"),
        CheckConstraint("index_version >= 0", name="registry_index_version_nonnegative"),
        _MYSQL_TABLE_OPTS,
    )

    id: Mapped[str] = mapped_column(String(64), primary_key=True, default=lambda: str(uuid4()))
    document_id: Mapped[str] = mapped_column(String(64), nullable=False)
    version_id: Mapped[str] = mapped_column(String(64), nullable=False)
    school_id: Mapped[str] = mapped_column(String(64), nullable=False)
    space_id: Mapped[str] = mapped_column(String(64), nullable=False)
    collection_id: Mapped[str] = mapped_column(
        String(64),
        ForeignKey("rag_collection_configs.id", ondelete="RESTRICT"),
        nullable=False,
    )
    checksum: Mapped[str] = mapped_column(String(64), nullable=False)
    index_state: Mapped[str] = mapped_column(String(32), nullable=False, default="pending")
    is_active: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    deleted: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    index_version: Mapped[int] = mapped_column(BigInteger, nullable=False, default=0)
    page_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    chunk_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    embedding_model: Mapped[str | None] = mapped_column(String(128), nullable=True)
    embedding_model_version: Mapped[str | None] = mapped_column(String(64), nullable=True)
    embedding_dimension: Mapped[int | None] = mapped_column(Integer, nullable=True)
    last_error_code: Mapped[str | None] = mapped_column(String(64), nullable=True)
    last_error_message: Mapped[str | None] = mapped_column(String(2000), nullable=True)
    indexed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, default=utc_now
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, default=utc_now, onupdate=utc_now
    )


class RagIndexingJob(RagRelationalBase):
    """Durable async worker job ledger & stage timings (#214, #225, #226)."""

    __tablename__ = "rag_indexing_jobs"
    __table_args__ = (
        Index("ix_rag_indexing_jobs_version_id", "version_id"),
        Index("ix_rag_indexing_jobs_document_id", "document_id"),
        Index("ix_rag_indexing_jobs_status_created", "status", "created_at"),
        Index("ix_rag_indexing_jobs_request_id", "request_id"),
        CheckConstraint("attempt_count >= 0", name="job_attempts_nonnegative"),
        CheckConstraint("max_attempts >= 1", name="job_max_attempts_positive"),
        CheckConstraint("page_count >= 0", name="job_page_count_nonnegative"),
        CheckConstraint("chunk_count >= 0", name="job_chunk_count_nonnegative"),
        _MYSQL_TABLE_OPTS,
    )

    id: Mapped[str] = mapped_column(String(64), primary_key=True, default=lambda: str(uuid4()))
    idempotency_key: Mapped[str] = mapped_column(String(128), nullable=False, unique=True)
    request_id: Mapped[str | None] = mapped_column(String(128), nullable=True)
    action: Mapped[str] = mapped_column(String(32), nullable=False, default="index")
    document_id: Mapped[str] = mapped_column(String(64), nullable=False)
    version_id: Mapped[str] = mapped_column(String(64), nullable=False)
    school_id: Mapped[str] = mapped_column(String(64), nullable=False)
    space_id: Mapped[str] = mapped_column(String(64), nullable=False)
    collection_id: Mapped[str] = mapped_column(
        String(64),
        ForeignKey("rag_collection_configs.id", ondelete="RESTRICT"),
        nullable=False,
    )
    status: Mapped[str] = mapped_column(String(32), nullable=False, default="pending")
    attempt_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    max_attempts: Mapped[int] = mapped_column(Integer, nullable=False, default=3)
    stage_timings_ms: Mapped[dict[str, float]] = mapped_column(JSON, nullable=False, default=dict)
    page_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    chunk_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    ocr_confidence: Mapped[float | None] = mapped_column(Float, nullable=True)
    error_code: Mapped[str | None] = mapped_column(String(64), nullable=True)
    error_message: Mapped[str | None] = mapped_column(String(2000), nullable=True)
    worker_id: Mapped[str | None] = mapped_column(String(128), nullable=True)
    heartbeat_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    started_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    finished_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, default=utc_now
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, default=utc_now, onupdate=utc_now
    )


class RagStatusCallbackOutbox(RagRelationalBase):
    """Durable FIFO per-job outbox guaranteeing in-order status delivery (#234)."""

    __tablename__ = "rag_status_callbacks"
    __table_args__ = (
        UniqueConstraint(
            "job_id",
            "sequence_no",
            name="uq_rag_status_cb_job_seq",
        ),
        Index(
            "ix_rag_status_callbacks_delivery_due",
            "delivery_state",
            "next_retry_at",
        ),
        Index("ix_rag_status_callbacks_version_id", "version_id"),
        CheckConstraint("sequence_no >= 1", name="cb_sequence_positive"),
        CheckConstraint("attempt_count >= 0", name="cb_attempts_nonnegative"),
        _MYSQL_TABLE_OPTS,
    )

    id: Mapped[str] = mapped_column(String(64), primary_key=True, default=lambda: str(uuid4()))
    job_id: Mapped[str] = mapped_column(
        String(64),
        ForeignKey("rag_indexing_jobs.id", ondelete="CASCADE"),
        nullable=False,
    )
    sequence_no: Mapped[int] = mapped_column(Integer, nullable=False)
    request_id: Mapped[str | None] = mapped_column(String(128), nullable=True)
    document_id: Mapped[str] = mapped_column(String(64), nullable=False)
    version_id: Mapped[str] = mapped_column(String(64), nullable=False)
    status: Mapped[str] = mapped_column(String(32), nullable=False)
    is_terminal: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    payload_json: Mapped[dict[str, Any]] = mapped_column(JSON, nullable=False)
    delivery_state: Mapped[str] = mapped_column(String(32), nullable=False, default="pending")
    attempt_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    next_retry_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, default=utc_now
    )
    delivered_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    last_http_status: Mapped[int | None] = mapped_column(Integer, nullable=True)
    last_error: Mapped[str | None] = mapped_column(String(512), nullable=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, default=utc_now
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, default=utc_now, onupdate=utc_now
    )


class RagReindexRun(RagRelationalBase):
    """Tracks document/space/collection reindex batches and blue/green cutovers (#238)."""

    __tablename__ = "rag_reindex_runs"
    __table_args__ = (
        Index("ix_rag_reindex_runs_status_created", "status", "created_at"),
        Index("ix_rag_reindex_runs_school_id", "school_id"),
        CheckConstraint("expected_total_jobs >= 0", name="reindex_expected_jobs_nonnegative"),
        _MYSQL_TABLE_OPTS,
    )

    id: Mapped[str] = mapped_column(String(64), primary_key=True, default=lambda: str(uuid4()))
    idempotency_key: Mapped[str | None] = mapped_column(String(128), nullable=True, unique=True)
    request_id: Mapped[str | None] = mapped_column(String(128), nullable=True)
    scope: Mapped[str] = mapped_column(String(32), nullable=False)
    build_mode: Mapped[str] = mapped_column(String(32), nullable=False, default="in_place")
    school_id: Mapped[str | None] = mapped_column(String(64), nullable=True)
    space_id: Mapped[str | None] = mapped_column(String(64), nullable=True)
    source_collection_id: Mapped[str | None] = mapped_column(
        String(64),
        ForeignKey("rag_collection_configs.id", ondelete="SET NULL"),
        nullable=True,
    )
    target_collection_id: Mapped[str | None] = mapped_column(
        String(64),
        ForeignKey("rag_collection_configs.id", ondelete="SET NULL"),
        nullable=True,
    )
    alias_name: Mapped[str | None] = mapped_column(String(128), nullable=True)
    status: Mapped[str] = mapped_column(String(32), nullable=False, default="queued")
    auto_cutover: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True)
    delete_old_collection: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True)
    old_collection_deleted: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    job_ids: Mapped[list[str]] = mapped_column(JSON, nullable=False, default=list)
    expected_total_jobs: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    requested_by_user_id: Mapped[str | None] = mapped_column(String(64), nullable=True)
    requested_by_role: Mapped[str | None] = mapped_column(String(32), nullable=True)
    error_code: Mapped[str | None] = mapped_column(String(64), nullable=True)
    error_message: Mapped[str | None] = mapped_column(String(2000), nullable=True)
    cutover_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    finished_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, default=utc_now
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, default=utc_now, onupdate=utc_now
    )
