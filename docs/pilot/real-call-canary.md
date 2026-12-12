# Real-call canary

Before every pilot agent/runtime release:

1. Call internal allowlisted test numbers only.
2. One call per enabled language (en-IN, hi-IN, hinglish-IN; gu-IN if beta is in the release).
3. Verify disclosure, interruption, opt-out, recording, transcript, extraction, latency, usage.
4. Compare Exotel dashboard outcome/cost with `call_attempt` + `usage_ledger_entry`.
5. Publish only after this checklist is green.

Do not canary against a customer audience.
