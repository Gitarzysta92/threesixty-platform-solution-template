import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseConfig, loadConfig } from '../../src/config/index.js';
import { ConfigError, DEFAULT_USER_AGENT } from '../../src/contracts.js';

const minimal = () => ({ sources: [{ type: 'hackernews', mode: 'top', limit: 10 }] });

test('a minimal config gets the defaults of the contracts', () => {
  const c = parseConfig(minimal());
  assert.equal(c.userAgent, DEFAULT_USER_AGENT);
  assert.equal(c.database, 'data/posts.db');
  assert.equal(c.minIntervalMs, 1000);
  assert.equal(c.intervalSeconds, 900);
  assert.equal(c.timeoutMs, 15000);
  assert.equal(c.maxBytes, 5 * 1024 * 1024);
  assert.deepEqual([...c.sources], [{ type: 'hackernews', mode: 'top', limit: 10 }]);
});

test('the example file of the repository is valid', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cfg-'));
  try {
    const file = join(dir, 'collector.json');
    await writeFile(file, JSON.stringify({
      userAgent: 'social-collector/0.1',
      database: 'data/posts.db',
      minIntervalMs: 1000,
      intervalSeconds: 900,
      sources: [{ type: 'hackernews', mode: 'top', limit: 10 }],
    }));
    const c = await loadConfig(file);
    assert.equal(c.sources.length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the result is frozen and does not change the input', () => {
  const input = minimal();
  const c = parseConfig(input);
  assert.ok(Object.isFrozen(c));
  assert.deepEqual(input, minimal());
});

const badConfigs = {
  'not an object': [],
  'unknown top key': { ...minimal(), allowLocal: true },
  'a key for local addresses': { ...minimal(), allowLoopback: true },
  'env-like key': { ...minimal(), allowPrivateAddresses: 'yes' },
  'user agent with newline': { ...minimal(), userAgent: 'x\r\nCookie: a=b' },
  'empty sources': { sources: [] },
  'no sources': {},
  'too many sources': { sources: Array.from({ length: 51 }, () => ({ type: 'feed', url: 'https://a.example/f' })) },
  'interval below one minute': { ...minimal(), intervalSeconds: 59 },
  'interval not an integer': { ...minimal(), intervalSeconds: 60.5 },
  'min interval too big': { ...minimal(), minIntervalMs: 60001 },
  'timeout too small': { ...minimal(), timeoutMs: 10 },
  'max bytes too big': { ...minimal(), maxBytes: 1024 * 1024 * 1024 },
  'database not a string': { ...minimal(), database: 42 },
};

for (const [name, value] of Object.entries(badConfigs)) {
  test(`rejects ${name}`, () => {
    assert.throws(() => parseConfig(value), ConfigError);
  });
}

const badSources = {
  'unknown source type': { type: 'twitter', actor: 'x' },
  'source not an object': 'hackernews',
  'unknown key on a source': { type: 'feed', url: 'https://blog.example/atom.xml', timeout: 1 },
  'key for local addresses on a source': { type: 'feed', url: 'https://blog.example/a', allowLoopback: true },
  'limit zero': { type: 'feed', url: 'https://blog.example/a', limit: 0 },
  'limit above 100': { type: 'bluesky', actor: 'alice.example', limit: 101 },
  'bluesky without actor': { type: 'bluesky' },
  'bluesky actor with a slash': { type: 'bluesky', actor: 'alice.example/../x' },
  'mastodon without instance': { type: 'mastodon', hashtag: 'nodejs' },
  'mastodon with user name in instance': { type: 'mastodon', instance: 'https://user:pw@social.example', hashtag: 'x' },
  'mastodon instance with a path': { type: 'mastodon', instance: 'https://social.example/api', hashtag: 'x' },
  'mastodon instance as file': { type: 'mastodon', instance: 'file:///etc/passwd', hashtag: 'x' },
  'mastodon hashtag and account': { type: 'mastodon', instance: 'https://social.example', hashtag: 'x', account: 'bob' },
  'mastodon neither hashtag nor account': { type: 'mastodon', instance: 'https://social.example' },
  'mastodon bad hashtag': { type: 'mastodon', instance: 'https://social.example', hashtag: 'a b' },
  'hackernews unknown mode': { type: 'hackernews', mode: 'day' },
  'hackernews search without query': { type: 'hackernews', mode: 'search' },
  'hackernews top with query': { type: 'hackernews', mode: 'top', query: 'sqlite' },
  'feed without url': { type: 'feed' },
  'feed with javascript url': { type: 'feed', url: 'javascript:alert(1)' },
  'feed with user name': { type: 'feed', url: 'https://user:pw@blog.example/feed' },
};

for (const [name, spec] of Object.entries(badSources)) {
  test(`rejects a source: ${name}`, () => {
    assert.throws(() => parseConfig({ sources: [spec] }), ConfigError);
  });
}

test('good sources of each type are accepted', () => {
  const c = parseConfig({
    sources: [
      { type: 'bluesky', actor: 'alice.example', limit: 50 },
      { type: 'bluesky', actor: 'did:plc:example123' },
      { type: 'mastodon', instance: 'https://social.example', hashtag: 'nodejs', limit: 40 },
      { type: 'mastodon', instance: 'https://social.example/', account: 'bob' },
      { type: 'mastodon', instance: 'http://social.example', account: 'bob@other.example' },
      { type: 'hackernews', mode: 'search', query: 'sqlite' },
      { type: 'hackernews', mode: 'best', limit: 100 },
      { type: 'feed', url: 'https://blog.example/atom.xml' },
    ],
  });
  assert.equal(c.sources.length, 8);
});

test('the error names the problem and the place, and echoes long keys short', () => {
  try {
    parseConfig({ sources: [{ type: 'feed', url: 'https://a.example/f', ['k'.repeat(200)]: 1 }] });
    assert.fail('should throw');
  } catch (err) {
    assert.ok(err instanceof ConfigError);
    assert.match(err.message, /sources\[0\]/);
    assert.ok(err.message.length < 300, 'long key is cut');
  }
});

test('loadConfig reports a missing file and bad JSON as ConfigError', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cfg-'));
  try {
    await assert.rejects(loadConfig(join(dir, 'missing.json')), ConfigError);
    const file = join(dir, 'broken.json');
    await writeFile(file, '{ "sources": [');
    await assert.rejects(loadConfig(file), (err) => err instanceof ConfigError && /not valid JSON/.test(err.message));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
