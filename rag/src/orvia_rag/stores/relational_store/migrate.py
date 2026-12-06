"""Programmatic and CLI Alembic runner for the derived RAG MySQL store (#214)."""

from __future__ import annotations

import argparse
import contextlib
import io
import os
from collections.abc import Sequence
from pathlib import Path

from alembic import command
from alembic.config import Config
from alembic.runtime.migration import MigrationContext
from alembic.script import ScriptDirectory

from orvia_rag.stores.relational_store.engine import (
    create_rag_engine,
    normalize_sqlalchemy_dsn,
)
from orvia_rag.support.observability import (
    bind_request_id,
    configure_logging,
    get_logger,
    log_stage,
    redact_credentials,
)

_LOGGER = get_logger(__name__)


def _migrations_dir() -> Path:
    return Path(__file__).resolve().parent / "migrations"


def _default_ini_path() -> Path | None:
    candidate = Path(__file__).resolve().parents[3] / "alembic.ini"
    return candidate if candidate.is_file() else None


def resolve_migration_dsn(dsn: str | None = None) -> str:
    """Resolve and validate the target MySQL/SQLite DSN from argument or environment."""
    raw = (
        dsn
        if dsn is not None
        else (os.getenv("RAG_RELATIONAL_STORE_URL") or os.getenv("ORVIA_RAG_MYSQL_DSN"))
    )
    return normalize_sqlalchemy_dsn(raw)


def build_alembic_config(
    dsn: str | None = None,
    *,
    ini_path: Path | None = None,
    stdout: io.StringIO | None = None,
) -> Config:
    """Construct an Alembic Config bound cleanly to the packaged migrations directory."""
    resolved_ini = ini_path if ini_path is not None else _default_ini_path()
    file_arg = str(resolved_ini) if resolved_ini is not None else None
    cfg = Config(file_=file_arg, stdout=stdout) if stdout is not None else Config(file_=file_arg)
    cfg.set_main_option("script_location", str(_migrations_dir()))
    cfg.attributes["skip_logging_config"] = True
    if dsn is not None:
        cfg.attributes["sqlalchemy_url"] = normalize_sqlalchemy_dsn(dsn)
    return cfg


def get_head_revision() -> str | None:
    """Return the latest Alembic head revision packaged in migrations/versions."""
    script = ScriptDirectory.from_config(build_alembic_config())
    return script.get_current_head()


def get_current_revision(dsn: str | None = None) -> str | None:
    """Inspect the active Alembic revision stored in the target database."""
    resolved = resolve_migration_dsn(dsn)
    engine = create_rag_engine(resolved)
    try:
        with engine.connect() as connection:
            context = MigrationContext.configure(connection)
            return context.get_current_revision()
    finally:
        engine.dispose()


def run_upgrade(dsn: str | None = None, *, revision: str = "head") -> str | None:
    """Apply Alembic migrations forward up to `revision` (default: head)."""
    resolved = resolve_migration_dsn(dsn)
    safe_dsn = redact_credentials(resolved)
    with log_stage(
        _LOGGER,
        "rag_db_migrate",
        extra={"action": "upgrade", "target_revision": revision, "dsn": safe_dsn},
    ):
        command.upgrade(build_alembic_config(resolved), revision)
        return get_current_revision(resolved)


def run_downgrade(dsn: str | None = None, *, revision: str = "base") -> str | None:
    """Roll back Alembic migrations down to `revision` (default: base)."""
    resolved = resolve_migration_dsn(dsn)
    safe_dsn = redact_credentials(resolved)
    with log_stage(
        _LOGGER,
        "rag_db_migrate",
        extra={"action": "downgrade", "target_revision": revision, "dsn": safe_dsn},
    ):
        command.downgrade(build_alembic_config(resolved), revision)
        return get_current_revision(resolved)


def render_upgrade_sql(
    dsn: str = "mysql://orvia:secret@localhost:3306/orvia_rag",
    *,
    revision: str = "head",
) -> str:
    """Render offline SQL DDL statements (--sql) without connecting to a server."""
    buffer = io.StringIO()
    cfg = build_alembic_config(dsn, stdout=buffer)
    with contextlib.redirect_stdout(buffer):
        command.upgrade(cfg, revision, sql=True)
    return buffer.getvalue()


def main(argv: Sequence[str] | None = None) -> int:
    """CLI entrypoint (`orvia-rag-db`) for repeatable schema upgrades and rollbacks."""
    parser = argparse.ArgumentParser(
        prog="orvia-rag-db",
        description="Manage Orvia RAG derived-state relational migrations.",
    )
    parser.add_argument(
        "--dsn",
        default=None,
        help="Target database DSN (defaults to RAG_RELATIONAL_STORE_URL or ORVIA_RAG_MYSQL_DSN).",
    )
    parser.add_argument(
        "--request-id",
        default=None,
        help="Optional correlation request_id attached to structured migration logs.",
    )
    subparsers = parser.add_subparsers(dest="command", required=True)

    upgrade_parser = subparsers.add_parser("upgrade", help="Upgrade database schema.")
    upgrade_parser.add_argument("--revision", default="head")

    downgrade_parser = subparsers.add_parser("downgrade", help="Downgrade database schema.")
    downgrade_parser.add_argument("--revision", default="base")

    subparsers.add_parser("current", help="Print current applied Alembic revision.")

    sql_parser = subparsers.add_parser("sql", help="Render offline upgrade SQL DDL.")
    sql_parser.add_argument("--revision", default="head")

    args = parser.parse_args(list(argv) if argv is not None else None)
    configure_logging()

    with bind_request_id(args.request_id):
        if args.command == "upgrade":
            current = run_upgrade(args.dsn, revision=args.revision)
            print(current or "base")
            return 0
        if args.command == "downgrade":
            current = run_downgrade(args.dsn, revision=args.revision)
            print(current or "base")
            return 0
        if args.command == "current":
            current = get_current_revision(args.dsn)
            print(current or "base")
            return 0
        if args.command == "sql":
            target_dsn = (
                args.dsn
                or os.getenv("RAG_RELATIONAL_STORE_URL")
                or os.getenv("ORVIA_RAG_MYSQL_DSN")
                or "mysql://orvia:redacted@localhost:3306/orvia_rag"
            )
            print(render_upgrade_sql(target_dsn, revision=args.revision))
            return 0

    return 1


if __name__ == "__main__":
    raise SystemExit(main())
