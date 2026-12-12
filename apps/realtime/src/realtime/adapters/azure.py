"""Azure Speech: pooled HTTP synthesis with streamed raw PCM and turn cancellation."""
from __future__ import annotations

import asyncio
import re
from dataclasses import replace
from typing import AsyncIterator
from xml.sax.saxutils import escape

import httpx

from realtime.adapters.base import AudioChunk, TTSConfig

# Keep in sync with the curated catalogue in packages/contracts/src/speech.ts.
AZURE_VOICES = {
    "en-US": ("en-US-JennyNeural", "en-US-GuyNeural", "en-US-AriaNeural"),
    "en-CA": ("en-CA-ClaraNeural", "en-CA-LiamNeural"),
    "en-IN": ("en-IN-NeerjaNeural", "en-IN-PrabhatNeural"),
    "hi-IN": ("hi-IN-SwaraNeural", "hi-IN-MadhurNeural"),
    "hinglish-IN": ("hi-IN-SwaraNeural", "hi-IN-MadhurNeural"),
    "gu-IN": ("gu-IN-DhwaniNeural", "gu-IN-NiranjanNeural"),
}


def validate_voice(language: str, voice: str, pace: float) -> None:
    if voice not in AZURE_VOICES.get(language, ()) or pace not in {0.92, 1, 1.08}:
        raise ValueError("Choose a supported Azure voice, language and speaking speed")


def azure_status(settings) -> dict:
    ready = bool(settings.azure_speech_key and re.fullmatch(r"[a-z0-9]+", settings.azure_speech_region))
    return {"ready": ready, "reason": "" if ready else "Configure Azure Speech on the realtime server."}


class AzureTTS:
    provider_name = "azure"

    def __init__(self, key: str, region: str) -> None:
        if not key or not re.fullmatch(r"[a-z0-9]+", region):
            raise RuntimeError("Configure AZURE_SPEECH_KEY and AZURE_SPEECH_REGION")
        self._key = key
        self._url = f"https://{region}.tts.speech.microsoft.com/cognitiveservices/v1"
        self._config = TTSConfig()
        self._client: httpx.AsyncClient | None = None
        self._tasks: dict[str, asyncio.Task] = {}
        self._stream_tasks: dict[str, asyncio.Task] = {}
        self._preferred: TTSConfig | None = None

    async def start(self, config: TTSConfig) -> None:
        validate_voice(config.language, config.voice_id, config.pace)
        if config.sample_rate not in {8000, 16000}:
            raise ValueError("Azure audio must use 8 kHz or 16 kHz PCM")
        self._config = config
        self._preferred = config
        if self._client is None:
            self._client = httpx.AsyncClient(timeout=httpx.Timeout(8, connect=5))

    async def set_language(self, language: str) -> None:
        preferred = self._preferred or self._config
        if language not in AZURE_VOICES:
            return
        # Recognition often labels all English en-IN; preserve the user's chosen accent.
        if language.startswith("en-") and preferred.language.startswith("en-"):
            self._config = preferred
        elif language == preferred.language:
            self._config = preferred
        else:
            male = any(name in preferred.voice_id for name in ("Guy", "Liam", "Prabhat", "Madhur", "Niranjan"))
            voice = AZURE_VOICES[language][1 if male else 0]
            self._config = replace(preferred, language=language, voice_id=voice)

    async def synthesize(self, text: str, turn_id: str) -> AsyncIterator[AudioChunk]:
        if self._client is None:
            raise RuntimeError("Start Azure TTS before synthesis")
        if not text.strip():
            return
        if len(text) > 1200:
            raise ValueError("Split long speech into segments of at most 1200 characters")
        config = self._config
        locale = "hi-IN" if config.language == "hinglish-IN" else config.language
        rate = f"{round((config.pace - 1) * 100):+d}%"
        ssml = (f'<speak version="1.0" xml:lang="{locale}"><voice name="{config.voice_id}">'
                f'<prosody rate="{rate}">{escape(text)}</prosody></voice></speak>')
        task = asyncio.current_task()
        if task is not None:
            self._tasks[turn_id] = task
        pending = b""
        received = 0
        try:
            async with self._client.stream("POST", self._url, content=ssml.encode(), headers={
                "Ocp-Apim-Subscription-Key": self._key,
                "Content-Type": "application/ssml+xml",
                "X-Microsoft-OutputFormat": f"raw-{config.sample_rate // 1000}khz-16bit-mono-pcm",
                "User-Agent": "voice-agent",
            }) as response:
                if response.status_code != 200:
                    # Azure response bodies may echo request content; expose only a safe code.
                    raise RuntimeError(f"Azure speech request failed ({response.status_code})")
                async for raw in response.aiter_bytes():
                    received += len(raw)
                    if received > 3_000_000:
                        raise RuntimeError("Azure speech response exceeded the size limit")
                    pending += raw
                    aligned = len(pending) - len(pending) % 2
                    if aligned:
                        yield AudioChunk(pcm16=pending[:aligned], sample_rate=config.sample_rate, turn_id=turn_id)
                        pending = pending[aligned:]
            if pending or not received:
                raise RuntimeError("Azure did not return complete playable PCM audio")
        finally:
            self._tasks.pop(turn_id, None)

    async def synthesize_stream(self, text_chunks: AsyncIterator[str], turn_id: str) -> AsyncIterator[AudioChunk]:
        """Start audio at sentence boundaries while the LLM is still generating."""
        task = asyncio.current_task()
        if task is not None:
            self._stream_tasks[turn_id] = task
        pending = ""
        try:
            async for delta in text_chunks:
                pending += delta
                while pending:
                    boundary = re.search(r"[.!?।](?:\s|$)", pending)
                    if boundary and boundary.end() <= 240:
                        end = boundary.end()
                    elif len(pending) >= 240:
                        end = pending.rfind(" ", 0, 240)
                        if end <= 0:
                            end = 240
                    else:
                        break
                    segment, pending = pending[:end], pending[end:]
                    async for audio in self.synthesize(segment, turn_id):
                        yield audio
            if pending.strip():
                async for audio in self.synthesize(pending, turn_id):
                    yield audio
        finally:
            self._stream_tasks.pop(turn_id, None)

    async def cancel(self, turn_id: str) -> None:
        task = self._tasks.get(turn_id) or self._stream_tasks.get(turn_id)
        if task is not None and task is not asyncio.current_task():
            task.cancel()

    async def close(self) -> None:
        tasks = list({task for task in [*self._tasks.values(), *self._stream_tasks.values()] if task is not asyncio.current_task()})
        for task in tasks:
            task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        self._tasks.clear()
        self._stream_tasks.clear()
        if self._client is not None:
            await self._client.aclose()
            self._client = None
