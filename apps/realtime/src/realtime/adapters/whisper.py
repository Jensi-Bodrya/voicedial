"""CPU speech recognition with explicitly prepared, local faster-whisper models."""
from __future__ import annotations

import asyncio
import threading
from pathlib import Path
from typing import AsyncIterator

import numpy as np

from realtime.adapters.base import STTConfig, TranscriptEvent
from realtime.audio import frame_energy, resample_pcm16

_MODEL_LOAD_LOCK = threading.Lock()
_MODELS: dict[tuple[str, str, int], tuple[object, threading.Lock]] = {}


def load_model(model: str, cache_dir: str, threads: int):
    from faster_whisper import WhisperModel
    # Calls must never trigger downloads or choose a larger model automatically.
    key = (model, cache_dir, threads)
    with _MODEL_LOAD_LOCK:
        if key not in _MODELS:
            prepared = Path(cache_dir) / model if cache_dir else None
            source = str(prepared) if prepared is not None and (prepared / "model.bin").is_file() else model
            engine = WhisperModel(source, device="cpu", compute_type="int8", cpu_threads=threads,
                                  download_root=cache_dir or None, local_files_only=True)
            _MODELS[key] = engine, threading.Lock()
        return _MODELS[key]


def warm_models(settings) -> None:
    for model in dict.fromkeys([settings.whisper_model, settings.whisper_model_multi]):
        load_model(model, settings.whisper_cache_dir, settings.whisper_threads)


class WhisperSTT:
    provider_name = "whisper"
    realtime_streaming = False
    server_endpointing = False

    def __init__(self, model="base", multilingual_model="small", cache_dir="", threads=2):
        self.model = model
        self.multilingual_model = multilingual_model
        self.cache_dir = cache_dir
        self.threads = threads
        self.audio_duration_s = 0.0
        self._config = STTConfig()
        self._buffer = bytearray()
        self._engine = None
        self._lock = None
        self._closed = False

    async def start(self, config: STTConfig) -> None:
        self._config = config
        selected = self.model if config.language.startswith("en") else self.multilingual_model
        try:
            self._engine, self._lock = await asyncio.to_thread(load_model, selected, self.cache_dir, self.threads)
        except (ImportError, OSError, RuntimeError, ValueError) as exc:
            raise RuntimeError("Free speech is not prepared. Install the free-speech extra and prepare the Whisper models.") from exc

    async def transcribe_utterance(self, pcm: bytes, sample_rate=16000) -> TranscriptEvent:
        pcm = resample_pcm16(pcm, sample_rate, 16000)
        duration = len(pcm) / 32000
        self.audio_duration_s += duration
        if duration < 0.16 or frame_energy(pcm) < 0.003:
            return TranscriptEvent(text="", is_final=True, language=self._config.language)
        if len(pcm) > 30 * 32000:
            raise ValueError("Whisper utterance exceeds 30 seconds")
        if self._engine is None or self._closed:
            raise RuntimeError("Whisper has not been started")
        samples = np.frombuffer(pcm, dtype="<i2").astype(np.float32) / 32768.0
        language = {"en-IN": "en", "hi-IN": "hi", "hinglish-IN": None, "gu-IN": "gu"}.get(self._config.language)

        def decode():
            with self._lock:
                segments, info = self._engine.transcribe(
                    samples, language=language, beam_size=1, temperature=0,
                    without_timestamps=True, vad_filter=True, condition_on_previous_text=False,
                    initial_prompt=self._config.prompt[:500] or None,
                )
                # Silence must not become invented caller evidence. Real short replies remain valid.
                text = " ".join(segment.text.strip() for segment in segments
                                if segment.no_speech_prob < 0.6 and segment.avg_logprob >= -1.0).strip()
                return text, info.language
        text, detected = await asyncio.to_thread(decode)
        if self._closed:
            text = ""
        return TranscriptEvent(text=text, is_final=True, language=detected)

    async def send_audio(self, pcm: bytes) -> None:
        if len(self._buffer) + len(pcm) > 30 * 32000:
            raise ValueError("Whisper audio buffer is full")
        self._buffer.extend(pcm)

    async def update_prompt(self, prompt: str) -> None:
        self._config.prompt = prompt[:500]

    async def flush(self):
        pcm = bytes(self._buffer)
        self._buffer.clear()
        return await self.transcribe_utterance(pcm)

    async def events(self) -> AsyncIterator[TranscriptEvent]:
        if self._buffer:
            yield await self.flush()

    async def close(self) -> None:
        self._closed = True
        self._buffer.clear()
