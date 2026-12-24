// Tests of the Bluesky source. Fake ctx.http only; all accounts and posts are invented.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { source } from '../../src/sources/bluesky.js';
import { ConfigError, ParseError, HttpStatusError } from '../../src/contracts.js';

const POST_KEYS = ['source', 'id', 'url', 'author', 'text', 'createdAt', 'lang', 'counts', 'links', 'tags'];
const DID = 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa';

/** A feed item in the shape of app.bsky.feed.getAuthorFeed, with overrides. */
function item(overrides = {}, rkey = '3kexample1') {
  const post = {
    uri: `at://${DID}/app.bsky.feed.post/${rkey}`,
    author: { did: DID, handle: 'alice.example', displayName: 'Alice Example', avatar: 'https://cdn.example/a.jpg' },
    record: {
      $type: 'app.bsky.feed.post',
      createdAt: '2025-03-04T05:06:07.890Z',
      langs: ['en'],
      text: 'Hello from the test garden #Tea',
      facets: [
        { index: { byteStart: 0, byteEnd: 5 }, features: [{ $type: 'app.bsky.richtext.facet#link', uri: 'https://example.org/a' }] },
        { index: { byteStart: 6, byteEnd: 10 }, features: [{ $type: 'app.bsky.richtext.facet#tag', tag: 'Tea' }] },
      ],
    },
    likeCount: 4,
    repostCount: 2,
    replyCount: 1,
  };
  return { post, ...overrides };
}

/**
 * Fake ctx.http that answers every get with the given JSON value.
 * @param {unknown} json
 */
function fakeHttp(json, { fail } = {}) {
  const calls = [];
  return {
    calls,
    http: {
      async get(url, options) {
        calls.push({ url, options });
        if (fail) throw fail;
        const body = JSON.stringify(json);
        return { status: 200, headers: {}, url, body, json: () => JSON.parse(body) };
      },
      close() {},
    },
  };
}

function ctxWith(http, logs = []) {
  return { http, log: (m) => logs.push(m), now: () => new Date('2025-06-01T00:00:00Z') };
}

test('maps own posts to the Post record', async () => {
  const { http } = fakeHttp({ feed: [item()] });
  const [post] = await source.collect({ type: 'bluesky', actor: 'alice.example' }, ctxWith(http));
  assert.deepEqual(Object.keys(post).sort(), [...POST_KEYS].sort());
  assert.equal(post.source, 'bluesky');
  assert.equal(post.id, `at://${DID}/app.bsky.feed.post/3kexample1`);
  assert.equal(post.url, 'https://bsky.app/profile/alice.example/post/3kexample1');
  assert.equal(post.author, 'alice.example');
  assert.equal(post.text, 'Hello from the test garden #Tea');
  assert.equal(post.createdAt, '2025-03-04T05:06:07.890Z');
  assert.equal(post.lang, 'en');
  assert.deepEqual(post.counts, { likes: 4, reposts: 2, replies: 1 });
  assert.deepEqual(post.links, ['https://example.org/a']);
  assert.deepEqual(post.tags, ['tea']);
});

test('stores no profile data: no DID, display name or avatar', async () => {
  const { http } = fakeHttp({ feed: [item()] });
  const [post] = await source.collect({ type: 'bluesky', actor: 'alice.example' }, ctxWith(http));
  const { id, ...rest } = post;
  const dump = JSON.stringify(rest);
  assert.ok(!dump.includes('Alice Example'));
  assert.ok(!dump.includes('cdn.example'));
  assert.ok(!dump.includes(DID));
  // The id is the at:// URI, which carries the account DID by contract.
  assert.ok(id.startsWith(`at://${DID}/`));
});

test('requests only getAuthorFeed on the public AppView, with actor, limit and the signal', async () => {
  const { http, calls } = fakeHttp({ feed: [] });
  const controller = new AbortController();
  await source.collect({ type: 'bluesky', actor: 'alice.example', limit: 50 }, { ...ctxWith(http), signal: controller.signal });
  assert.equal(calls.length, 1);
  const url = new URL(calls[0].url);
  assert.equal(url.origin, 'https://public.api.bsky.app');
  assert.equal(url.pathname, '/xrpc/app.bsky.feed.getAuthorFeed');
  assert.equal(url.searchParams.get('actor'), 'alice.example');
  assert.equal(url.searchParams.get('limit'), '50');
  assert.equal(calls[0].options.signal, controller.signal);
});

test('default limit is 30', async () => {
  const { http, calls } = fakeHttp({ feed: [] });
  await source.collect({ type: 'bluesky', actor: 'alice.example' }, ctxWith(http));
  assert.equal(new URL(calls[0].url).searchParams.get('limit'), '30');
});

test('a DID is accepted as actor and the author is still the handle from the answer', async () => {
  const { http, calls } = fakeHttp({ feed: [item()] });
  const [post] = await source.collect({ type: 'bluesky', actor: DID }, ctxWith(http));
  assert.equal(new URL(calls[0].url).searchParams.get('actor'), DID);
  assert.equal(post.author, 'alice.example');
});

test('reposts by others are skipped, pinned posts are kept', async () => {
  const repost = { ...item(), reason: { $type: 'app.bsky.feed.defs#reasonRepost', by: { handle: 'bob.example' } } };
  const pinned = { ...item({}, '3kpinned1'), reason: { $type: 'app.bsky.feed.defs#reasonPin' } };
  const { http } = fakeHttp({ feed: [repost, pinned] });
  const posts = await source.collect({ type: 'bluesky', actor: 'alice.example' }, ctxWith(http));
  assert.equal(posts.length, 1);
  assert.match(posts[0].id, /3kpinned1$/);
});

test('an item without a date, or with a bad handle, is skipped and logged; the rest is kept', async () => {
  const noDate = item({}, '3knodate1');
  delete noDate.post.record.createdAt;
  const badHandle = item({}, '3kbadhandle');
  badHandle.post.author.handle = 'not a handle';
  const notAPost = { post: { uri: 'at://did:plc:x/app.bsky.graph.follow/1', author: { handle: 'alice.example' } } };
  const { http } = fakeHttp({ feed: [noDate, badHandle, notAPost, item({}, '3kgood1')] });
  const logs = [];
  const posts = await source.collect({ type: 'bluesky', actor: 'alice.example' }, ctxWith(http, logs));
  assert.equal(posts.length, 1);
  assert.match(posts[0].id, /3kgood1$/);
  assert.equal(logs.length, 3);
});

test('no date is never replaced by the current time', async () => {
  const noDate = item({}, '3knodate2');
  delete noDate.post.record.createdAt;
  const { http } = fakeHttp({ feed: [noDate] });
  const posts = await source.collect({ type: 'bluesky', actor: 'alice.example' }, ctxWith(http, []));
  assert.deepEqual(posts, []);
});

test('links come from link facets and the external embed; only http(s), no duplicates', async () => {
  const withEmbed = item({}, '3kembed1');
  withEmbed.post.embed = {
    $type: 'app.bsky.embed.external#view',
    external: { uri: 'https://example.net/page', title: 'Page', description: '' },
  };
  withEmbed.post.record.facets.push({
    index: { byteStart: 20, byteEnd: 30 },
    features: [
      { $type: 'app.bsky.richtext.facet#link', uri: 'https://example.org/a' },
      { $type: 'app.bsky.richtext.facet#link', uri: 'javascript:alert(1)' },
    ],
  });
  const { http } = fakeHttp({ feed: [withEmbed] });
  const [post] = await source.collect({ type: 'bluesky', actor: 'alice.example' }, ctxWith(http));
  assert.deepEqual(post.links, ['https://example.org/a', 'https://example.net/page']);
});

test('tags come from facets and record tags, lower case, no duplicates', async () => {
  const tagged = item({}, '3ktags1');
  tagged.post.record.tags = ['Garden', 'tea'];
  const { http } = fakeHttp({ feed: [tagged] });
  const [post] = await source.collect({ type: 'bluesky', actor: 'alice.example' }, ctxWith(http));
  assert.deepEqual(post.tags, ['tea', 'garden']);
});

test('missing language, text and counts get safe values', async () => {
  const bare = item({}, '3kbare1');
  delete bare.post.record.langs;
  delete bare.post.record.text;
  delete bare.post.likeCount;
  delete bare.post.repostCount;
  bare.post.replyCount = -3;
  const { http } = fakeHttp({ feed: [bare] });
  const [post] = await source.collect({ type: 'bluesky', actor: 'alice.example' }, ctxWith(http));
  assert.equal(post.lang, null);
  assert.equal(post.text, '');
  assert.deepEqual(post.counts, { likes: 0, reposts: 0, replies: 0 });
});

test('an answer without a feed array is a ParseError', async () => {
  const { http } = fakeHttp({ error: 'Something' });
  await assert.rejects(source.collect({ type: 'bluesky', actor: 'alice.example' }, ctxWith(http)), ParseError);
});

test('an HTTP error is thrown and there is exactly one request, no fallback', async () => {
  const { http, calls } = fakeHttp(null, { fail: new HttpStatusError(403, 'https://public.api.bsky.app/x') });
  await assert.rejects(
    source.collect({ type: 'bluesky', actor: 'alice.example' }, ctxWith(http)),
    (err) => err instanceof HttpStatusError && err.status === 403,
  );
  assert.equal(calls.length, 1);
});

test('bad specs are a ConfigError before any request', async () => {
  const bad = [
    null,
    { type: 'bluesky' },
    { type: 'bluesky', actor: 42 },
    { type: 'bluesky', actor: 'not a handle' },
    { type: 'bluesky', actor: 'alice.example', limit: 0 },
    { type: 'bluesky', actor: 'alice.example', limit: 101 },
    { type: 'bluesky', actor: 'alice.example', limit: 2.5 },
    { type: 'bluesky', actor: 'alice.example', query: 'tea' },
    { type: 'bluesky', actor: 'https://bsky.app/profile/alice.example' },
  ];
  for (const spec of bad) {
    const { http, calls } = fakeHttp({ feed: [] });
    await assert.rejects(source.collect(spec, ctxWith(http)), ConfigError, JSON.stringify(spec));
    assert.equal(calls.length, 0);
  }
});

test('a leading @ on the handle is accepted', async () => {
  const { http, calls } = fakeHttp({ feed: [] });
  await source.collect({ type: 'bluesky', actor: '@alice.example' }, ctxWith(http));
  assert.equal(new URL(calls[0].url).searchParams.get('actor'), 'alice.example');
});

test('more items than limit are cut to limit', async () => {
  const feed = [item({}, '3kc1'), item({}, '3kc2'), item({}, '3kc3')];
  const { http } = fakeHttp({ feed });
  const posts = await source.collect({ type: 'bluesky', actor: 'alice.example', limit: 2 }, ctxWith(http));
  assert.equal(posts.length, 2);
});
