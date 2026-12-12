-- The dialer claims the next due contact from an index instead of scanning the whole list on every call.
ALTER TABLE campaign_contact ADD COLUMN IF NOT EXISTS position integer NOT NULL DEFAULT 0;
ALTER TABLE campaign_contact ADD COLUMN IF NOT EXISTS last_call_id text;
-- Live results only send rows changed since the browser last asked.
ALTER TABLE campaign_contact ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();
-- Which caller number a call used, so parallel lines can spread across a workspace's numbers.
ALTER TABLE call_attempt ADD COLUMN IF NOT EXISTS from_number text;

CREATE INDEX IF NOT EXISTS campaign_contact_due
  ON campaign_contact (campaign_id, next_attempt_at NULLS FIRST, position) WHERE status = 'PENDING';
CREATE INDEX IF NOT EXISTS campaign_contact_progress ON campaign_contact (campaign_id, status, terminal_outcome);
CREATE INDEX IF NOT EXISTS campaign_contact_changes ON campaign_contact (campaign_id, updated_at);
CREATE INDEX IF NOT EXISTS campaign_running ON campaign (updated_at) WHERE status IN ('RUNNING', 'PAUSED');
-- Calls still holding a line. A few rows however long the call history gets.
CREATE INDEX IF NOT EXISTS call_attempt_live
  ON call_attempt (campaign_id, created_at) WHERE state NOT IN ('COMPLETED', 'FAILED', 'BUSY', 'NO_ANSWER', 'CANCELLED');
CREATE INDEX IF NOT EXISTS call_attempt_campaign ON call_attempt (campaign_id);
CREATE INDEX IF NOT EXISTS call_attempt_contact ON call_attempt (campaign_contact_id);
CREATE INDEX IF NOT EXISTS call_attempt_finished ON call_attempt ((coalesce(ended_at, created_at))) WHERE state = 'COMPLETED';
CREATE INDEX IF NOT EXISTS feedback_result_call ON feedback_result (call_id);
CREATE INDEX IF NOT EXISTS feedback_field_result_parent ON feedback_field_result (feedback_result_id);
CREATE INDEX IF NOT EXISTS review_task_call ON review_task (call_id);
CREATE INDEX IF NOT EXISTS event_outbox_unpublished ON event_outbox (event_id) WHERE published_at IS NULL;

-- Contacts used to stay IN_PROGRESS forever once dialled. Link them to their latest call and close the finished ones.
UPDATE campaign_contact cc SET last_call_id = latest.id
FROM (
  SELECT DISTINCT ON (campaign_contact_id) id, campaign_contact_id
  FROM call_attempt WHERE campaign_contact_id IS NOT NULL
  ORDER BY campaign_contact_id, attempt_no DESC, created_at DESC
) latest
WHERE latest.campaign_contact_id = cc.id AND cc.last_call_id IS NULL;

UPDATE campaign_contact cc SET
  status = CASE WHEN a.state = 'COMPLETED' THEN 'COMPLETED' ELSE 'FAILED' END,
  terminal_outcome = CASE
    WHEN a.outcome = 'OPT_OUT' THEN 'opted_out'
    WHEN a.state = 'COMPLETED' THEN 'reached'
    WHEN a.state = 'NO_ANSWER' THEN 'no_answer'
    WHEN a.state = 'BUSY' THEN 'busy'
    ELSE 'failed'
  END
FROM call_attempt a
WHERE a.id = cc.last_call_id AND cc.status = 'IN_PROGRESS'
  AND a.state IN ('COMPLETED', 'FAILED', 'BUSY', 'NO_ANSWER', 'CANCELLED');

-- The old dialer stalled after one call, so a campaign still marked running may be days old. Campaigns now
-- move on their own, so calling those contacts again has to be someone's choice, not a side effect of deploying.
UPDATE campaign c SET status = 'PAUSED', pause_reason = 'Paused during an upgrade. Resume to keep calling.', updated_at = now()
WHERE c.status = 'RUNNING' AND EXISTS (
  SELECT 1 FROM campaign_contact cc WHERE cc.campaign_id = c.id AND cc.status = 'PENDING' AND cc.position = 0
);
-- New contacts are queued from position 1, so numbering the old ones also stops the statement above matching again.
UPDATE campaign_contact cc SET position = ranked.n
FROM (
  SELECT id, row_number() OVER (PARTITION BY campaign_id ORDER BY id) AS n
  FROM campaign_contact WHERE position = 0
) ranked
WHERE ranked.id = cc.id;

-- A number the providers cannot sell straight away is requested, charged up front and fulfilled by the team.
CREATE TABLE IF NOT EXISTS number_request (
  id text PRIMARY KEY,
  organisation_id text NOT NULL REFERENCES organisation(id),
  country text NOT NULL CHECK (country IN ('IN', 'US_CA')),
  preference text,
  idempotency_key text NOT NULL,
  credits integer NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'fulfilled', 'cancelled')),
  phone_number_id text,
  requested_by text,
  created_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS number_request_idempotency ON number_request (organisation_id, idempotency_key);
CREATE INDEX IF NOT EXISTS number_request_pending ON number_request (created_at) WHERE status = 'pending';
