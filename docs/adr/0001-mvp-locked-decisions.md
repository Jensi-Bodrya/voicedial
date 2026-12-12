# ADR 0001 — Locked MVP decisions

Status: accepted  
Date: 2026-09-01

- Product wedge: consented feedback and service follow-up.
- Conversation: cascaded STT → deterministic goal controller + LLM → TTS.
- Realtime: Python + Pipecat. Control plane: TypeScript modular monolith.
- Telephony: Exotel AgentStream only.
- Speech: Sarvam primary; VoiceStudio is a measured alternative, not live failover.
- Native STS: interface/sandbox only.
- Jobs: Postgres-backed. No extra queue broker in MVP.
- Concurrency: default 2, hard cap 5.
