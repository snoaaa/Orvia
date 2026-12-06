"""Readiness probe for Redis cache and worker queue (#213, #226, #261)."""

import asyncio

from orvia_rag.contracts import StoreHealthReport
from orvia_rag.stores.network_probes import parse_host_port_url
from orvia_rag.stores.protocols import timed_probe


def _encode_resp_command(*args: str) -> bytes:
    parts = [f"*{len(args)}\r\n".encode("ascii")]
    for arg in args:
        encoded = arg.encode("utf-8")
        parts.append(f"${len(encoded)}\r\n".encode("ascii"))
        parts.append(encoded + b"\r\n")
    return b"".join(parts)


class RedisCacheProbe:
    """Verifies Redis connectivity using a native RESP PING handshake."""

    name = "cache_store"
    required = True

    def __init__(self, redis_url: str | None) -> None:
        self._redis_url = redis_url

    async def check(self) -> StoreHealthReport:
        async def _probe() -> str:
            scheme, host, port, username, password = parse_host_port_url(
                self._redis_url,
                store_label="Redis cache",
                default_port=6379,
                allowed_schemes=("redis", "rediss"),
            )
            reader, writer = await asyncio.open_connection(
                host=host,
                port=port,
                ssl=(scheme == "rediss"),
            )
            try:
                if password is not None:
                    auth_cmd = (
                        _encode_resp_command("AUTH", username, password)
                        if username
                        else _encode_resp_command("AUTH", password)
                    )
                    writer.write(auth_cmd)
                    await writer.drain()
                    auth_line = await reader.readline()
                    if not auth_line.startswith(b"+OK"):
                        raise RuntimeError("Redis authentication rejected")

                writer.write(_encode_resp_command("PING"))
                await writer.drain()
                reply = await reader.readline()
            finally:
                try:
                    writer.close()
                    await writer.wait_closed()
                except OSError:
                    pass

            if not reply.startswith(b"+PONG"):
                raise RuntimeError("Redis did not reply with +PONG")
            return f"RESP PONG ({host}:{port})"

        return await timed_probe(self.name, self.required, _probe)
