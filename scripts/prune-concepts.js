/* Delete duplicate concepts that share a name, keeping one.

   Concepts are created as a side effect of filing an article, and nothing in
   the app deletes one — so a slip of the hand leaves rows only the database
   can remove. This is that removal, and nothing more.

   It reports and exits unless --apply is given, and it clears the matching
   search index rows so the deleted names stop appearing in results.

     node --experimental-sqlite scripts/prune-concepts.js --name "ABCDE"
     node --experimental-sqlite scripts/prune-concepts.js --name "ABCDE" --apply

   A concept carrying an article is left alone unless --with-articles says to
   take the article too. A published article is never deleted either way.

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

/* Filing an article is what creates a concept, so a repeated submission
   leaves both. Articles are only removed when --with-articles says so, and a
   published one is never removed: that is somebody's reviewed work, whatever
   its concept is called. */
const withArticles = process.argv.includes('--with-articles');
const articlesFor = id => db.prepare(
  'SELECT id, title, status FROM articles WHERE concept_id = ?').all(id);

const doomed = [], spared = [];
for (const m of matches) {
  if (m.id === keep) continue;
  const arts = articlesFor(m.id);
  const published = arts.filter(a => a.status === 'reviewed');
  if (published.length) spared.push({ ...m, arts, why: `published article: ${published.map(a => a.title).join(', ')}` });
  else if (arts.length && !withArticles) spared.push({ ...m, arts, why: `${arts.length} article(s) — pass --with-articles` });
  else doomed.push({ ...m, arts });
}

const articleCount = doomed.reduce((n, d) => n + d.arts.length, 0);
console.log(`  found     ${matches.length} concepts named ${JSON.stringify(name)}`);
console.log(`  keeping   ${keep}`);
console.log(`  deleting  ${doomed.length} concept(s)${articleCount ? ` and ${articleCount} article(s) with them` : ''}`);
for (const d of doomed)
  console.log(`              ${d.id}${d.arts.length ? '  → ' + d.arts.map(a => `"${a.title}" [${a.status}]`).join(', ') : ''}`);
if (spared.length) {
  console.log(`  skipping  ${spared.length}`);
  for (const s of spared) console.log(`              ${s.id}  — ${s.why}`);
}

if (!apply) {
  console.log('\n  Dry run. Re-run with --apply to delete.');
  db.close();
  process.exit(0);
}

const delConcept = db.prepare('DELETE FROM concepts WHERE id = ?');
const delArticle = db.prepare('DELETE FROM articles WHERE id = ?');
const delIndex = db.prepare('DELETE FROM search_fts WHERE kind = ? AND ref_id = ?');
db.exec('BEGIN');
try {
  for (const d of doomed) {
    /* versions, refs, comments and flags cascade from articles; edges,
       examples, quiz questions and verifications cascade from concepts.
       search_fts is a virtual table with no foreign keys, so it is on us. */
    for (const a of d.arts) { delIndex.run('article', a.id); delArticle.run(a.id); }
    delIndex.run('concept', d.id);
    delConcept.run(d.id);
  }
  db.exec('COMMIT');
} catch (e) {
  db.exec('ROLLBACK');
  console.error('  failed, nothing deleted:', e.message);
  db.close();
  process.exit(1);
}

const left = db.prepare('SELECT COUNT(*) AS c FROM concepts WHERE name = ?').get(name).c;
console.log(`\n  Deleted ${doomed.length} concept(s)${articleCount ? ` and ${articleCount} article(s)` : ''}.`);
console.log(`  ${left} concept${left === 1 ? '' : 's'} named ${JSON.stringify(name)} remain${left === 1 ? 's' : ''}.`);
db.close();
