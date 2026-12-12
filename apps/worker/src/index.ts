import { existsSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { analyzeCall, callsAwaitingAnalysis, percentile, summarizeVoiceLatency } from '@voice/analysis';
import { createDb } from '@voice/database';
import { publishOutbox } from './outbox.js';

function loadDotEnv() {
  for (const file of ['.env', '../.env', '../../.env']) {
    const p = resolve(process.cwd(), file);
    if (!existsSync(p) || !statSync(p).isFile()) continue;
    for (const line of readFileSync(p, 'utf8').split('\n')) {
      const t = line.trim();
      if (!t || t.startsWith('#') || !t.includes('=')) continue;
      const i = t.indexOf('=');
      const k = t.slice(0, i);
      const v = t.slice(i + 1);
      if (!v || process.env[k]) continue;
      process.env[k] = v;
    }
  }
}
loadDotEnv();

const url = process.env.DATABASE_URL ?? 'postgres://voice:voice@localhost:5432/voice';

export { percentile, summarizeVoiceLatency };

// A safety net: the API analyses each call as it ends. Waiting a minute lets it finish first.
const ANALYSIS_BATCH = 10;
const SETTLE_MS = 60_000;
const IDLE_MS = 30_000;

async function runJobs(db: ReturnType<typeof createDb>['db']) {
  await extractPending(db);
  await publishOutbox(db);
}

export async function processJobs() {
  const { db, client } = createDb(url);
  try {
    await extractPending(db, 0);
    await publishOutbox(db);
  } finally {
    await client.end({ timeout: 5 });
  }
}

async function extractPending(db: ReturnType<typeof createDb>['db'], settledFor = SETTLE_MS) {
  for (const callId of await callsAwaitingAnalysis(db, { limit: ANALYSIS_BATCH, settledFor }))
    await analyzeCall(db, callId);
}

async function main() {
  console.log('worker starting');
  const { db } = createDb(url);
  for (;;) {
    try {
      await runJobs(db);
    } catch (err) {
      console.error(err);
    }
    await new Promise((r) => setTimeout(r, IDLE_MS));
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main();
}
