CREATE TABLE IF NOT EXISTS credit_account (
  organisation_id text PRIMARY KEY REFERENCES organisation(id),
  balance integer NOT NULL DEFAULT 0 CHECK (balance >= 0),
  plivo_subaccount text UNIQUE, plivo_compliance_id text, plivo_application_id text
);
CREATE TABLE IF NOT EXISTS credit_ledger (
  id text PRIMARY KEY, organisation_id text NOT NULL REFERENCES organisation(id),
  amount integer NOT NULL, reference text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT credit_ledger_reference UNIQUE (organisation_id, reference)
);
CREATE TABLE IF NOT EXISTS number_purchase (
  id text PRIMARY KEY, organisation_id text NOT NULL REFERENCES organisation(id),
  e164 text NOT NULL, idempotency_key text NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','succeeded','failed')),
  credits integer NOT NULL CHECK (credits > 0), phone_number_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT number_purchase_idempotency UNIQUE (organisation_id, idempotency_key)
);
CREATE UNIQUE INDEX IF NOT EXISTS number_purchase_active_number ON number_purchase(e164)
  WHERE status IN ('pending', 'succeeded');
