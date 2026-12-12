-- Preserve existing balances, grants and historical rental charges exactly.
DO $$ BEGIN
IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'credit_account' AND column_name = 'balance') THEN
ALTER TABLE credit_account DROP CONSTRAINT credit_account_balance_check;
ALTER TABLE credit_account RENAME COLUMN balance TO balance_units;
ALTER TABLE credit_account ALTER COLUMN balance_units TYPE bigint USING balance_units::bigint * 60;
ALTER TABLE credit_ledger RENAME COLUMN amount TO amount_units;
ALTER TABLE credit_ledger ALTER COLUMN amount_units TYPE bigint USING amount_units::bigint * 60;
END IF;
END $$;
CREATE TABLE IF NOT EXISTS call_credit_hold (
  call_id text PRIMARY KEY REFERENCES call_attempt(id),
  organisation_id text NOT NULL REFERENCES organisation(id),
  reserved_units bigint NOT NULL CHECK (reserved_units > 0),
  units_per_second integer NOT NULL CHECK (units_per_second > 0),
  billed_units bigint CHECK (billed_units >= 0),
  duration_seconds integer CHECK (duration_seconds >= 0),
  settled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS call_credit_hold_org ON call_credit_hold(organisation_id);
