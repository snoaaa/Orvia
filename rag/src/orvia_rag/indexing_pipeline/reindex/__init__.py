"""On-demand reindex orchestration box (#238)."""

from orvia_rag.indexing_pipeline.reindex.router import router
from orvia_rag.indexing_pipeline.reindex.service import CollectionReindexService

__all__ = [
    "CollectionReindexService",
    "router",
]
