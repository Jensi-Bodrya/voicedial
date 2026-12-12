import asyncio
import json

import pytest
from fastapi.testclient import TestClient

from realtime.telnyx import TelnyxMediaSocket


def test_telnyx_socket_translates_start_and_ignores_outbound_audio():
    class Socket:
        def __init__(self):
            self.messages = iter([
                {"text": json.dumps({"event": "start", "stream_id": "stream", "start": {"call_control_id": "call"}})},
                {"text": json.dumps({"event": "media", "media": {"track": "outbound", "payload": "echo"}})},
                {"text": json.dumps({"event": "media", "media": {"track": "inbound", "payload": "caller"}})},
            ])

        async def receive(self):
            return next(self.messages)

    async def check():
        socket = TelnyxMediaSocket(Socket())
        start = json.loads((await socket.receive())["text"])
        assert start["stream_sid"] == "stream"
        media = json.loads((await socket.receive())["text"])
        assert media["media"]["payload"] == "caller"

    asyncio.run(check())


def test_telnyx_websocket_route_dispatches_to_runtime(monkeypatch):
    import realtime.app as module

    async def fake_runtime(ws, token, settings):
        assert token == "session-token"
        await ws.send_json({"event": "connected"})

    monkeypatch.setattr(module, "run_telnyx_media", fake_runtime)
    with TestClient(module.app) as client:
        with client.websocket_connect("/media/telnyx/session-token") as ws:
            assert ws.receive_json() == {"event": "connected"}


@pytest.mark.parametrize("session", [
    {"provider": "browser"},
    {"provider": "telnyx", "reconciliationState": "closed"},
])
def test_telnyx_rejects_wrong_provider_and_closed_sessions(monkeypatch, session):
    import realtime.runtime as runtime
    from realtime.config import Settings

    class Control:
        async def session_by_token(self, token):
            return {"session": session}

    monkeypatch.setattr(runtime, "ControlClient", lambda settings: Control())
    settings = Settings(app_env="test", allow_fake_providers=True, speech_provider="fake", tts_provider="fake")
    with pytest.raises(RuntimeError, match="invalid_telnyx_session"):
        asyncio.run(runtime.run_telnyx_media(None, "token", settings))
