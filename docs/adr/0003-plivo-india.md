# ADR 0003: Plivo for Indian numbers

Status: accepted

## Decision

Use Plivo Voice API for +91 destinations in `TELEPHONY_PROVIDER=auto`, with
Telnyx for international destinations. `TELEPHONY_PROVIDER=plivo` selects
India-only calling; explicit `exotel` mode remains supported. This supersedes
ADR 0002's exclusion of Plivo, following the requested provider change.

Keep the shared Sarvam → controller/LLM → TTS runtime. Translate Plivo's
bidirectional mu-law stream, playback checkpoints, and clear-audio commands
at the transport boundary. Validate V3 HTTP signatures against the canonical
public callback URL, bind real CallUUIDs from callbacks, and deduplicate events.

Plivo credentials and Indian-number provisioning remain deployment settings.
Inbound calls require an explicitly selected published agent and a Plivo number
saved in the same workspace. Unmapped calls receive an unavailable message.
