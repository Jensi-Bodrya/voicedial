import json
from pathlib import Path

from realtime.goal import decide_turn, initial_state
from realtime.adapters.sarvam import parse_sarvam_event
from realtime.adapters.fake import FakeSTT, FakeTTS
from realtime.adapters.base import STTConfig, TTSConfig


FIXTURES = Path(__file__).resolve().parents[3] / "packages/test-fixtures/src"


def test_parse_sarvam_events_match_sanitized_fixtures():
    partial = {"type": "partial", "text": "haan boliye", "language_code": "hi-IN"}
    final = {
        "type": "final",
        "transcript": "Haan, boliye.",
        "language_code": "hi-IN",
        "request_id": "sarvam_1",
        "confidence": 0.92,
    }
    parsed_partial = parse_sarvam_event(partial)
    parsed_final = parse_sarvam_event(final)
    assert parsed_partial.is_final is False
    assert parsed_partial.text == "haan boliye"
    assert parsed_final.is_final is True
    assert parsed_final.text == "Haan, boliye."
    assert parsed_final.request_id == "sarvam_1"
    assert parsed_final.language == "hi-IN"


def test_fake_stt_replays_the_same_transcript_as_sarvam_final_fixture():
    import asyncio

    async def _run():
        stt = FakeSTT(scripted=["Haan, boliye.", "Rating four de do."])
        await stt.start(STTConfig(language="hi-IN"))
        events = []

        async def collect():
            async for event in stt.events():
                events.append(event)
                if len(events) == 2:
                    break

        task = asyncio.create_task(collect())
        await stt.send_audio(b"\x00\x00")
        await stt.send_audio(b"\x00\x00")
        await asyncio.wait_for(task, timeout=1)
        assert events[0].text == "Haan, boliye."
        assert events[0].is_final is True
        assert events[1].text == "Rating four de do."

        tts = FakeTTS()
        await tts.start(TTSConfig(language="hi-IN"))
        chunks = [chunk async for chunk in tts.synthesize("hello", "turn_1")]
        assert chunks[0].pcm16
        await tts.cancel("turn_1")
        assert "turn_1" in tts.cancelled

    asyncio.run(_run())


def test_offline_conversation_scenarios_from_fixtures():
    scenarios = json.loads((FIXTURES / "conversation-scenarios.json").read_text())
    assert {s["name"] for s in scenarios} >= {"hinglish_customer_feedback_interruption", "opt_out", "wrong_person"}
    for sc in scenarios:
        state = initial_state(sc["name"], sc.get("language_profile", "en-IN"))
        last = decide_turn(state)
        actions = [last.action]
        for turn in sc["turns"]:
            last = decide_turn(state, turn["caller"])
            actions.append(last.action)
        if sc.get("expect_action_sequence"):
            assert actions == sc["expect_action_sequence"], sc["name"]
        if sc.get("expect_final"):
            assert last.action == sc["expect_final"], sc["name"]
