from pydantic_settings import BaseSettings, SettingsConfigDict
from pydantic import Field


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=(".env", "../.env", "../../.env"),
        extra="ignore",
        env_ignore_empty=True,
    )

    app_env: str = "local"
    api_base_url: str = "http://localhost:3001"
    internal_service_token: str = "dev-internal-token-change-me"
    max_concurrent_calls: int = 2
    max_call_duration_seconds: int = 300
    call_turn_timeout_ms: int = 2000
    vad_end_silence_ms: int = 450
    vad_start_threshold: float = 0.55
    vad_stop_threshold: float = 0.35
    vad_min_speech_ms: int = 160
    vad_max_utterance_ms: int = 30000
    vad_barge_in_min_ms: int = 120
    vad_barge_in_confirm_ms: int = 180
    neural_audio_enabled: bool = True
    neural_vad_threshold: float = Field(default=0.5, ge=0.1, le=0.95)
    neural_barge_in_ms: int = Field(default=150, ge=100, le=500)
    # While the agent speaks, a caller's voice holds until it says more than these (see ADR 0005).
    # "no" and "uh-uh" stay out on purpose: they are corrections, not encouragement.
    vad_backchannels: str = (
        "haan,han,hanji,haan ji,hmm,hm,uh,um,er,ah,oh,uh huh,uh-huh,mhm,mm,okay,ok,ok ji,alright,all right,"
        "got it,gotcha,i see,sure,achha,accha,acha,right,yes,yeah,yep,yup,ji,theek hai,thik hai,sahi,sahi hai,bilkul,"
        "हाँ,हां,हाँ जी,हां जी,जी,हम्म,हूँ,हूं,अच्छा,ठीक है,सही,सही है,बिल्कुल,ओके,"
        "હા,હા જી,હમ્મ,બરાબર,સારું,ઓકે"
    )
    # Caller speech that stops the agent with no words recognized yet, and with only the words above.
    barge_in_hold_ms: int = Field(default=800, ge=150, le=3000)
    barge_in_backchannel_max_ms: int = Field(default=1800, ge=150, le=5000)
    # Caller voice that drops a reply the agent is still preparing (no words recognised yet).
    barge_in_thinking_ms: int = Field(default=350, ge=100, le=2000)
    # After a reply is dropped before it is spoken, how long the line must stay quiet before
    # the agent answers what the caller already said.
    resume_after_cancel_ms: int = Field(default=250, ge=0, le=2000)
    # After stopping for the caller: if the line then stays quiet this long with nothing to answer,
    # the agent picks the call back up instead of waiting for the silence nudge (0 disables).
    cut_off_resume_ms: int = Field(default=900, ge=0, le=5000)
    # Caller speech this long with no recognisable words gets one "sorry, say that again?" (0 disables).
    unclear_min_speech_ms: int = Field(default=600, ge=0, le=5000)
    # What people say when they pick up. Over the opening line these are a go-ahead, not an interruption.
    opening_backchannels: str = (
        "hello,helo,hallo,hullo,hi,hey,namaste,namaskar,boliye,bolo,speaking,"
        # "Good morning" is how many people, and most businesses, pick up.
        "good morning,good afternoon,good evening,good day,morning,afternoon,evening,"
        "this is,sir,madam,maam,ma am,"
        "हेलो,हैलो,हलो,हाय,नमस्ते,नमस्कार,बोलिए,बोलो,"
        "હેલો,હલો,નમસ્તે,બોલો"
    )
    # Phone calls: a beat for the line to open, then (on calls we placed) how long to wait for a "hello".
    greeting_lead_ms: int = Field(default=400, ge=0, le=3000)
    # Long enough for someone who takes a beat to say hello: a later one lands on the opening.
    greeting_hello_wait_ms: int = Field(default=2000, ge=0, le=5000)
    # v2 agents: nudge a quiet caller after this many seconds (0 disables).
    silence_nudge_seconds: float = Field(default=8.0, ge=0, le=60)
    # v2 agents: speak a short filler if the first words of a reply take longer than this (0 disables).
    # Off by default: the filler counted as the agent's reply having started, so a sound from the
    # caller after it dropped their question unanswered, and callers found the "hmm" unnatural.
    filler_after_ms: int = Field(default=0, ge=0, le=5000)
    allow_fake_providers: bool = False
    speech_provider: str = "sarvam"
    tts_provider: str = "sarvam"
    azure_speech_key: str = ""
    azure_speech_region: str = ""
    azure_tts_voice: str = "en-US-JennyNeural"
    llm_provider: str = "deepseek"
    llm_api_key: str = ""
    llm_model: str = "deepseek-v4-pro"
    llm_base_url: str = ""
    llm_timeout_ms: int = 2000
    sarvam_api_key: str = ""
    sarvam_stt_model: str = "saaras:v4"
    sarvam_tts_model: str = "bulbul:v4-flash"
    sarvam_tts_speaker: str = "simran_en_customer"
    sarvam_endpointing: str = "vad"
    sarvam_vad_threshold: float = 0.3
    # Silence that ends a caller's turn under Sarvam's server VAD (SARVAM_VAD_SILENCE_MS).
    # Shorter replies sooner but risks cutting the caller off mid-thought; traces record it.
    sarvam_vad_silence_ms: int = Field(default=450, ge=150, le=2000)
    sarvam_vad_min_speech_ms: int = 160
    sarvam_stt_prompt_max_chars: int = 500
    # How long a turn waits for each utterance's final transcript before going on without it.
    transcript_final_timeout_ms: int = Field(default=3000, ge=500, le=12000)
    voicestudio_base_url: str = "http://127.0.0.1:3900"
    voicestudio_api_key: str = ""
    voicestudio_tts_engine: str = ""
    voicestudio_voice_id: str = ""
    feature_voicestudio_live: bool = False
    feature_native_sts: bool = False
    feature_free_speech: bool = False
    # Start the reply on the last partial transcript at end of speech, before the final arrives.
    feature_speculative_decide: bool = False
    whisper_model: str = 'base'
    whisper_model_multi: str = 'small'
    whisper_threads: int = Field(default=2, ge=1, le=16)
    whisper_cache_dir: str = ''
    native_sts_provider: str = "gemini"
    native_sts_model: str = ""
    native_sts_voice: str = ""
    native_sts_instructions: str = (
        "You are a warm, concise voice assistant. Match the caller's English, Hindi, or Hinglish. "
        "Never invent facts, and respect requests to stop immediately."
    )
    livekit_agent_name: str = "voice-native-experiment"
    vad_browser_end_silence_ms: int = 450
    vad_browser_commit_grace_ms: int = 1000
    vad_browser_short_utterance_ms: int = 0
    vad_browser_short_end_silence_ms: int = 450
    opik_content_export_enabled: bool = False

    def allows_fake(self) -> bool:
        return self.app_env == "test" or self.allow_fake_providers

    def assert_live(self) -> None:
        if self.allows_fake():
            return
        missing: list[str] = []
        local_speech = self.speech_provider == 'whisper' and self.feature_free_speech
        if not local_speech and (self.speech_provider != "sarvam" or not self.sarvam_api_key):
            missing.append("SARVAM_API_KEY/SPEECH_PROVIDER")
        if self.tts_provider == "azure":
            if not self.azure_speech_key or not self.azure_speech_region:
                missing.append("AZURE_SPEECH_KEY/AZURE_SPEECH_REGION")
        elif self.tts_provider == "voicestudio":
            if not self.feature_voicestudio_live:
                missing.append("FEATURE_VOICESTUDIO_LIVE")
            if not self.sarvam_api_key:
                missing.append("SARVAM_API_KEY")
        elif self.tts_provider == 'edge' and self.feature_free_speech:
            pass
        elif self.tts_provider != "sarvam" or not self.sarvam_api_key:
            missing.append("TTS_PROVIDER")
        if self.llm_provider == "fake" or not self.llm_api_key:
            missing.append("LLM_API_KEY/LLM_PROVIDER")
        if missing:
            raise RuntimeError("Live providers required: " + ", ".join(missing))
