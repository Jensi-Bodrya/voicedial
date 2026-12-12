import asyncio
import base64
import json

import pytest
from fastapi.testclient import TestClient

from realtime.plivo import PlivoMediaSocket


def start_event(call_id="call-test"):
    return {"event": "start", "start": {
        "callId": call_id, "streamId": "stream-1", "accountId": "MA-test",
        "mediaFormat": {"encoding": "audio/x-mulaw", "sampleRate": 8000},
    }}


def test_plivo_socket_maps_audio_checkpoints_and_interruption():
    class Socket:
        def __init__(self):
            self.sent = []
            self.messages = iter([
                {"text": "invalid JSON"},
                {"text": json.dumps(start_event())},
                {"text": json.dumps({"event": "media", "streamId": "stream-1", "media": {"track": "outbound", "payload": "echo"}})},
                {"text": json.dumps({"event": "media", "streamId": "stream-1", "media": {"track": "inbound", "payload": "caller"}})},
            ])

        async def receive(self):
            return next(self.messages)

        async def send_json(self, payload):
            self.sent.append(payload)

    async def check():
        underlying = Socket()
        socket = PlivoMediaSocket(underlying)
        assert json.loads((await socket.receive())["text"])["start"]["callId"] == "call-test"
        assert json.loads((await socket.receive())["text"])["media"]["payload"] == "caller"
        await socket.send_json({"event": "media", "stream_sid": "stream-1", "media": {"payload": "audio"}})
        await socket.send_json({"event": "mark", "mark": {"name": "turn-1"}})
        await socket.send_json({"event": "clear"})
        assert underlying.sent == [
            {"event": "playAudio", "media": {"contentType": "audio/x-mulaw", "sampleRate": 8000, "payload": "audio"}},
            {"event": "checkpoint", "streamId": "stream-1", "name": "turn-1"},
            {"event": "clearAudio", "streamId": "stream-1"},
        ]

    asyncio.run(check())


def test_plivo_websocket_route_dispatches_to_runtime(monkeypatch):
    import realtime.app as module

    async def fake_runtime(ws, token, settings):
        assert token == "session-token"
        await ws.send_json({"event": "connected"})

    monkeypatch.setattr(module, "run_plivo_media", fake_runtime)
    with TestClient(module.app) as client:
        with client.websocket_connect("/media/plivo/session-token") as ws:
            assert ws.receive_json() == {"event": "connected"}


@pytest.mark.parametrize("session", [
    {"provider": "browser"},
    {"provider": "telnyx"},
    {"provider": "plivo", "reconciliationState": "closed"},
])
def test_plivo_rejects_wrong_provider_and_closed_sessions(monkeypatch, session):
    import realtime.runtime as runtime
    from realtime.config import Settings

    class Control:
        async def session_by_token(self, token):
            return {"session": session}

    monkeypatch.setattr(runtime, "ControlClient", lambda settings: Control())
    settings = Settings(app_env="test", allow_fake_providers=True, speech_provider="fake", tts_provider="fake")
    with pytest.raises(RuntimeError, match="invalid_plivo_session"):
        asyncio.run(runtime.run_plivo_media(None, "token", settings))


def test_plivo_full_duplex_greeting_barge_in_and_next_turn(monkeypatch):
    import realtime.runtime as runtime
    from test_runtime import QueueWebSocket, RecordingSTT, RecordingTTS, RecordingControl, browser_test_settings

    async def check():
        stt, tts, control, ws = RecordingSTT(), RecordingTTS([50, 1]), RecordingControl(), QueueWebSocket()
        original = control.session_by_token

        async def session(token):
            meta = await original(token)
            meta["session"].update({"provider": "plivo", "providerCallId": "call-test"})
            return meta

        control.session_by_token = session
        monkeypatch.setattr(runtime, "create_stt", lambda settings: stt)
        monkeypatch.setattr(runtime, "create_tts", lambda settings: tts)
        monkeypatch.setattr(runtime, "ControlClient", lambda settings: control)
        # The caller heard the greeting before speaking over it.
        monkeypatch.setattr(runtime, "phone_heard_text", lambda response, now: response.text)
        task = asyncio.create_task(runtime.run_plivo_media(ws, "token", browser_test_settings()))
        await ws.push_json(start_event())
        mark_index, mark, _ = await ws.wait_json("checkpoint")
        assert mark == {"event": "checkpoint", "streamId": "stream-1", "name": "turn_1"}

        async def audio(pcm):
            await ws.push_json({"event": "media", "streamId": "stream-1", "media": {
                "track": "inbound", "payload": base64.b64encode(runtime.audioop.lin2ulaw(pcm, 2)).decode("ascii"),
            }})

        await audio((4000).to_bytes(2, "little", signed=True) * 800)
        clear_index, clear, _ = await ws.wait_json("clearAudio", after=mark_index)
        assert clear == {"event": "clearAudio", "streamId": "stream-1"}
        await asyncio.wait_for(tts.cancel_called.wait(), 1)
        await audio(b"\x00\x00" * 800)
        await ws.wait_json("checkpoint", after=clear_index)
        await ws.push_json({"event": "stop"})
        await asyncio.wait_for(task, 1)
        sent_audio = [payload for kind, payload, _ in ws.sent if kind == "json" and payload.get("event") == "playAudio"]
        assert sent_audio
        assert all(p["media"]["contentType"] == "audio/x-mulaw" and p["media"]["sampleRate"] == 8000 for p in sent_audio)
        assert tts.cancelled[0] == "turn_1"
        assert stt.calls
        caller_states = [state for text, state in control.calls if text is not None]
        assert caller_states[-1]["interruptedTurnIds"] == ["agent-greeting"]

    asyncio.run(check())


def test_plivo_accepts_stream_while_session_holds_dial_request_id(monkeypatch):
    import realtime.runtime as runtime
    from test_runtime import QueueWebSocket, RecordingSTT, RecordingTTS, RecordingControl, browser_test_settings

    async def check():
        stt, tts, control, ws = RecordingSTT(), RecordingTTS([50, 1]), RecordingControl(), QueueWebSocket()
        original = control.session_by_token

        async def session(token):
            meta = await original(token)
            meta["session"].update({"provider": "plivo", "providerCallId": "request:dial-uuid"})
            return meta

        control.session_by_token = session
        monkeypatch.setattr(runtime, "create_stt", lambda settings: stt)
        monkeypatch.setattr(runtime, "create_tts", lambda settings: tts)
        monkeypatch.setattr(runtime, "ControlClient", lambda settings: control)
        task = asyncio.create_task(runtime.run_plivo_media(ws, "token", browser_test_settings()))
        await ws.push_json(start_event())
        await ws.wait_json("checkpoint")
        await ws.push_json({"event": "stop"})
        await asyncio.wait_for(task, 1)

    asyncio.run(check())


def test_plivo_playback_keeps_continuous_audio_across_tts_chunks():
    import audioop
    from realtime.runtime import send_pcm_to_exotel

    class Socket:
        def __init__(self):
            self.sent = []

        async def send_json(self, message):
            self.sent.append(message)

    async def _run():
        wire = Socket()
        socket = PlivoMediaSocket(wire)
        pcm_chunks = [b"\x10\x04" * 3456, b"\x20\x08" * 2304]
        for pcm in pcm_chunks:
            await send_pcm_to_exotel(socket, pcm, "stream-1", "audio/x-mulaw", 8000)
        assert all(message["event"] == "playAudio" for message in wire.sent)
        audio = b"".join(base64.b64decode(message["media"]["payload"]) for message in wire.sent)
        assert audio == audioop.lin2ulaw(b"".join(pcm_chunks), 2)

    asyncio.run(_run())
