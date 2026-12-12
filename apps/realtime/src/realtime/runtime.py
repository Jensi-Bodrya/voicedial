"""The live call loop. Pure helpers live in turn_detection, dialogue_state, transcripts,
pipeline, persistence, greeting and transport; many are re-exported here for older imports."""

from __future__ import annotations


import audioop  # noqa: F401  (re-exported for tests that encode mu-law)
import asyncio
import json
import logging
import time
from collections import deque
from contextlib import suppress
from typing import Any

from fastapi import WebSocket

from realtime.adapters.base import AudioChunk, SpeechActivityEvent, STTConfig, TTSConfig, TranscriptEvent
from realtime.adapters.factory import create_stt, create_tts
from realtime.audio import resample_pcm16
from realtime.config import Settings
from realtime.control import ControlClient
from realtime.goal import OPT_OUT, decide_turn, initial_state
from realtime.neural_audio import create_audio_frontend
from realtime.free_speech import settings_for_session
from realtime import greeting as _greeting
from realtime.dialogue_state import (
    ENDING_ACTIONS,
    FILLERS,
    MAX_KEPT_TURNS,
    PLAYBACK_MARK_MARGIN_SECONDS,
    BrowserResponse,
    agent_spec,
    build_stt_prompt,
    decide_extras,
    filler_for,
    keep_heard_agent_text,
    mark_last_agent_interrupted,
    phone_heard_text,
    playback_wait_seconds,
    provisional_stream_state,
    silence_due,
    stt_profile,
)
from realtime.greeting import (
    MAX_PREPARED_GREETINGS,
    PREPARED_GREETING_TTL_SECONDS,
    PREPARED_GREETING_WAIT_SECONDS,
    PreparedGreeting,
    _prepared_greetings,
    claim_prepared_greeting,
    replay_chunks,
    session_tts_voice,
    telephony_voice,
)
from realtime.persistence import persist_session_usage, response_latency, tts_provider_name
from realtime.pipeline import (
    DECIDE_DRAIN_SECONDS,
    _DRAINS,
    _drain_in_background,
    _drain_stream,
    _produce_tts_audio,
    _queued_audio,
    _queued_text,
    stream_decision_to_tts,
)
from realtime.transcripts import combine_transcript_tasks, same_words, seal_streaming_utterance, transcribe_utterance
from realtime.transport import (
    BrowserTransport,
    MediaTransport,
    TelephonyTransport,
    decode_exotel_media,
    play_text,
    send_pcm_to_exotel,
)
from realtime.turn_detection import (
    EnergyVad,
    _backchannel_phrases,
    _backchannel_tokens,
    filter_backchannel_result,
    is_backchannel,
    is_echo,
    opening_backchannels,
    voice_barge_in_due,
)

log = logging.getLogger(__name__)


# A speech service that fails to connect gets this many tries before the call gives up.
SPEECH_START_ATTEMPTS = 3
SPEECH_START_RETRY_SECONDS = 0.3

# Longest an outbound opening waits for the person to stop talking before it starts anyway.
OPENING_HOLD_MAX_SECONDS = 5.0


class CallSession:
    """One live call: listen, decide, speak, and give way when the caller talks.

    Browser rehearsals and phone calls run the same loop. What differs is the transport
    (how audio and events reach the other end) and a few flags: the browser opens the call
    itself and connects speech services before it starts, while a phone call connects them
    alongside the greeting, may play a greeting prepared while it rang, and waits for "hello".
    """

    def __init__(
        self,
        transport: MediaTransport,
        token: str,
        settings: Settings,
        *,
        control,
        meta: dict[str, Any],
        stt,
        tts,
        audio_frontend=None,
        prepared: PreparedGreeting | None = None,
        provider: str = "browser",
    ) -> None:
        self.transport = transport
        self.browser = transport.browser
        self.token = token
        self.settings = settings
        self.control = control
        self.meta = meta
        self.stt = stt
        self.tts = tts
        self.audio_frontend = audio_frontend
        self.prepared = prepared
        self.provider = provider
        self.kind = "browser" if self.browser else "exotel"
        call = meta.get("call") or {}
        self.call_id = call.get("id") or token
        self.org_id = call.get("organisationId") or ""
        self.language, self.speaker, self.pace = telephony_voice(settings, meta)
        self.connected_at = time.monotonic()
        self.setup_task: asyncio.Task[None] | None = None
        # The opening line's decision, asked for at connect alongside speech setup.
        self.greeting_decide: asyncio.Task[dict[str, Any]] | None = None

        if self.browser:
            self.vad = EnergyVad(
                min(settings.vad_start_threshold, 0.02),
                min(settings.vad_stop_threshold, 0.01),
                settings.vad_min_speech_ms,
                max(settings.vad_end_silence_ms, settings.vad_browser_end_silence_ms),
                short_utterance_ms=settings.vad_browser_short_utterance_ms,
                short_utterance_end_silence_ms=settings.vad_browser_short_end_silence_ms,
            )
            self.deadline = time.monotonic() + min(settings.max_call_duration_seconds, 300)
        else:
            whisper = settings.speech_provider == "whisper"
            self.vad = EnergyVad(
                min(settings.vad_start_threshold, 0.02) if whisper else settings.vad_start_threshold,
                min(settings.vad_stop_threshold, 0.01) if whisper else settings.vad_stop_threshold,
                settings.vad_min_speech_ms,
                settings.vad_end_silence_ms,
            )
            self.deadline = time.monotonic() + settings.max_call_duration_seconds
        self.pre_roll: deque[bytes] = deque(maxlen=10)
        self.utterance = bytearray()
        self.state: dict[str, Any] | None = None
        self.seq = 0
        self.tts_characters = 0
        self.started = False
        self.greeting_sent = False
        # The browser opens the call itself, so nothing waits for a "hello".
        self.opening_launched = self.browser
        self.active_response: BrowserResponse | None = None
        self.deferred_audio = bytearray()
        self.pending_utterances: deque[bytes] = deque()
        self.deferred_transcript_tasks: deque[asyncio.Task[TranscriptEvent | None]] = deque()
        self.pending_transcript_tasks: deque[asyncio.Task[TranscriptEvent | None]] = deque()
        self.background_tasks: set[asyncio.Task[Any]] = set()
        self.realtime_stt = bool(getattr(stt, "realtime_streaming", False))
        self.server_endpointing = bool(getattr(stt, "server_endpointing", False))
        self.max_utterance_bytes = settings.vad_max_utterance_ms * 32
        self.barge_in_confirmed = False
        self.closing = False
        self.disconnected = False
        self.transition_lock = asyncio.Lock()
        self.response_serial_lock = asyncio.Lock()
        self.session_end = asyncio.Event()
        self.receive_task: asyncio.Task[dict[str, Any]] | None = None
        self.end_waiter: asyncio.Task[bool] | None = None
        self.activity_task: asyncio.Task[SpeechActivityEvent] | None = None
        self.barge_timer: asyncio.Task[None] | None = None
        self.verify_task: asyncio.Task[None] | None = None
        self.server_utterance_idx: int | None = None
        self.server_speech_active = False
        self.server_backchannel_candidate = False
        self.server_caller_took_floor = False
        self.caller_voice_confirmed = False
        self.server_response_was_active = False
        self.server_agent_was_speaking = False
        self.server_speech_started_at: float | None = None
        # The latest partial transcript of the current server-detected utterance.
        self.server_partial_text = ""
        # Clear caller speech since the last reply, and whether "sorry?" was already said for it.
        self.heard_clear_speech = False
        self.asked_to_repeat = False
        # The agent stopped mid-line for the caller and has not yet answered them.
        self.cut_off_unanswered = False
        self.last_voice_at = 0.0
        # The "hello" a person answers with, before the agent has said its opening line.
        self.hello_started = False
        self.hello_done = asyncio.Event()
        self.stream_started = asyncio.Event()

    # ---- setup ----------------------------------------------------------------------------

    def stt_config(self) -> STTConfig:
        settings = self.settings
        return STTConfig(
            language=stt_profile(self.meta, self.language),
            sample_rate=16000,
            prompt=build_stt_prompt(self.meta, None, settings.sarvam_stt_prompt_max_chars),
            endpointing="vad" if settings.sarvam_endpointing == "vad" else "manual",
            vad_threshold=settings.sarvam_vad_threshold,
            silence_duration_ms=settings.sarvam_vad_silence_ms,
            min_speech_duration_ms=settings.sarvam_vad_min_speech_ms,
        )

    def tts_config(self) -> TTSConfig:
        rate = 16000 if self.browser else 8000
        return TTSConfig(language=self.language, voice_id=self.speaker, sample_rate=rate, pace=self.pace)

    async def start_browser_speech(self) -> None:
        await self.stt.start(self.stt_config())
        await self.tts.start(self.tts_config())

    async def start_with_retry(self, name: str, start) -> None:
        for attempt in range(SPEECH_START_ATTEMPTS):
            try:
                await start()
                return
            except Exception:
                if attempt == SPEECH_START_ATTEMPTS - 1:
                    raise
                log.warning("%s did not connect; retrying", name, exc_info=True)
                await asyncio.sleep(SPEECH_START_RETRY_SECONDS)

    async def load_audio_frontend(self):
        try:
            return await asyncio.to_thread(create_audio_frontend, self.settings)
        except Exception:
            # The call still works with plain voice detection; only the noise filter is lost.
            log.exception("neural audio could not load; continuing without it")
            return None

    async def finish_telephony_setup(self) -> None:
        self.audio_frontend, _, _ = await asyncio.gather(
            self.load_audio_frontend(),
            self.start_with_retry("stt", lambda: self.stt.start(self.stt_config())),
            self.start_with_retry("tts", lambda: self.tts.start(self.tts_config())),
        )

    def setup_finished(self, finished: asyncio.Task[None]) -> None:
        if not finished.cancelled() and finished.exception() is not None:
            log.error("telephony speech setup failed", exc_info=finished.exception())
            self.run_in_background(self.report_failure("speech_setup_failed", finished.exception()))
            self.session_end.set()

    async def report_failure(self, event: str, exc: BaseException | None, detail: dict | None = None) -> None:
        """Put why a call ended early on the call's own page; the server log is not always at hand."""
        payload = dict(detail or {})
        if exc is not None:
            payload["error"] = f"{type(exc).__name__}: {exc}"[:300]
        payload["prepared"] = self.prepared is not None
        payload["sinceConnectMs"] = round((time.monotonic() - self.connected_at) * 1000)
        with suppress(Exception):
            await asyncio.wait_for(
                self.control.persist_trace(self.call_id, "runtime", event, payload, self.org_id), 3
            )

    async def verify_prepared_session(self) -> None:
        # The prepared session was read before dialling, so check the live one as well.
        fresh = (await self.control.session_by_token(self.token)).get("session") or {}
        await self.stream_started.wait()
        expected = str(fresh.get("providerCallId") or "")
        stream_call_id = getattr(self.transport, "stream_call_id", None)
        if self.provider in {"telnyx", "plivo"} and (
            fresh.get("provider") != self.provider
            or fresh.get("reconciliationState") == "closed"
            or (not expected.startswith("pending:") and stream_call_id != expected)
        ):
            log.warning("prepared %s session failed verification", self.provider)
            await self.report_failure(
                "prepared_session_rejected",
                None,
                {"expected": expected[:12], "stream": str(stream_call_id or "")[:12]},
            )
            self.session_end.set()

    # ---- small helpers --------------------------------------------------------------------

    async def notify(self, payload: dict[str, Any]) -> None:
        await self.transport.notify(payload)

    def run_in_background(self, awaitable) -> asyncio.Task[Any]:
        task = asyncio.create_task(awaitable)
        self.background_tasks.add(task)

        def done(finished: asyncio.Task[Any]) -> None:
            self.background_tasks.discard(finished)
            with suppress(asyncio.CancelledError, Exception):
                finished.result()

        task.add_done_callback(done)
        return task

    async def update_stt_prompt(self, update_prompt, prompt: str) -> None:
        if self.setup_task is not None:
            await self.setup_task
        await update_prompt(prompt)

    def refresh_stt_prompt(self) -> None:
        update_prompt = getattr(self.stt, "update_prompt", None)
        if update_prompt is not None:
            self.run_in_background(
                self.update_stt_prompt(
                    update_prompt,
                    build_stt_prompt(self.meta, self.state, self.settings.sarvam_stt_prompt_max_chars),
                )
            )

    def response_running(self, response: BrowserResponse | None) -> bool:
        return bool(response is not None and response.task is not None and not response.task.done())

    def caller_speaking(self) -> bool:
        return self.server_speech_active if self.server_endpointing else self.vad.in_speech

    async def flush_unheard_opt_out(self) -> None:
        """A caller who says "don't call me" and hangs up must still be recorded."""
        response = self.active_response
        if response is None or response.committed:
            return
        texts = [response.caller_event.text] if response.caller_event is not None else []
        for task in response.transcript_tasks:
            if task.done() and not task.cancelled() and task.exception() is None and task.result() is not None:
                texts.append(task.result().text)
        spoken = " ".join(texts)
        if not OPT_OUT.search(spoken):
            return
        with suppress(Exception):
            await asyncio.wait_for(
                self.control.decide(self.call_id, spoken, response.state_before, self.language), timeout=5
            )

    def reset_listen_state(self) -> None:
        self.vad.reset()
        self.utterance.clear()
        self.pre_roll.clear()
        self.barge_in_confirmed = False

    def combine_pending_audio(self, latest: bytes | None = None) -> bytes:
        parts: list[bytes] = []
        if self.deferred_audio:
            parts.append(bytes(self.deferred_audio))
            self.deferred_audio.clear()
        while self.pending_utterances:
            parts.append(self.pending_utterances.popleft())
        if latest:
            parts.append(latest)
        combined = b"".join(parts)
        if len(combined) > self.max_utterance_bytes:
            combined = combined[-self.max_utterance_bytes :]
        return combined

    def collect_transcript_tasks(
        self,
        latest: asyncio.Task[TranscriptEvent | None] | None = None,
    ) -> list[asyncio.Task[TranscriptEvent | None]]:
        tasks: list[asyncio.Task[TranscriptEvent | None]] = []
        while self.deferred_transcript_tasks:
            tasks.append(self.deferred_transcript_tasks.popleft())
        while self.pending_transcript_tasks:
            tasks.append(self.pending_transcript_tasks.popleft())
        if latest is not None:
            tasks.append(latest)
        return tasks

    def persist_response(self, response: BrowserResponse) -> None:
        if response.persistence_started or not response.committed:
            return
        response.persistence_started = True
        if response.heard_text is not None:
            # The transcript shows what reached the caller, not the whole line that was cut off.
            for index in range(len(response.turns) - 1, -1, -1):
                if response.turns[index].get("speaker") == "agent":
                    if response.heard_text:
                        response.turns[index]["verbatimText"] = response.heard_text
                    else:
                        del response.turns[index]
                    break
        settings, control, language = self.settings, self.control, self.language
        latency = response_latency(response)
        for turn in reversed(response.turns):
            if turn.get("speaker") == "agent":
                turn["latency"] = latency
                break
        caller_event = response.caller_event
        if caller_event is not None:
            self.run_in_background(
                control.persist_trace(
                    self.call_id,
                    getattr(self.stt, "provider_name", "sarvam"),
                    "stt",
                    {
                        "text": caller_event.text,
                        "language": caller_event.language or language,
                        "confidence": caller_event.confidence,
                        "requestId": caller_event.request_id,
                        "model": (settings.whisper_model if language.startswith("en") else settings.whisper_model_multi)
                        if settings.speech_provider == "whisper"
                        else settings.sarvam_stt_model,
                        "endpointing": "vad" if self.server_endpointing else "manual",
                    },
                    self.org_id,
                )
            )
        if (
            response.audio_started
            and response.tts_started_at is not None
            and (response.turn_id or not self.browser)
        ):
            self.run_in_background(
                control.persist_trace(
                    self.call_id,
                    tts_provider_name(self.tts),
                    "tts",
                    {
                        "text": response.text,
                        "speaker": self.speaker,
                        "model": "azure-neural"
                        if settings.tts_provider == "azure"
                        else "edge-neural"
                        if settings.tts_provider == "edge"
                        else settings.voicestudio_tts_engine or settings.sarvam_tts_model,
                        "latencyMs": int(
                            response.tts_first_audio_ms
                            if response.tts_first_audio_ms is not None
                            else (time.monotonic() - response.tts_started_at) * 1000
                        ),
                        "audioFrames": response.audio_frames,
                        "cancelled": response.cancelled,
                        "failed": response.tts_failed,
                    },
                    self.org_id,
                )
            )
        if latency:
            self.run_in_background(
                control.persist_trace(
                    self.call_id,
                    "runtime",
                    "response_latency",
                    {
                        **latency,
                        "turnId": response.turn_id,
                        "interrupted": response.interrupted,
                        "ttsProvider": tts_provider_name(self.tts),
                        # Lets traces compare barge-in and false end-of-turn rates per setting.
                        **({"vadSilenceMs": settings.sarvam_vad_silence_ms} if self.server_endpointing else {}),
                    },
                    self.org_id,
                )
            )
        if self.org_id and response.turns:
            self.run_in_background(control.persist_turns(self.org_id, self.call_id, response.turns))

    async def switch_language(self, new_language: str) -> None:
        if not new_language or new_language == self.language:
            return
        self.language = new_language
        set_language = getattr(self.tts, "set_language", None)
        if set_language is not None:
            await set_language(new_language)

    # ---- turn scheduling ------------------------------------------------------------------

    async def watch_silence(self) -> None:
        """v2 agents: when the caller stays quiet after the agent finishes, nudge, then hang up."""
        after = self.settings.silence_nudge_seconds if agent_spec(self.meta) is not None else 0
        if after <= 0:
            return
        idle_since = time.monotonic()
        while not self.closing and not self.session_end.is_set():
            await asyncio.sleep(0.5)
            busy = (
                self.response_running(self.active_response)
                or self.server_speech_active
                or self.vad.in_speech
                or bool(self.pending_utterances)
                or bool(self.pending_transcript_tasks)
            )
            now = time.monotonic()
            if busy:
                idle_since = now
                continue
            if silence_due(self.state, idle_since, now, after):
                idle_since = now
                self.launch_response(None, system_event="silence")

    def launch_response(
        self,
        source_pcm: bytes | None,
        transcript_tasks: list[asyncio.Task[TranscriptEvent | None]] | None = None,
        *,
        speech_ended_at: float | None = None,
        system_event: str | None = None,
        speculative_text: str | None = None,
    ) -> BrowserResponse:
        settings = self.settings
        commit_not_before = None
        if self.browser and source_pcm is not None:
            speculative_head_start_ms = max(
                0,
                settings.vad_browser_commit_grace_ms - settings.vad_browser_end_silence_ms,
            )
            commit_not_before = time.monotonic() + speculative_head_start_ms / 1000
        response = BrowserResponse(
            source_pcm=source_pcm,
            state_before=self.state,
            commit_not_before=commit_not_before,
            transcript_tasks=transcript_tasks or [],
            speech_ended_at=speech_ended_at,
            system_event=system_event,
            speculative_text=speculative_text or None,
            opening=(
                source_pcm is None and not transcript_tasks and system_event is None and self.seq == 0
            ),
        )
        self.active_response = response
        response.task = asyncio.create_task(self.process_response(response))
        response.task.add_done_callback(lambda task: self.response_finished(response, task))
        return response

    def held_speech(self) -> bool:
        return bool(
            self.deferred_audio
            or self.deferred_transcript_tasks
            or self.pending_utterances
            or self.pending_transcript_tasks
        )

    def launch_held(self) -> None:
        self.launch_response(
            self.combine_pending_audio() or None,
            self.collect_transcript_tasks(),
            speech_ended_at=time.monotonic(),
        )

    async def resume_held_speech(self) -> None:
        """Reply to speech that was held when a reply was dropped before anyone heard it."""
        await asyncio.sleep(self.settings.resume_after_cancel_ms / 1000)
        if self.closing or self.session_end.is_set() or self.active_response is not None or not self.held_speech():
            return
        if self.caller_speaking():
            return  # The end of that speech launches the reply with everything held.
        self.launch_held()

    async def resume_after_cut_off(self) -> None:
        """Having stopped for the caller, pick the call back up if nothing they said can be answered."""
        quiet_since: float | None = None
        while self.cut_off_unanswered and not self.closing and not self.session_end.is_set():
            await asyncio.sleep(0.1)
            now = time.monotonic()
            if (
                self.response_running(self.active_response)
                or self.caller_speaking()
                or self.held_speech()
                or now - self.last_voice_at < 0.3
            ):
                quiet_since = None
                continue
            quiet_since = quiet_since or now
            if now - quiet_since >= self.settings.cut_off_resume_ms / 1000:
                break
        else:
            return
        self.cut_off_unanswered = False
        if agent_spec(self.meta) is not None and self.state and self.state.get("policyState") == "ACTIVE":
            self.launch_response(None, system_event="resume")

    def ask_to_repeat_due(self) -> bool:
        """Clear speech with no recognisable words gets one "sorry?", never silence."""
        due = bool(
            self.heard_clear_speech
            and not self.asked_to_repeat
            and self.settings.unclear_min_speech_ms > 0
            and agent_spec(self.meta) is not None
            and self.state
            and self.state.get("policyState") == "ACTIVE"
        )
        self.heard_clear_speech = False
        self.asked_to_repeat = self.asked_to_repeat or due
        self.cut_off_unanswered = self.cut_off_unanswered and not due
        return due

    def response_finished(self, response: BrowserResponse, task: asyncio.Task[None]) -> None:
        with suppress(asyncio.CancelledError, Exception):
            task.result()
        self.persist_response(response)
        if self.active_response is response:
            self.active_response = None
        if self.closing or self.session_end.is_set() or self.active_response is not None:
            return
        quiet = not self.caller_speaking()
        if (self.pending_utterances or self.pending_transcript_tasks) and quiet:
            self.launch_held()
        elif self.held_speech():
            self.run_in_background(self.resume_held_speech())
        elif response.unclear and quiet and self.ask_to_repeat_due():
            self.launch_response(None, system_event="unclear")

    async def cancel_response(self, response: BrowserResponse, *, notify_client: bool = True) -> None:
        async with self.transition_lock:
            if response.cancelled or response.task is None or response.task.done():
                return
            if response.opening and not response.audio_started and not self.closing:
                # Nobody has heard the opening yet; a sound on the line must not swallow it.
                return
            if (
                response.ends_call
                and not self.closing
                and (response.speculative_text is None or response.confirmed.is_set())
            ):
                # The goodbye plays out and the call ends. Stopping it for a phone menu or a
                # hold message would drop the hang-up and leave the call open on a recording.
                return
            response.cancelled = True
            if (
                response.committed
                and response.audio_started
                and not self.closing
                and self.settings.cut_off_resume_ms > 0
            ):
                if not self.cut_off_unanswered:
                    self.cut_off_unanswered = True
                    self.run_in_background(self.resume_after_cut_off())
            if not response.committed and response.source_pcm and not response.deferred:
                self.deferred_audio.extend(response.source_pcm)
                if len(self.deferred_audio) > self.max_utterance_bytes:
                    del self.deferred_audio[: -self.max_utterance_bytes]
                response.deferred = True
            if not response.committed and response.transcript_tasks and not response.transcripts_deferred:
                self.deferred_transcript_tasks.extend(response.transcript_tasks)
                response.transcripts_deferred = True
            was_speaking = response.audio_active
            if not self.browser and response.committed and response.text.strip():
                response.heard_text = phone_heard_text(response, time.monotonic())
            heard = was_speaking if self.browser else bool(response.heard_text)
            state = (
                provisional_stream_state(
                    response.state_before,
                    response.caller_event.text if response.caller_event is not None else None,
                    response.text,
                    response.turn_id or "",
                )
                if response.streaming and not response.streaming_finalized
                else self.state
            )
            if response.committed and heard:
                response.interrupted = True
                self.state = mark_last_agent_interrupted(state)
                for turn in reversed(response.turns):
                    if turn.get("speaker") == "agent":
                        turn["interrupted"] = True
                        break
            if response.heard_text is not None:
                # Phone audio is queued ahead of playback: history keeps only what had time to play.
                self.state = keep_heard_agent_text(self.state if heard else state, response.heard_text)
            response.task.cancel()
            if response.turn_id:
                self.run_in_background(self.tts.cancel(response.turn_id))
            await self.transport.clear(response, was_speaking=was_speaking, notify=notify_client)
            response.audio_active = False

    # ---- one reply ------------------------------------------------------------------------

    async def process_streamed_response(
        self, response: BrowserResponse, caller_event: TranscriptEvent | None
    ) -> None:
        """Stream a reply to the caller, or to a system event (silence, unclear, resume) when None."""
        response.streaming = True
        transport = self.transport
        caller_text = caller_event.text if caller_event is not None else None

        async def play(chunk) -> None:
            if not chunk.pcm16:
                return
            if response.speculative_text is not None and not response.confirmed.is_set():
                # Buffer the speculative reply until the final transcript confirms it.
                await response.confirmed.wait()
            if response.commit_not_before is not None and not response.committed:
                await asyncio.sleep(max(0, response.commit_not_before - time.monotonic()))
            if response.cancelled or self.active_response is not response:
                raise asyncio.CancelledError
            if not response.committed:
                # Spoken output is evidence even if the caller interrupts before
                # the final decision arrives. Policy/field state stays unchanged.
                if caller_event is not None:
                    self.seq += 1
                    response.turns.append(
                        {
                            "sequenceNo": self.seq,
                            "speaker": "caller",
                            "verbatimText": caller_event.text,
                            "language": caller_event.language or self.language,
                            "confidence": caller_event.confidence,
                        }
                    )
                self.seq += 1
                response.turns.append(
                    {
                        "sequenceNo": self.seq,
                        "speaker": "agent",
                        "verbatimText": response.text,
                        "language": self.language,
                        "interrupted": False,
                    }
                )
                self.state = provisional_stream_state(
                    response.state_before, caller_text, response.text, response.turn_id or ""
                )
                response.committed = True
                response.audio_started = True
                response.audio_active = True
                if caller_event is not None:
                    await self.notify(
                        {
                            "event": "transcript",
                            "speaker": "caller",
                            "text": caller_event.text,
                            "language": caller_event.language or self.language,
                        }
                    )
                await self.notify({"event": "audio-start", "turnId": response.turn_id, "sampleRate": 16000})
            response.phase = "speaking"
            if response.tts_first_audio_ms is None and response.tts_started_at is not None:
                response.tts_first_audio_ms = (time.monotonic() - response.tts_started_at) * 1000
            rate = transport.sample_rate
            pcm = chunk.pcm16 if chunk.sample_rate == rate else resample_pcm16(chunk.pcm16, chunk.sample_rate, rate)
            await transport.send_audio(response, pcm)

        try:
            decided = await stream_decision_to_tts(
                self.control,
                self.tts,
                response,
                call_id=self.call_id,
                caller_text=caller_text,
                state=response.state_before,
                language=self.language,
                turn_id=response.turn_id or "",
                on_audio=play,
                on_language=self.switch_language,
                # A thinking sound answers the caller; a nudge into silence needs none.
                filler=filler_for(self.meta, self.language, self.seq) if caller_event is not None else None,
                filler_after_ms=self.settings.filler_after_ms,
                on_cut_off_decision=lambda decided: self.end_after_cut_off_goodbye(response, decided),
                **decide_extras(self.meta, caller_event, response.system_event),
            )
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            # A filler alone is not an answer: fall back to the buffered reply.
            if not response.audio_started or not response.text.strip():
                response.text = ""
                response.tts_started_at = None
                raise RuntimeError("stream failed before playback") from exc
            # Never replay a buffered answer after the caller has already heard
            # streamed speech. Stop the partial turn and keep listening.
            response.tts_failed = True
            response.interrupted = True
            self.state = mark_last_agent_interrupted(
                provisional_stream_state(response.state_before, caller_text, response.text, response.turn_id or "")
            )
            await self.tts.cancel(response.turn_id or "")
            await transport.abort_stream(response)
            response.audio_active = False
            response.phase = "complete"
            return
        finally:
            if response.committed:
                self.tts_characters += len(response.text)
                for turn in response.turns:
                    if turn.get("speaker") == "agent":
                        turn["verbatimText"] = response.text
                        turn["interrupted"] = response.interrupted

        if response.speculative_text is not None and not response.confirmed.is_set():
            # A speculative reply changes nothing until the final transcript confirms it.
            await response.confirmed.wait()
        if response.cancelled or self.active_response is not response:
            return
        decision = decided.get("decision") or {}
        response.text = str(decision.get("speech_text") or "").strip()
        if decided.get("state") is not None:
            self.state = decided["state"]
        response.streaming_finalized = True
        for turn in response.turns:
            if turn.get("speaker") == "agent":
                turn["verbatimText"] = response.text
        self.refresh_stt_prompt()
        action = str(decision.get("action") or "CONTINUE")
        await transport.mark(response)
        if response.text:
            # A WAIT says nothing: on hold, the agent keeps listening for the person.
            await self.notify(
                {"event": "transcript", "speaker": "agent", "text": response.text, "language": self.language, "action": action}
            )
        await self.notify({"event": "audio-end", "turnId": response.turn_id})
        await self.notify({"event": "listening"})
        response.audio_active = False
        response.phase = "complete"
        if action in {"END_CALL", "OPT_OUT"}:
            self.session_end.set()

    def end_after_cut_off_goodbye(self, response: BrowserResponse, decided: dict[str, Any]) -> None:
        """A reply talked over before its decision arrived turned out to end the call: end it.

        Only a reply the caller started to hear counts. One dropped before it played is
        answered again with what the caller said over it, and a speculative reply the final
        transcript did not confirm was never the agent's answer.
        """
        action = str((decided.get("decision") or {}).get("action") or "")
        if (
            action not in ENDING_ACTIONS
            or not response.committed
            or (response.speculative_text is not None and not response.confirmed.is_set())
            or self.closing
            or self.session_end.is_set()
        ):
            return
        log.info("%s goodbye was talked over before its decision arrived; ending the call", self.kind)
        self.session_end.set()

    def stream_capable(self) -> bool:
        """Whether turns that use the LLM get a streamed reply: decide and TTS both stream.

        Every goal type streams. Open conversations and v2 agents stream text as it is written;
        legacy goal types get the whole proposal in `final`, which still saves a round trip.
        """
        return bool(
            callable(getattr(self.control, "decide_stream", None))
            and callable(getattr(self.tts, "synthesize_stream", None))
        )

    async def speculate(self, response: BrowserResponse) -> bool:
        """Start the streamed reply on the last partial while the final is still on its way.

        True when the final confirmed the partial and the reply has been handled. False when
        it said something else (or the stream failed): the speculative reply is dropped
        before any of it was heard, response.caller_event holds the final, and the caller
        replies as usual.
        """
        assert response.speculative_text is not None
        guess = TranscriptEvent(text=response.speculative_text, is_final=True, language=self.language)
        response.turn_id = f"turn_{self.seq + 2}"
        response.llm_started_at = time.monotonic()
        stream = asyncio.create_task(self.process_streamed_response(response, guess))
        try:
            final = await combine_transcript_tasks(
                response.transcript_tasks, self.language, self.settings.transcript_final_timeout_ms / 1000
            )
        except BaseException:
            stream.cancel()
            await asyncio.gather(stream, return_exceptions=True)
            raise
        response.stt_finished_at = time.monotonic()
        response.caller_event = final
        if not response.cancelled and same_words(final.text, guess.text):
            # The reply was for these words: record what the recognizer finally heard.
            guess.text, guess.language = final.text, final.language
            guess.confidence, guess.request_id = final.confidence, final.request_id
            self.heard_clear_speech = False
            self.asked_to_repeat = False
            self.cut_off_unanswered = False
            response.confirmed.set()
            try:
                await stream
                return True
            except RuntimeError:
                log.warning("speculative %s reply failed; replying again", self.kind)
        else:
            stream.cancel()
            await asyncio.gather(stream, return_exceptions=True)
            if response.cancelled:
                raise asyncio.CancelledError
            log.info("final transcript differed from the partial; replying to the final")
        if response.turn_id:
            self.run_in_background(self.tts.cancel(response.turn_id))
        response.speculative_text = None
        response.turn_id = None
        response.streaming = False
        response.text = ""
        response.tts_started_at = None
        response.tts_first_audio_ms = None
        response.llm_first_delta_at = None
        response.llm_finished_at = None
        response.next_frame_at = None
        return False

    async def finish_quietly(self, response: BrowserResponse) -> None:
        """Nothing to say for this turn: go back to listening."""
        async with self.transition_lock:
            if self.active_response is response and not response.cancelled:
                response.phase = "complete"
                await self.notify({"event": "listening"})

    async def process_response(self, response: BrowserResponse) -> None:
        control, meta = self.control, self.meta
        has_caller_input = response.source_pcm is not None or bool(response.transcript_tasks)
        greeting = (
            self.prepared if not has_caller_input and not response.system_event and self.seq == 0 else None
        )
        # The opening's decision needs no speech service, so it runs while they connect.
        opening = response.opening and greeting is None and self.state is None
        if has_caller_input:
            await self.notify({"event": "thinking"})
        if greeting is None and not opening and self.setup_task is not None:
            await self.setup_task
        async with self.response_serial_lock:
            if response.cancelled:
                return
            caller_event: TranscriptEvent | None = None
            if has_caller_input:
                response.phase = "stt"
                response.stt_started_at = time.monotonic()
                if response.transcript_tasks and response.speculative_text and self.stream_capable():
                    if await self.speculate(response):
                        return
                    caller_event = response.caller_event
                    assert caller_event is not None
                elif response.transcript_tasks:
                    caller_event = await combine_transcript_tasks(
                        response.transcript_tasks, self.language, self.settings.transcript_final_timeout_ms / 1000
                    )
                else:
                    assert response.source_pcm is not None
                    caller_event = await transcribe_utterance(self.stt, response.source_pcm, 16000)
                if response.stt_finished_at is None:
                    response.stt_finished_at = time.monotonic()
                response.caller_event = caller_event
                if response.cancelled:
                    return
                if not caller_event.text.strip():
                    response.unclear = True
                    await self.finish_quietly(response)
                    return
                self.heard_clear_speech = False
                self.asked_to_repeat = False
                self.cut_off_unanswered = False

            response.phase = "decide"
            response.llm_started_at = time.monotonic()
            try:
                # The opening line is not streamed: it may be prepared, and it is never interrupted.
                stream_capable = (caller_event is not None or response.system_event is not None) and self.stream_capable()
                if greeting is not None:
                    decided = greeting.decided
                elif opening:
                    decided = await self.decide_opening()
                elif stream_capable:
                    response.turn_id = f"turn_{self.seq + (2 if caller_event is not None else 1)}"
                    try:
                        await self.process_streamed_response(response, caller_event)
                        return
                    except RuntimeError:
                        log.warning("streamed %s decision failed; using buffered fallback", self.kind)
                        response.streaming = False
                        response.turn_id = None
                        decided = await control.decide(
                            self.call_id,
                            caller_event.text if caller_event is not None else None,
                            response.state_before,
                            self.language,
                            **decide_extras(meta, caller_event, response.system_event),
                        )
                else:
                    decided = await control.decide(
                        self.call_id,
                        caller_event.text if caller_event is not None else None,
                        response.state_before,
                        self.language,
                        **decide_extras(meta, caller_event, response.system_event),
                    )
            except asyncio.CancelledError:
                raise
            except Exception:
                log.exception("%s decide failed", self.kind)
                await self.finish_quietly(response)
                return
            response.llm_finished_at = time.monotonic()
            if response.cancelled:
                return

            if decided.get("language"):
                await self.switch_language(str(decided["language"]))
            decision = decided.get("decision") or {}
            text = str(decision.get("speech_text") or "").strip()
            response.text = text
            action = str(decision.get("action") or "CONTINUE")
            if response.commit_not_before is not None:
                response.phase = "commit-grace"
                remaining = response.commit_not_before - time.monotonic()
                if remaining > 0:
                    await asyncio.sleep(remaining)
                if response.cancelled:
                    return
            async with self.transition_lock:
                if self.active_response is not response or response.cancelled:
                    return
                next_state = decided.get("state")
                if next_state is not None:
                    self.state = next_state
                    self.refresh_stt_prompt()
                response.committed = True
                response.ends_call = action in ENDING_ACTIONS
                if caller_event is not None:
                    self.seq += 1
                    await self.notify(
                        {
                            "event": "transcript",
                            "speaker": "caller",
                            "text": caller_event.text,
                            "language": caller_event.language or self.language,
                        }
                    )
                    latency: dict[str, Any] = {} if self.browser else {"sarvam_stt": 1}
                    latency["request_id"] = caller_event.request_id
                    response.turns.append(
                        {
                            "sequenceNo": self.seq,
                            "speaker": "caller",
                            "verbatimText": caller_event.text,
                            "language": caller_event.language or self.language,
                            "confidence": caller_event.confidence,
                            "latency": latency,
                        }
                    )
                if not text:
                    response.phase = "complete"
                    await self.notify({"event": "listening"})
                    if action in {"END_CALL", "OPT_OUT"}:
                        self.session_end.set()
                    return
                self.tts_characters += len(text)
                self.seq += 1
                response.turn_id = response.turn_id or f"turn_{self.seq}"
                response.turns.append(
                    {
                        "sequenceNo": self.seq,
                        "speaker": "agent",
                        "verbatimText": text,
                        "language": self.language,
                        "interrupted": False,
                        "latency": {f"{tts_provider_name(self.tts)}_tts": 1},
                    }
                )
                await self.notify(
                    {"event": "transcript", "speaker": "agent", "text": text, "action": action, "language": self.language}
                )
                await self.notify({"event": "audio-start", "turnId": response.turn_id, "sampleRate": 16000})
                if self.browser:
                    response.audio_active = True
                    response.audio_started = True

            if opening and self.setup_task is not None:
                await self.setup_task
                if response.cancelled:
                    return
            response.phase = "speaking"
            response.tts_started_at = time.monotonic()
            first_turn = self.seq == 1
            transport = self.transport
            try:
                audio_chunks = (
                    replay_chunks(greeting.chunks)
                    if greeting is not None
                    else self.tts.synthesize(text, response.turn_id or "")
                )
                async for chunk in audio_chunks:
                    if response.cancelled:
                        raise asyncio.CancelledError
                    if response.tts_first_audio_ms is None:
                        response.tts_first_audio_ms = (time.monotonic() - response.tts_started_at) * 1000
                    rate = transport.sample_rate
                    pcm = chunk.pcm16
                    if chunk.sample_rate != rate:
                        pcm = resample_pcm16(pcm, chunk.sample_rate, rate)
                    response.audio_started = True
                    response.audio_active = True
                    first_audio = response.first_audio_sent_at is None
                    await transport.send_audio(response, pcm, pad=True)
                    if first_audio and first_turn and not self.browser:
                        self.trace_greeting_audio(response, prepared=greeting is not None)
            except asyncio.CancelledError:
                raise
            except Exception:
                response.tts_failed = True
                log.exception("%s tts synthesize failed", self.kind)

            if response.cancelled:
                return
            await transport.mark(response)
            async with self.transition_lock:
                if self.active_response is not response or response.cancelled:
                    return
                response.audio_active = False
                response.phase = "complete"
                await self.notify({"event": "audio-end", "turnId": response.turn_id})
                await self.notify({"event": "listening"})
                if action in {"END_CALL", "OPT_OUT"}:
                    self.session_end.set()

    def trace_greeting_audio(self, response: BrowserResponse, *, prepared: bool) -> None:
        assert response.first_audio_sent_at is not None
        self.run_in_background(
            self.control.persist_trace(
                self.call_id,
                "runtime",
                "greeting_first_audio",
                {
                    "prepared": prepared,
                    "connectToAudioMs": round((response.first_audio_sent_at - self.connected_at) * 1000),
                },
                self.org_id,
            )
        )

    # ---- listening ------------------------------------------------------------------------

    async def confirm_server_barge_in(self, utterance_idx: int, response: BrowserResponse) -> None:
        settings = self.settings
        await asyncio.sleep(
            (settings.barge_in_hold_ms if response.audio_active else settings.vad_barge_in_confirm_ms) / 1000
        )
        if (
            self.server_speech_active
            and self.server_utterance_idx == utterance_idx
            and not self.server_backchannel_candidate
            and self.active_response is response
            and not response.cancelled
        ):
            await self.cancel_response(response)

    async def handle_stt_activity(self, event: SpeechActivityEvent) -> None:
        settings = self.settings
        if event.kind == "speech_start":
            self.server_utterance_idx = event.utterance_idx
            self.server_partial_text = ""
            self.server_speech_active = True
            self.server_speech_started_at = time.monotonic()
            self.hello_started = self.hello_started or not self.opening_launched
            self.server_backchannel_candidate = False
            self.server_caller_took_floor = False
            response = self.active_response
            self.server_response_was_active = bool(
                response is not None
                and not response.cancelled
                and self.response_running(response)
                and response.phase != "complete"
            )
            self.server_agent_was_speaking = bool(
                self.server_response_was_active and response and response.audio_active
            )
            if self.server_response_was_active and response is not None:
                response.barge_in_onset_at = time.monotonic()
                if self.barge_timer is not None and not self.barge_timer.done():
                    self.barge_timer.cancel()
                self.barge_timer = (
                    asyncio.create_task(self.confirm_server_barge_in(event.utterance_idx, response))
                    if self.audio_frontend is None
                    else None
                )
            return
        if event.kind == "partial" and event.utterance_idx == self.server_utterance_idx:
            self.server_partial_text = event.text
            response = self.active_response
            self.server_backchannel_candidate = is_backchannel(event.text, opening_backchannels(settings, response))
            self.server_caller_took_floor = (
                bool(event.text.strip())
                and not self.server_backchannel_candidate
                and not (
                    self.server_agent_was_speaking
                    and response is not None
                    and is_echo(event.text, response.text)
                )
            )
            if (
                self.server_response_was_active
                and self.server_caller_took_floor
                # Recognizer text alone cannot interrupt: noise must not stop the agent.
                and (self.audio_frontend is None or self.caller_voice_confirmed)
                and response is not None
                and not response.cancelled
            ):
                await self.cancel_response(response)
            return
        if event.kind != "speech_end":
            return
        self.server_speech_active = False
        self.server_utterance_idx = None
        partial_text = self.server_partial_text.strip()
        self.server_partial_text = ""
        voice_confirmed = self.caller_voice_confirmed
        if (
            self.server_speech_started_at is not None
            and (time.monotonic() - self.server_speech_started_at) * 1000 >= settings.unclear_min_speech_ms
            and (self.audio_frontend is None or voice_confirmed)
            and not self.server_agent_was_speaking
        ):
            self.heard_clear_speech = True
        self.server_speech_started_at = None
        self.server_backchannel_candidate = False
        self.server_caller_took_floor = False
        self.caller_voice_confirmed = False
        if self.barge_timer is not None and not self.barge_timer.done():
            self.barge_timer.cancel()
            with suppress(asyncio.CancelledError):
                await self.barge_timer
        final_result = getattr(self.stt, "utterance_result", None)
        if final_result is None:
            return
        if not self.opening_launched:
            # A "hello" before the agent has opened is its cue to start, not a turn to answer.
            self.heard_clear_speech = False
            self.hello_done.set()
            self.run_in_background(final_result(event.utterance_idx))
            return
        response = self.active_response

        async def cancel_directed_speech() -> None:
            if self.audio_frontend is not None and not voice_confirmed:
                return
            if response is not None and self.active_response is response and not response.cancelled:
                await self.cancel_response(response)

        provider_task = asyncio.create_task(final_result(event.utterance_idx))
        transcript_task = asyncio.create_task(
            filter_backchannel_result(
                provider_task,
                agent_was_speaking=self.server_agent_was_speaking,
                response_was_active=self.server_response_was_active,
                configured=opening_backchannels(settings, response),
                fallback_language=self.language,
                on_directed_speech=cancel_directed_speech,
                agent_asked_question=lambda: bool(response and response.text.rstrip().endswith("?")),
                never_an_answer=settings.opening_backchannels if response and response.opening else "",
                agent_text=lambda: response.text if response else "",
            )
        )
        ended_at = time.monotonic()
        if self.response_running(response):
            self.pending_transcript_tasks.append(transcript_task)
        else:
            source_pcm = self.combine_pending_audio() or None
            tasks = self.collect_transcript_tasks(transcript_task)
            # Speculate only when this utterance alone makes up the turn, so its partial
            # is a guess at the whole final.
            speculative = (
                partial_text
                if settings.feature_speculative_decide and source_pcm is None and tasks == [transcript_task]
                else None
            )
            self.launch_response(source_pcm, tasks, speech_ended_at=ended_at, speculative_text=speculative)

    def open_call(self) -> None:
        if self.opening_launched or self.closing or self.session_end.is_set():
            return
        self.opening_launched = True
        self.launch_response(None)
        self.run_in_background(self.watch_silence())

    async def open_after_hello(self) -> None:
        """Give the line a moment to open and, on calls we placed, let the person say hello first."""
        settings = self.settings
        lead = settings.greeting_lead_ms / 1000
        await asyncio.sleep(lead)
        placed_by_us = (agent_spec(self.meta) or {}).get("direction") != "inbound"
        wait = settings.greeting_hello_wait_ms / 1000 - lead if placed_by_us else 0
        if wait > 0 and not self.hello_done.is_set():
            with suppress(asyncio.TimeoutError):
                await asyncio.wait_for(self.hello_done.wait(), timeout=wait)
        if placed_by_us:
            # Never start over someone mid-sentence: a business greeting ("Good morning, Monarch
            # Industries, Giselle speaking") runs well past a "hello". Open at their pause, but
            # not later than the cap, so a noisy line cannot hold the opening back for good.
            deadline = time.monotonic() + OPENING_HOLD_MAX_SECONDS
            while self.caller_speaking() and time.monotonic() < deadline and not self.opening_launched:
                await asyncio.sleep(0.05)
        self.open_call()

    async def handle_caller_audio(self, pcm16: bytes) -> None:
        if not pcm16:
            return
        if self.setup_task is not None:
            # Caller audio queues here for the moment speech services are still connecting.
            await self.setup_task
        if self.audio_frontend is None:
            await self.handle_audio_frame(pcm16)
        else:
            for frame, score, speech_ms in await asyncio.to_thread(self.audio_frontend.push, pcm16):
                await self.handle_audio_frame(frame, score, speech_ms)

    async def handle_audio_frame(self, pcm16: bytes, speech_score: float | None = None, speech_ms: int = 0) -> None:
        settings, stt, vad = self.settings, self.stt, self.vad
        response = self.active_response
        if speech_score is not None and speech_ms >= settings.neural_barge_in_ms:
            self.caller_voice_confirmed = True
            self.last_voice_at = time.monotonic()
        if (
            speech_score is not None
            and response is not None
            and not response.cancelled
            and self.response_running(response)
            and response.phase != "complete"
            and voice_barge_in_due(
                settings,
                speech_ms,
                # Without live words to read (no server endpointing), voice alone has to decide.
                hold=self.server_endpointing and response.audio_active,
                caller_took_floor=self.server_caller_took_floor,
                backchannel_so_far=self.server_backchannel_candidate,
                thinking=not response.audio_active,
            )
        ):
            response.barge_in_onset_at = time.monotonic() - speech_ms / 1000
            await self.cancel_response(response)
        if self.server_endpointing:
            await stt.send_audio(pcm16)
            return
        frame_ms = max(1, round(len(pcm16) / 32))
        mark = vad.push(
            pcm16,
            frame_ms=frame_ms,
            speech_detected=(speech_score >= settings.neural_vad_threshold) if speech_score is not None else None,
        )
        if not vad.in_speech and mark != "start":
            self.pre_roll.append(pcm16)
        if mark == "start":
            self.hello_started = self.hello_started or not self.opening_launched
            for frame in self.pre_roll:
                self.utterance.extend(frame)
                if self.realtime_stt:
                    await stt.send_audio(frame)
            self.pre_roll.clear()
            self.utterance.extend(pcm16)
            if self.realtime_stt:
                await stt.send_audio(pcm16)
        elif vad.in_speech:
            self.utterance.extend(pcm16)
            if self.realtime_stt:
                await stt.send_audio(pcm16)
        response = self.active_response
        if (
            response is not None
            and not response.cancelled
            and self.response_running(response)
            and response.phase != "complete"
            and not self.barge_in_confirmed
            and vad.in_speech
            and vad.speech_run_ms
            >= (settings.neural_barge_in_ms if self.audio_frontend is not None else settings.vad_barge_in_min_ms)
        ):
            self.barge_in_confirmed = True
            await self.cancel_response(response)
        if len(self.utterance) >= self.max_utterance_bytes:
            mark = "end"
        if mark == "end" and self.utterance:
            completed_audio = bytes(self.utterance)
            transcript_task = await seal_streaming_utterance(stt) if self.realtime_stt else None
            self.reset_listen_state()
            if not self.opening_launched:
                # A "hello" before the agent has opened is its cue to start, not a turn to answer.
                self.hello_done.set()
                if transcript_task is not None:
                    transcript_task.add_done_callback(lambda done: done.cancelled() or done.exception())
                return
            response = self.active_response
            if len(completed_audio) / 32 >= settings.unclear_min_speech_ms and not (
                response is not None and response.audio_active
            ):
                self.heard_clear_speech = True
            if response is not None and not response.cancelled and self.response_running(response):
                self.pending_utterances.append(completed_audio)
                if transcript_task is not None:
                    self.pending_transcript_tasks.append(transcript_task)
            else:
                self.launch_response(
                    self.combine_pending_audio(completed_audio),
                    self.collect_transcript_tasks(transcript_task),
                    speech_ended_at=time.monotonic(),
                )

    # ---- the socket -----------------------------------------------------------------------

    async def handle_browser_message(self, message: dict[str, Any]) -> bool:
        """Handle one browser message; False ends the call."""
        text_message = message.get("text")
        binary = message.get("bytes")
        if text_message is not None:
            try:
                payload = json.loads(text_message)
            except json.JSONDecodeError:
                return True
            event_name = payload.get("event")
            if event_name == "start" and not self.started:
                self.started = True
                self.launch_response(None)
                self.run_in_background(self.watch_silence())
            elif event_name == "stop":
                self.closing = True
                return False
            return True
        if not self.started or not isinstance(binary, (bytes, bytearray)):
            return True
        pcm = bytes(binary)
        if len(pcm) < 4 or len(pcm) % 2:
            return True
        await self.handle_caller_audio(pcm)
        return True

    async def handle_telephony_message(self, message: dict[str, Any]) -> bool:
        """Handle one phone-network message; False ends the call."""
        transport = self.transport
        assert isinstance(transport, TelephonyTransport)
        data = message.get("text") or message.get("bytes")
        if isinstance(data, (bytes, bytearray)):
            await self.handle_caller_audio(transport.decode_binary(bytes(data)))
            return True
        if not isinstance(data, str):
            return True
        try:
            payload = json.loads(data)
        except json.JSONDecodeError:
            return True
        event_name = str(payload.get("event") or "")
        if event_name == "start":
            transport.start(payload)
            self.stream_started.set()
            if not self.greeting_sent:
                self.greeting_sent = True
                if self.settings.greeting_lead_ms <= 0 and self.settings.greeting_hello_wait_ms <= 0:
                    self.open_call()
                else:
                    self.run_in_background(self.open_after_hello())
        elif event_name == "media":
            await self.handle_caller_audio(transport.decode_media(payload))
        elif event_name in {"mark", "playedStream"}:
            response = self.active_response
            mark_name = str(payload.get("name") or (payload.get("mark") or {}).get("name") or "")
            if response is not None and response.turn_id == mark_name:
                response.playback_finished.set()
        elif event_name == "clearedAudio":
            response = self.active_response
            if response is not None and response.playback_stopped_at is None:
                response.playback_stopped_at = time.monotonic()
        elif event_name in {"stop", "closed"}:
            return False
        return True

    async def receive_loop(self) -> None:
        handle = self.handle_browser_message if self.browser else self.handle_telephony_message
        self.end_waiter = asyncio.create_task(self.session_end.wait())
        activity_iter = self.stt.activity_events() if self.server_endpointing else None
        if activity_iter is not None:
            self.activity_task = asyncio.create_task(anext(activity_iter))
        while time.monotonic() < self.deadline and not self.session_end.is_set():
            if self.receive_task is None:
                self.receive_task = asyncio.create_task(self.transport.receive())
            receive_task = self.receive_task
            waiters: set[asyncio.Task[Any]] = {receive_task, self.end_waiter}
            if self.activity_task is not None:
                waiters.add(self.activity_task)
            done, _ = await asyncio.wait(
                waiters,
                timeout=max(0.1, self.deadline - time.monotonic()),
                return_when=asyncio.FIRST_COMPLETED,
            )
            if self.end_waiter in done:
                receive_task.cancel()
                with suppress(asyncio.CancelledError):
                    await receive_task
                break
            if self.activity_task is not None and self.activity_task in done:
                try:
                    activity = self.activity_task.result()
                except StopAsyncIteration:
                    self.activity_task = None
                else:
                    await self.handle_stt_activity(activity)
                    self.activity_task = (
                        asyncio.create_task(anext(activity_iter)) if activity_iter is not None else None
                    )
            if receive_task not in done:
                if not done:
                    receive_task.cancel()
                    with suppress(asyncio.CancelledError):
                        await receive_task
                    break
                continue
            message = receive_task.result()
            self.receive_task = None
            if message.get("type") == "websocket.disconnect":
                self.disconnected = True
                self.closing = self.closing or self.browser
                break
            if not await handle(message):
                break

    def start_greeting_decide(self) -> None:
        """Ask for the opening line now, so it is ready when the line opens (unless prepared)."""
        if self.prepared is None:
            self.greeting_decide = asyncio.create_task(
                self.control.decide(self.call_id, None, None, self.language, **decide_extras(self.meta, None))
            )

    async def decide_opening(self) -> dict[str, Any]:
        task, self.greeting_decide = self.greeting_decide, None
        if task is not None:
            return await task
        return await self.control.decide(
            self.call_id, None, None, self.language, **decide_extras(self.meta, None)
        )

    async def run(self) -> None:
        self.start_greeting_decide()
        if self.browser:
            await self.start_browser_speech()
        else:
            # Speech services connect alongside the greeting, not before it.
            self.setup_task = asyncio.create_task(self.finish_telephony_setup())
            self.connected_at = time.monotonic()
            self.setup_task.add_done_callback(self.setup_finished)
        try:
            if self.browser:
                await self.transport.send_json({"event": "session", "state": "connected", "sampleRate": 16000})
            elif self.prepared is not None:
                self.verify_task = asyncio.create_task(self.verify_prepared_session())
            await self.receive_loop()
            if self.browser:
                self.closing = True
                self.end_waiter.cancel()
                with suppress(asyncio.CancelledError):
                    await self.end_waiter
                if not self.disconnected:
                    with suppress(Exception):
                        await self.transport.send_json({"event": "session", "state": "ended"})
        except Exception as exc:
            if not self.browser:
                await self.report_failure("session_failed", exc)
            raise
        finally:
            await self.close()

    async def close(self) -> None:
        self.closing = True
        if not self.browser:
            await self.flush_unheard_opt_out()
        for pending_task in (
            self.receive_task,
            self.end_waiter,
            self.activity_task,
            self.barge_timer,
            self.verify_task,
            self.greeting_decide,
        ):
            if pending_task is not None and not pending_task.done():
                pending_task.cancel()
                with suppress(asyncio.CancelledError):
                    await pending_task
        if self.greeting_decide is not None and not self.greeting_decide.cancelled():
            self.greeting_decide.exception()  # An unused opening that failed is not an error.
        response = self.active_response
        if self.response_running(response):
            await self.cancel_response(response, notify_client=False)
            with suppress(asyncio.CancelledError, Exception):
                await response.task
        orphaned_transcripts = list(self.deferred_transcript_tasks) + list(self.pending_transcript_tasks)
        for task in orphaned_transcripts:
            if not task.done():
                task.cancel()
        if orphaned_transcripts:
            await asyncio.gather(*orphaned_transcripts, return_exceptions=True)
        if self.background_tasks:
            await asyncio.gather(*list(self.background_tasks), return_exceptions=True)
        if self.setup_task is not None:
            await asyncio.gather(self.setup_task, return_exceptions=True)
        if self.audio_frontend is not None:
            self.audio_frontend.close()
        await self.stt.close()
        await persist_session_usage(
            self.control,
            self.stt,
            organisation_id=self.org_id,
            call_id=self.call_id,
            tts_provider=tts_provider_name(self.tts),
            tts_characters=self.tts_characters,
        )
        await self.tts.close()
        await self.control.mark_ended(self.call_id)
        close_control = getattr(self.control, "aclose", None)
        if close_control is not None:
            await close_control()


async def run_browser_media(ws: WebSocket, token: str, settings: Settings) -> None:
    """Run a first-party browser voice rehearsal over 16 kHz mono PCM."""
    control = ControlClient(settings)
    meta = await control.session_by_token(token)
    settings = settings_for_session(settings, meta)
    settings.assert_live()
    stt = create_stt(settings)
    tts = create_tts(settings)
    audio_frontend = await asyncio.to_thread(create_audio_frontend, settings)
    session = CallSession(
        BrowserTransport(ws), token, settings, control=control, meta=meta, stt=stt, tts=tts, audio_frontend=audio_frontend
    )
    await session.run()


async def run_exotel_media(ws: WebSocket, token: str, settings: Settings) -> None:
    await run_telephony_media(ws, token, settings)


async def run_telnyx_media(ws: WebSocket, token: str, settings: Settings) -> None:
    from realtime.telnyx import TelnyxMediaSocket

    await run_telephony_media(TelnyxMediaSocket(ws), token, settings, provider="telnyx")


async def run_plivo_media(ws: WebSocket, token: str, settings: Settings) -> None:
    from realtime.plivo import PlivoMediaSocket

    await run_telephony_media(PlivoMediaSocket(ws), token, settings, provider="plivo")


async def build_prepared_greeting(token: str, settings: Settings) -> PreparedGreeting | None:
    return await _greeting.build_prepared_greeting(token, settings, ControlClient, create_tts)


def prepare_greeting(token: str, settings: Settings) -> bool:
    """Make the opening line while the phone rings, so it can play the moment someone answers."""
    return _greeting.prepare_greeting(token, settings, ControlClient, create_tts)


async def run_telephony_media(
    ws: WebSocket,
    token: str,
    settings: Settings,
    provider: str = "exotel",
) -> None:
    control = ControlClient(settings)
    # A greeting prepared at dial time already holds the session, so answering waits on no network call.
    prepared = await claim_prepared_greeting(token)
    meta = prepared.meta if prepared else await control.session_by_token(token)
    settings = settings_for_session(settings, meta)
    settings.assert_live()
    stt = create_stt(settings)
    tts = create_tts(settings)
    session = meta.get("session") or {}
    if provider in {"telnyx", "plivo"} and (
        session.get("provider") != provider or session.get("reconciliationState") == "closed"
    ):
        raise RuntimeError(f"invalid_{provider}_session")
    call_session = CallSession(
        TelephonyTransport(ws, provider, session),
        token,
        settings,
        control=control,
        meta=meta,
        stt=stt,
        tts=tts,
        prepared=prepared,
        provider=provider,
    )
    await call_session.run()


def local_decide(call_id: str, caller_text: str | None, language: str = "en-IN"):
    """Offline helper used by unit tests. Live calls go through ControlClient."""
    state = initial_state(call_id, language)
    return decide_turn(state, caller_text)
