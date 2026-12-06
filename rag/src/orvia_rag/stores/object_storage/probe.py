"""Readiness probe for raw document object storage (#213, #227)."""

import asyncio
import os
from pathlib import Path
from typing import Literal

import httpx

from orvia_rag.contracts import StoreHealthReport
from orvia_rag.stores.network_probes import probe_http_health
from orvia_rag.stores.object_storage.s3_signing import (
    build_s3_list_headers as build_s3_list_headers,
)
from orvia_rag.stores.protocols import StoreConfigurationError, timed_probe

__all__ = ["ObjectStorageProbe", "build_s3_list_headers"]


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
        bucket: str | None = None,
        access_key: str | None = None,
        secret_key: str | None = None,
        region: str = "us-east-1",
        require_credentials: bool = False,
        http_client: httpx.AsyncClient | None = None,
    ) -> None:
        self._mode = mode
        self._endpoint_url = endpoint_url
        self._health_path = health_path
        self._local_root = local_root
        self._bucket = (bucket or "").strip() or None
        self._access_key = (access_key or "").strip() or None
        self._secret_key = (secret_key or "").strip() or None
        self._region = region.strip() or "us-east-1"
        self._require_credentials = require_credentials
        self._http_client = http_client

    async def _probe_s3_bucket(self) -> None:
        assert self._endpoint_url is not None
        assert self._bucket is not None
        assert self._access_key is not None
        assert self._secret_key is not None

        request_url, headers = build_s3_list_headers(
            endpoint_url=self._endpoint_url,
            bucket=self._bucket,
            access_key=self._access_key,
            secret_key=self._secret_key,
            region=self._region,
        )
        if self._http_client is not None:
            response = await self._http_client.get(request_url, headers=headers)
        else:
            async with httpx.AsyncClient() as ephemeral:
                response = await ephemeral.get(request_url, headers=headers)

        if response.status_code in (401, 403):
            raise RuntimeError(f"Object storage credentials rejected (HTTP {response.status_code})")
        if response.status_code == 404:
            raise RuntimeError(f"Object storage bucket '{self._bucket}' not found (HTTP 404)")
        if response.status_code >= 400:
            raise RuntimeError(f"Object storage bucket check returned HTTP {response.status_code}")

    async def check(self) -> StoreHealthReport:
        async def _probe() -> str:
            if self._mode == "s3":
                if self._require_credentials and (
                    not self._bucket or not self._access_key or not self._secret_key
                ):
                    raise StoreConfigurationError(
                        "Object storage bucket and read-only credentials are not configured"
                    )

                await probe_http_health(
                    self._endpoint_url,
                    self._health_path,
                    store_label="Object storage",
                    client=self._http_client,
                )

                if self._bucket and self._access_key and self._secret_key:
                    await self._probe_s3_bucket()
                    return f"Object storage reachable and bucket '{self._bucket}' readable"

                return "Object storage HTTP health endpoint reachable"

            root_value = (self._local_root or "").strip()
            if not root_value:
                raise StoreConfigurationError("Local object storage root is not configured")

            await asyncio.to_thread(_verify_local_directory_readable, root_value)
            return "Local storage directory readable"

        return await timed_probe(self.name, self.required, _probe)
