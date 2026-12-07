"""Domain models and ACL metadata helpers for the Qdrant index writer (#233, #236)."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Literal

from orvia_rag.contracts import AccessRuleSnapshot


@dataclass(slots=True, frozen=True)
class AccessMetadataPayload:
    """Normalized published access-control arrays stored on every vector point (#233, §4.7)."""

    school_ids: tuple[str, ...]
    group_ids: tuple[str, ...]
    role_ids: tuple[str, ...]
    role_names: tuple[str, ...]
    user_ids: tuple[str, ...]
    is_published: bool


@dataclass(slots=True, frozen=True)
class VectorWriteResult:
    """Summary emitted by VectorIndexWriterService after atomic count-verified activation."""

    collection_name: str
    document_id: str
    version_id: str
    chunks_written: int
    batches: int
    index_version: int
    is_published: bool
    elapsed_ms: float
    replaced_old_versions_removed: int = 0


@dataclass(slots=True, frozen=True)
class VectorDeleteResult:
    """Summary emitted after two-phase soft+physical vector deletion & registry cleanup (#236)."""

    collection_names: tuple[str, ...]
    scope: Literal["document", "space"]
    document_id: str
    version_id: str
    space_id: str
    points_soft_deleted: int
    points_remaining: int
    registry_rows_deleted: int
    elapsed_ms: float


@dataclass(slots=True, frozen=True)
class AccessMetadataUpdateResult:
    """Summary emitted after in-place ACL payload update without re-embedding (#237)."""

    collection_names: tuple[str, ...]
    document_id: str
    version_id: str
    points_updated: int
    index_version: int
    is_published: bool
    school_ids: tuple[str, ...]
    group_ids: tuple[str, ...]
    role_ids: tuple[str, ...]
    role_names: tuple[str, ...]
    user_ids: tuple[str, ...]
    elapsed_ms: float


def extract_access_metadata(
    access_rules: Sequence[AccessRuleSnapshot],
    *,
    role_name_by_id: Mapping[str, str] | None = None,
) -> AccessMetadataPayload:
    """Extract sorted unique ACL target arrays from backend AccessRuleSnapshot rules."""
    schools: set[str] = set()
    groups: set[str] = set()
    roles: set[str] = set()
    role_names: set[str] = set()
    users: set[str] = set()

    for rule in access_rules:
        tid = rule.target_id.strip().lower()
        if not tid:
            continue
        if rule.type == "school":
            schools.add(tid)
        elif rule.type in {"class", "group"}:
            groups.add(tid)
        elif rule.type == "role":
            roles.add(tid)
            if role_name_by_id is not None and tid in role_name_by_id:
                cleaned_name = role_name_by_id[tid].strip()
                if cleaned_name:
                    role_names.add(cleaned_name)
        elif rule.type == "user":
            users.add(tid)

    return AccessMetadataPayload(
        school_ids=tuple(sorted(schools)),
        group_ids=tuple(sorted(groups)),
        role_ids=tuple(sorted(roles)),
        role_names=tuple(sorted(role_names)),
        user_ids=tuple(sorted(users)),
        is_published=bool(access_rules),
    )
