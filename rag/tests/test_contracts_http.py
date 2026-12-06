"""HTTP contract boundary tests for /internal/v1/contracts endpoints (#215)."""

import json
import logging
from datetime import UTC, datetime
from uuid import uuid4

from fastapi import APIRouter, FastAPI
from fastapi.testclient import TestClient
from pydantic import SecretStr

from orvia_rag.contracts import SUPPORTED_CONTRACT_VERSION, ContractErrorCode
from orvia_rag.core import CONTRACT_VERSION_HEADER, RagSettings
from orvia_rag.main import create_app
from orvia_rag.support.observability import JsonLogFormatter

_TEST_SERVICE_TOKEN = "test-contracts-service-token"
_AUTH_HEADERS = {"Authorization": f"Bearer {_TEST_SERVICE_TOKEN}"}


def _create_test_app() -> FastAPI:
    return create_app(
        settings=RagSettings(
            _env_file=None,
            app_env="test",
            log_level="INFO",
            service_token=SecretStr(_TEST_SERVICE_TOKEN),
        ),
        probes=[],
    )


def _valid_query_body() -> dict[str, object]:
    return {
        "contractVersion": SUPPORTED_CONTRACT_VERSION,
        "conversationId": str(uuid4()),
        "messageId": str(uuid4()),
        "question": "  Quelle est la date limite ? ",
        "spaceIds": [str(uuid4())],
        "language": "fr",
        "accessFilter": {
            "userId": str(uuid4()),
            "schoolIds": [str(uuid4())],
            "roleNames": ["student"],
            "groupIds": [],
        },
    }


def _valid_answer_body() -> dict[str, object]:
    now = datetime.now(tz=UTC).isoformat()
    doc_id = str(uuid4())
    ver_id = str(uuid4())
    return {
        "contractVersion": SUPPORTED_CONTRACT_VERSION,
        "id": str(uuid4()),
        "conversationId": str(uuid4()),
        "role": "assistant",
        "content": "La date limite est le 30 septembre [1].",
        "modelUsed": "mock-rag-v1",
        "status": "done",
        "notEnoughEvidence": False,
        "citations": [
            {
                "id": str(uuid4()),
                "marker": 1,
                "documentId": doc_id,
                "versionId": ver_id,
                "documentName": "Calendrier.pdf",
                "versionNumber": 1,
                "pageOrImageId": "page-1",
                "excerpt": "Date limite : 30 septembre.",
                "zone": {"x": 0.1, "y": 0.25, "width": 0.7, "height": 0.12},
                "available": True,
            }
        ],
        "retrievedPassages": [{"chunkId": "c1", "score": 0.94}],
        "createdAt": now,
        "updatedAt": now,
    }


def test_contracts_metadata_and_schema_endpoints() -> None:
    app = _create_test_app()
    with TestClient(app) as client:
        unauth_meta = client.get("/internal/v1/contracts")
        assert unauth_meta.status_code == 401
        assert unauth_meta.json()["errorCode"] == "RAG_UNAUTHORIZED"

        meta_res = client.get(
            "/internal/v1/contracts",
            headers={**_AUTH_HEADERS, "X-Request-Id": "req-meta-001"},
        )
        schema_res = client.get("/internal/v1/contracts/schema", headers=_AUTH_HEADERS)
        health_res = client.get("/internal/v1/health", headers=_AUTH_HEADERS)

    assert meta_res.status_code == 200
    assert meta_res.headers["X-Request-Id"] == "req-meta-001"
    meta = meta_res.json()
    assert meta["contractVersion"] == "1.0"
    assert meta["supportedVersions"] == ["1.0"]
    assert meta["requestId"] == "req-meta-001"
    assert "CONTRACT_UNSUPPORTED_VERSION" in meta["errorCodes"]
    assert "RagQueryRequest" in meta["models"]

    assert schema_res.status_code == 200
    schema = schema_res.json()
    assert schema["$schema"] == "https://json-schema.org/draft/2020-12/schema"
    assert schema["x-contractVersion"] == "1.0"
    assert "RagAnswerResponse" in schema["$defs"]

    assert health_res.status_code == 200


def test_validate_query_accepts_valid_and_normalizes_response() -> None:
    app = _create_test_app()
    with TestClient(app) as client:
        res = client.post(
            "/internal/v1/contracts/validate/query",
            json=_valid_query_body(),
            headers={
                **_AUTH_HEADERS,
                "X-Request-Id": "req-q-ok-01",
                CONTRACT_VERSION_HEADER: "1.0",
            },
        )

    assert res.status_code == 200
    assert res.headers["X-Request-Id"] == "req-q-ok-01"
    body = res.json()
    assert body["question"] == "Quelle est la date limite ?"
    assert body["contractVersion"] == "1.0"


def test_validate_endpoints_reject_unknown_contract_version_and_log_request_id() -> None:
    app = _create_test_app()
    contract_logger = logging.getLogger("orvia_rag.contracts")
    records: list[logging.LogRecord] = []

    class CaptureHandler(logging.Handler):
        def emit(self, record: logging.LogRecord) -> None:
            records.append(record)

    handler = CaptureHandler()
    contract_logger.addHandler(handler)
    try:
        with TestClient(app) as client:
            bad_body_ver = client.post(
                "/internal/v1/contracts/validate/query",
                json={**_valid_query_body(), "contractVersion": "2.0"},
                headers={**_AUTH_HEADERS, "X-Request-Id": "req-ver-body-99"},
            )
            bad_hdr_ver = client.post(
                "/internal/v1/contracts/validate/query",
                json=_valid_query_body(),
                headers={
                    **_AUTH_HEADERS,
                    "X-Request-Id": "req-ver-hdr-99",
                    CONTRACT_VERSION_HEADER: "9.9",
                },
            )
    finally:
        contract_logger.removeHandler(handler)

    for res, expected_req_id in (
        (bad_body_ver, "req-ver-body-99"),
        (bad_hdr_ver, "req-ver-hdr-99"),
    ):
        assert res.status_code == 400
        assert res.headers["X-Request-Id"] == expected_req_id
        payload = res.json()
        assert payload["errorCode"] == ContractErrorCode.CONTRACT_UNSUPPORTED_VERSION.value
        assert payload["requestId"] == expected_req_id
        assert payload["retryable"] is False
        assert len(payload["details"]) >= 1

    formatter = JsonLogFormatter()
    parsed_logs = [json.loads(formatter.format(rec)) for rec in records]
    assert len(parsed_logs) >= 2
    assert parsed_logs[0]["request_id"] == "req-ver-body-99"
    assert parsed_logs[0]["error_code"] == "CONTRACT_UNSUPPORTED_VERSION"
    assert parsed_logs[1]["request_id"] == "req-ver-hdr-99"
    assert parsed_logs[1]["error_code"] == "CONTRACT_UNSUPPORTED_VERSION"


def test_validate_endpoints_reject_malformed_payloads_with_structured_errors() -> None:
    app = _create_test_app()
    missing_acl = _valid_query_body()
    del missing_acl["accessFilter"]
    dup_uuid = str(uuid4())

    with TestClient(app) as client:
        acl_res = client.post(
            "/internal/v1/contracts/validate/query",
            json=missing_acl,
            headers={**_AUTH_HEADERS, "X-Request-Id": "req-missing-acl"},
        )
        acl_null_res = client.post(
            "/internal/v1/contracts/validate/query",
            json={**_valid_query_body(), "accessFilter": None},
            headers={**_AUTH_HEADERS, "X-Request-Id": "req-null-acl"},
        )
        plain_text_res = client.post(
            "/internal/v1/contracts/validate/query",
            content="plain text payload",
            headers={**_AUTH_HEADERS, "Content-Type": "text/plain"},
        )
        dup_res = client.post(
            "/internal/v1/contracts/validate/query",
            json={**_valid_query_body(), "spaceIds": [dup_uuid, dup_uuid]},
            headers=_AUTH_HEADERS,
        )
        bad_json_res = client.post(
            "/internal/v1/contracts/validate/query",
            content="{not-valid-json",
            headers={**_AUTH_HEADERS, "Content-Type": "application/json"},
        )
        answer_ok = client.post(
            "/internal/v1/contracts/validate/answer",
            json=_valid_answer_body(),
            headers=_AUTH_HEADERS,
        )
        answer_bad = client.post(
            "/internal/v1/contracts/validate/answer",
            json={**_valid_answer_body(), "notEnoughEvidence": True},
            headers=_AUTH_HEADERS,
        )
        ingest_bad = client.post(
            "/internal/v1/contracts/validate/ingest",
            json={
                "idempotencyKey": "k-1",
                "schoolId": str(uuid4()),
                "spaceId": str(uuid4()),
                "documentId": str(uuid4()),
                "versionId": str(uuid4()),
                "versionNo": 1,
                "storageKey": "../escape.pdf",
                "mimeType": "application/pdf",
                "checksum": "b" * 64,
            },
            headers=_AUTH_HEADERS,
        )
        status_bad = client.post(
            "/internal/v1/contracts/validate/version-status",
            json={
                "jobId": "job-1",
                "documentId": str(uuid4()),
                "versionId": str(uuid4()),
                "status": "error",
            },
            headers=_AUTH_HEADERS,
        )

    assert acl_res.status_code == 400
    assert acl_res.json()["errorCode"] == ContractErrorCode.RAG_ACCESS_FILTER_REQUIRED.value
    assert acl_res.json()["requestId"] == "req-missing-acl"

    assert acl_null_res.status_code == 400
    assert acl_null_res.json()["errorCode"] == ContractErrorCode.RAG_ACCESS_FILTER_REQUIRED.value
    assert acl_null_res.json()["requestId"] == "req-null-acl"

    assert plain_text_res.status_code == 400
    assert plain_text_res.json()["errorCode"] == ContractErrorCode.CONTRACT_VALIDATION_ERROR.value

    assert dup_res.status_code == 400
    assert dup_res.json()["errorCode"] == ContractErrorCode.CONTRACT_VALIDATION_ERROR.value

    assert bad_json_res.status_code == 400
    assert bad_json_res.json()["errorCode"] == ContractErrorCode.CONTRACT_VALIDATION_ERROR.value

    assert answer_ok.status_code == 200
    assert answer_bad.status_code == 400
    assert answer_bad.json()["errorCode"] == ContractErrorCode.CONTRACT_VALIDATION_ERROR.value

    assert ingest_bad.status_code == 400
    assert ingest_bad.json()["errorCode"] == ContractErrorCode.CONTRACT_VALIDATION_ERROR.value

    assert status_bad.status_code == 400
    assert status_bad.json()["errorCode"] == ContractErrorCode.CONTRACT_VALIDATION_ERROR.value


def test_unhandled_exception_returns_redacted_contract_error_with_request_id() -> None:
    app = _create_test_app()
    crash_router = APIRouter()

    @crash_router.get("/internal/v1/contracts/_boom")
    async def trigger_boom() -> None:
        raise RuntimeError("mysql://orvia:SecretPass99@db:3306/orvia failed")

    app.include_router(crash_router)

    with TestClient(app, raise_server_exceptions=False) as client:
        res = client.get(
            "/internal/v1/contracts/_boom",
            headers={**_AUTH_HEADERS, "X-Request-Id": "req-boom-500"},
        )

    assert res.status_code == 500
    assert res.headers["X-Request-Id"] == "req-boom-500"
    body = res.json()
    assert body["errorCode"] == ContractErrorCode.RAG_INTERNAL_ERROR.value
    assert body["requestId"] == "req-boom-500"
    assert body["retryable"] is True
    assert "SecretPass99" not in json.dumps(body)
