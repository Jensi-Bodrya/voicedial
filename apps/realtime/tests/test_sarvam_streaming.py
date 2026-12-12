import asyncio
import audioop
import base64
import json

import pytest
from pathlib import Path
from urllib.parse import parse_qs, urlparse

from realtime.adapters.base import STTConfig, TTSConfig
from realtime.adapters.sarvam import SarvamRealtimeSTT, SarvamStreamingTTS


_CLOSED = object()


class FakeProviderSocket:
    def __init__(self) -> None:
        self.incoming: asyncio.Queue[object] = asyncio.Queue()
        self.sent: list[dict] = []
        self.close_code = None

    async def send(self, payload: str) -> None:
        self.sent.append(json.loads(payload))

    async def recv(self):
        message = await self.incoming.get()
        if message is _CLOSED:
            raise asyncio.CancelledError
        return message

    def __aiter__(self):
        return self

    async def __anext__(self):
        message = await self.incoming.get()
        if message is _CLOSED:
            raise StopAsyncIteration
        return message

    async def push(self, payload: dict) -> None:
        await self.incoming.put(json.dumps(payload))

    async def close(self) -> None:
        if self.close_code is None:
            self.close_code = 1000
            await self.incoming.put(_CLOSED)


class ConnectRecorder:
    def __init__(self, sockets: list[FakeProviderSocket]) -> None:
        self.sockets = sockets
        self.calls: list[tuple[str, dict]] = []

    async def __call__(self, url: str, **kwargs):
        self.calls.append((url, kwargs))
        return self.sockets.pop(0)


async def wait_for_sent(socket: FakeProviderSocket, count: int) -> None:
    for _ in range(20):
        if len(socket.sent) >= count:
            return
        await asyncio.sleep(0)
    raise AssertionError(f"expected {count} provider messages, got {socket.sent}")


def test_realtime_stt_streams_audio_and_waits_for_matching_final(monkeypatch):
    async def _run():
        socket = FakeProviderSocket()
        await socket.push({"event": "session.begin", "request_id": "req-1"})
        connect = ConnectRecorder([socket])
        monkeypatch.setattr("realtime.adapters.sarvam.websockets.connect", connect)

        stt = SarvamRealtimeSTT("test-key", "saaras:v3-realtime")
        await stt.start(STTConfig(language="hinglish-IN", sample_rate=16000, endpointing="manual"))
        url, kwargs = connect.calls[0]
        query = parse_qs(urlparse(url).query)
        assert query["model"] == ["saaras:v3-realtime"]
        assert query["language_code"] == ["auto"]
        assert query["mode"] == ["codemix"]
        assert query["stream_type"] == ["fast"]
        assert query["endpointing"] == ["manual"]
        assert query["encoding"] == ["linear16"]
        assert kwargs["additional_headers"] == {"Api-Subscription-Key": "test-key"}

        pcm = b"\x01\x00" * 1600
        await stt.send_audio(pcm)
        finish = asyncio.create_task(stt.finish_utterance())
        await wait_for_sent(socket, 3)
        assert socket.sent[0] == {"event": "speech_start"}
        assert socket.sent[1] == {
            "event": "audio_input",
            "audio": base64.b64encode(pcm).decode("ascii"),
        }
        assert socket.sent[2] == {"event": "speech_end"}

        await socket.push(
            {
                "event": "transcript.partial",
                "utterance_idx": 0,
                "text": "haan",
                "language": "hi-IN",
            }
        )
        await socket.push(
            {
                "event": "transcript.final",
                "utterance_idx": 0,
                "text": "haan boliye",
                "language": "hi-IN",
            }
        )
        final = await asyncio.wait_for(finish, 1)
        assert final is not None
        assert final.text == "haan boliye"
        assert final.request_id == "req-1"

        events = stt.events()
        partial = await anext(events)
        queued_final = await anext(events)
        assert partial.text == "haan"
        assert partial.is_final is False
        assert queued_final.text == "haan boliye"
        assert queued_final.is_final is True
        await stt.close()

    asyncio.run(_run())


def test_realtime_stt_server_vad_emits_activity_and_updates_prompt(monkeypatch):
    async def _run():
        socket = FakeProviderSocket()
        await socket.push({"event": "session.begin", "request_id": "req-vad"})
        connect = ConnectRecorder([socket])
        monkeypatch.setattr("realtime.adapters.sarvam.websockets.connect", connect)

        stt = SarvamRealtimeSTT("test-key", "saaras:v4-realtime")
        await stt.start(
            STTConfig(
                language="hi-IN",
                sample_rate=16000,
                endpointing="vad",
                prompt="Acme Premium plan",
                vad_threshold=0.25,
                silence_duration_ms=320,
                min_speech_duration_ms=100,
            )
        )
        query = parse_qs(urlparse(connect.calls[0][0]).query)
        assert query["endpointing"] == ["vad"]
        assert query["threshold"] == ["0.25"]
        assert query["silence_duration_ms"] == ["320"]
        assert query["min_speech_duration_ms"] == ["100"]
        assert query["prompt"] == ["Acme Premium plan"]

        pcm = b"\x01\x00" * 320
        await stt.send_audio(pcm)
        assert socket.sent == [
            {
                "event": "audio_input",
                "audio": base64.b64encode(pcm).decode("ascii"),
            }
        ]

        await socket.push({"event": "vad.speech_start", "utterance_idx": 4})
        await socket.push({"event": "transcript.partial", "utterance_idx": 4, "text": "haan"})
        await socket.push({"event": "vad.speech_end", "utterance_idx": 4})
        activities = stt.activity_events()
        assert (await anext(activities)).kind == "speech_start"
        partial = await anext(activities)
        assert partial.kind == "partial"
        assert partial.text == "haan"
        assert (await anext(activities)).kind == "speech_end"

        final_task = asyncio.create_task(stt.utterance_result(4))
        await socket.push(
            {
                "event": "transcript.final",
                "utterance_idx": 4,
                "text": "haan boliye",
                "language": "hi-IN",
            }
        )
        final = await asyncio.wait_for(final_task, 1)
        assert final.text == "haan boliye"

        await stt.update_prompt("Acme Premium annual plan")
        assert socket.sent[-1] == {
            "event": "config.update",
            "prompt": "Acme Premium annual plan",
        }
        await stt.close()

    asyncio.run(_run())


def test_streaming_tts_yields_each_audio_chunk_and_uses_completion_event(monkeypatch):
    async def _run():
        socket, spare = FakeProviderSocket(), FakeProviderSocket()
        connect = ConnectRecorder([socket, spare])
        monkeypatch.setattr("realtime.adapters.sarvam.websockets.connect", connect)

        tts = SarvamStreamingTTS("test-key", "bulbul:v3", "priya")
        await tts.start(TTSConfig(language="hi-IN", sample_rate=8000))
        url, kwargs = connect.calls[0]
        query = parse_qs(urlparse(url).query)
        assert query == {"model": ["bulbul:v3"], "send_completion_event": ["true"]}
        assert kwargs["additional_headers"] == {"Api-Subscription-Key": "test-key"}
        assert socket.sent[0]["type"] == "config"
        assert socket.sent[0]["data"] == {
            "model": "bulbul:v3",
            "language_code": "hi-IN",
            "target_language_code": "hi-IN",
            "speaker": "priya",
            "pace": 1.0,
            "speech_sample_rate": "8000",
            "output_audio_codec": "mp3",
            "min_buffer_size": 30,
            "max_chunk_length": 240,
        }

        collect = asyncio.create_task(
            _collect_tts(tts, "Namaste", "turn_1")
        )
        await wait_for_sent(socket, 3)
        assert socket.sent[1] == {"type": "text", "data": {"text": "Namaste"}}
        assert socket.sent[2] == {"type": "flush"}

        first = b"\x01\x00" * 80
        second = b"\x02\x00" * 80
        await socket.push({"type": "audio", "data": {"audio": base64.b64encode(first).decode("ascii")}})
        await socket.push({"type": "audio", "data": {"audio": base64.b64encode(second).decode("ascii")}})
        await socket.push({"type": "event", "data": {"event_type": "final"}})
        chunks = await asyncio.wait_for(collect, 1)
        assert [chunk.pcm16 for chunk in chunks] == [first, second]
        assert all(chunk.sample_rate == 8000 for chunk in chunks)

        # An interruption drops the line being spoken and has a fresh connection ready for the reply.
        tts._active_turn = "turn_2"
        await tts.cancel("turn_2")
        await asyncio.wait_for(tts._warm_task, 1)
        assert socket.close_code == 1000
        assert tts._socket is spare
        await tts.close()
        assert spare.close_code == 1000

    asyncio.run(_run())


def test_streaming_tts_uses_session_speaker_and_pace(monkeypatch):
    async def _run():
        socket = FakeProviderSocket()
        connect = ConnectRecorder([socket])
        monkeypatch.setattr("realtime.adapters.sarvam.websockets.connect", connect)

        tts = SarvamStreamingTTS("test-key", "bulbul:v3", "priya")
        await tts.start(TTSConfig(language="hi-IN", voice_id="rehan", sample_rate=16000, pace=1.15))
        assert socket.sent[0]["data"]["speaker"] == "rehan"
        assert socket.sent[0]["data"]["pace"] == 1.15
        await tts.close()

    asyncio.run(_run())


def test_streaming_tts_accepts_incremental_text_before_flush(monkeypatch):
    async def _run():
        socket = FakeProviderSocket()
        connect = ConnectRecorder([socket])
        monkeypatch.setattr("realtime.adapters.sarvam.websockets.connect", connect)

        tts = SarvamStreamingTTS("test-key", "bulbul:v3", "priya")
        await tts.start(TTSConfig(language="hi-IN", sample_rate=8000))

        async def text_chunks():
            yield "Namaste, "
            await asyncio.sleep(0)
            yield "kaise hain?"

        collect = asyncio.create_task(_collect_streaming_tts(tts, text_chunks(), "turn_stream"))
        await wait_for_sent(socket, 4)
        assert socket.sent[1:] == [
            {"type": "text", "data": {"text": "Namaste, "}},
            {"type": "text", "data": {"text": "kaise hain?"}},
            {"type": "flush"},
        ]
        audio = b"\x01\x00" * 80
        await socket.push({"type": "audio", "data": {"audio": base64.b64encode(audio).decode("ascii")}})
        await socket.push({"type": "event", "data": {"event_type": "final"}})
        chunks = await asyncio.wait_for(collect, 1)
        assert [chunk.pcm16 for chunk in chunks] == [audio]
        await tts.close()

    asyncio.run(_run())


def test_streaming_tts_decodes_english_mp3_instead_of_playing_it_as_silence(monkeypatch):
    fixture = Path(__file__).parent / "fixtures" / "english-tone.mp3"
    mp3 = fixture.read_bytes()
    assert mp3.startswith(b"ID3")

    async def _run():
        socket = FakeProviderSocket()
        connect = ConnectRecorder([socket])
        monkeypatch.setattr("realtime.adapters.sarvam.websockets.connect", connect)

        tts = SarvamStreamingTTS("test-key", "bulbul:v3", "rehan")
        await tts.start(TTSConfig(language="en-IN", voice_id="rehan", sample_rate=16000, pace=1.15))
        config = socket.sent[0]["data"]
        assert config["language_code"] == "en-IN"
        assert config["target_language_code"] == "en-IN"
        assert config["speaker"] == "rehan"
        assert config["speech_sample_rate"] == "16000"
        assert config["output_audio_codec"] == "mp3"

        collect = asyncio.create_task(_collect_tts(tts, "Hello, this is your assistant.", "turn_en"))
        await wait_for_sent(socket, 3)
        split = len(mp3) // 3
        for piece in (mp3[:split], mp3[split : split * 2], mp3[split * 2 :]):
            await socket.push(
                {
                    "type": "audio",
                    "data": {
                        "content_type": "audio/mp3",
                        "audio": base64.b64encode(piece).decode("ascii"),
                    },
                }
            )
        await socket.push({"type": "event", "data": {"event_type": "final"}})
        chunks = await asyncio.wait_for(collect, 2)
        pcm = b"".join(chunk.pcm16 for chunk in chunks)
        assert pcm
        assert all(chunk.sample_rate == 16000 for chunk in chunks)
        assert audioop.rms(pcm, 2) > 500
        assert not pcm.startswith(b"ID3")
        await tts.close()

    asyncio.run(_run())


async def _collect_tts(tts: SarvamStreamingTTS, text: str, turn_id: str):
    return [chunk async for chunk in tts.synthesize(text, turn_id)]


async def _collect_streaming_tts(tts: SarvamStreamingTTS, text_chunks, turn_id: str):
    return [chunk async for chunk in tts.synthesize_stream(text_chunks, turn_id)]


def test_streaming_tts_attaches_punctuation_and_preserves_word_spaces(monkeypatch):
    async def _run():
        socket = FakeProviderSocket()
        monkeypatch.setattr("realtime.adapters.sarvam.websockets.connect", ConnectRecorder([socket]))
        tts = SarvamStreamingTTS("test-key")
        await tts.start(TTSConfig(language="en-IN"))

        async def tokens():
            for token in ["Hi", ",", " ", "I", "'", "m", " ", "your", " ", "assistant", "."]:
                yield token

        collect = asyncio.create_task(_collect_streaming_tts(tts, tokens(), "punctuated"))
        for _ in range(30):
            if socket.sent[-1].get("type") == "flush":
                break
            await asyncio.sleep(0)
        texts = [message["data"]["text"] for message in socket.sent if message["type"] == "text"]
        assert "".join(texts) == "Hi, I'm your assistant."
        assert all(any(char.isalnum() for char in text) for text in texts)
        audio = b"\x01\x00" * 80
        await socket.push({"type": "audio", "data": {"audio": base64.b64encode(audio).decode()}})
        await socket.push({"type": "event", "data": {"event_type": "final"}})
        assert (await asyncio.wait_for(collect, 1))[0].pcm16 == audio
        await tts.close()

    asyncio.run(_run())


def test_streaming_tts_ignores_empty_and_punctuation_only_generations(monkeypatch):
    async def _run():
        socket = FakeProviderSocket()
        monkeypatch.setattr("realtime.adapters.sarvam.websockets.connect", ConnectRecorder([socket]))
        tts = SarvamStreamingTTS("test-key")
        await tts.start(TTSConfig())

        async def tokens():
            for token in ["", " ", ".", "—", "!", "\n"]:
                yield token

        assert await asyncio.wait_for(_collect_streaming_tts(tts, tokens(), "empty"), 1) == []
        assert [message["type"] for message in socket.sent] == ["config"]
        await tts.close()

    asyncio.run(_run())


def test_streaming_tts_discards_failed_socket_before_next_turn(monkeypatch):
    async def _run():
        failed, recovered = FakeProviderSocket(), FakeProviderSocket()
        connect = ConnectRecorder([failed, recovered])
        monkeypatch.setattr("realtime.adapters.sarvam.websockets.connect", connect)
        tts = SarvamStreamingTTS("test-key")
        await tts.start(TTSConfig())
        first = asyncio.create_task(_collect_tts(tts, "Hello.", "failed"))
        await wait_for_sent(failed, 3)
        await failed.push({"type": "error", "data": {"message": "text rejected"}})
        with pytest.raises(RuntimeError, match="text rejected"):
            await first
        assert failed.close_code == 1000
        # The failed socket is gone; a fresh one is opened at once for the next turn.
        assert tts._socket is not failed
        second = asyncio.create_task(_collect_tts(tts, "Hello again.", "recovered"))
        await wait_for_sent(recovered, 3)
        await recovered.push({"type": "audio", "data": {"audio": base64.b64encode(b"\x01\x00" * 80).decode()}})
        await recovered.push({"type": "event", "data": {"event_type": "final"}})
        assert len(await asyncio.wait_for(second, 1)) == 1
        assert len(connect.calls) == 2
        await tts.close()

    asyncio.run(_run())


def _early_flush_text():
    async def chunks():
        yield "Namaste dosto, "
        await asyncio.sleep(0)
        yield "aap kaise hain?"

    return chunks()


def test_streaming_tts_flushes_at_the_first_clause(monkeypatch):
    async def _run():
        socket = FakeProviderSocket()
        monkeypatch.setattr("realtime.adapters.sarvam.websockets.connect", ConnectRecorder([socket]))
        tts = SarvamStreamingTTS("test-key")
        await tts.start(TTSConfig())
        collect = asyncio.create_task(_collect_streaming_tts(tts, _early_flush_text(), "turn"))
        await wait_for_sent(socket, 3)
        assert socket.sent[1:3] == [{"type": "text", "data": {"text": "Namaste dosto, "}}, {"type": "flush"}]
        # One final per flush: the first must not end the generation.
        await socket.push({"type": "event", "data": {"event_type": "final"}})
        await wait_for_sent(socket, 5)
        assert socket.sent[3:] == [{"type": "text", "data": {"text": "aap kaise hain?"}}, {"type": "flush"}]
        audio = b"\x01\x00" * 80
        await socket.push({"type": "audio", "data": {"audio": base64.b64encode(audio).decode()}})
        await socket.push({"type": "event", "data": {"event_type": "final"}})
        assert [chunk.pcm16 for chunk in await asyncio.wait_for(collect, 1)] == [audio]
        assert tts._early_flush
        await tts.close()

    asyncio.run(_run())


def test_streaming_tts_stops_early_flush_when_one_final_covers_both(monkeypatch):
    async def _run():
        monkeypatch.setattr("realtime.adapters.sarvam.FLUSH_FINAL_GRACE_SECONDS", 0.05)
        socket = FakeProviderSocket()
        monkeypatch.setattr("realtime.adapters.sarvam.websockets.connect", ConnectRecorder([socket]))
        tts = SarvamStreamingTTS("test-key")
        await tts.start(TTSConfig())
        collect = asyncio.create_task(_collect_streaming_tts(tts, _early_flush_text(), "turn"))
        await wait_for_sent(socket, 5)
        audio = b"\x01\x00" * 80
        await socket.push({"type": "audio", "data": {"audio": base64.b64encode(audio).decode()}})
        await socket.push({"type": "event", "data": {"event_type": "final"}})
        assert len(await asyncio.wait_for(collect, 1)) == 1
        assert not tts._early_flush
        await tts.close()

    asyncio.run(_run())


def test_streaming_tts_reconnects_as_soon_as_the_language_changes(monkeypatch):
    async def _run():
        first, second = FakeProviderSocket(), FakeProviderSocket()
        connect = ConnectRecorder([first, second])
        monkeypatch.setattr("realtime.adapters.sarvam.websockets.connect", connect)
        tts = SarvamStreamingTTS("test-key")
        await tts.start(TTSConfig(language="en-IN"))
        await tts.set_language("hi-IN")
        await asyncio.wait_for(tts._warm_task, 1)
        assert len(connect.calls) == 2
        assert tts._socket is second
        assert second.sent[0]["data"]["language_code"] == "hi-IN"
        await tts.close()

    asyncio.run(_run())
