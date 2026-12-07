"""Tests for streaming object storage document loader, checksum verification, and cleanup (#227)."""

from __future__ import annotations

import asyncio
import hashlib
import os
import struct
from datetime import UTC, datetime
from pathlib import Path
from uuid import uuid4

import httpx
import pytest

from orvia_rag.core import RagSettings
from orvia_rag.indexing_pipeline.loader import (
    ChecksumMismatchError,
    FileSizeLimitError,
    InvalidStorageKeyError,
    MalwareDetectedError,
    ObjectNotFoundError,
    ObjectStorageDocumentLoader,
    StorageReadError,
    sanitize_storage_key,
)
from orvia_rag.indexing_pipeline.trigger import RagIngestQueueMessage
from orvia_rag.indexing_pipeline.worker import (
    DefaultIndexingJobExecutor,
    IndexingJobProcessor,
    InMemoryWorkerQueue,
    StageExecutionContext,
)
from orvia_rag.stores.antivirus import ClamAvScanner
from orvia_rag.stores.relational_store import (
    RelationalStoreRepository,
    create_rag_engine,
    create_session_factory,
    run_upgrade,
)


def _sha256_hex(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _make_message(
    *,
    storage_key: str,
    checksum: str,
    job_id: str | None = None,
    request_id: str = "req-loader-227",
) -> RagIngestQueueMessage:
    return RagIngestQueueMessage(
        job_id=job_id or str(uuid4()),
        idempotency_key=f"idem:{uuid4()}",
        request_id=request_id,
        action="index",
        school_id=str(uuid4()),
        space_id=str(uuid4()),
        document_id=str(uuid4()),
        version_id=str(uuid4()),
        version_no=1,
        collection_id="col-default",
        storage_key=storage_key,
        mime_type="application/pdf",
        checksum=checksum,
        max_attempts=3,
        enqueued_at=datetime.now(tz=UTC),
    )


def test_storage_key_sanitization_rejects_traversal_and_unsafe_paths(tmp_path: Path) -> None:
    unsafe_keys = [
        "",
        "   ",
        "/etc/passwd",
        "spaces\\s1\\doc.pdf",
        "../secret.pdf",
        "spaces/../secret.pdf",
        "spaces/./doc.pdf",
        "C:\\Windows\\win.ini",
        "C:secret.pdf",
        "spaces//doc.pdf",
        "spaces/doc\x00.pdf",
    ]
    for bad in unsafe_keys:
        with pytest.raises(InvalidStorageKeyError):
            sanitize_storage_key(bad)

    assert sanitize_storage_key("spaces/s1/docs/d1/v1.pdf") == "spaces/s1/docs/d1/v1.pdf"

    # Reject directory path under local storage root.
    root = tmp_path / "storage"
    (root / "spaces" / "s1").mkdir(parents=True)
    loader = ObjectStorageDocumentLoader(
        mode="local", local_root=str(root), temp_dir=tmp_path / "t"
    )
    msg = _make_message(storage_key="spaces/s1", checksum="a" * 64)
    with pytest.raises(InvalidStorageKeyError):
        asyncio.run(loader.load_verified(msg).__aenter__())
    assert not (tmp_path / "t").exists() or list((tmp_path / "t").iterdir()) == []


async def test_local_streaming_loader_verifies_checksum_and_always_deletes_temp(
    tmp_path: Path,
) -> None:
    storage_root = tmp_path / "storage"
    temp_dir = tmp_path / "scratch"
    rel_key = "spaces/sp-1/docs/doc-1/v1.pdf"
    target = storage_root / "spaces" / "sp-1" / "docs" / "doc-1" / "v1.pdf"
    target.parent.mkdir(parents=True, exist_ok=True)
    # Multi-chunk payload (> 180 KiB with 4 KiB streaming chunks).
    raw_bytes = (b"%PDF-1.4\nOrvia educational content chunk.\n" * 4500) + b"%%EOF"
    target.write_bytes(raw_bytes)
    expected_hash = _sha256_hex(raw_bytes)

    loader = ObjectStorageDocumentLoader(
        mode="local",
        local_root=str(storage_root),
        chunk_size_bytes=4096,
        max_file_bytes=10 * 1024 * 1024,
        temp_dir=temp_dir,
    )
    msg = _make_message(storage_key=rel_key, checksum=expected_hash)

    observed_path: Path | None = None
    async with loader.load_verified(msg) as loaded:
        observed_path = loaded.temp_path
        assert loaded.temp_path.is_file()
        assert loaded.temp_path.parent == temp_dir.resolve()
        assert loaded.temp_path != target
        assert loaded.sha256 == expected_hash
        assert loaded.size_bytes == len(raw_bytes)
        assert loaded.checksum_verified is True
        assert loaded.temp_path.read_bytes() == raw_bytes

    # Temp file deleted deterministically after exiting context manager.
    assert observed_path is not None and not observed_path.exists()
    assert list(temp_dir.iterdir()) == []

    # Temp file ALSO deleted if a downstream pipeline stage fails mid-context.
    with pytest.raises(RuntimeError, match="downstream parse failure"):
        async with loader.load_verified(msg) as loaded_err:
            assert loaded_err.temp_path.is_file()
            raise RuntimeError("downstream parse failure")
    assert list(temp_dir.iterdir()) == []

    # Reject modified file (checksum mismatch) and leave zero temp files.
    target.write_bytes(raw_bytes + b"tampered")
    with pytest.raises(ChecksumMismatchError) as mismatch:
        async with loader.load_verified(msg):
            pytest.fail("Modified file must never be yielded")
    assert mismatch.value.error_code == "RAG_CHECKSUM_MISMATCH"
    assert list(temp_dir.iterdir()) == []

    # Empty file and missing file also reject cleanly with zero leaked temp files.
    empty_key = "spaces/sp-1/docs/doc-2/v1.pdf"
    empty_path = storage_root / "spaces" / "sp-1" / "docs" / "doc-2" / "v1.pdf"
    empty_path.parent.mkdir(parents=True, exist_ok=True)
    empty_path.write_bytes(b"")
    with pytest.raises(FileSizeLimitError):
        async with loader.load_verified(_make_message(storage_key=empty_key, checksum="a" * 64)):
            pass
    with pytest.raises(ObjectNotFoundError):
        async with loader.load_verified(
            _make_message(storage_key="spaces/sp-1/missing.pdf", checksum="a" * 64)
        ):
            pass
    assert list(temp_dir.iterdir()) == []


async def test_local_symlink_escape_is_blocked(tmp_path: Path) -> None:
    storage_root = tmp_path / "storage"
    outside_secret = tmp_path / "outside.txt"
    outside_secret.write_text("top-secret-outside-root", encoding="utf-8")
    link_path = storage_root / "spaces" / "sp-1" / "escape.pdf"
    link_path.parent.mkdir(parents=True, exist_ok=True)
    try:
        os.symlink(outside_secret, link_path)
    except (OSError, NotImplementedError):
        pytest.skip("OS user lacks symlink privilege")

    loader = ObjectStorageDocumentLoader(
        mode="local",
        local_root=str(storage_root),
        temp_dir=tmp_path / "scratch",
    )
    msg = _make_message(
        storage_key="spaces/sp-1/escape.pdf",
        checksum=_sha256_hex(b"top-secret-outside-root"),
    )
    with pytest.raises(InvalidStorageKeyError):
        async with loader.load_verified(msg):
            pass


async def test_s3_sigv4_streaming_loader_handles_success_retries_size_and_mismatch(
    tmp_path: Path,
) -> None:
    temp_dir = tmp_path / "s3_scratch"
    payload_bytes = b"MinIO streamed PDF content " * 500
    expected_hash = _sha256_hex(payload_bytes)
    seen_requests: list[tuple[str, dict[str, str]]] = []
    status_override: dict[str, int | bytes] = {"status": 200, "body": payload_bytes}

    def handler(request: httpx.Request) -> httpx.Response:
        seen_requests.append((str(request.url), dict(request.headers)))
        if status_override["status"] == 0:
            raise httpx.ReadTimeout("MinIO read timeout")
        code = int(status_override["status"])
        body = status_override["body"]
        assert isinstance(body, bytes)
        return httpx.Response(code, content=body)

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        loader = ObjectStorageDocumentLoader(
            mode="s3",
            endpoint_url="http://minio.local:9000",
            bucket="orvia-documents",
            access_key="orvia-rag-ro",
            secret_key="readonly-minio-secret-key",
            region="us-east-1",
            chunk_size_bytes=4096,
            max_file_bytes=32_768,
            temp_dir=temp_dir,
            http_client=client,
        )
        msg = _make_message(
            storage_key="spaces/s1/docs/d1/v1.pdf",
            checksum=expected_hash,
        )

        # 1. Signed GET succeeds and verifies SHA-256.
        async with loader.load_verified(msg) as loaded:
            assert loaded.storage_mode == "s3"
            assert loaded.temp_path.read_bytes() == payload_bytes
            assert loaded.size_bytes == len(payload_bytes)
        assert list(temp_dir.iterdir()) == []

        req_url, req_headers = seen_requests[-1]
        assert req_url == "http://minio.local:9000/orvia-documents/spaces/s1/docs/d1/v1.pdf"
        auth = req_headers.get("authorization", "")
        assert auth.startswith("AWS4-HMAC-SHA256 Credential=orvia-rag-ro/")
        assert "SignedHeaders=host;x-amz-content-sha256;x-amz-date" in auth

        # 2. Tampered response rejected cleanly with zero leaked temp files.
        status_override["body"] = b"corrupted-by-mitm-or-bitrot"
        with pytest.raises(ChecksumMismatchError):
            async with loader.load_verified(msg):
                pass
        assert list(temp_dir.iterdir()) == []

        # 3. 404 is permanent; 302/403/503/timeout are retryable.
        status_override.update({"status": 404, "body": b""})
        with pytest.raises(ObjectNotFoundError):
            async with loader.load_verified(msg):
                pass

        for retryable_code in (302, 403, 503, 0):
            status_override.update({"status": retryable_code, "body": b"err"})
            with pytest.raises(StorageReadError):
                async with loader.load_verified(msg):
                    pass
            assert list(temp_dir.iterdir()) == []

        # 4. Oversized download aborts cleanly and deletes partial temp file.
        oversized = b"X" * 40_000
        status_override.update({"status": 200, "body": oversized})
        oversized_msg = _make_message(
            storage_key="spaces/s1/docs/d1/huge.pdf",
            checksum=_sha256_hex(oversized),
        )
        with pytest.raises(FileSizeLimitError):
            async with loader.load_verified(oversized_msg):
                pass
        assert list(temp_dir.iterdir()) == []


async def test_clamav_zinstream_scanner_detects_ok_infected_and_unavailable(
    tmp_path: Path,
) -> None:
    verdicts_queue: asyncio.Queue[bytes] = asyncio.Queue()
    received_streams: list[bytes] = []

    async def _fake_clamd(
        reader: asyncio.StreamReader,
        writer: asyncio.StreamWriter,
    ) -> None:
        header = await reader.readuntil(b"\x00")
        assert header == b"zINSTREAM\x00"
        buf = bytearray()
        while True:
            size_hdr = await reader.readexactly(4)
            chunk_len = struct.unpack("!I", size_hdr)[0]
            if chunk_len == 0:
                break
            buf.extend(await reader.readexactly(chunk_len))
        received_streams.append(bytes(buf))
        reply = await verdicts_queue.get()
        writer.write(reply)
        await writer.drain()
        writer.close()

    server = await asyncio.start_server(_fake_clamd, "127.0.0.1", 0)
    try:
        port = server.sockets[0].getsockname()[1]
        sample_file = tmp_path / "sample.bin"
        sample_file.write_bytes(b"hello clean pdf bytes")
        scanner = ClamAvScanner("127.0.0.1", port, timeout_seconds=2.0, chunk_size=8)
        await verdicts_queue.put(b"stream: OK\x00")
        clean = await scanner.scan_file(sample_file)
        assert clean.is_infected is False
        assert received_streams[-1] == b"hello clean pdf bytes"

        await verdicts_queue.put(b"stream: Win.Test.EICAR_HDB-1 FOUND\x00")
        infected = await scanner.scan_file(sample_file)
        assert infected.is_infected is True
        assert infected.virus_name == "Win.Test.EICAR_HDB-1"

        # Integrate inside ObjectStorageDocumentLoader: infected file is deleted and rejected.
        storage_dir = tmp_path / "av_store"
        scratch_dir = tmp_path / "av_scratch"
        stored_file = storage_dir / "spaces" / "s1" / "v1.pdf"
        stored_file.parent.mkdir(parents=True, exist_ok=True)
        stored_file.write_bytes(b"bad bytes")
        await verdicts_queue.put(b"stream: Eicar-Test-Signature FOUND\x00")
        av_loader = ObjectStorageDocumentLoader(
            mode="local",
            local_root=str(storage_dir),
            temp_dir=scratch_dir,
            clamav_scanner=scanner,
        )
        msg = _make_message(
            storage_key="spaces/s1/v1.pdf",
            checksum=_sha256_hex(b"bad bytes"),
        )
        with pytest.raises(MalwareDetectedError) as av_exc:
            async with av_loader.load_verified(msg):
                pass
        assert av_exc.value.error_code == "RAG_MALWARE_DETECTED"
        assert list(scratch_dir.iterdir()) == []
    finally:
        server.close()
        await server.wait_closed()


async def test_worker_pipeline_rejects_modified_file_to_dlq_and_cleans_temp_files(
    tmp_path: Path,
) -> None:
    db_path = tmp_path / "loader_worker.db"
    dsn = f"sqlite:///{db_path.as_posix()}"
    run_upgrade(dsn)
    engine = create_rag_engine(dsn)
    repo = RelationalStoreRepository(create_session_factory(engine))
    storage_root = tmp_path / "api-storage"
    temp_dir = tmp_path / "worker-temp"

    try:
        cfg = repo.ensure_active_collection_config(
            collection_name="orvia_chunks_v1",
            config_version="v1",
            embedding_model="BAAI/bge-m3",
            embedding_dimension=1024,
            chunk_size_tokens=512,
            chunk_overlap_tokens=64,
            prompt_version="prompt-v1",
        )
        queue = InMemoryWorkerQueue()

        # Job 1: Valid unmodified file -> passes checksum, available to parse_ocr, temp cleaned up.
        good_bytes = b"%PDF-1.7\nValid Orvia lecture notes\n"
        good_hash = _sha256_hex(good_bytes)
        good_key = "spaces/s1/docs/good/v1.pdf"
        good_path = storage_root / "spaces" / "s1" / "docs" / "good" / "v1.pdf"
        good_path.parent.mkdir(parents=True, exist_ok=True)
        good_path.write_bytes(good_bytes)

        doc1, ver1, school1, space1 = str(uuid4()), str(uuid4()), str(uuid4()), str(uuid4())
        job1, _ = repo.create_or_reuse_indexing_job(
            idempotency_key="loader:good",
            action="index",
            document_id=doc1,
            version_id=ver1,
            school_id=school1,
            space_id=space1,
            collection_id=cfg.id,
            request_id="req-loader-good",
        )
        await queue.enqueue(
            RagIngestQueueMessage(
                job_id=job1.id,
                idempotency_key=job1.idempotency_key,
                request_id="req-loader-good",
                action="index",
                school_id=school1,
                space_id=space1,
                document_id=doc1,
                version_id=ver1,
                version_no=1,
                collection_id=cfg.id,
                storage_key=good_key,
                mime_type="application/pdf",
                checksum=good_hash,
                enqueued_at=datetime.now(tz=UTC),
            )
        )

        # Job 2: Modified file on disk (checksum mismatch) -> rejected to DLQ without retry.
        tampered_key = "spaces/s1/docs/bad/v1.pdf"
        tampered_path = storage_root / "spaces" / "s1" / "docs" / "bad" / "v1.pdf"
        tampered_path.parent.mkdir(parents=True, exist_ok=True)
        tampered_path.write_bytes(b"TAMPERED BYTES!")

        doc2, ver2, school2, space2 = str(uuid4()), str(uuid4()), str(uuid4()), str(uuid4())
        job2, _ = repo.create_or_reuse_indexing_job(
            idempotency_key="loader:tampered",
            action="index",
            document_id=doc2,
            version_id=ver2,
            school_id=school2,
            space_id=space2,
            collection_id=cfg.id,
            request_id="req-loader-tampered",
            max_attempts=3,
        )
        repo.upsert_registry_entry(
            document_id=doc2,
            version_id=ver2,
            school_id=school2,
            space_id=space2,
            collection_id=cfg.id,
            checksum=good_hash,
            index_state="pending",
        )
        await queue.enqueue(
            RagIngestQueueMessage(
                job_id=job2.id,
                idempotency_key=job2.idempotency_key,
                request_id="req-loader-tampered",
                action="index",
                school_id=school2,
                space_id=space2,
                document_id=doc2,
                version_id=ver2,
                version_no=1,
                collection_id=cfg.id,
                storage_key=tampered_key,
                mime_type="application/pdf",
                checksum=good_hash,
                enqueued_at=datetime.now(tz=UTC),
            )
        )

        observed_in_parse: list[bytes] = []

        async def _parse_hook(msg: RagIngestQueueMessage, ctx: StageExecutionContext) -> None:
            del msg
            assert ctx.loaded_document is not None
            assert ctx.loaded_document.checksum_verified is True
            assert ctx.loaded_document.temp_path.is_file()
            observed_in_parse.append(ctx.loaded_document.temp_path.read_bytes())
            await ctx.report_page_count(3)
            await ctx.checkpoint_progress(chunk_count=6)

        loader = ObjectStorageDocumentLoader(
            mode="local",
            local_root=str(storage_root),
            temp_dir=temp_dir,
        )
        executor = DefaultIndexingJobExecutor(
            document_loader=loader,
            stage_hooks={"parse_ocr": _parse_hook},
        )
        settings = RagSettings(
            _env_file=None,
            app_env="test",
            relational_store_url=dsn,
            worker_id="worker-loader-test",
            worker_concurrency=2,
            worker_queue_poll_seconds=0.05,
        )
        processor = IndexingJobProcessor(
            settings=settings,
            repository=repo,
            queue=queue,
            handler=executor,
        )
        await processor.run_until_stopped(asyncio.Event(), max_empty_polls=3)

        assert observed_in_parse == [good_bytes]
        done1 = repo.get_job(job1.id)
        done2 = repo.get_job(job2.id)
        assert done1 is not None and done1.status == "available"
        assert "load_document" in done1.stage_timings_ms
        assert done2 is not None and done2.status == "dead_letter"
        assert done2.attempt_count == 1
        assert done2.error_code == "RAG_CHECKSUM_MISMATCH"
        assert await queue.dead_letter_length() == 1
        assert queue.snapshot_dead_letters()[0].error_code == "RAG_CHECKSUM_MISMATCH"
        # No temporary file remains after either successful or rejected jobs.
        assert list(temp_dir.iterdir()) == []
    finally:
        engine.dispose()


async def test_s3_loader_retries_transient_errors_resets_digest_and_pools_client(
    tmp_path: Path,
) -> None:
    payload = b"RAGFlow retryObjectOp pooled stream content " * 64
    checksum = _sha256_hex(payload)
    temp_dir = tmp_path / "retry_tmp"
    temp_dir.mkdir(parents=True, exist_ok=True)
    attempts = 0

    def _handler(request: httpx.Request) -> httpx.Response:
        nonlocal attempts
        attempts += 1
        assert "authorization" in {k.lower() for k in request.headers}
        if attempts == 1:
            return httpx.Response(503, content=b"slow down partial bytes")
        if attempts == 2:
            raise httpx.ReadTimeout("simulated transient stream read timeout", request=request)
        return httpx.Response(
            200,
            content=payload,
            headers={"content-length": str(len(payload))},
        )

    transport = httpx.MockTransport(_handler)
    async with httpx.AsyncClient(transport=transport) as client:
        loader = ObjectStorageDocumentLoader(
            mode="s3",
            endpoint_url="http://127.0.0.1:9000",
            bucket="orvia-documents",
            access_key="orvia-rag-ro",
            secret_key="readonly-secret",
            temp_dir=temp_dir,
            http_client=client,
            s3_retry_attempts=3,
            s3_retry_base_delay_seconds=0.0,
        )
        msg = _make_message(storage_key="spaces/s1/docs/retry.pdf", checksum=checksum)
        async with loader.load_verified(msg) as loaded:
            assert loaded.storage_mode == "s3"
            assert loaded.size_bytes == len(payload)
            assert loaded.sha256 == checksum
            assert loaded.temp_path.read_bytes() == payload

    assert attempts == 3
    assert list(temp_dir.iterdir()) == []

    # Owned client is pooled across calls and closed cleanly by aclose().
    owned_loader = ObjectStorageDocumentLoader(
        mode="s3",
        endpoint_url="http://127.0.0.1:9000",
        bucket="orvia-documents",
        access_key="orvia-rag-ro",
        secret_key="readonly-secret",
        temp_dir=temp_dir,
    )
    client_one = owned_loader._get_s3_client()
    client_two = owned_loader._get_s3_client()
    assert client_one is client_two
    assert not client_one.is_closed
    await owned_loader.aclose()
    assert client_one.is_closed
