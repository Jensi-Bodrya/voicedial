"""A cut-off phone reply goes into history as what the caller heard, not as what was sent."""

import asyncio
import base64

from realtime.dialogue_state import (
    PHONE_PLAYBACK_LEAD_SECONDS,
    BrowserResponse,
    keep_heard_agent_text,
    phone_heard_text,
)

OPENING = "Hello, Steinbach. Good morning. This is Liam from Win Vending."


def sent(text: str, seconds: float, at: float = 100.0) -> BrowserResponse:
    response = BrowserResponse(None, None, text=text)
    response.first_audio_sent_at = at
    response.audio_frames = int(seconds / 0.02)
    return response


def test_a_reply_cut_off_before_it_reached_the_line_was_not_heard():
    response = sent(OPENING, 4.0)
    assert phone_heard_text(response, 100.0 + PHONE_PLAYBACK_LEAD_SECONDS) == ""


def test_a_reply_cut_off_part_way_keeps_only_the_whole_words_that_played():
    response = sent(OPENING, 4.0)
    heard = phone_heard_text(response, 100.0 + PHONE_PLAYBACK_LEAD_SECONDS + 1.6)
    assert heard and OPENING.startswith(heard)
    assert "Liam" not in heard, "the caller never heard who was calling"
    assert OPENING[len(heard)] == " ", "never a broken word"


def test_a_reply_that_finished_playing_was_heard_in_full():
    response = sent(OPENING, 4.0)
    assert phone_heard_text(response, 106.0) == OPENING


def test_streamed_text_ahead_of_its_audio_is_not_counted_as_heard():
    long_reply = OPENING + " We place a free snack and drink machine at your business."
    response = sent(long_reply, 0.6)  # only the first moment of it has been synthesised
    heard = phone_heard_text(response, 100.0 + PHONE_PLAYBACK_LEAD_SECONDS + 0.5)
    assert len(heard) <= 8


def test_history_keeps_the_heard_part_or_drops_an_unheard_turn():
    state = {
        "recentTurns": [
            {"id": "c1", "speaker": "caller", "text": "Good morning, Monarch", "interrupted": False},
            {"id": "a1", "speaker": "agent", "text": OPENING, "interrupted": True},
        ],
        "interruptedTurnIds": ["a1"],
    }
    half = keep_heard_agent_text(state, "Hello, Steinbach.")
    assert half["recentTurns"][-1] == {"id": "a1", "speaker": "agent", "text": "Hello, Steinbach.", "interrupted": True}
    gone = keep_heard_agent_text(state, "")
    assert [turn["id"] for turn in gone["recentTurns"]] == ["c1"], "the caller's words stay"
    assert gone["interruptedTurnIds"] == []
    assert state["recentTurns"][-1]["text"] == OPENING, "the state passed in is not changed"


def test_an_opening_cut_off_as_soon_as_it_was_sent_is_not_in_the_next_turns_history(monkeypatch):
    import realtime.runtime as runtime
    from test_plivo import start_event
    from test_runtime import QueueWebSocket, RecordingControl, RecordingSTT, RecordingTTS, browser_test_settings

    async def check():
        stt, tts, control, ws = RecordingSTT(), RecordingTTS([50, 1]), RecordingControl(), QueueWebSocket()
        original = control.session_by_token

        async def session(token):
            meta = await original(token)
            meta["session"].update({"provider": "plivo", "providerCallId": "call-test"})
            return meta

        control.session_by_token = session
        monkeypatch.setattr(runtime, "create_stt", lambda settings: stt)
        monkeypatch.setattr(runtime, "create_tts", lambda settings: tts)
        monkeypatch.setattr(runtime, "ControlClient", lambda settings: control)
        task = asyncio.create_task(runtime.run_plivo_media(ws, "token", browser_test_settings()))
        await ws.push_json(start_event())
        mark_index, _, _ = await ws.wait_json("checkpoint")

        async def audio(pcm):
            await ws.push_json({"event": "media", "streamId": "stream-1", "media": {
                "track": "inbound", "payload": base64.b64encode(runtime.audioop.lin2ulaw(pcm, 2)).decode("ascii"),
            }})

        # The caller talks over the opening the moment it is sent: none of it has played yet.
        await audio((4000).to_bytes(2, "little", signed=True) * 800)
        clear_index, _, _ = await ws.wait_json("clearAudio", after=mark_index)
        await audio(b"\x00\x00" * 800)
        await ws.wait_json("checkpoint", after=clear_index)
        await ws.push_json({"event": "stop"})
        await asyncio.wait_for(task, 1)
        caller_states = [state for text, state in control.calls if text is not None]
        assert caller_states, "the caller's words got a reply"
        history = caller_states[-1]
        assert "agent-greeting" not in [turn["id"] for turn in history["recentTurns"]], (
            "an opening nobody heard must not read as said, or the agent skips saying who it is"
        )
        assert history["interruptedTurnIds"] == []

    asyncio.run(check())
