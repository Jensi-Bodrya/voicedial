"""Translate Telnyx media framing for the shared cascaded voice runtime."""
from __future__ import annotations

import json

from fastapi import WebSocket


class TelnyxMediaSocket:
    def __init__(self, ws: WebSocket) -> None:
        self.ws = ws

    async def receive(self) -> dict:
        while True:
            message = await self.ws.receive()
            if message.get("type") == "websocket.disconnect":
                return message
            # Telnyx sends JSON text frames; raw binary is not a media event.
            if not message.get("text"):
                continue
            try:
                payload = json.loads(message["text"])
            except (ValueError, TypeError):
                continue
            if not isinstance(payload, dict):
                continue
            if payload.get("event") == "start":
                payload["stream_sid"] = payload.get("stream_id")
            if payload.get("event") == "media" and (payload.get("media") or {}).get("track") == "outbound":
                continue
            return {**message, "text": json.dumps(payload)}

    async def send_json(self, payload: dict) -> None:
        # Telnyx expects bare media/clear/mark events, with no stream_sid field.
        await self.ws.send_json({key: value for key, value in payload.items() if key != "stream_sid"})
