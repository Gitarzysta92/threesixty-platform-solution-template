// End-to-end: search, export (JSON Lines and CSV), stats and prune against a store filled by `collect`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { startUpstream, hostMapFor } from './helpers/upstream.js';
import { runCli, workdir, writeConfig, configWith } from './helpers/cli.js';
import { blueskyFeed, blueskyItem, rss, daysAgo } from './helpers/fixtures.js';

const FORMULA = "=cmd|' /c calc'!A1";
const SQL = "O'Brien'); DROP TABLE posts; --";

/** A collected store: 3 Bluesky posts (one formula, one SQL-quoted), 1 old feed item, 1 fresh feed item. */
async function seed(t) {
  const up = await startUpstream();
  t.after(() => up.close());
  up.on('/bsky', () => ({
    body: JSON.stringify({
      feed: [
        blueskyItem({ rkey: 'q0', text: FORMULA }),
        blueskyItem({ rkey: 'q1', text: `Notes from ${SQL} sqlite` }),
        blueskyItem({ rkey: 'q2', text: 'Plain sqlite post' }),
      ],
    }),
  }));
  up.on('/feed', () => ({
    headers: { 'content-type': 'application/rss+xml' },
    body: rss([
      { title: 'Ancient sqlite note', link: 'https://blog.example/old', guid: 'old-1', pubDate: new Date(Date.now() - 400 * 86_400_000).toUTCString() },
      { title: 'Fresh sqlite article', link: 'https://blog.example/new', guid: 'new-1' },
    ]),
  }));
  const { dir } = await workdir(t);
  const cfg = await writeConfig(dir, configWith([
    { type: 'bluesky', actor: 'alice.example', limit: 3 },
    { type: 'feed', url: 'https://blog.example/rss.xml' },
  ]));
  const res = await runCli(['collect', '--config', cfg], { cwd: dir, map: hostMapFor(up) });
  assert.equal(res.code, 0, res.stderr);
  return { dir, up };
}

const search = async (dir, ...args) => {
  const res = await runCli(['search', '--json', ...args], { cwd: dir });
  assert.equal(res.code, 0, res.stderr);
  return JSON.parse(res.stdout);
};

test('search finds every word, AND-ed, and the SQL-quoted text is found verbatim', async (t) => {
  const { dir } = await seed(t);
  const all = await search(dir, '--q', 'sqlite');
  assert.equal(all.total, 4);
  const sql = await search(dir, '--q', 'DROP TABLE');
  assert.equal(sql.total, 1);
  assert.equal(sql.items[0].text.includes(SQL), true, sql.items[0].text);
  assert.equal((await search(dir, '--q', "O'Brien")).total, 1);
  assert.equal((await search(dir, '--q', 'sqlite plain')).total, 1, 'every word must occur');
  assert.equal((await search(dir, '--q', 'sqlite', '--source', 'feed')).total, 2);
  assert.equal((await search(dir, '--q', 'sqlite', '--sort', 'old', '--limit', '1')).items[0].source, 'feed');
});

test('search --author is exact and case-insensitive', async (t) => {
  const { dir } = await seed(t);
  assert.equal((await search(dir, '--author', 'ALICE.example')).total, 3);
  assert.equal((await search(dir, '--author', 'alice')).total, 0);
});

test('search: a bad --source is a usage error, exit 2', async (t) => {
  const { dir } = await seed(t);
  const res = await runCli(['search', '--source', 'myspace'], { cwd: dir });
  assert.equal(res.code, 2);
  assert.match(res.stderr, /--source must be one of/);
});

test('export JSON Lines: one post per line, text exactly as collected', async (t) => {
  const { dir } = await seed(t);
  const res = await runCli(['export', '--format', 'jsonl'], { cwd: dir });
  assert.equal(res.code, 0, res.stderr);
  const lines = res.stdout.trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines.length, 5);
  assert.ok(lines.some((p) => p.text === FORMULA), 'the formula text is unchanged in JSON Lines');
});

test('export CSV: every cell quoted, a formula cell gets a leading apostrophe', async (t) => {
  const { dir } = await seed(t);
  const res = await runCli(['export', '--format', 'csv'], { cwd: dir });
  assert.equal(res.code, 0, res.stderr);
  const records = res.stdout.split('\r\n').filter(Boolean);
  assert.equal(records.length, 6, 'header plus five posts');
  assert.match(records[0], /^"source","id","url","author","text"/);
  const formulaRow = records.find((r) => r.includes('calc'));
  assert.ok(formulaRow, 'the formula post is exported');
  assert.ok(formulaRow.includes(`"'=cmd|' /c calc'!A1"`), formulaRow);
  // No unprotected cell starts with a formula character.
  for (const r of records.slice(1)) assert.equal(/,"[=+\-@]/.test(r), false, r);
});

test('export --out writes the file and reports the count on stderr', async (t) => {
  const { dir } = await seed(t);
  const res = await runCli(['export', '--format', 'csv', '--source', 'bluesky', '--out', 'bluesky.csv'], { cwd: dir });
  assert.equal(res.code, 0, res.stderr);
  assert.match(res.stderr, /exported 3 posts to bluesky\.csv/);
  const text = await readFile(join(dir, 'bluesky.csv'), 'utf8');
  assert.equal(text.split('\r\n').filter(Boolean).length, 4);
});

test('stats reports counts per source, authors and the time range', async (t) => {
  const { dir } = await seed(t);
  const s = JSON.parse((await runCli(['stats', '--json'], { cwd: dir })).stdout);
  assert.equal(s.total, 5);
  assert.equal(s.bySource.bluesky, 3);
  assert.equal(s.bySource.feed, 2);
  assert.equal(s.authors, 1, 'feed items without an author are not counted');
  assert.ok(s.oldest < s.newest);
});

test('prune --older-than 30d removes only the old post', async (t) => {
  const { dir } = await seed(t);
  const res = await runCli(['prune', '--older-than', '30d'], { cwd: dir });
  assert.equal(res.code, 0, res.stderr);
  assert.match(res.stdout, /deleted 1 posts/);
  assert.equal((await search(dir, '--q', 'Ancient')).total, 0);
  assert.equal((await search(dir, '--q', 'Fresh')).total, 1);
});

test('prune --older-than accepts an ISO date and rejects nonsense', async (t) => {
  const { dir } = await seed(t);
  const cutoff = daysAgo(10).slice(0, 10);
  assert.match((await runCli(['prune', '--older-than', cutoff], { cwd: dir })).stdout, /deleted 1 posts/);
  const bad = await runCli(['prune', '--older-than', 'last-week'], { cwd: dir });
  assert.equal(bad.code, 2);
});

test('prune --author removes that handle only (with --source, only that source)', async (t) => {
  const { dir } = await seed(t);
  const res = await runCli(['prune', '--author', 'Alice.Example', '--source', 'bluesky'], { cwd: dir });
  assert.equal(res.code, 0, res.stderr);
  assert.match(res.stdout, /deleted 3 posts by Alice\.Example/);
  assert.equal((await search(dir, '--q', 'sqlite')).total, 2, 'the feed posts remain');
  // The table is intact after the quoted text was stored and removed.
  assert.equal((await runCli(['stats', '--json'], { cwd: dir })).code, 0);
});
