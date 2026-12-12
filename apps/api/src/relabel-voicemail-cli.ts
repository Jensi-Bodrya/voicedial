// One-off: calls a recording answered before voicemail had its own outcome were saved as reached.
// Dry run by default; pass --apply to change them. Run it with DATABASE_URL set to the database to fix.
import { createDb } from '@voice/database';
import { relabelOldVoicemails } from './campaign-dialer.js';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('Set DATABASE_URL to the database to fix.');
const apply = process.argv.includes('--apply');
const { db, client } = createDb(url);
try {
  const ids = await relabelOldVoicemails(db, { apply });
  console.log(
    apply
      ? `Marked ${ids.length} call(s) as voicemail.`
      : `${ids.length} call(s) look like voicemail. Run again with --apply to mark them.`,
  );
  for (const id of ids) console.log(`  ${id}`);
} finally {
  await client.end({ timeout: 5 });
}
