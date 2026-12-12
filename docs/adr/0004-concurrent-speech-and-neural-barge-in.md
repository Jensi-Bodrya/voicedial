# ADR 0004: Concurrent speech and neural barge-in

Status: accepted

## Problem

The open-conversation runtime streamed LLM text into TTS, but waited for the
entire final decision before consuming the generated audio. This hid synthesis
time while retaining an avoidable full-generation wait in the caller's path.
Energy thresholds alone also could not distinguish line noise from speech.

## Decision

Run model text generation, TTS synthesis, and audio delivery concurrently.
Bound the text queue to 32 deltas and the audio queue to eight chunks. First
playback does not depend on the model's final structured result or trace writes.
Keep punctuation attached to words and let the synthesizer buffer useful text
context; a literal three-token threshold is not a guarantee of natural prosody.

Early playback is restricted to open conversations. The controller still checks
opt-out/end-call rules before emitting any model text. Scripted field and policy
decisions continue through the buffered controller path. Only the final decision
may commit policy or field updates. After first streamed audio, retain a partial
caller/agent turn as interruption evidence without committing speculative fields.
Mark interrupted speech explicitly in conversation context. A failed stream may
fall back before playback starts; after playback starts, clear it and listen
rather than repeat a replacement answer.

Run RNNoise on caller audio using stateful 16k -> 48k -> 16k resampling and its
10ms frames. Run Silero v6.2.1 ONNX on denoised 32ms windows with private recurrent
state per call. Keep both models local; install pinned wheel assets during builds,
never download models in a call. CPU-only ONNX uses one inference thread. Test
and fake-provider sessions retain deterministic injected audio paths.

A continuous neural speech run of at least 150ms confirms barge-in (160ms with
32ms windows). Background noise and recognizer partials cannot independently
interrupt when the local frontend is active. Keep recognizer VAD for turn-end
transcription and send denoised silence continuously. Speech preprocessing runs
off the asyncio loop. Existing recognition endpointing remains tunable to avoid
cutting off pauses, Hindi, Hinglish, or short responses.

On interruption, cancel the response task, TTS producer and text feeder, close
the internal streaming request, and abort the model HTTP request at the API.
Send the transport's clear command immediately. Browser playback clears its
scheduled audio; telephone transports clear their remote audio buffers.

Keep the existing full-duplex transport boundary: browser WebRTC through the
room lane, browser PCM WebSocket for the standard lane, and telephone provider
media WebSockets. WebRTC does not replace a telephone provider's media protocol.
The WebRTC lane already streams controller tokens into speech; align its
interruption duration to 150ms and its configured recognition/voice models with
the standard lane. Browser capture keeps echo cancellation and noise suppression.

## Validation and limits

Transport-boundary tests block the final model result until audio is observed,
then verify generation cancellation, buffer clear, no stale outgoing audio,
interrupted transcript persistence, and no buffered replay after failure. A
backpressure test cancels full queues to catch leaked producers. Neural inference
tests cover silence, stationary noise, variable packet sizes, and private state.
CI installs the model assets so these checks run rather than skip.

Measure end-of-speech to first sent audio and individual STT/LLM/TTS stages with
runtime traces. Clear-command timing is not proof of the caller's acoustic stop;
telephone playback acknowledgements and an actual canary call are needed for
end-to-end latency. The reel's 300ms figure is a target, not a guaranteed outcome:
recognition endpointing alone currently defaults to 450ms, and model, carrier,
region, CPU, cold-start and playback buffering delays remain.

Neural VAD is not speaker identification or acoustic echo cancellation. It can
still classify nearby human speech as speech. Evaluate actual call fixtures before
lowering the threshold. `NEURAL_AUDIO_ENABLED=false` is a rollback switch;
`NEURAL_VAD_THRESHOLD` and `NEURAL_BARGE_IN_MS` tune detection. Readiness fails if
enabled audio models cannot initialize. Production builds validate native loading.

Source learning: https://www.instagram.com/reel/De3aRzHArun/ and the user-provided
transcript. Implementation references: https://github.com/snakers4/silero-vad and
https://github.com/pengzhendong/pyrnnoise (bundled RNNoise C inference library).
