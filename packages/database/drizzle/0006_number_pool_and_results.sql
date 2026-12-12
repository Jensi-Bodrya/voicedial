-- Platform-owned calling numbers that workspaces pick from instead of typing their own.
CREATE TABLE IF NOT EXISTS number_pool (
  id text PRIMARY KEY,
  e164 text NOT NULL UNIQUE,
  provider text NOT NULL CHECK (provider IN ('telnyx', 'plivo')),
  country text NOT NULL CHECK (country IN ('US', 'CA', 'IN')),
  locality text,
  status text NOT NULL DEFAULT 'available' CHECK (status IN ('available', 'assigned', 'retired')),
  organisation_id text REFERENCES organisation(id),
  phone_number_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  assigned_at timestamptz
);
CREATE INDEX IF NOT EXISTS number_pool_available ON number_pool(country) WHERE status = 'available';

-- Purchases were Plivo-only; US/Canada fallbacks are ordered from Telnyx.
ALTER TABLE number_purchase ADD COLUMN IF NOT EXISTS provider text NOT NULL DEFAULT 'plivo';
ALTER TABLE number_purchase ADD COLUMN IF NOT EXISTS provider_order_id text;

-- One caller number per provider lane, e.g. {"plivo": "num_..", "telnyx": "num_.."}.
ALTER TABLE campaign ADD COLUMN IF NOT EXISTS caller_ids_json jsonb NOT NULL DEFAULT '{}';

-- Contacts per destination country, e.g. {"IN": 120, "US": 40}, so campaigns can ask for the right numbers.
ALTER TABLE contact_list ADD COLUMN IF NOT EXISTS countries_json jsonb NOT NULL DEFAULT '{}';
-- Column order of the uploaded sheet, so results export in the customer's own layout.
ALTER TABLE contact_list ADD COLUMN IF NOT EXISTS columns_json jsonb NOT NULL DEFAULT '[]';
