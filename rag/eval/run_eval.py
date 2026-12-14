"""Convenience wrapper invoking `python -m orvia_rag.eval` (#267)."""

from __future__ import annotations

import sys

from orvia_rag.eval.__main__ import main

if __name__ == "__main__":
    sys.exit(main())
