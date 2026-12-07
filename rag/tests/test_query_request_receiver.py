"""Tests for query request receiver, mandatory ACL gate, and collection resolution (#239)."""

from __future__ import annotations

import json
import logging
from datetime import UTC, datetime
from pathlib import Path
from uuid import uuid4

from fastapi import FastAPI
from fastapi.testclient import TestClient
from pydantic import SecretStr

from orvia_rag.contracts import (
    SUPPORTED_CONTRACT_VERSION,
    ContractErrorCode,
    RagAnswerResponse,
    RagQueryRequest,
)
from orvia_rag.core import CONTRACT_VERSION_HEADER, RagSettings
from orvia_rag.main import create_app
from orvia_rag.query_pipeline.request_receiver import PreparedQueryContext
from orvia_rag.stores.relational_store import (
    RelationalStoreRepository,
    create_rag_engine,
    create_session_factory,
    run_upgrade,
)
from orvia_rag.support.observability import JsonLogFormatter

_TEST_SERVICE_TOKEN = "test-query-receiver-token-239"
_AUTH_HEADERS = {"Authorization": f"Bearer {_TEST_SERVICE_TOKEN}"}


class _RecordingRunner:
    """Fake downstream query runner recording prepared contexts without touching Qdrant."""

    def __init__(self) -> None:
        self.contexts: list[PreparedQueryContext] = []

    async def execute(self, context: PreparedQueryContext) -> RagAnswerResponse:
        self.contexts.append(context)
        now = datetime.now(tz=UTC)
        col = context.collection
        return RagAnswerResponse(
            contract_version=SUPPORTED_CONTRACT_VERSION,
            request_id=context.request_id,
            id=context.request.message_id,
            conversation_id=context.request.conversation_id,
            role="assistant",
            content="Réponse de test.",
            model_used="test-runner",
            parameters={
                "collection": col.collection_name if col else None,
                "resolvedFrom": col.resolved_from if col else None,
            },
            status="done",
            not_enough_evidence=True,
            citations=[],
            retrieved_passages=[],
            created_at=now,
            updated_at=now,
        )


def _create_sqlite_repo(tmp_path: Path) -> RelationalStoreRepository:
    dsn = f"sqlite:///{(tmp_path / 'query_receiver.db').as_posix()}"
    run_upgrade(dsn)
    engine = create_rag_engine(dsn)
    return RelationalStoreRepository(create_session_factory(engine))


def _create_test_app(
    *,
    settings_overrides: dict[str, object] | None = None,
    repository: RelationalStoreRepository | None = None,
    runner: _RecordingRunner | None = None,
) -> FastAPI:
    base_kwargs: dict[str, object] = {
        "_env_file": None,
        "app_env": "test",
        "log_level": "INFO",
        "service_token": SecretStr(_TEST_SERVICE_TOKEN),
        "relational_store_url": None,
        "vector_store_url": None,
        "redis_url": None,
    }
    if settings_overrides:
        base_kwargs.update(settings_overrides)
    settings = RagSettings(**base_kwargs)  # type: ignore[arg-type]
    return create_app(
        settings=settings,
        probes=[],
        ingestion_repository=repository,
        query_runner=runner,
    )


def _valid_query_payload(**overrides: object) -> dict[str, object]:
    payload: dict[str, object] = {
        "contractVersion": SUPPORTED_CONTRACT_VERSION,
        "conversationId": str(uuid4()),
        "messageId": str(uuid4()),
        "question": "Quel est le délai de recours interne ?",
        "spaceIds": [str(uuid4())],
        "language": "fr",
        "accessFilter": {
            "userId": str(uuid4()),
            "schoolIds": [str(uuid4())],
            "roleNames": ["STUDENT"],
            "groupIds": [],
            "allowAllSchools": False,
        },
        "trace": True,
    }
    payload.update(overrides)
    return payload


def test_query_requires_auth_and_access_filter() -> None:
    runner = _RecordingRunner()
    app = _create_test_app(runner=runner)

    with TestClient(app) as client:
        unauth = client.post("/internal/v1/query", json=_valid_query_payload())
        assert unauth.status_code == 401
        assert unauth.json()["errorCode"] == ContractErrorCode.RAG_UNAUTHORIZED.value

        missing_filter_body = _valid_query_payload()
        del missing_filter_body["accessFilter"]
        missing_filter = client.post(
            "/internal/v1/query",
            json=missing_filter_body,
            headers=_AUTH_HEADERS,
        )
        assert missing_filter.status_code == 400
        assert (
            missing_filter.json()["errorCode"] == ContractErrorCode.RAG_ACCESS_FILTER_REQUIRED.value
        )

        bad_header = client.post(
            "/internal/v1/query",
            json=_valid_query_payload(),
            headers={**_AUTH_HEADERS, CONTRACT_VERSION_HEADER: "9.9"},
        )
        assert bad_header.status_code == 400
        assert (
            bad_header.json()["errorCode"] == ContractErrorCode.CONTRACT_UNSUPPORTED_VERSION.value
        )

    assert runner.contexts == []


def test_empty_access_filter_returns_empty_access_without_searching() -> None:
    runner = _RecordingRunner()
    unknown_space = str(uuid4())
    app = _create_test_app(
        settings_overrides={"known_space_ids": [str(uuid4())]},
        runner=runner,
    )

    empty_cases = [
        {
            "userId": str(uuid4()),
            "schoolIds": [],
            "roleNames": [],
            "roleIds": [],
            "groupIds": [],
            "allowAllSchools": False,
        },
        {
            "userId": str(uuid4()),
            "schoolIds": [],
            "roleNames": ["STUDENT"],
            "roleIds": [],
            "groupIds": [],
            "allowAllSchools": False,
        },
    ]

    with TestClient(app) as client:
        for idx, access_filter in enumerate(empty_cases):
            res = client.post(
                "/internal/v1/query",
                json=_valid_query_payload(
                    language="en" if idx == 1 else "fr",
                    spaceIds=[unknown_space],
                    accessFilter=access_filter,
                ),
                headers={**_AUTH_HEADERS, "X-Request-Id": f"req-empty-{idx}"},
            )
            assert res.status_code == 200
            body = res.json()
            assert body["requestId"] == f"req-empty-{idx}"
            assert body["modelUsed"] == "policy-no-access"
            assert body["notEnoughEvidence"] is True
            assert body["citations"] == []
            assert body["retrievedPassages"] == []
            assert body["metrics"]["insufficientEvidence"] is True
            assert body["metrics"]["chunksRetrieved"] == 0
            assert "request_receive" in body["trace"]["stageTimingsMs"]

    # Crucial security invariant: downstream search runner must NEVER be invoked.
    assert runner.contexts == []


def test_unknown_space_returns_rag_space_not_found(tmp_path: Path) -> None:
    repo = _create_sqlite_repo(tmp_path)
    known_space = str(uuid4())
    unknown_space = str(uuid4())
    school_id = str(uuid4())
    doc_id = str(uuid4())
    ver_id = str(uuid4())

    cfg = repo.upsert_collection_config(
        collection_name="orvia_chunks_school_a",
        config_version="v1",
        embedding_model="BAAI/bge-m3",
        embedding_dimension=1024,
        chunk_size_tokens=512,
        chunk_overlap_tokens=64,
        prompt_version="prompt-v1",
        activate=True,
    )
    repo.upsert_registry_entry(
        document_id=doc_id,
        version_id=ver_id,
        school_id=school_id,
        space_id=known_space,
        collection_id=cfg.id,
        checksum="a" * 64,
        index_state="indexed",
    )
    repo.activate_indexed_version(
        document_id=doc_id,
        version_id=ver_id,
        collection_id=cfg.id,
        page_count=1,
        chunk_count=3,
    )

    runner = _RecordingRunner()
    app = _create_test_app(repository=repo, runner=runner)

    with TestClient(app) as client:
        missing_res = client.post(
            "/internal/v1/query",
            json=_valid_query_payload(
                spaceIds=[unknown_space],
                accessFilter={
                    "userId": str(uuid4()),
                    "schoolIds": [school_id],
                    "roleNames": ["STUDENT"],
                    "groupIds": [],
                },
            ),
            headers={**_AUTH_HEADERS, "X-Request-Id": "req-unknown-space"},
        )
        assert missing_res.status_code == 404
        assert missing_res.headers["X-Request-Id"] == "req-unknown-space"
        err = missing_res.json()
        assert err["errorCode"] == ContractErrorCode.RAG_SPACE_NOT_FOUND.value
        assert err["details"][0]["field"] == "spaceIds"
        assert err["details"][0]["code"] == "space_not_found"

        valid_res = client.post(
            "/internal/v1/query",
            json=_valid_query_payload(
                spaceIds=[known_space],
                accessFilter={
                    "userId": str(uuid4()),
                    "schoolIds": [school_id],
                    "roleNames": ["STUDENT"],
                    "groupIds": [],
                },
            ),
            headers={**_AUTH_HEADERS, "X-Request-Id": "req-known-space"},
        )
        assert valid_res.status_code == 200
        assert valid_res.json()["parameters"] == {
            "collection": "orvia_chunks_school_a",
            "resolvedFrom": "registry",
        }

    assert len(runner.contexts) == 1
    ctx = runner.contexts[0]
    assert ctx.request_id == "req-known-space"
    assert ctx.collection is not None
    assert ctx.collection.collection_name == "orvia_chunks_school_a"
    assert "request_receive" in ctx.timer.stage_timings_ms
    assert "collection_resolve" in ctx.timer.stage_timings_ms


def test_collection_resolution_priority_and_privacy_logs() -> None:
    space_mapped = str(uuid4())
    school_mapped = str(uuid4())
    school_other = str(uuid4())
    runner = _RecordingRunner()
    app = _create_test_app(
        settings_overrides={
            "space_collection_map": {space_mapped: "col_from_space"},
            "school_collection_map": {school_mapped: "col_from_school"},
            "vector_collection_alias": "orvia_chunks_live",
        },
        runner=runner,
    )

    secret_question = "Mot de passe confidentiel élève 998123"
    query_logger = logging.getLogger("orvia_rag.query.request_receiver")
    records: list[logging.LogRecord] = []

    class CaptureHandler(logging.Handler):
        def emit(self, record: logging.LogRecord) -> None:
            records.append(record)

    handler = CaptureHandler()
    query_logger.addHandler(handler)
    try:
        with TestClient(app) as client:
            r1 = client.post(
                "/internal/v1/query",
                json=_valid_query_payload(
                    question=secret_question,
                    spaceIds=[space_mapped],
                    accessFilter={
                        "userId": str(uuid4()),
                        "schoolIds": [school_mapped],
                        "roleNames": ["STUDENT"],
                        "groupIds": [],
                    },
                ),
                headers=_AUTH_HEADERS,
            )
            assert r1.status_code == 200
            assert r1.json()["parameters"] == {
                "collection": "col_from_space",
                "resolvedFrom": "space_map",
            }
            assert r1.json()["requestId"]

            r2 = client.post(
                "/internal/v1/query",
                json=_valid_query_payload(
                    spaceIds=[],
                    accessFilter={
                        "userId": str(uuid4()),
                        "schoolIds": [school_mapped],
                        "roleNames": ["STAFF"],
                        "groupIds": [],
                    },
                ),
                headers=_AUTH_HEADERS,
            )
            assert r2.status_code == 200
            assert r2.json()["parameters"] == {
                "collection": "col_from_school",
                "resolvedFrom": "school_map",
            }

            r3 = client.post(
                "/internal/v1/query",
                json=_valid_query_payload(
                    spaceIds=[],
                    accessFilter={
                        "userId": str(uuid4()),
                        "schoolIds": [school_other],
                        "roleNames": [],
                        "groupIds": [],
                        "allowAllSchools": True,
                    },
                ),
                headers=_AUTH_HEADERS,
            )
            assert r3.status_code == 200
            assert r3.json()["parameters"] == {
                "collection": "orvia_chunks_live",
                "resolvedFrom": "alias",
            }
    finally:
        query_logger.removeHandler(handler)

    formatter = JsonLogFormatter()
    formatted_logs = [formatter.format(rec) for rec in records]
    assert formatted_logs
    for line in formatted_logs:
        assert secret_question not in line
        parsed = json.loads(line)
        assert parsed["request_id"]
        assert "access_filter_sha256" in parsed
        assert "question_sha256" in parsed


def test_default_unconfigured_pipeline_returns_valid_refusal_answer() -> None:
    app = _create_test_app()
    req = RagQueryRequest.model_validate(_valid_query_payload(spaceIds=[]))

    with TestClient(app) as client:
        res = client.post(
            "/internal/v1/query",
            json=req.model_dump(mode="json", by_alias=True),
            headers={**_AUTH_HEADERS, "X-Request-Id": "req-default-239"},
        )

    assert res.status_code == 200
    body = res.json()
    assert body["requestId"] == "req-default-239"
    assert body["notEnoughEvidence"] is True
    assert body["citations"] == []
    assert body["trace"]["collection"] == "orvia_chunks_v1"
