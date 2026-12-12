"""The agent never leaves a caller in silence, and opens a call the way a person would."""

import asyncio

import pytest

import realtime.runtime as runtime
from realtime.config import Settings
from test_runtime import (
    QueueWebSocket,
    RecordingControl,
    RecordingSTT,
    RecordingTTS,
    ServerVadRecordingSTT,
    browser_test_settings,
    start_runtime,
)
from test_streaming_pipeline import (
    QUIET_FRAME,
    SPEECH_FRAME,
    SpeechFrontend,
    hang_up,
    push_audio,
    say,
    speaking_agent,
)


class FirstReplyHangs(RecordingControl):
    """The first reply to the caller never arrives; replies after it do."""

    def __init__(self) -> None:
        super().__init__()
        self.hung = False

    async def decide(self, call_id, caller_text, state, language, **extras):
        if caller_text is not None and not self.hung:
            self.hung = True
            self.calls.append((caller_text, state))
            self.block_started.set()
            try:
                await asyncio.Event().wait()
            except asyncio.CancelledError:
                self.block_cancelled.set()
                raise
        return await super().decide(call_id, caller_text, state, language)


async def caller_answers(monkeypatch, control, text="MKG organization", **settings):
    """A caller answers a question and the agent starts preparing its reply."""
    monkeypatch.setattr(runtime, "create_audio_frontend", lambda settings: SpeechFrontend())
    stt, tts = ServerVadRecordingSTT(), RecordingTTS([1, 1, 1])
    ws, task = await start_runtime(
        monkeypatch, stt, tts, control, browser_test_settings().model_copy(update=settings)
    )
    await stt.emit("speech_start", 1)
    await say(ws, stt, SPEECH_FRAME, 8)
    await say(ws, stt, QUIET_FRAME, 2)
    # Speech length is measured on the clock; a fast machine must not see it as zero.
    await asyncio.sleep(0.02)
    await stt.emit("speech_end", 1)
    await stt.finish(1, text)
    return stt, tts, ws, task


@pytest.mark.asyncio
async def test_a_reply_dropped_before_it_is_spoken_is_still_given(monkeypatch):
    control = FirstReplyHangs()
    stt, tts, ws, task = await caller_answers(monkeypatch, control, resume_after_cancel_ms=20)
    await asyncio.wait_for(control.block_started.wait(), 1)
    after = len(ws.sent)
    # A cough on the caller's side: clearly a voice, but no words and nothing more to say.
    await say(ws, stt, SPEECH_FRAME, 12)
    await asyncio.wait_for(control.block_cancelled.wait(), 1)
    await say(ws, stt, QUIET_FRAME, 2)
    await ws.wait_json("audio-start", after=after)
    assert [text for text, _ in control.calls if text] == ["MKG organization", "MKG organization"]
    await hang_up(ws, task)


@pytest.mark.asyncio
async def test_a_brief_sound_does_not_drop_a_reply_being_prepared(monkeypatch):
    control = FirstReplyHangs()
    stt, tts, ws, task = await caller_answers(monkeypatch, control)
    await asyncio.wait_for(control.block_started.wait(), 1)
    await say(ws, stt, SPEECH_FRAME, 6)  # 192ms: a breath or a click
    await say(ws, stt, QUIET_FRAME, 2)
    await asyncio.sleep(0.05)
    assert not control.block_cancelled.is_set()
    await hang_up(ws, task)


class GuidedControl(RecordingControl):
    """A v2 agent's control plane: it accepts system events and keeps the call active."""

    def __init__(self) -> None:
        super().__init__()
        self.events: list[str | None] = []

    async def session_by_token(self, token):
        meta = await super().session_by_token(token)
        meta["goal"] = {
            "fields": [],
            "agent_spec": {"direction": "outbound", "languages": {"allowed": ["en-IN"]}},
        }
        return meta

    async def decide(self, call_id, caller_text, state, language, **extras):
        self.events.append(extras.get("system_event"))
        decided = await super().decide(call_id, caller_text, state, language)
        decided["state"] = {**decided["state"], "policyState": "ACTIVE"}
        return decided


@pytest.mark.asyncio
async def test_speech_with_no_recognisable_words_gets_one_request_to_repeat(monkeypatch):
    control = GuidedControl()
    stt, tts, ws, task = await caller_answers(
        monkeypatch, control, text="", unclear_min_speech_ms=1, silence_nudge_seconds=0
    )
    for _ in range(100):
        if "unclear" in control.events:
            break
        await asyncio.sleep(0.01)
    assert control.events == [None, "unclear"]
    await ws.wait_json("audio-end", after=0)
    # A second unintelligible sound is left to the silence nudge rather than a loop of "sorry?".
    await stt.emit("speech_start", 2)
    await say(ws, stt, SPEECH_FRAME, 8)
    await say(ws, stt, QUIET_FRAME, 2)
    await stt.emit("speech_end", 2)
    await stt.finish(2, "")
    await asyncio.sleep(0.05)
    assert control.events == [None, "unclear"]
    await hang_up(ws, task)


@pytest.mark.asyncio
async def test_hello_over_the_opening_line_does_not_cut_it_or_get_a_reply(monkeypatch):
    stt, tts, control, ws, task = await speaking_agent(monkeypatch)
    await stt.emit("speech_start", 7)
    await say(ws, stt, SPEECH_FRAME, 6)
    await stt.emit("partial", 7, "hello")
    await say(ws, stt, SPEECH_FRAME, 6)
    await say(ws, stt, QUIET_FRAME, 2)
    await stt.emit("speech_end", 7)
    await stt.finish(7, "Hello?")
    await asyncio.sleep(0.05)
    assert not tts.cancelled
    assert [text for text, _ in control.calls if text is not None] == []
    await hang_up(ws, task)


@pytest.mark.asyncio
async def test_real_words_over_the_opening_line_still_stop_it(monkeypatch):
    stt, tts, _, ws, task = await speaking_agent(monkeypatch)
    await stt.emit("speech_start", 7)
    await say(ws, stt, SPEECH_FRAME, 6)
    await stt.emit("partial", 7, "hello who is this")
    await ws.wait_json("audio-cancel")
    await hang_up(ws, task)


class GoodbyeControl(RecordingControl):
    """The agent's first line is a goodbye: it heard a phone menu, not a person."""

    async def decide(self, call_id, caller_text, state, language, **extras):
        decided = await super().decide(call_id, caller_text, state, language)
        decided["decision"] = {"speech_text": "Sorry, wrong number. Goodbye.", "action": "END_CALL"}
        return decided


@pytest.mark.asyncio
async def test_a_goodbye_talked_over_by_a_phone_menu_still_hangs_up(monkeypatch):
    monkeypatch.setattr(runtime, "create_audio_frontend", lambda settings: SpeechFrontend())
    stt, tts, control = ServerVadRecordingSTT(), RecordingTTS([30]), GoodbyeControl()
    ws, task = await start_runtime(monkeypatch, stt, tts, control, wait_listening=False)
    await ws.wait_json("audio-start")
    await stt.emit("speech_start", 7)
    await say(ws, stt, SPEECH_FRAME, 12)
    await stt.emit("partial", 7, "please press one for dispatch")
    await say(ws, stt, SPEECH_FRAME, 12)
    # Nobody hangs up from the far side: the agent ends the call on its own.
    await asyncio.wait_for(task, 3)
    assert not tts.cancelled
    assert not [payload for kind, payload, _ in ws.sent if isinstance(payload, dict) and payload.get("event") == "audio-cancel"]
    assert control.ended


@pytest.mark.asyncio
async def test_a_streamed_goodbye_is_marked_before_its_audio_finishes():
    release = asyncio.Event()

    class GoodbyeStream:
        async def decide_stream(self, *args, **kwargs):
            yield {"event": "speech_delta", "text": "Goodbye."}
            yield {
                "event": "final",
                "result": {"state": {}, "decision": {"speech_text": "Goodbye.", "action": "END_CALL"}},
            }

    class OneChunkTTS:
        async def synthesize_stream(self, texts, turn_id):
            async for _ in texts:
                yield object()

    async def slow_audio(chunk):
        await release.wait()

    response = runtime.BrowserResponse(None, None)
    task = asyncio.create_task(
        runtime.stream_decision_to_tts(
            GoodbyeStream(),
            OneChunkTTS(),
            response,
            call_id="call",
            caller_text="please hold",
            state=None,
            language="en-IN",
            turn_id="turn",
            on_audio=slow_audio,
        )
    )
    for _ in range(100):
        if response.ends_call:
            break
        await asyncio.sleep(0.01)
    assert response.ends_call, "a barge-in during the goodbye must already see it ends the call"
    release.set()
    await asyncio.wait_for(task, 1)


class PlivoControl(RecordingControl):
    async def session_by_token(self, token):
        meta = await super().session_by_token(token)
        meta["session"].update(provider="plivo", providerCallId="call-provider")
        return meta


async def answered_call(monkeypatch, **settings):
    ws, stt, control = QueueWebSocket(), RecordingSTT(), PlivoControl()
    monkeypatch.setattr(runtime, "create_stt", lambda settings: stt)
    monkeypatch.setattr(runtime, "create_tts", lambda settings: RecordingTTS([1, 1]))
    monkeypatch.setattr(runtime, "ControlClient", lambda settings: control)
    task = asyncio.create_task(
        runtime.run_plivo_media(ws, "token", browser_test_settings().model_copy(update=settings))
    )
    await ws.push_json(
        {
            "event": "start",
            "start": {
                "streamId": "stream-1",
                "callId": "call-provider",
                "mediaFormat": {"encoding": "audio/x-mulaw", "sampleRate": 8000},
            },
        }
    )
    return ws, task, control


@pytest.mark.asyncio
async def test_an_outbound_call_waits_a_moment_for_hello_before_opening(monkeypatch):
    ws, task, _ = await answered_call(monkeypatch, greeting_lead_ms=20, greeting_hello_wait_ms=300)
    with pytest.raises(asyncio.TimeoutError):
        await ws.wait_json("playAudio", timeout=0.15)
    await ws.wait_json("playAudio", timeout=1)
    await hang_up(ws, task)


@pytest.mark.asyncio
async def test_the_opening_follows_the_callers_hello_and_does_not_answer_it(monkeypatch):
    ws, task, control = await answered_call(
        monkeypatch, greeting_lead_ms=20, greeting_hello_wait_ms=5000
    )
    await push_audio(ws, "plivo")
    await push_audio(ws, "plivo", speech=False, count=5)
    _, mark, _ = await ws.wait_json("checkpoint", timeout=1)
    await ws.push_json({"event": "playedStream", "name": mark["name"]})
    await asyncio.sleep(0.05)
    assert control.calls == [(None, None)], "the hello is a cue to start, not a turn to answer"
    await hang_up(ws, task)


@pytest.mark.asyncio
async def test_the_opening_waits_for_a_long_business_greeting_to_finish(monkeypatch):
    ws, task, control = await answered_call(monkeypatch, greeting_lead_ms=20, greeting_hello_wait_ms=100)
    # "Good morning, Monarch Industries, Giselle speaking": still talking well past a "hello".
    await push_audio(ws, "plivo")
    with pytest.raises(asyncio.TimeoutError):
        await ws.wait_json("playAudio", timeout=2.0)
    await push_audio(ws, "plivo", speech=False, count=5)
    await ws.wait_json("playAudio", timeout=1)
    assert control.calls == [(None, None)], "the greeting is a cue to start, not a turn to answer"
    await hang_up(ws, task)


@pytest.mark.parametrize("greeting", ["Good morning.", "Good afternoon, sir.", "Yes, this is"])
def test_the_ways_people_pick_up_do_not_cut_the_opening(greeting):
    from realtime.turn_detection import is_backchannel, opening_backchannels

    class Opening:
        opening = True

    settings = Settings()
    assert is_backchannel(greeting, opening_backchannels(settings, Opening()))
    assert not is_backchannel("Good morning, Monarch Industries", opening_backchannels(settings, Opening()))
    assert not is_backchannel("Good morning.", opening_backchannels(settings, None)), "only over the opening"


def test_the_agents_own_words_coming_back_are_recognised_as_echo():
    line = "Hi Rahul, this is Arjun from Acme Motors. Is this a good time to talk?"
    assert runtime.is_echo("this is arjun from acme motors", line)
    assert not runtime.is_echo("who is this", line), "one shared word is not an echo"
    assert not runtime.is_echo("good time", line), "a short answer is never treated as echo"
    assert not runtime.is_echo("no I am busy right now", line)


def test_a_reply_being_prepared_needs_clear_speech_to_be_dropped():
    def due(speech_ms, **overrides):
        options = {"hold": False, "caller_took_floor": False, "backchannel_so_far": False}
        return runtime.voice_barge_in_due(Settings(), speech_ms, **{**options, **overrides})

    assert due(160), "with nothing else to go on, voice alone still stops a line being spoken"
    assert not due(160, thinking=True)
    assert due(360, thinking=True)
    assert due(160, thinking=True, caller_took_floor=True), "recognised words always count"


def test_a_lost_played_report_stops_being_waited_for_once_the_audio_is_over():
    response = runtime.BrowserResponse(None, None)
    assert runtime.playback_wait_seconds(response, 10.0) == runtime.PLAYBACK_MARK_MARGIN_SECONDS
    response.first_audio_sent_at, response.audio_frames = 10.0, 100  # two seconds of audio
    assert runtime.playback_wait_seconds(response, 10.5) == pytest.approx(
        1.5 + runtime.PLAYBACK_MARK_MARGIN_SECONDS
    )
    assert runtime.playback_wait_seconds(response, 60.0) == runtime.PLAYBACK_MARK_MARGIN_SECONDS


class FlakySTT(RecordingSTT):
    """Speech recognition that refuses its first connections, as a cold or busy service can."""

    def __init__(self, failures: int) -> None:
        super().__init__()
        self.failures = failures
        self.starts = 0

    async def start(self, config) -> None:
        self.starts += 1
        if self.starts <= self.failures:
            raise RuntimeError("sarvam_stt_session_begin_timeout")
        await super().start(config)


class TracingControl(PlivoControl):
    def __init__(self) -> None:
        super().__init__()
        self.traces: list[tuple[str, dict]] = []

    async def persist_trace(self, call_id, source, event, detail=None, organisation_id=""):
        self.traces.append((event, detail or {}))


async def call_with(monkeypatch, stt, frontend=None):
    ws, control = QueueWebSocket(), TracingControl()
    monkeypatch.setattr(runtime, "SPEECH_START_RETRY_SECONDS", 0)
    monkeypatch.setattr(runtime, "create_stt", lambda settings: stt)
    monkeypatch.setattr(runtime, "create_tts", lambda settings: RecordingTTS([1, 1]))
    monkeypatch.setattr(runtime, "ControlClient", lambda settings: control)
    if frontend is not None:
        monkeypatch.setattr(runtime, "create_audio_frontend", frontend)
    task = asyncio.create_task(runtime.run_plivo_media(ws, "token", browser_test_settings()))
    await ws.push_json(
        {
            "event": "start",
            "start": {
                "streamId": "stream-1",
                "callId": "call-provider",
                "mediaFormat": {"encoding": "audio/x-mulaw", "sampleRate": 8000},
            },
        }
    )
    return ws, task, control


@pytest.mark.asyncio
async def test_a_speech_service_that_fails_to_connect_is_retried_instead_of_hanging_up(monkeypatch):
    stt = FlakySTT(failures=2)
    ws, task, control = await call_with(monkeypatch, stt)
    await ws.wait_json("playAudio", timeout=1)
    assert stt.starts == 3
    assert not task.done(), "the call stays up"
    await hang_up(ws, task)


@pytest.mark.asyncio
async def test_the_call_continues_when_the_noise_filter_cannot_load(monkeypatch):
    def broken(settings):
        raise OSError("librnnoise.so: cannot open shared object file")

    ws, task, _ = await call_with(monkeypatch, RecordingSTT(), frontend=broken)
    await ws.wait_json("playAudio", timeout=1)
    assert not task.done()
    await hang_up(ws, task)


@pytest.mark.asyncio
async def test_a_call_that_cannot_start_says_why_on_its_page(monkeypatch):
    ws, task, control = await call_with(monkeypatch, FlakySTT(failures=99))
    await asyncio.wait_for(task, 2)
    events = {event: detail for event, detail in control.traces}
    assert "speech_setup_failed" in events
    assert "sarvam_stt_session_begin_timeout" in events["speech_setup_failed"]["error"]


async def interrupted_agent(monkeypatch, heard: str):
    """The caller's voice stops the agent mid-line; `heard` is what was recognised of it."""
    monkeypatch.setattr(runtime, "create_audio_frontend", lambda settings: SpeechFrontend())
    stt, tts, control = ServerVadRecordingSTT(), RecordingTTS([200, 1, 1]), GuidedControl()
    settings = browser_test_settings().model_copy(
        update={"cut_off_resume_ms": 50, "silence_nudge_seconds": 0}
    )
    ws, task = await start_runtime(monkeypatch, stt, tts, control, settings, wait_listening=False)
    await ws.wait_json("audio-start")
    await stt.emit("speech_start", 7)
    await say(ws, stt, SPEECH_FRAME, 27)  # sustained voice: the agent gives way
    await ws.wait_json("audio-cancel")
    await say(ws, stt, QUIET_FRAME, 2)
    await stt.emit("speech_end", 7)
    await stt.finish(7, heard)
    return control, ws, task


@pytest.mark.asyncio
async def test_after_giving_way_to_a_sound_the_agent_picks_the_call_back_up(monkeypatch):
    control, ws, task = await interrupted_agent(monkeypatch, heard="")
    for _ in range(100):
        if "resume" in control.events:
            break
        await asyncio.sleep(0.01)
    assert control.events == [None, "resume"], "it must not sit silent until the 8 second nudge"
    await hang_up(ws, task)


@pytest.mark.asyncio
async def test_after_giving_way_to_real_words_the_agent_just_answers_them(monkeypatch):
    control, ws, task = await interrupted_agent(monkeypatch, heard="wait what does it cost")
    await asyncio.sleep(0.4)
    assert "resume" not in control.events
    assert [text for text, _ in control.calls if text] == ["wait what does it cost"]
    await hang_up(ws, task)


@pytest.mark.asyncio
async def test_dropping_the_voice_connection_never_waits_for_a_slow_goodbye(monkeypatch):
    from realtime.adapters.base import TTSConfig
    from realtime.adapters.sarvam import SarvamStreamingTTS

    class SlowToClose:
        close_code = None

        def __init__(self):
            self.sent, self.closed = [], asyncio.Event()

        async def send(self, message):
            self.sent.append(message)

        async def close(self):
            await asyncio.sleep(30)

    sockets = [SlowToClose(), SlowToClose()]

    async def connect(*_args, **_kwargs):
        return sockets.pop(0)

    monkeypatch.setattr("realtime.adapters.sarvam.websockets.connect", connect)
    monkeypatch.setattr("realtime.adapters.sarvam.SOCKET_CLOSE_SECONDS", 0.05)
    tts = SarvamStreamingTTS("key")
    await tts.start(TTSConfig(language="en-IN", voice_id="simran_en_customer"))
    tts._active_turn = "turn_3"
    await asyncio.wait_for(tts.cancel("turn_3"), 0.5)
    await asyncio.wait_for(tts._warm_task, 0.5)
    assert tts._socket is not None, "a fresh connection is ready for the reply"
    await asyncio.wait_for(tts.close(), 1)
