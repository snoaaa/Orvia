"""SQLAlchemy engine and session management for the RAG derived MySQL store (#214)."""

from collections.abc import Iterator
from contextlib import contextmanager

from sqlalchemy import Engine, create_engine, event
from sqlalchemy.engine import make_url
from sqlalchemy.orm import Session, sessionmaker

from orvia_rag.support.observability import redact_credentials

_ALLOWED_DIALECTS = frozenset({"mysql+pymysql", "sqlite", "sqlite+pysqlite"})


def normalize_sqlalchemy_dsn(raw_dsn: str | None) -> str:
    """Normalize mysql:// and mysql+aiomysql:// DSNs to mysql+pymysql:// safely."""
    if raw_dsn is None or not raw_dsn.strip():
        raise ValueError("Relational store DSN cannot be empty")
    cleaned = raw_dsn.strip()
    if cleaned.startswith("mysql://"):
        cleaned = f"mysql+pymysql://{cleaned[len('mysql://') :]}"
    elif cleaned.startswith("mysql+aiomysql://"):
        cleaned = f"mysql+pymysql://{cleaned[len('mysql+aiomysql://') :]}"

    try:
        parsed = make_url(cleaned)
    except Exception as exc:
        safe_msg = redact_credentials(str(exc))
        raise ValueError(f"Invalid relational store DSN: {safe_msg}") from exc

    if parsed.drivername not in _ALLOWED_DIALECTS:
        allowed = ", ".join(sorted(_ALLOWED_DIALECTS))
        raise ValueError(
            f"Unsupported relational store driver '{parsed.drivername}' (expected: {allowed})"
        )
    return cleaned


def create_rag_engine(raw_dsn: str | None, *, echo: bool = False) -> Engine:
    """Create a SQLAlchemy Engine configured cleanly for MySQL (PyMySQL) or SQLite."""
    normalized = normalize_sqlalchemy_dsn(raw_dsn)
    url = make_url(normalized)

    if url.get_backend_name() == "sqlite":
        engine = create_engine(
            normalized,
            echo=echo,
            future=True,
            connect_args={"timeout": 15.0, "check_same_thread": False},
        )
        is_file_db = (url.database or "") not in {"", ":memory:"}

        @event.listens_for(engine, "connect")
        def _configure_sqlite_connection(dbapi_connection: object, _record: object) -> None:
            cursor = dbapi_connection.cursor()  # type: ignore[attr-defined]
            cursor.execute("PRAGMA foreign_keys=ON")
            cursor.execute("PRAGMA busy_timeout=15000")
            if is_file_db:
                cursor.execute("PRAGMA journal_mode=WAL")
            cursor.close()

        return engine

    return create_engine(
        normalized,
        echo=echo,
        pool_pre_ping=True,
        pool_recycle=1800,
        future=True,
    )


def create_session_factory(engine: Engine) -> sessionmaker[Session]:
    """Build a reusable SQLAlchemy Session factory without expiring committed attributes."""
    return sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)


@contextmanager
def session_scope(factory: sessionmaker[Session]) -> Iterator[Session]:
    """Provide a transactional SQLAlchemy session with automatic commit/rollback."""
    session = factory()
    try:
        yield session
        session.commit()
    except Exception:
        session.rollback()
        raise
    finally:
        session.close()
