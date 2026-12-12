# Clerk authentication

Connect the same Clerk application to `voiceweb` and `voiceagent-api` in Vercel.
Both need `CLERK_SECRET_KEY` and `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY`; the API
also accepts `CLERK_PUBLISHABLE_KEY` as an alias. Use production keys for
production and a separate development Clerk instance for previews.

The frontend mounts Clerk's SignIn at `/login` and SignUp at `/sign-up`, with
hash routing. Next.js 15 middleware protects `/app/**`. ClerkProvider uses the
same routes and returns authenticated users to `/app`. Sign out is in the
console header. The public marketing and telephony webhook routes stay public.

In the Clerk Dashboard, enable email verification codes / email links and
Google for the relevant instance. Production Google sign-in requires a Google
Cloud OAuth client: copy the exact redirect URI displayed by Clerk, then save
the Google Client ID and Client Secret directly in Clerk. Complete Clerk's
production domain/DNS setup for `www.vanidial.com` when using a production
instance. Development keys are for development only.

Keep browser API requests same-origin through the existing `/api/v1/**`
rewrite. The web project's `API_BASE_URL` points directly to the API deployment.
The rewrite forwards Clerk's session cookie to the backend; the backend uses
the Clerk SDK to authenticate that cookie (or a Bearer session token).
Authorized parties are restricted to `APP_BASE_URL` and `CORS_ORIGINS`.

Apply `packages/database/drizzle/0003_clerk_identity.sql` before deploying the
API. It adds a nullable, uniquely indexed Clerk user ID. The first verified
sign-in links an existing local account by verified primary email without
changing its workspace or role. A new identity gets one new workspace and OWNER
membership. Concurrent first requests are serialized. An identity already
linked to another Clerk user cannot be reassigned. Changing Clerk instances
therefore requires an explicit account-mapping migration.

With Clerk configured, old password-login/registration endpoints are disabled
and old VoiceDial session cookies no longer authenticate console requests.
Without Clerk keys, the offline password flow remains available for tests.
Do not store Clerk tokens in localStorage. The API verifies Clerk sessions on
protected requests; UI middleware alone is not authorization.

Verification: open `/app` while signed out and confirm redirect to `/login`;
complete email-code sign-in; confirm `/api/v1/me` loads the existing workspace;
sign out and confirm console access is blocked; repeat with Google; verify
another workspace cannot be selected by changing `x-organisation-id`.

Tests use a mocked Clerk SDK and a disposable Postgres database; they never
send verification email or create real Clerk users. Real email delivery and
Google consent require an interactive sign-in after provider configuration.
