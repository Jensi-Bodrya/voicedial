"""VoiceStudio local speech adapter. Never used as a cold live failover."""

from __future__ import annotations

import time
from typing import AsyncIterator

import httpx

from realtime.adapters.base import AudioChunk, TTSConfig
from realtime.audio import wav_to_pcm16
from realtime.http import shared_client

_HEALTH_CACHE: dict[str, tuple[float, bool, str]] = {}
_HEALTH_CACHE_TTL_S = 30.0


def clear_health_cache() -> None:
    _HEALTH_CACHE.clear()


def candidate_base_urls(base_url: str) -> list[str]:
    """Prefer the configured URL, then localhost when compose DNS is used on the host."""
    primary = (base_url or "http://127.0.0.1:3900").rstrip("/")
    urls = [primary]
    if "voicestudio:" in primary:
        urls.append("http://127.0.0.1:3900")
    return list(dict.fromkeys(urls))


class VoiceStudioTTS:
    def __init__(
        self,
        base_url: str,
        api_key: str,
        warm: bool = False,
        engine: str = "",
        voice_id: str = "",
    ) -> None:
        self.base_urls = candidate_base_urls(base_url)
        self.base_url = self.base_urls[0]
        self.api_key = api_key
        self.engine = engine
        self.voice_id = voice_id
        self.warm = warm
        self.provider_name = "voicestudio"
        self._config = TTSConfig()

    def _headers(self) -> dict[str, str]:
        return {"Authorization": f"Bearer {self.api_key}"} if self.api_key else {}

    async def health(self) -> bool:
        cache_key = ",".join(self.base_urls)
        cached = _HEALTH_CACHE.get(cache_key)
        now = time.monotonic()
        if cached and now - cached[0] < _HEALTH_CACHE_TTL_S:
            self.warm = cached[1]
            if cached[1]:
                self.base_url = cached[2]
            return cached[1]
        for url in self.base_urls:
            try:
                r = await shared_client().get(f"{url}/health", timeout=0.5)
                if r.status_code == 200:
                    self.base_url = url
                    _HEALTH_CACHE[cache_key] = (now, True, url)
                    return True
            except httpx.HTTPError:
                continue
        _HEALTH_CACHE[cache_key] = (now, False, self.base_urls[0])
        return False

    async def start(self, config: TTSConfig) -> None:
        self._config = config
        self.warm = await self.health()

    async def synthesize(self, text: str, turn_id: str) -> AsyncIterator[AudioChunk]:
        if not self.warm:
            raise RuntimeError("voicestudio_cold")
        body: dict[str, str] = {
            "input": text,
            "voice": self.voice_id or getattr(self._config, "voice_id", None) or "default",
            "response_format": "wav",
        }
        if self.engine:
            body["model"] = self.engine
        language = getattr(self._config, "language", "") or ""
        if language:
            body["language"] = language
        r = await shared_client().post(
            f"{self.base_url}/v1/audio/speech",
            json=body,
            headers=self._headers(),
            timeout=30,
        )
        r.raise_for_status()
        audio = r.content
        if audio[:4] == b"RIFF":
            pcm, rate = wav_to_pcm16(audio)
        else:
            pcm, rate = audio, 16000
        yield AudioChunk(pcm16=pcm, sample_rate=rate, turn_id=turn_id)

    async def cancel(self, turn_id: str) -> None:
        _ = turn_id

    async def close(self) -> None:
        return None


class PreferVoiceStudioTTS:
    """Use VoiceStudio when it is warm; otherwise keep the live Sarvam route."""

    def __init__(self, primary: VoiceStudioTTS, fallback) -> None:
        self.primary = primary
        self.fallback = fallback
        self._active = fallback
        self.provider_name = getattr(fallback, "provider_name", "sarvam")
        self._config = TTSConfig()

    async def start(self, config: TTSConfig) -> None:
        self._config = config
        await self.primary.start(config)
        if self.primary.warm:
            self._active = self.primary
            self.provider_name = "voicestudio"
            return
        await self.fallback.start(config)
        self._active = self.fallback
        self.provider_name = getattr(self.fallback, "provider_name", "sarvam")

    async def synthesize(self, text: str, turn_id: str) -> AsyncIterator[AudioChunk]:
        try:
            async for chunk in self._active.synthesize(text, turn_id):
                yield chunk
            return
        except Exception:
            if self._active is not self.primary:
                raise
        await self.fallback.start(self._config)
        self._active = self.fallback
        self.provider_name = getattr(self.fallback, "provider_name", "sarvam")
        async for chunk in self.fallback.synthesize(text, turn_id):
            yield chunk

    async def synthesize_stream(
        self, text_chunks: AsyncIterator[str], turn_id: str
    ) -> AsyncIterator[AudioChunk]:
        """Stream through the active engine when it can; otherwise speak the buffered text at once."""
        streamer = getattr(self._active, "synthesize_stream", None)
        if callable(streamer):
            async for chunk in streamer(text_chunks, turn_id):
                yield chunk
            return
        text = "".join([piece async for piece in text_chunks])
        if not text.strip():
            return
        async for chunk in self.synthesize(text, turn_id):
            yield chunk

    async def cancel(self, turn_id: str) -> None:
        await self._active.cancel(turn_id)

    async def close(self) -> None:
        await self.primary.close()
        await self.fallback.close()
