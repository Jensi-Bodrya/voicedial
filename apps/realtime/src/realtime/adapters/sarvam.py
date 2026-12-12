"""Low-latency Sarvam Realtime STT and streaming TTS WebSocket adapters."""

from __future__ import annotations

import asyncio
import base64
import json
import logging
import re
from contextlib import suppress
from typing import Any, AsyncIterator
from urllib.parse import urlencode

import websockets
from websockets.exceptions import ConnectionClosed

from realtime.adapters.base import (
    AudioChunk,
    SpeechActivityEvent,
    STTConfig,
    TTSConfig,
    TranscriptEvent,
)
from realtime.audio import TtsAudioDecoder, resample_pcm16


SARVAM_REALTIME_STT_WS = "wss://api.sarvam.ai/speech-to-text-realtime/ws"
SARVAM_STREAMING_TTS_WS = "wss://api.sarvam.ai/text-to-speech/ws"
MIN_STT_BYTES = 3200
# How long a dropped voice connection gets to say goodbye, in the background.
SOCKET_CLOSE_SECONDS = 1.0
# Clause or sentence end at which the first part of a reply is flushed to the TTS.
_CLAUSE_END = re.compile(r"[,.?!।;:…]\s*$")
EARLY_FLUSH_MIN_CHARS = 12
# How long to wait for a second final when two flushes were sent in one generation.
FLUSH_FINAL_GRACE_SECONDS = 3.0
# Finals kept for utterances not yet awaited.
MAX_EARLY_FINALS = 32
SARVAM_REALTIME_STT_LANGUAGES = {
    "auto",
    "en-IN",
    "hi-IN",
    "bn-IN",
    "ta-IN",
    "te-IN",
    "gu-IN",
    "kn-IN",
    "ml-IN",
    "mr-IN",
    "pa-IN",
    "or-IN",
    "ur-IN",
    "ne-IN",
    "kok-IN",
    "ks-IN",
    "sd-IN",
    "sa-IN",
    "sat-IN",
    "mni-IN",
    "brx-IN",
    "mai-IN",
    "doi-IN",
    "as-IN",
}
log = logging.getLogger(__name__)


def stt_language_code(profile: str | None) -> str:
    """Map product profiles onto Realtime STT's language_code values."""
    language = (profile or "").strip()
    if language in {"", "unknown", "hinglish-IN"}:
        return "auto"
    if language == "od-IN":
        return "or-IN"
    if language in SARVAM_REALTIME_STT_LANGUAGES:
        return language
    return "auto"


def stt_mode(profile: str | None) -> str:
    return "codemix" if (profile or "").strip() == "hinglish-IN" else "transcribe"


def realtime_stt_model(configured: str) -> str:
    # v4 uses the same realtime endpoint, without the v3 -realtime suffix.
    if configured == "saaras:v3-realtime":
        return configured
    if "v4" in configured:
        return "saaras:v4"
    return "saaras:v3-realtime"


def tts_language_code(profile: str | None) -> str:
    """Map product language profiles onto Sarvam TTS language_code values."""
    language = (profile or "").strip()
    if language == "hinglish-IN":
        return "hi-IN"
    if language.endswith("-IN"):
        return language
    return "en-IN"


def parse_sarvam_event(payload: str | dict[str, Any]) -> TranscriptEvent:
    data = json.loads(payload) if isinstance(payload, str) else payload
    event_type = data.get("event") or data.get("type")
    text = data.get("text") or data.get("transcript") or ""
    is_final = event_type in {"transcript.final", "final", "speech_end"} or bool(data.get("is_final"))
    return TranscriptEvent(
        text=text,
        is_final=is_final,
        language=data.get("language") or data.get("language_code"),
        confidence=data.get("confidence"),
        request_id=data.get("request_id"),
    )


def _socket_open(socket: Any | None) -> bool:
    return socket is not None and getattr(socket, "close_code", None) is None


class SarvamRealtimeSTT:
    """Persistent Realtime STT socket with provider or manual endpointing."""

    realtime_streaming = True

    def __init__(self, api_key: str, model: str = "saaras:v4") -> None:
        if not api_key:
            raise RuntimeError("SARVAM_API_KEY required for live STT")
        self.api_key = api_key
        self.model = realtime_stt_model(model)
        self._config = STTConfig()
        self._socket: Any | None = None
        self._receive_task: asyncio.Task[None] | None = None
        self._keepalive_task: asyncio.Task[None] | None = None
        self._connect_lock = asyncio.Lock()
        self._audio_lock = asyncio.Lock()
        self._transcribe_lock = asyncio.Lock()
        self._send_lock = asyncio.Lock()
        self._events: asyncio.Queue[TranscriptEvent | None] = asyncio.Queue()
        self._activity_events: asyncio.Queue[SpeechActivityEvent | None] = asyncio.Queue()
        self._pending_finals: dict[int, asyncio.Future[TranscriptEvent]] = {}
        # Finals that named an utterance nobody is waiting for yet; claimed by index.
        self._early_finals: dict[int, TranscriptEvent] = {}
        self._session_ready = asyncio.Event()
        self._session_ended = asyncio.Event()
        self._session_request_id: str | None = None
        self._next_utterance_idx = 0
        self._current_utterance_idx: int | None = None
        self._server_utterance_idx: int | None = None
        self._current_audio_bytes = 0
        self.audio_duration_s = 0.0
        self._closed = False

    @property
    def server_endpointing(self) -> bool:
        return self._config.endpointing == "vad"

    def _url(self) -> str:
        params: dict[str, str | int | float] = {
            "language_code": stt_language_code(self._config.language),
            "model": self.model,
            "stream_type": "fast",
            "mode": stt_mode(self._config.language),
            "endpointing": self._config.endpointing,
            "encoding": "linear16",
            "sample_rate": self._config.sample_rate,
            "return_timestamps": "false",
        }
        if self._config.endpointing == "vad":
            params.update(
                {
                    "threshold": self._config.vad_threshold,
                    "silence_duration_ms": self._config.silence_duration_ms,
                    "min_speech_duration_ms": self._config.min_speech_duration_ms,
                }
            )
        if self._config.prompt.strip():
            params["prompt"] = self._config.prompt.strip()
        query = urlencode(params)
        return f"{SARVAM_REALTIME_STT_WS}?{query}"

    async def start(self, config: STTConfig) -> None:
        self._config = config
        self._closed = False
        await self._ensure_connection()

    async def _ensure_connection(self) -> Any:
        if _socket_open(self._socket):
            return self._socket
        async with self._connect_lock:
            if _socket_open(self._socket):
                return self._socket
            self._session_ready.clear()
            self._session_ended.clear()
            self._next_utterance_idx = 0
            self._server_utterance_idx = None
            self._socket = await websockets.connect(
                self._url(),
                additional_headers={"Api-Subscription-Key": self.api_key},
                open_timeout=5,
                ping_interval=20,
                ping_timeout=20,
                max_size=2**20,
            )
            socket = self._socket
            self._receive_task = asyncio.create_task(self._receive(socket))
            self._keepalive_task = asyncio.create_task(self._keepalive(socket))
        try:
            await asyncio.wait_for(self._session_ready.wait(), timeout=5)
        except asyncio.TimeoutError:
            await self._drop_connection(socket)
            raise RuntimeError("sarvam_stt_session_begin_timeout")
        return socket

    async def _send(self, payload: dict[str, Any], socket: Any | None = None) -> None:
        target = socket or await self._ensure_connection()
        async with self._send_lock:
            await target.send(json.dumps(payload))

    async def _keepalive(self, socket: Any) -> None:
        try:
            while self._socket is socket and not self._closed:
                await asyncio.sleep(25)
                if self._socket is socket:
                    await self._send({"event": "ping"}, socket)
        except (asyncio.CancelledError, ConnectionClosed):
            return
        except Exception:
            log.warning("sarvam realtime stt keepalive failed", exc_info=True)

    async def _receive(self, socket: Any) -> None:
        try:
            async for raw in socket:
                if isinstance(raw, bytes):
                    raw = raw.decode("utf-8")
                data = json.loads(raw)
                event_type = data.get("event") or data.get("type")
                if event_type == "session.begin":
                    self._session_request_id = data.get("request_id")
                    self._session_ready.set()
                    continue
                if event_type == "vad.speech_start":
                    utterance_idx = self._activity_utterance_idx(data, create=True)
                    self._server_utterance_idx = utterance_idx
                    await self._activity_events.put(
                        SpeechActivityEvent(kind="speech_start", utterance_idx=utterance_idx)
                    )
                    continue
                if event_type == "vad.speech_end":
                    utterance_idx = self._activity_utterance_idx(data)
                    await self._activity_events.put(
                        SpeechActivityEvent(kind="speech_end", utterance_idx=utterance_idx)
                    )
                    self._server_utterance_idx = None
                    continue
                if event_type in {"transcript.partial", "transcript.final", "partial", "final"}:
                    event = parse_sarvam_event(data)
                    if not event.request_id:
                        event.request_id = self._session_request_id
                    await self._events.put(event)
                    utterance_idx = self._activity_utterance_idx(data)
                    await self._activity_events.put(
                        SpeechActivityEvent(
                            kind="final" if event.is_final else "partial",
                            utterance_idx=utterance_idx,
                            text=event.text,
                            language=event.language,
                            confidence=event.confidence,
                        )
                    )
                    if event.is_final and data.get("utterance_idx") is not None:
                        # A final that names its utterance resolves that one only. One for an
                        # utterance not yet awaited waits for it; it never answers another.
                        future = self._pending_finals.get(utterance_idx)
                        if future is None:
                            self._early_finals[utterance_idx] = event
                            while len(self._early_finals) > MAX_EARLY_FINALS:
                                self._early_finals.pop(next(iter(self._early_finals)))
                        elif not future.done():
                            future.set_result(event)
                    elif event.is_final:
                        future = self._pending_finals.get(utterance_idx)
                        if future is None:
                            pending_item = next(
                                (
                                    (idx, pending)
                                    for idx, pending in self._pending_finals.items()
                                    if not pending.done()
                                ),
                                None,
                            )
                            if pending_item is not None:
                                _, future = pending_item
                        if future is not None and not future.done():
                            future.set_result(event)
                    continue
                if event_type == "session.end":
                    try:
                        self.audio_duration_s = float(data.get("audio_duration_s") or 0)
                    except (TypeError, ValueError):
                        self.audio_duration_s = 0.0
                    self._session_ended.set()
                    continue
                if event_type == "error":
                    message = str(data.get("message") or data.get("code") or "sarvam_stt_error")
                    if data.get("is_fatal"):
                        raise RuntimeError(message)
                    log.warning("sarvam realtime stt non-fatal error: %s", message)
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            if not self._closed:
                log.warning("sarvam realtime stt receive failed: %s", exc)
                self._fail_pending(exc)
        finally:
            if self._socket is socket:
                self._socket = None
                self._session_ready.clear()

    def _activity_utterance_idx(self, data: dict[str, Any], *, create: bool = False) -> int:
        raw_idx = data.get("utterance_idx")
        try:
            utterance_idx = int(raw_idx)
            self._next_utterance_idx = max(self._next_utterance_idx, utterance_idx + 1)
            if create:
                self._pending_finals.setdefault(
                    utterance_idx,
                    asyncio.get_running_loop().create_future(),
                )
            return utterance_idx
        except (TypeError, ValueError):
            pass
        if self._server_utterance_idx is not None:
            return self._server_utterance_idx
        if not create and self._pending_finals:
            return next(reversed(self._pending_finals))
        utterance_idx = self._next_utterance_idx
        self._next_utterance_idx += 1
        if create:
            self._pending_finals.setdefault(
                utterance_idx,
                asyncio.get_running_loop().create_future(),
            )
        return utterance_idx

    def _fail_pending(self, exc: BaseException) -> None:
        for future in self._pending_finals.values():
            if not future.done():
                future.set_exception(exc)
        self._pending_finals.clear()

    async def send_audio(self, pcm16_16khz: bytes) -> None:
        if not pcm16_16khz:
            return
        async with self._audio_lock:
            socket = await self._ensure_connection()
            if not self.server_endpointing and self._current_utterance_idx is None:
                utterance_idx = self._next_utterance_idx
                self._next_utterance_idx += 1
                self._current_utterance_idx = utterance_idx
                self._current_audio_bytes = 0
                self._pending_finals[utterance_idx] = asyncio.get_running_loop().create_future()
                await self._send({"event": "speech_start"}, socket)
            self._current_audio_bytes += len(pcm16_16khz)
            await self._send(
                {
                    "event": "audio_input",
                    "audio": base64.b64encode(pcm16_16khz).decode("ascii"),
                },
                socket,
            )

    async def seal_utterance(self) -> asyncio.Task[TranscriptEvent | None] | None:
        """Send the boundary now and return a task that resolves with the final."""
        if self.server_endpointing:
            return None
        async with self._audio_lock:
            utterance_idx = self._current_utterance_idx
            if utterance_idx is None:
                return None
            future = self._pending_finals[utterance_idx]
            audio_bytes = self._current_audio_bytes
            self._current_utterance_idx = None
            self._current_audio_bytes = 0
            await self._send({"event": "speech_end"})
        return asyncio.create_task(self._await_final(utterance_idx, future, audio_bytes))

    async def _await_final(
        self,
        utterance_idx: int,
        future: asyncio.Future[TranscriptEvent],
        audio_bytes: int,
    ) -> TranscriptEvent:
        if audio_bytes < MIN_STT_BYTES:
            self._pending_finals.pop(utterance_idx, None)
            return TranscriptEvent(text="", is_final=True, language=self._config.language)
        try:
            return await asyncio.wait_for(asyncio.shield(future), timeout=12)
        except asyncio.TimeoutError:
            if not future.done():
                future.cancel()
            raise RuntimeError("sarvam_stt_final_timeout")
        finally:
            self._pending_finals.pop(utterance_idx, None)

    async def utterance_result(self, utterance_idx: int) -> TranscriptEvent:
        early = self._early_finals.pop(utterance_idx, None)
        if early is not None:
            self._pending_finals.pop(utterance_idx, None)
            return early
        future = self._pending_finals.get(utterance_idx)
        if future is None:
            future = asyncio.get_running_loop().create_future()
            self._pending_finals[utterance_idx] = future
        return await self._await_final(utterance_idx, future, MIN_STT_BYTES)

    async def update_prompt(self, prompt: str) -> None:
        normalized = prompt.strip()
        if normalized == self._config.prompt.strip():
            return
        self._config.prompt = normalized
        if _socket_open(self._socket):
            await self._send(
                {
                    "event": "config.update",
                    "prompt": normalized,
                }
            )

    async def finish_utterance(self) -> TranscriptEvent | None:
        task = await self.seal_utterance()
        return await task if task is not None else None

    async def transcribe_utterance(self, pcm16: bytes, sample_rate: int = 16000) -> TranscriptEvent:
        if len(pcm16) < MIN_STT_BYTES:
            return TranscriptEvent(text="", is_final=True, language=self._config.language)
        if sample_rate != self._config.sample_rate:
            pcm16 = resample_pcm16(pcm16, sample_rate, self._config.sample_rate)
        frame_bytes = max(2, self._config.sample_rate // 5)
        async with self._transcribe_lock:
            for offset in range(0, len(pcm16), frame_bytes):
                await self.send_audio(pcm16[offset : offset + frame_bytes])
            event = await self.finish_utterance()
        return event or TranscriptEvent(text="", is_final=True, language=self._config.language)

    async def events(self) -> AsyncIterator[TranscriptEvent]:
        while True:
            event = await self._events.get()
            if event is None:
                return
            yield event

    async def activity_events(self) -> AsyncIterator[SpeechActivityEvent]:
        while True:
            event = await self._activity_events.get()
            if event is None:
                return
            yield event

    async def flush(self) -> TranscriptEvent | None:
        return await self.finish_utterance()

    async def _drop_connection(self, socket: Any | None = None, *, send_end: bool = False) -> None:
        target = socket or self._socket
        if target is None:
            return
        if self._socket is target:
            self._socket = None
        keepalive = self._keepalive_task
        if keepalive is not None and keepalive is not asyncio.current_task():
            keepalive.cancel()
            with suppress(asyncio.CancelledError):
                await keepalive
        if send_end and _socket_open(target):
            with suppress(Exception):
                await self._send({"event": "end"}, target)
            with suppress(asyncio.TimeoutError):
                await asyncio.wait_for(self._session_ended.wait(), timeout=1)
        with suppress(Exception):
            await target.close()
        receiver = self._receive_task
        if receiver is not None and receiver is not asyncio.current_task() and not receiver.done():
            receiver.cancel()
            with suppress(asyncio.CancelledError):
                await receiver

    async def close(self) -> None:
        self._closed = True
        await self._drop_connection(send_end=True)
        self._fail_pending(RuntimeError("sarvam_stt_closed"))
        await self._events.put(None)
        await self._activity_events.put(None)


async def _speech_text_chunks(text_chunks: AsyncIterator[str]) -> AsyncIterator[str]:
    """Keep LLM punctuation and whitespace attached to text the TTS can speak."""
    pending = ""
    accepted_chars = 0
    async for text in text_chunks:
        if accepted_chars >= 2400:
            break
        chunk = text[: 2400 - accepted_chars]
        accepted_chars += len(chunk)
        if any(char.isalnum() for char in chunk) and any(char.isalnum() for char in pending):
            yield pending
            pending = chunk
        else:
            pending += chunk
        # A chunk that already ends on a space has its punctuation attached; send it now
        # rather than holding it until the next word arrives.
        if pending[-1:].isspace() and any(char.isalnum() for char in pending):
            yield pending
            pending = ""
    if any(char.isalnum() for char in pending):
        yield pending


def tts_speaker_id(model: str, speaker: str, language: str) -> str:
    if model == "bulbul:v4-flash" and "_" not in speaker:
        return {
            "hi-IN": "aparna_hi_customer", "hinglish-IN": "simran_enhi_customer",
            "gu-IN": "pooja_gu_customer",
        }.get(language, "simran_en_customer")
    return speaker or "shubh"


class SarvamStreamingTTS:
    """Persistent Bulbul WebSocket; close the socket to cancel an interrupted turn."""

    def __init__(self, api_key: str, model: str = "bulbul:v4-flash", speaker: str = "simran_en_customer") -> None:
        if not api_key:
            raise RuntimeError("SARVAM_API_KEY required for live TTS")
        self.api_key = api_key
        self.model = model
        self.speaker = speaker
        self.provider_name = "sarvam"
        self._config = TTSConfig()
        self._socket: Any | None = None
        self._connect_lock = asyncio.Lock()
        self._generation_lock = asyncio.Lock()
        self._keepalive_task: asyncio.Task[None] | None = None
        self._active_turn: str | None = None
        self._cancelled_turns: set[str] = set()
        self._closed = False
        self._socket_language: str | None = None
        self._closing: set[asyncio.Task[None]] = set()
        self._warm_task: asyncio.Task[None] | None = None
        # Flush at the first clause so audio starts before the reply is complete. Turned off if
        # the service answers several flushes with a single final event.
        self._early_flush = True

    def _url(self) -> str:
        return f"{SARVAM_STREAMING_TTS_WS}?{urlencode({'model': self.model, 'send_completion_event': 'true'})}"

    def _configuration(self) -> dict[str, Any]:
        speaker = self._config.voice_id if self._config.voice_id and self._config.voice_id != "default" else self.speaker
        language = tts_language_code(self._config.language)
        speaker = tts_speaker_id(self.model, speaker, self._config.language)
        return {
            "type": "config",
            "data": {
                "model": self.model,
                "language_code": language,
                # Websocket config uses language_code. Current Sarvam clients also
                # send target_language_code, so English (en-IN) is set either way.
                "target_language_code": language,
                "speaker": speaker or "shubh",
                "pace": self._config.pace if self._config.pace else 1.0,
                "speech_sample_rate": str(int(self._config.sample_rate)),
                "output_audio_codec": "mp3",
                "min_buffer_size": 30,
                "max_chunk_length": 240,
            },
        }

    async def start(self, config: TTSConfig) -> None:
        self._config = config
        if config.voice_id and config.voice_id != "default":
            self.speaker = config.voice_id
        self._closed = False
        await self._ensure_connection()

    async def set_language(self, language: str) -> None:
        """Speak a new language from the next generation; reconnect now so that turn skips the handshake."""
        self._config.language = language
        if _socket_open(self._socket) and self._socket_language != language:
            self._rewarm()

    async def _ensure_connection(self) -> Any:
        # A socket's config (language) is fixed at connect time, so a language switch reconnects.
        if _socket_open(self._socket) and self._socket_language != self._config.language:
            await self._drop_connection()
        if _socket_open(self._socket):
            return self._socket
        async with self._connect_lock:
            if _socket_open(self._socket):
                return self._socket
            self._socket_language = self._config.language
            self._socket = await websockets.connect(
                self._url(),
                additional_headers={"Api-Subscription-Key": self.api_key},
                open_timeout=5,
                ping_interval=20,
                ping_timeout=20,
                max_size=2**22,
            )
            await self._socket.send(json.dumps(self._configuration()))
            self._keepalive_task = asyncio.create_task(self._keepalive(self._socket))
            return self._socket

    async def _keepalive(self, socket: Any) -> None:
        try:
            while self._socket is socket and not self._closed:
                await asyncio.sleep(25)
                if self._socket is socket:
                    await socket.send(json.dumps({"type": "ping"}))
        except (asyncio.CancelledError, ConnectionClosed):
            return
        except Exception:
            log.warning("sarvam streaming tts keepalive failed", exc_info=True)

    async def _drop_connection(self, socket: Any | None = None) -> None:
        target = socket or self._socket
        if target is None:
            return
        if self._socket is target:
            self._socket = None
            keepalive = self._keepalive_task
            if keepalive is not None and keepalive is not asyncio.current_task():
                keepalive.cancel()
                with suppress(asyncio.CancelledError):
                    await keepalive
        # The closing handshake can take seconds mid-generation. Nothing waits for it: the reply
        # to an interruption must not queue behind the line that was cut off.
        closer = asyncio.create_task(self._close_socket(target))
        self._closing.add(closer)
        closer.add_done_callback(self._closing.discard)

    @staticmethod
    async def _close_socket(socket: Any) -> None:
        with suppress(Exception):
            await asyncio.wait_for(socket.close(), timeout=SOCKET_CLOSE_SECONDS)

    def _rewarm(self) -> None:
        """Reconnect straight after an interruption, so the reply to it skips the handshake."""
        if self._closed or (self._warm_task is not None and not self._warm_task.done()):
            return
        self._warm_task = asyncio.create_task(self._warm())

    async def _warm(self) -> None:
        with suppress(Exception):
            async with self._generation_lock:
                if not self._closed:
                    await self._ensure_connection()

    async def synthesize(self, text: str, turn_id: str) -> AsyncIterator[AudioChunk]:
        async def chunks() -> AsyncIterator[str]:
            yield text

        async for chunk in self.synthesize_stream(chunks(), turn_id):
            yield chunk

    async def synthesize_stream(
        self,
        text_chunks: AsyncIterator[str],
        turn_id: str,
    ) -> AsyncIterator[AudioChunk]:
        async with self._generation_lock:
            speech_chunks = _speech_text_chunks(text_chunks)
            first_chunk = await anext(speech_chunks, None)
            if first_chunk is None:
                return

            async def remaining_text() -> AsyncIterator[str]:
                yield first_chunk
                async for chunk in speech_chunks:
                    yield chunk

            socket = await self._ensure_connection()
            self._active_turn = turn_id
            flushes = [0]
            finals = 0
            draining = False
            sender = asyncio.create_task(self._send_text_stream(socket, remaining_text(), flushes))
            decoder = TtsAudioDecoder(self._config.sample_rate)
            try:
                while True:
                    if sender.done() and sender.exception() is not None:
                        raise sender.exception()  # type: ignore[misc]
                    try:
                        raw_message = await asyncio.wait_for(
                            socket.recv(), timeout=FLUSH_FINAL_GRACE_SECONDS if draining else 15
                        )
                    except asyncio.TimeoutError:
                        if not draining:
                            raise
                        # One final covered every flush: stop flushing early on this socket.
                        self._early_flush = False
                        break
                    if isinstance(raw_message, bytes):
                        raw_message = raw_message.decode("utf-8")
                    message = json.loads(raw_message)
                    message_type = message.get("type")
                    data = message.get("data") or {}
                    if message_type == "audio":
                        raw = base64.b64decode(data.get("audio") or "")
                        if not raw:
                            continue
                        pcm, sample_rate = decoder.push(raw, data.get("content_type"))
                        if not pcm:
                            continue
                        yield AudioChunk(pcm16=pcm, sample_rate=sample_rate, turn_id=turn_id)
                    elif message_type == "event" and (data.get("event_type") or data.get("event")) == "final":
                        finals += 1
                        if not sender.done():
                            # A final before the text ended answers the early flush.
                            continue
                        if finals >= flushes[0]:
                            break
                        draining = True
                    elif message_type == "error":
                        raise RuntimeError(str(data.get("message") or message.get("message") or "sarvam_tts_error"))
            except asyncio.CancelledError:
                await self._drop_connection(socket)
                self._rewarm()
                raise
            except ConnectionClosed:
                await self._drop_connection(socket)
                self._rewarm()
                if turn_id not in self._cancelled_turns:
                    raise
            except Exception:
                # Failed generations can leave errors/audio queued on the socket.
                # Reconnect now, so the next turn does not pay for the handshake.
                await self._drop_connection(socket)
                self._rewarm()
                raise
            finally:
                if not sender.done():
                    sender.cancel()
                await asyncio.gather(sender, return_exceptions=True)
                if self._active_turn == turn_id:
                    self._active_turn = None
                self._cancelled_turns.discard(turn_id)

    async def _send_text_stream(
        self, socket: Any, text_chunks: AsyncIterator[str], flushes: list[int] | None = None
    ) -> None:
        flushes = flushes if flushes is not None else [0]
        sent = ""
        flushed_early = not self._early_flush
        unflushed = False
        async for chunk in text_chunks:
            await socket.send(json.dumps({"type": "text", "data": {"text": chunk}}))
            sent += chunk
            unflushed = True
            if not flushed_early and len(sent.strip()) >= EARLY_FLUSH_MIN_CHARS and _CLAUSE_END.search(chunk):
                flushed_early = True
                unflushed = False
                flushes[0] += 1
                await socket.send(json.dumps({"type": "flush"}))
        if unflushed or flushes[0] == 0:
            flushes[0] += 1
            await socket.send(json.dumps({"type": "flush"}))

    async def cancel(self, turn_id: str) -> None:
        if self._active_turn != turn_id:
            return
        self._cancelled_turns.add(turn_id)
        await self._drop_connection()
        self._rewarm()

    async def close(self) -> None:
        self._closed = True
        warm = self._warm_task
        if warm is not None and not warm.done():
            warm.cancel()
            await asyncio.gather(warm, return_exceptions=True)
        await self._drop_connection()
        if self._closing:
            await asyncio.gather(*list(self._closing), return_exceptions=True)
