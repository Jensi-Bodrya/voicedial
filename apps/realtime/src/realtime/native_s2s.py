"""Feature-gated LiveKit realtime-model experiments.

The production Exotel path remains cascaded. This module intentionally
uses lazy imports so the heavier LiveKit provider plugins are installed only
in the experiment worker image.
"""

from __future__ import annotations

import os
from dataclasses import dataclass
from typing import Mapping

from realtime.config import Settings


@dataclass(frozen=True)
class NativeModelSpec:
    provider: str
    model: str
    voice: str
    required_environment: tuple[str, ...]


NATIVE_MODEL_DEFAULTS = {
    "gemini": NativeModelSpec(
        provider="gemini",
        model="gemini-3.1-flash-live-preview",
        voice="Puck",
        required_environment=("GOOGLE_API_KEY",),
    ),
    "openai": NativeModelSpec(
        provider="openai",
        model="gpt-realtime-2.1",
        voice="marin",
        required_environment=("OPENAI_API_KEY",),
    ),
    "xai": NativeModelSpec(
        provider="xai",
        model="grok-voice-think-fast-2.0",
        voice="Ara",
        required_environment=("XAI_API_KEY",),
    ),
    "aws": NativeModelSpec(
        provider="aws",
        model="amazon.nova-2-sonic-v1:0",
        voice="tiffany",
        required_environment=("AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_REGION"),
    ),
}

LIVEKIT_ENVIRONMENT = ("LIVEKIT_URL", "LIVEKIT_API_KEY", "LIVEKIT_API_SECRET")
FIRST_RESPONSE_INSTRUCTION = (
    "In your first spoken response, briefly disclose that you are an AI assistant."
)


def native_session_instructions(settings: Settings) -> str:
    return f"{settings.native_sts_instructions.strip()} {FIRST_RESPONSE_INSTRUCTION}".strip()


def supports_proactive_reply(spec: NativeModelSpec) -> bool:
    """Whether LiveKit can trigger a model turn before caller audio arrives."""
    return not (spec.provider == "gemini" and spec.model.startswith("gemini-3.1"))


def native_model_spec(settings: Settings) -> NativeModelSpec:
    provider = settings.native_sts_provider.strip().lower()
    default = NATIVE_MODEL_DEFAULTS.get(provider)
    if default is None:
        supported = ", ".join(sorted(NATIVE_MODEL_DEFAULTS))
        raise RuntimeError(f"Unsupported NATIVE_STS_PROVIDER={provider}; choose {supported}")
    return NativeModelSpec(
        provider=provider,
        model=settings.native_sts_model.strip() or default.model,
        voice=settings.native_sts_voice.strip() or default.voice,
        required_environment=default.required_environment,
    )


def native_s2s_gaps(
    settings: Settings,
    environment: Mapping[str, str] | None = None,
) -> list[str]:
    env = environment or os.environ
    missing: list[str] = []
    if not settings.feature_native_sts:
        missing.append("FEATURE_NATIVE_STS=true")
    spec = native_model_spec(settings)
    for key in (*LIVEKIT_ENVIRONMENT, *spec.required_environment):
        if not str(env.get(key) or "").strip():
            missing.append(key)
    return missing


def create_native_realtime_model(settings: Settings):
    missing = native_s2s_gaps(settings)
    if missing:
        raise RuntimeError("Native speech-to-speech experiment is not configured: " + ", ".join(missing))
    spec = native_model_spec(settings)
    if spec.provider == "gemini":
        from livekit.plugins import google

        return google.realtime.RealtimeModel(
            model=spec.model,
            voice=spec.voice,
            instructions=native_session_instructions(settings),
        )
    if spec.provider == "openai":
        from livekit.plugins import openai

        return openai.realtime.RealtimeModel(model=spec.model, voice=spec.voice)
    if spec.provider == "xai":
        from livekit.plugins import xai

        return xai.realtime.RealtimeModel(model=spec.model, voice=spec.voice)
    from livekit.plugins import aws

    return aws.realtime.RealtimeModel(model=spec.model, voice=spec.voice)
