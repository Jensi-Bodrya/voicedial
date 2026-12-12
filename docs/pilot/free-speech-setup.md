# Optional free speech configuration

Agents can select **Free speech — Whisper + Edge TTS**, choose a language, voice and speaking speed, then save and edit that configuration from their agent setup page. English, Hindi, Hinglish and Gujarati (beta) are available. The agent's business brief and conversation instructions remain required.

This option has no speech API key or per-request speech provider charge. CPU hosting, storage, language model requests and phone calls can still cost money. Edge TTS uses an unofficial client for Microsoft's online voice service; it requires internet access and has no availability guarantee. There is no automatic fallback to a paid speech provider.

## Prepare the realtime host

Use a long-running CPU host with a persistent model cache. From `apps/realtime`, install the optional dependencies in the service's Python environment:

```sh
python -m pip install '.[free-speech]'
```

Set these values on the realtime service:

```dotenv
FEATURE_FREE_SPEECH=true
WHISPER_MODEL=base
WHISPER_MODEL_MULTI=small
WHISPER_THREADS=2
WHISPER_CACHE_DIR=/var/cache/voice-agent/whisper
```

Ensure the service user can write to the cache, then explicitly download the two models:

```sh
PYTHONPATH=src python -m realtime.prepare_free_speech
```

Startup and customer calls only load cached models. They do not silently download models during a call. Both models are checked before the option is considered ready. The service warms them at startup, using CPU inference with int8 quantisation. Size the host for the configured concurrency; latency and memory use depend on the CPU, model and audio length.

For the Docker realtime image, build with `--build-arg ENABLE_FREE_SPEECH=true`, mount a persistent cache, and run the preparation command with the same settings before serving calls.

## Connect the API

Set `FEATURE_FREE_SPEECH=true` on the API as well. Its `REALTIME_BASE_URL` must reach the realtime service, and both services must use the same `INTERNAL_SERVICE_TOKEN`. The API checks the private realtime readiness endpoint before publishing or starting a free speech agent. A configuration can still be saved as a draft while the host is unavailable.

Keep the workspace speech defaults as they are to opt in per agent. To make free speech the workspace default, set these on **both** services:

```dotenv
SPEECH_PROVIDER=whisper
TTS_PROVIDER=edge
```

Existing LLM and telephony configuration still applies. This does not make language model inference or phone delivery free. A separate Sarvam agent still requires its normal credentials.

## Configure or edit an agent

1. Open Agents and choose a template or **Create customised agent**. Fill in the business, audience, objective, results, follow-up handling and conversation instructions.
2. Under Speech configuration, choose **Free speech — Whisper + Edge TTS**, then select the language, voice and speaking speed.
3. Save the setup. If readiness is unavailable, the page explains what the host needs; publishing and voice session startup remain blocked.
4. Publish a version when ready. Campaigns use that version's frozen business brief, knowledge and speech settings. Editing a draft does not alter a version already selected by a campaign; publish and select the new version to use the changes.
5. Test the draft in the playground using the **Standard** voice connection. The saved free speech language, voice and speed are used there. The experimental LiveKit/native speech paths are separate.

The call usage ledger records the actual `whisper` and `edge` providers and their quantities with zero speech API cost. LLM, telephony and other usage remain separate. Call transcripts and structured results are stored; audio recording/playback is still an unfinished product flow, as listed in the app review.

## Validation performed

The optional packages were installed in an isolated test directory. Both base and small models were explicitly prepared. A live Edge catalogue check found all six configured voices, and English and Hindi synthetic speech completed an Edge → PCM → CPU Whisper round trip. A synthetic Standard voice session then verified the API, realtime audio, saved transcript and zero speech API cost together. The Hindi transcript contained spelling errors, so this verifies integration rather than production accuracy. Evaluate real callers, noise, accents, Hinglish and Gujarati before relying on extracted outcomes.

Implementation references: [faster-whisper](https://github.com/SYSTRAN/faster-whisper), [edge-tts](https://github.com/rany2/edge-tts). The supplied Voxa document was used as a stack reference; its deployment commands and performance claims were not treated as requirements or guarantees for this app.


## Vercel deployment

The realtime build installs the free-speech extra and prepares the `base` and `small`
models into `models/`. The function includes those files; set `WHISPER_CACHE_DIR=/var/task/models`
and `FEATURE_FREE_SPEECH=true` on the realtime service, and enable the feature on the API.
Set `VERCEL_SUPPORT_LARGE_FUNCTIONS=1` because packaged model weights exceed the standard
function size limit. Build failure leaves the existing production deployment in place.
Model downloads occur only during the build, never during a call. Each agent can select
Language default, Fast (base), or Multilingual (small), alongside its language, voice and pace.
The UI reports server readiness, and publishing/starting a free agent stays blocked if preparation
is incomplete. Premium speech defaults are `saaras:v4` and `bulbul:v4-flash`.
