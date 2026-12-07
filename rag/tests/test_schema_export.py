"""Tests for Draft 2020-12 JSON Schema export and schema drift guard (#215)."""

import json
from pathlib import Path

from orvia_rag.contracts.schema_export import (
    DEFAULT_SCHEMA_PATH,
    build_contract_json_schema_bundle,
    main,
    render_contract_schema_json,
)


def test_committed_contract_schema_is_up_to_date() -> None:
    assert DEFAULT_SCHEMA_PATH.is_file()
    assert main(["--check"]) == 0
    assert DEFAULT_SCHEMA_PATH.read_text(encoding="utf-8") == render_contract_schema_json()


def test_schema_export_cli_writes_and_detects_drift(tmp_path: Path) -> None:
    out_file = tmp_path / "contract.schema.json"
    assert main(["--check", "--output", str(out_file)]) == 1

    assert main(["--output", str(out_file)]) == 0
    assert main(["--check", "--output", str(out_file)]) == 0

    parsed = json.loads(out_file.read_text(encoding="utf-8"))
    assert parsed["$schema"] == "https://json-schema.org/draft/2020-12/schema"
    assert parsed["x-contractVersion"] == "1.0"

    out_file.write_text("{}\n", encoding="utf-8")
    assert main(["--check", "--output", str(out_file)]) == 1


def test_exported_schema_preserves_key_contract_constraints() -> None:
    bundle = build_contract_json_schema_bundle()
    defs = bundle["$defs"]

    query_schema = defs["RagQueryRequest"]
    assert query_schema["additionalProperties"] is False
    assert query_schema["properties"]["question"]["maxLength"] == 4000
    assert query_schema["properties"]["question"]["minLength"] == 1
    assert query_schema["properties"]["question"]["pattern"] == r"\S"
    assert query_schema["properties"]["spaceIds"]["maxItems"] == 10
    assert query_schema["properties"]["spaceIds"]["uniqueItems"] is True
    assert query_schema["properties"]["contractVersion"]["enum"] == ["1.0"]

    answer_schema = defs["RagAnswerResponse"]
    assert answer_schema["additionalProperties"] is False
    assert len(answer_schema["allOf"]) == 2
    assert answer_schema["allOf"][0]["then"]["properties"]["citations"]["maxItems"] == 0
    assert answer_schema["allOf"][1]["then"]["properties"]["content"]["minLength"] == 1
    assert answer_schema["allOf"][1]["then"]["properties"]["content"]["pattern"] == r"\S"

    zone_schema = defs["CitationZone"]
    assert zone_schema["properties"]["width"]["exclusiveMinimum"] == 0.0
    assert zone_schema["properties"]["height"]["exclusiveMinimum"] == 0.0

    ingest_schema = defs["RagIngestRequest"]
    assert ingest_schema["properties"]["checksum"]["minLength"] == 64
    assert ingest_schema["properties"]["checksum"]["maxLength"] == 64
    assert "pattern" in ingest_schema["properties"]["checksum"]
    assert "languageHint" in ingest_schema["properties"]

    callback_schema = defs["RagVersionStatusCallback"]
    assert callback_schema["allOf"][0]["then"]["required"] == ["reason"]
