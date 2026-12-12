"""Translate Plivo audio, checkpoints, and interruption events for the voice runtime."""
from __future__ import annotations

import json

from fastapi import WebSocket


class PlivoMediaSocket:
    def __init__(self, ws: WebSocket) -> None:
        self.ws = ws
        self.stream_id: str | None = None

    async def receive(self) -> dict:
        while True:
            message = await self.ws.receive()
            if message.get("type") == "websocket.disconnect":
                return message
            if not message.get("text"):
                continue
            try:
                payload = json.loads(message["text"])
            except (ValueError, TypeError):
                continue
            if not isinstance(payload, dict):
                continue
            event = payload.get("event")
            if event == "start":
                start = payload.get("start") or {}
                media_format = start.get("mediaFormat") or {}
                if media_format.get("encoding") != "audio/x-mulaw" or int(media_format.get("sampleRate") or 0) != 8000:
                    raise RuntimeError("unsupported_plivo_audio_format")
                self.stream_id = start.get("streamId")
                if not isinstance(self.stream_id, str) or not self.stream_id:
                    raise RuntimeError("missing_plivo_stream_id")
            elif event == "media":
                if not self.stream_id or (payload.get("media") or {}).get("track") == "outbound":
                    continue
                if payload.get("streamId") != self.stream_id:
                    raise RuntimeError("plivo_stream_id_mismatch")
            elif event not in {"playedStream", "clearedAudio", "stop"}:
                continue
            return {**message, "text": json.dumps(payload)}

    async def send_json(self, payload: dict) -> None:
        event = payload.get("event")
        if event == "media":
            await self.ws.send_json({
                "event": "playAudio",
                "media": {
                    "contentType": "audio/x-mulaw", "sampleRate": 8000,
                    "payload": payload["media"]["payload"],
                },
            })
        elif event == "clear":
            await self.ws.send_json({"event": "clearAudio", "streamId": self.stream_id})
        elif event == "mark":
            await self.ws.send_json({
                "event": "checkpoint", "streamId": self.stream_id,
                "name": payload["mark"]["name"],
            })
