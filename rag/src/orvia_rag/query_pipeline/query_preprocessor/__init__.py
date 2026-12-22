"""Query Preprocessor (optional) box: follow-up rewrite, expansion, decomposition (#240-#242)."""

from orvia_rag.query_pipeline.query_preprocessor.decomposer import (
    QuestionDecomposer,
    SubQueryCandidateHit,
    needs_decomposition,
    retrieve_and_merge_subqueries,
    split_compound_question,
)
from orvia_rag.query_pipeline.query_preprocessor.expander import (
    QueryExpander,
    blend_weighted_dense_vectors,
    blend_weighted_sparse_vectors,
    extract_rule_expansions,
    fold_accents,
)
from orvia_rag.query_pipeline.query_preprocessor.memory import (
    MemoryPreparationResult,
    RagConversationMemoryService,
    apply_preferred_document_boost,
    build_summary_generation_request,
)
from orvia_rag.query_pipeline.query_preprocessor.models import (
    DecompositionMethod,
    ExpansionMode,
    PreprocessedQuery,
    QueryDecompositionOutcome,
    QueryExpansionOutcome,
    QueryRewriteOutcome,
    WeightedQueryTerm,
)
from orvia_rag.query_pipeline.query_preprocessor.rewriter import (
    FollowUpQueryRewriter,
    needs_query_rewrite,
)

__all__ = [
    "DecompositionMethod",
    "ExpansionMode",
    "FollowUpQueryRewriter",
    "MemoryPreparationResult",
    "PreprocessedQuery",
    "QueryDecompositionOutcome",
    "QueryExpander",
    "QueryExpansionOutcome",
    "QueryRewriteOutcome",
    "QuestionDecomposer",
    "RagConversationMemoryService",
    "SubQueryCandidateHit",
    "WeightedQueryTerm",
    "apply_preferred_document_boost",
    "blend_weighted_dense_vectors",
    "blend_weighted_sparse_vectors",
    "build_summary_generation_request",
    "extract_rule_expansions",
    "fold_accents",
    "needs_decomposition",
    "needs_query_rewrite",
    "retrieve_and_merge_subqueries",
    "split_compound_question",
]
