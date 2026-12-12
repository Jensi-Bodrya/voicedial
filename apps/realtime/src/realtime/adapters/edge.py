"""Optional Edge online voices. No automatic switch to a billed speech provider."""
from __future__ import annotations

import asyncio
import time
from typing import AsyncIterator

from realtime.adapters.base import AudioChunk, TTSConfig
from realtime.audio import TtsAudioDecoder

EDGE_VOICES = {
    "en-US": {"en-US-JennyNeural", "en-US-GuyNeural", "en-US-AriaNeural"},
    "en-CA": {"en-CA-ClaraNeural", "en-CA-LiamNeural"},
    "en-IN": {"en-IN-NeerjaNeural", "en-IN-PrabhatNeural"},
    "hi-IN": {"hi-IN-SwaraNeural", "hi-IN-MadhurNeural"},
    "hinglish-IN": {"hi-IN-SwaraNeural", "hi-IN-MadhurNeural"},
    "gu-IN": {"gu-IN-DhwaniNeural", "gu-IN-NiranjanNeural"},
}
EDGE_NETWORK_TIMEOUT_SECONDS = 12


class EdgeTTS:
    provider_name = "edge"

    def __init__(self):
        self._config = TTSConfig()
        self._tasks: dict[str, asyncio.Task] = {}

    async def start(self, config: TTSConfig) -> None:
        import edge_tts  # Lazy: deployments using Sarvam need no extra dependencies.
        _ = edge_tts
        if config.voice_id not in EDGE_VOICES.get(config.language, set()):
            raise ValueError("Choose a supported Edge voice for the selected language")
        if round(config.pace, 2) not in {0.92, 1.0, 1.08}:
            raise ValueError("Unsupported Edge speech speed")
        self._config = config

    async def synthesize(self, text: str, turn_id: str) -> AsyncIterator[AudioChunk]:
        from edge_tts import Communicate
        clean = " ".join(text.split())[:1200]
        if not clean:
            return
        task = asyncio.current_task()
        if task is not None:
            self._tasks[turn_id] = task
        decoder = TtsAudioDecoder(self._config.sample_rate)
        rate = {-8: "-8%", 0: "+0%", 8: "+8%"}[round((self._config.pace - 1) * 100)]
        emitted = False
        received = 0
        try:
            client = Communicate(clean, voice=self._config.voice_id, rate=rate,
                                 connect_timeout=6, receive_timeout=8)
            stream = client.stream().__aiter__()
            network_elapsed = 0.0
            try:
                while True:
                    # A consumer may pace playback between yields. A timeout
                    # spanning a yield would cancel that consumer during a long
                    # greeting, rather than time out the network operation.
                    remaining = EDGE_NETWORK_TIMEOUT_SECONDS - network_elapsed
                    if remaining <= 0:
                        raise TimeoutError('Edge exceeded the network timeout')
                    started = time.monotonic()
                    try:
                        event = await asyncio.wait_for(anext(stream), timeout=min(8, remaining))
                    except StopAsyncIteration:
                        break
                    finally:
                        network_elapsed += time.monotonic() - started
                    if event["type"] != "audio":
                        continue
                    received += len(event["data"])
                    if received > 2_000_000:
                        raise RuntimeError("Edge audio response exceeded the size limit")
                    pcm, sample_rate = decoder.push(event["data"], "audio/mpeg")
                    if pcm:
                        emitted = True
                        yield AudioChunk(pcm16=pcm, sample_rate=sample_rate, turn_id=turn_id)
            finally:
                await stream.aclose()
            if not emitted:
                raise RuntimeError("Edge did not return playable audio")
        finally:
            self._tasks.pop(turn_id, None)

    async def cancel(self, turn_id: str) -> None:
        task = self._tasks.get(turn_id)
        if task is not None and task is not asyncio.current_task():
            task.cancel()

    async def close(self) -> None:
        tasks = [task for task in self._tasks.values() if task is not asyncio.current_task()]
        for task in tasks:
            task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        self._tasks.clear()
