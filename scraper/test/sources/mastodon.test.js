import { test } from 'node:test';
import assert from 'node:assert/strict';
import { source, checkSpec, statusToPost } from '../../src/sources/mastodon.js';
import { ConfigError, HttpStatusError, ParseError } from '../../src/contracts.js';

const INSTANCE = 'https://social.example';

/** Invented status in the shape of the Mastodon API. */
function status(overrides = {}) {
  return {
    id: '1001',
    created_at: '2025-03-04T05:06:07.000Z',
    visibility: 'public',
    language: 'en',
    url: 'https://social.example/@alice/1001',
    uri: 'https://social.example/users/alice/statuses/1001',
    content: '<p>Hello <a href="https://example.org/a?x=1&amp;y=2" rel="nofollow">example</a></p><p>Second line<br>third</p>',
    reblog: null,
    favourites_count: 4,
    reblogs_count: 2,
    replies_count: 1,
    account: { acct: 'alice' },
    tags: [{ name: 'nodejs' }, { name: 'NodeJS' }],
    card: null,
    ...overrides,
  };
}

/**
 * A fake ctx.http that answers from a route table and records every call.
 * @param {Record<string, any>} routes  url -> JSON answer, or an Error to throw
 */
function fakeCtx(routes) {
  const calls = [];
  const logs = [];
  const http = {
    async get(url, options = {}) {
      calls.push({ url, options });
      const answer = routes[url];
      if (answer === undefined) throw new Error(`no route for ${url}`);
      if (answer instanceof Error) throw answer;
      const body = JSON.stringify(answer);
      return { status: 200, headers: {}, url, body, json: () => JSON.parse(body) };
    },
    close() {},
  };
  const controller = new AbortController();
  return {
    ctx: { http, signal: controller.signal, log: (m) => logs.push(m), now: () => new Date(0) },
    calls,
    logs,
  };
}

test('checkSpec accepts one hashtag or one account and applies the default limit', () => {
  assert.deepEqual(checkSpec({ type: 'mastodon', instance: INSTANCE, hashtag: '#NodeJS' }), {
    origin: 'https://social.example', host: 'social.example', hashtag: 'NodeJS', limit: 30,
  });
  assert.deepEqual(checkSpec({ type: 'mastodon', instance: 'http://127.0.0.1:8080', account: '@bob@other.example', limit: 5 }), {
    origin: 'http://127.0.0.1:8080', host: '127.0.0.1:8080', account: 'bob@other.example', limit: 5,
  });
});

test('checkSpec refuses bad specs with ConfigError', () => {
  const bad = [
    null,
    { type: 'mastodon', instance: INSTANCE },
    { type: 'mastodon', instance: INSTANCE, hashtag: 'a', account: 'b' },
    { type: 'mastodon', instance: 'ftp://social.example', hashtag: 'a' },
    { type: 'mastodon', instance: 'not a url', hashtag: 'a' },
    { type: 'mastodon', instance: 'https://user:pw@social.example', hashtag: 'a' },
    { type: 'mastodon', instance: 'https://social.example/some/path', hashtag: 'a' },
    { type: 'mastodon', instance: INSTANCE, hashtag: 'a b' },
    { type: 'mastodon', instance: INSTANCE, hashtag: 'a&b=1' },
    { type: 'mastodon', instance: INSTANCE, account: 'bob/../x' },
    { type: 'mastodon', instance: INSTANCE, hashtag: 'a', limit: 0 },
    { type: 'mastodon', instance: INSTANCE, hashtag: 'a', limit: 101 },
    { type: 'mastodon', instance: INSTANCE, hashtag: 'a', extra: true },
  ];
  for (const spec of bad) {
    assert.throws(() => checkSpec(spec), ConfigError, JSON.stringify(spec));
  }
});

test('hashtag timeline: requests the tag and maps statuses to posts', async () => {
  const { ctx, calls } = fakeCtx({
    'https://social.example/api/v1/timelines/tag/nodejs?limit=20': [status()],
  });
  const posts = await source.collect({ type: 'mastodon', instance: INSTANCE, hashtag: 'nodejs', limit: 20 }, ctx);

  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.signal, ctx.signal, 'the abort signal goes to every request');
  assert.equal(posts.length, 1);
  // blank lines between blocks are not part of the contract; compare the lines
  const { text, ...rest } = posts[0];
  assert.deepEqual(text.split('\n').filter(Boolean), ['Hello example', 'Second line', 'third']);
  assert.deepEqual(rest, {
    source: 'mastodon',
    id: 'social.example:1001',
    url: 'https://social.example/@alice/1001',
    author: 'alice',
    createdAt: '2025-03-04T05:06:07.000Z',
    lang: 'en',
    counts: { likes: 4, reposts: 2, replies: 1 },
    links: ['https://example.org/a?x=1&y=2'],
    tags: ['nodejs'],
  });
});

test('the id prefix is the configured host, not an address from the answer', async () => {
  const other = status({ url: 'https://elsewhere.example/@alice/1001' });
  const { ctx } = fakeCtx({ 'https://social.example/api/v1/timelines/tag/a?limit=30': [other] });
  const [post] = await source.collect({ type: 'mastodon', instance: INSTANCE, hashtag: 'a' }, ctx);
  assert.equal(post.id, 'social.example:1001');
  assert.equal(post.url, 'https://elsewhere.example/@alice/1001');
});

test('account: looks the account up, then reads its statuses without boosts', async () => {
  const { ctx, calls } = fakeCtx({
    'https://social.example/api/v1/accounts/lookup?acct=bob': { id: '77', acct: 'bob' },
    'https://social.example/api/v1/accounts/77/statuses?limit=10&exclude_reblogs=true': [
      status({ id: '2002', account: { acct: 'bob' } }),
    ],
  });
  const posts = await source.collect({ type: 'mastodon', instance: INSTANCE, account: 'bob', limit: 10 }, ctx);
  assert.deepEqual(calls.map((c) => c.url), [
    'https://social.example/api/v1/accounts/lookup?acct=bob',
    'https://social.example/api/v1/accounts/77/statuses?limit=10&exclude_reblogs=true',
  ]);
  assert.equal(posts[0].author, 'bob');
  assert.equal(posts[0].id, 'social.example:2002');
});

test('boosts, non-public statuses and broken items are skipped; the rest is kept', async () => {
  const { ctx, logs } = fakeCtx({
    'https://social.example/api/v1/timelines/tag/a?limit=30': [
      status({ id: '1' }),
      status({ id: '2', reblog: status({ id: '9' }) }),
      status({ id: '3', visibility: 'private' }),
      status({ id: '4', created_at: 'not a date' }),
      status({ id: '5', tags: [{ name: 'x'.repeat(200) }] }),
      null,
      status({ id: '6', language: '' }),
    ],
  });
  const posts = await source.collect({ type: 'mastodon', instance: INSTANCE, hashtag: 'a' }, ctx);
  // id 5 has one over-long tag name: the tag is dropped, the post is kept
  assert.deepEqual(posts.map((p) => p.id), ['social.example:1', 'social.example:5', 'social.example:6']);
  assert.deepEqual(posts[1].tags, []);
  assert.equal(posts[2].lang, null);
  // the private status is a normal skip (not logged); the broken date and the null item are logged
  assert.equal(logs.length, 2);
});

test('text is plain: script is dropped, entities decode once, no markup comes out', () => {
  const post = statusToPost(status({
    content: '<p>Hi <script>alert(1)</script><b>there</b> &amp;lt; &lt;img src=x&gt;</p>',
  }), 'social.example');
  // script content is dropped; "&amp;lt;" decodes once to "&lt;" (kept as text); "&lt;img" becomes a literal "<img" in text
  assert.equal(post.text, 'Hi there &lt; <img src=x>');
  assert.ok(!post.text.includes('alert'), 'script content is gone');
});

test('links keep only http(s): a javascript card url is dropped', () => {
  const post = statusToPost(status({
    content: '<a href="javascript:alert(1)">x</a> <a href="https://example.org/b">y</a>',
    card: { url: 'javascript:void(0)' },
  }), 'social.example');
  assert.deepEqual(post.links, ['https://example.org/b']);
});

test('a 401 or 403 from the server fails the source at once, with one request', async () => {
  const denied = new HttpStatusError(403, 'https://social.example/api/v1/timelines/tag/a?limit=30');
  const { ctx, calls } = fakeCtx({
    'https://social.example/api/v1/timelines/tag/a?limit=30': denied,
  });
  await assert.rejects(
    source.collect({ type: 'mastodon', instance: INSTANCE, hashtag: 'a' }, ctx),
    (error) => error === denied,
  );
  assert.equal(calls.length, 1, 'no second endpoint or host is tried');
});

test('an account lookup without an id is a ParseError', async () => {
  const { ctx } = fakeCtx({ 'https://social.example/api/v1/accounts/lookup?acct=bob': { acct: 'bob' } });
  await assert.rejects(
    source.collect({ type: 'mastodon', instance: INSTANCE, account: 'bob' }, ctx),
    ParseError,
  );
});

test('a statuses answer that is not a list is a ParseError', async () => {
  const { ctx } = fakeCtx({ 'https://social.example/api/v1/timelines/tag/a?limit=30': { error: 'nope' } });
  await assert.rejects(
    source.collect({ type: 'mastodon', instance: INSTANCE, hashtag: 'a' }, ctx),
    ParseError,
  );
});

test('every post passes validatePost (counts are integers, url is http)', async () => {
  const { ctx } = fakeCtx({
    'https://social.example/api/v1/timelines/tag/a?limit=30': [status({ favourites_count: -1 }), status({ id: '8' })],
  });
  const posts = await source.collect({ type: 'mastodon', instance: INSTANCE, hashtag: 'a' }, ctx);
  assert.deepEqual(posts.map((p) => p.id), ['social.example:8']);
});
