"""Run the async RAG worker process with `python -m orvia_rag.workers` (#213, #226)."""

from __future__ import annotations

import asyncio
import contextlib
import signal

from orvia_rag.core import get_settings
from orvia_rag.workers.runner import run_worker_service


async def _run_with_signal_handlers() -> None:
    stop_event = asyncio.Event()
    loop = asyncio.get_running_loop()

    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            loop.add_signal_handler(sig, stop_event.set)
        except NotImplementedError:
            # Windows event loops do not implement add_signal_handler; signal.signal fallback works.
            signal.signal(sig, lambda _signum, _frame: loop.call_soon_threadsafe(stop_event.set))

    await run_worker_service(get_settings(), stop_event=stop_event)


def main() -> None:
    """CLI entrypoint for the dedicated RAG background worker container."""
    with contextlib.suppress(KeyboardInterrupt):
        asyncio.run(_run_with_signal_handlers())


if __name__ == "__main__":
    main()
