import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as schema from './schema.js';

export * from './schema.js';
export * from './crypto.js';
export * from './tenant.js';
export * from './call-goal.js';

export function createDb(url: string) {
  const client = postgres(url, {
    // Serverless instances each hold their own pool; keep it small and let idle sockets go.
    max: 5,
    idle_timeout: 20,
    connect_timeout: 10,
  });
  return { db: drizzle(client, { schema }), client };
}

export type Db = ReturnType<typeof createDb>['db'];
