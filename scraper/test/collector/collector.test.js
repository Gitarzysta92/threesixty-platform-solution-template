import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  runCollect, watchLoop, sourceLabel, exitCodeFor, abortableSleep,
} from '../../src/collector/index.js';
import { parseConfig } from '../../src/config/index.js';
import { HttpStatusError, EXIT } from '../../src/contracts.js';

const post = (source, id) => ({
  source, id, url: `https://example.org/${id}`, author: '', text: 'x',
  createdAt: '2025-01-02T03:04:05.000Z', lang: null,
  counts: { likes: 0, reposts: 0, replies: 0 }, links: [], tags: [],
});

/** A store that records calls. `upsertPosts` reports every post as inserted. */
function fakeStore({ failOn } = {}) {
  const calls = [];
  return {
    calls,
    upsertPosts(posts) {
      calls.push(['upsert', posts.map((p) => `${p.source}:${p.id}`)]);
      if (failOn && posts.some((p) => p.id === failOn)) throw new Error('disk full');
      return { inserted: posts.length, updated: 0 };
    },
  };
}

/** A source that returns the given posts, or throws. Records each call in `log`. */
function fakeSource(type, behaviour, log) {
  return {
    type,
    async collect(spec, ctx) {
      log.push(`${type}:start`);
      if (behaviour instanceof Error) throw behaviour;
      if (typeof behaviour === 'function') return behaviour(spec, ctx);
      return behaviour;
    },
  };
}

const config = (sources) => parseConfig({ sources });
const clock = () => new Date('2026-12-24T10:00:00.000Z');

test('sourceLabel names each kind of source', () => {
  assert.equal(sourceLabel({ type: 'bluesky', actor: 'alice.example' }), 'bluesky:alice.example');
  assert.equal(sourceLabel({ type: 'mastodon', instance: 'https://social.example', hashtag: 'nodejs' }), 'mastodon:social.example#nodejs');
  assert.equal(sourceLabel({ type: 'mastodon', instance: 'https://social.example/', account: 'bob' }), 'mastodon:social.example@bob');
  assert.equal(sourceLabel({ type: 'hackernews', mode: 'top' }), 'hackernews:top');
  assert.equal(sourceLabel({ type: 'hackernews', mode: 'search', query: 'sqlite' }), 'hackernews:search:sqlite');
  assert.equal(sourceLabel({ type: 'feed', url: 'https://blog.example/atom.xml' }), 'feed:https://blog.example/atom.xml');
});

test('every source runs, posts are stored per source, the summary lists them in order', async () => {
  const log = [];
  const store = fakeStore();
  const sources = {
    hackernews: fakeSource('hackernews', [post('hackernews', '1'), post('hackernews', '2')], log),
    feed: fakeSource('feed', [post('feed', 'a')], log),
  };
  const summary = await runCollect({
    config: config([
      { type: 'hackernews', mode: 'top', limit: 2 },
      { type: 'feed', url: 'https://blog.example/atom.xml' },
    ]),
    store, http: {}, sources, now: clock,
  });
  assert.equal(summary.ok, true);
  assert.equal(summary.aborted, false);
  assert.equal(summary.startedAt, '2026-12-24T10:00:00.000Z');
  assert.deepEqual(summary.sources, [
    { name: 'hackernews:top', ok: true, fetched: 2, inserted: 2, updated: 0 },
    { name: 'feed:https://blog.example/atom.xml', ok: true, fetched: 1, inserted: 1, updated: 0 },
  ]);
  assert.deepEqual(store.calls, [
    ['upsert', ['hackernews:1', 'hackernews:2']],
    ['upsert', ['feed:a']],
  ]);
  assert.equal(exitCodeFor(summary), EXIT.OK);
});

test('a failing source does not stop the others, and the summary says what failed', async () => {
  const log = [];
  const sources = {
    bluesky: fakeSource('bluesky', new HttpStatusError(403, 'https://public.api.bsky.app/x'), log),
    hackernews: fakeSource('hackernews', [post('hackernews', '1')], log),
  };
  const summary = await runCollect({
    config: config([
      { type: 'bluesky', actor: 'alice.example' },
      { type: 'hackernews', mode: 'new' },
    ]),
    store: fakeStore(), http: {}, sources, now: clock,
  });
  assert.equal(summary.ok, false);
  assert.equal(summary.sources[0].ok, false);
  assert.equal(summary.sources[0].error, 'http_403: HTTP 403 from https://public.api.bsky.app/x');
  assert.equal(summary.sources[1].ok, true);
  assert.deepEqual(log, ['bluesky:start', 'hackernews:start']);
  assert.equal(exitCodeFor(summary), EXIT.PARTIAL);
});

test('all sources failing gives the all-failed exit code', async () => {
  const sources = {
    feed: fakeSource('feed', new Error('boom'), []),
    hackernews: fakeSource('hackernews', new HttpStatusError(429, 'https://hn.example', { retryAfterMs: 1 }), []),
  };
  const summary = await runCollect({
    config: config([{ type: 'feed', url: 'https://a.example/f' }, { type: 'hackernews', mode: 'best' }]),
    store: fakeStore(), http: {}, sources, now: clock,
  });
  assert.equal(summary.ok, false);
  assert.equal(summary.sources[0].error, 'error: boom');
  assert.equal(summary.sources[1].error.startsWith('rate_limited:'), true);
  assert.equal(exitCodeFor(summary), EXIT.ALL_FAILED);
});

test('a source with no implementation is reported, not thrown', async () => {
  const summary = await runCollect({
    config: config([{ type: 'feed', url: 'https://a.example/f' }]),
    store: fakeStore(), http: {}, sources: {}, now: clock,
  });
  assert.equal(summary.sources[0].ok, false);
  assert.match(summary.sources[0].error, /^config: no source for type feed/);
});

test('a store failure is a failed source; the next source still runs', async () => {
  const log = [];
  const sources = {
    feed: fakeSource('feed', [post('feed', 'bad')], log),
    hackernews: fakeSource('hackernews', [post('hackernews', 'ok')], log),
  };
  const store = fakeStore({ failOn: 'bad' });
  const summary = await runCollect({
    config: config([{ type: 'feed', url: 'https://a.example/f' }, { type: 'hackernews', mode: 'top' }]),
    store, http: {}, sources, now: clock,
  });
  assert.equal(summary.sources[0].ok, false);
  assert.equal(summary.sources[0].error, 'error: disk full');
  assert.equal(summary.sources[1].ok, true);
});

test('a source that returns something other than a list is a failure', async () => {
  const sources = { feed: fakeSource('feed', () => 'not a list', []) };
  const summary = await runCollect({
    config: config([{ type: 'feed', url: 'https://a.example/f' }]),
    store: fakeStore(), http: {}, sources, now: clock,
  });
  assert.match(summary.sources[0].error, /^parse: /);
});

test('the source gets the spec, the shared http client, the signal, and a log line with its name', async () => {
  const seen = [];
  const http = { get() {}, close() {} };
  const controller = new AbortController();
  const sources = {
    feed: fakeSource('feed', (spec, ctx) => {
      seen.push({ spec, http: ctx.http, signal: ctx.signal, now: ctx.now() });
      ctx.log('item skipped');
      return [];
    }, []),
  };
  const lines = [];
  await runCollect({
    config: config([{ type: 'feed', url: 'https://a.example/f', limit: 5 }]),
    store: fakeStore(), http, sources, now: clock, signal: controller.signal,
    log: (m) => lines.push(m),
  });
  assert.equal(seen[0].http, http);
  assert.equal(seen[0].signal, controller.signal);
  assert.equal(seen[0].spec.limit, 5);
  assert.equal(seen[0].now.toISOString(), '2026-12-24T10:00:00.000Z');
  assert.deepEqual(lines, ['feed:https://a.example/f: item skipped']);
});

test('a signal that is already aborted runs nothing', async () => {
  const log = [];
  const controller = new AbortController();
  controller.abort();
  const summary = await runCollect({
    config: config([{ type: 'feed', url: 'https://a.example/f' }]),
    store: fakeStore(), http: {}, sources: { feed: fakeSource('feed', [], log) }, now: clock,
    signal: controller.signal,
  });
  assert.deepEqual(log, []);
  assert.equal(summary.aborted, true);
  assert.equal(summary.ok, false);
  assert.equal(exitCodeFor(summary), EXIT.PARTIAL);
});

test('an abort during a source stops the run; the source is reported as aborted', async () => {
  const log = [];
  const controller = new AbortController();
  const sources = {
    feed: fakeSource('feed', async () => {
      controller.abort();
      const e = new Error('stopped');
      e.name = 'AbortError';
      throw e;
    }, log),
    hackernews: fakeSource('hackernews', [post('hackernews', '1')], log),
  };
  const store = fakeStore();
  const summary = await runCollect({
    config: config([{ type: 'feed', url: 'https://a.example/f' }, { type: 'hackernews', mode: 'top' }]),
    store, http: {}, sources, now: clock, signal: controller.signal,
  });
  assert.equal(summary.aborted, true);
  assert.equal(summary.sources.length, 1);
  assert.equal(summary.sources[0].error, 'aborted: stopped by signal');
  assert.deepEqual(log, ['feed:start']);
  assert.deepEqual(store.calls, []);
});

test('watchLoop runs passes until the signal aborts, sleeping the interval between them', async () => {
  const controller = new AbortController();
  const sleeps = [];
  const summaries = [];
  const sources = {
    feed: fakeSource('feed', [post('feed', 'a')], []),
  };
  const passes = await watchLoop({
    config: parseConfig({ intervalSeconds: 60, sources: [{ type: 'feed', url: 'https://a.example/f' }] }),
    store: fakeStore(), http: {}, sources, now: clock,
    signal: controller.signal,
    sleep: async (ms, signal) => {
      sleeps.push(ms);
      if (sleeps.length === 3) controller.abort();
    },
    onSummary: (s) => summaries.push(s.ok),
  });
  assert.equal(passes, 3);
  assert.deepEqual(sleeps, [60000, 60000, 60000]);
  assert.deepEqual(summaries, [true, true, true]);
});

test('watchLoop keeps going after a failed pass', async () => {
  const controller = new AbortController();
  let calls = 0;
  const sources = {
    feed: fakeSource('feed', () => {
      calls += 1;
      if (calls === 1) throw new Error('first pass fails');
      return [];
    }, []),
  };
  let sleeps = 0;
  const passes = await watchLoop({
    config: parseConfig({ sources: [{ type: 'feed', url: 'https://a.example/f' }] }),
    store: fakeStore(), http: {}, sources, now: clock, signal: controller.signal,
    sleep: async () => {
      sleeps += 1;
      if (sleeps === 2) controller.abort();
    },
  });
  assert.equal(passes, 2, 'the second pass ran after the failed first one');
  assert.equal(calls, 2);
});

test('watchLoop does not start a pass when the signal is already aborted', async () => {
  const controller = new AbortController();
  controller.abort();
  const passes = await watchLoop({
    config: parseConfig({ sources: [{ type: 'feed', url: 'https://a.example/f' }] }),
    store: fakeStore(), http: {}, sources: {}, now: clock, signal: controller.signal,
  });
  assert.equal(passes, 0);
});

test('abortableSleep resolves at once when the signal aborts', async () => {
  const controller = new AbortController();
  const started = Date.now();
  const waiting = abortableSleep(60_000, controller.signal);
  controller.abort();
  await waiting;
  assert.ok(Date.now() - started < 5000);
});

test('abortableSleep resolves after the time when nothing aborts', async () => {
  const started = Date.now();
  await abortableSleep(20, undefined);
  assert.ok(Date.now() - started >= 15);
});
