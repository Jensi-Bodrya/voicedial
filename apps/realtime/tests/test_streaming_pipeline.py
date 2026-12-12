"""Exercise audio at the transport boundary while the final LLM result is blocked."""

import asyncio
import base64

import pytest

import realtime.runtime as runtime
from test_runtime import (
    QueueWebSocket,
    RecordingSTT,
    IncrementalRecordingTTS,
    StreamingDecisionControl,
    browser_test_settings,
    start_runtime,
)


class HeldDecision(StreamingDecisionControl):
    def __init__(self, tts, *, fail=False):
        super().__init__(tts)
        self.release = asyncio.Event()
        self.cancelled = asyncio.Event()
        self.fail = fail
        self.turns = []

    async def session_by_token(self, token):
        meta = await super().session_by_token(token)
        meta["call"]["organisationId"] = "org-test"
        meta["session"].update(provider="plivo", providerCallId="call-provider")
        return meta

    async def persist_turns(self, organisation_id, call_id, turns):
        self.turns.extend(turns)

    async def decide_stream(self, call_id, caller_text, state, language):
        self.stream_calls += 1
        try:
            yield {"event": "speech_delta", "text": "Here is the first clause. "}
            await self.release.wait()
            if self.fail:
                yield {"event": "reset", "reason": "broken upstream"}
            else:
                yield {
                    "event": "final",
                    "result": {
                        "state": state,
                        "decision": {
                            "speech_text": "Here is the first clause.",
                            "action": "CONTINUE",
                        },
                    },
                }
        except asyncio.CancelledError:
            self.cancelled.set()
            raise


async def setup_lane(monkeypatch, lane, *, fail=False, frontend=None, control_class=None):
    stt = RecordingSTT()
    tts = IncrementalRecordingTTS()
    control = (control_class or HeldDecision)(tts, fail=fail)
    if frontend:
        monkeypatch.setattr(runtime, "create_audio_frontend", lambda settings: frontend)
    if lane == "browser":
        ws, task = await start_runtime(monkeypatch, stt, tts, control)
    else:
        ws = QueueWebSocket()
        monkeypatch.setattr(runtime, "create_stt", lambda settings: stt)
        monkeypatch.setattr(runtime, "create_tts", lambda settings: tts)
        monkeypatch.setattr(runtime, "ControlClient", lambda settings: control)
        # The caller heard what was sent before speaking over it.
        monkeypatch.setattr(runtime, "phone_heard_text", lambda response, now: response.text)
        task = asyncio.create_task(
            runtime.run_plivo_media(ws, "token", browser_test_settings())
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
        _, mark, _ = await ws.wait_json("checkpoint")
        await ws.push_json({"event": "playedStream", "name": mark["name"]})
    return ws, task, control, tts


async def push_audio(ws, lane, *, speech=True, count=3):
    if lane == "browser":
        frame = ((4000).to_bytes(2, "little", signed=True) if speech else b"\0\0") * 320
        await ws.push_frames(frame, count)
    else:
        frame = ((4000).to_bytes(2, "little", signed=True) if speech else b"\0\0") * 160
        for _ in range(count):
            await ws.push_json(
                {
                    "event": "media",
                    "streamId": "stream-1",
                    "media": {
                        "payload": base64.b64encode(
                            runtime.audioop.lin2ulaw(frame, 2)
                        ).decode()
                    },
                }
            )


async def wait_audio(ws, lane, after):
    if lane == "plivo":
        await ws.wait_json("playAudio", after=after)
    else:
        async with ws.changed:
            await asyncio.wait_for(
                ws.changed.wait_for(
                    lambda: any(kind == "bytes" for kind, _, _ in ws.sent[after:])
                ),
                1,
            )


@pytest.mark.parametrize("lane", ["browser", "plivo"])
@pytest.mark.asyncio
async def test_audio_plays_before_final_and_interruption_cancels_generation(
    monkeypatch, lane
):
    # A cut-off reply's decision may run on briefly to say whether it was a goodbye.
    monkeypatch.setattr("realtime.pipeline.CUT_OFF_DECISION_GRACE_SECONDS", 0.05)
    ws, task, control, tts = await setup_lane(monkeypatch, lane)
    after = len(ws.sent)
    await push_audio(ws, lane)
    await push_audio(ws, lane, speech=False)
    await wait_audio(ws, lane, after)
    assert not control.release.is_set(), "audio must not wait for the final decision"
    await push_audio(ws, lane)
    _, clear, _ = await ws.wait_json(
        "audio-cancel" if lane == "browser" else "clearAudio", after=after
    )
    await asyncio.wait_for(control.cancelled.wait(), 1)
    await asyncio.wait_for(tts.cancel_called.wait(), 1)
    assert tts.cancelled[-1] == "turn_3"
    clear_index = next(
        i for i, (_, payload, _) in enumerate(ws.sent) if payload is clear
    )
    await ws.push_json({"event": "stop"})
    await asyncio.wait_for(task, 1)
    assert not any(
        kind == "bytes"
        or (isinstance(payload, dict) and payload.get("event") == "playAudio")
        for kind, payload, _ in ws.sent[clear_index + 1 :]
    )
    agent = [turn for turn in control.turns if turn["speaker"] == "agent"][-1]
    assert agent["interrupted"] is True
    assert agent["verbatimText"].startswith("Here is")


class HeldGoodbye(HeldDecision):
    """A goodbye whose decision is still being written when the caller talks over it."""

    async def decide_stream(self, call_id, caller_text, state, language):
        self.stream_calls += 1
        yield {"event": "speech_delta", "text": "Thanks for your time, goodbye. "}
        await self.release.wait()
        yield {
            "event": "final",
            "result": {
                "state": state,
                "decision": {"speech_text": "Thanks for your time, goodbye.", "action": "END_CALL"},
            },
        }


@pytest.mark.parametrize("lane", ["browser", "plivo"])
@pytest.mark.asyncio
async def test_a_goodbye_talked_over_before_its_decision_arrives_still_ends_the_call(monkeypatch, lane):
    ws, task, control, tts = await setup_lane(monkeypatch, lane, control_class=HeldGoodbye)
    after = len(ws.sent)
    await push_audio(ws, lane)
    await push_audio(ws, lane, speech=False)
    await wait_audio(ws, lane, after)
    await push_audio(ws, lane)  # a phone menu talks over the goodbye
    await ws.wait_json("audio-cancel" if lane == "browser" else "clearAudio", after=after)
    control.release.set()  # the decision arrives after the cut: it was a goodbye
    await asyncio.wait_for(task, 3)  # nobody hangs up from the far side


class SaysNothing(HeldDecision):
    """The controller heard a hold message: say nothing and keep listening."""

    async def decide_stream(self, call_id, caller_text, state, language):
        self.stream_calls += 1
        yield {
            "event": "final",
            "result": {"state": state, "decision": {"speech_text": "", "action": "WAIT"}},
        }


@pytest.mark.parametrize("lane", ["browser", "plivo"])
@pytest.mark.asyncio
async def test_a_wait_decision_plays_nothing_and_keeps_the_call_open(monkeypatch, lane):
    ws, task, control, tts = await setup_lane(monkeypatch, lane, control_class=SaysNothing)
    after = len(ws.sent)
    await push_audio(ws, lane)
    await push_audio(ws, lane, speech=False)
    for _ in range(100):
        if control.stream_calls:
            break
        await asyncio.sleep(0.01)
    await asyncio.sleep(0.1)
    assert control.stream_calls == 1
    assert not task.done(), "on hold, the call stays open"
    assert not any(
        kind == "bytes" or (isinstance(payload, dict) and payload.get("event") in {"playAudio", "transcript"} and payload.get("speaker") != "caller")
        for kind, payload, _ in ws.sent[after:]
    )
    await ws.push_json({"event": "stop"})
    await asyncio.wait_for(task, 1)


@pytest.mark.parametrize("lane", ["browser", "plivo"])
@pytest.mark.asyncio
async def test_stream_failure_after_playback_does_not_repeat_buffered_answer(
    monkeypatch, lane
):
    ws, task, control, _ = await setup_lane(monkeypatch, lane, fail=True)
    after = len(ws.sent)
    await push_audio(ws, lane)
    await push_audio(ws, lane, speech=False)
    await wait_audio(ws, lane, after)
    control.release.set()
    await ws.wait_json(
        "audio-cancel" if lane == "browser" else "clearAudio", after=after
    )
    assert len(control.calls) == 1, "only the greeting may use the buffered controller"
    await ws.push_json({"event": "stop"})
    await asyncio.wait_for(task, 1)


@pytest.mark.asyncio
async def test_bounded_pipeline_cancels_without_leaking_blocked_producers():
    class FastControl:
        async def decide_stream(self, *args):
            while True:
                yield {"event": "speech_delta", "text": "text "}

    class FastTTS:
        async def synthesize_stream(self, texts, turn_id):
            async for _ in texts:
                yield object()

    started = asyncio.Event()

    async def blocked_audio(chunk):
        started.set()
        await asyncio.Event().wait()

    response = runtime.BrowserResponse(None, None)
    task = asyncio.create_task(
        runtime.stream_decision_to_tts(
            FastControl(),
            FastTTS(),
            response,
            call_id="call",
            caller_text="hello",
            state=None,
            language="en-IN",
            turn_id="turn",
            on_audio=blocked_audio,
        )
    )
    await asyncio.wait_for(started.wait(), 1)
    await asyncio.sleep(0)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await asyncio.wait_for(task, 1)


@pytest.mark.asyncio
async def test_neural_barge_in_requires_150ms_of_speech_even_with_server_noise_events(
    monkeypatch,
):
    from test_runtime import ServerVadRecordingSTT, RecordingTTS, RecordingControl

    class Frontend:
        def __init__(self):
            self.run = 0
            self.closed = False

        def push(self, pcm):
            speech = int.from_bytes(pcm[:2], "little", signed=True) == 4000
            self.run = self.run + 32 if speech else 0
            return [(pcm, 0.9 if speech else 0.01, self.run)]

        def close(self):
            self.closed = True

    frontend = Frontend()
    monkeypatch.setattr(runtime, "create_audio_frontend", lambda settings: frontend)
    stt, tts = ServerVadRecordingSTT(), RecordingTTS([100, 1])
    ws, task = await start_runtime(
        monkeypatch, stt, tts, RecordingControl(), wait_listening=False
    )
    await ws.wait_json("audio-start")
    await stt.emit("speech_start", 7)
    await stt.emit("partial", 7, "noise guess")
    noise = (1000).to_bytes(2, "little", signed=True) * 512
    await ws.push_frames(noise, 8)
    while len(stt.audio) < 8:
        await asyncio.sleep(0)
    assert not tts.cancelled
    speech = (4000).to_bytes(2, "little", signed=True) * 512
    await ws.push_frames(speech, 4)
    while len(stt.audio) < 12:
        await asyncio.sleep(0)
    assert not tts.cancelled, "128ms of speech is below the interruption threshold"
    await ws.push_frames(speech, 1)
    await ws.wait_json("audio-cancel")
    await asyncio.wait_for(tts.cancel_called.wait(), 1)
    await ws.push_json({"event": "stop"})
    await asyncio.wait_for(task, 1)
    assert frontend.closed


@pytest.mark.parametrize("lane", ["browser", "plivo"])
@pytest.mark.asyncio
async def test_stream_finishes_and_persists_after_final_decision(monkeypatch, lane):
    ws, task, control, _ = await setup_lane(monkeypatch, lane)
    after = len(ws.sent)
    await push_audio(ws, lane)
    await push_audio(ws, lane, speech=False)
    await wait_audio(ws, lane, after)
    control.release.set()
    if lane == "browser":
        await ws.wait_json("audio-end", after=after)
    else:
        _, mark, _ = await ws.wait_json("checkpoint", after=after)
        await ws.push_json({"event": "playedStream", "name": mark["name"]})
    await ws.push_json({"event": "stop"})
    await asyncio.wait_for(task, 1)
    assert len(control.calls) == 1
    agent = [turn for turn in control.turns if turn["speaker"] == "agent"][-1]
    assert agent["verbatimText"] == "Here is the first clause."
    assert agent["interrupted"] is False


class SpeechFrontend:
    """Frames of value 4000 are speech; anything else resets the run, as the neural frontend does."""

    def __init__(self):
        self.run = 0

    def push(self, pcm):
        speech = int.from_bytes(pcm[:2], "little", signed=True) == 4000
        self.run = self.run + 32 if speech else 0
        return [(pcm, 0.9 if speech else 0.01, self.run)]

    def close(self):
        pass


SPEECH_FRAME = (4000).to_bytes(2, "little", signed=True) * 512
QUIET_FRAME = (0).to_bytes(2, "little", signed=True) * 512


async def speaking_agent(monkeypatch):
    from test_runtime import ServerVadRecordingSTT, RecordingTTS, RecordingControl

    monkeypatch.setattr(runtime, "create_audio_frontend", lambda settings: SpeechFrontend())
    stt, tts, control = ServerVadRecordingSTT(), RecordingTTS([200, 1]), RecordingControl()
    ws, task = await start_runtime(monkeypatch, stt, tts, control, wait_listening=False)
    await ws.wait_json("audio-start")
    return stt, tts, control, ws, task


async def say(ws, stt, frame, count):
    sent = len(stt.audio) + count
    await ws.push_frames(frame, count)
    while len(stt.audio) < sent:
        await asyncio.sleep(0)


async def hang_up(ws, task):
    await ws.push_json({"event": "stop"})
    await asyncio.wait_for(task, 1)


@pytest.mark.asyncio
async def test_acknowledgement_keeps_the_agent_talking_and_gets_no_reply(monkeypatch):
    stt, tts, control, ws, task = await speaking_agent(monkeypatch)
    await stt.emit("speech_start", 7)
    await say(ws, stt, SPEECH_FRAME, 6)  # 192ms: enough to have stopped the agent before
    await stt.emit("partial", 7, "hmm")
    await say(ws, stt, SPEECH_FRAME, 6)
    await say(ws, stt, QUIET_FRAME, 2)
    await stt.emit("speech_end", 7)
    await stt.finish(7, "hmm")
    await asyncio.sleep(0.05)
    assert not tts.cancelled
    assert [text for text, _ in control.calls if text is not None] == []
    await hang_up(ws, task)


@pytest.mark.asyncio
async def test_saying_more_after_an_acknowledgement_stops_the_agent(monkeypatch):
    stt, tts, _, ws, task = await speaking_agent(monkeypatch)
    await stt.emit("speech_start", 7)
    await say(ws, stt, SPEECH_FRAME, 6)
    await stt.emit("partial", 7, "okay")
    await say(ws, stt, SPEECH_FRAME, 1)
    assert not tts.cancelled
    await stt.emit("partial", 7, "okay but wait")
    await ws.wait_json("audio-cancel")
    await hang_up(ws, task)


@pytest.mark.asyncio
async def test_a_short_no_stops_the_agent_even_once_the_voice_has_ended(monkeypatch):
    stt, tts, _, ws, task = await speaking_agent(monkeypatch)
    await stt.emit("speech_start", 7)
    await say(ws, stt, SPEECH_FRAME, 6)
    await say(ws, stt, QUIET_FRAME, 2)
    await stt.emit("speech_end", 7)
    assert not tts.cancelled
    await stt.finish(7, "no")
    await ws.wait_json("audio-cancel")
    await hang_up(ws, task)


@pytest.mark.asyncio
async def test_sustained_speech_stops_the_agent_when_no_words_arrive(monkeypatch):
    stt, tts, _, ws, task = await speaking_agent(monkeypatch)
    await stt.emit("speech_start", 7)
    await say(ws, stt, SPEECH_FRAME, 24)  # 768ms
    assert not tts.cancelled
    await say(ws, stt, SPEECH_FRAME, 2)
    await ws.wait_json("audio-cancel")
    await hang_up(ws, task)
