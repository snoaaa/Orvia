"""Context Assembly box: deduplication, ordering, budget compression, memory (#249-#252)."""

from orvia_rag.query_pipeline.context_assembly.assembler import ContextAssembler
from orvia_rag.query_pipeline.context_assembly.models import (
    AssembledContext,
    AssembledPassage,
    CompressionMethod,
    ContextOrderingMode,
    format_passage_block,
)

__all__ = [
    "AssembledContext",
    "AssembledPassage",
    "CompressionMethod",
    "ContextAssembler",
    "ContextOrderingMode",
    "format_passage_block",
]
