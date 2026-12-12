"""v2 agents: filler on slow replies, mid-call language switches, quiet callers, Hindi backchannels."""

import asyncio

import pytest

import realtime.runtime as runtime
from realtime.adapters.base import TranscriptEvent, TTSConfig
from realtime.adapters.sarvam import SarvamStreamingTTS
from realtime.config import Settings

SPEC_META = {"goal": {"agent_spec": {"languages": {"start": "hi-IN", "allowed": ["hi-IN", "en-IN"]}}}}


def test_hindi_backchannels_do_not_interrupt():
    configured = Settings().vad_backchannels
    for text in ["हाँ।", "जी", "हाँ जी", "अच्छा", "ठीक है।", "haan ji", "હા"]:
        assert runtime.is_backchannel(text, configured), text
    assert not runtime.is_backchannel("नहीं, मुझे नहीं चाहिए", configured)


def test_multilingual_agents_listen_with_detection():
    assert runtime.stt_profile(SPEC_META, "hi-IN") == "hinglish-IN"
    assert runtime.stt_profile({"goal": {"goal_type": "open_conversation"}}, "en-IN") == "en-IN"
    single = {"goal": {"agent_spec": {"languages": {"start": "gu-IN", "allowed": ["gu-IN"]}}}}
    assert runtime.stt_profile(single, "gu-IN") == "gu-IN"


def test_legacy_agents_keep_the_original_decide_request():
    event = TranscriptEvent(text="haan", is_final=True, language="hi-IN", confidence=0.9)
    assert runtime.decide_extras({"goal": {}}, event, "silence") == {}
    assert runtime.decide_extras(SPEC_META, event, "silence") == {
        "system_event": "silence",
        "detected_language": "hi-IN",
        "detected_confidence": 0.9,
    }
    assert runtime.filler_for({"goal": {}}, "hi-IN", 0) is None
    assert runtime.filler_for(SPEC_META, "hi-IN", 1) == "जी,"


def test_silence_is_due_only_for_an_active_conversation():
    active = {"policyState": "ACTIVE"}
    assert runtime.silence_due(active, 0.0, 8.0, 8.0)
    assert not runtime.silence_due(active, 0.0, 7.9, 8.0)
    assert not runtime.silence_due({"policyState": "DISCLOSURE"}, 0.0, 20.0, 8.0)
    assert not runtime.silence_due(None, 0.0, 20.0, 8.0)
    assert not runtime.silence_due(active, 0.0, 20.0, 0)


class SlowControl:
    def __init__(self, events, delay=0.0):
        self.events = events
        self.delay = delay
        self.kwargs = None

    async def decide_stream(self, call_id, caller_text, state, language, **kwargs):
        self.kwargs = kwargs
        for event in self.events:
            if event.get("event") == "speech_delta":
                await asyncio.sleep(self.delay)
            yield event


class TextTTS:
    def __init__(self):
        self.texts = []

    async def synthesize_stream(self, chunks, turn_id):
        async for chunk in chunks:
            self.texts.append(chunk)
            yield b"audio"


FINAL = {"event": "final", "result": {"decision": {"speech_text": "जी, कल आएगा।", "action": "CONTINUE"}}}


@pytest.mark.asyncio
async def test_slow_reply_gets_one_filler_that_stays_out_of_the_transcript():
    control = SlowControl([{"event": "speech_delta", "text": "जी, कल आएगा।"}, FINAL], delay=0.15)
    tts = TextTTS()
    response = runtime.BrowserResponse(source_pcm=None, state_before=None)

    async def on_audio(_chunk):
        return None

    await runtime.stream_decision_to_tts(
        control, tts, response, call_id="c", caller_text="order kab?", state=None, language="hi-IN",
        turn_id="t", on_audio=on_audio, filler="हम्म,", filler_after_ms=50,
        detected_language="hi-IN", detected_confidence=0.8,
    )
    assert tts.texts == ["हम्म, ", "जी, कल आएगा।"]
    assert response.text == "जी, कल आएगा।"
    assert control.kwargs == {"detected_language": "hi-IN", "detected_confidence": 0.8}


@pytest.mark.asyncio
async def test_fast_reply_has_no_filler_and_language_switch_runs_first():
    switched = []
    control = SlowControl([{"event": "language", "language": "en-IN"}, {"event": "speech_delta", "text": "Sure."}, FINAL])
    tts = TextTTS()
    response = runtime.BrowserResponse(source_pcm=None, state_before=None)

    async def on_language(language):
        switched.append((language, list(tts.texts)))

    async def on_audio(_chunk):
        return None

    await runtime.stream_decision_to_tts(
        control, tts, response, call_id="c", caller_text="speak in english", state=None, language="hi-IN",
        turn_id="t", on_audio=on_audio, on_language=on_language, filler="हम्म,", filler_after_ms=500,
    )
    assert switched == [("en-IN", [])]
    assert tts.texts == ["Sure."]
    assert control.kwargs == {}


class FakeSocket:
    close_code = None

    def __init__(self, sent):
        self.sent = sent

    async def send(self, message):
        self.sent.append(message)

    async def close(self):
        self.close_code = 1000


@pytest.mark.asyncio
async def test_tts_reconnects_with_the_new_language(monkeypatch):
    sent: list[list[str]] = []

    async def connect(*_args, **_kwargs):
        sent.append([])
        return FakeSocket(sent[-1])

    monkeypatch.setattr("realtime.adapters.sarvam.websockets.connect", connect)
    tts = SarvamStreamingTTS("key", speaker="simran_enhi_customer")
    await tts.start(TTSConfig(language="hi-IN", voice_id="simran_enhi_customer"))
    await tts._ensure_connection()
    assert len(sent) == 1
    await tts.set_language("en-IN")
    await tts._ensure_connection()
    assert len(sent) == 2
    assert '"language_code": "en-IN"' in sent[1][0]
    await tts.close()


@pytest.mark.asyncio
async def test_word_chunks_are_sent_without_waiting_for_the_next_word():
    from realtime.adapters.sarvam import _speech_text_chunks

    async def deltas():
        yield "Namaste, "
        yield "kaise "
        yield "hain"
        yield "?"

    assert [chunk async for chunk in _speech_text_chunks(deltas())] == ["Namaste, ", "kaise ", "hain?"]


@pytest.mark.asyncio
async def test_control_clients_share_one_process_wide_pool():
    from realtime.control import ControlClient
    from realtime.http import close_shared_client

    control = ControlClient(Settings())
    first = control._turn_client()
    assert control._turn_client() is first
    # Ending one call leaves the pool open for the other calls in the process.
    await control.aclose()
    assert ControlClient(Settings())._turn_client() is first
    assert not first.is_closed
    await close_shared_client()
    assert first.is_closed
    assert control._turn_client() is not first
    await close_shared_client()


@pytest.mark.parametrize(
    "text",
    ["hmm", "Hmmm.", "okay", "got it", "uhhh", "okay okay", "hmm, got it", "haan haan", "हाँ जी", "अच्छा ठीक है", "mhm"],
)
def test_acknowledgements_count_as_backchannels(text):
    assert runtime.is_backchannel(text, Settings().vad_backchannels), text


@pytest.mark.parametrize(
    "text",
    ["no", "uh-uh", "mm-mm", "okay but wait", "hold on", "yes please call later", "नहीं", "", "..."],
)
def test_real_speech_is_not_a_backchannel(text):
    assert not runtime.is_backchannel(text, Settings().vad_backchannels), text


def due(speech_ms, *, hold=True, floor=False, backchannel=False):
    return runtime.voice_barge_in_due(
        Settings(), speech_ms, hold=hold, caller_took_floor=floor, backchannel_so_far=backchannel
    )


def test_voice_over_the_agent_holds_until_words_or_sustained_speech():
    assert not due(100, hold=False), "too short to be speech at all"
    assert due(150, hold=False), "nothing is playing, so voice alone interrupts"
    assert not due(400), "a short sound with no words yet keeps the agent talking"
    assert due(800), "sustained speech stops the agent even if the recognizer is slow"
    assert due(150, floor=True), "real words stop the agent straight away"
    assert not due(1200, backchannel=True), "a run of acknowledgements still holds"
    assert due(1800, backchannel=True), "acknowledgements cannot hold the floor forever"


@pytest.mark.asyncio
async def test_backchannel_over_a_question_is_kept_as_the_answer():
    async def finish(text):
        task = asyncio.create_task(asyncio.sleep(0, TranscriptEvent(text=text, is_final=True)))
        return await runtime.filter_backchannel_result(
            task,
            agent_was_speaking=True,
            configured=Settings().vad_backchannels,
            fallback_language="en-IN",
            agent_asked_question=lambda: True,
        )

    assert (await finish("yes")).text == "yes"
