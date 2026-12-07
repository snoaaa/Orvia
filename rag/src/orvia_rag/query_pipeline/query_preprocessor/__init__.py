"""Query Preprocessor (optional) box: follow-up rewrite, expansion, decomposition (#240-#242)."""

from orvia_rag.query_pipeline.query_preprocessor.expander import (
    QueryExpander,
    blend_weighted_dense_vectors,
    blend_weighted_sparse_vectors,
    extract_rule_expansions,
    fold_accents,
)
from orvia_rag.query_pipeline.query_preprocessor.models import (
    ExpansionMode,
    QueryExpansionOutcome,
    QueryRewriteOutcome,
    WeightedQueryTerm,
)
from orvia_rag.query_pipeline.query_preprocessor.rewriter import (
    FollowUpQueryRewriter,
    needs_query_rewrite,
)

__all__ = [
    "ExpansionMode",
    "FollowUpQueryRewriter",
    "QueryExpander",
    "QueryExpansionOutcome",
    "QueryRewriteOutcome",
    "WeightedQueryTerm",
    "blend_weighted_dense_vectors",
    "blend_weighted_sparse_vectors",
    "extract_rule_expansions",
    "fold_accents",
    "needs_query_rewrite",
]
