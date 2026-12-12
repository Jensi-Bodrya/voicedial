-- The monthly CRM fee now counts contact lists used by campaigns, not launches: one row per list per
-- month. Converts the table 0011 created (and any rows already in it). Safe to re-run after 0011.
-- `kind` stays, nullable and unused, because 0011 runs again on every migrate and indexes it.
DELETE FROM contact_list_use a
  USING contact_list_use b
  WHERE a.organisation_id = b.organisation_id
    AND a.month = b.month
    AND a.contact_list_id = b.contact_list_id
    AND a.id > b.id;

ALTER TABLE contact_list_use ALTER COLUMN kind DROP NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS contact_list_use_month
  ON contact_list_use (organisation_id, month, contact_list_id);
