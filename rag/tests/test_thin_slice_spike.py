"""Unit tests for #211 thin-slice E2E chunking, fenced prompt, DeepSeek payload, and citations."""

from __future__ import annotations

import asyncio
import importlib.util
import sys
from pathlib import Path

from orvia_rag.contracts import CitationZone

_SPIKE_PATH = Path(__file__).resolve().parents[1] / "eval" / "thin_slice_spike.py"
_SPEC = importlib.util.spec_from_file_location("thin_slice_spike", _SPIKE_PATH)
assert _SPEC is not None and _SPEC.loader is not None
_MOD = importlib.util.module_from_spec(_SPEC)
sys.modules["thin_slice_spike"] = _MOD
_SPEC.loader.exec_module(_MOD)


def test_fenced_prompt_generation_and_citation_mapping() -> None:
    passages = [
        {
            "chunk_id": "doc-1:p1:b0",
            "document_id": "83fc897f-b21e-5b6d-a5b3-9a4af36ca71d",
            "version_id": "d125f049-662b-56c6-8468-aa274add120b",
            "document_name": "Règlement Intérieur Académie Orvia 2026-2027",
            "version_number": 1,
            "page_or_image_id": "page-1",
            "text": (
                "Code officiel du règlement : CODE-REG-2026. "
                "Trois absences non justifiées déclenchent une convocation dans un délai de "
                "5 jours ouvrés."
            ),
            "zone": CitationZone(x=0.084, y=0.118, width=0.84, height=0.06).model_dump(),
        }
    ]
    question = "Quel est le code officiel du règlement intérieur et le délai après 3 absences ?"
    messages = _MOD.build_fenced_rag_prompt(question, passages, language="fr")
    assert len(messages) == 2
    assert '<passage id="1"' in messages[1].content
    assert "CODE-REG-2026" in messages[1].content

    gen_res = asyncio.run(
        _MOD.invoke_deepseek_or_modeled(messages, passages, question, allow_live=False)
    )
    assert gen_res["generation_mode"] == "offline_provider_pipeline_modeled"
    assert gen_res["fast_mode_thinking_disabled"] is True
    assert "CODE-REG-2026" in gen_res["answer_text"]
    assert gen_res["cost_breakdown_usd"]["rag_config_default_usd"] > 0.0

    citations = _MOD.map_answer_citations(str(gen_res["answer_text"]), passages)
    assert len(citations) == 1
    assert citations[0].marker == 1
    assert citations[0].page_or_image_id == "page-1"
    assert citations[0].zone is not None
    assert citations[0].zone.x == 0.084


def test_chunk_to_payload_is_json_serializable() -> None:
    import json

    chunk = _MOD.ThinSliceChunk(
        point_id=1,
        chunk_id="doc-1:p1:b0",
        document_id="doc-1",
        version_id="ver-1",
        document_name="Reglement",
        version_number=1,
        school_id="school-1",
        space_id="space-1",
        role_names=["STUDENT"],
        group_ids=["group-core"],
        deleted=False,
        page_or_image_id="page-1",
        page_number=1,
        language="fr",
        heading="Article 1",
        text="Contenu officiel",
        zone=CitationZone(x=0.1, y=0.2, width=0.5, height=0.1),
    )
    dumped = _MOD.chunk_to_payload(chunk)
    assert json.loads(json.dumps(dumped))["zone"]["x"] == 0.1
