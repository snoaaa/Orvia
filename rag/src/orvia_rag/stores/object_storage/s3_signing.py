"""Shared pure-Python AWS SigV4 request signing for read-only S3/MinIO calls (#213, #227)."""

from __future__ import annotations

import hashlib
import hmac
from datetime import UTC, datetime
from urllib.parse import quote, urlparse

from orvia_rag.stores.protocols import StoreConfigurationError

_EMPTY_SHA256 = hashlib.sha256(b"").hexdigest()


def _hmac_sha256(key: bytes, message: str) -> bytes:
    return hmac.new(key, message.encode("utf-8"), hashlib.sha256).digest()


def build_s3_signed_headers(
    *,
    method: str,
    endpoint_url: str,
    bucket: str,
    object_key: str | None = None,
    canonical_query: str = "",
    access_key: str,
    secret_key: str,
    region: str = "us-east-1",
    now: datetime | None = None,
) -> tuple[str, dict[str, str]]:
    """Build AWS SigV4 signed request URL and headers for path-style S3 operations."""
    parsed = urlparse(endpoint_url.strip())
    if parsed.scheme.lower() not in ("http", "https") or not parsed.netloc:
        raise StoreConfigurationError("Object storage URL must be a valid HTTP(S) URL")
    if parsed.username or parsed.password:
        raise StoreConfigurationError("Object storage URL must not embed credentials")

    clean_bucket = quote(bucket.strip().strip("/"), safe="-_.~")
    if not clean_bucket:
        raise StoreConfigurationError("Object storage bucket is not configured")

    base_path = parsed.path.rstrip("/")
    if object_key is not None:
        normalized_key = object_key.strip().lstrip("/")
        if not normalized_key:
            raise StoreConfigurationError("Object storage key cannot be empty")
        encoded_segments = [quote(seg, safe="-_.~") for seg in normalized_key.split("/")]
        canonical_uri = f"{base_path}/{clean_bucket}/{'/'.join(encoded_segments)}"
    else:
        canonical_uri = f"{base_path}/{clean_bucket}"

    timestamp = (now or datetime.now(tz=UTC)).astimezone(UTC)
    amz_date = timestamp.strftime("%Y%m%dT%H%M%SZ")
    date_stamp = timestamp.strftime("%Y%m%d")
    host_header = parsed.netloc
    clean_region = region.strip() or "us-east-1"

    canonical_headers = (
        f"host:{host_header}\nx-amz-content-sha256:{_EMPTY_SHA256}\nx-amz-date:{amz_date}\n"
    )
    signed_headers = "host;x-amz-content-sha256;x-amz-date"
    canonical_request = (
        f"{method.upper()}\n{canonical_uri}\n{canonical_query}\n"
        f"{canonical_headers}\n{signed_headers}\n{_EMPTY_SHA256}"
    )

    credential_scope = f"{date_stamp}/{clean_region}/s3/aws4_request"
    canonical_request_hash = hashlib.sha256(canonical_request.encode("utf-8")).hexdigest()
    string_to_sign = f"AWS4-HMAC-SHA256\n{amz_date}\n{credential_scope}\n{canonical_request_hash}"

    k_date = _hmac_sha256(f"AWS4{secret_key}".encode(), date_stamp)
    k_region = _hmac_sha256(k_date, clean_region)
    k_service = _hmac_sha256(k_region, "s3")
    k_signing = _hmac_sha256(k_service, "aws4_request")
    signature = hmac.new(k_signing, string_to_sign.encode("utf-8"), hashlib.sha256).hexdigest()

    authorization = (
        f"AWS4-HMAC-SHA256 Credential={access_key}/{credential_scope}, "
        f"SignedHeaders={signed_headers}, Signature={signature}"
    )
    query_suffix = f"?{canonical_query}" if canonical_query else ""
    request_url = f"{parsed.scheme}://{parsed.netloc}{canonical_uri}{query_suffix}"
    headers = {
        "Host": host_header,
        "x-amz-date": amz_date,
        "x-amz-content-sha256": _EMPTY_SHA256,
        "Authorization": authorization,
    }
    return request_url, headers


def build_s3_list_headers(
    *,
    endpoint_url: str,
    bucket: str,
    access_key: str,
    secret_key: str,
    region: str = "us-east-1",
    now: datetime | None = None,
) -> tuple[str, dict[str, str]]:
    """Build AWS SigV4 signed GET headers for path-style S3 ListObjectsV2 (read-only check)."""
    return build_s3_signed_headers(
        method="GET",
        endpoint_url=endpoint_url,
        bucket=bucket,
        canonical_query="list-type=2&max-keys=1",
        access_key=access_key,
        secret_key=secret_key,
        region=region,
        now=now,
    )


def build_s3_get_object_headers(
    *,
    endpoint_url: str,
    bucket: str,
    object_key: str,
    access_key: str,
    secret_key: str,
    region: str = "us-east-1",
    now: datetime | None = None,
) -> tuple[str, dict[str, str]]:
    """Build AWS SigV4 signed GET headers for streaming S3 GetObject retrieval."""
    return build_s3_signed_headers(
        method="GET",
        endpoint_url=endpoint_url,
        bucket=bucket,
        object_key=object_key,
        access_key=access_key,
        secret_key=secret_key,
        region=region,
        now=now,
    )
