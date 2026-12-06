"""Alembic migration environment for the Orvia RAG derived-state MySQL store (#214)."""

from __future__ import annotations

import os
from logging.config import fileConfig

from alembic import context
from sqlalchemy.engine import Connection

from orvia_rag.stores.relational_store.engine import (
    create_rag_engine,
    normalize_sqlalchemy_dsn,
)
from orvia_rag.stores.relational_store.models import RagRelationalBase

config = context.config

if config.config_file_name is not None and not bool(
    config.attributes.get("skip_logging_config", False)
):
    fileConfig(config.config_file_name, disable_existing_loggers=False)

target_metadata = RagRelationalBase.metadata


def _resolve_sqlalchemy_url() -> str:
    """Resolve DSN from attributes, ini, or RAG_RELATIONAL_STORE_URL / ORVIA_RAG_MYSQL_DSN."""
    attr_url = config.attributes.get("sqlalchemy_url")
    if isinstance(attr_url, str) and attr_url.strip():
        return normalize_sqlalchemy_dsn(attr_url)

    ini_url = config.get_main_option("sqlalchemy.url")
    if ini_url and ini_url.strip():
        return normalize_sqlalchemy_dsn(ini_url)

    env_dsn = os.getenv("RAG_RELATIONAL_STORE_URL") or os.getenv("ORVIA_RAG_MYSQL_DSN")
    return normalize_sqlalchemy_dsn(env_dsn)


def run_migrations_offline() -> None:
    """Run migrations in 'offline' (--sql) mode without an active database connection."""
    url = _resolve_sqlalchemy_url()
    context.configure(
        url=url,
        target_metadata=target_metadata,
        literal_binds=True,
        compare_type=True,
        compare_server_default=True,
        dialect_opts={"paramstyle": "named"},
    )
    with context.begin_transaction():
        context.run_migrations()


def run_migrations_online() -> None:
    """Run migrations in 'online' mode using an existing connection or pooled engine."""
    provided_connection = config.attributes.get("connection")
    if isinstance(provided_connection, Connection):
        context.configure(
            connection=provided_connection,
            target_metadata=target_metadata,
            compare_type=True,
            compare_server_default=True,
        )
        with context.begin_transaction():
            context.run_migrations()
        return

    engine = create_rag_engine(_resolve_sqlalchemy_url())
    try:
        with engine.connect() as connection:
            context.configure(
                connection=connection,
                target_metadata=target_metadata,
                compare_type=True,
                compare_server_default=True,
            )
            with context.begin_transaction():
                context.run_migrations()
    finally:
        engine.dispose()


if context.is_offline_mode():
    run_migrations_offline()
else:
    run_migrations_online()
