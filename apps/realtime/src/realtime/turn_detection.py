from __future__ import annotations

import asyncio
import logging
import re
from functools import lru_cache
from typing import TYPE_CHECKING, Callable

from realtime.adapters.base import TranscriptEvent
from realtime.audio import frame_energy
from realtime.config import Settings

if TYPE_CHECKING:
    from realtime.dialogue_state import BrowserResponse

log = logging.getLogger("realtime.runtime")


class EnergyVad:
    def __init__(
        self,
        start_th: float,
        stop_th: float,
        min_speech_ms: int,
        end_silence_ms: int,
        *,
        short_utterance_ms: int = 0,
        short_utterance_end_silence_ms: int | None = None,
    ) -> None:
        self.start_th = start_th
        self.stop_th = stop_th
        self.min_speech = min_speech_ms
        self.end_silence = end_silence_ms
        self.short_utterance_ms = short_utterance_ms
        self.short_utterance_end_silence_ms = max(
            end_silence_ms,
            short_utterance_end_silence_ms or end_silence_ms,
        )
        self.speech_ms = 0
        self.speech_run_ms = 0
        self.silence_ms = 0
        self.in_speech = False

    @property
    def endpoint_silence_ms(self) -> int:
        if self.short_utterance_ms and self.speech_ms < self.short_utterance_ms:
            return self.short_utterance_end_silence_ms
        return self.end_silence

    def push(self, pcm: bytes, frame_ms: int = 20, *, speech_detected: bool | None = None) -> str:
        energy = frame_energy(pcm) if speech_detected is None else float(speech_detected)
        if energy >= self.start_th:
            self.speech_run_ms += frame_ms
            self.speech_ms += frame_ms
            self.silence_ms = 0
            if not self.in_speech and self.speech_ms >= self.min_speech:
                self.in_speech = True
                return "start"
        elif energy <= self.stop_th:
            self.speech_run_ms = 0
            if self.in_speech:
                self.silence_ms += frame_ms
                if self.silence_ms >= self.endpoint_silence_ms:
                    self.in_speech = False
                    self.speech_ms = 0
                    self.speech_run_ms = 0
                    self.silence_ms = 0
                    return "end"
            else:
                self.speech_ms = 0
        else:
            self.speech_run_ms = 0
        return "continue"

    def reset(self) -> None:
        self.speech_ms = 0
        self.speech_run_ms = 0
        self.silence_ms = 0
        self.in_speech = False


def _backchannel_tokens(text: str) -> list[str]:
    # Stretched sounds fold together ("hmmm" and "hmm", "uhhh" and "uh"). Hyphens stay, so a
    # negative "uh-uh" is not read as two filler sounds.
    spoken = re.sub(r"[.,?!।…;:\"'()]", " ", text.lower())
    return [re.sub(r"(.)\1+", r"\1", token) for token in spoken.split()]


@lru_cache(maxsize=64)
def _backchannel_phrases(configured: str) -> tuple[frozenset[tuple[str, ...]], int]:
    """Parse the configured phrase list once; it is checked on every partial transcript."""
    phrases = frozenset(tuple(_backchannel_tokens(item)) for item in configured.split(",") if item.strip())
    return phrases, max(map(len, phrases), default=0)


def is_backchannel(text: str, configured: str) -> bool:
    """True when every word is an acknowledgement ("okay", "hmm got it"); one other word makes it false."""
    tokens = _backchannel_tokens(text)
    phrases, longest = _backchannel_phrases(configured)
    index = 0
    while index < len(tokens):
        for size in range(min(longest, len(tokens) - index), 0, -1):
            if tuple(tokens[index : index + size]) in phrases:
                index += size
                break
        else:
            return False
    return bool(tokens)


def is_echo(heard: str, agent_text: str) -> bool:
    """True when the recognised words are mostly the agent's own line coming back down the phone."""
    tokens = _backchannel_tokens(heard)
    spoken = set(_backchannel_tokens(agent_text))
    if len(tokens) < 3 or not spoken:
        return False
    return sum(token in spoken for token in tokens) / len(tokens) >= 0.8


def voice_barge_in_due(
    settings: Settings,
    speech_ms: int,
    *,
    hold: bool,
    caller_took_floor: bool,
    backchannel_so_far: bool,
    thinking: bool = False,
) -> bool:
    """Whether this much caller voice stops the agent. Over the agent's voice it needs words too."""
    if speech_ms < settings.neural_barge_in_ms:
        return False
    if caller_took_floor:
        return True
    if thinking:
        # A reply still being prepared is dropped only when the caller is clearly talking again;
        # a breath or a click must not throw it away.
        return speech_ms >= settings.barge_in_thinking_ms
    if not hold:
        return True
    return speech_ms >= (
        settings.barge_in_backchannel_max_ms if backchannel_so_far else settings.barge_in_hold_ms
    )


def opening_backchannels(settings: Settings, response: "BrowserResponse | None") -> str:
    """During the call's first line, the words people answer a phone with don't interrupt either."""
    if response is not None and response.opening:
        return f"{settings.vad_backchannels},{settings.opening_backchannels}"
    return settings.vad_backchannels


async def filter_backchannel_result(
    task: asyncio.Task[TranscriptEvent | None],
    *,
    agent_was_speaking: bool,
    response_was_active: bool = False,
    configured: str,
    fallback_language: str,
    on_directed_speech=None,
    agent_asked_question: Callable[[], bool] | None = None,
    never_an_answer: str = "",
    agent_text: Callable[[], str] | None = None,
) -> TranscriptEvent | None:
    event = await task
    if agent_was_speaking and event is not None and is_backchannel(event.text, configured):
        # "Yes" over the end of a question answers it: let the line finish, then reply.
        # A bare "hello" over the opening answers nothing.
        if (
            agent_asked_question is not None
            and agent_asked_question()
            and not (never_an_answer and is_backchannel(event.text, never_an_answer))
        ):
            return event
        log.info("backchannel ignored while the agent was speaking")
        return TranscriptEvent(text="", is_final=True, language=event.language or fallback_language)
    if (
        response_was_active
        and event is not None
        and event.text.strip()
        and on_directed_speech is not None
    ):
        if agent_was_speaking and agent_text is not None and is_echo(event.text, agent_text()):
            log.info("the agent's own line came back down the phone; not an interruption")
        else:
            await on_directed_speech()
    return event
