from __future__ import annotations

import asyncio
import logging
from contextlib import suppress
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any, AsyncIterator

from realtime.adapters.base import AudioChunk, TTSConfig
from realtime.config import Settings
from realtime.dialogue_state import decide_extras
from realtime.free_speech import session_speech, settings_for_session

log = logging.getLogger("realtime.runtime")


def session_tts_voice(raw_config: dict[str, Any] | None, settings: Settings) -> tuple[str, float]:
    config = raw_config or {}
    speech = config.get('speech') or {}
    if speech.get('voice') and (speech.get('stack') in {'whisper_edge', 'azure'} or '_' in str(speech['voice'])):
        return str(speech['voice']), float(speech.get('pace', 1))
    speaker = str(config.get("ttsSpeaker") or (settings.azure_tts_voice if settings.tts_provider == "azure" else settings.sarvam_tts_speaker) or "rehan").strip() or "rehan"
    try:
        pace = float(config["ttsPace"]) if config.get("ttsPace") is not None else 1.0
    except (TypeError, ValueError):
        pace = 1.0
    return speaker, pace


def telephony_voice(settings: Settings, meta: dict[str, Any]) -> tuple[str, str, float]:
    raw_config = ((meta.get("session") or {}).get("rawConfigJson") or {}).copy()
    speech = session_speech(settings, meta)
    if speech:
        raw_config["speech"] = speech
        raw_config["languageProfile"] = speech.get("language", raw_config.get("languageProfile", "en-IN"))
    speaker, pace = session_tts_voice(raw_config, settings)
    return raw_config.get("languageProfile") or "en-IN", speaker, pace


# How long a greeting waits for an answer, how long answering waits for one still being made,
# and how many can be held at once. A miss falls back to generating the greeting live.
PREPARED_GREETING_TTL_SECONDS = 180
PREPARED_GREETING_WAIT_SECONDS = 1.5
MAX_PREPARED_GREETINGS = 500


@dataclass
class PreparedGreeting:
    meta: dict[str, Any]
    decided: dict[str, Any]
    chunks: list[AudioChunk]


_prepared_greetings: dict[str, asyncio.Task[PreparedGreeting | None]] = {}


async def build_prepared_greeting(
    token: str, settings: Settings, control_factory, tts_factory
) -> PreparedGreeting | None:
    control = control_factory(settings)
    tts = None
    try:
        meta = await control.session_by_token(token)
        session_settings = settings_for_session(settings, meta)
        session_settings.assert_live()
        language, speaker, pace = telephony_voice(session_settings, meta)
        call_id = (meta.get("call") or {}).get("id") or token
        decided = await control.decide(call_id, None, None, language, **decide_extras(meta, None))
        text = str((decided.get("decision") or {}).get("speech_text") or "").strip()
        if not text:
            return None
        tts = tts_factory(session_settings)
        await tts.start(TTSConfig(language=language, voice_id=speaker, sample_rate=8000, pace=pace))
        chunks = [chunk async for chunk in tts.synthesize(text, "turn_1")]
        return PreparedGreeting(meta=meta, decided=decided, chunks=chunks) if chunks else None
    except Exception:
        log.exception("greeting could not be prepared; it will be generated on answer")
        return None
    finally:
        if tts is not None:
            with suppress(Exception):
                await tts.close()
        close_control = getattr(control, "aclose", None)
        if close_control is not None:
            with suppress(Exception):
                await close_control()


def prepare_greeting(token: str, settings: Settings, control_factory, tts_factory) -> bool:
    """Make the opening line while the phone rings, so it can play the moment someone answers."""
    if token in _prepared_greetings or len(_prepared_greetings) >= MAX_PREPARED_GREETINGS:
        return False
    task = asyncio.create_task(build_prepared_greeting(token, settings, control_factory, tts_factory))
    _prepared_greetings[token] = task

    def expire() -> None:
        if _prepared_greetings.get(token) is task:
            del _prepared_greetings[token]
            task.cancel()

    asyncio.get_running_loop().call_later(PREPARED_GREETING_TTL_SECONDS, expire)
    return True


async def claim_prepared_greeting(token: str) -> PreparedGreeting | None:
    task = _prepared_greetings.pop(token, None)
    if task is None:
        return None
    try:
        prepared = await asyncio.wait_for(asyncio.shield(task), PREPARED_GREETING_WAIT_SECONDS)
    except (asyncio.TimeoutError, asyncio.CancelledError):
        task.cancel()
        return None
    if prepared is not None and prepared.decided.get("state"):
        # The call's clock starts when it is answered, not when the greeting was made.
        prepared.decided["state"]["startedAt"] = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
    return prepared


async def replay_chunks(chunks: list[AudioChunk]) -> AsyncIterator[AudioChunk]:
    for chunk in chunks:
        yield chunk
