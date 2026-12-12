ALTER TABLE credit_order ADD COLUMN IF NOT EXISTS paid_amount_minor integer
  CHECK (paid_amount_minor >= 0);
ALTER TABLE credit_order ADD COLUMN IF NOT EXISTS payment_mode text
  CHECK (payment_mode IN ('test_mode', 'live_mode'));

CREATE TABLE IF NOT EXISTS platform_expense (
  id text PRIMARY KEY,
  incurred_on date NOT NULL,
  currency text NOT NULL CHECK (currency IN ('INR', 'USD')),
  amount_minor integer NOT NULL CHECK (amount_minor <> 0),
  category text NOT NULL,
  description text NOT NULL,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS platform_expense_date ON platform_expense(incurred_on);
CREATE INDEX IF NOT EXISTS credit_order_paid_date ON credit_order(paid_at) WHERE status = 'paid';
CREATE INDEX IF NOT EXISTS usage_ledger_entry_created ON usage_ledger_entry(created_at);
CREATE INDEX IF NOT EXISTS call_credit_hold_org_settled ON call_credit_hold(organisation_id, settled_at)
  WHERE settled_at IS NOT NULL;
