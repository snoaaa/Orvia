"""Optional readiness probe for ClamAV daemon (#213)."""

import asyncio

from orvia_rag.contracts import StoreHealthReport
from orvia_rag.stores.protocols import StoreConfigurationError, timed_probe


class ClamAvProbe:
    """Checks ClamAV availability via the TCP zPING protocol."""

    name = "antivirus"
    required = True

    def __init__(self, host: str, port: int) -> None:
        self._host = host.strip()
        self._port = port

    async def check(self) -> StoreHealthReport:
        async def _probe() -> str:
            if not self._host:
                raise StoreConfigurationError("ClamAV host is not configured")

            reader, writer = await asyncio.open_connection(host=self._host, port=self._port)
            try:
                writer.write(b"zPING\x00")
                await writer.drain()
                reply = await reader.read(32)
            finally:
                try:
                    writer.close()
                    await writer.wait_closed()
                except OSError:
                    pass

            if b"PONG" not in reply:
                raise RuntimeError("Unexpected response from ClamAV daemon")
            return f"ClamAV PONG ({self._host}:{self._port})"

        return await timed_probe(self.name, self.required, _probe)
