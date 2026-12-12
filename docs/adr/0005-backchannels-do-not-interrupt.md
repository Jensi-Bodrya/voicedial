# ADR 0005: Acknowledgements do not interrupt the agent

Status: accepted. Amends the barge-in rule in ADR 0004.

## Problem

Callers say "hmm", "okay" and "haan" to show they are listening. ADR 0004 stopped the agent after
150ms of neural speech. A word list already existed, but recognizer text arrives later than 150ms,
so the agent had always stopped before the list could be read. Measured elsewhere, listeners
backchannel about seven times as often as they cut in, and energy detectors fire on 45% of those
sounds, so voice activity alone produces mostly false stops.

## Decision

While the agent's audio is playing on a server-endpointing recognizer (Sarvam `stream_type=fast`
sends `transcript.partial`), caller voice holds instead of stopping, until one of these:

1. A partial contains any word outside `VAD_BACKCHANNELS`: stop at once. That includes "no" and
   "uh-uh", which are corrections and are deliberately not listed. Voice must also have been
   confirmed for 150ms, so recognizer text from noise still cannot interrupt (ADR 0004).
2. No words have been recognized after `BARGE_IN_HOLD_MS` (800ms) of continuous speech: stop. This
   covers a slow recognizer.
3. Only acknowledgements so far after `BARGE_IN_BACKCHANNEL_MAX_MS` (1800ms): stop.

A completed utterance of only acknowledgements is dropped and never reaches the model, except when
the agent's line ends in a question: then it is an answer ("is this Kaushal?" "yes"), and it is
replied to when the line finishes. Outside agent playback nothing changes.

## Alternatives

- Learned audio model (LiveKit adaptive interruption): the best reported separation, but it runs on
  LiveKit Cloud, and the phone lanes here are provider media WebSockets. Revisit if the list proves
  too weak.
- Pause then resume on a false interruption (LiveKit): telephone playback is sent ahead of real time
  and the only remote control is clear, so a pause cannot be resumed without re-sending audio.
- Word count alone (Vapi `numWords`, LiveKit `min_words`): stops on "okay okay" and delays a real "no".
- Ducking volume: not supported by the provider media protocols.

## Limits

A real interruption now stops at the first non-listed partial rather than at 150ms; its latency is
the recognizer's partial latency, up to 800ms. This trades speed for not cutting off on every "hmm".
Thresholds are starting points, not validated on our calls: review `barge_in_stop_ms` traces and the
"backchannel ignored" log on real calls before changing them. Stacks without live partials
(`whisper_edge`) and the LiveKit browser lane keep voice-only barge-in. Lists are per-language
vocabulary and need fluent review, as a list does not carry across languages. The list applies to
`VAD_BACKCHANNELS` if set in the environment, which overrides the default.

Sources: https://deepgram.com/learn/backchannels-vs-interruptions-voice-agents,
https://www.assemblyai.com/docs/voice-agents/universal-3-5-pro-streaming-api,
https://docs.vapi.ai/customization/voice-pipeline-configuration,
https://docs.livekit.io/agents/logic/turns/tuning.md,
https://docs.sarvam.ai/api-reference/speech-to-text/transcribe/realtime/ws.md
