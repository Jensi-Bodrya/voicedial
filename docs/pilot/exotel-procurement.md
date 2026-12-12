# Exotel AgentStream / ExoPhone procurement

The MVP uses **one** telephony provider: Exotel AgentStream + Programmable Voice.

## Why Exotel

- India/Mumbai endpoints, KYC/number compliance, bidirectional WebSocket media.
- Pipecat maintains an Exotel WebSocket integration for inbound and outbound.
- Our platform remains the source of truth for approvals, idempotency, retries, extraction, and opt-outs. Do not use Exotel's bulk campaign product as the campaign engine.

## Access checklist

1. Exotel account with an India entity / Principal Entity path documented.
2. ExoPhone provisioned and KYC-cleared for transactional/service voice.
3. AgentStream / Voicebot applet enabled (this is a procurement dependency; start it before the real-call milestone).
4. Status callback URL on the control API: `POST /api/v1/webhooks/exotel/status`.
5. Media WebSocket on the realtime worker: `WSS /media/exotel/:connectionToken`.
6. Bind media by Exotel call/stream identifiers and a pre-created `provider_session`. Query-string phone numbers are untrusted.

## Fallback

If AgentStream access cannot meet the pilot date, keep campaign traffic paused. Do not add a second telephony provider in parallel.

## Secrets

Store `EXOTEL_ACCOUNT_SID`, `EXOTEL_API_KEY`, `EXOTEL_API_TOKEN`, `EXOTEL_CALL_FLOW_ID`, `EXOTEL_MEDIA_CONNECTION_SECRET` in the secret manager. Never log them or send them to Opik.
