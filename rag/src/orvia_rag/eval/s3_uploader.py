"""Minimal AWS SigV4 S3/MinIO uploader helper for evaluation & E2E ingestion."""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import urllib.parse
from datetime import UTC, datetime
from pathlib import Path

import httpx


def _sign_hmac(key: bytes, msg: str) -> bytes:
    return hmac.new(key, msg.encode("utf-8"), hashlib.sha256).digest()


def _sigv4_headers(
    *,
    method: str,
    url: str,
    body: bytes,
    access_key: str,
    secret_key: str,
    region: str = "us-east-1",
    content_type: str | None = None,
) -> dict[str, str]:
    parsed = urllib.parse.urlparse(url)
    host = parsed.netloc
    canonical_uri = urllib.parse.quote(parsed.path or "/", safe="/~")
    canonical_querystring = parsed.query

    now = datetime.now(tz=UTC)
    amz_date = now.strftime("%Y%m%dT%H%M%SZ")
    date_stamp = now.strftime("%Y%m%d")
    payload_hash = hashlib.sha256(body).hexdigest()

    headers_to_sign: dict[str, str] = {
        "host": host,
        "x-amz-content-sha256": payload_hash,
        "x-amz-date": amz_date,
    }
    if content_type:
        headers_to_sign["content-type"] = content_type

    sorted_keys = sorted(headers_to_sign.keys())
    canonical_headers = "".join(f"{k}:{headers_to_sign[k]}\n" for k in sorted_keys)
    signed_headers = ";".join(sorted_keys)

    canonical_request = "\n".join(
        [
            method.upper(),
            canonical_uri,
            canonical_querystring,
            canonical_headers,
            signed_headers,
            payload_hash,
        ]
    )

    algorithm = "AWS4-HMAC-SHA256"
    credential_scope = f"{date_stamp}/{region}/s3/aws4_request"
    string_to_sign = "\n".join(
        [
            algorithm,
            amz_date,
            credential_scope,
            hashlib.sha256(canonical_request.encode("utf-8")).hexdigest(),
        ]
    )

    k_date = _sign_hmac(("AWS4" + secret_key).encode("utf-8"), date_stamp)
    k_region = _sign_hmac(k_date, region)
    k_service = _sign_hmac(k_region, "s3")
    k_signing = _sign_hmac(k_service, "aws4_request")
    signature = hmac.new(k_signing, string_to_sign.encode("utf-8"), hashlib.sha256).hexdigest()

    auth_header = (
        f"{algorithm} Credential={access_key}/{credential_scope}, "
        f"SignedHeaders={signed_headers}, Signature={signature}"
    )
    out = {
        "Authorization": auth_header,
        "x-amz-date": amz_date,
        "x-amz-content-sha256": payload_hash,
    }
    if content_type:
        out["Content-Type"] = content_type
    return out


class MinioS3Uploader:
    """Async SigV4 client for staging real corpus files into MinIO/S3 before ingest."""

    def __init__(
        self,
        *,
        endpoint: str,
        bucket: str,
        access_key: str,
        secret_key: str,
        region: str = "us-east-1",
    ) -> None:
        self._endpoint = endpoint.rstrip("/")
        self._bucket = bucket.strip("/")
        self._access_key = access_key
        self._secret_key = secret_key
        self._region = region

    def _object_url(self, storage_key: str) -> str:
        clean_key = storage_key.lstrip("/")
        return f"{self._endpoint}/{self._bucket}/{clean_key}"

    async def put_bytes(
        self,
        *,
        storage_key: str,
        payload: bytes,
        content_type: str = "application/octet-stream",
    ) -> None:
        url = self._object_url(storage_key)
        headers = _sigv4_headers(
            method="PUT",
            url=url,
            body=payload,
            access_key=self._access_key,
            secret_key=self._secret_key,
            region=self._region,
            content_type=content_type,
        )
        async with httpx.AsyncClient(timeout=30.0) as client:
            resp = await client.put(url, content=payload, headers=headers)
            if resp.status_code not in (200, 201, 204):
                raise RuntimeError(
                    f"MinIO PUT failed for '{storage_key}' ({resp.status_code}): {resp.text[:300]}"
                )

    async def put_file(self, *, storage_key: str, file_path: Path, content_type: str) -> None:
        payload = await asyncio.to_thread(file_path.read_bytes)
        await self.put_bytes(
            storage_key=storage_key,
            payload=payload,
            content_type=content_type,
        )

    async def delete_object(self, storage_key: str) -> None:
        url = self._object_url(storage_key)
        headers = _sigv4_headers(
            method="DELETE",
            url=url,
            body=b"",
            access_key=self._access_key,
            secret_key=self._secret_key,
            region=self._region,
        )
        async with httpx.AsyncClient(timeout=15.0) as client:
            resp = await client.delete(url, headers=headers)
            if resp.status_code not in (200, 202, 204, 404):
                err_msg = (
                    f"MinIO DELETE failed for '{storage_key}' "
                    f"({resp.status_code}): {resp.text[:200]}"
                )
                raise RuntimeError(err_msg)


__all__ = ["MinioS3Uploader"]
