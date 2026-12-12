ALTER TABLE "user" ADD COLUMN IF NOT EXISTS clerk_user_id text;
CREATE UNIQUE INDEX IF NOT EXISTS user_clerk_identity_unique ON "user" (clerk_user_id);
