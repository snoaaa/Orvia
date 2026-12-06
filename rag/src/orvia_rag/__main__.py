"""Run the internal RAG HTTP service with `python -m orvia_rag`."""

import uvicorn

from orvia_rag.core import get_settings


def main() -> None:
    """Start uvicorn using typed environment configuration."""
    settings = get_settings()
    uvicorn.run(
        "orvia_rag.main:app",
        host=settings.host,
        port=settings.port,
        log_level=settings.log_level.lower(),
        log_config=None,
        access_log=False,
    )


if __name__ == "__main__":
    main()
