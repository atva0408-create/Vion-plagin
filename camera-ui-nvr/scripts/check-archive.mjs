// Read-only diagnostics for archives created before transactional deletion.
import { DatabaseSync } from 'node:sqlite';

if (process.argv.length !== 3) throw new Error('Usage: node scripts/check-archive.mjs path/to/nvr.db');
const db = new DatabaseSync(process.argv[2], { readOnly: true });
try {
  db.exec('BEGIN');
  const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all().map((row) => row.name));
  if (!tables.has('events')) throw new Error('Missing NVR events table');
  const count = (sql) => db.prepare(sql).get().n;
  const links = tables.has('episodes') && tables.has('episode_members');
  const report = {
    linksWithoutEvent: links ? count('SELECT count(*) n FROM episode_members m WHERE NOT EXISTS (SELECT 1 FROM events e WHERE e.id = m.event_id)') : null,
    linksWithoutEpisode: links ? count('SELECT count(*) n FROM episode_members m WHERE NOT EXISTS (SELECT 1 FROM episodes e WHERE e.id = m.episode_id)') : null,
    episodesWithoutMembers: links ? count('SELECT count(*) n FROM episodes e WHERE NOT EXISTS (SELECT 1 FROM episode_members m WHERE m.episode_id = e.id)') : null,
    pendingFileRemovals: tables.has('pending_cleanup') ? count('SELECT count(*) n FROM pending_cleanup') : null,
  };
  console.log(JSON.stringify(report, null, 2));
} finally {
  db.close();
}
