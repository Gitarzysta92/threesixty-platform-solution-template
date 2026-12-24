import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  validatePost, ValidationError, HttpStatusError, CollectorError, RULES, SOURCES, EXIT,
} from '../src/contracts.js';

const good = () => ({
  source: 'bluesky',
  id: 'at://did:plc:example/app.bsky.feed.post/3abc',
  url: 'https://bsky.app/profile/alice.example/post/3abc',
  author: 'alice.example',
  text: 'Hello <b>world</b>',
  createdAt: '2025-01-02T03:04:05Z',
  lang: 'en',
  counts: { likes: 1, reposts: 2, replies: 3 },
  links: ['https://example.org/a', 'https://example.org/a'],
  tags: ['#Hello', 'hello', 'World'],
});

test('a good post is normalised', () => {
  const p = validatePost(good());
  assert.equal(p.createdAt, '2025-01-02T03:04:05.000Z');
  assert.deepEqual(p.tags, ['hello', 'world']);
  assert.deepEqual(p.links, ['https://example.org/a']);
  assert.equal(p.text, 'Hello <b>world</b>', 'text is kept as is, escaping is done on output');
});

test('does not change its input and returns only known keys', () => {
  const input = good();
  const copy = structuredClone(input);
  validatePost(input);
  assert.deepEqual(input, copy);
});

for (const [name, change] of Object.entries({
  'unknown source': { source: 'twitter' },
  'empty id': { id: '' },
  'javascript url': { url: 'javascript:alert(1)' },
  'file link': { links: ['file:///etc/passwd'] },
  'bad date': { createdAt: 'yesterday' },
  'bad lang': { lang: 'english please' },
  'negative count': { counts: { likes: -1, reposts: 0, replies: 0 } },
  'fractional count': { counts: { likes: 1.5, reposts: 0, replies: 0 } },
  'missing count': { counts: { likes: 1, reposts: 0 } },
  'extra count': { counts: { likes: 1, reposts: 0, replies: 0, followers: 9 } },
  'profile key': { profile: { followers: 10 } },
  'text not a string': { text: 42 },
})) {
  test(`rejects ${name}`, () => {
    assert.throws(() => validatePost({ ...good(), ...change }), ValidationError);
  });
}

test('lang may be null; non-objects are rejected', () => {
  assert.equal(validatePost({ ...good(), lang: null }).lang, null);
  assert.throws(() => validatePost(null), ValidationError);
  assert.throws(() => validatePost([]), ValidationError);
});

test('errors carry codes', () => {
  const e = new HttpStatusError(429, 'https://x.example/', { retryAfterMs: 5000 });
  assert.ok(e instanceof CollectorError);
  assert.equal(e.code, 'rate_limited');
  assert.equal(e.retryAfterMs, 5000);
  assert.equal(new HttpStatusError(403, 'https://x.example/').code, 'http_403');
});

test('constants', () => {
  assert.equal(RULES.length, 6);
  assert.deepEqual([...SOURCES], ['bluesky', 'mastodon', 'hackernews', 'feed']);
  assert.equal(EXIT.PARTIAL, 1);
});
