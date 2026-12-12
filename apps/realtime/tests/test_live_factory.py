import asyncio
from unittest.mock import patch

import httpx

from realtime.adapters.base import STTConfig
from realtime.adapters.sarvam import (
    SarvamRealtimeSTT,
    parse_sarvam_event,
    realtime_stt_model,
    stt_language_code,
    stt_mode,
    tts_language_code,
)
from realtime.audio import pcm16_to_wav, resample_pcm16
from realtime.config import Settings
from realtime.adapters.factory import create_stt, create_tts
from realtime.adapters.fake import FakeSTT, FakeTTS
from realtime.adapters.sarvam import SarvamStreamingTTS
from realtime.adapters.voicestudio import (
    PreferVoiceStudioTTS,
    VoiceStudioTTS,
    candidate_base_urls,
    clear_health_cache,
)


def test_realtime_stt_model_and_mode_mapping():
    assert realtime_stt_model("saaras:v3-realtime") == "saaras:v3-realtime"
    assert realtime_stt_model("saaras:v4") == "saaras:v4"
    assert realtime_stt_model("saarika:v2.5") == "saaras:v3-realtime"
    assert stt_mode("hinglish-IN") == "codemix"
    assert stt_mode("en-IN") == "transcribe"


def test_sarvam_language_codes_map_product_profiles():
    assert stt_language_code("hinglish-IN") == "auto"
    assert stt_language_code("unknown") == "auto"
    assert stt_language_code("hi-IN") == "hi-IN"
    assert stt_language_code("en-IN") == "en-IN"
    assert stt_language_code("gu-IN") == "gu-IN"
    assert stt_language_code("od-IN") == "or-IN"
    assert stt_language_code("not-a-language") == "auto"
    assert tts_language_code("hinglish-IN") == "hi-IN"
    assert tts_language_code("gu-IN") == "gu-IN"
    assert tts_language_code("en") == "en-IN"


def test_stt_skips_short_audio_without_opening_an_utterance():
    async def _run():
        stt = SarvamRealtimeSTT("test-key")
        stt._config = STTConfig(language="hinglish-IN")
        short = await stt.transcribe_utterance(b"\x00\x01" * 100)
        assert short.text == ""
        assert stt._current_utterance_idx is None

    asyncio.run(_run())


def test_wav_roundtrip_is_valid_riff():
    pcm = b"\x00\x01" * 160
    wav = pcm16_to_wav(pcm, 16000)
    assert wav[:4] == b"RIFF"
    assert b"WAVE" in wav[:12]


def test_resample_changes_length():
    pcm = b"\x00\x00" * 16000
    out = resample_pcm16(pcm, 16000, 8000)
    assert 7000 < len(out) // 2 < 9000


def test_fake_stt_only_when_allowed():
    settings = Settings(
        _env_file=None,
        app_env="test",
        allow_fake_providers=True,
        speech_provider="fake",
        tts_provider="fake",
        sarvam_api_key="",
    )
    assert isinstance(create_stt(settings), FakeSTT)


def test_voicestudio_urls_add_localhost_for_compose_dns():
    assert candidate_base_urls("http://voicestudio:3900") == [
        "http://voicestudio:3900",
        "http://127.0.0.1:3900",
    ]
    assert candidate_base_urls("http://127.0.0.1:3900") == ["http://127.0.0.1:3900"]


def test_voicestudio_tts_is_opt_in_only():
    disabled = Settings(
        _env_file=None,
        app_env="local",
        allow_fake_providers=False,
        tts_provider="voicestudio",
        feature_voicestudio_live=False,
        sarvam_api_key="k",
    )
    try:
        create_tts(disabled)
        assert False, "expected RuntimeError"
    except RuntimeError as exc:
        assert "VoiceStudio" in str(exc)
    live = Settings(
        _env_file=None,
        app_env="local",
        allow_fake_providers=False,
        tts_provider="voicestudio",
        feature_voicestudio_live=True,
        voicestudio_base_url="http://voicestudio:3900",
        sarvam_api_key="k",
    )
    tts = create_tts(live)
    assert isinstance(tts, PreferVoiceStudioTTS)
    assert isinstance(tts.primary, VoiceStudioTTS)
    assert isinstance(tts.fallback, SarvamStreamingTTS)


def test_live_flag_prefers_voicestudio_with_sarvam_fallback():
    settings = Settings(
        _env_file=None,
        app_env="local",
        allow_fake_providers=False,
        tts_provider="sarvam",
        feature_voicestudio_live=True,
        sarvam_api_key="k",
    )
    tts = create_tts(settings)
    assert isinstance(tts, PreferVoiceStudioTTS)


def test_prefer_voicestudio_uses_warm_engine_when_health_ok():
    import threading
    from http.server import BaseHTTPRequestHandler, HTTPServer

    from realtime.adapters.base import TTSConfig
    from realtime.audio import pcm16_to_wav

    wav = pcm16_to_wav(b"\x00\x01" * 320, 16000)

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b'{"ok":true}')

        def do_POST(self):
            self.send_response(200)
            self.send_header("Content-Type", "audio/wav")
            self.end_headers()
            self.wfile.write(wav)

        def log_message(self, *_args):
            return

    server = HTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    clear_health_cache()

    async def _run():
        primary = VoiceStudioTTS(f"http://127.0.0.1:{server.server_port}", "", voice_id="alloy")
        wrapper = PreferVoiceStudioTTS(primary, FakeTTS())
        await wrapper.start(TTSConfig(language="hi-IN"))
        assert wrapper.provider_name == "voicestudio"
        chunks = [chunk async for chunk in wrapper.synthesize("Namaste", "turn_1")]
        assert chunks[0].pcm16
        assert chunks[0].sample_rate == 16000

    try:
        asyncio.run(_run())
    finally:
        server.shutdown()
        clear_health_cache()


def test_prefer_voicestudio_uses_fallback_when_cold():
    from realtime.adapters.base import TTSConfig

    class ColdVoiceStudio:
        warm = False
        provider_name = "voicestudio"

        async def start(self, config):
            self.warm = False

        async def synthesize(self, text, turn_id):
            raise RuntimeError("voicestudio_cold")
            yield  # pragma: no cover

        async def cancel(self, turn_id):
            return None

        async def close(self):
            return None

    async def _run():
        wrapper = PreferVoiceStudioTTS(ColdVoiceStudio(), FakeTTS())
        await wrapper.start(TTSConfig())
        chunks = [chunk async for chunk in wrapper.synthesize("hello", "turn_1")]
        assert chunks
        assert wrapper.provider_name == "sarvam"

    asyncio.run(_run())


def test_voicestudio_decodes_wav_payload():
    from realtime.audio import pcm16_to_wav

    wav = pcm16_to_wav(b"\x00\x01" * 160, 16000)
    captured: dict[str, object] = {}

    class FakeClient:
        def __init__(self, *args, **kwargs) -> None:
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return False

        async def post(self, url, json=None, headers=None, timeout=None):
            captured["url"] = url
            captured["json"] = json
            request = httpx.Request("POST", url)
            return httpx.Response(200, request=request, content=wav)

    async def _run():
        tts = VoiceStudioTTS("http://127.0.0.1:3900", "", warm=True, engine="omnivoice", voice_id="alloy")
        with patch("realtime.adapters.voicestudio.shared_client", FakeClient):
            chunks = [chunk async for chunk in tts.synthesize("Namaste", "turn_1")]
        assert captured["json"] == {
            "input": "Namaste",
            "voice": "alloy",
            "response_format": "wav",
            "model": "omnivoice",
            "language": "en-IN",
        }
        assert chunks[0].pcm16
        assert chunks[0].sample_rate == 16000

    asyncio.run(_run())


def test_assert_live_allows_voicestudio_when_flag_and_sarvam_fallback_exist():
    Settings(
        _env_file=None,
        app_env="local",
        allow_fake_providers=False,
        speech_provider="sarvam",
        tts_provider="voicestudio",
        feature_voicestudio_live=True,
        sarvam_api_key="k",
        llm_provider="deepseek",
        llm_api_key="k",
    ).assert_live()


def test_live_stt_requires_key():
    settings = Settings(
        _env_file=None,
        app_env="local",
        allow_fake_providers=False,
        speech_provider="sarvam",
        sarvam_api_key="",
    )
    try:
        create_stt(settings)
        assert False, "expected RuntimeError"
    except RuntimeError as exc:
        assert "SARVAM_API_KEY" in str(exc)


def test_latest_speech_defaults_and_classic_voice_migration():
    from realtime.adapters.base import TTSConfig
    from realtime.adapters.sarvam import SarvamStreamingTTS, SarvamRealtimeSTT
    settings = Settings(_env_file=None)
    assert settings.sarvam_stt_model == 'saaras:v4'
    assert settings.sarvam_tts_model == 'bulbul:v4-flash'
    assert SarvamRealtimeSTT('test-key', 'saaras:v4-realtime').model == 'saaras:v4'
    tts = SarvamStreamingTTS('test-key')
    tts._config = TTSConfig(language='hi-IN', voice_id='priya')
    assert tts._configuration()['data']['speaker'] == 'aparna_hi_customer'
    tts._config = TTSConfig(language='en-IN', voice_id='simran_en_customer')
    assert tts._configuration()['data']['speaker'] == 'simran_en_customer'
