"""Initial derived RAG index state schema (#214).

Stores ONLY derived index state (collection configs, monotonic index counters,
index registry keyed by backend document_id + version_id, and indexing job state).
Never duplicates backend users, documents, document_versions, or ACL tables.

Revision ID: 20261206_0001
Revises: None
Create Date: 2026-12-06 00:01:00+00:00
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "20261206_0001"
down_revision: str | Sequence[str] | None = None
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """Create derived-state RAG tables on an empty MySQL/SQLite database."""
    op.create_table(
        "rag_collection_configs",
        sa.Column("id", sa.String(length=64), nullable=False),
        sa.Column("collection_name", sa.String(length=128), nullable=False),
        sa.Column("config_version", sa.String(length=64), nullable=False),
        sa.Column("embedding_model", sa.String(length=128), nullable=False),
        sa.Column("embedding_dimension", sa.Integer(), nullable=False),
        sa.Column("chunk_size_tokens", sa.Integer(), nullable=False),
        sa.Column("chunk_overlap_tokens", sa.Integer(), nullable=False),
        sa.Column("chunking_strategy", sa.String(length=64), nullable=False),
        sa.Column("prompt_version", sa.String(length=64), nullable=False),
        sa.Column("rerank_model", sa.String(length=128), nullable=True),
        sa.Column("extra_params", sa.JSON(), nullable=False),
        sa.Column("is_active", sa.Boolean(), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
        sa.CheckConstraint(
            "embedding_dimension > 0",
            name="embedding_dimension_positive",
        ),
        sa.CheckConstraint(
            "chunk_size_tokens > 0",
            name="chunk_size_positive",
        ),
        sa.CheckConstraint(
            "chunk_overlap_tokens >= 0",
            name="chunk_overlap_nonnegative",
        ),
        sa.CheckConstraint(
            "chunk_overlap_tokens < chunk_size_tokens",
            name="chunk_overlap_lt_size",
        ),
        sa.PrimaryKeyConstraint("id", name="pk_rag_collection_configs"),
        sa.UniqueConstraint(
            "collection_name",
            name="uq_rag_collection_configs_collection_name",
        ),
        mysql_engine="InnoDB",
        mysql_charset="utf8mb4",
        mysql_collate="utf8mb4_unicode_ci",
    )

    op.create_table(
        "rag_index_counters",
        sa.Column("scope_key", sa.String(length=128), nullable=False),
        sa.Column("current_version", sa.BigInteger(), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
        sa.CheckConstraint(
            "current_version >= 0",
            name="counter_nonnegative",
        ),
        sa.PrimaryKeyConstraint("scope_key", name="pk_rag_index_counters"),
        mysql_engine="InnoDB",
        mysql_charset="utf8mb4",
        mysql_collate="utf8mb4_unicode_ci",
    )

    op.create_table(
        "rag_index_registry",
        sa.Column("id", sa.String(length=64), nullable=False),
        sa.Column("document_id", sa.String(length=64), nullable=False),
        sa.Column("version_id", sa.String(length=64), nullable=False),
        sa.Column("school_id", sa.String(length=64), nullable=False),
        sa.Column("space_id", sa.String(length=64), nullable=False),
        sa.Column("collection_id", sa.String(length=64), nullable=False),
        sa.Column("checksum", sa.String(length=64), nullable=False),
        sa.Column("index_state", sa.String(length=32), nullable=False),
        sa.Column("is_active", sa.Boolean(), nullable=False),
        sa.Column("deleted", sa.Boolean(), nullable=False),
        sa.Column("index_version", sa.BigInteger(), nullable=False),
        sa.Column("page_count", sa.Integer(), nullable=False),
        sa.Column("chunk_count", sa.Integer(), nullable=False),
        sa.Column("last_error_code", sa.String(length=64), nullable=True),
        sa.Column("last_error_message", sa.String(length=2000), nullable=True),
        sa.Column("indexed_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
        sa.CheckConstraint(
            "page_count >= 0",
            name="registry_page_count_nonnegative",
        ),
        sa.CheckConstraint(
            "chunk_count >= 0",
            name="registry_chunk_count_nonnegative",
        ),
        sa.CheckConstraint(
            "index_version >= 0",
            name="registry_index_version_nonnegative",
        ),
        sa.ForeignKeyConstraint(
            ["collection_id"],
            ["rag_collection_configs.id"],
            name="fk_rag_index_registry_collection_id_rag_collection_configs",
            ondelete="RESTRICT",
        ),
        sa.PrimaryKeyConstraint("id", name="pk_rag_index_registry"),
        sa.UniqueConstraint(
            "version_id",
            "collection_id",
            name="uq_rag_registry_version_collection",
        ),
        mysql_engine="InnoDB",
        mysql_charset="utf8mb4",
        mysql_collate="utf8mb4_unicode_ci",
    )
    op.create_index(
        "ix_rag_index_registry_doc_active",
        "rag_index_registry",
        ["document_id", "is_active"],
        unique=False,
    )
    op.create_index(
        "ix_rag_index_registry_space_deleted",
        "rag_index_registry",
        ["space_id", "deleted"],
        unique=False,
    )
    op.create_index(
        "ix_rag_index_registry_state",
        "rag_index_registry",
        ["index_state"],
        unique=False,
    )

    op.create_table(
        "rag_indexing_jobs",
        sa.Column("id", sa.String(length=64), nullable=False),
        sa.Column("idempotency_key", sa.String(length=128), nullable=False),
        sa.Column("request_id", sa.String(length=128), nullable=True),
        sa.Column("action", sa.String(length=32), nullable=False),
        sa.Column("document_id", sa.String(length=64), nullable=False),
        sa.Column("version_id", sa.String(length=64), nullable=False),
        sa.Column("school_id", sa.String(length=64), nullable=False),
        sa.Column("space_id", sa.String(length=64), nullable=False),
        sa.Column("collection_id", sa.String(length=64), nullable=False),
        sa.Column("status", sa.String(length=32), nullable=False),
        sa.Column("attempt_count", sa.Integer(), nullable=False),
        sa.Column("max_attempts", sa.Integer(), nullable=False),
        sa.Column("stage_timings_ms", sa.JSON(), nullable=False),
        sa.Column("page_count", sa.Integer(), nullable=False),
        sa.Column("chunk_count", sa.Integer(), nullable=False),
        sa.Column("ocr_confidence", sa.Float(), nullable=True),
        sa.Column("error_code", sa.String(length=64), nullable=True),
        sa.Column("error_message", sa.String(length=2000), nullable=True),
        sa.Column("worker_id", sa.String(length=128), nullable=True),
        sa.Column("heartbeat_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("started_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("finished_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
        sa.CheckConstraint(
            "attempt_count >= 0",
            name="job_attempts_nonnegative",
        ),
        sa.CheckConstraint(
            "max_attempts >= 1",
            name="job_max_attempts_positive",
        ),
        sa.CheckConstraint(
            "page_count >= 0",
            name="job_page_count_nonnegative",
        ),
        sa.CheckConstraint(
            "chunk_count >= 0",
            name="job_chunk_count_nonnegative",
        ),
        sa.ForeignKeyConstraint(
            ["collection_id"],
            ["rag_collection_configs.id"],
            name="fk_rag_indexing_jobs_collection_id_rag_collection_configs",
            ondelete="RESTRICT",
        ),
        sa.PrimaryKeyConstraint("id", name="pk_rag_indexing_jobs"),
        sa.UniqueConstraint(
            "idempotency_key",
            name="uq_rag_indexing_jobs_idempotency_key",
        ),
        mysql_engine="InnoDB",
        mysql_charset="utf8mb4",
        mysql_collate="utf8mb4_unicode_ci",
    )
    op.create_index(
        "ix_rag_indexing_jobs_version_id",
        "rag_indexing_jobs",
        ["version_id"],
        unique=False,
    )
    op.create_index(
        "ix_rag_indexing_jobs_document_id",
        "rag_indexing_jobs",
        ["document_id"],
        unique=False,
    )
    op.create_index(
        "ix_rag_indexing_jobs_status_created",
        "rag_indexing_jobs",
        ["status", "created_at"],
        unique=False,
    )
    op.create_index(
        "ix_rag_indexing_jobs_request_id",
        "rag_indexing_jobs",
        ["request_id"],
        unique=False,
    )


def downgrade() -> None:
    """Roll back derived-state RAG tables cleanly."""
    op.drop_index("ix_rag_indexing_jobs_request_id", table_name="rag_indexing_jobs")
    op.drop_index("ix_rag_indexing_jobs_status_created", table_name="rag_indexing_jobs")
    op.drop_index("ix_rag_indexing_jobs_document_id", table_name="rag_indexing_jobs")
    op.drop_index("ix_rag_indexing_jobs_version_id", table_name="rag_indexing_jobs")
    op.drop_table("rag_indexing_jobs")

    op.drop_index("ix_rag_index_registry_state", table_name="rag_index_registry")
    op.drop_index("ix_rag_index_registry_space_deleted", table_name="rag_index_registry")
    op.drop_index("ix_rag_index_registry_doc_active", table_name="rag_index_registry")
    op.drop_table("rag_index_registry")

    op.drop_table("rag_index_counters")
    op.drop_table("rag_collection_configs")
