"""Storage key sanitization and symlink-safe path containment (#227)."""

from __future__ import annotations

import os
import posixpath
import re
from pathlib import Path

from orvia_rag.indexing_pipeline.loader.models import InvalidStorageKeyError

_DRIVE_LETTER_RE = re.compile(r"^[a-zA-Z]:")
_SAFE_EXT_RE = re.compile(r"^\.[a-zA-Z0-9]{1,12}$")


def sanitize_storage_key(raw_key: str) -> str:
    """Validate and normalize a relative forward-slash storage key."""
    if not raw_key or not raw_key.strip():
        raise InvalidStorageKeyError("Storage key cannot be empty.")
    if "\x00" in raw_key or any(ord(ch) < 32 for ch in raw_key):
        raise InvalidStorageKeyError("Storage key contains illegal control characters.")
    if "\\" in raw_key or raw_key.startswith("/"):
        raise InvalidStorageKeyError("Storage key must be a relative forward-slash key.")

    trimmed = raw_key.strip()
    if _DRIVE_LETTER_RE.match(trimmed):
        raise InvalidStorageKeyError("Storage key must not include a Windows drive prefix.")

    segments = trimmed.split("/")
    for seg in segments:
        if not seg or seg in {".", ".."}:
            raise InvalidStorageKeyError(
                f"Invalid storage key segment '{seg}': path traversal is forbidden."
            )

    normalized = "/".join(segments)
    if normalized != posixpath.normpath(normalized):
        raise InvalidStorageKeyError("Storage key fails path normalization check.")
    return normalized


def resolve_local_storage_path(root_dir: str | Path, raw_key: str) -> tuple[str, Path]:
    """Resolve a sanitized relative key beneath root_dir, blocking escaping symlinks."""
    normalized_key = sanitize_storage_key(raw_key)
    root_path = Path(root_dir).resolve(strict=False)
    candidate = root_path.joinpath(*normalized_key.split("/"))
    resolved = candidate.resolve(strict=False)

    try:
        resolved.relative_to(root_path)
    except ValueError as exc:
        raise InvalidStorageKeyError(
            f"Storage key '{normalized_key}' escapes local storage root."
        ) from exc

    if candidate.is_symlink() and not resolved.is_relative_to(root_path):
        raise InvalidStorageKeyError(
            f"Storage key '{normalized_key}' points outside local storage root."
        )

    if os.path.isdir(resolved):
        raise InvalidStorageKeyError(f"Storage key '{normalized_key}' resolves to a directory.")

    return normalized_key, resolved


def infer_temp_suffix(storage_key: str) -> str:
    """Preserve a clean alphanumeric extension on temp files for parser compatibility."""
    suffix = Path(storage_key).suffix.lower()
    if _SAFE_EXT_RE.match(suffix):
        return suffix
    return ".bin"
