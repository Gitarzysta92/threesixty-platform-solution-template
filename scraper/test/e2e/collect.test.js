// End-to-end: the real CLI, `collect`, against fake upstreams on loopback.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startUpstream, hostMapFor } from './helpers/upstream.js';
import { runCli, workdir, writeConfig, configWith } from './helpers/cli.js';
import { blueskyFeed, mastodonStatus, hnItem, rss, atom } from './helpers/fixtures.js';

/** Answers for all four sources, the same on every run. */
function serveAllFour(up) {
  up.on('/bsky', () => ({ body: JSON.stringify(blueskyFeed(2, 'c')) }));
  up.on('/masto', ({ path }) => (path.startsWith('/api/v1/timelines/tag/nodejs')
    ? { body: JSON.stringify([mastodonStatus(501), mastodonStatus(502)]) }
    : { status: 404 }));
  up.on('/hn-fb', ({ path }) => {
    if (path === '/v0/topstories.json') return { body: JSON.stringify([701, 702]) };
    const m = /^\/v0\/item\/(\d+)\.json$/.exec(path);
    return m ? { body: JSON.stringify(hnItem(Number(m[1]))) } : { status: 404 };
  });
  up.on('/feed', () => ({
    headers: { 'content-type': 'application/atom+xml' },
    body: atom([{ id: 'e1', title: 'Invented entry one', link: 'https://blog.example/e1', summary: 'plain summary' }]),
  }));
}

const FOUR_SOURCES = [
  { type: 'bluesky', actor: 'alice.example', limit: 2 },
  { type: 'mastodon', instance: 'https://social.example', hashtag: 'nodejs', limit: 2 },
  { type: 'hackernews', mode: 'top', limit: 2 },
  { type: 'feed', url: 'https://blog.example/atom.xml' },
];

test('collect fetches all four sources; a second run inserts nothing', async (t) => {
  const up = await startUpstream();
  t.after(() => up.close());
  serveAllFour(up);
  const { dir } = await workdir(t);
  const cfg = await writeConfig(dir, configWith(FOUR_SOURCES));
  const map = hostMapFor(up);

  const first = await runCli(['collect', '--config', cfg, '--json'], { cwd: dir, map });
  assert.equal(first.code, 0, first.stderr);
  const summary1 = JSON.parse(first.stdout.trim());
  assert.equal(summary1.ok, true);
  assert.deepEqual(summary1.sources.map((s) => s.name.split(':')[0]), ['bluesky', 'mastodon', 'hackernews', 'feed']);
  assert.ok(summary1.sources.every((s) => s.ok && s.inserted > 0), JSON.stringify(summary1));

  const stats = JSON.parse((await runCli(['stats', '--json'], { cwd: dir })).stdout);
  assert.equal(stats.total, summary1.sources.reduce((n, s) => n + s.inserted, 0));
  assert.deepEqual(Object.keys(stats.bySource).sort(), ['bluesky', 'feed', 'hackernews', 'mastodon']);

  const second = await runCli(['collect', '--config', cfg, '--json'], { cwd: dir, map });
  assert.equal(second.code, 0, second.stderr);
  const summary2 = JSON.parse(second.stdout.trim());
  assert.ok(summary2.sources.every((s) => s.ok && s.inserted === 0), JSON.stringify(summary2));
  assert.equal(JSON.parse((await runCli(['stats', '--json'], { cwd: dir })).stdout).total, stats.total);
});

test('a 403 is answered by exactly one request to that host, with no fallback endpoint', async (t) => {
  const up = await startUpstream();
  t.after(() => up.close());
  serveAllFour(up);
  up.on('/bsky', () => ({ status: 403, body: '<html>forbidden</html>', headers: { 'content-type': 'text/html' } }));
  const { dir } = await workdir(t);
  const cfg = await writeConfig(dir, configWith(FOUR_SOURCES));

  const res = await runCli(['collect', '--config', cfg], { cwd: dir, map: hostMapFor(up) });
  assert.equal(res.code, 1, res.stderr);
  assert.match(res.stdout, /FAIL\s+bluesky/);
  assert.match(res.stderr, /bluesky:\S* http_403/);
  assert.equal(up.hits('/bsky').length, 1, 'exactly one request to the Bluesky host');
  // The other three were still stored.
  const stats = JSON.parse((await runCli(['stats', '--json'], { cwd: dir })).stdout);
  assert.equal(stats.bySource.bluesky ?? 0, 0);
  assert.ok((stats.bySource.mastodon ?? 0) > 0 && (stats.bySource.hackernews ?? 0) > 0 && (stats.bySource.feed ?? 0) > 0);
});

// The other three sources keep working in the same run.
for (const [name, respond, expectCode] of [
  ['500', () => ({ status: 500, body: 'oops' }), 'http_500'],
  ['403', () => ({ status: 403, body: 'no' }), 'http_403'],
  ['429 with a huge Retry-After', () => ({ status: 429, headers: { 'retry-after': '3600' }, body: '' }), 'rate_limited'],
]) {
  test(`one source answering ${name} gives exit 1, a summary line, and the other sources stored`, async (t) => {
    const up = await startUpstream();
    t.after(() => up.close());
    serveAllFour(up);
    up.on('/bsky', respond);
    const { dir } = await workdir(t);
    const cfg = await writeConfig(dir, configWith(FOUR_SOURCES));

    const res = await runCli(['collect', '--config', cfg], { cwd: dir, map: hostMapFor(up) });
    assert.equal(res.code, 1, res.stderr);
    assert.match(res.stdout, /FAIL\s+bluesky/);
    assert.match(res.stdout, /3 of 4 sources ok/);
    assert.match(res.stderr, new RegExp(`bluesky:\\S* ${expectCode}`));
    const stats = JSON.parse((await runCli(['stats', '--json'], { cwd: dir })).stdout);
    assert.equal(stats.bySource.bluesky ?? 0, 0);
    assert.ok(stats.bySource.mastodon > 0 && stats.bySource.hackernews > 0 && stats.bySource.feed > 0, JSON.stringify(stats));
    if (expectCode === 'rate_limited') {
      assert.equal(up.hits('/bsky').length, 1, 'a wait longer than the limit fails at once: one request');
    }
  });
}

test('every source failing gives exit 3', async (t) => {
  const up = await startUpstream();
  t.after(() => up.close());
  for (const prefix of ['/bsky', '/masto', '/hn-fb', '/feed']) up.on(prefix, () => ({ status: 500, body: 'oops' }));
  const { dir } = await workdir(t);
  const cfg = await writeConfig(dir, configWith(FOUR_SOURCES));
  const res = await runCli(['collect', '--config', cfg], { cwd: dir, map: hostMapFor(up) });
  assert.equal(res.code, 3, res.stderr);
  assert.match(res.stdout, /0 of 4 sources ok/);
  assert.equal(res.stdout.match(/FAIL/g).length, 4);
});

test('429 with Retry-After: 1 is honoured, then the retry succeeds', async (t) => {
  const up = await startUpstream();
  t.after(() => up.close());
  serveAllFour(up);
  up.on('/bsky', ({ n }) => (n === 1
    ? { status: 429, headers: { 'retry-after': '1' }, body: '' }
    : { body: JSON.stringify(blueskyFeed(2, 'r')) }));
  const { dir } = await workdir(t);
  const cfg = await writeConfig(dir, configWith([{ type: 'bluesky', actor: 'alice.example', limit: 2 }]));

  const res = await runCli(['collect', '--config', cfg, '--json'], { cwd: dir, map: hostMapFor(up) });
  assert.equal(res.code, 0, res.stderr);
  const [first, second] = up.hits('/bsky');
  assert.equal(up.hits('/bsky').length, 2);
  assert.ok(second.start - first.end >= 950, `retry came ${second.start - first.end} ms after the 429`);
  assert.equal(JSON.parse(res.stdout.trim()).sources[0].inserted, 2);
});

test('one request at a time per host, and a pause of at least minIntervalMs between them', async (t) => {
  const up = await startUpstream();
  t.after(() => up.close());
  const MIN = 50;
  up.on('/hn-fb', ({ path }) => {
    if (path === '/v0/topstories.json') return { body: JSON.stringify([801, 802, 803, 804, 805]), delayMs: 20 };
    const m = /^\/v0\/item\/(\d+)\.json$/.exec(path);
    return { body: JSON.stringify(hnItem(Number(m[1]))), delayMs: 30 };
  });
  up.on('/bsky', ({ path }) => ({ body: JSON.stringify(blueskyFeed(1, path.includes('alice') ? 'a' : 'z')), delayMs: 80 }));
  const { dir } = await workdir(t);
  // Two Bluesky sources share one host; one Hacker News source makes six requests to its host.
  const cfg = await writeConfig(dir, configWith([
    { type: 'hackernews', mode: 'top', limit: 5 },
    { type: 'bluesky', actor: 'alice.example', limit: 1 },
    { type: 'bluesky', actor: 'zed.example', limit: 1 },
  ], { minIntervalMs: MIN }));

  const res = await runCli(['collect', '--config', cfg], { cwd: dir, map: hostMapFor(up) });
  assert.equal(res.code, 0, res.stderr);
  assert.equal(up.maxInFlight('/hn-fb'), 1);
  assert.equal(up.maxInFlight('/bsky'), 1);
  for (const prefix of ['/hn-fb', '/bsky']) {
    const hits = up.hits(prefix);
    for (let i = 1; i < hits.length; i += 1) {
      const gap = hits[i].start - hits[i - 1].end;
      // 10 ms of slack: the client's clock runs from the end of its read, the server's from the last write.
      assert.ok(gap >= MIN - 10, `${prefix}: pause ${gap.toFixed(1)} ms before request ${i + 1}`);
    }
  }
});
