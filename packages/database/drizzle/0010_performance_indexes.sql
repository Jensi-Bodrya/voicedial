-- Indexes for the webhook, runtime, dialer and console lookups that scanned whole tables.
-- Plain IF NOT EXISTS so test setup and migrate.ts can re-run this file inside a transaction.
-- On a large production table, run the same statement by hand with CONCURRENTLY first.
CREATE INDEX IF NOT EXISTS provider_session_token ON provider_session (connection_token);
CREATE INDEX IF NOT EXISTS provider_session_provider_call ON provider_session (provider, provider_call_id);
CREATE INDEX IF NOT EXISTS provider_session_call ON provider_session (call_id);
CREATE INDEX IF NOT EXISTS call_attempt_provider_call ON call_attempt (provider_call_id);
CREATE INDEX IF NOT EXISTS call_attempt_org_created ON call_attempt (organisation_id, created_at DESC);
CREATE INDEX IF NOT EXISTS agent_version_latest ON agent_version (agent_id, version_no DESC);
CREATE INDEX IF NOT EXISTS membership_user ON membership (user_id);
CREATE INDEX IF NOT EXISTS campaign_contact_in_progress ON campaign_contact (campaign_id) WHERE status = 'IN_PROGRESS';
CREATE INDEX IF NOT EXISTS phone_number_org_provider ON phone_number (organisation_id, provider);
CREATE INDEX IF NOT EXISTS phone_number_provider_e164 ON phone_number (provider, e164);
CREATE INDEX IF NOT EXISTS knowledge_entry_agent ON knowledge_entry (agent_id);
CREATE INDEX IF NOT EXISTS language_profile_agent ON language_profile (agent_id);
CREATE INDEX IF NOT EXISTS usage_ledger_entry_call ON usage_ledger_entry (call_id);
CREATE INDEX IF NOT EXISTS quality_score_call ON quality_score (call_id);
CREATE INDEX IF NOT EXISTS recording_call ON recording (call_id);
CREATE INDEX IF NOT EXISTS call_credit_hold_org_created ON call_credit_hold (organisation_id, created_at DESC);
CREATE INDEX IF NOT EXISTS number_request_org_created ON number_request (organisation_id, created_at DESC);
