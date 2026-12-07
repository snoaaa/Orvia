"""Add embedding model/version/dimension tracking columns to rag_index_registry (#232).

Revision ID: 20261207_0003
Revises: 20261207_0002
Create Date: 2026-12-07 00:03:00+00:00
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "20261207_0003"
down_revision: str | Sequence[str] | None = "20261207_0002"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """Add nullable embedding model, version, and dimension columns to rag_index_registry."""
    with op.batch_alter_table("rag_index_registry") as batch_op:
        batch_op.add_column(sa.Column("embedding_model", sa.String(length=128), nullable=True))
        batch_op.add_column(
            sa.Column("embedding_model_version", sa.String(length=64), nullable=True)
        )
        batch_op.add_column(sa.Column("embedding_dimension", sa.Integer(), nullable=True))


def downgrade() -> None:
    """Remove embedding tracking columns from rag_index_registry cleanly."""
    with op.batch_alter_table("rag_index_registry") as batch_op:
        batch_op.drop_column("embedding_dimension")
        batch_op.drop_column("embedding_model_version")
        batch_op.drop_column("embedding_model")
