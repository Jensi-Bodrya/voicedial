import pytest

from realtime.config import Settings
from realtime.native_s2s import (
    NATIVE_MODEL_DEFAULTS,
    NativeModelSpec,
    native_model_spec,
    native_s2s_gaps,
    native_session_instructions,
    supports_proactive_reply,
)


def test_native_model_lanes_have_current_realtime_defaults():
    assert NATIVE_MODEL_DEFAULTS["gemini"].model == "gemini-3.1-flash-live-preview"
    assert NATIVE_MODEL_DEFAULTS["openai"].model == "gpt-realtime-2.1"
    assert NATIVE_MODEL_DEFAULTS["xai"].model == "grok-voice-think-fast-2.0"
    assert NATIVE_MODEL_DEFAULTS["aws"].model == "amazon.nova-2-sonic-v1:0"


def test_native_model_allows_explicit_ab_overrides():
    settings = Settings(
        app_env="test",
        feature_native_sts=True,
        native_sts_provider="gemini",
        native_sts_model="gemini-live-canary",
        native_sts_voice="Kore",
    )
    spec = native_model_spec(settings)
    assert spec.model == "gemini-live-canary"
    assert spec.voice == "Kore"


def test_native_lane_reports_only_missing_secrets():
    settings = Settings(
        app_env="test",
        feature_native_sts=True,
        native_sts_provider="openai",
    )
    env = {
        "LIVEKIT_URL": "wss://example.livekit.cloud",
        "LIVEKIT_API_KEY": "key",
        "LIVEKIT_API_SECRET": "secret",
    }
    assert native_s2s_gaps(settings, env) == ["OPENAI_API_KEY"]
    env["OPENAI_API_KEY"] = "provider-key"
    assert native_s2s_gaps(settings, env) == []


def test_unknown_native_provider_is_rejected():
    settings = Settings(app_env="test", native_sts_provider="unknown")
    with pytest.raises(RuntimeError, match="Unsupported NATIVE_STS_PROVIDER"):
        native_model_spec(settings)


def test_gemini_31_waits_for_caller_audio_instead_of_using_unsupported_generate_reply():
    assert supports_proactive_reply(NATIVE_MODEL_DEFAULTS["gemini"]) is False
    assert supports_proactive_reply(NATIVE_MODEL_DEFAULTS["openai"]) is True
    assert (
        supports_proactive_reply(
            NativeModelSpec(
                provider="gemini",
                model="gemini-2.5-flash-native-audio",
                voice="Puck",
                required_environment=("GOOGLE_API_KEY",),
            )
        )
        is True
    )


def test_native_session_always_discloses_ai_on_first_spoken_response():
    instructions = native_session_instructions(
        Settings(app_env="test", native_sts_instructions="Be concise.")
    )
    assert instructions == (
        "Be concise. In your first spoken response, briefly disclose that you are an AI assistant."
    )
