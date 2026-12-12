# Voice provider setup

Keep every token and SIP password in the deployment secret manager. Do not
paste secrets into chat, commit them, or place them in LiveKit room metadata.

## Recommended lanes

- India production: Plivo Voice API with the
  Sarvam → LLM → Sarvam/VoiceStudio pipeline.
- Outside India: Telnyx Voice API with the same cascaded speech and goal runtime.
- Native speech-to-speech experiments: LiveKit Cloud, optionally using Telnyx SIP.

`TELEPHONY_PROVIDER=auto` routes +91 destinations to Plivo and all other
destinations to Telnyx. `plivo` is the India-only mode; `exotel` retains the
existing Exotel integration when selected explicitly.

## What the application needs

### Plivo for Indian numbers

Set these on the API deployment (`voiceagent-api`):

```dotenv
TELEPHONY_PROVIDER=auto
# Use TELEPHONY_PROVIDER=plivo if you only need India calls.
PLIVO_AUTH_ID=<Plivo Auth ID>
PLIVO_AUTH_TOKEN=<Plivo Auth Token; server secret>
PLIVO_FROM_NUMBER=+91<your-Plivo-Indian-number>
API_PUBLIC_BASE_URL=https://www.vanidial.com
PLIVO_MEDIA_WSS_URL=wss://voice-ai-server-delta.vercel.app
# Optional, for incoming calls: a published agent from the number's workspace.
PLIVO_INBOUND_AGENT_ID=<published-agent-id>
```

Keep Telnyx credentials when using `auto`. The realtime service needs the same
`INTERNAL_SERVICE_TOKEN` as the API, `API_BASE_URL=https://voiceagent-api.vercel.app`,
and its existing speech/LLM credentials. Plivo credentials belong only on the API.
Deploy both API and realtime changes before activating this configuration.
`PLIVO_MEDIA_WSS_URL` can also use another public realtime host. If omitted,
the API uses `REALTIME_PUBLIC_WSS_URL` and replaces any existing provider path.

In Plivo **Voice → Applications → Create Application**, use:

- Application Name: `VoiceDial-India`.
- Answer URL, **POST**: `https://www.vanidial.com/api/v1/webhooks/plivo/answer`.
- Hangup URL, **POST**: `https://www.vanidial.com/api/v1/webhooks/plivo/hangup`.
- Fallback Answer URL, **POST**: `https://www.vanidial.com/api/v1/webhooks/plivo/fallback`.
- Leave Default Number Application, Public URI, and Default Endpoint Application
  unchecked unless you specifically need them. Leave Subaccount empty when
  using the main account's credentials.

Save, then **Numbers → Active Numbers → select your Indian number → assign
VoiceDial-India**. In VoiceDial **Settings**, save that number as the Plivo caller ID.
For inbound conversations, set `PLIVO_INBOUND_AGENT_ID` and save the number in
that agent's workspace. Unmapped inbound calls receive an unavailable message
and hang up. Incoming webhook retries reuse the same call and session.

The API configures these additional callbacks automatically:

- Ringing: `https://www.vanidial.com/api/v1/webhooks/plivo/status`.
- Stream lifecycle: `https://www.vanidial.com/api/v1/webhooks/plivo/stream-status`.
- Recording: `https://www.vanidial.com/api/v1/webhooks/plivo/recording`.
- Audio: `wss://voice-ai-server-delta.vercel.app/media/plivo/<connectionToken>`.

The audio URL is generated separately for each call; do not paste it into the
HTTP Answer URL field. Outbound callback URLs also contain a generated session
token. The Answer URL returns Plivo XML with bidirectional 8 kHz mu-law audio,
recording when requested, and a final hangup when the stream ends. All HTTP
callbacks require Plivo V3 signatures, so an unsigned browser/curl request
returns 401 (or 503 before the Auth Token is configured). The API distinguishes
Plivo's initial request UUID from the actual CallUUID delivered by callbacks.

For domestic India calls, provision the Plivo account/Indian number and complete
Plivo's India KYC requirements. Use your Plivo Indian number as caller ID.
See [Plivo India number setup](https://www.plivo.com/docs/numbers/rent-india-numbers)
and [audio streaming](https://www.plivo.com/docs/voice/xml/audio-streaming).

### Exotel

1. Complete Exotel KYC on the Mumbai (Veeno) instance for India traffic.
2. Enable AgentStream and the bidirectional Voicebot applet.
3. Provision an outbound-capable ExoPhone.
4. Make the API and realtime services publicly reachable over HTTPS/WSS.
5. Store:

   ```dotenv
   TELEPHONY_PROVIDER=exotel
   EXOTEL_ACCOUNT_SID=...
   EXOTEL_API_KEY=...
   EXOTEL_API_TOKEN=...
   EXOTEL_CALL_FLOW_ID=...
   EXOTEL_FROM_NUMBER=+91...
   API_PUBLIC_BASE_URL=https://api.example.com
   REALTIME_PUBLIC_WSS_URL=wss://realtime.example.com
   ```

Point the Voicebot applet at `/media/exotel/{connectionToken}`.

### Telnyx Voice API for calls outside India

This is the direct Call Control / Programmable Voice integration. It does not
require LiveKit or a SIP trunk. The existing Sarvam → LLM → TTS runtime handles
conversation, transcription, and interruption.

In the Telnyx **Create Voice API application** form:

1. Name: `VoiceDial`.
2. Webhook URL: `https://www.vanidial.com/api/v1/webhooks/telnyx`
   (or `https://<your-api-host>/api/v1/webhooks/telnyx` for another deployment).
3. Webhook API Version: **API v2**. Leave the failover URL empty unless you
   have a separate working API deployment with the same signing key/database.
4. Keep **Enable hang-up on timeout** off. The dial request sets its own
   maximum call duration.
5. Under **Outbound**, attach an Outbound Voice Profile. Enable the destination
   countries you intend to call and set appropriate channel/spend limits.
6. Under **Numbers**, assign your existing US number to this Voice API application.
7. Copy the application's ID to `TELNYX_CONNECTION_ID`. This is the Voice API
   application ID, not the Outbound Voice Profile ID or telephone number.
8. Create an API v2 key and copy the account's base64 Ed25519 **Public Key**
   from **Keys & Credentials → Public Key** into the API deployment secrets.
   Webhooks are refused when the key is missing, unsigned, changed, or stale.

API service variables:

```dotenv
APP_BASE_URL=https://www.vanidial.com
CORS_ORIGINS=https://www.vanidial.com,https://vanidial.com
# Both providers: +91 -> Plivo, everything else -> Telnyx.
TELEPHONY_PROVIDER=auto
# For an international-only installation, use TELEPHONY_PROVIDER=telnyx.
# That mode rejects Indian destinations; use Plivo for India.
TELNYX_API_KEY=<secret>
TELNYX_CONNECTION_ID=<voice-api-application-id>
TELNYX_PUBLIC_KEY=<base64-ed25519-public-key>
TELNYX_FROM_NUMBER=+1<your-US-number>
TELNYX_MEDIA_WSS_URL=wss://<your-realtime-service-domain>
API_PUBLIC_BASE_URL=https://www.vanidial.com
```

`vanidial.com` redirects to `www.vanidial.com`. Use the canonical `www` host
for webhooks to avoid that redirect. The web project's `/api/v1/:path*` rewrite
forwards webhook requests to `voiceagent-api.vercel.app`; keep its
`API_BASE_URL=https://voiceagent-api.vercel.app` so the rewrite cannot loop.
The API uses `API_PUBLIC_BASE_URL=https://www.vanidial.com` for external
callbacks. Realtime's internal `API_BASE_URL` keeps the direct API host.

Set the Plivo variables above when using `auto`. Set `SPEECH_PROVIDER`,
`TTS_PROVIDER`, and LLM variables as for the existing live pipeline. You can
also save Plivo and Telnyx caller IDs independently in **Settings**. Environment
caller IDs take priority. Enter destinations with the full `+<country code>`;
unprefixed ten-digit numbers still default to India.

The API sends the public media URL as
`wss://<realtime-service>/media/telnyx/<connectionToken>`. Do **not** put this
WebSocket URL in the Telnyx HTTP webhook field. Telnyx sends signed JSON v2
call events to the API and streams two-way 8 kHz PCMU audio to the realtime
service. The per-call stream token binds the socket to the correct session.

#### Realtime hosting

The existing FastAPI realtime deployment can stay on Vercel with **Fluid
Compute enabled**. Vercel now supports native FastAPI WebSockets; connections
close when the function reaches its configured maximum duration. Set
`TELNYX_MEDIA_WSS_URL=wss://voice-ai-server-delta.vercel.app` if that remains
your realtime deployment. Deploy the new `/media/telnyx/{connectionToken}`
route there, and ensure deployment protection permits Telnyx to connect.

Set the function duration above the call limit, allowing time for startup and
cleanup. On a deployment limited to 300 seconds, use
`MAX_CALL_DURATION_SECONDS=240` on both the API and realtime service. With a
higher function limit, the app's default 300-second calls can be retained.
See [Vercel WebSocket support and limits](https://vercel.com/docs/functions/websockets).

Railway is an optional alternative for a continuously running realtime
service. Create a separate service from this repository, with its config file
set to `/infra/railway.realtime.json` and the repository root as the root
directory. This builds `infra/docker/Dockerfile.realtime`, starts FastAPI on
Railway's `PORT`, disables sleep, and checks `/health`. Generate a public
domain and use its `wss://` origin as `TELNYX_MEDIA_WSS_URL`. Keep any existing
LiveKit worker service unchanged: it runs a different process.

Set on the realtime service:

```dotenv
APP_ENV=production
ALLOW_FAKE_PROVIDERS=false
API_BASE_URL=https://voiceagent-api.vercel.app
INTERNAL_SERVICE_TOKEN=<same-value-as-api>
SPEECH_PROVIDER=sarvam
TTS_PROVIDER=sarvam
SARVAM_API_KEY=<secret>
LLM_PROVIDER=<same-provider-as-api>
LLM_API_KEY=<secret>
```

Copy your speech model/voice settings as needed. Set the API's
`TELNYX_MEDIA_WSS_URL` to the public realtime origin, with the `wss://` scheme. The separate
`REALTIME_PUBLIC_WSS_URL` continues to serve the existing browser/Exotel lane.

Deploy the updated API, web console, and realtime service before testing.
Use **Settings → Ping live APIs** to check access to the Voice API application,
then place an allowlisted international test call from **Calls**. Tests use
fake/mocked providers; no paid call is placed automatically. The Telnyx account
must have outbound service available for the chosen destination; trial accounts
may require an upgrade or destination verification.

Only outbound calls initiated by this app are attached to the agent. Unrelated
inbound events are acknowledged without answering. Recordings are requested
from answer and `call.recording.saved` metadata is retained on the provider
session; importing that recording into the app's object-storage evidence view
is not implemented by this adapter.

References: [Voice API application setup](https://support.telnyx.com/en/articles/4374050-configuring-call-control-texml-applications-voice-api),
[bidirectional media streaming](https://developers.telnyx.com/docs/voice/programmable-voice/media-streaming),
[webhook signature verification](https://support.telnyx.com/en/articles/4334722-how-to-leverage-webhooks).

### LiveKit Cloud versus self-host

Use LiveKit Cloud for experiments. Self-hosting the SFU, SIP, TURN, Egress,
and agent workers is not worth it until well past a few hundred thousand
agent-minutes per month, or until a data-residency requirement forces it.

Keep the existing cascaded runtime for production Exotel calls. LiveKit
Agents is better at WebRTC rooms, barge-in, and native speech-to-speech
plugins. It is not a replacement for Exotel campaign dialing, goal control,
or TRAI evidence.

### Telnyx SIP to LiveKit (optional global experiment)

1. Upgrade to a paid Telnyx account and buy an outbound-capable number.
2. Create a Telnyx API v2 key for provisioning only.
3. In Telnyx Voice, create an outbound voice profile and an FQDN SIP
   connection. Use TCP, `+E.164` number formatting, and the LiveKit SIP
   endpoint shown in the LiveKit project.
4. Set a SIP username and strong password on the Telnyx connection.
5. In LiveKit Telephony, create inbound/outbound trunks with the Telnyx
   number and SIP credentials. Add `X-Telnyx-Username` to the outbound
   trunk's `headers_to_attributes`.
6. Create a LiveKit dispatch rule targeting the
   `voice-native-experiment` agent.

The running agent needs the LiveKit credentials, not the Telnyx API key.

### Playground LiveKit path (Sarvam TTS)

The playground Voice path dropdown can start a LiveKit room without a phone
call. That lane keeps Sarvam as the speech stack:

- STT: LiveKit `sarvam.STTRealtime` (`saaras:v3-realtime`, `codemix` for Hinglish)
- TTS: LiveKit `sarvam.TTS` (`bulbul:v3`, same speaker as production)
- Policy: existing `/internal/runtime/decide` controller

Native Gemini/OpenAI/xAI/AWS speech-to-speech models emit their own audio, so
they cannot keep Sarvam as TTS. Use those only behind `FEATURE_NATIVE_STS`.

To test the LiveKit playground path:

1. Set `LIVEKIT_URL`, `LIVEKIT_API_KEY`, and `LIVEKIT_API_SECRET` on the API **and** the LiveKit worker.
2. Keep `SARVAM_API_KEY`, `SARVAM_TTS_MODEL=bulbul:v4-flash`, and `SARVAM_TTS_SPEAKER` on the worker.
3. Start the worker somewhere that stays up. Vercel cannot run this process.
   Local: `docker compose -f infra/docker-compose.yml --profile livekit up livekit-agent`
   or `python -m realtime.livekit_agent dev` from `apps/realtime`.
   Railway: connect this GitHub repo as a new service (root directory empty).
   `railway.json` builds `infra/docker/Dockerfile.livekit`. Set the variables below,
   keep **Sleep** off, and do not attach a public domain. The worker only dials out
   to LiveKit Cloud.
4. Open `/playground`, choose **LiveKit**, then start a voice session. A silent room usually means
   dispatch failed or the worker is not registered as `LIVEKIT_AGENT_NAME` (default `voice-native-experiment`).

Railway service variables (copy values from Vercel `voiceagent-api` / `voice-ai-server`, do not commit them):

```
LIVEKIT_URL
LIVEKIT_API_KEY
LIVEKIT_API_SECRET
LIVEKIT_AGENT_NAME=voice-native-experiment
SARVAM_API_KEY
SARVAM_TTS_MODEL=bulbul:v4-flash
SARVAM_TTS_SPEAKER=priya
API_BASE_URL=https://voiceagent-api.vercel.app
INTERNAL_SERVICE_TOKEN
APP_ENV=production
ALLOW_FAKE_PROVIDERS=false
TTS_PROVIDER=sarvam
SPEECH_PROVIDER=sarvam
```

## Native speech-to-speech experiment keys

Enable one provider at a time:

| `NATIVE_STS_PROVIDER` | Secret | Default model |
| --- | --- | --- |
| `gemini` | `GOOGLE_API_KEY` | `gemini-3.1-flash-live-preview` |
| `openai` | `OPENAI_API_KEY` | `gpt-realtime-2.1` |
| `xai` | `XAI_API_KEY` | `grok-voice-think-fast-2.0` |
| `aws` | `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_REGION` | `amazon.nova-2-sonic-v1:0` |

Override `NATIVE_STS_MODEL` and `NATIVE_STS_VOICE` for an A/B test without a
code change. Keep this lane off for regulated scripts until it passes policy,
transcription, interruption, language, and task-completion evaluations.

## Information to return to the engineering team

Return only non-secret identifiers and confirmations:

- Plivo Auth ID and Indian caller ID, plus confirmation that the Auth Token is saved;
- Exotel account SID, ExoPhone, and Voicebot applet / call-flow ID if using explicit Exotel mode;
- approved destination countries and whether outbound calling and recording
  are approved;
- LiveKit project region, SIP endpoint, and trunk IDs, if experiments are on;
- selected native model provider;
- expected concurrent calls and recording/data-residency requirements.

Confirm separately that all corresponding secrets were added to the
deployment environment.


### Current speech models

The workspace premium speech defaults are `saaras:v4` and `bulbul:v4-flash`.
Use the v4 voice persona IDs (for example, `simran_en_customer`), rather than
classic v3 names. The realtime adapter converts classic saved names to a valid
language-specific default during migration. Agent creation and editing expose
Premium speech and Free speech with language, voice and speed controls. Free
speech additionally offers the configured base/small recognition models and
reports worker readiness; it never silently falls back to a paid speech API.
