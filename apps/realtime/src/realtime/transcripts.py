from __future__ import annotations

import asyncio
import re

from realtime.adapters.base import TranscriptEvent


async def transcribe_utterance(stt, pcm: bytes, sample_rate: int = 16000):
    try:
        transcribe = getattr(stt, "transcribe_utterance", None)
        if transcribe is not None:
            return await transcribe(pcm, sample_rate)
        await stt.send_audio(pcm)
        flushed = await stt.flush()
        if flushed is not None:
            return flushed
        return await anext(stt.events())
    except Exception:
        return TranscriptEvent(text="", is_final=True)


def _retrieve(task: asyncio.Task) -> None:
    if not task.cancelled():
        task.exception()


async def _held_result(task: asyncio.Task[TranscriptEvent | None], timeout: float | None):
    if timeout is None:
        return await asyncio.shield(task)
    try:
        return await asyncio.wait_for(asyncio.shield(task), timeout)
    except asyncio.TimeoutError:
        # Its final may still come; it just no longer holds up this turn.
        task.add_done_callback(_retrieve)
        raise


async def combine_transcript_tasks(
    tasks: list[asyncio.Task[TranscriptEvent | None]],
    fallback_language: str,
    timeout: float | None = None,
) -> TranscriptEvent:
    """Join the finals of a turn's utterances. With a timeout, each one gets that long on its
    own: a segment whose final never comes is dropped instead of stalling the turn."""
    results = await asyncio.gather(
        *(_held_result(task, timeout) for task in tasks),
        return_exceptions=True,
    )
    events = [result for result in results if isinstance(result, TranscriptEvent) and result.text.strip()]
    if not events:
        return TranscriptEvent(text="", is_final=True, language=fallback_language)
    return TranscriptEvent(
        text=" ".join(event.text.strip() for event in events),
        is_final=True,
        language=events[-1].language or fallback_language,
        confidence=min(
            (event.confidence for event in events if event.confidence is not None),
            default=None,
        ),
        request_id=",".join(event.request_id for event in events if event.request_id) or None,
    )


async def seal_streaming_utterance(stt) -> asyncio.Task[TranscriptEvent | None] | None:
    """Order the speech-end signal before any following utterance audio."""
    seal = getattr(stt, "seal_utterance", None)
    if seal is not None:
        return await seal()
    return asyncio.create_task(stt.finish_utterance())


def normalized_words(text: str) -> list[str]:
    """Words as spoken: case, punctuation and spacing don't count."""
    return re.sub(r"[^\w\s]", " ", text.lower()).split()


def same_words(final: str, guess: str) -> bool:
    """Whether a final transcript says what the partial a reply was started on said."""
    words = normalized_words(final)
    return bool(words) and words == normalized_words(guess)
