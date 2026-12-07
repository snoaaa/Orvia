"""Streaming ClamAV zINSTREAM malware scanner for staged files (#213, #227)."""

from __future__ import annotations

import asyncio
import re
import struct
from dataclasses import dataclass
from pathlib import Path

_FOUND_RE = re.compile(r"stream:\s+(.+)\s+FOUND", re.IGNORECASE)
_OK_RE = re.compile(r"stream:\s+OK", re.IGNORECASE)


class AntivirusUnavailableError(RuntimeError):
    """Raised when the ClamAV daemon cannot be reached or times out during scanning."""


@dataclass(frozen=True, slots=True)
class AntivirusScanVerdict:
    """Result of scanning a streamed local file via ClamAV."""

    is_infected: bool
    virus_name: str | None = None


class ClamAvScanner:
    """Streams a temporary file chunk-by-chunk to ClamAV via TCP zINSTREAM\\0."""

    def __init__(
        self,
        host: str,
        port: int = 3310,
        *,
        timeout_seconds: float = 30.0,
        chunk_size: int = 65_536,
        fail_open: bool = False,
    ) -> None:
        self._host = host.strip()
        self._port = port
        self._timeout_seconds = timeout_seconds
        self._chunk_size = chunk_size
        self._fail_open = fail_open

    async def scan_file(self, file_path: Path) -> AntivirusScanVerdict:
        """Stream file contents to clamd without loading the full file into memory."""
        if not self._host:
            if self._fail_open:
                return AntivirusScanVerdict(is_infected=False)
            raise AntivirusUnavailableError("ClamAV host is not configured")

        try:
            return await asyncio.wait_for(
                self._stream_scan(file_path),
                timeout=self._timeout_seconds,
            )
        except AntivirusUnavailableError:
            if self._fail_open:
                return AntivirusScanVerdict(is_infected=False)
            raise
        except (OSError, TimeoutError) as exc:
            if self._fail_open:
                return AntivirusScanVerdict(is_infected=False)
            raise AntivirusUnavailableError(
                f"ClamAV scan failed ({self._host}:{self._port}): {type(exc).__name__}"
            ) from exc

    async def _stream_scan(self, file_path: Path) -> AntivirusScanVerdict:
        reader, writer = await asyncio.open_connection(host=self._host, port=self._port)
        try:
            writer.write(b"zINSTREAM\x00")
            with file_path.open("rb") as handle:
                while True:
                    chunk = await asyncio.to_thread(handle.read, self._chunk_size)
                    if not chunk:
                        break
                    writer.write(struct.pack("!I", len(chunk)))
                    writer.write(chunk)
                    await writer.drain()
            writer.write(b"\x00\x00\x00\x00")
            await writer.drain()

            reply_bytes = await reader.read(512)
        finally:
            try:
                writer.close()
                await writer.wait_closed()
            except OSError:
                pass

        reply = reply_bytes.decode("utf-8", errors="replace").strip("\x00\r\n ")
        match = _FOUND_RE.search(reply)
        if match:
            return AntivirusScanVerdict(is_infected=True, virus_name=match.group(1).strip())
        if _OK_RE.search(reply):
            return AntivirusScanVerdict(is_infected=False)
        raise AntivirusUnavailableError(f"Unexpected ClamAV scan response: {reply[:120]}")
