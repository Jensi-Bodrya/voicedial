from __future__ import annotations

import asyncio
from typing import AsyncIterator

from realtime.adapters.base import AudioChunk, STTConfig, TTSConfig, TranscriptEvent


class FakeSTT:
    def __init__(self, scripted: list[str] | None = None) -> None:
        self._scripted = scripted or ["Haan, boliye.", "Rating four de do."]
        self._q: asyncio.Queue[TranscriptEvent] = asyncio.Queue()
        self._i = 0

    async def start(self, config: STTConfig) -> None:
        self._config = config

    async def send_audio(self, pcm16_16khz: bytes) -> None:
        if self._i < len(self._scripted):
            text = self._scripted[self._i]
            self._i += 1
            await self._q.put(TranscriptEvent(text=text, is_final=True, language=self._config.language, confidence=0.9))

    async def events(self) -> AsyncIterator[TranscriptEvent]:
        while True:
            event = await self._q.get()
            yield event

    async def flush(self) -> TranscriptEvent | None:
        return None

    async def close(self) -> None:
        return None


class FakeTTS:
    def __init__(self) -> None:
        self.cancelled: set[str] = set()

    async def start(self, config: TTSConfig) -> None:
        self._config = config

    async def synthesize(self, text: str, turn_id: str) -> AsyncIterator[AudioChunk]:
        if turn_id in self.cancelled:
            return
        # 20ms of silence at 16kHz as a stand-in for generated speech
        yield AudioChunk(pcm16=b"\x00\x00" * 320, sample_rate=16000, turn_id=turn_id)

    async def cancel(self, turn_id: str) -> None:
        self.cancelled.add(turn_id)

    async def close(self) -> None:
        return None
