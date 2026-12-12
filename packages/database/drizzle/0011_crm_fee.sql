-- Contact list uses for the monthly CRM management fee. The fee itself is a credit_ledger row with
-- reference `crm-fee:YYYY-MM`, so credit_ledger_reference keeps it to one charge per workspace a month.
CREATE TABLE IF NOT EXISTS contact_list_use (
  id text PRIMARY KEY,
  organisation_id text NOT NULL,
  campaign_id text NOT NULL,
  contact_list_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('start', 'rerun')),
  month text NOT NULL CHECK (month ~ '^[0-9]{4}-[0-9]{2}$'),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS contact_list_use_org_month ON contact_list_use (organisation_id, month);
-- A campaign's first start counts once, however often the start button is pressed.
CREATE UNIQUE INDEX IF NOT EXISTS contact_list_use_start ON contact_list_use (campaign_id) WHERE kind = 'start';
