"""Container HEALTHCHECK probe verifying worker process liveness and heartbeat (#213, #226)."""

from __future__ import annotations

import ctypes
import json
import os
import time
from pathlib import Path

from orvia_rag.core import RagSettings, clear_settings_cache, get_settings


def _is_pid_running(pid: int) -> bool:
    if pid <= 0:
        return False
    if os.name == "nt":
        windll = getattr(ctypes, "windll", None)
        if windll is None:
            return False
        process_query_limited_information = 0x1000
        handle = windll.kernel32.OpenProcess(process_query_limited_information, False, pid)
        if not handle:
            return False
        windll.kernel32.CloseHandle(handle)
        return True

    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False
    return True


def evaluate_worker_heartbeat(
    heartbeat_path: Path,
    *,
    max_age_seconds: float,
    now_epoch: float | None = None,
    check_pid: bool = True,
) -> tuple[bool, str]:
    """Validate worker heartbeat existence, freshness, readiness status, and PID."""
    if not heartbeat_path.is_file():
        return False, "Worker heartbeat file missing"

    try:
        raw = heartbeat_path.read_text(encoding="utf-8")
        payload = json.loads(raw)
    except (OSError, json.JSONDecodeError):
        return False, "Worker heartbeat unreadable"

    if not isinstance(payload, dict):
        return False, "Worker heartbeat malformed"

    if payload.get("status") != "ready":
        return False, f"Worker status is {payload.get('status')!r}"

    updated_at = payload.get("updated_at_epoch")
    if not isinstance(updated_at, (int, float)) or isinstance(updated_at, bool):
        return False, "Worker heartbeat missing timestamp"

    current_epoch = time.time() if now_epoch is None else now_epoch
    age_seconds = current_epoch - float(updated_at)
    if age_seconds < -5.0 or age_seconds > max_age_seconds:
        return False, f"Worker heartbeat stale ({age_seconds:.1f}s)"

    if check_pid:
        pid = payload.get("pid")
        if not isinstance(pid, int) or isinstance(pid, bool) or not _is_pid_running(pid):
            return False, "Worker process is not running"

    return True, "Worker healthy"


def run_worker_healthcheck(
    *,
    settings: RagSettings | None = None,
    now_epoch: float | None = None,
    check_pid: bool = True,
) -> int:
    """Return 0 when the worker heartbeat is fresh and ready, else 1."""
    if settings is None:
        clear_settings_cache()
        effective_settings = get_settings()
    else:
        effective_settings = settings

    healthy, _reason = evaluate_worker_heartbeat(
        effective_settings.worker_heartbeat_path,
        max_age_seconds=effective_settings.worker_heartbeat_max_age_seconds,
        now_epoch=now_epoch,
        check_pid=check_pid,
    )
    return 0 if healthy else 1


def main() -> int:
    """CLI entrypoint invoked by Docker HEALTHCHECK for rag-worker."""
    return run_worker_healthcheck()


if __name__ == "__main__":
    raise SystemExit(main())
