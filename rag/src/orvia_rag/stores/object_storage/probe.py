"""Readiness probe for raw document object storage (#213, #227)."""

import asyncio
import os
from pathlib import Path
from typing import Literal

import httpx

from orvia_rag.contracts import StoreHealthReport
from orvia_rag.stores.network_probes import probe_http_health
from orvia_rag.stores.protocols import StoreConfigurationError, timed_probe


def _verify_local_directory_readable(root_value: str) -> None:
    root_path = Path(root_value).resolve()
    if not root_path.is_dir():
        raise RuntimeError(f"Storage directory does not exist: {root_path.name}")
    if not os.access(root_path, os.R_OK):
        raise RuntimeError(f"Storage directory is not readable: {root_path.name}")


class ObjectStorageProbe:
    """Verifies raw document storage availability in S3/MinIO or local filesystem mode."""

    name = "object_storage"
    required = True

    def __init__(
        self,
        mode: Literal["local", "s3"],
        *,
        endpoint_url: str | None = None,
        health_path: str = "/minio/health/live",
        local_root: str | None = None,
        http_client: httpx.AsyncClient | None = None,
    ) -> None:
        self._mode = mode
        self._endpoint_url = endpoint_url
        self._health_path = health_path
        self._local_root = local_root
        self._http_client = http_client

    async def check(self) -> StoreHealthReport:
        async def _probe() -> str:
            if self._mode == "s3":
                await probe_http_health(
                    self._endpoint_url,
                    self._health_path,
                    store_label="Object storage",
                    client=self._http_client,
                )
                return "Object storage HTTP health endpoint reachable"

            root_value = (self._local_root or "").strip()
            if not root_value:
                raise StoreConfigurationError("Local object storage root is not configured")

            await asyncio.to_thread(_verify_local_directory_readable, root_value)
            return "Local storage directory readable"

        return await timed_probe(self.name, self.required, _probe)
