# ADR 0002: Exotel production path and native S2S experiments

Status: accepted; India transport superseded by ADR 0003

## Decision

- Keep the cascaded Sarvam → controller/LLM → Sarvam/VoiceStudio runtime as the
  production path.
- Use Exotel AgentStream as the only production telephony transport.
- Do not ship a Plivo adapter. Plivo forbids autodialing and is a poor fit
  for consented outbound campaign calls.
- Use LiveKit Cloud, not a self-hosted LiveKit cluster, for native
  speech-to-speech experiments. Telnyx may terminate SIP into that lane.
- Gate native speech-to-speech behind `FEATURE_NATIVE_STS`. It does not share
  production traffic until scripted-policy, task-completion, language,
  transcription, latency, and cost evaluations pass.
- Keep a LiveKit option in the playground Voice path dropdown so the room
  lane can be tested from the browser. That playground path uses LiveKit
  media with Sarvam STT/TTS and the existing decideTurn controller. Native
  realtime models cannot keep Sarvam as TTS because they emit their own audio.

## Performance behavior

- Send continuous audio to Sarvam Realtime STT and use server
  `vad.speech_start`/`vad.speech_end` events.
- Confirm interruption from an early partial or a short timeout. Treat exact,
  short acknowledgement words as backchannels while agent audio is playing.
- Update Sarvam's prompt between utterances with current goal terminology and
  the latest agent question.
- Stream the open-conversation LLM's `speech_text` into TTS while retaining the
  final server-side structured decision as the state authority.
- Persist stage latency and provider usage from measured runtime events.

## Consequences

Exotel remains the source of India numbers, KYC, and campaign origination.
The LiveKit lane makes native-model comparisons inexpensive to operate but is
not suitable for exact regulated wording until evaluations prove otherwise.
Provider credentials and provisioning remain outside the repository.
