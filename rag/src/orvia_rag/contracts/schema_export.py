"""JSON Schema export utility for backend contract test interoperability (#215)."""

import argparse
import json
from pathlib import Path
from typing import Any

from pydantic import BaseModel
from pydantic.json_schema import JsonSchemaMode, models_json_schema

from orvia_rag.contracts.base import SUPPORTED_CONTRACT_VERSION
from orvia_rag.contracts.chat import (
    AccessFilter,
    CitationZone,
    ConversationTurn,
    MessageCitation,
    RagAnswerResponse,
    RagQueryRequest,
    RagRequestMetricsPayload,
    RagTracePayload,
    RetrievedPassageRecord,
)
from orvia_rag.contracts.errors import ContractErrorResponse
from orvia_rag.contracts.health import HealthResponse, ReadinessResponse, StoreHealthReport
from orvia_rag.contracts.ingestion import (
    AccessRuleSnapshot,
    RagIngestAcceptedResponse,
    RagIngestRequest,
    RagReindexAcceptedResponse,
    RagReindexItem,
    RagReindexRequest,
    RagReindexStatusResponse,
    RagVersionStatusCallback,
)
from orvia_rag.contracts.search import RagSearchHit, RagSearchRequest, RagSearchResponse

# Repository root relative to rag/src/orvia_rag/contracts/schema_export.py -> rag/schemas/
DEFAULT_SCHEMA_PATH = (
    Path(__file__).resolve().parents[3] / "schemas" / "internal-v1.contract.schema.json"
)

CONTRACT_MODELS: tuple[type[BaseModel], ...] = (
    AccessFilter,
    AccessRuleSnapshot,
    CitationZone,
    ContractErrorResponse,
    ConversationTurn,
    HealthResponse,
    MessageCitation,
    RagAnswerResponse,
    RagIngestAcceptedResponse,
    RagIngestRequest,
    RagQueryRequest,
    RagReindexAcceptedResponse,
    RagReindexItem,
    RagReindexRequest,
    RagReindexStatusResponse,
    RagRequestMetricsPayload,
    RagSearchHit,
    RagSearchRequest,
    RagSearchResponse,
    RagTracePayload,
    RagVersionStatusCallback,
    ReadinessResponse,
    RetrievedPassageRecord,
    StoreHealthReport,
)


def build_contract_json_schema_bundle() -> dict[str, Any]:
    """Build a deterministic Draft 2020-12 JSON Schema bundle for all internal v1 contracts."""
    model_inputs: list[tuple[type[BaseModel], JsonSchemaMode]] = [
        (model, "validation") for model in CONTRACT_MODELS
    ]
    _, top_level = models_json_schema(
        model_inputs,
        by_alias=True,
        title="Orvia Internal RAG Contract Schemas",
        description=(
            f"Shared contract version {SUPPORTED_CONTRACT_VERSION} schemas "
            "exported by orvia-rag for backend contract tests (#215)."
        ),
        ref_template="#/$defs/{model}",
    )

    bundle: dict[str, Any] = {
        "$schema": "https://json-schema.org/draft/2020-12/schema",
        "$id": "https://orvia.internal/schemas/internal-v1.contract.schema.json",
        "title": top_level["title"],
        "description": top_level["description"],
        "x-contractVersion": SUPPORTED_CONTRACT_VERSION,
        "$defs": top_level.get("$defs", {}),
    }
    return bundle


def render_contract_schema_json() -> str:
    """Serialize the contract JSON Schema bundle deterministically."""
    bundle = build_contract_json_schema_bundle()
    return json.dumps(bundle, indent=2, sort_keys=True) + "\n"


def write_contract_schema_file(output_path: Path = DEFAULT_SCHEMA_PATH) -> Path:
    """Write the deterministic JSON Schema bundle to disk."""
    output_path.parent.mkdir(parents=True, exist_ok=True)
    output_path.write_text(render_contract_schema_json(), encoding="utf-8")
    return output_path


def main(argv: list[str] | None = None) -> int:
    """CLI entrypoint to export or verify exported JSON schemas."""
    parser = argparse.ArgumentParser(description="Export Orvia RAG internal contract JSON schemas.")
    parser.add_argument(
        "--output",
        type=Path,
        default=DEFAULT_SCHEMA_PATH,
        help="Destination path for the JSON schema bundle.",
    )
    parser.add_argument(
        "--check",
        action="store_true",
        help="Verify committed schema matches live contract models without writing.",
    )
    args = parser.parse_args(argv)

    rendered = render_contract_schema_json()
    if args.check:
        if not args.output.is_file():
            return 1
        current = args.output.read_text(encoding="utf-8")
        return 0 if current == rendered else 1

    write_contract_schema_file(args.output)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
