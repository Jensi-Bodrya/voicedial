from __future__ import annotations

import asyncio
import time
from contextlib import suppress
from typing import Any, Callable

from realtime.dialogue_state import ENDING_ACTIONS, BrowserResponse


_DRAINS: set[asyncio.Task[None]] = set()
DECIDE_DRAIN_SECONDS = 10
# How long a cut-off reply's decision may keep streaming to say whether it ended the call.
CUT_OFF_DECISION_GRACE_SECONDS = 1.5


async def _drain_stream(stream) -> None:
    """Read a decide stream to EOF so httpx returns its connection to the keep-alive pool."""
    try:
        async with asyncio.timeout(DECIDE_DRAIN_SECONDS):
            async for _ in stream:
                pass
    except BaseException:
        with suppress(BaseException):
            await stream.aclose()


def _drain_in_background(stream) -> None:
    task = asyncio.create_task(_drain_stream(stream))
    _DRAINS.add(task)
    task.add_done_callback(_DRAINS.discard)


async def _learn_decision(feeder: asyncio.Task[None], text_queue: asyncio.Queue[str | None], read, deliver) -> None:
    """Let a cut-off reply's decision finish, unheard, and pass it on."""

    async def discard_text() -> None:
        # Nothing speaks this text any more; keep the bounded queue from blocking the decision.
        while True:
            await text_queue.get()

    discarding = asyncio.create_task(discard_text())
    try:
        async with asyncio.timeout(CUT_OFF_DECISION_GRACE_SECONDS):
            await feeder
    except (TimeoutError, Exception):
        pass
    finally:
        discarding.cancel()
        if not feeder.done():
            feeder.cancel()
        await asyncio.gather(feeder, discarding, return_exceptions=True)
    decided = read()
    if decided is not None:
        deliver(decided)


def _learn_in_background(feeder, text_queue, read, deliver) -> None:
    task = asyncio.create_task(_learn_decision(feeder, text_queue, read, deliver))
    _DRAINS.add(task)
    task.add_done_callback(_DRAINS.discard)


async def _queued_text(queue: asyncio.Queue[str | None]):
    while True:
        chunk = await queue.get()
        if chunk is None:
            return
        yield chunk


async def _produce_tts_audio(
    tts,
    text_queue: asyncio.Queue[str | None],
    audio_queue: asyncio.Queue[Any],
    turn_id: str,
) -> None:
    try:
        first = await text_queue.get()
        if first is None:
            return  # A decision that says nothing (WAIT) needs no voice at all.

        async def texts():
            yield first
            async for chunk in _queued_text(text_queue):
                yield chunk

        async for chunk in tts.synthesize_stream(texts(), turn_id):
            await audio_queue.put(chunk)
    except asyncio.CancelledError:
        raise
    except Exception as exc:
        await audio_queue.put(exc)
    finally:
        if not asyncio.current_task().cancelling():
            await audio_queue.put(None)


async def stream_decision_to_tts(
    control,
    tts,
    response: BrowserResponse,
    *,
    call_id: str,
    caller_text: str | None,
    state: dict[str, Any] | None,
    language: str,
    turn_id: str,
    on_audio,
    on_language=None,
    filler: str | None = None,
    filler_after_ms: int = 0,
    detected_language: str | None = None,
    detected_confidence: float | None = None,
    system_event: str | None = None,
    on_cut_off_decision: Callable[[dict[str, Any]], None] | None = None,
) -> dict[str, Any]:
    """Speak a streamed decision as it is written, and return the decision.

    on_cut_off_decision: when the reply is cancelled before the decision arrives, the
    decision keeps streaming for a moment in the background and is handed to this, so a
    goodbye that was talked over still ends the call.
    """
    # Bound both queues so synthesis cannot run far ahead of playback.
    text_queue: asyncio.Queue[str | None] = asyncio.Queue(maxsize=32)
    audio_queue: asyncio.Queue[Any] = asyncio.Queue(maxsize=8)
    decided: dict[str, Any] | None = None
    speech_seen = asyncio.Event()

    async def speak_filler() -> None:
        # A short thinking sound when the reply is slow; it is never part of the transcript.
        await asyncio.sleep(filler_after_ms / 1000)
        if filler and not speech_seen.is_set():
            await text_queue.put(f"{filler} ")

    extras: dict[str, Any] = {}
    if detected_language:
        extras = {"detected_language": detected_language, "detected_confidence": detected_confidence}
    if system_event:
        extras["system_event"] = system_event

    async def feed_text() -> None:
        nonlocal decided
        emitted_text = False
        filler_task = asyncio.create_task(speak_filler()) if filler and filler_after_ms > 0 else None
        try:
            stream = control.decide_stream(call_id, caller_text, state, language, **extras)
            async for event in stream:
                event_name = str(event.get("event") or "")
                if event_name == "language" and on_language is not None:
                    await on_language(str(event.get("language") or language))
                elif event_name == "speech_delta":
                    delta = str(event.get("text") or "")
                    if delta:
                        speech_seen.set()
                        if filler_task is not None and not filler_task.done():
                            filler_task.cancel()
                        if response.llm_first_delta_at is None:
                            response.llm_first_delta_at = time.monotonic()
                        emitted_text = True
                        response.text += delta
                        if response.tts_started_at is None:
                            response.tts_started_at = time.monotonic()
                        await text_queue.put(delta)
                elif event_name == "final":
                    # Act on the decision now; the API may still be writing state before closing.
                    decided = event.get("result")
                    action = str(((decided or {}).get("decision") or {}).get("action") or "")
                    response.ends_call = action in ENDING_ACTIONS
                    # Breaking would close the response before EOF and discard the connection.
                    # The API ends the body right after final, so drain it in the background.
                    _drain_in_background(stream)
                    break
                elif event_name in {"reset", "error"}:
                    raise RuntimeError(
                        str(
                            event.get("message")
                            or event.get("reason")
                            or "streamed decision failed"
                        )
                    )
        finally:
            speech_seen.set()
            if filler_task is not None and not filler_task.done():
                filler_task.cancel()
                with suppress(asyncio.CancelledError):
                    await filler_task
        if decided is None:
            raise RuntimeError("streamed decision ended without a final result")
        response.llm_finished_at = time.monotonic()
        if not emitted_text:
            text = str((decided.get("decision") or {}).get("speech_text") or "")
            if text:
                response.text = text
                response.tts_started_at = time.monotonic()
                await text_queue.put(text)
        await text_queue.put(None)

    async def play_audio() -> None:
        async for chunk in _queued_audio(audio_queue):
            await on_audio(chunk)

    producer = asyncio.create_task(
        _produce_tts_audio(tts, text_queue, audio_queue, turn_id)
    )
    feeder = asyncio.create_task(feed_text())
    consumer = asyncio.create_task(play_audio())
    try:
        # Shielded so a barge-in can leave the decision running to learn what it was.
        await asyncio.gather(producer, consumer, asyncio.shield(feeder))
        assert decided is not None
        return decided
    except BaseException as exc:
        learn = on_cut_off_decision is not None and isinstance(exc, asyncio.CancelledError) and not feeder.done()
        for task in (producer, consumer) if learn else (feeder, producer, consumer):
            if not task.done():
                task.cancel()
        await asyncio.gather(producer, consumer, return_exceptions=True)
        if learn:
            _learn_in_background(feeder, text_queue, lambda: decided, on_cut_off_decision)
        else:
            await asyncio.gather(feeder, return_exceptions=True)
        raise


async def _queued_audio(queue: asyncio.Queue[Any]):
    while True:
        item = await queue.get()
        if item is None:
            return
        if isinstance(item, BaseException):
            raise item
        yield item
