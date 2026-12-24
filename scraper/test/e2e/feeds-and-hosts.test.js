// End-to-end: what the collector refuses to reach, and what it does with hostile input.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startUpstream, hostMapFor } from './helpers/upstream.js';
import { runCli, workdir, writeConfig, configWith } from './helpers/cli.js';
import { blueskyFeed, rss } from './helpers/fixtures.js';

const FEED_CFG = [{ type: 'feed', url: 'https://blog.example/rss.xml' }];

/** Answers /feed/rss.xml with `answer`; other requests to the feed host get 404. */
function feedAnswer(up, answer) {
  up.on('/feed', ({ path }) => (path === '/rss.xml' ? answer : { status: 404 }));
}

async function collectOne(t, sources, { up, maxBytes } = {}) {
  const { dir } = await workdir(t);
  const cfg = await writeConfig(dir, configWith(sources, maxBytes ? { maxBytes } : {}));
  const res = await runCli(['collect', '--config', cfg], { cwd: dir, map: hostMapFor(up) });
  return { dir, res };
}

test('a same-host redirect is followed (positive control)', async (t) => {
  const up = await startUpstream();
  t.after(() => up.close());
  up.on('/feed', ({ path }) => (path === '/rss.xml'
    ? { status: 301, headers: { location: 'https://blog.example/feed/final.xml' }, body: '' }
    : { body: rss([{ title: 'Moved item', link: 'https://blog.example/m', guid: 'm1' }]), headers: { 'content-type': 'application/rss+xml' } }));
  const { res } = await collectOne(t, FEED_CFG, { up });
  assert.equal(res.code, 0, res.stderr);
  assert.equal(up.hits('/feed').length, 2);
});

test('a user-typed loopback feed URL is refused and nothing is sent to it', async (t) => {
  const up = await startUpstream();
  t.after(() => up.close());
  up.on('/feed', () => ({ body: rss([{ title: 'Should not be read', link: 'https://x.example/a', guid: 'a' }]) }));
  const { res } = await collectOne(t, [{ type: 'feed', url: `http://127.0.0.1:${up.port}/feed/rss.xml` }], { up });
  assert.equal(res.code, 3, res.stderr);
  assert.match(res.stderr, /blocked_address/);
  assert.equal(up.hits().length, 0);
});

test('a redirect to the cloud metadata address is refused, and the message names it', async (t) => {
  const up = await startUpstream();
  t.after(() => up.close());
  feedAnswer(up, { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data/' }, body: '' });
  const { res } = await collectOne(t, FEED_CFG, { up });
  assert.equal(res.code, 3, res.stderr);
  assert.match(res.stderr, /blocked_address/);
  assert.match(res.stderr, /169\.254\.169\.254/);
  assert.equal(up.hits().length, 1, 'only the first request was made');
});

test('a redirect to another mapped host is refused, and that host is not asked', async (t) => {
  const up = await startUpstream();
  t.after(() => up.close());
  up.on('/masto', () => ({ body: '[]' }));
  feedAnswer(up, { status: 302, headers: { location: 'https://social.example/api/v1/timelines/public' }, body: '' });
  const { res } = await collectOne(t, FEED_CFG, { up });
  assert.equal(res.code, 3, res.stderr);
  assert.match(res.stderr, /social\.example/);
  assert.equal(up.hits('/masto').length, 0);
});

test('an XML feed with a DOCTYPE is a failed source, not a crash', async (t) => {
  const up = await startUpstream();
  t.after(() => up.close());
  feedAnswer(up, {
    headers: { 'content-type': 'application/rss+xml' },
    body: '<?xml version="1.0"?><!DOCTYPE rss [<!ENTITY xxe SYSTEM "file:///etc/passwd">]>'
      + '<rss version="2.0"><channel><title>&xxe;</title></channel></rss>',
  });
  const { res } = await collectOne(t, FEED_CFG, { up });
  assert.equal(res.code, 3, res.stderr);
  assert.match(res.stderr, /parse/);
  assert.doesNotMatch(res.stderr, /passwd|root:|at .*\.js:\d+/, 'no file content and no stack trace');
});

test('a billion-laughs feed fails its source; a good source beside it is stored', async (t) => {
  const up = await startUpstream();
  t.after(() => up.close());
  up.on('/bsky', () => ({ body: JSON.stringify(blueskyFeed(2, 'bl')) }));
  const lol = '<!ENTITY lol "lol">'
    + '<!ENTITY lol1 "&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;">'
    + '<!ENTITY lol2 "&lol1;&lol1;&lol1;&lol1;&lol1;&lol1;&lol1;&lol1;&lol1;&lol1;">'
    + '<!ENTITY lol3 "&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;">';
  feedAnswer(up, { headers: { 'content-type': 'application/rss+xml' }, body: `<?xml version="1.0"?><!DOCTYPE rss [${lol}]><rss version="2.0"><channel><title>&lol3;</title></channel></rss>` });
  const { dir, res } = await collectOne(t, [
    { type: 'bluesky', actor: 'alice.example', limit: 2 },
    ...FEED_CFG,
  ], { up });
  assert.equal(res.code, 1, res.stderr);
  assert.match(res.stdout, /1 of 2 sources ok/);
  assert.match(res.stdout, /FAIL\s+feed/);
  assert.doesNotMatch(res.stderr, /at .*\.js:\d+/);
  const stored = await runCli(['stats', '--json'], { cwd: dir });
  assert.equal(JSON.parse(stored.stdout).bySource.bluesky, 2);
});

test('a body larger than maxBytes fails its source with size_limit', async (t) => {
  const up = await startUpstream();
  t.after(() => up.close());
  const big = 'x'.repeat(4000);
  feedAnswer(up, {
    headers: { 'content-type': 'application/rss+xml' },
    body: rss([{ title: 'Big', link: 'https://blog.example/big', guid: 'big', description: big }]),
  });
  const { res } = await collectOne(t, FEED_CFG, { up, maxBytes: 1024 });
  assert.equal(res.code, 3, res.stderr);
  assert.match(res.stderr, /size_limit/);
});

test('a config with the unknown key allowLocal is refused with exit 2', async (t) => {
  const up = await startUpstream();
  t.after(() => up.close());
  const { dir } = await workdir(t);
  const cfg = await writeConfig(dir, configWith(FEED_CFG, { allowLocal: true }));
  const res = await runCli(['collect', '--config', cfg], { cwd: dir, map: hostMapFor(up) });
  assert.equal(res.code, 2, res.stderr);
  assert.match(res.stderr, /allowLocal/);
  assert.equal(up.hits().length, 0, 'nothing was fetched');
});
