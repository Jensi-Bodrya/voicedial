import asyncio
import threading
from pathlib import Path
from types import SimpleNamespace
import sys

import pytest

from realtime.adapters.base import STTConfig, TTSConfig
from realtime.adapters.edge import EdgeTTS
from realtime.adapters.factory import create_stt, create_tts
from realtime.adapters.whisper import WhisperSTT
from realtime.config import Settings
from realtime.free_speech import free_speech_status, settings_for_session, session_speech


def free_settings(**overrides):
    return Settings(_env_file=None, feature_free_speech=True, speech_provider='whisper', tts_provider='edge',
                    llm_provider='deepseek', llm_api_key='test-key', **overrides)


def test_free_factory_is_explicit_and_needs_no_sarvam_key():
    settings = free_settings(sarvam_api_key='')
    settings.assert_live()
    assert isinstance(create_stt(settings), WhisperSTT)
    assert isinstance(create_tts(settings), EdgeTTS)
    disabled = settings.model_copy(update={'feature_free_speech': False})
    with pytest.raises(RuntimeError):
        create_stt(disabled)
    with pytest.raises(RuntimeError):
        create_tts(disabled)


def test_saved_profile_overrides_only_its_own_session():
    base = Settings(_env_file=None, feature_free_speech=True, speech_provider='sarvam', tts_provider='sarvam')
    meta = {'goal': {'speech': {'stack': 'whisper_edge', 'language': 'hi-IN', 'voice': 'hi-IN-SwaraNeural', 'pace': 1.08}}}
    selected = settings_for_session(base, meta)
    assert selected.speech_provider == 'whisper'
    assert selected.tts_provider == 'edge'
    assert base.speech_provider == 'sarvam'
    with pytest.raises(RuntimeError):
        settings_for_session(base.model_copy(update={'feature_free_speech': False}), meta)
    meta['goal']['speech']['voice'] = 'arbitrary-voice'
    with pytest.raises(ValueError):
        settings_for_session(base, meta)
    assert session_speech(free_settings(), {})['voice'] == 'en-IN-NeerjaNeural'


def test_disabled_free_speech_never_checks_or_downloads_models():
    assert free_speech_status(Settings(_env_file=None, feature_free_speech=False))['ready'] is False


@pytest.mark.asyncio
async def test_whisper_selects_model_and_filters_silence_without_losing_real_thanks(monkeypatch):
    selected = []
    def transcribe(samples, **kwargs):
        assert kwargs['language'] == 'hi'
        assert kwargs['beam_size'] == 1
        assert kwargs['vad_filter'] is True
        assert samples.dtype.name == 'float32'
        return iter([
            SimpleNamespace(text='Thank you.', no_speech_prob=0.1, avg_logprob=-0.1),
            SimpleNamespace(text='Please subscribe', no_speech_prob=0.9, avg_logprob=-0.1),
        ]), SimpleNamespace(language='hi')
    def load(model, cache, threads):
        selected.append(model)
        return SimpleNamespace(transcribe=transcribe), threading.Lock()
    monkeypatch.setattr('realtime.adapters.whisper.load_model', load)
    stt = WhisperSTT()
    await stt.start(STTConfig(language='hi-IN'))
    assert selected == ['small']
    assert (await stt.transcribe_utterance(b'\x00\x00' * 16000)).text == ''
    speech = (2000).to_bytes(2, 'little', signed=True) * 16000
    event = await stt.transcribe_utterance(speech)
    assert event.text == 'Thank you.'
    assert event.confidence is None
    assert stt.audio_duration_s == 2
    await stt.close()


@pytest.mark.asyncio
async def test_edge_decodes_mp3_and_keeps_voice_pace_and_text(monkeypatch):
    observed = {}
    mp3 = (Path(__file__).parent / 'fixtures/english-tone.mp3').read_bytes()
    class Communicate:
        def __init__(self, text, **kwargs):
            observed.update({'text': text, **kwargs})
        async def stream(self):
            yield {'type': 'WordBoundary', 'text': 'Hello'}
            for offset in range(0, len(mp3), 2048):
                yield {'type': 'audio', 'data': mp3[offset:offset + 2048]}
    monkeypatch.setitem(sys.modules, 'edge_tts', SimpleNamespace(Communicate=Communicate))
    tts = EdgeTTS()
    await tts.start(TTSConfig(language='hi-IN', voice_id='hi-IN-SwaraNeural', pace=1.08, sample_rate=16000))
    chunks = [chunk async for chunk in tts.synthesize(' Hello & welcome. ', 'turn1')]
    assert observed['voice'] == 'hi-IN-SwaraNeural'
    assert observed['rate'] == '+8%'
    assert observed['text'] == 'Hello & welcome.'
    assert sum(len(chunk.pcm16) for chunk in chunks) > 1000
    assert all(chunk.sample_rate == 16000 for chunk in chunks)
    assert tts._tasks == {}
    with pytest.raises(ValueError):
        await tts.start(TTSConfig(language='hi-IN', voice_id='en-IN-NeerjaNeural'))


@pytest.mark.asyncio
async def test_edge_network_timeout_does_not_cancel_slow_playback(monkeypatch):
    mp3 = (Path(__file__).parent / 'fixtures/english-tone.mp3').read_bytes()
    class Communicate:
        def __init__(self, *_args, **_kwargs): pass
        async def stream(self):
            for offset in range(0, len(mp3), 2048):
                yield {'type': 'audio', 'data': mp3[offset:offset + 2048]}
    monkeypatch.setitem(sys.modules, 'edge_tts', SimpleNamespace(Communicate=Communicate))
    monkeypatch.setattr('realtime.adapters.edge.EDGE_NETWORK_TIMEOUT_SECONDS', 0.02)
    tts = EdgeTTS()
    await tts.start(TTSConfig(language='en-IN', voice_id='en-IN-NeerjaNeural'))
    chunks = []
    async for chunk in tts.synthesize('Hello', 'slow-playback'):
        chunks.append(chunk)
        if len(chunks) == 1:
            await asyncio.sleep(0.05)
    assert sum(len(chunk.pcm16) for chunk in chunks) > 1000
    assert not tts._tasks


@pytest.mark.asyncio
async def test_edge_cancels_a_pending_turn_without_paid_fallback(monkeypatch):
    started = asyncio.Event()
    class Communicate:
        def __init__(self, *_args, **_kwargs): pass
        async def stream(self):
            started.set()
            await asyncio.Event().wait()
            yield {'type': 'audio', 'data': b''}
    monkeypatch.setitem(sys.modules, 'edge_tts', SimpleNamespace(Communicate=Communicate))
    tts = EdgeTTS()
    await tts.start(TTSConfig(language='en-IN', voice_id='en-IN-NeerjaNeural'))
    async def speak():
        return [chunk async for chunk in tts.synthesize('Hello', 'turn2')]
    task = asyncio.create_task(speak())
    await asyncio.wait_for(started.wait(), 1)
    await tts.cancel('turn2')
    with pytest.raises(asyncio.CancelledError):
        await task
    assert not tts._tasks


@pytest.mark.asyncio
async def test_edge_service_failure_remains_an_error(monkeypatch):
    class Communicate:
        def __init__(self, *_args, **_kwargs): pass
        async def stream(self):
            raise RuntimeError('service unavailable')
            yield {}
    monkeypatch.setitem(sys.modules, 'edge_tts', SimpleNamespace(Communicate=Communicate))
    tts = EdgeTTS()
    await tts.start(TTSConfig(language='en-IN', voice_id='en-IN-NeerjaNeural'))
    with pytest.raises(RuntimeError, match='service unavailable'):
        _ = [chunk async for chunk in tts.synthesize('Hello', 'turn3')]


@pytest.mark.asyncio
async def test_usage_records_actual_free_providers():
    from realtime.runtime import persist_session_usage
    lines = []
    class Control:
        async def persist_usage(self, _org, _call, value): lines.extend(value)
        async def persist_trace(self, *_args): pass
    await persist_session_usage(Control(), SimpleNamespace(provider_name='whisper', audio_duration_s=4),
                                organisation_id='org', call_id='call', tts_provider='edge', tts_characters=50)
    assert [line['provider'] for line in lines] == ['whisper', 'edge']


@pytest.mark.parametrize('model', ['base', 'small'])
def test_agent_can_select_a_preconfigured_free_recognition_model(model):
    settings = free_settings()
    meta = {'goal': {'speech': {'stack': 'whisper_edge', 'language': 'en-IN', 'voice': 'en-IN-NeerjaNeural', 'recognitionModel': model}}}
    chosen = settings_for_session(settings, meta)
    assert chosen.whisper_model == model
    assert chosen.whisper_model_multi == model
    meta['goal']['speech']['recognitionModel'] = 'untrusted-model'
    with pytest.raises(ValueError):
        settings_for_session(settings, meta)


def test_free_readiness_accepts_packaged_models_without_downloading(monkeypatch, tmp_path):
    for name in ['base', 'small']:
        folder = tmp_path / name
        folder.mkdir()
        for file in ['config.json', 'model.bin', 'tokenizer.json']:
            (folder / file).write_text('prepared')
    monkeypatch.setattr('realtime.free_speech.importlib.util.find_spec', lambda _: object())
    def no_download(*args, **kwargs):
        raise AssertionError('Readiness must not download packaged models')
    monkeypatch.setitem(sys.modules, 'faster_whisper.utils', SimpleNamespace(download_model=no_download))
    assert free_speech_status(free_settings(whisper_cache_dir=str(tmp_path)))['ready'] is True
