import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import postgres from 'postgres';
import { createDb } from '@voice/database';
import { loadDotEnv } from './load-env.js';
import { loadConfig, type Config } from './config.js';
import { buildApp } from './create-app.js';

loadDotEnv();
// Opik reads process.env directly; tests must never send traces to the live workspace.
process.env.OPIK_API_KEY = '';

const dir = dirname(fileURLToPath(import.meta.url));

export type TestApp = {
  app: Awaited<ReturnType<typeof buildApp>>;
  config: Config;
  close: () => Promise<void>;
};

function testConfig(databaseUrl: string): Config {
  return loadConfig({
    ...process.env,
    APP_ENV: 'test',
    CLERK_SECRET_KEY: '',
    CLERK_PUBLISHABLE_KEY: '',
    NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: '',
    ALLOW_FAKE_PROVIDERS: 'true',
    DATABASE_URL: databaseUrl,
    AUTH_SECRET: process.env.AUTH_SECRET ?? 'test-auth-secret-change-me',
    ENCRYPTION_MASTER_KEY:
      process.env.ENCRYPTION_MASTER_KEY ??
      '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    PHONE_HMAC_KEY: process.env.PHONE_HMAC_KEY ?? 'test-phone-hmac-key',
    INTERNAL_SERVICE_TOKEN: process.env.INTERNAL_SERVICE_TOKEN ?? 'test-internal-token',
    TELEPHONY_PROVIDER: 'fake',
    TEST_CALLEE_ALLOWLIST: '',
    REALTIME_PUBLIC_WSS_URL: 'ws://localhost:8088/media/exotel',
    REALTIME_BASE_URL: 'http://localhost:8088',
    API_PUBLIC_BASE_URL: 'http://localhost:3001',
    LLM_PROVIDER: 'fake',
    LLM_API_KEY: '',
    SPEECH_PROVIDER: 'fake',
    TTS_PROVIDER: 'fake',
    SARVAM_API_KEY: '',
    EXOTEL_ACCOUNT_SID: '',
    FEATURE_HR_TEMPLATE: 'false',
    FEATURE_FREE_SPEECH: 'false',
    FEATURE_VOICESTUDIO_LIVE: 'false',
  });
}


async function applyMigrations(url: string) {
  const sql = postgres(url, { max: 1, connect_timeout: 5, onnotice: () => {} });
  const drizzleDir = join(dir, '../../../packages/database/drizzle');
  await sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(741529)`;
    for (const name of readdirSync(drizzleDir)
      .filter((n) => n.endsWith('.sql'))
      .sort()) {
      await tx.unsafe(readFileSync(join(drizzleDir, name), 'utf8'));
    }
  });
  await sql.end({ timeout: 5 });
}

export async function tryCreateTestApp(): Promise<TestApp | undefined> {
  // Only an explicit test database: DATABASE_URL may come from the production .env.
  const databaseUrl = process.env.TEST_DATABASE_URL;
  if (!databaseUrl) return undefined;
  try {
    await applyMigrations(databaseUrl);
    const config = testConfig(databaseUrl);
    const { db, client } = createDb(config.DATABASE_URL);
    const app = await buildApp(config, db);
    return {
      app,
      config,
      close: async () => {
        await app.close();
        await client.end({ timeout: 5 });
      },
    };
  } catch (err) {
    console.warn('API route tests skipped: Postgres unavailable', err);
    return undefined;
  }
}

export function sessionCookie(res: {
  headers: Record<string, unknown>;
  cookies?: Array<{ name: string; value: string }>;
}) {
  const fromList = res.cookies?.find((c) => c.name === 'voice_session')?.value;
  if (fromList) return fromList;
  const raw = res.headers['set-cookie'];
  const header = Array.isArray(raw) ? raw.join(';') : String(raw ?? '');
  const match = header.match(/voice_session=([^;]+)/);
  return match?.[1];
}
