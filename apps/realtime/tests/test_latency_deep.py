"""Phase 3 latency work: speculative decide (L1) and friends."""

import asyncio

from realtime.adapters.base import AudioChunk
from realtime.transcripts import same_words

from test_runtime import (
    RecordingControl,
    RecordingTTS,
    ServerVadRecordingSTT,
    browser_test_settings,
    start_runtime,
)


class StreamingTTS(RecordingTTS):
    def __init__(self) -> None:
        super().__init__([1, 1, 1])
        self.streamed: list[str] = []

    async def synthesize_stream(self, text_chunks, turn_id: str):
        async for text in text_chunks:
            self.streamed.append(text)
            yield AudioChunk(pcm16=b"\x00\x00" * 320, sample_rate=16000, turn_id=turn_id)


class SpeculativeControl(RecordingControl):
    """Streams a reply naming the words it was asked about."""

    def __init__(self) -> None:
        super().__init__()
        self.stream_texts: list[str] = []
        self.stream_started = asyncio.Event()

    async def session_by_token(self, token: str):
        meta = await super().session_by_token(token)
        meta["goal"] = {"goal_type": "open_conversation", "fields": []}
        return meta

    async def decide_stream(self, call_id: str, caller_text: str, state, language: str, **_extras):
        self.stream_texts.append(caller_text)
        self.stream_started.set()
        yield {"event": "speech_delta", "text": f"about {caller_text}"}
        yield {
            "event": "final",
            "result": {
                "state": state or {"recentTurns": [], "interruptedTurnIds": []},
                "decision": {"speech_text": f"about {caller_text}", "action": "CONTINUE"},
            },
        }


def speculative_settings():
    settings = browser_test_settings()
    settings.feature_speculative_decide = True
    return settings


def audio_starts(ws, after: int) -> list[dict]:
    return [
        payload
        for kind, payload, _ in ws.sent[after:]
        if kind == "json" and payload.get("event") == "audio-start"
    ]


async def _speak(stt, ws, control, partial: str):
    mark = len(ws.sent)
    await stt.emit("speech_start", 1)
    await stt.emit("partial", 1, partial)
    await stt.emit("speech_end", 1)
    await asyncio.wait_for(control.stream_started.wait(), 1)
    # The reply is being prepared, but nothing plays before the final transcript.
    await asyncio.sleep(0.05)
    assert audio_starts(ws, mark) == []
    return mark


async def _assert_matching_final_keeps_the_speculative_reply(monkeypatch):
    stt = ServerVadRecordingSTT()
    tts = StreamingTTS()
    control = SpeculativeControl()
    ws, task = await start_runtime(monkeypatch, stt, tts, control, speculative_settings())
    mark = await _speak(stt, ws, control, "book a table")
    assert control.stream_texts == ["book a table"]

    await stt.finish(1, "Book a table.")
    _, transcript, _ = await ws.wait_json("transcript", after=mark)
    assert transcript == {"event": "transcript", "speaker": "caller", "text": "Book a table.", "language": "en-IN"}
    await ws.wait_json("audio-start", after=mark)
    _, agent, _ = await ws.wait_json("audio-end", after=mark)
    assert control.stream_texts == ["book a table"]
    assert len(audio_starts(ws, mark)) == 1

    await ws.push_json({"event": "stop"})
    await asyncio.wait_for(task, 1)


def test_speculative_decide_keeps_reply_when_final_matches(monkeypatch):
    asyncio.run(_assert_matching_final_keeps_the_speculative_reply(monkeypatch))


async def _assert_different_final_restarts_the_reply(monkeypatch):
    stt = ServerVadRecordingSTT()
    tts = StreamingTTS()
    control = SpeculativeControl()
    ws, task = await start_runtime(monkeypatch, stt, tts, control, speculative_settings())
    mark = await _speak(stt, ws, control, "book a table")

    await stt.finish(1, "book a cab")
    _, transcript, _ = await ws.wait_json("transcript", after=mark)
    assert transcript["text"] == "book a cab"
    await ws.wait_json("audio-end", after=mark)
    assert control.stream_texts == ["book a table", "book a cab"]
    assert len(audio_starts(ws, mark)) == 1
    agent = [
        payload
        for kind, payload, _ in ws.sent[mark:]
        if kind == "json" and payload.get("event") == "transcript" and payload.get("speaker") == "agent"
    ]
    assert [payload["text"] for payload in agent] == ["about book a cab"]
    # The dropped reply's synthesis was cancelled.
    assert tts.cancelled

    await ws.push_json({"event": "stop"})
    await asyncio.wait_for(task, 1)


def test_speculative_decide_restarts_when_final_differs(monkeypatch):
    asyncio.run(_assert_different_final_restarts_the_reply(monkeypatch))


async def _assert_flag_off_waits_for_the_final(monkeypatch):
    stt = ServerVadRecordingSTT()
    tts = StreamingTTS()
    control = SpeculativeControl()
    ws, task = await start_runtime(monkeypatch, stt, tts, control, browser_test_settings())
    await stt.emit("speech_start", 1)
    await stt.emit("partial", 1, "book a table")
    await stt.emit("speech_end", 1)
    await asyncio.sleep(0.05)
    assert control.stream_texts == []
    await stt.finish(1, "book a table")
    await asyncio.wait_for(control.stream_started.wait(), 1)
    assert control.stream_texts == ["book a table"]

    await ws.push_json({"event": "stop"})
    await asyncio.wait_for(task, 1)


def test_speculative_decide_is_off_by_default(monkeypatch):
    assert browser_test_settings().feature_speculative_decide is False
    asyncio.run(_assert_flag_off_waits_for_the_final(monkeypatch))


def test_same_words_ignores_case_and_punctuation():
    assert same_words("Book a table.", "book a  table")
    assert not same_words("book a cab", "book a table")
    assert not same_words("", "")


def test_vad_silence_is_configurable_and_defaults_to_450(monkeypatch):
    import pytest
    from pydantic import ValidationError

    from realtime.config import Settings
    from realtime.runtime import CallSession

    assert Settings(_env_file=None).sarvam_vad_silence_ms == 450
    monkeypatch.setenv("SARVAM_VAD_SILENCE_MS", "300")
    settings = Settings(_env_file=None)
    assert settings.sarvam_vad_silence_ms == 300
    session = CallSession(
        type("Transport", (), {"browser": True, "sample_rate": 16000})(),
        "token",
        settings,
        control=None,
        meta={"call": {"id": "call"}},
        stt=None,
        tts=None,
    )
    assert session.stt_config().silence_duration_ms == 300
    monkeypatch.setenv("SARVAM_VAD_SILENCE_MS", "20")
    with pytest.raises(ValidationError):
        Settings(_env_file=None)


class SystemEventControl(SpeculativeControl):
    """A v2 agent whose greeting leaves the call active, recording what each stream was for."""

    def __init__(self, goal: dict) -> None:
        super().__init__()
        self.goal = goal
        self.stream_events: list[str | None] = []

    async def session_by_token(self, token: str):
        meta = await RecordingControl.session_by_token(self, token)
        meta["goal"] = self.goal
        return meta

    async def decide(self, call_id, caller_text, state, language, **extras):
        decided = await super().decide(call_id, caller_text, state, language)
        decided["state"] = {**decided["state"], "policyState": "ACTIVE"}
        return decided

    async def decide_stream(self, call_id, caller_text, state, language, **extras):
        self.stream_events.append(extras.get("system_event"))
        async for event in super().decide_stream(call_id, caller_text, state, language):
            yield event


async def _assert_silence_nudge_streams(monkeypatch):
    stt = ServerVadRecordingSTT()
    tts = StreamingTTS()
    control = SystemEventControl({"goal_type": "guided", "agent_spec": {"direction": "outbound"}, "fields": []})
    settings = browser_test_settings()
    settings.silence_nudge_seconds = 0.5
    ws, task = await start_runtime(monkeypatch, stt, tts, control, settings)
    mark = len(ws.sent)
    await asyncio.wait_for(control.stream_started.wait(), 3)
    assert control.stream_texts == [None]
    assert control.stream_events == ["silence"]
    await ws.wait_json("audio-end", after=mark)
    transcripts = [p for k, p, _ in ws.sent[mark:] if k == "json" and p.get("event") == "transcript"]
    assert [(p["speaker"], p["text"]) for p in transcripts] == [("agent", "about None")]
    assert tts.streamed == ["about None"]

    await ws.push_json({"event": "stop"})
    await asyncio.wait_for(task, 1)


def test_silence_nudge_streams_through_decide_stream(monkeypatch):
    asyncio.run(_assert_silence_nudge_streams(monkeypatch))


async def _assert_legacy_goal_streams(monkeypatch):
    stt = ServerVadRecordingSTT()
    tts = StreamingTTS()
    control = SystemEventControl({"goal_type": "lead_qualification", "fields": []})
    ws, task = await start_runtime(monkeypatch, stt, tts, control)
    mark = len(ws.sent)
    await stt.emit("speech_start", 1)
    await stt.emit("speech_end", 1)
    await stt.finish(1, "yes I am interested")
    await ws.wait_json("audio-end", after=mark)
    assert control.stream_texts == ["yes I am interested"]
    assert control.stream_events == [None]

    await ws.push_json({"event": "stop"})
    await asyncio.wait_for(task, 1)


def test_legacy_goal_types_stream_caller_turns(monkeypatch):
    asyncio.run(_assert_legacy_goal_streams(monkeypatch))


def test_provisional_state_for_a_system_turn_has_no_caller_line():
    from realtime.dialogue_state import provisional_stream_state

    state = provisional_stream_state({"turnCount": 2}, None, "Are you still there?", "turn_3")
    assert state["recentTurns"] == [
        {"id": "turn_3", "speaker": "agent", "text": "Are you still there?", "interrupted": False}
    ]
    assert state["turnCount"] == 3


async def _assert_greeting_decides_while_speech_connects(monkeypatch):
    from test_runtime import QueueWebSocket, prepared_test_env
    import realtime.runtime as runtime

    control, tts, stt = prepared_test_env(monkeypatch)
    settings = browser_test_settings()
    settings.greeting_hello_wait_ms = 300
    ws = QueueWebSocket()
    task = asyncio.create_task(runtime.run_exotel_media(ws, "unprepared", settings))
    # Asked for at connect: before the stream starts and while recognition is still connecting.
    for _ in range(50):
        if control.calls:
            break
        await asyncio.sleep(0.01)
    assert control.calls == [(None, None)]
    assert not stt.started
    await ws.push_json({"event": "start", "stream_sid": "stream-1", "start": {"media_format": {"encoding": "raw", "sample_rate": "8000"}}})
    await asyncio.sleep(0.4)
    # The line has waited out the hello, but the greeting still needs speech services to play.
    assert tts.synthesized == []
    stt.release.set()
    await ws.wait_json("mark")
    assert tts.synthesized == ["hello"]
    assert len(control.calls) == 1, "the opening is decided once"
    await ws.incoming.put({"type": "websocket.disconnect"})
    await asyncio.wait_for(task, 2)


def test_greeting_decide_runs_alongside_speech_setup(monkeypatch):
    asyncio.run(_assert_greeting_decides_while_speech_connects(monkeypatch))


async def _assert_missing_final_does_not_stall_next_turn(monkeypatch):
    import time

    stt = ServerVadRecordingSTT()
    tts = StreamingTTS()
    control = SpeculativeControl()
    settings = browser_test_settings()
    settings.transcript_final_timeout_ms = 300
    ws, task = await start_runtime(monkeypatch, stt, tts, control, settings)
    mark = len(ws.sent)
    # This segment's final never arrives.
    await stt.emit("speech_start", 1)
    await stt.emit("speech_end", 1)
    await asyncio.sleep(0.05)
    started = time.monotonic()
    await stt.emit("speech_start", 2)
    await stt.emit("speech_end", 2)
    await stt.finish(2, "second words")
    _, transcript, _ = await ws.wait_json("transcript", after=mark, timeout=2)
    assert transcript["text"] == "second words"
    assert time.monotonic() - started < 1.5
    assert control.stream_texts == ["second words"]

    await ws.push_json({"event": "stop"})
    await asyncio.wait_for(task, 2)


def test_missing_final_does_not_stall_the_next_turn(monkeypatch):
    asyncio.run(_assert_missing_final_does_not_stall_next_turn(monkeypatch))


def test_combine_transcripts_drops_a_final_that_never_comes():
    from realtime.adapters.base import TranscriptEvent
    from realtime.transcripts import combine_transcript_tasks

    async def scenario():
        async def never():
            await asyncio.Event().wait()

        async def heard():
            return TranscriptEvent(text="I'm here", is_final=True)

        stuck = asyncio.create_task(never())
        event = await combine_transcript_tasks([stuck, asyncio.create_task(heard())], "en-IN", 0.05)
        assert event.text == "I'm here"
        assert not stuck.done(), "the held task is left to finish on its own"
        stuck.cancel()

    asyncio.run(scenario())


def test_sarvam_finals_match_by_index_only():
    import json

    from realtime.adapters.sarvam import SarvamRealtimeSTT

    class Socket:
        def __init__(self, messages):
            self.messages = messages

        def __aiter__(self):
            return self._iter()

        async def _iter(self):
            for message in self.messages:
                yield json.dumps(message)

    async def scenario():
        stt = SarvamRealtimeSTT("key")
        loop = asyncio.get_running_loop()
        first, second = loop.create_future(), loop.create_future()
        stt._pending_finals.update({0: first, 1: second})
        await stt._receive(
            Socket(
                [
                    {"type": "transcript.final", "utterance_idx": 5, "text": "late words"},
                    {"type": "transcript.final", "utterance_idx": 1, "text": "second"},
                ]
            )
        )
        # An unknown index answers nobody else; a known one answers only itself.
        assert not first.done()
        assert second.result().text == "second"
        assert (await asyncio.wait_for(stt.utterance_result(5), 0.1)).text == "late words"

    asyncio.run(scenario())
