from __future__ import annotations

import asyncio
from dataclasses import dataclass, field
from typing import Any

from realtime.adapters.base import TranscriptEvent

# Decisions whose reply is the last thing the agent says before hanging up.
ENDING_ACTIONS = frozenset({"END_CALL", "OPT_OUT"})


@dataclass
class BrowserResponse:
    source_pcm: bytes | None
    state_before: dict[str, Any] | None
    commit_not_before: float | None = None
    task: asyncio.Task[None] | None = None
    transcript_tasks: list[asyncio.Task[TranscriptEvent | None]] = field(default_factory=list)
    transcripts_deferred: bool = False
    playback_finished: asyncio.Event = field(default_factory=asyncio.Event)
    phase: str = "thinking"
    turn_id: str | None = None
    text: str = ""
    caller_event: TranscriptEvent | None = None
    turns: list[dict[str, Any]] = field(default_factory=list)
    cancelled: bool = False
    committed: bool = False
    audio_active: bool = False
    audio_started: bool = False
    interrupted: bool = False
    deferred: bool = False
    persistence_started: bool = False
    tts_started_at: float | None = None
    tts_first_audio_ms: float | None = None
    tts_failed: bool = False
    audio_frames: int = 0
    speech_ended_at: float | None = None
    stt_started_at: float | None = None
    stt_finished_at: float | None = None
    llm_started_at: float | None = None
    llm_first_delta_at: float | None = None
    llm_finished_at: float | None = None
    first_audio_sent_at: float | None = None
    barge_in_onset_at: float | None = None
    playback_stopped_at: float | None = None
    # When the next 20 ms frame is due, for transports that pace audio themselves.
    next_frame_at: float | None = None
    streaming: bool = False
    streaming_finalized: bool = False
    system_event: str | None = None
    # The call's first line: a "hello" over it is a go-ahead, and it is never dropped unheard.
    opening: bool = False
    # The decision ends the call (END_CALL or OPT_OUT). Its goodbye plays to the end and the
    # call hangs up: a phone menu or hold message talking over it must not keep the call open.
    ends_call: bool = False
    # Set when a phone reply is cut off: the part of response.text the caller can have heard.
    heard_text: str | None = None
    # The caller spoke but no words were recognised.
    unclear: bool = False
    # The partial transcript a speculative reply was started on, before the final arrived.
    speculative_text: str | None = None
    # Set once the final transcript matches speculative_text; no audio plays before that.
    confirmed: asyncio.Event = field(default_factory=asyncio.Event)


# Matches the API's MAX_KEPT_TURNS; a shorter cut drops history and breaks the prompt cache.
MAX_KEPT_TURNS = 80


def provisional_stream_state(
    before: dict[str, Any] | None, caller_text: str | None, agent_text: str, turn_id: str
) -> dict[str, Any]:
    """State while a streamed reply plays. A turn the runtime started itself has no caller line."""
    current = dict(before or {})
    caller = (
        [{"id": f"{turn_id}_caller", "speaker": "caller", "text": caller_text, "interrupted": False}]
        if caller_text is not None
        else []
    )
    current["recentTurns"] = [
        *(current.get("recentTurns") or []),
        *caller,
        {"id": turn_id, "speaker": "agent", "text": agent_text, "interrupted": False},
    ][-MAX_KEPT_TURNS:]
    current["turnCount"] = int(current.get("turnCount") or 0) + len(caller) + 1
    return current


def build_stt_prompt(
    meta: dict[str, Any],
    state: dict[str, Any] | None,
    max_chars: int = 500,
) -> str:
    """Build short, dynamic terminology hints without leaking full transcripts."""
    terms: list[str] = []
    goal = meta.get("goal") or {}
    for field in goal.get("fields") or []:
        label = str(field.get("label") or "").strip()
        if label:
            terms.append(label)
    if state:
        for turn in reversed(state.get("recentTurns") or []):
            if turn.get("speaker") == "agent" and str(turn.get("text") or "").strip():
                terms.append(str(turn["text"]).strip())
                break
        current_field = str(state.get("currentFieldId") or "").strip()
        if current_field:
            terms.append(current_field.replace("_", " "))
    prompt = "; ".join(dict.fromkeys(terms))
    return prompt[:max_chars]


def mark_last_agent_interrupted(current: dict[str, Any] | None) -> dict[str, Any] | None:
    if not current:
        return current
    recent = [dict(turn) for turn in current.get("recentTurns") or []]
    interrupted_id: str | None = None
    for turn in reversed(recent):
        if turn.get("speaker") == "agent":
            turn["interrupted"] = True
            interrupted_id = str(turn.get("id") or "")
            break
    if not interrupted_id:
        return current
    interrupted = list(current.get("interruptedTurnIds") or [])
    if interrupted_id not in interrupted:
        interrupted.append(interrupted_id)
    return {**current, "recentTurns": recent, "interruptedTurnIds": interrupted}


# Audio handed to the phone network takes about this long to reach the caller's ear.
PHONE_PLAYBACK_LEAD_SECONDS = 0.3
# No voice says more than this many characters a second; caps a guess made from streamed
# text that is still ahead of its audio.
MAX_SPOKEN_CHARS_PER_SECOND = 16


def phone_heard_text(response: "BrowserResponse", now: float) -> str:
    """What the caller can have heard of a reply the phone network was still playing.

    Phone audio is sent ahead and queued, so a sent frame is not a heard one: the part
    heard is the share of the queued audio that had time to play, cut back to a whole word.
    """
    if response.first_audio_sent_at is None or response.audio_frames <= 0:
        return ""
    queued = response.audio_frames * 0.02
    played = min(queued, max(0.0, now - response.first_audio_sent_at - PHONE_PLAYBACK_LEAD_SECONDS))
    text = response.text.strip()
    if played >= queued:
        return text
    cut = min(int(len(text) * played / queued), int(played * MAX_SPOKEN_CHARS_PER_SECOND))
    if cut <= 0:
        return ""
    head = text[:cut]
    if not text[cut].isspace():
        head = head.rsplit(None, 1)[0] if len(head.split()) > 1 else ""
    return head.strip()


def keep_heard_agent_text(current: dict[str, Any] | None, heard: str) -> dict[str, Any] | None:
    """Leave only what the caller heard of the agent's last turn; drop the turn if nothing was.

    The model reads its history as what was said: a cut-off opening left in whole makes it
    apologise for interrupting, say "as I was saying", or skip saying who is calling.
    """
    if not current:
        return current
    recent = [dict(turn) for turn in current.get("recentTurns") or []]
    for index in range(len(recent) - 1, -1, -1):
        turn = recent[index]
        if turn.get("speaker") != "agent":
            continue
        if heard:
            turn["text"] = heard
            return {**current, "recentTurns": recent}
        dropped = str(turn.get("id") or "")
        del recent[index]
        interrupted = [turn_id for turn_id in current.get("interruptedTurnIds") or [] if turn_id != dropped]
        return {**current, "recentTurns": recent, "interruptedTurnIds": interrupted}
    return current


# A late or lost "played" report must not keep the caller's next words waiting.
PLAYBACK_MARK_MARGIN_SECONDS = 2.0


def playback_wait_seconds(response: "BrowserResponse", now: float) -> float:
    """How long to wait for the phone network to report the audio played, before assuming it did."""
    if response.first_audio_sent_at is None:
        return PLAYBACK_MARK_MARGIN_SECONDS
    remaining = response.first_audio_sent_at + response.audio_frames * 0.02 - now
    return max(0.0, remaining) + PLAYBACK_MARK_MARGIN_SECONDS


# Short thinking sounds for v2 agents when a reply is slow to start; alternated per turn.
FILLERS: dict[str, tuple[str, ...]] = {
    "en-IN": ("Hmm,", "Mm,"),
    "hi-IN": ("हम्म,", "जी,"),
    "hinglish-IN": ("हम्म,", "जी,"),
    "gu-IN": ("હમ્મ,", "હા,"),
}


def agent_spec(meta: dict[str, Any]) -> dict[str, Any] | None:
    spec = (meta.get("goal") or {}).get("agent_spec")
    return spec if isinstance(spec, dict) else None


def stt_profile(meta: dict[str, Any], language: str) -> str:
    """Multilingual v2 agents listen with language detection so the caller can switch."""
    spec = agent_spec(meta)
    allowed = set(((spec or {}).get("languages") or {}).get("allowed") or [])
    if len(allowed | {language}) <= 1:
        return language
    if allowed & {"hi-IN", "hinglish-IN"}:
        return "hinglish-IN"
    return "unknown"


def filler_for(meta: dict[str, Any], language: str, seq: int) -> str | None:
    if agent_spec(meta) is None:
        return None
    options = FILLERS.get(language) or FILLERS["en-IN"]
    return options[seq % len(options)]


def decide_extras(
    meta: dict[str, Any],
    caller_event: TranscriptEvent | None,
    system_event: str | None = None,
) -> dict[str, Any]:
    """v2-only decide arguments; legacy agents keep the original request shape."""
    if agent_spec(meta) is None:
        return {}
    extras: dict[str, Any] = {}
    if system_event:
        extras["system_event"] = system_event
    if caller_event is not None and caller_event.language:
        extras["detected_language"] = caller_event.language
        extras["detected_confidence"] = caller_event.confidence
    return extras


def silence_due(state: dict[str, Any] | None, idle_since: float, now: float, after_seconds: float) -> bool:
    return bool(
        after_seconds > 0
        and state
        and state.get("policyState") == "ACTIVE"
        and now - idle_since >= after_seconds
    )
