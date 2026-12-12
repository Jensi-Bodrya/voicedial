"""Where a call's audio goes: the browser rehearsal socket or a phone network's media stream.

Each transport hides how its peer frames audio, stops playback and reports what was played,
so the call loop in runtime.CallSession reads the same for every kind of call.
"""

from __future__ import annotations

import audioop
import asyncio
import time
from typing import Any, Protocol

from fastapi import WebSocket

from realtime.audio import Resampler, chunk_pcm, pcm16_from_mulaw, resample_pcm16
from realtime.dialogue_state import BrowserResponse, playback_wait_seconds


def decode_exotel_media(
    payload: str | bytes,
    encoding: str = "audio/x-mulaw",
    sample_rate: int = 8000,
    resampler: Resampler | None = None,
) -> bytes:
    import base64

    raw = base64.b64decode(payload) if isinstance(payload, str) else payload
    normalized_encoding = encoding.lower()
    if "mulaw" in normalized_encoding or "pcmu" in normalized_encoding:
        pcm = pcm16_from_mulaw(raw)
    else:
        pcm = raw if len(raw) % 2 == 0 else pcm16_from_mulaw(raw)
    if resampler is not None:
        return resampler.convert(pcm, sample_rate)
    return resample_pcm16(pcm, sample_rate, 16000)


async def send_pcm_to_exotel(
    ws: WebSocket,
    pcm: bytes,
    stream_sid: str | None,
    encoding: str,
    sample_rate: int = 8000,
    send_lock: asyncio.Lock | None = None,
) -> int:
    import base64

    # TTS chunks do not end on packet boundaries. Padding each chunk inserts
    # silence inside words/sentences, so preserve every sample and send the
    # final partial packet as-is. Telephony playback queues concatenate it.
    frames_sent = 0
    normalized_encoding = encoding.lower()
    frame_bytes = int(sample_rate * 0.020) * 2
    for offset in range(0, len(pcm), frame_bytes):
        frame = pcm[offset : offset + frame_bytes]
        if "mulaw" in normalized_encoding or "pcmu" in normalized_encoding:
            payload = base64.b64encode(audioop.lin2ulaw(frame, 2)).decode("ascii")
        else:
            payload = base64.b64encode(frame).decode("ascii")
        message: dict[str, Any] = {"event": "media", "media": {"payload": payload}}
        if stream_sid:
            message["stream_sid"] = stream_sid
        if send_lock is None:
            await ws.send_json(message)
        else:
            async with send_lock:
                await ws.send_json(message)
        frames_sent += 1
    return frames_sent


async def play_text(
    ws: WebSocket,
    tts,
    text: str,
    turn_id: str,
    stream_sid: str | None,
    encoding: str,
    sample_rate: int = 8000,
) -> None:
    async for chunk in tts.synthesize(text, turn_id):
        pcm = chunk.pcm16
        if chunk.sample_rate != sample_rate:
            pcm = resample_pcm16(pcm, chunk.sample_rate, sample_rate)
        await send_pcm_to_exotel(ws, pcm, stream_sid, encoding, sample_rate)



class MediaTransport(Protocol):
    """What a call needs from the line it runs on."""

    # True for the browser rehearsal: it opens itself, shows live events and paces its own audio.
    browser: bool
    # Sample rate of audio sent to the peer.
    sample_rate: int

    async def receive(self) -> dict[str, Any]: ...

    async def send_json(self, payload: dict[str, Any]) -> None: ...

    async def notify(self, payload: dict[str, Any]) -> None:
        """A live event for a screen (transcripts, audio-start); phone lines drop these."""

    async def send_audio(self, response: BrowserResponse, pcm: bytes, *, pad: bool = False) -> None:
        """Play PCM16 at sample_rate for this response, counting frames sent."""

    async def clear(self, response: BrowserResponse, *, was_speaking: bool, notify: bool) -> None:
        """Stop whatever of this response is still playing because the caller cut in."""

    async def abort_stream(self, response: BrowserResponse) -> None:
        """Stop a streamed reply that failed after the caller heard part of it."""

    async def mark(self, response: BrowserResponse) -> None:
        """Wait until the peer has played all audio sent for this response."""

    async def pace(self, response: BrowserResponse) -> None:
        """Wait until audio this side is pacing has gone out."""


class BrowserTransport:
    browser = True
    sample_rate = 16000

    def __init__(self, ws: WebSocket) -> None:
        self.ws = ws
        self.lock = asyncio.Lock()

    async def receive(self) -> dict[str, Any]:
        return await self.ws.receive()

    async def send_json(self, payload: dict[str, Any]) -> None:
        async with self.lock:
            await self.ws.send_json(payload)

    async def notify(self, payload: dict[str, Any]) -> None:
        await self.send_json(payload)

    async def send_audio(self, response: BrowserResponse, pcm: bytes, *, pad: bool = False) -> None:
        # The browser plays what it gets at once, so frames go out in real time.
        frames = chunk_pcm(pcm, 16000, 20) if pad else (pcm[i : i + 640] for i in range(0, len(pcm), 640))
        for frame in frames:
            if response.cancelled:
                raise asyncio.CancelledError
            if response.next_frame_at is not None:
                await asyncio.sleep(max(0, response.next_frame_at - time.monotonic()))
            if response.cancelled:
                raise asyncio.CancelledError
            async with self.lock:
                await self.ws.send_bytes(frame)
            if response.first_audio_sent_at is None:
                response.first_audio_sent_at = time.monotonic()
            response.audio_frames += 1
            response.next_frame_at = max(time.monotonic(), response.next_frame_at or 0) + len(frame) / 32000

    async def clear(self, response: BrowserResponse, *, was_speaking: bool, notify: bool) -> None:
        if notify and was_speaking:
            await self.send_json({"event": "audio-cancel", "turnId": response.turn_id, "reason": "barge-in"})
            response.playback_stopped_at = time.monotonic()
        if notify:
            await self.send_json({"event": "listening"})

    async def abort_stream(self, response: BrowserResponse) -> None:
        await self.send_json({"event": "audio-cancel", "turnId": response.turn_id, "reason": "stream-failed"})
        await self.send_json({"event": "listening"})

    async def mark(self, response: BrowserResponse) -> None:
        await self.pace(response)

    async def pace(self, response: BrowserResponse) -> None:
        if response.next_frame_at is not None:
            await asyncio.sleep(max(0, response.next_frame_at - time.monotonic()))


class TelephonyTransport:
    """Exotel-shaped media frames. Plivo and Telnyx sockets translate to and from this shape."""

    browser = False

    def __init__(self, ws: WebSocket, provider: str, session: dict[str, Any]) -> None:
        self.ws = ws
        self.provider = provider
        self.session = session
        self.lock = asyncio.Lock()
        self.stream_sid: str | None = None
        self.stream_call_id: str | None = None
        self.encoding = "audio/x-mulaw"
        self.sample_rate = 8000
        self.inbound_resampler = Resampler(16000)

    async def receive(self) -> dict[str, Any]:
        return await self.ws.receive()

    async def send_json(self, payload: dict[str, Any]) -> None:
        async with self.lock:
            await self.ws.send_json(payload)

    async def notify(self, payload: dict[str, Any]) -> None:
        return None

    def start(self, payload: dict[str, Any]) -> None:
        """Read the stream's identity and audio format, and check it belongs to this call."""
        start = payload.get("start") or {}
        expected = self.session.get("providerCallId") or ""
        if self.provider == "telnyx":
            if not expected.startswith("pending:") and start.get("call_control_id") != expected:
                raise RuntimeError("telnyx_call_id_mismatch")
        if self.provider == "plivo":
            # Until the answer webhook runs, the session holds a placeholder rather than the CallUUID.
            if not expected.startswith(("pending:", "request:")) and start.get("callId") != expected:
                raise RuntimeError("plivo_call_id_mismatch")
        self.stream_call_id = start.get("call_control_id") if self.provider == "telnyx" else start.get("callId")
        self.stream_sid = (
            start.get("stream_sid")
            or start.get("streamSid")
            or start.get("streamId")
            or payload.get("stream_sid")
            or payload.get("streamSid")
            or payload.get("streamId")
        )
        media_format = start.get("media_format") or start.get("mediaFormat") or {}
        self.encoding = str(media_format.get("encoding") or self.encoding)
        try:
            self.sample_rate = int(media_format.get("sample_rate") or media_format.get("sampleRate") or 8000)
        except (TypeError, ValueError):
            self.sample_rate = 8000

    def decode_media(self, payload: dict[str, Any]) -> bytes:
        media = payload.get("media") or {}
        return decode_exotel_media(media.get("payload") or "", self.encoding, self.sample_rate, self.inbound_resampler)

    def decode_binary(self, raw: bytes) -> bytes:
        return resample_pcm16(raw if len(raw) % 2 == 0 else pcm16_from_mulaw(raw), self.sample_rate, 16000)

    async def send_audio(self, response: BrowserResponse, pcm: bytes, *, pad: bool = False) -> None:
        # The phone network queues audio and plays it in order; it reports the end with a mark.
        if response.first_audio_sent_at is None:
            response.first_audio_sent_at = time.monotonic()
        response.audio_frames += await send_pcm_to_exotel(
            self.ws, pcm, self.stream_sid, self.encoding, self.sample_rate, self.lock
        )

    async def clear(self, response: BrowserResponse, *, was_speaking: bool, notify: bool) -> None:
        if response.audio_started and self.stream_sid:
            await self.send_json({"event": "clear", "stream_sid": self.stream_sid})
            response.playback_stopped_at = time.monotonic()

    async def abort_stream(self, response: BrowserResponse) -> None:
        if self.stream_sid:
            await self.send_json({"event": "clear", "stream_sid": self.stream_sid})

    async def mark(self, response: BrowserResponse) -> None:
        if not (response.audio_started and self.stream_sid):
            return
        response.phase = "queued"
        await self.send_json({"event": "mark", "stream_sid": self.stream_sid, "mark": {"name": response.turn_id}})
        try:
            await asyncio.wait_for(
                response.playback_finished.wait(), timeout=playback_wait_seconds(response, time.monotonic())
            )
        except asyncio.TimeoutError:
            pass

    async def pace(self, response: BrowserResponse) -> None:
        return None
