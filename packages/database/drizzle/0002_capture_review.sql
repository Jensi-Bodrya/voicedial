-- Live dialogue state so post-call extraction can use what the caller confirmed during the call.
CREATE TABLE IF NOT EXISTS call_dialogue_state (
  call_id text PRIMARY KEY,
  organisation_id text NOT NULL,
  state_json jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Per-answer review: which fields a task covers and why each was flagged.
ALTER TABLE review_task ADD COLUMN IF NOT EXISTS field_ids_json jsonb NOT NULL DEFAULT '[]';
ALTER TABLE review_task ADD COLUMN IF NOT EXISTS reasons_json jsonb NOT NULL DEFAULT '{}';
ALTER TABLE review_event ADD COLUMN IF NOT EXISTS field_id text;
ALTER TABLE review_event ADD COLUMN IF NOT EXISTS field_result_id text;
