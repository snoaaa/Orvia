"""Tests for the derived RAG relational store schema, Alembic migrations, and repository (#214)."""

from __future__ import annotations

import json
from pathlib import Path

import pytest
from alembic.autogenerate import compare_metadata
from alembic.migration import MigrationContext
from sqlalchemy import inspect, select
from sqlalchemy.exc import IntegrityError

from orvia_rag.stores.relational_store import (
    FORBIDDEN_BACKEND_TABLES,
    RagCollectionConfig,
    RagIndexRegistry,
    RagRelationalBase,
    RelationalStoreProbe,
    RelationalStoreRepository,
    create_rag_engine,
    create_session_factory,
    get_current_revision,
    get_head_revision,
    normalize_sqlalchemy_dsn,
    render_upgrade_sql,
    resolve_migration_dsn,
    run_downgrade,
    run_upgrade,
    session_scope,
    verify_derived_schema_tables,
)
from orvia_rag.stores.relational_store.migrate import main as migrate_main
from orvia_rag.support.observability import bind_request_id


def _sqlite_dsn(db_path: Path) -> str:
    return f"sqlite:///{db_path.as_posix()}"


def test_normalize_sqlalchemy_dsn_handles_mysql_and_redacts_errors(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    assert (
        normalize_sqlalchemy_dsn("mysql://rag_user:secret@mysql-rag:3306/orvia_rag")
        == "mysql+pymysql://rag_user:secret@mysql-rag:3306/orvia_rag"
    )
    assert (
        normalize_sqlalchemy_dsn("mysql+aiomysql://rag_user:secret@mysql-rag:3306/orvia_rag")
        == "mysql+pymysql://rag_user:secret@mysql-rag:3306/orvia_rag"
    )
    assert normalize_sqlalchemy_dsn("sqlite:///:memory:") == "sqlite:///:memory:"

    monkeypatch.setenv("ORVIA_RAG_MYSQL_DSN", "mysql://alias:pw@host:3306/orvia_rag")
    monkeypatch.setenv("RAG_RELATIONAL_STORE_URL", "mysql://primary:pw@host:3306/orvia_rag")
    assert resolve_migration_dsn() == "mysql+pymysql://primary:pw@host:3306/orvia_rag"
    monkeypatch.delenv("RAG_RELATIONAL_STORE_URL")
    assert resolve_migration_dsn() == "mysql+pymysql://alias:pw@host:3306/orvia_rag"

    with pytest.raises(ValueError, match="cannot be empty"):
        normalize_sqlalchemy_dsn("   ")

    with pytest.raises(ValueError, match="Unsupported relational store driver"):
        normalize_sqlalchemy_dsn("postgresql://rag_user:topsecret@localhost:5432/orvia")

    with pytest.raises(ValueError) as exc_info:
        normalize_sqlalchemy_dsn("not a valid dsn://user:hiddenpw@bad host")
    assert "hiddenpw" not in str(exc_info.value)


def test_alembic_upgrade_downgrade_repeatability_and_zero_drift(tmp_path: Path) -> None:
    dsn = _sqlite_dsn(tmp_path / "derived_store.db")

    assert get_current_revision(dsn) is None
    head = get_head_revision()
    assert head == "20261207_0004"

    applied = run_upgrade(dsn)
    assert applied == head
    assert get_current_revision(dsn) == head

    # Verify zero forbidden backend domain tables exist physically or in metadata.
    assert FORBIDDEN_BACKEND_TABLES.isdisjoint(RagRelationalBase.metadata.tables.keys())
    engine = create_rag_engine(dsn)
    try:
        tables = set(inspect(engine).get_table_names())
        assert tables == {
            "alembic_version",
            "rag_collection_configs",
            "rag_index_counters",
            "rag_index_registry",
            "rag_indexing_jobs",
            "rag_reindex_runs",
            "rag_status_callbacks",
        }
        assert FORBIDDEN_BACKEND_TABLES.isdisjoint(tables)

        # Verify Alembic migration has zero metadata drift vs SQLAlchemy models.
        with engine.connect() as conn:
            mc = MigrationContext.configure(
                conn,
                opts={"compare_type": True, "compare_server_default": True},
            )
            diff = compare_metadata(mc, RagRelationalBase.metadata)
            assert diff == []
    finally:
        engine.dispose()

    # Repeating upgrade at head must remain a safe no-op.
    assert run_upgrade(dsn) == head

    # Clean rollback to base removes all derived RAG tables.
    reverted = run_downgrade(dsn, revision="base")
    assert reverted is None
    engine_after_down = create_rag_engine(dsn)
    try:
        remaining = set(inspect(engine_after_down).get_table_names())
        assert not any(name.startswith("rag_") for name in remaining)
    finally:
        engine_after_down.dispose()

    # Re-upgrading an emptied database must be cleanly repeatable.
    assert run_upgrade(dsn) == head


def test_render_offline_mysql_upgrade_sql_contains_derived_tables_only() -> None:
    ddl = render_upgrade_sql("mysql://rag_user:supersecret@localhost:3306/orvia_rag")
    assert "CREATE TABLE rag_collection_configs" in ddl
    assert "CREATE TABLE rag_index_counters" in ddl
    assert "CREATE TABLE rag_index_registry" in ddl
    assert "CREATE TABLE rag_indexing_jobs" in ddl
    assert "CREATE TABLE rag_status_callbacks" in ddl
    assert "CREATE TABLE rag_reindex_runs" in ddl
    assert "uq_rag_registry_version_collection" in ddl
    assert "ck_rag_collection_configs_embedding_dimension_positive" in ddl
    assert "ck_rag_collection_configs_ck_" not in ddl
    assert "ENGINE=InnoDB" in ddl
    assert "utf8mb4_unicode_ci" in ddl
    for forbidden in FORBIDDEN_BACKEND_TABLES:
        assert f"CREATE TABLE {forbidden}" not in ddl


def test_repository_configs_counters_jobs_and_atomic_version_activation(tmp_path: Path) -> None:
    dsn = _sqlite_dsn(tmp_path / "repo.db")
    run_upgrade(dsn)

    engine = create_rag_engine(dsn)
    try:
        repo = RelationalStoreRepository(create_session_factory(engine))
        assert set(repo.list_table_names()) == {
            "alembic_version",
            "rag_collection_configs",
            "rag_index_counters",
            "rag_index_registry",
            "rag_indexing_jobs",
            "rag_reindex_runs",
            "rag_status_callbacks",
        }

        cfg_blue = repo.upsert_collection_config(
            collection_name="orvia_chunks_v1",
            config_version="v1",
            embedding_model="BAAI/bge-m3",
            embedding_dimension=1024,
            chunk_size_tokens=512,
            chunk_overlap_tokens=64,
            prompt_version="prompt-v1",
            activate=True,
        )
        cfg_green = repo.upsert_collection_config(
            collection_name="orvia_chunks_v2",
            config_version="v2",
            embedding_model="BAAI/bge-m3",
            embedding_dimension=1024,
            chunk_size_tokens=384,
            chunk_overlap_tokens=48,
            prompt_version="prompt-v2",
            activate=True,
        )
        active = repo.get_active_collection_config()
        assert active is not None
        assert active.id == cfg_green.id
        with session_scope(create_session_factory(engine)) as session:
            blue_row = session.get(RagCollectionConfig, cfg_blue.id)
            assert blue_row is not None
            assert blue_row.is_active is False

        # CheckConstraint blocks invalid chunk overlap >= chunk size.
        with pytest.raises(IntegrityError):
            repo.upsert_collection_config(
                collection_name="invalid_overlap",
                config_version="v-bad",
                embedding_model="BAAI/bge-m3",
                embedding_dimension=1024,
                chunk_size_tokens=256,
                chunk_overlap_tokens=256,
                prompt_version="prompt-v1",
            )

        # Monotonic counter advances cleanly.
        assert repo.get_current_index_version() == 0
        assert repo.next_index_version() == 1
        assert repo.next_index_version() == 2
        assert repo.get_current_index_version() == 2

        # Idempotent job creation captures active request_id and merges timings/redacts errors.
        with bind_request_id("req-job-214"):
            job1, created1 = repo.create_or_reuse_indexing_job(
                idempotency_key="doc-1:ver-1:index",
                action="index",
                document_id="doc-1",
                version_id="ver-1",
                school_id="school-1",
                space_id="space-1",
                collection_id=cfg_green.id,
                max_attempts=2,
            )
        job2, created2 = repo.create_or_reuse_indexing_job(
            idempotency_key="doc-1:ver-1:index",
            action="index",
            document_id="doc-1",
            version_id="ver-1",
            school_id="school-1",
            space_id="space-1",
            collection_id=cfg_green.id,
        )
        assert created1 is True
        assert created2 is False
        assert job1.id == job2.id
        assert job1.request_id == "req-job-214"

        claimed1 = repo.claim_indexing_job(job1.id, worker_id="worker-1")
        assert claimed1.attempt_count == 1
        assert claimed1.status == "running"
        claimed2 = repo.claim_indexing_job(job1.id, worker_id="worker-2")
        assert claimed2.attempt_count == 2
        with pytest.raises(RuntimeError, match="exhausted max attempts"):
            repo.claim_indexing_job(job1.id, worker_id="worker-3")

        updated_job = repo.update_job_stage(
            job1.id,
            status="ocr",
            stage_timings_ms={"fetch": 12.5},
            page_count=4,
            worker_id="worker-1",
        )
        assert updated_job.started_at is not None
        assert updated_job.finished_at is None
        errored_job = repo.update_job_stage(
            job1.id,
            status="error",
            stage_timings_ms={"ocr": 88.0},
            error_code="OCR_FAILED",
            error_message="Connection failed mysql://user:secretpw@db:3306/rag Bearer tok123",
        )
        assert errored_job.finished_at is not None
        assert errored_job.stage_timings_ms == {"fetch": 12.5, "ocr": 88.0}
        assert "secretpw" not in (errored_job.error_message or "")
        assert "tok123" not in (errored_job.error_message or "")

        # Registry version swap keeps v1 active until v2 finishes cleanly.
        repo.upsert_registry_entry(
            document_id="doc-1",
            version_id="ver-1",
            school_id="school-1",
            space_id="space-1",
            collection_id=cfg_green.id,
            checksum="a" * 64,
        )
        activated_v1 = repo.activate_indexed_version(
            document_id="doc-1",
            version_id="ver-1",
            collection_id=cfg_green.id,
            page_count=4,
            chunk_count=12,
        )
        assert activated_v1.is_active is True
        assert activated_v1.index_state == "indexed"
        assert activated_v1.index_version == 3

        pending_v2 = repo.upsert_registry_entry(
            document_id="doc-1",
            version_id="ver-2",
            school_id="school-1",
            space_id="space-1",
            collection_id=cfg_green.id,
            checksum="b" * 64,
        )
        assert pending_v2.is_active is False

        activated_v2 = repo.activate_indexed_version(
            document_id="doc-1",
            version_id="ver-2",
            collection_id=cfg_green.id,
            page_count=6,
            chunk_count=18,
        )
        assert activated_v2.is_active is True
        assert activated_v2.index_version == 4
        active_lookup = repo.get_active_registry_entry("doc-1", cfg_green.id)
        assert active_lookup is not None
        assert active_lookup.version_id == "ver-2"

        with session_scope(create_session_factory(engine)) as session:
            rows = list(
                session.scalars(
                    select(RagIndexRegistry).order_by(RagIndexRegistry.version_id)
                ).all()
            )
            assert [r.version_id for r in rows] == ["ver-1", "ver-2"]
            assert rows[0].is_active is False
            assert rows[0].index_state == "superseded"
            assert rows[1].is_active is True
            assert rows[1].index_state == "indexed"

        # Soft delete updates derived rows & advances counter idempotently.
        deleted_count = repo.mark_deleted(document_id="doc-1")
        assert deleted_count == 2
        assert repo.mark_deleted(document_id="doc-1") == 2
    finally:
        engine.dispose()


def test_migrate_cli_emits_structured_json_logs_with_request_id(
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    dsn = _sqlite_dsn(tmp_path / "cli_store.db")

    rc_up = migrate_main(["--dsn", dsn, "--request-id", "cli-req-214", "upgrade"])
    assert rc_up == 0
    out_up = capsys.readouterr()
    assert "20261207_0004" in out_up.out

    rc_cur = migrate_main(["--dsn", dsn, "--request-id", "cli-req-214", "current"])
    assert rc_cur == 0
    out_cur = capsys.readouterr()
    assert "20261207_0004" in out_cur.out

    rc_sql = migrate_main(["--request-id", "cli-req-214", "sql"])
    assert rc_sql == 0
    out_sql = capsys.readouterr()
    assert "CREATE TABLE rag_collection_configs" in out_sql.out

    rc_down = migrate_main(["--dsn", dsn, "--request-id", "cli-req-214", "downgrade"])
    assert rc_down == 0
    out_down = capsys.readouterr()
    assert "base" in out_down.out

    err_lines = [
        line for chunk in (out_up.err, out_down.err) for line in chunk.splitlines() if line.strip()
    ]
    json_events = []
    for line in err_lines:
        try:
            payload = json.loads(line)
        except json.JSONDecodeError:
            continue
        json_events.append(payload)

    assert any(
        ev.get("stage") == "rag_db_migrate"
        and ev.get("action") == "upgrade"
        and ev.get("result") == "ok"
        and ev.get("request_id") == "cli-req-214"
        for ev in json_events
    )
    assert any(
        ev.get("stage") == "rag_db_migrate"
        and ev.get("action") == "downgrade"
        and ev.get("result") == "ok"
        and ev.get("request_id") == "cli-req-214"
        for ev in json_events
    )


async def test_relational_store_probe_optional_schema_verification(tmp_path: Path) -> None:
    db_file = tmp_path / "probe_schema.db"
    dsn = _sqlite_dsn(db_file)
    probe = RelationalStoreProbe(dsn, verify_schema=True)

    # Probe with non-TCP scheme fails configuration check cleanly.
    bad_report = await probe.check()
    assert bad_report.status == "misconfigured"

    # Derived schema checker fails on empty DB, succeeds after upgrade, fails after downgrade.
    with pytest.raises(RuntimeError, match="missing required tables"):
        verify_derived_schema_tables(dsn)
    run_upgrade(dsn)
    assert verify_derived_schema_tables(dsn) == 6
    run_downgrade(dsn, revision="base")
    with pytest.raises(RuntimeError, match="missing required tables"):
        verify_derived_schema_tables(dsn)

    # Probe also handles mysql+aiomysql URLs cleanly without leaking credentials.
    unreachable_mysql = RelationalStoreProbe("mysql+aiomysql://orvia:secretpw@127.0.0.1:1/orvia")
    down_report = await unreachable_mysql.check()
    assert down_report.status == "unreachable"
    assert "secretpw" not in (down_report.detail or "")
