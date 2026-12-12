import asyncio
import base64
import json
import time
from collections import deque

import pytest

import realtime.runtime as runtime
from realtime.adapters.base import AudioChunk, TranscriptEvent
from realtime.config import Settings
from realtime.adapters.fake import FakeSTT
from realtime.goal import OPT_OUT, decide_turn, initial_state
from realtime.bargein import dead_air_action, handle_barge_in
from realtime.adapters.sarvam import parse_sarvam_event
from realtime.runtime import EnergyVad, session_tts_voice, transcribe_utterance


def test_disclosure_then_opt_out():
    state = initial_state("call1")
    first = decide_turn(state)
    assert first.action == "ACKNOWLEDGE"
    assert "AI assistant" in first.speech_text
    second = decide_turn(state, "please do not call me")
    assert second.action == "OPT_OUT"
    assert state.policy_state == "OPTED_OUT"


def test_rating_confirmation():
    state = initial_state("call1")
    decide_turn(state)
    decide_turn(state, "yes")
    confirm = decide_turn(state, "four")
    assert confirm.action == "CONFIRM_VALUE"
    assert confirm.requires_confirmation


def test_barge_in_stops_playback():
    result = handle_barge_in(True, "turn_1", 140)
    assert result.stopped_playback is True
    assert result.cancelled_tts is True
    assert result.onset_to_stop_ms <= 200


def test_dead_air():
    assert dead_air_action(1300, False) == "latency_warning"
    assert dead_air_action(2100, True) == "filler_clip"


def test_session_tts_voice_uses_playground_speaker_and_pace():
    settings = Settings(sarvam_tts_speaker="priya")
    speaker, pace = session_tts_voice({"ttsSpeaker": "simran", "ttsPace": 1.15}, settings)
    assert speaker == "simran"
    assert pace == 1.15
    fallback_speaker, fallback_pace = session_tts_voice({}, settings)
    assert fallback_speaker == "priya"
    assert fallback_pace == 1.0


def test_sarvam_event_parse():
    event = parse_sarvam_event({"type": "final", "transcript": "Haan, boliye.", "language_code": "hi-IN"})
    assert event.is_final
    assert event.text.startswith("Haan")


def test_transcribe_utterance_survives_provider_errors():
    class ExplodingSTT:
        async def transcribe_utterance(self, pcm, sample_rate=16000):
            raise RuntimeError("sarvam 400")

    event = __import__("asyncio").run(transcribe_utterance(ExplodingSTT(), b"\x00\x01" * 2000))
    assert isinstance(event, TranscriptEvent)
    assert event.text == ""
    assert event.is_final is True


def test_browser_voice_vad_closes_an_utterance():
    vad = EnergyVad(0.02, 0.01, min_speech_ms=40, end_silence_ms=60)
    speech = (1200).to_bytes(2, "little", signed=True) * 320
    silence = b"\x00\x00" * 320
    assert vad.push(speech) == "continue"
    assert vad.push(speech) == "start"
    assert vad.in_speech is True
    assert vad.push(silence) == "continue"
    assert vad.push(silence) == "continue"
    assert vad.push(silence) == "end"
    assert vad.in_speech is False
    vad.reset()
    assert vad.in_speech is False
    assert vad.speech_ms == 0
    assert vad.silence_ms == 0


def test_browser_voice_vad_endpoints_early_for_speculative_processing():
    vad = EnergyVad(0.02, 0.01, min_speech_ms=40, end_silence_ms=450)
    speech = (4000).to_bytes(2, "little", signed=True) * 320
    silence = b"\x00\x00" * 320

    assert vad.push(speech) == "continue"
    assert vad.push(speech) == "start"
    assert vad.in_speech is True
    for _ in range(22):
        assert vad.push(silence) == "continue"
    assert vad.push(silence) == "end"
    assert vad.in_speech is False


class QueueWebSocket:
    def __init__(self) -> None:
        self.incoming: asyncio.Queue[dict] = asyncio.Queue()
        self.sent: list[tuple[str, object, float]] = []
        self.changed = asyncio.Condition()

    async def receive(self):
        return await self.incoming.get()

    async def send_json(self, payload):
        async with self.changed:
            self.sent.append(("json", payload, time.monotonic()))
            self.changed.notify_all()

    async def send_bytes(self, payload):
        async with self.changed:
            self.sent.append(("bytes", payload, time.monotonic()))
            self.changed.notify_all()

    async def push_json(self, payload: dict) -> None:
        await self.incoming.put({"text": json.dumps(payload)})

    async def push_frames(self, frame: bytes, count: int) -> None:
        for _ in range(count):
            await self.incoming.put({"bytes": frame})

    async def wait_json(self, event: str, *, after: int = 0, timeout: float = 1.0) -> tuple[int, dict, float]:
        def match():
            for index, (kind, payload, sent_at) in enumerate(self.sent[after:], start=after):
                if kind == "json" and isinstance(payload, dict) and payload.get("event") == event:
                    return index, payload, sent_at
            return None

        async with self.changed:
            result = await asyncio.wait_for(self.changed.wait_for(lambda: match() is not None), timeout)
            assert result
            matched = match()
            assert matched is not None
            return matched


class RecordingSTT:
    def __init__(self, block_first: bool = False) -> None:
        self.block_first = block_first
        self.calls: list[bytes] = []
        self.block_started = asyncio.Event()
        self.block_cancelled = asyncio.Event()

    async def start(self, config) -> None:
        self.config = config

    async def transcribe_utterance(self, pcm: bytes, sample_rate: int = 16000) -> TranscriptEvent:
        index = len(self.calls)
        self.calls.append(pcm)
        if index == 0 and self.block_first:
            self.block_started.set()
            try:
                await asyncio.Event().wait()
            except asyncio.CancelledError:
                self.block_cancelled.set()
                raise
        text = "first fragment" if index == 0 else "combined continuation"
        return TranscriptEvent(text=text, is_final=True, language=self.config.language, confidence=0.9)

    async def close(self) -> None:
        return None


class StreamingRecordingSTT:
    realtime_streaming = True

    def __init__(self) -> None:
        self.current: list[bytes] = []
        self.utterances: list[bytes] = []

    async def start(self, config) -> None:
        self.config = config

    async def send_audio(self, pcm: bytes) -> None:
        self.current.append(pcm)

    async def seal_utterance(self):
        utterance = b"".join(self.current)
        self.current.clear()
        self.utterances.append(utterance)

        async def final():
            return TranscriptEvent(
                text="streamed words",
                is_final=True,
                language=self.config.language,
                confidence=0.9,
            )

        return asyncio.create_task(final())

    async def close(self) -> None:
        return None


class ServerVadRecordingSTT:
    realtime_streaming = True
    server_endpointing = True

    def __init__(self) -> None:
        self.audio: list[bytes] = []
        self.activity: asyncio.Queue[object] = asyncio.Queue()
        self.results: dict[int, asyncio.Future[TranscriptEvent]] = {}
        self.prompts: list[str] = []

    async def start(self, config) -> None:
        self.config = config

    async def send_audio(self, pcm: bytes) -> None:
        self.audio.append(pcm)

    async def emit(self, kind: str, utterance_idx: int, text: str = "") -> None:
        if kind == "speech_start":
            self.results[utterance_idx] = asyncio.get_running_loop().create_future()
        await self.activity.put(
            runtime.SpeechActivityEvent(
                kind=kind,
                utterance_idx=utterance_idx,
                text=text,
            )
        )

    async def finish(self, utterance_idx: int, text: str) -> None:
        self.results[utterance_idx].set_result(
            TranscriptEvent(
                text=text,
                is_final=True,
                language=self.config.language,
                confidence=0.9,
            )
        )

    async def utterance_result(self, utterance_idx: int) -> TranscriptEvent:
        return await self.results[utterance_idx]

    async def activity_events(self):
        while True:
            event = await self.activity.get()
            yield event

    async def update_prompt(self, prompt: str) -> None:
        self.prompts.append(prompt)

    async def close(self) -> None:
        return None


class RecordingTTS:
    provider_name = "fake"

    def __init__(self, frame_counts: list[int] | None = None) -> None:
        self.frame_counts = deque(frame_counts or [1])
        self.cancelled: list[str] = []
        self.cancel_called = asyncio.Event()

    async def start(self, config) -> None:
        self.config = config

    async def synthesize(self, text: str, turn_id: str):
        count = self.frame_counts.popleft() if self.frame_counts else 1
        yield AudioChunk(pcm16=b"\x00\x00" * 320 * count, sample_rate=16000, turn_id=turn_id)

    async def cancel(self, turn_id: str) -> None:
        self.cancelled.append(turn_id)
        self.cancel_called.set()

    async def close(self) -> None:
        return None


class IncrementalRecordingTTS(RecordingTTS):
    def __init__(self) -> None:
        super().__init__([1, 1])
        self.text_chunks: list[str] = []
        self.generated_before_final = asyncio.Event()

    async def synthesize_stream(self, text_chunks, turn_id: str):
        async for text in text_chunks:
            self.text_chunks.append(text)
            if len(self.text_chunks) == 1:
                self.generated_before_final.set()
                yield AudioChunk(
                    pcm16=b"\x00\x00" * 320,
                    sample_rate=16000,
                    turn_id=turn_id,
                )
        yield AudioChunk(
            pcm16=b"\x00\x00" * 320,
            sample_rate=16000,
            turn_id=turn_id,
        )


class RecordingControl:
    def __init__(self, block_first_caller_decide: bool = False) -> None:
        self.block_first_caller_decide = block_first_caller_decide
        self.calls: list[tuple[str | None, dict | None]] = []
        self.block_started = asyncio.Event()
        self.block_cancelled = asyncio.Event()
        self.ended = False

    async def session_by_token(self, token: str):
        return {
            "call": {"id": "call-test", "organisationId": ""},
            "session": {"rawConfigJson": {"languageProfile": "en-IN"}},
        }

    async def decide(self, call_id: str, caller_text: str | None, state: dict | None, language: str):
        self.calls.append((caller_text, state))
        if caller_text == "first fragment" and self.block_first_caller_decide:
            self.block_started.set()
            try:
                await asyncio.Event().wait()
            except asyncio.CancelledError:
                self.block_cancelled.set()
                raise
        if caller_text is None:
            next_state = {
                "recentTurns": [{"id": "agent-greeting", "speaker": "agent", "text": "hello", "interrupted": False}],
                "interruptedTurnIds": [],
            }
            speech = "hello"
        else:
            next_state = state or {"recentTurns": [], "interruptedTurnIds": []}
            speech = "reply"
        return {"state": next_state, "decision": {"speech_text": speech, "action": "CONTINUE"}}

    async def persist_trace(self, *args, **kwargs) -> None:
        return None

    async def persist_turns(self, *args, **kwargs) -> None:
        return None

    async def mark_ended(self, call_id: str) -> None:
        self.ended = True


class StreamingDecisionControl(RecordingControl):
    def __init__(self, tts: IncrementalRecordingTTS) -> None:
        super().__init__()
        self.tts = tts
        self.stream_calls = 0

    async def session_by_token(self, token: str):
        meta = await super().session_by_token(token)
        meta["goal"] = {"goal_type": "open_conversation", "fields": []}
        return meta

    async def decide_stream(self, call_id: str, caller_text: str, state, language: str):
        self.stream_calls += 1
        yield {"event": "speech_delta", "text": "fast "}
        await asyncio.wait_for(self.tts.generated_before_final.wait(), 1)
        yield {"event": "speech_delta", "text": "reply"}
        next_state = state or {"recentTurns": [], "interruptedTurnIds": []}
        yield {
            "event": "final",
            "result": {
                "state": next_state,
                "decision": {"speech_text": "fast reply", "action": "CONTINUE"},
            },
        }


def browser_test_settings() -> Settings:
    return Settings(
        app_env="test",
        allow_fake_providers=True,
        speech_provider="fake",
        tts_provider="fake",
        max_call_duration_seconds=5,
        vad_start_threshold=0.02,
        vad_stop_threshold=0.01,
        vad_min_speech_ms=40,
        vad_end_silence_ms=60,
        vad_browser_end_silence_ms=60,
        vad_browser_commit_grace_ms=60,
        vad_browser_short_utterance_ms=0,
        vad_browser_short_end_silence_ms=60,
        vad_barge_in_min_ms=40,
        greeting_lead_ms=0,
        greeting_hello_wait_ms=0,
    )


async def start_runtime(monkeypatch, stt, tts, control, settings=None, *, wait_listening=True):
    ws = QueueWebSocket()
    monkeypatch.setattr(runtime, "create_stt", lambda settings: stt)
    monkeypatch.setattr(runtime, "create_tts", lambda settings: tts)
    monkeypatch.setattr(runtime, "ControlClient", lambda settings: control)
    task = asyncio.create_task(runtime.run_browser_media(ws, "token", settings or browser_test_settings()))
    await ws.wait_json("session")
    await ws.push_json({"event": "start"})
    if wait_listening:
        await ws.wait_json("listening")
    return ws, task


async def _assert_thinking_barge_in_replaces_stale_response(monkeypatch, blocked_phase):
    stt = RecordingSTT(block_first=blocked_phase == "stt")
    tts = RecordingTTS([1, 1])
    control = RecordingControl(block_first_caller_decide=blocked_phase == "decide")
    ws, task = await start_runtime(monkeypatch, stt, tts, control)
    speech = (4000).to_bytes(2, "little", signed=True) * 320
    silence = b"\x00\x00" * 320
    response_start = len(ws.sent)

    await ws.push_frames(speech, 2)
    await ws.push_frames(silence, 3)
    blocker = stt if blocked_phase == "stt" else control
    await asyncio.wait_for(blocker.block_started.wait(), 1)
    await ws.push_frames(speech, 2)
    await asyncio.wait_for(blocker.block_cancelled.wait(), 1)
    await ws.push_frames(silence, 3)
    await ws.wait_json("transcript", after=response_start)
    await ws.push_json({"event": "stop"})
    await asyncio.wait_for(task, 1)

    caller_transcripts = [
        payload["text"]
        for kind, payload, _ in ws.sent[response_start:]
        if kind == "json" and isinstance(payload, dict) and payload.get("event") == "transcript" and payload.get("speaker") == "caller"
    ]
    assert caller_transcripts == ["combined continuation"]
    assert len(stt.calls) == 2
    assert len(stt.calls[1]) > len(stt.calls[0])
    assert not [
        payload
        for kind, payload, _ in ws.sent[response_start:]
        if kind == "json" and isinstance(payload, dict) and payload.get("event") == "audio-cancel"
    ]


@pytest.mark.parametrize("blocked_phase", ["stt", "decide"])
def test_thinking_barge_in_keeps_receiving_and_replaces_stale_response(monkeypatch, blocked_phase):
    asyncio.run(_assert_thinking_barge_in_replaces_stale_response(monkeypatch, blocked_phase))


async def _assert_natural_pause_cancels_speculative_response(monkeypatch):
    stt = RecordingSTT()
    tts = RecordingTTS([1, 1])
    control = RecordingControl()
    settings = browser_test_settings()
    settings.vad_browser_commit_grace_ms = 200
    ws, task = await start_runtime(monkeypatch, stt, tts, control, settings)
    speech = (4000).to_bytes(2, "little", signed=True) * 320
    silence = b"\x00\x00" * 320
    response_start = len(ws.sent)

    await ws.push_frames(speech, 2)
    await ws.push_frames(silence, 3)
    _, _, _ = await ws.wait_json("thinking", after=response_start)
    await ws.push_frames(speech, 2)
    await ws.push_frames(silence, 3)
    await ws.wait_json("transcript", after=response_start)
    await ws.push_json({"event": "stop"})
    await asyncio.wait_for(task, 1)

    caller_transcripts = [
        payload["text"]
        for kind, payload, _ in ws.sent[response_start:]
        if kind == "json"
        and isinstance(payload, dict)
        and payload.get("event") == "transcript"
        and payload.get("speaker") == "caller"
    ]
    assert caller_transcripts == ["combined continuation"]
    assert len(stt.calls) == 2
    assert len(stt.calls[1]) > len(stt.calls[0])


def test_natural_pause_recombines_audio_while_work_runs_speculatively(monkeypatch):
    asyncio.run(_assert_natural_pause_cancels_speculative_response(monkeypatch))


async def _assert_browser_streams_audio_before_the_local_endpoint(monkeypatch):
    stt = StreamingRecordingSTT()
    tts = RecordingTTS([1, 1])
    control = RecordingControl()
    ws, task = await start_runtime(monkeypatch, stt, tts, control)
    speech = (4000).to_bytes(2, "little", signed=True) * 320
    silence = b"\x00\x00" * 320
    response_start = len(ws.sent)

    await ws.push_frames(speech, 2)
    await ws.push_frames(silence, 3)
    _, transcript, _ = await ws.wait_json("transcript", after=response_start)
    assert transcript["speaker"] == "caller"
    assert transcript["text"] == "streamed words"
    assert len(stt.utterances) == 1
    assert len(stt.utterances[0]) >= len(speech) * 2

    await ws.push_json({"event": "stop"})
    await asyncio.wait_for(task, 1)


def test_browser_audio_is_sent_to_realtime_stt_while_the_user_speaks(monkeypatch):
    asyncio.run(_assert_browser_streams_audio_before_the_local_endpoint(monkeypatch))


async def _assert_llm_output_is_prefetched_into_streaming_tts(monkeypatch):
    stt = RecordingSTT()
    tts = IncrementalRecordingTTS()
    control = StreamingDecisionControl(tts)
    ws, task = await start_runtime(monkeypatch, stt, tts, control)
    speech = (4000).to_bytes(2, "little", signed=True) * 320
    silence = b"\x00\x00" * 320
    response_start = len(ws.sent)

    await ws.push_frames(speech, 2)
    await ws.push_frames(silence, 3)
    _, transcript, _ = await ws.wait_json("transcript", after=response_start)
    assert transcript["speaker"] == "caller"
    await ws.wait_json("audio-start", after=response_start)
    assert control.stream_calls == 1
    assert tts.text_chunks == ["fast ", "reply"]

    await ws.push_json({"event": "stop"})
    await asyncio.wait_for(task, 1)


def test_open_conversation_streams_llm_text_into_tts_before_final(monkeypatch):
    asyncio.run(_assert_llm_output_is_prefetched_into_streaming_tts(monkeypatch))


async def _assert_server_vad_drives_barge_in_and_turn_end(monkeypatch):
    stt = ServerVadRecordingSTT()
    tts = RecordingTTS([50, 1])
    control = RecordingControl()
    settings = browser_test_settings()
    settings.vad_barge_in_confirm_ms = 180
    ws, task = await start_runtime(
        monkeypatch,
        stt,
        tts,
        control,
        settings,
        wait_listening=False,
    )
    _, greeting, _ = await ws.wait_json("audio-start")

    silence = b"\x00\x00" * 320
    await ws.push_frames(silence, 1)
    for _ in range(20):
        if stt.audio:
            break
        await asyncio.sleep(0)
    assert stt.audio == [silence]

    await stt.emit("speech_start", 7)
    await stt.emit("partial", 7, "please stop")
    cancel_index, cancelled, _ = await ws.wait_json("audio-cancel")
    assert cancelled["turnId"] == greeting["turnId"]
    await stt.emit("speech_end", 7)
    await stt.finish(7, "please stop")
    _, transcript, _ = await ws.wait_json("transcript", after=cancel_index)
    assert transcript["speaker"] == "caller"
    assert transcript["text"] == "please stop"
    await ws.push_json({"event": "stop"})
    await asyncio.wait_for(task, 1)


def test_sarvam_server_vad_streams_silence_and_drives_barge_in(monkeypatch):
    asyncio.run(_assert_server_vad_drives_barge_in_and_turn_end(monkeypatch))


async def _assert_server_vad_preserves_short_backchannel(monkeypatch):
    stt = ServerVadRecordingSTT()
    tts = RecordingTTS([50])
    control = RecordingControl()
    ws, task = await start_runtime(
        monkeypatch,
        stt,
        tts,
        control,
        wait_listening=False,
    )
    audio_start_index, _, _ = await ws.wait_json("audio-start")

    await stt.emit("speech_start", 9)
    await stt.emit("partial", 9, "haan")
    await stt.emit("speech_end", 9)
    await stt.finish(9, "haan")
    await asyncio.sleep(0.05)

    assert not [
        payload
        for kind, payload, _ in ws.sent[audio_start_index:]
        if kind == "json" and isinstance(payload, dict) and payload.get("event") == "audio-cancel"
    ]
    assert [text for text, _ in control.calls if text is not None] == []
    await ws.push_json({"event": "stop"})
    await asyncio.wait_for(task, 1)


def test_sarvam_server_vad_does_not_interrupt_for_backchannels(monkeypatch):
    asyncio.run(_assert_server_vad_preserves_short_backchannel(monkeypatch))


async def _assert_speaking_barge_in_cancels_audio(monkeypatch):
    stt = RecordingSTT()
    tts = RecordingTTS([50, 1])
    control = RecordingControl()
    ws = QueueWebSocket()
    monkeypatch.setattr(runtime, "create_stt", lambda settings: stt)
    monkeypatch.setattr(runtime, "create_tts", lambda settings: tts)
    monkeypatch.setattr(runtime, "ControlClient", lambda settings: control)
    task = asyncio.create_task(runtime.run_browser_media(ws, "token", browser_test_settings()))
    await ws.wait_json("session")
    await ws.push_json({"event": "start"})
    _, audio_start, _ = await ws.wait_json("audio-start")
    speech = (4000).to_bytes(2, "little", signed=True) * 320
    silence = b"\x00\x00" * 320

    await ws.push_frames(speech, 2)
    confirmed_at = time.monotonic()
    cancel_index, cancelled, cancelled_at = await ws.wait_json("audio-cancel")
    await asyncio.wait_for(tts.cancel_called.wait(), 1)
    await ws.push_frames(silence, 3)
    transcript_index, _, _ = await ws.wait_json("transcript", after=cancel_index)
    await ws.wait_json("listening", after=transcript_index)
    await ws.push_json({"event": "stop"})
    await asyncio.wait_for(task, 1)

    binary_before_cancel = sum(1 for kind, _, _ in ws.sent[:cancel_index] if kind == "bytes")
    assert cancelled["turnId"] == audio_start["turnId"] == "turn_1"
    assert cancelled_at - confirmed_at < 0.2
    assert tts.cancelled == ["turn_1"]
    assert binary_before_cancel < 50
    assert stt.calls
    caller_states = [state for text, state in control.calls if text is not None]
    assert caller_states
    assert caller_states[-1]["interruptedTurnIds"] == ["agent-greeting"]
    assert caller_states[-1]["recentTurns"][-1]["interrupted"] is True


def test_speaking_barge_in_cancels_paced_audio_and_preserves_new_speech(monkeypatch):
    asyncio.run(_assert_speaking_barge_in_cancels_audio(monkeypatch))


async def _assert_exotel_voicebot_clears_buffered_audio_on_barge_in(monkeypatch, provider="exotel"):
    stt = RecordingSTT()
    tts = RecordingTTS([50, 1])
    control = RecordingControl()
    ws = QueueWebSocket()
    monkeypatch.setattr(runtime, "create_stt", lambda settings: stt)
    monkeypatch.setattr(runtime, "create_tts", lambda settings: tts)
    monkeypatch.setattr(runtime, "ControlClient", lambda settings: control)
    # The caller heard the greeting before speaking over it.
    monkeypatch.setattr(runtime, "phone_heard_text", lambda response, now: response.text)
    if provider == "telnyx":
        original_session = control.session_by_token

        async def telnyx_session(token):
            meta = await original_session(token)
            meta["session"].update({"provider": "telnyx", "providerCallId": "v3:call-test"})
            return meta

        control.session_by_token = telnyx_session
    runner = runtime.run_telnyx_media if provider == "telnyx" else runtime.run_exotel_media
    task = asyncio.create_task(runner(ws, "token", browser_test_settings()))

    await ws.push_json(
        {
            "event": "start",
            ("stream_id" if provider == "telnyx" else "stream_sid"): "stream-1",
            "start": {
                "call_control_id": "v3:call-test",
                "media_format": {"encoding": "PCMU" if provider == "telnyx" else "raw", "sample_rate": "8000"},
            },
        }
    )
    mark_index, greeting_mark, _ = await ws.wait_json("mark")
    expected_mark = {"event": "mark", "mark": {"name": "turn_1"}}
    if provider == "exotel":
        expected_mark["stream_sid"] = "stream-1"
    assert greeting_mark == expected_mark

    speech = (4000).to_bytes(2, "little", signed=True) * 800
    silence = b"\x00\x00" * 800
    if provider == "telnyx":
        speech = runtime.audioop.lin2ulaw(speech, 2)
        silence = runtime.audioop.lin2ulaw(silence, 2)
    await ws.push_json(
        {
            "event": "media",
            "stream_sid": "stream-1",
            "media": {"payload": base64.b64encode(speech).decode("ascii")},
        }
    )
    clear_index, clear, _ = await ws.wait_json("clear", after=mark_index)
    assert clear == ({"event": "clear"} if provider == "telnyx" else {"event": "clear", "stream_sid": "stream-1"})
    await asyncio.wait_for(tts.cancel_called.wait(), 1)

    await ws.push_json(
        {
            "event": "media",
            "stream_sid": "stream-1",
            "media": {"payload": base64.b64encode(silence).decode("ascii")},
        }
    )
    _, second_mark, _ = await ws.wait_json("mark", after=clear_index)
    if provider == "exotel":
        assert second_mark["stream_sid"] == "stream-1"
    else:
        assert "stream_sid" not in second_mark
    await ws.push_json({"event": "stop"})
    await asyncio.wait_for(task, 1)

    outbound_media = [
        payload
        for kind, payload, _ in ws.sent
        if kind == "json" and isinstance(payload, dict) and payload.get("event") == "media"
    ]
    assert outbound_media
    assert all((payload.get("stream_sid") == "stream-1") if provider == "exotel" else ("stream_sid" not in payload) for payload in outbound_media)
    if provider == "telnyx":
        assert all(set(payload) == {"event", "media"} for payload in outbound_media)
        assert all(len(base64.b64decode(payload["media"]["payload"])) % 160 == 0 for payload in outbound_media)
    assert all("streamSid" not in payload for payload in outbound_media)
    assert tts.cancelled[0] == "turn_1"
    caller_states = [state for text, state in control.calls if text is not None]
    assert caller_states[-1]["interruptedTurnIds"] == ["agent-greeting"]


def test_exotel_voicebot_remains_full_duplex_and_clears_playback(monkeypatch):
    asyncio.run(_assert_exotel_voicebot_clears_buffered_audio_on_barge_in(monkeypatch))


def test_telnyx_remains_full_duplex_and_clears_playback(monkeypatch):
    asyncio.run(_assert_exotel_voicebot_clears_buffered_audio_on_barge_in(monkeypatch, provider="telnyx"))


@pytest.mark.parametrize("encoding", ["audio/x-mulaw", "audio/linear16"])
def test_phone_audio_preserves_tts_samples_without_inserting_chunk_boundary_silence(encoding):
    import audioop

    class Socket:
        def __init__(self):
            self.messages = []

        async def send_json(self, message):
            self.messages.append(message)

    async def _run():
        socket = Socket()
        # Actual streaming TTS sizes: neither 100ms nor 20ms aligned at 8kHz.
        chunks = [b"\x10\x04" * 3456, b"\x20\x08" * 2304, b"\x30\x0c" * 2880]
        for pcm in chunks:
            await runtime.send_pcm_to_exotel(socket, pcm, "stream-1", encoding, 8000, asyncio.Lock())
        packets = [base64.b64decode(message["media"]["payload"]) for message in socket.messages]
        expected = b"".join(chunks)
        if "mulaw" in encoding:
            expected = audioop.lin2ulaw(expected, 2)
        assert b"".join(packets) == expected
        assert all(len(packet) <= (160 if "mulaw" in encoding else 320) for packet in packets)
        assert all(message["stream_sid"] == "stream-1" for message in socket.messages)

    asyncio.run(_run())


def test_session_uses_saved_premium_voice_and_speed():
    assert session_tts_voice({'speech': {'stack': 'workspace', 'voice': 'simran_en_customer', 'pace': 0.92}}, Settings()) == ('simran_en_customer', 0.92)


class SlowStartSTT:
    """Speech recognition that takes a while to connect, like a cold provider socket."""

    realtime_streaming = False
    server_endpointing = False

    def __init__(self, inner) -> None:
        self.inner = inner
        self.release = asyncio.Event()
        self.started = False

    async def start(self, config) -> None:
        await self.release.wait()
        self.started = True
        await self.inner.start(config)

    def __getattr__(self, name):
        return getattr(self.inner, name)


class CountingTTS:
    def __init__(self) -> None:
        self.synthesized: list[str] = []

    async def start(self, config) -> None:
        return None

    async def synthesize(self, text, turn_id):
        self.synthesized.append(text)
        yield runtime.AudioChunk(pcm16=b"\x00\x00" * 800, sample_rate=8000, turn_id=turn_id)

    async def cancel(self, turn_id) -> None:
        return None

    async def close(self) -> None:
        return None


def prepared_test_env(monkeypatch):
    control = RecordingControl()
    tts = CountingTTS()
    stt = SlowStartSTT(FakeSTT())
    monkeypatch.setattr(runtime, "create_stt", lambda settings: stt)
    monkeypatch.setattr(runtime, "create_tts", lambda settings: tts)
    monkeypatch.setattr(runtime, "ControlClient", lambda settings: control)
    return control, tts, stt


@pytest.mark.asyncio
async def test_prepared_greeting_plays_before_speech_services_finish_connecting(monkeypatch):
    control, tts, stt = prepared_test_env(monkeypatch)
    settings = browser_test_settings()
    assert runtime.prepare_greeting("token", settings)
    await asyncio.wait_for(runtime._prepared_greetings["token"], 1)
    assert len(tts.synthesized) == 1
    assert len(control.calls) == 1

    ws = QueueWebSocket()
    task = asyncio.create_task(runtime.run_exotel_media(ws, "token", settings))
    await ws.push_json({"event": "start", "stream_sid": "stream-1", "start": {"media_format": {"encoding": "raw", "sample_rate": "8000"}}})

    # The mark follows the greeting audio, and speech recognition is still connecting.
    _, mark, _ = await ws.wait_json("mark")
    assert mark["mark"]["name"] == "turn_1"
    assert not stt.started
    assert len(tts.synthesized) == 1, "the greeting must not be generated twice"
    assert len(control.calls) == 1, "the greeting must not need another decision"

    stt.release.set()
    await ws.incoming.put({"type": "websocket.disconnect"})
    await asyncio.wait_for(task, 2)
    assert control.ended


@pytest.mark.asyncio
async def test_answer_without_a_prepared_greeting_still_greets(monkeypatch):
    control, tts, stt = prepared_test_env(monkeypatch)
    stt.release.set()
    ws = QueueWebSocket()
    task = asyncio.create_task(runtime.run_exotel_media(ws, "unprepared", browser_test_settings()))
    await ws.push_json({"event": "start", "stream_sid": "stream-1", "start": {"media_format": {"encoding": "raw", "sample_rate": "8000"}}})
    await ws.wait_json("mark")
    assert len(tts.synthesized) == 1
    await ws.incoming.put({"type": "websocket.disconnect"})
    await asyncio.wait_for(task, 2)


@pytest.mark.asyncio
async def test_failed_preparation_falls_back_to_a_live_greeting(monkeypatch):
    control, tts, stt = prepared_test_env(monkeypatch)
    stt.release.set()
    original = control.decide
    failures = {"left": 1}

    async def fail_once(*args, **kwargs):
        if failures["left"]:
            failures["left"] -= 1
            raise RuntimeError("api unavailable")
        return await original(*args, **kwargs)

    control.decide = fail_once
    settings = browser_test_settings()
    runtime.prepare_greeting("failing", settings)
    await asyncio.wait_for(runtime._prepared_greetings["failing"], 1)

    ws = QueueWebSocket()
    task = asyncio.create_task(runtime.run_exotel_media(ws, "failing", settings))
    await ws.push_json({"event": "start", "stream_sid": "stream-1", "start": {"media_format": {"encoding": "raw", "sample_rate": "8000"}}})
    await ws.wait_json("mark")
    assert len(tts.synthesized) == 1
    await ws.incoming.put({"type": "websocket.disconnect"})
    await asyncio.wait_for(task, 2)


def test_opt_out_phrases_match_on_the_realtime_side():
    for text in ["do not call me again", "don’t call me", "mujhe dobara call mat karna", "मुझे दोबारा कॉल मत करना", "ફોન ના કરશો"]:
        assert OPT_OUT.search(text), text
    assert not OPT_OUT.search("please call me tomorrow")

