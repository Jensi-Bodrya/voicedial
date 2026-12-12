"""Barge-in and dead-air helpers. VAD knobs come from Settings, not constants."""

from __future__ import annotations

from dataclasses import dataclass


@dataclass
class BargeInResult:
    stopped_playback: bool
    cancelled_tts: bool
    interrupted: bool
    onset_to_stop_ms: float


def handle_barge_in(playback_active: bool, tts_turn_id: str | None, onset_to_stop_ms: float) -> BargeInResult:
    if not playback_active:
        return BargeInResult(False, False, False, onset_to_stop_ms)
    return BargeInResult(True, bool(tts_turn_id), True, onset_to_stop_ms)


def dead_air_action(elapsed_ms: int, waiting_on_tool: bool) -> str | None:
    if elapsed_ms >= 2000 and waiting_on_tool:
        return "filler_clip"
    if elapsed_ms >= 1200:
        return "latency_warning"
    return None


FALLBACK_CLIPS = {
    "disclosure": "Hello, this is an AI assistant. This call may be recorded.",
    "one_moment": "One moment while I check.",
    "retry": "Sorry, I did not catch that. Could you repeat?",
    "provider_failure": "I am having a little trouble on my side. I will keep this brief.",
    "end_call": "Thank you for your time. Goodbye.",
    "opt_out": "Understood. I will not call you again. Goodbye.",
}
