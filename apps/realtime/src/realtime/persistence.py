from __future__ import annotations

from typing import Any

from realtime.dialogue_state import BrowserResponse


def response_latency(response: BrowserResponse) -> dict[str, int]:
    values: dict[str, int] = {}

    def elapsed(name: str, start: float | None, end: float | None) -> None:
        if start is not None and end is not None:
            values[name] = max(0, round((end - start) * 1000))

    elapsed("stt_final_ms", response.stt_started_at, response.stt_finished_at)
    elapsed("llm_total_ms", response.llm_started_at, response.llm_finished_at)
    elapsed("llm_first_delta_ms", response.llm_started_at, response.llm_first_delta_at)
    elapsed("eos_to_audio_ms", response.speech_ended_at, response.first_audio_sent_at)
    elapsed("barge_in_stop_ms", response.barge_in_onset_at, response.playback_stopped_at)
    if response.tts_first_audio_ms is not None:
        values["tts_first_audio_ms"] = max(0, round(response.tts_first_audio_ms))
    return values


async def persist_session_usage(
    control,
    stt,
    *,
    organisation_id: str,
    call_id: str,
    tts_provider: str,
    tts_characters: int,
) -> None:
    stt_seconds = max(0.0, float(getattr(stt, "audio_duration_s", 0.0) or 0.0))
    lines: list[dict[str, Any]] = []
    if stt_seconds:
        lines.append({"category": "stt_seconds", "quantity": stt_seconds, "provider": getattr(stt, 'provider_name', 'sarvam')})
    if tts_characters:
        lines.append(
            {
                "category": "tts_characters",
                "quantity": tts_characters,
                "provider": tts_provider,
            }
        )
    persist_usage = getattr(control, "persist_usage", None)
    if persist_usage is not None:
        await persist_usage(organisation_id, call_id, lines)
    await control.persist_trace(
        call_id,
        "runtime",
        "session_usage",
        {
            "sttAudioSeconds": stt_seconds,
            "ttsCharacters": tts_characters,
            "sttProvider": getattr(stt, 'provider_name', 'sarvam'),
            "ttsProvider": tts_provider,
        },
        organisation_id,
    )


def tts_provider_name(tts) -> str:
    return getattr(tts, "provider_name", None) or "sarvam"
