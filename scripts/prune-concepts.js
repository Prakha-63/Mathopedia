/* Delete duplicate concepts that share a name, keeping one.

   Concepts are created as a side effect of filing an article, and nothing in
   the app deletes one — so a slip of the hand leaves rows only the database
   can remove. This is that removal, and nothing more.

   It reports and exits unless --apply is given, it never touches a concept an
   article still points at, and it clears the matching search index rows so the
   deleted names stop appearing in results.

     node --experimental-sqlite scripts/prune-concepts.js --name "ABCDE"
     node --experimental-sqlite scripts/prune-concepts.js --name "ABCDE" --apply

   --keep <id> picks the survivor; without it the oldest row wins.
   --db <path> overrides DATABASE_URL.

   The database is opened through server/db.js rather than by resolving the
   path here, so it is always the same file the server itself uses — a second
   copy of that resolution is a second chance to point at the wrong file.
*/
import path from 'node:path';

const arg = (flag, fallback = null) => {
  const i = process.argv.indexOf(flag);
  return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
};

const name = arg('--name');
if (!name) {
  console.error('Usage: prune-concepts.js --name "<concept name>" [--keep <id>] [--db <path>] [--apply]');
  process.exit(2);
}
const apply = process.argv.includes('--apply');

const override = arg('--db');
if (override) process.env.DATABASE_URL = 'file:' + path.resolve(override);
const { db, dbFile } = await import('../server/db.js');
console.log(`  database  ${dbFile}`);
if (!db.prepare('SELECT COUNT(*) AS c FROM concepts').get().c) {
  console.error('  That database holds no concepts at all — DATABASE_URL is probably pointing somewhere else.');
  process.exit(1);
}

const matches = db.prepare(
  'SELECT id, name, summary FROM concepts WHERE name = ? ORDER BY rowid').all(name);
if (matches.length < 2) {
  console.log(`  ${matches.length} concept named ${JSON.stringify(name)} — nothing to prune.`);
  db.close();
  process.exit(0);
}

const keep = arg('--keep', matches[0].id);
if (!matches.some(m => m.id === keep)) {
  console.error(`  --keep ${keep} is not one of the ${matches.length} matches.`);
  db.close();
  process.exit(2);
}

const attached = new Set(db.prepare(
  'SELECT DISTINCT concept_id AS id FROM articles WHERE concept_id IS NOT NULL').all().map(r => r.id));

const doomed = matches.filter(m => m.id !== keep && !attached.has(m.id));
const spared = matches.filter(m => m.id !== keep && attached.has(m.id));

console.log(`  found     ${matches.length} concepts named ${JSON.stringify(name)}`);
console.log(`  keeping   ${keep}`);
console.log(`  deleting  ${doomed.length}${doomed.length ? ' — ' + doomed.map(d => d.id).join(', ') : ''}`);
if (spared.length)
  console.log(`  skipping  ${spared.length} with an article attached — ${spared.map(d => d.id).join(', ')}`);

if (!apply) {
  console.log('\n  Dry run. Re-run with --apply to delete.');
  db.close();
  process.exit(0);
}

const delConcept = db.prepare('DELETE FROM concepts WHERE id = ?');
const delIndex = db.prepare("DELETE FROM search_fts WHERE kind = 'concept' AND ref_id = ?");
db.exec('BEGIN');
try {
  for (const d of doomed) { delIndex.run(d.id); delConcept.run(d.id); }
  db.exec('COMMIT');
} catch (e) {
  db.exec('ROLLBACK');
  console.error('  failed, nothing deleted:', e.message);
  db.close();
  process.exit(1);
}

const left = db.prepare('SELECT COUNT(*) AS c FROM concepts WHERE name = ?').get(name).c;
console.log(`\n  Deleted ${doomed.length}. ${left} concept${left === 1 ? '' : 's'} named ${JSON.stringify(name)} remain${left === 1 ? 's' : ''}.`);
db.close();
