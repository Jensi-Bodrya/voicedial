# Failed jobs and webhook replay

Jobs carry `job_id`, `organisation_id`, `trace_id`, and an idempotency key. Check whether the desired terminal state already exists before mutating.

- Exhausted jobs remain visible. Do not create a second call attempt because a worker timed out.
- Ambiguous Exotel start: mark the attempt, reconcile via call details, then retry at most once.
- Customer webhooks: HMAC SHA-256 over `timestamp.rawBody`. Exponential backoff, then dead-letter. Replay from `webhook_delivery`.
- Recording missing: keep transcript/result, retry fetch, flag evidence gap.
- Extraction failure: retry, keep canonical transcript, mark `UNANALYZED`.
- Calls are analysed by the API as they end. The campaign heartbeat and `apps/worker` retry any finished call still missing a result, newest first, in small batches, for 7 days.
