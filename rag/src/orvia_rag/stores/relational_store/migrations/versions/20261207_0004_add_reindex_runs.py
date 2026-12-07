"""Add rag_reindex_runs table for collection/space/version reindex tracking (#238).

Revision ID: 20261207_0004
Revises: 20261207_0003
Create Date: 2026-12-07 00:04:00+00:00
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "20261207_0004"
down_revision: str | Sequence[str] | None = "20261207_0003"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """Create rag_reindex_runs tracking table for blue/green and scoped rebuilds."""
    op.create_table(
        "rag_reindex_runs",
        sa.Column("id", sa.String(length=64), nullable=False),
        sa.Column("idempotency_key", sa.String(length=128), nullable=True),
        sa.Column("request_id", sa.String(length=128), nullable=True),
        sa.Column("scope", sa.String(length=32), nullable=False),
        sa.Column("build_mode", sa.String(length=32), nullable=False),
        sa.Column("school_id", sa.String(length=64), nullable=True),
        sa.Column("space_id", sa.String(length=64), nullable=True),
        sa.Column("source_collection_id", sa.String(length=64), nullable=True),
        sa.Column("target_collection_id", sa.String(length=64), nullable=True),
        sa.Column("alias_name", sa.String(length=128), nullable=True),
        sa.Column("status", sa.String(length=32), nullable=False),
        sa.Column("auto_cutover", sa.Boolean(), nullable=False),
        sa.Column("delete_old_collection", sa.Boolean(), nullable=False),
        sa.Column("old_collection_deleted", sa.Boolean(), nullable=False),
        sa.Column("job_ids", sa.JSON(), nullable=False),
        sa.Column("expected_total_jobs", sa.Integer(), nullable=False),
        sa.Column("requested_by_user_id", sa.String(length=64), nullable=True),
        sa.Column("requested_by_role", sa.String(length=32), nullable=True),
        sa.Column("error_code", sa.String(length=64), nullable=True),
        sa.Column("error_message", sa.String(length=2000), nullable=True),
        sa.Column("cutover_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("finished_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
        sa.CheckConstraint(
            "expected_total_jobs >= 0",
            name="reindex_expected_jobs_nonnegative",
        ),
        sa.ForeignKeyConstraint(
            ["source_collection_id"],
            ["rag_collection_configs.id"],
            name="fk_rag_reindex_runs_source_collection_id_rag_collection_configs",
            ondelete="SET NULL",
        ),
        sa.ForeignKeyConstraint(
            ["target_collection_id"],
            ["rag_collection_configs.id"],
            name="fk_rag_reindex_runs_target_collection_id_rag_collection_configs",
            ondelete="SET NULL",
        ),
        sa.PrimaryKeyConstraint("id", name="pk_rag_reindex_runs"),
        sa.UniqueConstraint("idempotency_key", name="uq_rag_reindex_runs_idempotency_key"),
        mysql_engine="InnoDB",
        mysql_charset="utf8mb4",
        mysql_collate="utf8mb4_unicode_ci",
    )
    op.create_index(
        "ix_rag_reindex_runs_status_created",
        "rag_reindex_runs",
        ["status", "created_at"],
        unique=False,
    )
    op.create_index(
        "ix_rag_reindex_runs_school_id",
        "rag_reindex_runs",
        ["school_id"],
        unique=False,
    )


def downgrade() -> None:
    """Drop rag_reindex_runs cleanly."""
    op.drop_index("ix_rag_reindex_runs_school_id", table_name="rag_reindex_runs")
    op.drop_index("ix_rag_reindex_runs_status_created", table_name="rag_reindex_runs")
    op.drop_table("rag_reindex_runs")
