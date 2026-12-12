import json
from types import SimpleNamespace

import pytest

from realtime.adapters.sarvam import stt_language_code, stt_mode, tts_language_code
from realtime.config import Settings
from realtime.playground_livekit import (
    PlaygroundJob,
    classify_decide_stream_event,
    close_playground_session,
    connect_playground_room,
    extract_user_turn_text,
    fallback_speech_text,
    iter_controller_speech,
    parse_playground_job,
    playground_livekit_gaps,
    playground_sarvam_model_options,
    playground_turn_handling,
    publish_playground_event,
    run_playground_session_lifecycle,
    select_livekit_job_lane,
    speech_finished_event,
    watch_playground_speech,
)


def test_playground_job_requires_explicit_livekit_metadata():
    assert parse_playground_job(None) is None
    assert parse_playground_job("") is None
    assert parse_playground_job({"mode": "native"}) is None


def test_playground_job_reads_call_and_sarvam_tts():
    job = parse_playground_job(
        json.dumps(
            {
                "mode": "playground",
                "voicePath": "livekit",
                "callId": "call_1",
                "connectionToken": "tok_1",
                "languageProfile": "hinglish-IN",
                "ttsProvider": "sarvam",
            }
        )
    )
    assert job is not None
    assert job.call_id == "call_1"
    assert job.connection_token == "tok_1"
    assert job.language_profile == "hinglish-IN"
    assert job.tts_provider == "sarvam"
    assert job.tts_speaker == "rehan"
    assert job.tts_pace == 1.15


def test_playground_job_keeps_rehan_and_simran_voices():
    simran = parse_playground_job(
        {
            "mode": "playground",
            "callId": "call_2",
            "connectionToken": "tok_2",
            "ttsSpeaker": "simran",
            "ttsPace": 1.15,
        }
    )
    assert simran is not None
    assert simran.tts_speaker == "simran"
    assert simran.tts_pace == 1.15
    fallback = parse_playground_job(
        {
            "mode": "playground",
            "callId": "call_3",
            "connectionToken": "tok_3",
            "ttsSpeaker": "priya",
        }
    )
    assert fallback is not None
    assert fallback.tts_speaker == "rehan"


def test_playground_job_rejects_missing_ids():
    with pytest.raises(ValueError, match="callId"):
        parse_playground_job({"mode": "playground"})


def test_livekit_lane_does_not_fall_through_to_native_for_playground_or_idle_jobs():
    playground = {
        "mode": "playground",
        "callId": "call_1",
        "connectionToken": "tok_1",
    }
    assert select_livekit_job_lane(playground, False) == "playground"
    assert select_livekit_job_lane({"mode": "playground"}, False) == "invalid"
    assert select_livekit_job_lane({"mode": "native"}, False) == "idle"
    assert select_livekit_job_lane(None, True) == "native"
    assert select_livekit_job_lane("not-json", False) == "idle"


def test_playground_keeps_sarvam_language_mapping():
    assert stt_language_code("hinglish-IN") == "auto"
    assert stt_mode("hinglish-IN") == "codemix"
    assert tts_language_code("hinglish-IN") == "hi-IN"
    assert tts_language_code("en-IN") == "en-IN"


def test_playground_sarvam_options_match_product_language_profiles():
    settings = Settings(app_env="test", sarvam_api_key="sarvam-test", tts_provider="sarvam")
    options = playground_sarvam_model_options(settings, "hinglish-IN")
    assert options["stt"]["language"] == "auto"
    assert options["stt"]["mode"] == "codemix"
    assert options["stt"]["stream_type"] == "fast"
    assert options["stt"]["endpointing"] == "vad"
    assert options["tts"]["target_language_code"] == "hi-IN"
    assert options["stt"]["model"] == "saaras:v4"
    assert options["tts"]["model"] == "bulbul:v4-flash"
    assert options["tts"]["speaker"] == "simran_enhi_customer"
    assert options["tts"]["speech_sample_rate"] == 16000
    assert options["tts"]["pace"] == 1.15

    simran = playground_sarvam_model_options(settings, "en-IN", speaker="simran", pace=1.15)
    assert simran["tts"]["speaker"] == "simran_en_customer"
    assert simran["tts"]["pace"] == 1.15


def test_playground_uses_stt_turn_handling_with_vad_barge_in():
    handling = playground_turn_handling()
    assert handling["turn_detection"] == "stt"
    assert handling["endpointing"]["min_delay"] == 0
    assert handling["preemptive_generation"]["enabled"] is False
    assert handling["interruption"] == {
        "enabled": True,
        "mode": "vad",
        "min_duration": 0.15,
        "min_words": 0,
        "resume_false_interruption": False,
    }


def test_speech_finished_event_signals_barge_in():
    assert speech_finished_event(False) == {"event": "audio-end"}
    assert speech_finished_event(True) == {"event": "audio-cancel"}


def test_decide_stream_events_start_tts_before_the_final_payload():
    kind, text = classify_decide_stream_event({"event": "speech_delta", "text": "Namaste"})
    assert kind == "delta"
    assert text == "Namaste"
    kind, result = classify_decide_stream_event(
        {"event": "final", "result": {"state": {"turn": 1}, "decision": {"speech_text": "Namaste"}}}
    )
    assert kind == "final"
    assert fallback_speech_text(result) == "Namaste"
    with pytest.raises(RuntimeError, match="llm_stream_failed"):
        classify_decide_stream_event({"event": "reset", "reason": "llm_stream_failed"})


def test_extract_user_turn_text_reads_livekit_chat_message_shapes():
    assert extract_user_turn_text(None) == ""
    assert extract_user_turn_text(SimpleNamespace(text_content="  hello  ")) == "hello"
    assert extract_user_turn_text(SimpleNamespace(text="from text", content=["ignored"])) == "from text"
    assert extract_user_turn_text(SimpleNamespace(content=["first", "second"])) == "first\nsecond"
    assert extract_user_turn_text(SimpleNamespace(content=["", "  only this  "])) == "only this"
    assert extract_user_turn_text(SimpleNamespace(transcript="long turn")) == "long turn"
    assert extract_user_turn_text({"text": "dict text"}) == "dict text"
    assert extract_user_turn_text(SimpleNamespace(content=[])) == ""


@pytest.mark.asyncio
async def test_playground_connects_the_job_room_before_publishing():
    calls: list[str] = []

    class Ctx:
        async def connect(self) -> None:
            calls.append("connect")

    await connect_playground_room(Ctx())
    assert calls == ["connect"]


@pytest.mark.asyncio
async def test_controller_speech_stream_yields_deltas_then_applies_final():
    finals: list[dict] = []

    class Control:
        async def decide_stream(self, *_args, **_kwargs):
            yield {"event": "speech_delta", "text": "Hello "}
            yield {"event": "speech_delta", "text": "there"}
            yield {"event": "final", "result": {"state": {"ok": True}, "decision": {"speech_text": "Hello there"}}}

    chunks: list[str] = []
    async for chunk in iter_controller_speech(Control(), "call_1", "hi", None, "en-IN", finals.append):
        chunks.append(chunk)
    assert chunks == ["Hello ", "there"]
    assert finals[0]["state"] == {"ok": True}


@pytest.mark.asyncio
async def test_watch_speech_publishes_cancel_when_the_user_barges_in():
    events: list[dict] = []

    class Participant:
        async def publish_data(self, payload: bytes, reliable: bool = False) -> None:
            events.append(json.loads(payload))

    class Handle:
        interrupted = True

        async def wait_for_playout(self) -> None:
            return None

    await watch_playground_speech(SimpleNamespace(local_participant=Participant()), Handle())
    assert events == [{"event": "audio-cancel"}, {"event": "listening"}]


@pytest.mark.asyncio
async def test_publish_skips_events_before_the_local_participant_exists():
    await publish_playground_event(SimpleNamespace(local_participant=None), {"event": "session"})
    await publish_playground_event(object(), {"event": "thinking"})


@pytest.mark.asyncio
async def test_publish_sends_json_to_the_connected_participant():
    sent: list[tuple[bytes, bool]] = []

    class Participant:
        async def publish_data(self, payload: bytes, reliable: bool = False) -> None:
            sent.append((payload, reliable))

    await publish_playground_event(SimpleNamespace(local_participant=Participant()), {"event": "listening"})
    assert sent == [(b'{"event": "listening"}', True)]


@pytest.mark.asyncio
async def test_close_playground_session_still_ends_when_mark_ended_fails():
    traces: list[str] = []

    class Control:
        async def persist_trace(self, _call_id, _source, event, _detail=None) -> None:
            traces.append(event)

        async def mark_ended(self, _call_id) -> None:
            raise RuntimeError("api_down")

    await close_playground_session(Control(), "call_1")
    assert traces == ["session_ended", "mark_ended_failed"]


def test_playground_reports_missing_sarvam_key():
    settings = Settings(app_env="test", sarvam_api_key="", tts_provider="sarvam")
    assert playground_livekit_gaps(settings) == ["SARVAM_API_KEY"]
    ready = Settings(app_env="test", sarvam_api_key="sarvam-test", tts_provider="sarvam")
    assert playground_livekit_gaps(ready) == []


@pytest.mark.asyncio
async def test_session_lifecycle_connects_before_start_and_always_marks_ended(monkeypatch):
    events: list[object] = []

    class Control:
        def __init__(self, _settings) -> None:
            pass

        async def persist_trace(self, call_id, source, event, detail=None) -> None:
            events.append(("trace", event, detail))

        async def mark_ended(self, call_id) -> None:
            events.append(("ended", call_id))

    class Participant:
        async def publish_data(self, payload: bytes, reliable: bool = False) -> None:
            events.append(("publish", json.loads(payload), reliable))

    class Ctx:
        def __init__(self) -> None:
            self.room = SimpleNamespace(local_participant=Participant())

        async def connect(self) -> None:
            events.append("connect")

    async def start_session() -> None:
        events.append("start")

    monkeypatch.setattr("realtime.playground_livekit.ControlClient", Control)
    job = PlaygroundJob(call_id="call_1", connection_token="tok_1", language_profile="en-IN")
    settings = Settings(app_env="test", sarvam_api_key="sarvam-test", tts_provider="sarvam")
    await run_playground_session_lifecycle(Ctx(), settings, job, start_session)
    assert events[0] == "connect"
    assert events[1][0] == "trace" and events[1][1] == "session_started"
    assert events[2][0] == "publish" and events[2][1] == {"event": "session", "state": "connected"}
    assert events[3] == "start"
    assert ("ended", "call_1") in events
    assert ("trace", "session_ended", {}) in events


@pytest.mark.asyncio
async def test_session_lifecycle_marks_ended_when_connect_fails(monkeypatch):
    events: list[object] = []

    class Control:
        def __init__(self, _settings) -> None:
            pass

        async def persist_trace(self, call_id, source, event, detail=None) -> None:
            events.append((event, detail))

        async def mark_ended(self, call_id) -> None:
            events.append(("ended", call_id))

    class Ctx:
        room = SimpleNamespace(local_participant=None)

        async def connect(self) -> None:
            raise RuntimeError("cannot access local participant before connecting")

    monkeypatch.setattr("realtime.playground_livekit.ControlClient", Control)
    job = PlaygroundJob(call_id="call_fail", connection_token="tok_1", language_profile="en-IN")
    settings = Settings(app_env="test", sarvam_api_key="sarvam-test", tts_provider="sarvam")
    with pytest.raises(RuntimeError, match="cannot access local participant"):
        await run_playground_session_lifecycle(Ctx(), settings, job, start_session=lambda: None)
    assert any(event[0] == "session_failed" for event in events if isinstance(event, tuple))
    assert ("ended", "call_fail") in events
    assert any(event[0] == "session_ended" for event in events if isinstance(event, tuple))
