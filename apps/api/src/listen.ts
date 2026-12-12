import './load-env.js';
import { loadConfig, assertLiveProviders } from './config.js';
import { createDb } from '@voice/database';
import { buildApp } from './create-app.js';
import { campaignHeartbeat } from './campaign-dialer.js';

const config = loadConfig();
assertLiveProviders(config);
const { db } = createDb(config.DATABASE_URL);
const app = await buildApp(config, db);

export default app;

if (!process.env.VERCEL) {
  await app.listen({ port: config.API_PORT, host: '0.0.0.0' });
  app.log.info(`api listening on ${config.API_PORT}`);
  // A long-running server keeps its own heartbeat; on Vercel, Vercel Cron does this job.
  // A developer machine loads the production .env, so only dial from a local database or when asked.
  if (heartbeatAllowed(config.DATABASE_URL)) {
    setInterval(() => {
      campaignHeartbeat(db, config).catch((err) => app.log.error({ err }, 'campaign heartbeat failed'));
    }, 30_000).unref();
  } else {
    app.log.warn('campaign heartbeat off: set ENABLE_CAMPAIGN_HEARTBEAT=true to dial from this server');
  }
}

function heartbeatAllowed(databaseUrl: string): boolean {
  if (process.env.ENABLE_CAMPAIGN_HEARTBEAT === 'true') return true;
  try {
    return ['localhost', '127.0.0.1', '::1', 'postgres'].includes(new URL(databaseUrl).hostname);
  } catch {
    return false;
  }
}
