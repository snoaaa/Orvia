"""Unit tests for #210 vector store ACL filters, adversarial probes, and latency stats."""

from __future__ import annotations

import importlib.util
import math
import sys
from pathlib import Path

_SPIKE_PATH = Path(__file__).resolve().parents[1] / "eval" / "vector_store_spike.py"
_SPEC = importlib.util.spec_from_file_location("vector_store_spike", _SPIKE_PATH)
assert _SPEC is not None and _SPEC.loader is not None
_MOD = importlib.util.module_from_spec(_SPEC)
sys.modules["vector_store_spike"] = _MOD
_SPEC.loader.exec_module(_MOD)


def test_synthetic_metadata_covers_schools_roles_groups_and_deleted() -> None:
    records = [_MOD.build_synthetic_metadata(i) for i in range(400)]
    assert len({r.school_id for r in records}) == 10
    assert any(r.deleted for r in records)
    assert any(not r.deleted for r in records)
    assert any("STUDENT" in r.role_names for r in records)
    assert all(len(r.group_ids) == 2 for r in records)


def test_adversarial_vectors_place_traps_closer_than_authorized_targets() -> None:
    q, auth, trap = _MOD._build_adversarial_vectors(128)
    cos_auth = sum(x * y for x, y in zip(q, auth, strict=True))
    cos_trap = sum(x * y for x, y in zip(q, trap, strict=True))
    assert math.isclose(sum(x * x for x in q), 1.0, rel_tol=1e-5)
    assert cos_trap > cos_auth > 0.85

    rows = _MOD._adversarial_records(1000)
    assert sum(1 for _, kind in rows if kind == "auth") == 5
    assert sum(1 for _, kind in rows if kind == "trap") == 50


def test_sql_and_meilisearch_acl_filter_builders() -> None:
    spec = _MOD.AccessQuerySpec(
        school_id="school-01",
        role_name="STUDENT",
        group_id="group-007",
        excluded_version_id="ver-old",
    )
    where_sql, params = _MOD.build_pgvector_where_clause(spec)
    assert "school_id = %s" in where_sql
    assert "%s = ANY(role_names)" in where_sql
    assert "%s = ANY(group_ids)" in where_sql
    assert "deleted = FALSE" in where_sql
    assert "version_id <> %s" in where_sql
    assert params == ["school-01", "STUDENT", "group-007", "ver-old"]

    meili_flt = _MOD.build_meilisearch_filter(spec)
    assert 'school_id = "school-01"' in meili_flt
    assert 'role_names = "STUDENT"' in meili_flt
    assert 'group_ids = "group-007"' in meili_flt
    assert "deleted = false" in meili_flt
    assert 'version_id != "ver-old"' in meili_flt


def test_compute_latency_summary() -> None:
    stats = _MOD.compute_latency_summary([10.0, 2.0, 4.0, 8.0, 6.0])
    assert stats["min_ms"] == 2.0
    assert stats["p50_ms"] == 6.0
    assert stats["p95_ms"] == 10.0
    assert stats["max_ms"] == 10.0
