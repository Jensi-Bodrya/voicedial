import asyncio

import httpx
import pytest
from fastapi import FastAPI
from httpx import ASGITransport

from realtime.adapters.azure import AzureTTS, azure_status
from realtime.adapters.base import TTSConfig
from realtime.adapters.factory import create_tts
from realtime.config import Settings
from realtime.free_speech import settings_for_session
from realtime.voice_preview import preview_router


def config(**values):
    return Settings(_env_file=None, azure_speech_key='test-key', azure_speech_region='eastus', **values)


class Pieces(httpx.AsyncByteStream):
    async def __aiter__(self):
        yield b'\x01'
        yield b'\x02\x03\x04'


@pytest.mark.asyncio
@pytest.mark.parametrize('language,voice', [('en-US', 'en-US-JennyNeural'), ('en-CA', 'en-CA-ClaraNeural'), ('hi-IN', 'hi-IN-SwaraNeural'), ('gu-IN', 'gu-IN-DhwaniNeural')])
async def test_azure_streams_aligned_pcm_escapes_text_and_reuses_client(language, voice):
    requests = []
    def handle(request):
        requests.append(request)
        return httpx.Response(200, stream=Pieces())
    tts = AzureTTS('test-key', 'eastus')
    tts._client = httpx.AsyncClient(transport=httpx.MockTransport(handle))
    await tts.start(TTSConfig(language=language, voice_id=voice, pace=1.08, sample_rate=8000))
    for turn in ['one', 'two']:
        chunks = [c async for c in tts.synthesize('A & B <hello>', turn)]
        assert b''.join(c.pcm16 for c in chunks) == b'\x01\x02\x03\x04'
        assert all(c.sample_rate == 8000 and c.turn_id == turn and len(c.pcm16) % 2 == 0 for c in chunks)
    assert len(requests) == 2
    assert requests[0].headers['X-Microsoft-OutputFormat'] == 'raw-8khz-16bit-mono-pcm'
    assert requests[0].headers['Ocp-Apim-Subscription-Key'] == 'test-key'
    ssml = requests[0].content.decode()
    assert f'name="{voice}"' in ssml and 'rate="+8%"' in ssml
    assert 'A &amp; B &lt;hello&gt;' in ssml
    await tts.close()


@pytest.mark.asyncio
async def test_azure_emits_audio_before_end_and_cancels_pending_network():
    waiting = asyncio.Event()
    class Slow(httpx.AsyncByteStream):
        async def __aiter__(self):
            yield b'\x01\x02'
            waiting.set()
            await asyncio.Event().wait()
    tts = AzureTTS('test-key', 'eastus')
    tts._client = httpx.AsyncClient(transport=httpx.MockTransport(lambda _: httpx.Response(200, stream=Slow())))
    await tts.start(TTSConfig(language='en-CA', voice_id='en-CA-LiamNeural'))
    played = []
    async def consume():
        async for chunk in tts.synthesize('Hello', 'cancel'):
            played.append(chunk)
    task = asyncio.create_task(consume())
    await asyncio.wait_for(waiting.wait(), 1)
    assert len(played) == 1
    await tts.cancel('cancel')
    with pytest.raises(asyncio.CancelledError):
        await task
    assert not tts._tasks
    await tts.close()


@pytest.mark.asyncio
@pytest.mark.parametrize('status', [401, 429, 503])
async def test_azure_failure_never_falls_back_or_exposes_response(status):
    tts = AzureTTS('test-key', 'eastus')
    tts._client = httpx.AsyncClient(transport=httpx.MockTransport(lambda _: httpx.Response(status, text='private upstream error')))
    await tts.start(TTSConfig(language='en-US', voice_id='en-US-JennyNeural'))
    with pytest.raises(RuntimeError, match=f'failed \\({status}\\)') as exc:
        _ = [c async for c in tts.synthesize('Hello', 'bad')]
    assert 'private' not in str(exc.value)
    await tts.close()


def test_azure_selection_is_isolated_validated_and_does_not_change_recognition():
    settings = config(speech_provider='sarvam', tts_provider='sarvam', sarvam_api_key='test-stt', llm_api_key='test-llm')
    speech = {'stack': 'azure', 'language': 'en-CA', 'voice': 'en-CA-ClaraNeural', 'pace': 1}
    selected = settings_for_session(settings, {'goal': {'speech': speech}})
    selected.assert_live()
    assert isinstance(create_tts(selected), AzureTTS)
    assert selected.speech_provider == settings.speech_provider == 'sarvam'
    assert settings.tts_provider == 'sarvam' and selected.tts_provider == 'azure'
    with pytest.raises(ValueError):
        settings_for_session(settings, {'goal': {'speech': {**speech, 'voice': 'en-IN-NeerjaNeural'}}})
    with pytest.raises(RuntimeError):
        settings_for_session(settings.model_copy(update={'azure_speech_key': ''}), {'goal': {'speech': speech}})
    assert azure_status(settings) == {'ready': True, 'reason': ''}
    assert not azure_status(settings.model_copy(update={'azure_speech_region': 'http://untrusted'}))['ready']


@pytest.mark.asyncio
async def test_preview_requires_internal_auth_and_returns_wav_with_selected_voice(monkeypatch):
    settings = config()
    app = FastAPI()
    app.include_router(preview_router(settings))
    observed = []
    class TTS:
        async def start(self, value): observed.append(value)
        async def synthesize(self, text, turn):
            from realtime.adapters.base import AudioChunk
            observed.append(text)
            yield AudioChunk(pcm16=b'\0\0' * 100, sample_rate=16000)
        async def close(self): observed.append('closed')
    monkeypatch.setattr('realtime.voice_preview.create_tts', lambda _: TTS())
    body = {'stack': 'azure', 'language': 'en-CA', 'voice': 'en-CA-LiamNeural', 'pace': 0.92, 'text': 'Hello, Toronto.'}
    async with httpx.AsyncClient(transport=ASGITransport(app=app), base_url='http://test') as client:
        assert (await client.post('/internal/voice-preview', json=body)).status_code == 401
        headers = {'x-internal-token': settings.internal_service_token}
        result = await client.post('/internal/voice-preview', json=body, headers=headers)
        assert result.status_code == 200 and result.content[:4] == b'RIFF'
        assert result.headers['cache-control'] == 'no-store'
        assert observed[0].voice_id == body['voice'] and observed[0].pace == 0.92
        assert observed[-1] == 'closed'
        assert (await client.post('/internal/voice-preview', json={**body, 'text': 'x' * 301}, headers=headers)).status_code == 422
        assert (await client.post('/internal/voice-preview', json={**body, 'voice': 'hi-IN-SwaraNeural'}, headers=headers)).status_code == 400

@pytest.mark.asyncio
async def test_streamed_llm_speaks_before_completion_and_bounds_segments():
    from realtime.adapters.base import AudioChunk
    tts = AzureTTS('test-key', 'eastus')
    spoken = []
    async def synthesize(text, turn_id):
        spoken.append(text)
        yield AudioChunk(pcm16=b'\0\0', turn_id=turn_id)
    tts.synthesize = synthesize
    async def text():
        yield 'Hello there. '
        assert spoken == ['Hello there. ']
        yield 'Here is the next sentence. '
        yield 'long ' * 100
    chunks = [c async for c in tts.synthesize_stream(text(), 'stream')]
    assert len(chunks) >= 4
    assert all(len(segment) <= 240 for segment in spoken)
    assert ''.join(spoken) == 'Hello there. Here is the next sentence. ' + 'long ' * 100
    assert not tts._stream_tasks


@pytest.mark.asyncio
async def test_switching_languages_restores_selected_accent_and_voice():
    tts = AzureTTS('test-key', 'eastus')
    await tts.start(TTSConfig(language='en-CA', voice_id='en-CA-LiamNeural', pace=0.92))
    await tts.set_language('en-IN')
    assert tts._config.voice_id == 'en-CA-LiamNeural'
    await tts.set_language('hi-IN')
    assert tts._config.voice_id == 'hi-IN-MadhurNeural'
    await tts.set_language('en-US')
    assert tts._config.voice_id == 'en-CA-LiamNeural'
    assert tts._config.pace == 0.92
    await tts.close()


def test_saved_azure_voice_is_used_for_phone_greeting_and_browser_configuration():
    from realtime.runtime import telephony_voice, session_tts_voice
    speech = {'stack': 'azure', 'language': 'en-US', 'voice': 'en-US-AriaNeural', 'pace': 1.08}
    meta = {'goal': {'speech': speech}, 'session': {'rawConfigJson': {'ttsSpeaker': 'simran'}}}
    selected = settings_for_session(config(), meta)
    assert telephony_voice(selected, meta) == ('en-US', 'en-US-AriaNeural', 1.08)
    assert session_tts_voice({'speech': speech}, selected) == ('en-US-AriaNeural', 1.08)
