# Latency worksheet (Milestone 0)

Target: p95 end-of-speech to first audible audio **<= 1500 ms**. Alert above 2000 ms.
Barge-in: p95 VAD onset to stopped playback **<= 200 ms**.

Record measurements against **8 kHz telephone audio**, not browser-mic quality.

| Route | TTFA p50 | TTFA p95 | Barge-in p95 | Notes |
|---|---:|---:|---:|---|
| Fake adapters (local) | n/a | n/a | n/a | Deterministic CI path |
| Sarvam saaras:v3-realtime + Bulbul v3 | _fill_ | _fill_ | _fill_ | Primary live route |
| VoiceStudio warm TTS (one engine, one slot) | _fill_ | _fill_ | _fill_ | Evaluation only until scorecard passes |
| VoiceStudio cold | _do not use_ | _do not use_ | _do not use_ | Never fail over a live Sarvam turn to a cold local model |

## Method

1. Play a consented 8 kHz fixture or place an allowlisted canary call.
2. Trace spans: `vad.endpoint` → `stt.final` → `goal_controller.decide` → `tts.first_byte` → `playback.first_audio`.
3. For barge-in, interrupt 500 ms into an agent clause and measure playback stop.
4. Capture codec, sample rate, frame size, resampler time.

## VoiceStudio pin

- Image: pin an **exact** VoiceStudio release, never `latest`.
- Do not expose port 3900 publicly. Authenticate with `OMNIVOICE_API_KEY`.
- AGPL/model license decision must be recorded before any production use.
