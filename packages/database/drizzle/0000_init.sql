-- AI Voice Platform initial schema
CREATE TABLE IF NOT EXISTS organisation (
  id text PRIMARY KEY,
  name text NOT NULL,
  website text,
  timezone text NOT NULL DEFAULT 'Asia/Kolkata',
  country text NOT NULL DEFAULT 'IN',
  industry text,
  retention_policy_json jsonb DEFAULT '{"days":90}',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS "user" (
  id text PRIMARY KEY,
  email text NOT NULL UNIQUE,
  name text NOT NULL,
  password_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS session (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES "user"(id),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS session_user_idx ON session(user_id);

CREATE TABLE IF NOT EXISTS membership (
  organisation_id text NOT NULL REFERENCES organisation(id),
  user_id text NOT NULL REFERENCES "user"(id),
  role text NOT NULL,
  status text NOT NULL DEFAULT 'active',
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organisation_id, user_id)
);

CREATE TABLE IF NOT EXISTS invitation (
  id text PRIMARY KEY,
  organisation_id text NOT NULL REFERENCES organisation(id),
  email text NOT NULL,
  role text NOT NULL,
  token_hash text NOT NULL,
  expires_at timestamptz NOT NULL,
  accepted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS onboarding_state (
  organisation_id text PRIMARY KEY REFERENCES organisation(id),
  current_step text NOT NULL DEFAULT 'organisation',
  selected_template text,
  answers_json jsonb NOT NULL DEFAULT '{}',
  completed_at timestamptz
);

CREATE TABLE IF NOT EXISTS audit_log (
  id text PRIMARY KEY,
  organisation_id text NOT NULL,
  actor_user_id text,
  action text NOT NULL,
  target_type text NOT NULL,
  target_id text,
  before_ref text,
  after_ref text,
  ip text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS audit_org_idx ON audit_log(organisation_id, created_at);

CREATE TABLE IF NOT EXISTS pilot_lead (
  id text PRIMARY KEY,
  company text NOT NULL,
  work_email text NOT NULL,
  role text,
  use_case text,
  monthly_volume_band text,
  languages text,
  current_systems text,
  consent_at timestamptz NOT NULL DEFAULT now(),
  status text NOT NULL DEFAULT 'new',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS use_case_template (
  key text PRIMARY KEY,
  version integer NOT NULL DEFAULT 1,
  name text NOT NULL,
  config_json jsonb NOT NULL,
  feature_flag text
);

CREATE TABLE IF NOT EXISTS agent (
  id text PRIMARY KEY,
  organisation_id text NOT NULL REFERENCES organisation(id),
  name text NOT NULL,
  template_key text NOT NULL,
  status text NOT NULL DEFAULT 'DRAFT',
  current_draft_json jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS agent_org_idx ON agent(organisation_id);

CREATE TABLE IF NOT EXISTS agent_version (
  id text PRIMARY KEY,
  agent_id text NOT NULL REFERENCES agent(id),
  organisation_id text NOT NULL,
  version_no integer NOT NULL,
  content_hash text NOT NULL,
  goal_schema_json jsonb NOT NULL,
  policy_json jsonb NOT NULL,
  knowledge_version_id text,
  published_by text,
  published_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS agent_version_uniq ON agent_version(agent_id, version_no);

CREATE TABLE IF NOT EXISTS language_profile (
  id text PRIMARY KEY,
  agent_id text NOT NULL REFERENCES agent(id),
  organisation_id text NOT NULL,
  profile_key text NOT NULL,
  draft_config_json jsonb NOT NULL DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS language_profile_version (
  id text PRIMARY KEY,
  language_profile_id text NOT NULL REFERENCES language_profile(id),
  organisation_id text NOT NULL,
  version_no integer NOT NULL,
  locale text NOT NULL,
  status text NOT NULL DEFAULT 'GA',
  stt_route_json jsonb NOT NULL DEFAULT '{}',
  tts_route_json jsonb NOT NULL DEFAULT '{}',
  prompt_examples_json jsonb NOT NULL DEFAULT '[]',
  disclosure_text text NOT NULL,
  normalization_json jsonb NOT NULL DEFAULT '{}',
  content_hash text NOT NULL
);

CREATE TABLE IF NOT EXISTS pronunciation_entry (
  id text PRIMARY KEY,
  language_profile_id text NOT NULL,
  organisation_id text NOT NULL,
  source_text text NOT NULL,
  spoken_form text NOT NULL,
  entity_type text
);

CREATE TABLE IF NOT EXISTS fallback_clip (
  id text PRIMARY KEY,
  language_profile_version_id text NOT NULL,
  organisation_id text NOT NULL,
  clip_key text NOT NULL,
  object_key text NOT NULL,
  duration_ms integer NOT NULL,
  provider_config_hash text NOT NULL
);

CREATE TABLE IF NOT EXISTS knowledge_entry (
  id text PRIMARY KEY,
  organisation_id text NOT NULL,
  agent_id text NOT NULL,
  title text NOT NULL,
  question_patterns_json jsonb NOT NULL DEFAULT '[]',
  approved_answer text NOT NULL,
  language_overrides_json jsonb DEFAULT '{}',
  source_label text,
  valid_from timestamptz,
  valid_until timestamptz,
  status text NOT NULL DEFAULT 'approved'
);

CREATE TABLE IF NOT EXISTS knowledge_version (
  id text PRIMARY KEY,
  agent_id text NOT NULL,
  organisation_id text NOT NULL,
  version_no integer NOT NULL,
  content_hash text NOT NULL,
  snapshot_json jsonb NOT NULL,
  published_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS contact (
  id text PRIMARY KEY,
  organisation_id text NOT NULL,
  phone_e164_encrypted text NOT NULL,
  phone_hash text NOT NULL,
  name text,
  locale_hint text,
  custom_fields_json jsonb DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS contact_org_hash ON contact(organisation_id, phone_hash);

CREATE TABLE IF NOT EXISTS contact_list (
  id text PRIMARY KEY,
  organisation_id text NOT NULL,
  name text NOT NULL,
  source_file_key text,
  source_hash text,
  valid_count integer NOT NULL DEFAULT 0,
  issue_count integer NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'ready',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS contact_list_member (
  contact_list_id text NOT NULL,
  contact_id text NOT NULL,
  organisation_id text NOT NULL,
  row_data_json jsonb DEFAULT '{}',
  PRIMARY KEY (contact_list_id, contact_id)
);

CREATE TABLE IF NOT EXISTS csv_import (
  id text PRIMARY KEY,
  organisation_id text NOT NULL,
  list_name text NOT NULL,
  staging_object_key text,
  mapping_json jsonb DEFAULT '{}',
  validation_json jsonb DEFAULT '{}',
  status text NOT NULL DEFAULT 'staged',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS consent_evidence (
  id text PRIMARY KEY,
  organisation_id text NOT NULL,
  contact_id text NOT NULL,
  purpose text NOT NULL,
  source text NOT NULL,
  wording_version text NOT NULL,
  captured_at timestamptz NOT NULL,
  expires_at timestamptz,
  revoked_at timestamptz,
  artifact_key text
);

CREATE TABLE IF NOT EXISTS suppression_entry (
  id text PRIMARY KEY,
  organisation_id text NOT NULL,
  phone_hash text NOT NULL,
  scope text NOT NULL DEFAULT 'global',
  reason text NOT NULL,
  source_call_id text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS suppression_org_hash ON suppression_entry(organisation_id, phone_hash, scope);

CREATE TABLE IF NOT EXISTS scrub_run (
  id text PRIMARY KEY,
  organisation_id text NOT NULL,
  input_hash text NOT NULL,
  provider text NOT NULL DEFAULT 'manual',
  performed_at timestamptz NOT NULL DEFAULT now(),
  valid_until timestamptz,
  artifact_key text,
  result_counts_json jsonb DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS phone_number (
  id text PRIMARY KEY,
  organisation_id text NOT NULL,
  provider text NOT NULL DEFAULT 'exotel',
  provider_number_id text,
  e164 text NOT NULL,
  direction text NOT NULL DEFAULT 'outbound',
  compliance_status text NOT NULL DEFAULT 'pending',
  capabilities_json jsonb DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS telephony_connection (
  id text PRIMARY KEY,
  organisation_id text NOT NULL,
  provider text NOT NULL DEFAULT 'exotel',
  provider_account_ref text,
  secret_ref text,
  region text DEFAULT 'in',
  capabilities_json jsonb DEFAULT '{}',
  verification_status text NOT NULL DEFAULT 'unverified'
);

CREATE TABLE IF NOT EXISTS campaign (
  id text PRIMARY KEY,
  organisation_id text NOT NULL,
  name text NOT NULL,
  status text NOT NULL DEFAULT 'DRAFT',
  agent_version_id text,
  contact_list_id text,
  phone_number_id text,
  schedule_json jsonb DEFAULT '{}',
  retry_json jsonb DEFAULT '{}',
  budget_json jsonb DEFAULT '{}',
  purpose_json jsonb DEFAULT '{}',
  approved_hash text,
  concurrency integer NOT NULL DEFAULT 1,
  pause_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS campaign_org_idx ON campaign(organisation_id);

CREATE TABLE IF NOT EXISTS campaign_approval (
  id text PRIMARY KEY,
  campaign_id text NOT NULL,
  organisation_id text NOT NULL,
  content_hash text NOT NULL,
  classification text NOT NULL,
  evidence_json jsonb NOT NULL,
  decision text NOT NULL,
  decided_by text,
  decided_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS campaign_contact (
  id text PRIMARY KEY,
  organisation_id text NOT NULL,
  campaign_id text NOT NULL,
  contact_id text NOT NULL,
  status text NOT NULL DEFAULT 'PENDING',
  attempt_count integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz,
  terminal_outcome text
);
CREATE UNIQUE INDEX IF NOT EXISTS campaign_contact_uniq ON campaign_contact(campaign_id, contact_id);

CREATE TABLE IF NOT EXISTS call_attempt (
  id text PRIMARY KEY,
  organisation_id text NOT NULL,
  campaign_contact_id text,
  campaign_id text,
  contact_id text,
  attempt_no integer NOT NULL DEFAULT 1,
  idempotency_key text NOT NULL,
  direction text NOT NULL DEFAULT 'OUTBOUND',
  state text NOT NULL DEFAULT 'RESERVED',
  provider_call_id text,
  provider text DEFAULT 'fake',
  started_at timestamptz,
  answered_at timestamptz,
  ended_at timestamptz,
  duration_seconds integer,
  outcome text,
  failure_reason text,
  agent_version_id text,
  language_profile_version_id text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS call_attempt_idem ON call_attempt(organisation_id, idempotency_key);
CREATE INDEX IF NOT EXISTS call_org_idx ON call_attempt(organisation_id);

CREATE TABLE IF NOT EXISTS provider_session (
  id text PRIMARY KEY,
  call_id text NOT NULL,
  organisation_id text NOT NULL,
  provider text NOT NULL,
  provider_call_id text NOT NULL,
  stream_id text,
  connection_token text,
  raw_config_json jsonb DEFAULT '{}',
  runtime_version text,
  reconciliation_state text DEFAULT 'open',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS call_turn (
  id text PRIMARY KEY,
  call_id text NOT NULL,
  organisation_id text NOT NULL,
  sequence_no integer NOT NULL,
  speaker text NOT NULL,
  verbatim_text text,
  normalized_text text,
  translated_text text,
  language text,
  confidence real,
  start_ms integer,
  end_ms integer,
  interrupted boolean NOT NULL DEFAULT false,
  latency_json jsonb DEFAULT '{}'
);
CREATE UNIQUE INDEX IF NOT EXISTS call_turn_seq ON call_turn(call_id, sequence_no);

CREATE TABLE IF NOT EXISTS recording (
  id text PRIMARY KEY,
  call_id text NOT NULL,
  organisation_id text NOT NULL,
  provider text NOT NULL,
  object_key text NOT NULL,
  duration_ms integer,
  codec text,
  checksum text,
  redaction_status text NOT NULL DEFAULT 'none',
  retention_date timestamptz
);

CREATE TABLE IF NOT EXISTS feedback_result (
  id text PRIMARY KEY,
  call_id text NOT NULL,
  organisation_id text NOT NULL,
  schema_version integer NOT NULL DEFAULT 1,
  status text NOT NULL DEFAULT 'PENDING',
  usable boolean NOT NULL DEFAULT false,
  summary text,
  sentiment text,
  topics_json jsonb DEFAULT '[]',
  reviewer_status text DEFAULT 'none'
);

CREATE TABLE IF NOT EXISTS feedback_field_result (
  id text PRIMARY KEY,
  feedback_result_id text NOT NULL,
  organisation_id text NOT NULL,
  field_id text NOT NULL,
  value_json jsonb,
  confidence real,
  confirmation_status text,
  model_version text
);

CREATE TABLE IF NOT EXISTS extraction_evidence (
  id text PRIMARY KEY,
  field_result_id text NOT NULL,
  organisation_id text NOT NULL,
  turn_id text,
  audio_start_ms integer,
  audio_end_ms integer,
  verbatim_quote text
);

CREATE TABLE IF NOT EXISTS review_task (
  id text PRIMARY KEY,
  organisation_id text NOT NULL,
  call_id text NOT NULL,
  reason text NOT NULL,
  priority integer NOT NULL DEFAULT 50,
  status text NOT NULL DEFAULT 'open',
  assignee text,
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);
CREATE INDEX IF NOT EXISTS review_org_status ON review_task(organisation_id, status);

CREATE TABLE IF NOT EXISTS review_event (
  id text PRIMARY KEY,
  review_task_id text NOT NULL,
  organisation_id text NOT NULL,
  reviewer text NOT NULL,
  previous_value jsonb,
  corrected_value jsonb,
  reason_codes_json jsonb DEFAULT '[]',
  notes text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS quality_score (
  id text PRIMARY KEY,
  call_id text NOT NULL,
  organisation_id text NOT NULL,
  metric_version text NOT NULL DEFAULT 'v1',
  latency_json jsonb DEFAULT '{}',
  audio_json jsonb DEFAULT '{}',
  task_json jsonb DEFAULT '{}',
  language_json jsonb DEFAULT '{}',
  policy_json jsonb DEFAULT '{}',
  overall_status text NOT NULL DEFAULT 'ok'
);

CREATE TABLE IF NOT EXISTS pilot_observation (
  id text PRIMARY KEY,
  organisation_id text NOT NULL,
  call_id text,
  campaign_id text,
  category text NOT NULL,
  severity text NOT NULL,
  source text NOT NULL,
  description text NOT NULL,
  recommended_action text,
  status text NOT NULL DEFAULT 'open'
);

CREATE TABLE IF NOT EXISTS callback_request (
  id text PRIMARY KEY,
  organisation_id text NOT NULL,
  call_id text,
  contact_id text,
  reason text,
  preferred_window text,
  status text NOT NULL DEFAULT 'open',
  assignee text,
  resolution_notes text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS event_outbox (
  event_id text PRIMARY KEY,
  organisation_id text NOT NULL,
  event_type text NOT NULL,
  schema_version integer NOT NULL DEFAULT 1,
  aggregate_refs_json jsonb DEFAULT '{}',
  sequence_no integer NOT NULL DEFAULT 0,
  payload_json jsonb NOT NULL DEFAULT '{}',
  trace_id text,
  published_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS provider_webhook_receipt (
  id text PRIMARY KEY,
  provider text NOT NULL,
  provider_event_id text,
  provider_call_id text,
  raw_body_object_key text,
  body_hash text NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  status text NOT NULL DEFAULT 'received'
);

CREATE TABLE IF NOT EXISTS usage_ledger_entry (
  id text PRIMARY KEY,
  organisation_id text NOT NULL,
  call_id text,
  provider text NOT NULL,
  category text NOT NULL,
  quantity real NOT NULL,
  unit text NOT NULL,
  price real NOT NULL,
  currency text NOT NULL DEFAULT 'INR',
  cost real NOT NULL,
  price_source text NOT NULL DEFAULT 'estimated',
  reconciliation_status text NOT NULL DEFAULT 'open',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS webhook_subscription (
  id text PRIMARY KEY,
  organisation_id text NOT NULL,
  endpoint text NOT NULL,
  secret_ref text NOT NULL,
  enabled boolean NOT NULL DEFAULT true,
  event_types_json jsonb NOT NULL
);

CREATE TABLE IF NOT EXISTS webhook_delivery (
  id text PRIMARY KEY,
  subscription_id text NOT NULL,
  organisation_id text NOT NULL,
  event_id text NOT NULL,
  attempt integer NOT NULL DEFAULT 1,
  status text NOT NULL,
  response_code integer,
  next_attempt_at timestamptz,
  response_excerpt text
);

CREATE TABLE IF NOT EXISTS export_job (
  id text PRIMARY KEY,
  organisation_id text NOT NULL,
  type text NOT NULL,
  filters_json jsonb DEFAULT '{}',
  status text NOT NULL DEFAULT 'queued',
  object_key text,
  expiry timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS product_event (
  id text PRIMARY KEY,
  organisation_id text,
  user_id text,
  event_name text NOT NULL,
  properties_json jsonb DEFAULT '{}',
  session_id text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS evaluation_dataset_item (
  id text PRIMARY KEY,
  organisation_id text NOT NULL,
  call_id text,
  review_event_id text,
  language_profile text,
  input_json jsonb NOT NULL,
  expected_json jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS pgboss_placeholder (
  id integer PRIMARY KEY
);
