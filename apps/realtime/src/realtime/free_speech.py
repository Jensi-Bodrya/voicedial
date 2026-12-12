"""Readiness and trusted per-call selection for the optional free speech stack."""
from __future__ import annotations

import importlib.util
from pathlib import Path

from realtime.config import Settings


def free_speech_status(settings: Settings) -> dict:
    if not settings.feature_free_speech:
        return {"ready": False, "reason": "Free speech is not enabled on the realtime server."}
    if any(importlib.util.find_spec(name) is None for name in ["faster_whisper", "edge_tts"]):
        return {"ready": False, "reason": "Install the free-speech extra on the realtime server."}
    try:
        from faster_whisper.utils import download_model
        for name in dict.fromkeys([settings.whisper_model, settings.whisper_model_multi]):
            prepared = Path(settings.whisper_cache_dir) / name if settings.whisper_cache_dir else None
            if prepared is not None and all((prepared / file).is_file() for file in ["model.bin", "config.json", "tokenizer.json"]):
                continue
            download_model(name, cache_dir=settings.whisper_cache_dir or None, local_files_only=True)
    except Exception:
        return {"ready": False, "reason": "Prepare the English and multilingual Whisper models on the realtime server."}
    return {"ready": True, "reason": ""}


def session_speech(settings: Settings, meta: dict) -> dict:
    speech = (meta.get("goal") or {}).get("speech") or ((meta.get("session") or {}).get("rawConfigJson") or {}).get("speech") or {}
    if speech.get('stack', 'workspace') == 'workspace' and settings.speech_provider == 'whisper' and settings.tts_provider == 'edge':
        return { 'stack': 'whisper_edge', 'language': 'en-IN', 'voice': 'en-IN-NeerjaNeural', 'pace': 1 }
    return speech


def settings_for_session(settings: Settings, meta: dict) -> Settings:
    speech = session_speech(settings, meta)
    stack = speech.get("stack", "workspace")
    if stack == "azure":
        from realtime.adapters.azure import validate_voice
        validate_voice(speech.get("language", "en-US"), speech.get("voice", ""), speech.get("pace", 1))
        if not settings.azure_speech_key or not settings.azure_speech_region:
            raise RuntimeError("Configure Azure Speech on the realtime server")
        return settings.model_copy(update={"tts_provider": "azure"})
    if stack == "workspace":
        return settings
    if stack != "whisper_edge" or not settings.feature_free_speech:
        raise RuntimeError("This speech configuration is not enabled on the realtime server")
    from realtime.adapters.edge import EDGE_VOICES
    language = speech.get("language", "en-IN")
    voice = speech.get("voice", "en-IN-NeerjaNeural")
    if voice not in EDGE_VOICES.get(language, set()) or speech.get("pace", 1) not in {0.92, 1, 1.08}:
        raise ValueError("Invalid saved speech configuration")
    model = speech.get("recognitionModel", "auto")
    if model not in {"auto", "base", "small"}:
        raise ValueError("Invalid saved recognition model")
    updates = {"speech_provider": "whisper", "tts_provider": "edge"}
    if model != "auto":
        if model not in {settings.whisper_model, settings.whisper_model_multi}:
            raise ValueError("Recognition model is not configured on this server")
        updates.update({"whisper_model": model, "whisper_model_multi": model})
    return settings.model_copy(update=updates)
