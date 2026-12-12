-- Credit top-ups paid through Dodo Payments. Credits are only granted from a verified
-- payment; the ledger reference `dodo:<payment_id>` makes each payment count once.
CREATE TABLE IF NOT EXISTS credit_order (
  id text PRIMARY KEY,
  organisation_id text NOT NULL REFERENCES organisation(id),
  created_by text NOT NULL,
  provider text NOT NULL DEFAULT 'dodo',
  currency text NOT NULL CHECK (currency IN ('INR', 'USD')),
  credits integer NOT NULL CHECK (credits > 0),
  amount_minor integer NOT NULL CHECK (amount_minor > 0),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'paid', 'failed')),
  checkout_session_id text UNIQUE,
  payment_id text UNIQUE,
  credited integer CHECK (credited >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  paid_at timestamptz
);
CREATE INDEX IF NOT EXISTS credit_order_org ON credit_order(organisation_id, created_at DESC);

-- Workspace location drives the billing currency: IN pays in INR, US/CA in USD.
UPDATE organisation SET country = 'IN' WHERE country NOT IN ('IN', 'US', 'CA');
DO $$ BEGIN
IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'organisation_country_supported') THEN
  ALTER TABLE organisation ADD CONSTRAINT organisation_country_supported CHECK (country IN ('IN', 'US', 'CA'));
END IF;
END $$;
