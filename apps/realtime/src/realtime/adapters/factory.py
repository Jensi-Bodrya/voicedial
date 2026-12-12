from __future__ import annotations

from realtime.adapters.fake import FakeSTT, FakeTTS
from realtime.adapters.sarvam import SarvamRealtimeSTT, SarvamStreamingTTS
from realtime.adapters.voicestudio import PreferVoiceStudioTTS, VoiceStudioTTS
from realtime.config import Settings


def create_stt(settings: Settings):
    if settings.speech_provider == 'whisper' and settings.feature_free_speech:
        from realtime.adapters.whisper import WhisperSTT
        return WhisperSTT(settings.whisper_model, settings.whisper_model_multi, settings.whisper_cache_dir, settings.whisper_threads)
    if settings.speech_provider == "sarvam":
        return SarvamRealtimeSTT(settings.sarvam_api_key, settings.sarvam_stt_model)
    if settings.allows_fake() and settings.speech_provider == "fake":
        return FakeSTT()
    raise RuntimeError(f"Unsupported SPEECH_PROVIDER={settings.speech_provider}")


def _sarvam_tts(settings: Settings) -> SarvamStreamingTTS:
    return SarvamStreamingTTS(settings.sarvam_api_key, settings.sarvam_tts_model, settings.sarvam_tts_speaker)


def _voicestudio_tts(settings: Settings) -> VoiceStudioTTS:
    return VoiceStudioTTS(
        settings.voicestudio_base_url,
        settings.voicestudio_api_key,
        engine=settings.voicestudio_tts_engine,
        voice_id=settings.voicestudio_voice_id or settings.sarvam_tts_speaker,
    )


def create_tts(settings: Settings):
    if settings.tts_provider == "azure":
        from realtime.adapters.azure import AzureTTS
        return AzureTTS(settings.azure_speech_key, settings.azure_speech_region)
    if settings.tts_provider == 'edge' and settings.feature_free_speech:
        from realtime.adapters.edge import EdgeTTS
        return EdgeTTS()
    if settings.allows_fake() and settings.tts_provider == "fake":
        return FakeTTS()
    if settings.tts_provider == "voicestudio" and not settings.feature_voicestudio_live:
        raise RuntimeError("VoiceStudio live is disabled")
    if settings.feature_voicestudio_live and settings.tts_provider in {"sarvam", "voicestudio"}:
        if settings.sarvam_api_key:
            return PreferVoiceStudioTTS(_voicestudio_tts(settings), _sarvam_tts(settings))
        if settings.tts_provider == "voicestudio":
            return _voicestudio_tts(settings)
        raise RuntimeError("SARVAM_API_KEY required for live TTS")
    if settings.tts_provider == "sarvam":
        return _sarvam_tts(settings)
    if settings.tts_provider == "voicestudio":
        return _voicestudio_tts(settings)
    raise RuntimeError(f"Unsupported TTS_PROVIDER={settings.tts_provider}")
