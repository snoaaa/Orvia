"""Unit tests for shared contract models, bounds, and domain invariants (#119, #215)."""

from datetime import UTC, datetime
from uuid import uuid4

import pytest
from pydantic import ValidationError

from orvia_rag.contracts import (
    SUPPORTED_CONTRACT_VERSION,
    AccessFilter,
    CitationZone,
    ContractError,
    ContractErrorCode,
    MessageCitation,
    RagAnswerResponse,
    RagIngestAcceptedResponse,
    RagIngestRequest,
    RagQueryRequest,
    RagRequestMetricsPayload,
    RagTracePayload,
    RagVersionStatusCallback,
    RetrievedPassageRecord,
)


def _sample_access_filter(**overrides: object) -> dict[str, object]:
    base: dict[str, object] = {
        "userId": str(uuid4()),
        "schoolIds": [str(uuid4())],
        "roleNames": ["student"],
        "groupIds": [str(uuid4())],
        "allowAllSchools": False,
    }
    base.update(overrides)
    return base


def _sample_query_payload(**overrides: object) -> dict[str, object]:
    base: dict[str, object] = {
        "contractVersion": SUPPORTED_CONTRACT_VERSION,
        "requestId": "req-query-001",
        "conversationId": str(uuid4()),
        "messageId": str(uuid4()),
        "question": "  Quelles sont les conditions d'inscription ?  ",
        "spaceIds": [str(uuid4()).upper()],
        "language": "fr",
        "accessFilter": _sample_access_filter(),
    }
    base.update(overrides)
    return base


def _sample_answer_payload(**overrides: object) -> dict[str, object]:
    doc_id = str(uuid4())
    ver_id = str(uuid4())
    now = datetime.now(tz=UTC).isoformat()
    base: dict[str, object] = {
        "contractVersion": SUPPORTED_CONTRACT_VERSION,
        "requestId": "req-answer-001",
        "id": str(uuid4()),
        "conversationId": str(uuid4()),
        "role": "assistant",
        "content": "Les inscriptions ferment le 15 septembre [1] selon le reglement [2].",
        "modelUsed": "mock-rag-v1",
        "parameters": {"temperature": 0.1, "topK": 8},
        "status": "done",
        "notEnoughEvidence": False,
        "citations": [
            {
                "id": str(uuid4()),
                "marker": 1,
                "documentId": doc_id,
                "versionId": ver_id,
                "documentName": "Reglement Scolaire 2026.pdf",
                "versionNumber": 1,
                "pageOrImageId": "page-1",
                "excerpt": "Cloture des dossiers le 15 septembre.",
                "zone": {"x": 0.1, "y": 0.2, "width": 0.8, "height": 0.15},
                "available": True,
            },
            {
                "id": str(uuid4()),
                "marker": 2,
                "documentId": doc_id,
                "versionId": ver_id,
                "documentName": "Reglement Scolaire 2026.pdf",
                "versionNumber": 1,
                "pageOrImageId": "page-2",
                "excerpt": "Piece justificative requise.",
                "zone": None,
                "available": True,
            },
        ],
        "retrievedPassages": [
            {
                "chunkId": "chunk-1",
                "score": 0.91,
                "documentId": doc_id,
                "versionId": ver_id,
                "pageOrImageId": "page-1",
            }
        ],
        "metrics": {
            "modelUsed": "mock-rag-v1",
            "latencyTotalMs": 142.5,
            "retrievalMs": 32.0,
            "rerankMs": 18.5,
            "generationMs": 92.0,
            "tokensIn": 450,
            "tokensOut": 64,
            "cost": 0.0012,
            "chunksRetrieved": 8,
            "chunksUsed": 2,
            "citationsValid": 2,
            "citationsInvalid": 0,
            "insufficientEvidence": False,
            "status": "success",
        },
        "trace": {
            "configVersion": "v1",
            "collection": "orvia_chunks_v1",
            "retrievedChunkIds": ["chunk-1"],
            "rerankedChunkIds": ["chunk-1"],
            "finalContextTokens": 450,
            "stageTimingsMs": {"retrieval": 32.0, "generation": 92.0},
        },
        "createdAt": now,
        "updatedAt": now,
    }
    base.update(overrides)
    return base


def test_rag_query_request_normalizes_camelcase_payload() -> None:
    raw_space = str(uuid4()).upper()
    model = RagQueryRequest.model_validate(_sample_query_payload(spaceIds=[raw_space]))

    assert model.contract_version == SUPPORTED_CONTRACT_VERSION
    assert model.question == "Quelles sont les conditions d'inscription ?"
    assert model.space_ids == [raw_space.lower()]
    assert model.language == "fr"

    dumped = model.model_dump(mode="json", by_alias=True)
    assert dumped["contractVersion"] == SUPPORTED_CONTRACT_VERSION
    assert dumped["conversationId"] == model.conversation_id
    assert "conversation_id" not in dumped


def test_rag_query_request_rejects_invalid_questions_spaces_version_and_extras() -> None:
    with pytest.raises(ValidationError):
        RagQueryRequest.model_validate(_sample_query_payload(contractVersion="2.0"))

    for bad_question in ("", "   \t\n  ", "x" * 4001):
        with pytest.raises(ValidationError):
            RagQueryRequest.model_validate(_sample_query_payload(question=bad_question))

    dup_uuid = str(uuid4())
    with pytest.raises(ValidationError):
        RagQueryRequest.model_validate(
            _sample_query_payload(spaceIds=[dup_uuid.lower(), dup_uuid.upper()])
        )

    with pytest.raises(ValidationError):
        RagQueryRequest.model_validate(
            _sample_query_payload(spaceIds=[str(uuid4()) for _ in range(11)])
        )

    with pytest.raises(ValidationError):
        RagQueryRequest.model_validate(_sample_query_payload(role="admin"))

    payload_no_acl = _sample_query_payload()
    del payload_no_acl["accessFilter"]
    with pytest.raises(ValidationError):
        RagQueryRequest.model_validate(payload_no_acl)

    for non_canonical_uuid in (
        "550e8400e29b41d4a716446655440000",
        "{550e8400-e29b-41d4-a716-446655440000}",
        "urn:uuid:550e8400-e29b-41d4-a716-446655440000",
    ):
        with pytest.raises(ValidationError):
            RagQueryRequest.model_validate(_sample_query_payload(conversationId=non_canonical_uuid))


def test_access_filter_dedupes_and_checks_scope() -> None:
    uid = str(uuid4())
    sid = str(uuid4())
    rid = str(uuid4())
    acl = AccessFilter.model_validate(
        {
            "userId": uid,
            "schoolIds": [sid.upper(), sid.lower()],
            "roleNames": ["teacher", "teacher"],
            "roleIds": [rid.upper(), rid.lower()],
            "groupIds": [],
        }
    )
    assert acl.school_ids == [sid]
    assert acl.role_names == ["teacher"]
    assert acl.role_ids == [rid]
    assert acl.has_any_scope() is True

    role_id_only = AccessFilter.model_validate({"userId": uid, "roleIds": [rid]})
    assert role_id_only.has_any_scope() is True

    empty_acl = AccessFilter.model_validate({"userId": uid})
    assert empty_acl.has_any_scope() is False


def test_citation_zone_bounds_and_ieee754_tolerance() -> None:
    exact = CitationZone.model_validate({"x": 0.1, "y": 0.9, "width": 0.9, "height": 0.1})
    assert exact.x + exact.width == pytest.approx(1.0)
    assert exact.y + exact.height == pytest.approx(1.0)

    for bad_zone in (
        {"x": 0.0, "y": 0.0, "width": 0.0, "height": 0.5},
        {"x": 0.0, "y": 0.0, "width": 0.5, "height": 0.0},
        {"x": 0.5, "y": 0.1, "width": 0.6, "height": 0.2},
        {"x": 0.1, "y": 0.8, "width": 0.2, "height": 0.3},
        {"x": -0.01, "y": 0.1, "width": 0.2, "height": 0.2},
    ):
        with pytest.raises(ValidationError):
            CitationZone.model_validate(bad_zone)


def test_rag_answer_response_accepts_grounded_and_insufficient_evidence_examples() -> None:
    grounded = RagAnswerResponse.model_validate(_sample_answer_payload())
    assert len(grounded.citations) == 2
    assert grounded.not_enough_evidence is False

    insufficient = RagAnswerResponse.model_validate(
        _sample_answer_payload(
            content=(
                "I do not have enough verified evidence in the selected documents "
                "to answer reliably."
            ),
            notEnoughEvidence=True,
            citations=[],
            metrics=RagRequestMetricsPayload(
                model_used="mock-rag-v1",
                latency_total_ms=60.0,
                insufficient_evidence=True,
                status="fallback",
            ).model_dump(mode="json", by_alias=True),
            trace=RagTracePayload(config_version="v1").model_dump(mode="json", by_alias=True),
        )
    )
    assert insufficient.not_enough_evidence is True
    assert insufficient.citations == []


def test_rag_answer_response_enforces_citation_and_evidence_invariants() -> None:
    with pytest.raises(ValidationError):
        RagAnswerResponse.model_validate(_sample_answer_payload(notEnoughEvidence=True))

    with pytest.raises(ValidationError):
        RagAnswerResponse.model_validate(
            _sample_answer_payload(
                notEnoughEvidence=True,
                citations=[],
                content="No evidence found [1].",
                metrics={
                    "modelUsed": "mock-rag-v1",
                    "latencyTotalMs": 20.0,
                    "insufficientEvidence": True,
                },
            )
        )

    # Inline markers inside code fences or markdown links should not trigger false positives.
    now = datetime.now(tz=UTC).isoformat()
    safe_code_no_evidence = RagAnswerResponse.model_validate(
        {
            "id": str(uuid4()),
            "conversationId": str(uuid4()),
            "content": "Insufficient evidence. See syntax `[1]` or [docs](https://example.com).",
            "modelUsed": "mock-rag-v1",
            "status": "done",
            "notEnoughEvidence": True,
            "citations": [],
            "createdAt": now,
            "updatedAt": now,
        }
    )
    assert safe_code_no_evidence.not_enough_evidence is True

    base_citations = _sample_answer_payload()["citations"]
    assert isinstance(base_citations, list)

    with pytest.raises(ValidationError):
        RagAnswerResponse.model_validate(
            _sample_answer_payload(
                content="Order issue [2] then [1].",
                citations=list(reversed(base_citations)),
            )
        )

    with pytest.raises(ValidationError):
        RagAnswerResponse.model_validate(_sample_answer_payload(content="Unknown citation [3]."))

    with pytest.raises(ValidationError):
        RagAnswerResponse.model_validate(_sample_answer_payload(content="   ", citations=[]))

    with pytest.raises(ValidationError):
        RagAnswerResponse.model_validate(
            _sample_answer_payload(
                status="done",
                notEnoughEvidence=True,
                citations=[],
                content="   ",
            )
        )

    with pytest.raises(ValidationError):
        RagRequestMetricsPayload.model_validate(
            {
                "modelUsed": "mock-rag-v1",
                "latencyTotalMs": float("nan"),
            }
        )

    with pytest.raises(ValidationError):
        RagTracePayload.model_validate({"stageTimingsMs": {"retrieval": -1.0}})


def test_ingestion_and_status_callback_contracts() -> None:
    req = RagIngestRequest.model_validate(
        {
            "contractVersion": "1.0",
            "idempotencyKey": "ingest:doc-1:v1",
            "schoolId": str(uuid4()),
            "spaceId": str(uuid4()),
            "documentId": str(uuid4()),
            "versionId": str(uuid4()),
            "versionNo": 1,
            "storageKey": "spaces/s1/docs/guide.pdf",
            "mimeType": "Application/PDF",
            "checksum": "A" * 64,
            "languageHint": "fr",
            "accessRules": [{"type": "school", "targetId": str(uuid4())}],
        }
    )
    assert req.mime_type == "application/pdf"
    assert req.checksum == "a" * 64
    assert req.language_hint == "fr"

    with pytest.raises(ValidationError):
        RagIngestRequest.model_validate(
            {
                **req.model_dump(mode="json", by_alias=True),
                "languageHint": "de",
            }
        )

    for bad_key in ("../etc/passwd", "/absolute/key.pdf", r"spaces\win\file.pdf"):
        with pytest.raises(ValidationError):
            RagIngestRequest.model_validate(
                {
                    **req.model_dump(mode="json", by_alias=True),
                    "storageKey": bad_key,
                }
            )

    with pytest.raises(ValidationError):
        RagIngestRequest.model_validate(
            {
                **req.model_dump(mode="json", by_alias=True),
                "checksum": "not-a-sha256",
            }
        )

    accepted = RagIngestAcceptedResponse.model_validate(
        {
            "jobId": "job-123",
            "documentId": str(uuid4()),
            "versionId": str(uuid4()),
            "acceptedAt": datetime.now(tz=UTC).isoformat(),
        }
    )
    assert accepted.status == "pending"

    cb_ok = RagVersionStatusCallback.model_validate(
        {
            "jobId": "job-123",
            "documentId": str(uuid4()),
            "versionId": str(uuid4()),
            "status": "available",
            "pageCount": 12,
            "chunkCount": 48,
            "ocrConfidence": 0.97,
        }
    )
    assert cb_ok.status == "available"

    with pytest.raises(ValidationError):
        RagVersionStatusCallback.model_validate(
            {
                "jobId": "job-123",
                "documentId": str(uuid4()),
                "versionId": str(uuid4()),
                "status": "error",
            }
        )


def test_contract_error_defaults_and_message_citation_serialization() -> None:
    err = ContractError(ContractErrorCode.RAG_TIMEOUT, "Vector search timed out")
    assert err.http_status == 504
    assert err.retryable is True

    citation = MessageCitation.model_validate(
        {
            "id": str(uuid4()),
            "marker": 1,
            "documentId": str(uuid4()),
            "versionId": str(uuid4()),
            "documentName": "Syllabus.pdf",
            "versionNumber": 2,
            "pageOrImageId": "page-4",
            "excerpt": "Examen final le 20 juin.",
            "zone": {"x": 0.05, "y": 0.1, "width": 0.4, "height": 0.08},
            "available": False,
        }
    )
    passage = RetrievedPassageRecord.model_validate({"chunkId": "c-1", "score": 0.88})
    assert citation.available is False
    assert passage.score == pytest.approx(0.88)
