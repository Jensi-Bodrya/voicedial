from __future__ import annotations

from dataclasses import dataclass, field
from typing import AsyncIterator, Literal, Protocol


@dataclass
class TranscriptEvent:
    text: str
    is_final: bool
    language: str | None = None
    confidence: float | None = None
    request_id: str | None = None


@dataclass
class SpeechActivityEvent:
    kind: Literal["speech_start", "speech_end", "partial", "final"]
    utterance_idx: int
    text: str = ""
    language: str | None = None
    confidence: float | None = None


@dataclass
class AudioChunk:
    pcm16: bytes
    sample_rate: int = 16000
    turn_id: str = ""


@dataclass
class STTConfig:
    language: str = "en-IN"
    sample_rate: int = 16000
    model: str = "saaras:v4"
    prompt: str = ""
    endpointing: Literal["vad", "manual"] = "vad"
    vad_threshold: float = 0.3
    silence_duration_ms: int = 450
    min_speech_duration_ms: int = 160


@dataclass
class TTSConfig:
    language: str = "en-IN"
    voice_id: str = "default"
    model: str = "bulbul:v4-flash"
    sample_rate: int = 8000
    pace: float = 1.0


class StreamingSTT(Protocol):
    async def start(self, config: STTConfig) -> None: ...
    async def send_audio(self, pcm16_16khz: bytes) -> None: ...
    def events(self) -> AsyncIterator[TranscriptEvent]: ...
    def activity_events(self) -> AsyncIterator[SpeechActivityEvent]: ...
    async def utterance_result(self, utterance_idx: int) -> TranscriptEvent: ...
    async def update_prompt(self, prompt: str) -> None: ...
    async def flush(self) -> TranscriptEvent | None: ...
    async def close(self) -> None: ...


class StreamingTTS(Protocol):
    async def start(self, config: TTSConfig) -> None: ...
    def synthesize(self, text: str, turn_id: str) -> AsyncIterator[AudioChunk]: ...
    async def cancel(self, turn_id: str) -> None: ...
    async def close(self) -> None: ...
