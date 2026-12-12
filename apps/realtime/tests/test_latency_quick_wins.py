"""Phase 1 realtime latency fixes: history length, keep-alive decide stream, VoiceStudio streaming."""

import asyncio
import json

import httpx
import pytest

import realtime.runtime as runtime
from realtime.adapters.base import AudioChunk, TTSConfig
from realtime.adapters.voicestudio import PreferVoiceStudioTTS
from realtime.audio import Resampler, resample_pcm16
from realtime.config import Settings
from realtime.control import ControlClient


def _turns(count: int) -> list[dict]:
    return [{"id": f"t{i}", "speaker": "caller", "text": str(i), "interrupted": False} for i in range(count)]


def test_interrupted_stream_keeps_the_full_history():
    before = {"recentTurns": _turns(30), "turnCount": 30}
    state = runtime.provisional_stream_state(before, "hello", "hi there", "turn_9")
    assert len(state["recentTurns"]) == 32
    assert state["recentTurns"][0]["id"] == "t0"
    assert state["recentTurns"][-1]["text"] == "hi there"

    long = runtime.provisional_stream_state({"recentTurns": _turns(100)}, "a", "b", "turn_x")
    assert len(long["recentTurns"]) == runtime.MAX_KEPT_TURNS == 80
    assert long["recentTurns"][-1]["id"] == "turn_x"


class CountingDecideServer:
    """A plain HTTP/1.1 server that counts TCP connections and streams NDJSON like the API."""

    def __init__(self) -> None:
        self.connections = 0
        self.requests = 0
        self.server: asyncio.base_events.Server | None = None

    async def start(self) -> str:
        self.server = await asyncio.start_server(self._handle, "127.0.0.1", 0)
        port = self.server.sockets[0].getsockname()[1]
        return f"http://127.0.0.1:{port}"

    async def _handle(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        self.connections += 1
        try:
            while True:
                head = await reader.readuntil(b"\r\n\r\n")
                length = 0
                for line in head.decode().split("\r\n"):
                    if line.lower().startswith("content-length:"):
                        length = int(line.split(":", 1)[1])
                await reader.readexactly(length)
                self.requests += 1
                writer.write(
                    b"HTTP/1.1 200 OK\r\nContent-Type: application/x-ndjson\r\n"
                    b"Transfer-Encoding: chunked\r\n\r\n"
                )
                events = [
                    {"event": "speech_delta", "text": "Hello there. "},
                    {"event": "final", "result": {"decision": {"speech_text": "Hello there."}, "state": {}}},
                ]
                for event in events:
                    self._chunk(writer, json.dumps(event).encode() + b"\n")
                await writer.drain()
                # The API still writes state after final before it ends the body.
                await asyncio.sleep(0.05)
                writer.write(b"0\r\n\r\n")
                await writer.drain()
        except (asyncio.IncompleteReadError, ConnectionError):
            pass
        finally:
            writer.close()

    @staticmethod
    def _chunk(writer: asyncio.StreamWriter, data: bytes) -> None:
        writer.write(f"{len(data):x}\r\n".encode() + data + b"\r\n")

    async def close(self) -> None:
        assert self.server is not None
        self.server.close()


class StreamingTTS:
    async def synthesize_stream(self, texts, turn_id):
        async for text in texts:
            yield AudioChunk(pcm16=b"\x01\x00" * len(text), turn_id=turn_id)


@pytest.mark.asyncio
async def test_streamed_turns_share_one_decide_connection():
    server = CountingDecideServer()
    base = await server.start()
    http = httpx.AsyncClient()
    control = ControlClient(Settings(_env_file=None, api_base_url=base), http=http)
    try:
        for turn in range(2):
            played: list[AudioChunk] = []

            async def on_audio(chunk):
                played.append(chunk)

            decided = await runtime.stream_decision_to_tts(
                control,
                StreamingTTS(),
                runtime.BrowserResponse(f"turn_{turn}", None),
                call_id="call",
                caller_text="hello",
                state=None,
                language="en-IN",
                turn_id=f"turn_{turn}",
                on_audio=on_audio,
            )
            assert decided["decision"]["speech_text"] == "Hello there."
            assert played
            # The turn returns at final; the body is read to the end in the background.
            await asyncio.wait_for(asyncio.gather(*list(runtime._DRAINS)), 2)
        assert server.requests == 2
        assert server.connections == 1
    finally:
        await http.aclose()
        await server.close()


class StreamingFallback:
    provider_name = "sarvam"

    def __init__(self) -> None:
        self.received: list[str] = []

    async def start(self, config):
        return None

    async def synthesize(self, text, turn_id):
        yield AudioChunk(pcm16=b"\x00\x00", turn_id=turn_id)

    async def synthesize_stream(self, texts, turn_id):
        async for text in texts:
            self.received.append(text)
            yield AudioChunk(pcm16=text.encode(), turn_id=turn_id)

    async def cancel(self, turn_id):
        return None

    async def close(self):
        return None


class ColdStudio:
    warm = False
    provider_name = "voicestudio"

    async def start(self, config):
        self.warm = False

    async def close(self):
        return None


class WarmStudio:
    warm = True
    provider_name = "voicestudio"

    def __init__(self) -> None:
        self.spoken: list[str] = []

    async def start(self, config):
        self.warm = True

    async def synthesize(self, text, turn_id):
        self.spoken.append(text)
        yield AudioChunk(pcm16=b"\x02\x00", turn_id=turn_id)

    async def cancel(self, turn_id):
        return None

    async def close(self):
        return None


@pytest.mark.asyncio
async def test_prefer_voicestudio_streams_through_a_streaming_engine():
    fallback = StreamingFallback()
    wrapper = PreferVoiceStudioTTS(ColdStudio(), fallback)
    await wrapper.start(TTSConfig())
    release = asyncio.Event()

    async def texts():
        yield "Hello "
        await release.wait()
        yield "there."

    stream = wrapper.synthesize_stream(texts(), "turn")
    # Audio for the first words arrives before the rest of the reply is written.
    first = await asyncio.wait_for(anext(stream), 1)
    assert first.pcm16 == b"Hello "
    release.set()
    rest = [chunk async for chunk in stream]
    assert [chunk.pcm16 for chunk in rest] == [b"there."]
    assert fallback.received == ["Hello ", "there."]


@pytest.mark.asyncio
async def test_prefer_voicestudio_buffers_text_for_an_engine_without_streaming():
    studio = WarmStudio()
    wrapper = PreferVoiceStudioTTS(studio, StreamingFallback())
    await wrapper.start(TTSConfig())

    async def texts():
        for piece in ("Namaste, ", "kaise ", "hain?"):
            yield piece

    chunks = [chunk async for chunk in wrapper.synthesize_stream(texts(), "turn")]
    assert studio.spoken == ["Namaste, kaise hain?"]
    assert [chunk.pcm16 for chunk in chunks] == [b"\x02\x00"]


def test_resampler_keeps_state_across_frames():
    import math
    import struct

    pcm = b"".join(struct.pack("<h", int(8000 * math.sin(i / 7))) for i in range(1600))
    resampler = Resampler(16000)
    framed = b"".join(resampler.convert(pcm[i : i + 320], 8000) for i in range(0, len(pcm), 320))
    assert framed == resample_pcm16(pcm, 8000, 16000)


def test_backchannel_phrases_are_parsed_once():
    runtime._backchannel_phrases.cache_clear()
    configured = Settings(_env_file=None).vad_backchannels
    for _ in range(5):
        assert runtime.is_backchannel("okay", configured)
    assert runtime._backchannel_phrases.cache_info().misses == 1
