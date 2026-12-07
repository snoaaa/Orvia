"""Add durable status callback outbox table for ordered worker reporting (#234).

Revision ID: 20261207_0002
Revises: 20261206_0001
Create Date: 2026-12-07 00:02:00+00:00
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "20261207_0002"
down_revision: str | Sequence[str] | None = "20261206_0001"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """Create the rag_status_callbacks outbox table."""
    op.create_table(
        "rag_status_callbacks",
        sa.Column("id", sa.String(length=64), nullable=False),
        sa.Column("job_id", sa.String(length=64), nullable=False),
        sa.Column("sequence_no", sa.Integer(), nullable=False),
        sa.Column("request_id", sa.String(length=128), nullable=True),
        sa.Column("document_id", sa.String(length=64), nullable=False),
        sa.Column("version_id", sa.String(length=64), nullable=False),
        sa.Column("status", sa.String(length=32), nullable=False),
        sa.Column("is_terminal", sa.Boolean(), nullable=False),
        sa.Column("payload_json", sa.JSON(), nullable=False),
        sa.Column("delivery_state", sa.String(length=32), nullable=False),
        sa.Column("attempt_count", sa.Integer(), nullable=False),
        sa.Column("next_retry_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("delivered_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("last_http_status", sa.Integer(), nullable=True),
        sa.Column("last_error", sa.String(length=512), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
        sa.CheckConstraint("sequence_no >= 1", name="cb_sequence_positive"),
        sa.CheckConstraint("attempt_count >= 0", name="cb_attempts_nonnegative"),
        sa.ForeignKeyConstraint(
            ["job_id"],
            ["rag_indexing_jobs.id"],
            name="fk_rag_status_callbacks_job_id_rag_indexing_jobs",
            ondelete="CASCADE",
        ),
        sa.PrimaryKeyConstraint("id", name="pk_rag_status_callbacks"),
        sa.UniqueConstraint("job_id", "sequence_no", name="uq_rag_status_cb_job_seq"),
        mysql_engine="InnoDB",
        mysql_charset="utf8mb4",
        mysql_collate="utf8mb4_unicode_ci",
    )
    op.create_index(
        "ix_rag_status_callbacks_delivery_due",
        "rag_status_callbacks",
        ["delivery_state", "next_retry_at"],
        unique=False,
    )
    op.create_index(
        "ix_rag_status_callbacks_version_id",
        "rag_status_callbacks",
        ["version_id"],
        unique=False,
    )


def downgrade() -> None:
    """Drop the rag_status_callbacks outbox table cleanly."""
    op.drop_index("ix_rag_status_callbacks_version_id", table_name="rag_status_callbacks")
    op.drop_index("ix_rag_status_callbacks_delivery_due", table_name="rag_status_callbacks")
    op.drop_table("rag_status_callbacks")
