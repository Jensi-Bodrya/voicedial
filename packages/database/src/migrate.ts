import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import postgres from 'postgres';

const dir = dirname(fileURLToPath(import.meta.url));

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL required');
  const sql = postgres(url, { max: 1 });
  const drizzleDir = join(dir, '../drizzle');
  const files = readdirSync(drizzleDir)
    .filter((name) => name.endsWith('.sql'))
    .sort();
  for (const name of files) {
    const body = readFileSync(join(drizzleDir, name), 'utf8');
    await sql.unsafe(body);
    console.log('applied', name);
  }
  await sql.end();
  console.log('migrations applied');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
