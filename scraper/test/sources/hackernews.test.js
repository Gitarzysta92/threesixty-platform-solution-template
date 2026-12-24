// Tests of the Hacker News source. A fake ctx.http answers from a table of
// canned responses; all data is invented. No network.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { source } from '../../src/sources/hackernews.js';
import { ConfigError, HttpStatusError, ParseError } from '../../src/contracts.js';

const FB = 'https://hacker-news.firebaseio.com/v0';
const ALGOLIA = 'https://hn.algolia.com/api/v1/search_by_date';

/**
 * Fake ctx.http. A route value is JSON (answered 200), a string (raw body),
 * or an Error (thrown, as the real client would).
 * @param {Record<string, unknown>} routes
 */
function fakeHttp(routes) {
  /** @type {string[]} */
  const calls = [];
  return {
    calls,
    http: {
      /** @param {string} url */
      async get(url) {
        calls.push(url);
        if (!Object.hasOwn(routes, url)) throw new HttpStatusError(404, url);
        const route = routes[url];
        if (route instanceof Error) throw route;
        const body = typeof route === 'string' ? route : JSON.stringify(route);
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          url,
          body,
          json() {
            try {
              return JSON.parse(body);
            } catch {
              throw new ParseError(`invalid JSON from ${url}`);
            }
          },
        };
      },
      close() {},
    },
  };
}

/** @param {unknown} routes @param {{signal?: AbortSignal}} [extra] */
function ctxFor(routes, extra = {}) {
  const fake = fakeHttp(/** @type {Record<string, unknown>} */ (routes));
  /** @type {string[]} */
  const logs = [];
  return {
    fake,
    logs,
    ctx: {
      http: fake.http,
      signal: extra.signal,
      log: (/** @type {string} */ message) => logs.push(message),
      now: () => new Date('2026-12-24T12:00:00.000Z'),
    },
  };
}

/** @param {number} id @param {Record<string, unknown>} [more] */
function story(id, more = {}) {
  return {
    id,
    type: 'story',
    by: 'quill_example',
    time: 1767225600 + id, // 2026-01-01T00:00:00Z + id seconds
    title: `Invented story ${id}`,
    url: `https://example.org/articles/${id}`,
    score: 40 + id % 7,
    descendants: 3,
    ...more,
  };
}

test('top stories: first `limit` ids, one item request each, mapped to posts', async () => {
  const { fake, ctx, logs } = ctxFor({
    [`${FB}/topstories.json`]: [101, 102, 103],
    [`${FB}/item/101.json`]: story(101, {
      text: '<p>Short <i>note</i> &amp; a <a href="https://example.net/x">link</a><br>second line</p>',
      url: undefined,
      score: 57,
      descendants: 12,
    }),
    [`${FB}/item/102.json`]: story(102),
  });
  const posts = await source.collect({ type: 'hackernews', mode: 'top', limit: 2 }, ctx);

  assert.deepEqual(fake.calls, [`${FB}/topstories.json`, `${FB}/item/101.json`, `${FB}/item/102.json`]);
  assert.deepEqual(logs, []);
  assert.equal(posts.length, 2);

  const [first, second] = posts;
  assert.equal(first.source, 'hackernews');
  assert.equal(first.id, '101');
  assert.equal(first.url, 'https://news.ycombinator.com/item?id=101');
  assert.equal(first.author, 'quill_example');
  assert.equal(first.createdAt, new Date((1767225600 + 101) * 1000).toISOString());
  assert.equal(first.lang, null);
  assert.deepEqual(first.counts, { likes: 57, reposts: 0, replies: 12 });
  assert.deepEqual(first.tags, []);
  assert.equal(first.text, 'Invented story 101\n\nShort note & a link\nsecond line');
  assert.deepEqual(first.links, ['https://example.net/x']);

  assert.deepEqual(second.links, ['https://example.org/articles/102']);
  assert.equal(second.text, 'Invented story 102');
});

test('the story link goes to links, the URL stays the HN item page', async () => {
  const { ctx } = ctxFor({
    [`${FB}/topstories.json`]: [201],
    [`${FB}/item/201.json`]: story(201, { url: 'https://example.org/a?b=1' }),
  });
  const [post] = await source.collect({ type: 'hackernews', mode: 'top', limit: 1 }, ctx);
  assert.equal(post.url, 'https://news.ycombinator.com/item?id=201');
  assert.deepEqual(post.links, ['https://example.org/a?b=1']);
});

test('a javascript: or other non-http story link is not kept', async () => {
  const { ctx } = ctxFor({
    [`${FB}/topstories.json`]: [202],
    [`${FB}/item/202.json`]: story(202, { url: 'javascript:alert(1)' }),
  });
  const [post] = await source.collect({ type: 'hackernews', mode: 'top', limit: 1 }, ctx);
  assert.deepEqual(post.links, []);
});

test('new and best use their own lists', async () => {
  const routes = {
    [`${FB}/newstories.json`]: [301],
    [`${FB}/beststories.json`]: [302],
    [`${FB}/item/301.json`]: story(301),
    [`${FB}/item/302.json`]: story(302),
  };
  const a = ctxFor(routes);
  await source.collect({ type: 'hackernews', mode: 'new', limit: 1 }, a.ctx);
  assert.equal(a.fake.calls[0], `${FB}/newstories.json`);
  const b = ctxFor(routes);
  await source.collect({ type: 'hackernews', mode: 'best', limit: 1 }, b.ctx);
  assert.equal(b.fake.calls[0], `${FB}/beststories.json`);
});

test('default limit is 20 item requests', async () => {
  const ids = Array.from({ length: 25 }, (_, i) => 1000 + i);
  const routes = { [`${FB}/topstories.json`]: ids };
  for (const id of ids) routes[`${FB}/item/${id}.json`] = story(id);
  const { fake, ctx } = ctxFor(routes);
  const posts = await source.collect({ type: 'hackernews', mode: 'top' }, ctx);
  assert.equal(posts.length, 20);
  assert.equal(fake.calls.length, 21);
});

test('deleted, dead, null, non-story and mismatched items are skipped and logged', async () => {
  const { ctx, logs } = ctxFor({
    [`${FB}/topstories.json`]: [401, 402, 403, 404, 405, 406, 407],
    [`${FB}/item/401.json`]: story(401, { deleted: true }),
    [`${FB}/item/402.json`]: story(402, { dead: true }),
    [`${FB}/item/403.json`]: null,
    [`${FB}/item/404.json`]: story(404, { type: 'comment' }),
    [`${FB}/item/405.json`]: story(999),
    [`${FB}/item/406.json`]: story(406, { time: undefined }),
    [`${FB}/item/407.json`]: story(407),
  });
  const posts = await source.collect({ type: 'hackernews', mode: 'top', limit: 7 }, ctx);
  assert.deepEqual(posts.map((p) => p.id), ['407']);
  assert.equal(logs.length, 6);
  assert.ok(logs.every((line) => line.startsWith('hackernews: ')));
});

test('an item answering 404 or with bad JSON is skipped; a 500 ends the source', async () => {
  const ok = ctxFor({
    [`${FB}/topstories.json`]: [501, 502, 503],
    [`${FB}/item/501.json`]: new HttpStatusError(404, `${FB}/item/501.json`),
    [`${FB}/item/502.json`]: '{not json',
    [`${FB}/item/503.json`]: story(503),
  });
  const posts = await source.collect({ type: 'hackernews', mode: 'top', limit: 3 }, ok.ctx);
  assert.deepEqual(posts.map((p) => p.id), ['503']);

  const failing = ctxFor({
    [`${FB}/topstories.json`]: [601, 602],
    [`${FB}/item/601.json`]: new HttpStatusError(500, `${FB}/item/601.json`),
    [`${FB}/item/602.json`]: story(602),
  });
  await assert.rejects(
    source.collect({ type: 'hackernews', mode: 'top', limit: 2 }, failing.ctx),
    (error) => error instanceof HttpStatusError && error.status === 500,
  );
  assert.equal(failing.fake.calls.length, 2, 'the source stops at the failing item');
});

test('a refusal (429) on the list ends the source, nothing else is tried', async () => {
  const { ctx, fake } = ctxFor({
    [`${FB}/topstories.json`]: new HttpStatusError(429, `${FB}/topstories.json`),
  });
  await assert.rejects(
    source.collect({ type: 'hackernews', mode: 'top', limit: 5 }, ctx),
    (error) => error instanceof HttpStatusError && error.code === 'rate_limited',
  );
  assert.deepEqual(fake.calls, [`${FB}/topstories.json`]);
});

test('a list that is not an array is a parse error; bad ids in it are ignored', async () => {
  const bad = ctxFor({ [`${FB}/topstories.json`]: { ids: [1] } });
  await assert.rejects(source.collect({ type: 'hackernews', mode: 'top' }, bad.ctx), ParseError);

  const mixed = ctxFor({
    [`${FB}/topstories.json`]: ['x', -4, 1.5, 701, null],
    [`${FB}/item/701.json`]: story(701),
  });
  const posts = await source.collect({ type: 'hackernews', mode: 'top', limit: 5 }, mixed.ctx);
  assert.deepEqual(posts.map((p) => p.id), ['701']);
  assert.equal(mixed.fake.calls.length, 2);
});

test('counts that are not non-negative integers become 0', async () => {
  const { ctx } = ctxFor({
    [`${FB}/topstories.json`]: [801],
    [`${FB}/item/801.json`]: story(801, { score: '12', descendants: -1 }),
  });
  const [post] = await source.collect({ type: 'hackernews', mode: 'top', limit: 1 }, ctx);
  assert.deepEqual(post.counts, { likes: 0, reposts: 0, replies: 0 });
});

test('search: one Algolia request, the query is encoded, hits mapped', async () => {
  const url = `${ALGOLIA}?tags=story&query=sqlite+fts&hitsPerPage=2`;
  const { fake, ctx, logs } = ctxFor({
    [url]: {
      hits: [
        {
          objectID: '9001',
          author: 'glyph_example',
          title: 'Invented search hit',
          url: 'https://example.org/sqlite',
          story_text: '<p>Body with <script>alert(1)</script>an entity &lt;b&gt; here</p>',
          created_at_i: 1767225600,
          points: 88,
          num_comments: 15,
        },
        { objectID: 'not-a-number', title: 'skipped', created_at_i: 1767225600 },
      ],
    },
  });
  const posts = await source.collect({ type: 'hackernews', mode: 'search', query: ' sqlite fts ', limit: 2 }, ctx);

  assert.deepEqual(fake.calls, [url]);
  assert.equal(logs.length, 1);
  assert.equal(posts.length, 1);
  const [post] = posts;
  assert.equal(post.id, '9001');
  assert.equal(post.url, 'https://news.ycombinator.com/item?id=9001');
  assert.equal(post.author, 'glyph_example');
  assert.equal(post.text, 'Invented search hit\n\nBody with an entity <b> here');
  assert.equal(post.createdAt, '2026-01-01T00:00:00.000Z');
  assert.deepEqual(post.counts, { likes: 88, reposts: 0, replies: 15 });
  assert.deepEqual(post.links, ['https://example.org/sqlite']);
});

test('search hit without a URL or a story text is still a post', async () => {
  const url = `${ALGOLIA}?tags=story&query=ask&hitsPerPage=1`;
  const { ctx } = ctxFor({
    [url]: { hits: [{ objectID: '9002', author: 'ask_example', title: 'Ask: invented', url: null,
      story_text: null, created_at_i: 1767225600, points: null, num_comments: null }] },
  });
  const [post] = await source.collect({ type: 'hackernews', mode: 'search', query: 'ask', limit: 1 }, ctx);
  assert.equal(post.text, 'Ask: invented');
  assert.deepEqual(post.links, []);
  assert.deepEqual(post.counts, { likes: 0, reposts: 0, replies: 0 });
});

test('search answer without hits is a parse error', async () => {
  const { ctx } = ctxFor({ [`${ALGOLIA}?tags=story&query=x&hitsPerPage=20`]: { nbHits: 0 } });
  await assert.rejects(
    source.collect({ type: 'hackernews', mode: 'search', query: 'x' }, ctx),
    ParseError,
  );
});

test('bad specs are a ConfigError and make no request', async () => {
  const bad = [
    null,
    [],
    { type: 'mastodon', mode: 'top' },
    { type: 'hackernews', mode: 'toString' },
    { type: 'hackernews', mode: 'constructor' },
    { type: 'hackernews', mode: 'top', limit: 0 },
    { type: 'hackernews', mode: 'top', limit: 101 },
    { type: 'hackernews', mode: 'top', limit: 2.5 },
    { type: 'hackernews', mode: 'top', query: 'sqlite' },
    { type: 'hackernews', mode: 'top', extra: true },
    { type: 'hackernews', mode: 'search' },
    { type: 'hackernews', mode: 'search', query: '   ' },
    { type: 'hackernews', mode: 'search', query: 'x'.repeat(201) },
  ];
  for (const spec of bad) {
    const { ctx, fake } = ctxFor({});
    await assert.rejects(source.collect(/** @type {any} */ (spec), ctx), ConfigError, JSON.stringify(spec));
    assert.deepEqual(fake.calls, [], JSON.stringify(spec));
  }
});

test('an aborted signal stops before the next item request', async () => {
  const controller = new AbortController();
  const { fake, ctx } = ctxFor(
    {
      [`${FB}/topstories.json`]: [1101, 1102],
      [`${FB}/item/1101.json`]: story(1101),
      [`${FB}/item/1102.json`]: story(1102),
    },
    { signal: controller.signal },
  );
  const realGet = ctx.http.get;
  ctx.http.get = async (url, options) => {
    const response = await realGet(url, options);
    if (url.endsWith('/item/1101.json')) controller.abort(new Error('stopped by test'));
    return response;
  };
  await assert.rejects(source.collect({ type: 'hackernews', mode: 'top', limit: 2 }, ctx), /aborted|stopped by test/);
  assert.deepEqual(fake.calls, [`${FB}/topstories.json`, `${FB}/item/1101.json`]);
});

test('only the two Hacker News hosts are asked', async () => {
  const url = `${ALGOLIA}?tags=story&query=hosts&hitsPerPage=1`;
  const { fake, ctx } = ctxFor({
    [`${FB}/topstories.json`]: [1201],
    [`${FB}/item/1201.json`]: story(1201),
    [url]: { hits: [] },
  });
  await source.collect({ type: 'hackernews', mode: 'top', limit: 1 }, ctx);
  await source.collect({ type: 'hackernews', mode: 'search', query: 'hosts', limit: 1 }, ctx);
  for (const call of fake.calls) {
    const { origin } = new URL(call);
    assert.ok(
      origin === 'https://hacker-news.firebaseio.com' || origin === 'https://hn.algolia.com',
      call,
    );
  }
});
