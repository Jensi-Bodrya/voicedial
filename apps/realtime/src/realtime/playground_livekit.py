"""Playground LiveKit lane: Sarvam STT/TTS plus the existing decideTurn controller."""

from __future__ import annotations

import asyncio
import json
import logging
from collections.abc import AsyncIterator
from dataclasses import dataclass
from typing import Any

from realtime.adapters.sarvam import stt_language_code, stt_mode, tts_language_code, realtime_stt_model, tts_speaker_id
from realtime.config import Settings
from realtime.control import ControlClient


PLAYGROUND_MODE = "playground"
DEFAULT_PLAYGROUND_SPEAKER = "rehan"
PLAYGROUND_TTS_PACE = 1.15
PLAYGROUND_SPEAKERS = {"rehan", "simran"}
log = logging.getLogger(__name__)


@dataclass(frozen=True)
class PlaygroundJob:
    call_id: str
    connection_token: str
    language_profile: str
    tts_provider: str = "sarvam"
    tts_speaker: str = DEFAULT_PLAYGROUND_SPEAKER
    tts_pace: float = PLAYGROUND_TTS_PACE


def parse_playground_job(raw: str | dict[str, Any] | None) -> PlaygroundJob | None:
    if raw is None or raw == "":
        return None
    if isinstance(raw, dict):
        payload = raw
    else:
        try:
            payload = json.loads(raw)
        except json.JSONDecodeError:
            return None
    if payload.get("mode") != PLAYGROUND_MODE and payload.get("voicePath") != "livekit":
        return None
    call_id = str(payload.get("callId") or "").strip()
    token = str(payload.get("connectionToken") or "").strip()
    if not call_id or not token:
        raise ValueError("Playground LiveKit jobs require callId and connectionToken")
    speaker = str(payload.get("ttsSpeaker") or payload.get("speaker") or DEFAULT_PLAYGROUND_SPEAKER).strip().lower()
    if speaker not in PLAYGROUND_SPEAKERS:
        speaker = DEFAULT_PLAYGROUND_SPEAKER
    try:
        pace = float(payload["ttsPace"]) if payload.get("ttsPace") is not None else PLAYGROUND_TTS_PACE
    except (TypeError, ValueError):
        pace = PLAYGROUND_TTS_PACE
    return PlaygroundJob(
        call_id=call_id,
        connection_token=token,
        language_profile=str(payload.get("languageProfile") or "en-IN"),
        tts_provider=str(payload.get("ttsProvider") or "sarvam"),
        tts_speaker=speaker,
        tts_pace=pace,
    )


def select_livekit_job_lane(raw_metadata: object, feature_native_sts: bool) -> str:
    """Choose playground, native S2S, or idle. Invalid playground metadata never falls through."""
    try:
        playground = parse_playground_job(raw_metadata)  # type: ignore[arg-type]
    except ValueError:
        return "invalid"
    if playground is not None:
        return "playground"
    if feature_native_sts:
        return "native"
    return "idle"


def playground_livekit_gaps(settings: Settings) -> list[str]:
    missing: list[str] = []
    if not settings.sarvam_api_key.strip():
        missing.append("SARVAM_API_KEY")
    if settings.tts_provider not in {"", "sarvam", "voicestudio"}:
        missing.append("TTS_PROVIDER")
    return missing


def playground_turn_handling() -> dict[str, Any]:
    """Full-duplex room: STT ends a user turn, VAD barge-in can cut the agent."""
    return {
        "turn_detection": "stt",
        "endpointing": {"min_delay": 0},
        "preemptive_generation": {"enabled": False},
        "interruption": {
            "enabled": True,
            "mode": "vad",
            "min_duration": 0.15,
            "min_words": 0,
            "resume_false_interruption": False,
        },
    }


def speech_finished_event(interrupted: bool) -> dict[str, str]:
    return {"event": "audio-cancel" if interrupted else "audio-end"}


def classify_decide_stream_event(event: dict[str, Any]) -> tuple[str, Any]:
    name = str(event.get("event") or "")
    if name == "speech_delta":
        return "delta", str(event.get("text") or "")
    if name == "final":
        result = event.get("result")
        return "final", result if isinstance(result, dict) else None
    if name in {"reset", "error"}:
        raise RuntimeError(str(event.get("message") or event.get("reason") or "streamed decision failed"))
    return "other", None


def fallback_speech_text(result: dict[str, Any] | None) -> str:
    if not result:
        return ""
    return str((result.get("decision") or {}).get("speech_text") or "").strip()


def extract_user_turn_text(message: Any) -> str:
    if message is None:
        return ""
    for attr in ("text_content", "raw_text_content", "text", "transcript"):
        value = getattr(message, attr, None)
        if isinstance(value, str) and value.strip():
            return value.strip()
    content = getattr(message, "content", None)
    if isinstance(content, str) and content.strip():
        return content.strip()
    if isinstance(content, list):
        parts = [part.strip() for part in content if isinstance(part, str) and part.strip()]
        if parts:
            return "\n".join(parts)
    if isinstance(message, dict):
        return extract_user_turn_text(type("Msg", (), message)())
    return ""


def playground_sarvam_model_options(
    settings: Settings,
    language_profile: str,
    speaker: str | None = None,
    pace: float | None = None,
) -> dict[str, Any]:
    voice = tts_speaker_id(settings.sarvam_tts_model, speaker or DEFAULT_PLAYGROUND_SPEAKER, language_profile)
    return {
        "stt": {
            "model": realtime_stt_model(settings.sarvam_stt_model),
            "language": stt_language_code(language_profile),
            "stream_type": "fast",
            "mode": stt_mode(language_profile),
            "endpointing": "vad",
            "vad_sot_threshold": settings.sarvam_vad_threshold,
            "vad_min_speech_ms": settings.sarvam_vad_min_speech_ms,
            "vad_min_silence_ms": settings.sarvam_vad_silence_ms,
        },
        "tts": {
            "target_language_code": tts_language_code(language_profile),
            "model": settings.sarvam_tts_model,
            "speaker": voice,
            "speech_sample_rate": 16000,
            "pace": PLAYGROUND_TTS_PACE if pace is None else pace,
        },
    }


def create_playground_sarvam_models(
    settings: Settings,
    language_profile: str,
    speaker: str = DEFAULT_PLAYGROUND_SPEAKER,
    pace: float = PLAYGROUND_TTS_PACE,
):
    from livekit.plugins import sarvam

    options = playground_sarvam_model_options(settings, language_profile, speaker=speaker, pace=pace)
    stt = sarvam.STTRealtime(**options["stt"])
    tts = sarvam.TTS(**options["tts"])
    return stt, tts


async def publish_playground_event(room: Any, payload: dict[str, Any]) -> None:
    participant = getattr(room, "local_participant", None)
    publish = getattr(participant, "publish_data", None)
    if participant is None or publish is None:
        log.warning("skipping playground event before the job room is connected: %s", payload.get("event"))
        return
    try:
        await publish(json.dumps(payload).encode("utf-8"), reliable=True)
    except Exception:
        log.warning("failed to publish playground event %s", payload.get("event"), exc_info=True)


async def close_playground_session(control: ControlClient, call_id: str, detail: dict[str, Any] | None = None) -> None:
    await control.persist_trace(call_id, "livekit", "session_ended", detail or {})
    try:
        await control.mark_ended(call_id)
    except Exception:
        log.warning("failed to mark playground LiveKit session ended", exc_info=True)
        await control.persist_trace(call_id, "livekit", "mark_ended_failed", {})


async def watch_playground_speech(room: Any, handle: Any) -> None:
    try:
        if hasattr(handle, "wait_for_playout"):
            await handle.wait_for_playout()
        elif hasattr(handle, "__await__"):
            await handle
    except Exception:
        log.warning("playground speech watch failed", exc_info=True)
    interrupted = bool(getattr(handle, "interrupted", False))
    await publish_playground_event(room, speech_finished_event(interrupted))
    await publish_playground_event(room, {"event": "listening"})


async def iter_controller_speech(
    control: ControlClient,
    call_id: str,
    caller_text: str,
    state: dict[str, Any] | None,
    language_profile: str,
    on_final=None,
) -> AsyncIterator[str]:
    yielded = False
    async for event in control.decide_stream(call_id, caller_text, state, language_profile):
        kind, payload = classify_decide_stream_event(event)
        if kind == "delta" and payload:
            yielded = True
            yield str(payload)
        elif kind == "final":
            result = payload if isinstance(payload, dict) else None
            if on_final is not None:
                maybe = on_final(result)
                if asyncio.iscoroutine(maybe):
                    await maybe
            if not yielded:
                speech = fallback_speech_text(result)
                if speech:
                    yield speech


def build_playground_agent(settings: Settings, job: PlaygroundJob, room: Any):
    from livekit.agents import Agent

    control = ControlClient(settings)
    state: dict[str, Any] | None = None

    class PlaygroundPolicyAgent(Agent):
        def __init__(self) -> None:
            super().__init__(
                instructions=(
                    "Speak only the controller's speech_text. Do not invent campaign facts, "
                    "prices, or legal wording. Disclose that you are an AI assistant on the first turn."
                )
            )
            self._speech_watches: list[asyncio.Task[None]] = []

        def _watch_speech(self, handle: Any) -> None:
            task = asyncio.create_task(watch_playground_speech(room, handle), name="playground_speech_watch")
            self._speech_watches.append(task)
            task.add_done_callback(
                lambda done: self._speech_watches.remove(done) if done in self._speech_watches else None
            )

        async def on_enter(self) -> None:
            await self._speak_decision(None)

        async def on_user_turn_completed(self, _turn_ctx: Any, new_message: Any) -> None:
            text = extract_user_turn_text(new_message)
            if not text:
                await publish_playground_event(room, {"event": "listening"})
                return
            await self._speak_decision(text)

        async def on_user_turn_exceeded(self, ev: Any) -> None:
            text = extract_user_turn_text(ev) or str(getattr(ev, "transcript", "") or "").strip()
            if text:
                await self._speak_decision(text)
                return
            await publish_playground_event(room, {"event": "listening"})

        async def _speak_decision(self, caller_text: str | None) -> None:
            nonlocal state
            try:
                await publish_playground_event(room, {"event": "thinking"})
                if caller_text:
                    await publish_playground_event(
                        room,
                        {"event": "transcript", "speaker": "caller", "text": caller_text},
                    )
                    await self._speak_streamed(caller_text)
                    return
                decided = await control.decide(job.call_id, caller_text, state, job.language_profile)
                await self._start_speech(decided)
            except Exception as exc:
                log.exception("playground LiveKit turn failed")
                await control.persist_trace(
                    job.call_id,
                    "livekit",
                    "turn_failed",
                    {"message": str(exc)[:180], "hasCallerText": bool(caller_text)},
                )
                if caller_text is None:
                    await publish_playground_event(
                        room,
                        {
                            "event": "error",
                            "message": "The voice worker could not start the greeting. Use Cascaded, or retry after the worker redeploys.",
                        },
                    )
                    return
                await publish_playground_event(room, {"event": "listening"})

        async def _speak_streamed(self, caller_text: str) -> None:
            nonlocal state

            async def on_final(result: dict[str, Any] | None) -> None:
                nonlocal state
                if not result:
                    return
                state = result.get("state")
                decision = result.get("decision") or {}
                speech = str(decision.get("speech_text") or "").strip()
                if speech:
                    await publish_playground_event(
                        room,
                        {
                            "event": "transcript",
                            "speaker": "agent",
                            "text": speech,
                            "action": decision.get("action"),
                        },
                    )

            await publish_playground_event(room, {"event": "audio-start"})
            handle = self.session.say(
                iter_controller_speech(
                    control,
                    job.call_id,
                    caller_text,
                    state,
                    job.language_profile,
                    on_final,
                ),
                allow_interruptions=True,
            )
            self._watch_speech(handle)

        async def _start_speech(self, decided: dict[str, Any]) -> None:
            nonlocal state
            state = decided.get("state")
            decision = decided.get("decision") or {}
            speech = str(decision.get("speech_text") or "").strip()
            if not speech:
                await publish_playground_event(room, {"event": "listening"})
                return
            await publish_playground_event(
                room,
                {"event": "transcript", "speaker": "agent", "text": speech, "action": decision.get("action")},
            )
            await publish_playground_event(room, {"event": "audio-start"})
            handle = self.session.say(speech, allow_interruptions=True)
            self._watch_speech(handle)

    return PlaygroundPolicyAgent()


async def connect_playground_room(ctx: Any) -> None:
    connect = getattr(ctx, "connect", None)
    if connect is None:
        raise RuntimeError("Playground LiveKit jobs require JobContext.connect")
    await connect()


async def run_playground_session_lifecycle(
    ctx: Any,
    settings: Settings,
    job: PlaygroundJob,
    start_session,
) -> None:
    missing = playground_livekit_gaps(settings)
    if missing:
        raise RuntimeError("Playground LiveKit lane is missing: " + ", ".join(missing))
    if job.tts_provider != "sarvam":
        raise RuntimeError("Playground LiveKit lane keeps Sarvam as the TTS model")

    control = ControlClient(settings)
    try:
        await connect_playground_room(ctx)
        await control.persist_trace(
            job.call_id,
            "livekit",
            "session_started",
            {"languageProfile": job.language_profile, "ttsProvider": job.tts_provider},
        )
        await publish_playground_event(ctx.room, {"event": "session", "state": "connected"})
        await start_session()
    except Exception as exc:
        log.exception("playground LiveKit session failed")
        await control.persist_trace(
            job.call_id,
            "livekit",
            "session_failed",
            {"message": str(exc)[:180]},
        )
        try:
            await publish_playground_event(
                getattr(ctx, "room", None),
                {
                    "event": "error",
                    "message": "The LiveKit worker could not start the voice session. Use Cascaded, or retry after the worker redeploys.",
                },
            )
        except Exception:
            pass
        raise
    finally:
        await close_playground_session(control, job.call_id)


async def run_playground_livekit_session(ctx: Any, settings: Settings, job: PlaygroundJob) -> None:
    from livekit.agents import AgentSession, room_io

    async def start_session() -> None:
        stt, tts = create_playground_sarvam_models(
            settings, job.language_profile, job.tts_speaker, job.tts_pace
        )
        session = AgentSession(stt=stt, tts=tts, turn_handling=playground_turn_handling())
        await session.start(
            room=ctx.room,
            agent=build_playground_agent(settings, job, ctx.room),
            room_options=room_io.RoomOptions(),
        )

    await run_playground_session_lifecycle(ctx, settings, job, start_session)
