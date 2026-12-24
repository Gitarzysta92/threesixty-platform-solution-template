import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run, queryFrom, cutoffFrom } from '../../src/cli.js';
import { EXIT, HttpStatusError } from '../../src/contracts.js';

const post = (over = {}) => ({
  source: 'hackernews', id: 'hackernews:1', url: 'https://news.ycombinator.com/item?id=1',
  author: 'alice', text: 'Hello', createdAt: '2025-01-02T03:04:05.000Z', lang: null,
  counts: { likes: 3, reposts: 0, replies: 1 }, links: [], tags: [], ...over,
});

/** Output and fakes for one command line. */
function harness({ sources = {}, search, iterate, storeFails } = {}) {
  const out = [];
  const err = [];
  const calls = { store: [], http: [], closed: [] };
  const store = {
    upsertPosts: (posts) => ({ inserted: posts.length, updated: 0 }),
    search: (q) => {
      calls.store.push(['search', q]);
      return search ? search(q) : { items: [post()], total: 1 };
    },
    iterate: function* (q) {
      calls.store.push(['iterate', q]);
      yield* (iterate ? iterate(q) : [post()]);
    },
    deleteOlderThan: (cutoff) => { calls.store.push(['deleteOlderThan', cutoff]); return 4; },
    deleteByAuthor: (author, source) => { calls.store.push(['deleteByAuthor', author, source]); return 2; },
    stats: () => ({
      total: 5, bySource: { hackernews: 3, feed: 2 }, oldest: '2025-01-01T00:00:00.000Z', newest: null, authors: 2,
    }),
    close: () => calls.closed.push('store'),
  };
  if (storeFails) store.stats = () => { throw new Error('database is locked'); };
  const parts = {
    openStore: (file) => { calls.store.push(['open', file]); return store; },
    createHttpClient: (options) => {
      calls.http.push(options);
      return { get: async () => { throw new Error('no network in tests'); }, close: () => calls.closed.push('http') };
    },
    sources,
    createWebServer: () => http.createServer((_req, res) => res.end('ok')),
  };
  const io = {
    stdout: { write: (s) => { out.push(String(s)); return true; } },
    stderr: { write: (s) => { err.push(String(s)); return true; } },
    parts,
    now: () => new Date('2026-12-24T10:00:00.000Z'),
  };
  return { io, calls, out: () => out.join(''), err: () => err.join('') };
}

async function tmpDir() {
  return mkdtemp(join(tmpdir(), 'cli-'));
}

/** A config file in a temp folder whose database is inside that folder. */
async function configFile(dir, extra = {}) {
  const file = join(dir, 'collector.json');
  await writeFile(file, JSON.stringify({
    database: join(dir, 'posts.db'),
    sources: [{ type: 'hackernews', mode: 'top', limit: 2 }],
    ...extra,
  }));
  return file;
}

// ---- usage ----------------------------------------------------------------

test('no command prints the usage on stderr and exits 2', async () => {
  const h = harness();
  assert.equal(await run([], h.io), EXIT.USAGE);
  assert.match(h.err(), /usage: social-collector/);
});

test('--help prints the usage on stdout and exits 0', async () => {
  const h = harness();
  assert.equal(await run(['--help'], h.io), EXIT.OK);
  assert.match(h.out(), /collect --config FILE/);
});

test('an unknown command exits 2', async () => {
  const h = harness();
  assert.equal(await run(['delete-everything'], h.io), EXIT.USAGE);
  assert.match(h.err(), /unknown command/);
});

test('an unknown option is a usage error, not a silent ignore', async () => {
  const h = harness();
  assert.equal(await run(['search', '--allow-local'], h.io), EXIT.USAGE);
  assert.match(h.err(), /allow-local/);
});

test('a positional argument is a usage error', async () => {
  const h = harness();
  assert.equal(await run(['stats', 'extra'], h.io), EXIT.USAGE);
});

test('collect and watch need --config', async () => {
  for (const command of ['collect', 'watch']) {
    const h = harness();
    assert.equal(await run([command], h.io), EXIT.USAGE);
    assert.match(h.err(), /--config FILE/);
  }
});

test('a config with an unknown key exits 2 and says which key', async () => {
  const dir = await tmpDir();
  try {
    const file = await configFile(dir, { allowLoopback: true });
    const h = harness();
    assert.equal(await run(['collect', '--config', file], h.io), EXIT.USAGE);
    assert.match(h.err(), /unknown key "allowLoopback"/);
    assert.equal(h.calls.store.length, 0, 'nothing is opened');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---- collect ----------------------------------------------------------------

test('collect stores the posts, prints one line per source and exits 0', async () => {
  const dir = await tmpDir();
  try {
    const file = await configFile(dir);
    const h = harness({
      sources: { hackernews: { type: 'hackernews', collect: async () => [post(), post({ id: 'hackernews:2' })] } },
    });
    assert.equal(await run(['collect', '--config', file], h.io), EXIT.OK);
    assert.match(h.out(), /ok {4}hackernews:top {2}fetched 2 {2}inserted 2 {2}updated 0/);
    assert.match(h.out(), /1 of 1 sources ok/);
    assert.deepEqual(h.calls.http[0], { userAgent: 'social-collector/0.1', minIntervalMs: 1000, timeoutMs: 15000, maxBytes: 5242880 });
    assert.deepEqual(h.calls.closed.sort(), ['http', 'store']);
    assert.equal(h.err(), '');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('collect with one failing source exits 1; the message goes to stderr', async () => {
  const dir = await tmpDir();
  try {
    const file = await configFile(dir, {
      sources: [{ type: 'bluesky', actor: 'alice.example' }, { type: 'hackernews', mode: 'top' }],
    });
    const h = harness({
      sources: {
        bluesky: { type: 'bluesky', collect: async () => { throw new HttpStatusError(403, 'https://public.api.bsky.app/x'); } },
        hackernews: { type: 'hackernews', collect: async () => [post()] },
      },
    });
    assert.equal(await run(['collect', '--config', file], h.io), EXIT.PARTIAL);
    assert.match(h.out(), /FAIL {2}bluesky:alice.example/);
    assert.match(h.out(), /ok {4}hackernews:top/);
    assert.match(h.out(), /1 of 2 sources ok/);
    assert.match(h.err(), /bluesky:alice.example: http_403/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('collect with every source failing exits 3', async () => {
  const dir = await tmpDir();
  try {
    const file = await configFile(dir);
    const h = harness({
      sources: { hackernews: { type: 'hackernews', collect: async () => { throw new Error('down'); } } },
    });
    assert.equal(await run(['collect', '--config', file], h.io), EXIT.ALL_FAILED);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('error text from the network is printed without control characters', async () => {
  const dir = await tmpDir();
  try {
    const file = await configFile(dir);
    const h = harness({
      sources: { hackernews: { type: 'hackernews', collect: async () => { throw new Error('bad\u001b[2Jthing'); } } },
    });
    await run(['collect', '--config', file], h.io);
    assert.equal(h.err().includes('\u001b'), false);
    assert.match(h.err(), /bad\\u001b\[2Jthing/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---- search -----------------------------------------------------------------

test('search passes the filters to the store, with the default limit 50', async () => {
  const h = harness();
  assert.equal(await run(['search', '--q', 'node sqlite', '--source', 'feed', '--tag', '#NodeJS', '--sort', 'likes', '--db', 'x.db'], h.io), EXIT.OK);
  const [, q] = h.calls.store.find(([k]) => k === 'search');
  assert.deepEqual(q, { q: 'node sqlite', source: 'feed', tag: 'nodejs', sort: 'likes', limit: 50 });
  assert.deepEqual(h.calls.store[0], ['open', 'x.db']);
});

test('search --json prints the store result as JSON', async () => {
  const h = harness({ search: () => ({ items: [post()], total: 1 }) });
  assert.equal(await run(['search', '--json', '--db', ':memory:'], h.io), EXIT.OK);
  assert.deepEqual(JSON.parse(h.out()), { items: [post()], total: 1 });
});

test('search prints text with control characters made visible', async () => {
  const h = harness({ search: () => ({ items: [post({ text: 'line\u001b]0;title\u0007 two\r' })], total: 1 }) });
  await run(['search', '--db', ':memory:'], h.io);
  assert.equal(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/.test(h.out().replace(/\n/g, '')), false);
  assert.match(h.out(), /line\\u001b\]0;title\\u0007 two\\u000d/);
});

test('search shortens a long text', async () => {
  const h = harness({ search: () => ({ items: [post({ text: 'a'.repeat(500) })], total: 1 }) });
  await run(['search', '--db', ':memory:'], h.io);
  assert.ok(h.out().includes(`${'a'.repeat(200)}...`));
  assert.ok(!h.out().includes('a'.repeat(201)));
});

for (const args of [
  ['--source', 'twitter'],
  ['--limit', '0'],
  ['--limit', '201'],
  ['--limit', 'many'],
  ['--since', 'yesterday'],
  ['--until', '2025'],
  ['--sort', 'random'],
]) {
  test(`search rejects ${args.join(' ')} with exit 2`, async () => {
    const h = harness();
    assert.equal(await run(['search', ...args, '--db', ':memory:'], h.io), EXIT.USAGE);
    assert.equal(h.calls.store.some(([k]) => k === 'search'), false);
  });
}

test('queryFrom turns --since into an ISO time and keeps the words', () => {
  const q = queryFrom({ since: '2025-01-02', until: '2025-02-01T00:00:00Z', q: 'a b', limit: '20' });
  assert.deepEqual(q, { since: '2025-01-02T00:00:00.000Z', until: '2025-02-01T00:00:00.000Z', q: 'a b', limit: 20 });
});

// ---- export -----------------------------------------------------------------

test('export writes CSV to a file, with formula protection, and says how many', async () => {
  const dir = await tmpDir();
  try {
    const out = join(dir, 'posts.csv');
    const h = harness({
      iterate: () => [post({ text: '=HYPERLINK("https://evil.example")' }), post({ id: 'hackernews:2' })],
    });
    assert.equal(await run(['export', '--format', 'csv', '--out', out, '--source', 'hackernews', '--db', ':memory:'], h.io), EXIT.OK);
    const text = await readFile(out, 'utf8');
    assert.ok(text.startsWith('"source","id"'));
    assert.ok(text.includes(`"'=HYPERLINK(""https://evil.example"")"`));
    assert.equal(text.split('\r\n').length, 4);
    assert.match(h.err(), /exported 2 posts to /);
    assert.equal(h.out(), '', 'nothing on stdout when a file is given');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('export defaults to JSON Lines on stdout', async () => {
  const h = harness();
  assert.equal(await run(['export', '--db', ':memory:'], h.io), EXIT.OK);
  assert.deepEqual(JSON.parse(h.out().trim()), post());
});

test('export rejects an unknown format with exit 2', async () => {
  const h = harness();
  assert.equal(await run(['export', '--format', 'xml', '--db', ':memory:'], h.io), EXIT.USAGE);
});

// ---- prune ------------------------------------------------------------------

test('prune --older-than 30d deletes before 30 days ago, from the clock of the run', async () => {
  const h = harness();
  assert.equal(await run(['prune', '--older-than', '30d', '--db', ':memory:'], h.io), EXIT.OK);
  assert.deepEqual(h.calls.store.find(([k]) => k === 'deleteOlderThan'), ['deleteOlderThan', '2026-11-24T10:00:00.000Z']);
  assert.match(h.out(), /deleted 4 posts created before 2026-11-24T10:00:00.000Z/);
});

test('prune accepts hours, weeks and an ISO date as the age', () => {
  const now = new Date('2026-12-24T10:00:00.000Z');
  assert.equal(cutoffFrom('12h', now), '2026-12-23T22:00:00.000Z');
  assert.equal(cutoffFrom('2w', now), '2026-12-10T10:00:00.000Z');
  assert.equal(cutoffFrom('2025-01-01', now), '2025-01-01T00:00:00.000Z');
  assert.throws(() => cutoffFrom('0d', now));
  assert.throws(() => cutoffFrom('30 days', now));
});

test('prune --author deletes by that author, optionally in one source', async () => {
  const h = harness();
  assert.equal(await run(['prune', '--author', 'Alice', '--source', 'mastodon', '--db', ':memory:'], h.io), EXIT.OK);
  assert.deepEqual(h.calls.store.find(([k]) => k === 'deleteByAuthor'), ['deleteByAuthor', 'Alice', 'mastodon']);
  assert.match(h.out(), /deleted 2 posts by Alice/);
});

for (const [name, args] of Object.entries({
  'neither option': [],
  'both options': ['--older-than', '1d', '--author', 'x'],
  'source with older-than': ['--older-than', '1d', '--source', 'feed'],
  'unknown source': ['--author', 'x', '--source', 'mail'],
  'bad age': ['--older-than', 'soon'],
  'empty author': ['--author', '   '],
})) {
  test(`prune rejects ${name} with exit 2 and deletes nothing`, async () => {
    const h = harness();
    assert.equal(await run(['prune', ...args, '--db', ':memory:'], h.io), EXIT.USAGE);
    assert.equal(h.calls.store.some(([k]) => k.startsWith('delete')), false);
  });
}

// ---- stats ------------------------------------------------------------------

test('stats prints the totals and the count per source', async () => {
  const h = harness();
  assert.equal(await run(['stats', '--db', ':memory:'], h.io), EXIT.OK);
  assert.match(h.out(), /posts {5}5/);
  assert.match(h.out(), /authors {3}2/);
  assert.match(h.out(), /newest {4}-/);
  assert.match(h.out(), /hackernews: 3/);
});

test('a store error is reported on stderr with exit 1, and the store is closed', async () => {
  const h = harness({ storeFails: true });
  assert.equal(await run(['stats', '--db', ':memory:'], h.io), EXIT.PARTIAL);
  assert.match(h.err(), /database is locked/);
  assert.deepEqual(h.calls.closed, ['store']);
});

// ---- serve and watch --------------------------------------------------------

test('serve listens on the port it is given and stops cleanly when the signal aborts', async () => {
  const h = harness();
  const controller = new AbortController();
  h.io.signal = controller.signal;
  const running = run(['serve', '--port', '0', '--db', ':memory:'], h.io);
  // wait for the listening line
  for (let i = 0; i < 200 && !h.out().includes('listening on'); i += 1) {
    await new Promise((r) => setTimeout(r, 10));
  }
  const match = /listening on http:\/\/127\.0\.0\.1:(\d+)/.exec(h.out());
  assert.ok(match, `listening line: ${h.out()}`);
  const response = await fetch(`http://127.0.0.1:${match[1]}/`);
  assert.equal(await response.text(), 'ok');
  controller.abort();
  assert.equal(await running, EXIT.OK);
  assert.deepEqual(h.calls.closed, ['store']);
});

test('serve refuses a bad port with exit 2', async () => {
  const h = harness();
  assert.equal(await run(['serve', '--port', '70000', '--db', ':memory:'], h.io), EXIT.USAGE);
});

test('serve on a non-loopback host warns on stderr', async () => {
  const h = harness();
  const controller = new AbortController();
  h.io.signal = controller.signal;
  const running = run(['serve', '--port', '0', '--host', '0.0.0.0', '--db', ':memory:'], h.io);
  for (let i = 0; i < 200 && !h.out().includes('listening on'); i += 1) {
    await new Promise((r) => setTimeout(r, 10));
  }
  controller.abort();
  assert.equal(await running, EXIT.OK);
  assert.match(h.err(), /warning: serving on 0\.0\.0\.0/);
});

test('watch runs a pass, stops when the signal aborts during it, and exits 0', async () => {
  const dir = await tmpDir();
  try {
    const file = await configFile(dir);
    const controller = new AbortController();
    const h = harness({
      sources: {
        hackernews: {
          type: 'hackernews',
          collect: async () => {
            controller.abort(); // as if SIGTERM arrived during the pass
            return [post()];
          },
        },
      },
    });
    h.io.signal = controller.signal;
    assert.equal(await run(['watch', '--config', file], h.io), EXIT.OK);
    assert.match(h.out(), /ok {4}hackernews:top/);
    assert.match(h.err(), /stopped/);
    assert.deepEqual(h.calls.closed.sort(), ['http', 'store']);
    assert.ok(h.calls.store.some(([k]) => k === 'open'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('collect --json prints the summary object and nothing else on stdout', async () => {
  const dir = await tmpDir();
  try {
    const file = await configFile(dir);
    const h = harness({
      sources: { hackernews: { type: 'hackernews', collect: async () => [post()] } },
    });
    assert.equal(await run(['collect', '--json', '--config', file], h.io), EXIT.OK);
    const summary = JSON.parse(h.out());
    assert.equal(summary.ok, true);
    assert.deepEqual(summary.sources, [{ name: 'hackernews:top', ok: true, fetched: 1, inserted: 1, updated: 0 }]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('stats --json prints the stats object', async () => {
  const h = harness();
  assert.equal(await run(['stats', '--json', '--db', ':memory:'], h.io), EXIT.OK);
  assert.equal(JSON.parse(h.out()).total, 5);
});

test('export does not apply --limit: every match is written', async () => {
  const h = harness({ iterate: () => [post(), post({ id: 'hackernews:2' }), post({ id: 'hackernews:3' })] });
  assert.equal(await run(['export', '--limit', '1', '--db', ':memory:'], h.io), EXIT.OK);
  const [, q] = h.calls.store.find(([k]) => k === 'iterate');
  assert.equal('limit' in q, false);
  assert.equal(h.out().trim().split('\n').length, 3);
});

test('export into a closed pipe (`export | head`) is not a failure', async () => {
  const h = harness();
  h.io.stdout = {
    write: () => { throw Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }); },
  };
  assert.equal(await run(['export', '--db', ':memory:'], h.io), EXIT.OK);
  assert.equal(h.err(), '');
});
