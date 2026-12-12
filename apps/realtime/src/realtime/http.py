"""One pooled HTTP client per process, so calls skip client setup and reuse warm connections."""

from __future__ import annotations

import asyncio

import httpx

_client: httpx.AsyncClient | None = None
_client_loop: asyncio.AbstractEventLoop | None = None


def shared_client() -> httpx.AsyncClient:
    """Return the process-wide client, making a new one if the event loop changed."""
    global _client, _client_loop
    loop = asyncio.get_running_loop()
    if _client is None or _client.is_closed or _client_loop is not loop:
        # Connections belong to the loop that opened them; a new loop needs a new pool.
        _client = httpx.AsyncClient(
            timeout=10,
            limits=httpx.Limits(max_connections=64, max_keepalive_connections=16, keepalive_expiry=120),
        )
        _client_loop = loop
    return _client


async def close_shared_client() -> None:
    global _client, _client_loop
    client, _client, _client_loop = _client, None, None
    if client is not None and not client.is_closed:
        await client.aclose()
