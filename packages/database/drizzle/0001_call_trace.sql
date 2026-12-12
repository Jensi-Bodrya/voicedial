CREATE TABLE IF NOT EXISTS call_trace_event (
  id text PRIMARY KEY,
  organisation_id text NOT NULL REFERENCES organisation(id),
  call_id text NOT NULL,
  source text NOT NULL,
  event text NOT NULL,
  detail_json jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS call_trace_call_idx ON call_trace_event (call_id, created_at);
