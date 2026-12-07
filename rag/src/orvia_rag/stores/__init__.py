"""RAG Data Stores package matching the diagram Data Stores block."""

from typing import TYPE_CHECKING

from orvia_rag.stores.antivirus import ClamAvProbe
from orvia_rag.stores.object_storage import ObjectStorageProbe
from orvia_rag.stores.protocols import (
    ReadinessRegistry,
    StoreConfigurationError,
    StoreProbe,
    timed_probe,
)
from orvia_rag.stores.relational_store import (
    FORBIDDEN_BACKEND_TABLES,
    RagCollectionConfig,
    RagIndexCounter,
    RagIndexingJob,
    RagIndexRegistry,
    RelationalStoreProbe,
    RelationalStoreRepository,
    run_downgrade,
    run_upgrade,
)
from orvia_rag.stores.vector_store.probe import VectorStoreProbe

if TYPE_CHECKING:
    from orvia_rag.stores.vector_store import (
        QdrantVectorStore,
        VectorCollectionDimensionError,
        VectorStoreWriteError,
    )


def __getattr__(name: str) -> object:
    if name in {
        "QdrantVectorStore",
        "VectorCollectionDimensionError",
        "VectorStoreWriteError",
    }:
        from orvia_rag.stores import vector_store

        return getattr(vector_store, name)
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")


__all__ = [
    "FORBIDDEN_BACKEND_TABLES",
    "ClamAvProbe",
    "ObjectStorageProbe",
    "QdrantVectorStore",
    "RagCollectionConfig",
    "RagIndexCounter",
    "RagIndexRegistry",
    "RagIndexingJob",
    "ReadinessRegistry",
    "RelationalStoreProbe",
    "RelationalStoreRepository",
    "StoreConfigurationError",
    "StoreProbe",
    "VectorCollectionDimensionError",
    "VectorStoreProbe",
    "VectorStoreWriteError",
    "run_downgrade",
    "run_upgrade",
    "timed_probe",
]
