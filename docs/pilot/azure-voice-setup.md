# Azure voices and auditions

Agent setup and editing support a voice library: choose a speech option and language/accent, listen to any available voice, and choose **Use voice**. Listening does not select the voice. Samples can be edited (300 characters maximum) and use the selected speaking speed. Save the configuration, test the agent, then publish a new version for campaigns. Existing campaign versions keep their frozen voice settings.

The interaction follows [Vapi's browse/preview/select voice library](https://docs.vapi.ai/providers/voice/overview). [Retell’s voice catalogue](https://docs.retellai.com/api-references/list-voices) also exposes accent, gender and preview metadata. Voice choices here are curated rather than exposing arbitrary provider IDs.

## Configure the realtime service

Create an Azure Speech resource. Store these variables in the **realtime server's private environment**, then restart/redeploy that service:

```dotenv
AZURE_SPEECH_KEY=<resource key>
AZURE_SPEECH_REGION=eastus
AZURE_TTS_VOICE=en-US-JennyNeural
```

The key must match the resource region. Never put it in frontend variables, source control, screenshots or support messages. Rotate a key that has been shared in chat. The API needs its existing `REALTIME_BASE_URL` and matching `INTERNAL_SERVICE_TOKEN`, not the Azure key. No new Python dependencies are needed.

This adds Azure **TTS**. Speech recognition and LLM providers remain configured separately. Selecting Azure does not require local Whisper or the free-speech feature. Using local Whisper still requires its prepared models and existing feature flag. The separate LiveKit/native voice experiment does not use this adapter; use the Standard voice connection to test selected Azure voices.

## Voices

- US English: Jenny, Guy, Aria.
- Canadian English: Clara, Liam.
- Indian English: Neerja, Prabhat.
- Hindi and Hinglish: Swara, Madhur.
- Gujarati: Dhwani, Niranjan.

India agents can also audition the existing premium workspace voices and optional free Edge voices. Edge now includes US/Canada English choices as well. Catalogues are intentionally small and validated in the shared contract and Python adapter. A voice being listed/configured is not confirmation of Azure availability: the first audition verifies the key and regional voice access. Test Hinglish and pronunciation on your actual script before publishing.

## Audio and failure behavior

The Azure adapter uses a pooled HTTP client and streams raw PCM from the [regional synthesis endpoint](https://learn.microsoft.com/en-us/azure/ai-services/speech-service/rest-text-to-speech): 16 kHz for browser calls/previews and 8 kHz for phone calls. Playback can begin before the whole response arrives. The adapter segments incremental LLM text at sentence boundaries (or up to 240 characters) and starts synthesis before the full reply completes; this implementation is audio streaming over HTTP, not Azure's incremental-input WebSocket protocol. A reused client reduces connection overhead where supported.

Interruption cancels the active synthesis task. Azure errors do not automatically fall back to an Indian-accent voice. The adapter validates locale/voice/speed, escapes SSML text, bounds audio responses and rejects incomplete PCM. Supported speaking speeds are 0.92, 1 and 1.08. On configured language switching it retains the chosen English accent; other supported languages use a matching curated voice and restore the selected voice when returning to its language.

Preview requests require a signed-in user, flow through the authenticated API and private realtime endpoint, and return WAV without credentials. The API limits requests to 20 auditions/minute/workspace per process; the worker bounds simultaneous auditions to four and a 20-second deadline. This local limiter is not a distributed global quota. Previews are billable provider requests, including failed playback after synthesis; they are not customer call records and do not create call usage ledger entries.

## Usage and verification

Call usage records `azure` as the provider and characters as quantity. The API's `AZURE_TTS_UNIT_PRICE_INR` defaults to **0.0013 INR/character** as a budgeting estimate, not an authoritative Azure invoice rate. Adjust it to your contracted Azure price and exchange rate. The existing ledger remains in INR; inspect the Azure bill for actual charges. Higher-end/custom Azure voices are not included in this catalogue.

Before enabling campaigns, audition voices using the deployed environment, then test a browser and phone call. Measure first playable audio, overall reply delay, interruptions, p50/p95 under expected concurrency, failures and actual provider cost. No generic latency figure establishes this deployment's performance. See [Microsoft's latency guidance](https://learn.microsoft.com/en-us/azure/ai-services/speech-service/how-to-lower-speech-synthesis-latency).
