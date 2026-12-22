"""Context Assembly box: deduplication, ordering, budget compression, memory (#249-#252)."""

from orvia_rag.query_pipeline.context_assembly.assembler import ContextAssembler
from orvia_rag.query_pipeline.context_assembly.compressor import (
    CompressionOutcome,
    ContextCompressor,
    compress_text_extractive,
)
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
    "CompressionOutcome",
    "ContextAssembler",
    "ContextCompressor",
    "ContextOrderingMode",
    "compress_text_extractive",
    "format_passage_block",
]
