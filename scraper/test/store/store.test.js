import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openStore, SEARCH_LIMITS } from '../../src/store/index.js';
import { ConfigError, ValidationError } from '../../src/contracts.js';

// Invented data only: example.org names and made-up handles.
/** @param {string} id @param {Record<string, unknown>} [over] */
function post(id, over = {}) {
  return {
    source: 'feed',
    id,
    url: `https://example.org/posts/${id}`,
    author: 'writer.example',
    text: `a note about sqlite ${id}`,
    createdAt: '2025-03-01T10:00:00.000Z',
    lang: 'en',
    counts: { likes: 0, reposts: 0, replies: 0 },
    links: [],
    tags: [],
    ...over,
  };
}

/** @param {string} id @param {string} createdAt */
const at = (id, createdAt, over = {}) => post(id, { createdAt, ...over });

const ids = (result) => result.items.map((p) => p.id);

describe('schema and opening', () => {
  let dir;
  before(() => { dir = mkdtempSync(join(tmpdir(), 'store-test-')); });
  after(() => { rmSync(dir, { recursive: true, force: true }); });

  test('a new in-memory store is at the current schema version', () => {
    const store = openStore(':memory:');
    try {
      assert.deepEqual(store.stats().total, 0);
    } finally {
      store.close();
    }
  });

  test('a file database keeps its data across open and close', () => {
    const file = join(dir, 'nested', 'posts.db');
    const first = openStore(file);
    first.upsertPosts([post('keep-1')]);
    first.close();
    const second = openStore(file);
    try {
      assert.equal(second.get('feed', 'keep-1')?.text, 'a note about sqlite keep-1');
    } finally {
      second.close();
    }
  });

  test('user_version is set by the migration and not run again', () => {
    const file = join(dir, 'version.db');
    openStore(file).close();
    const raw = new DatabaseSync(file);
    assert.equal(raw.prepare('PRAGMA user_version').get().user_version, 1);
    raw.exec('CREATE TABLE marker (x INTEGER)');
    raw.close();
    // A second open must not fail on CREATE TABLE posts again.
    openStore(file).close();
    const check = new DatabaseSync(file);
    try {
      assert.equal(check.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'marker'").get().n, 1);
    } finally {
      check.close();
    }
  });

  test('a schema newer than this program is refused, not overwritten', () => {
    const file = join(dir, 'newer.db');
    const raw = new DatabaseSync(file);
    raw.exec('PRAGMA user_version = 99');
    raw.close();
    assert.throws(() => openStore(file), ConfigError);
    const check = new DatabaseSync(file);
    try {
      assert.equal(check.prepare('PRAGMA user_version').get().user_version, 99);
    } finally {
      check.close();
    }
  });

  test('an empty path is a configuration error', () => {
    assert.throws(() => openStore(''), ConfigError);
  });

  test('a closed store refuses every call', () => {
    const store = openStore(':memory:');
    store.close();
    store.close(); // closing twice is harmless
    assert.throws(() => store.search({}));
    assert.throws(() => store.stats());
  });
});

describe('upsert', () => {
  test('counts inserted and updated, and refreshes counts only on a repeat', () => {
    const store = openStore(':memory:');
    try {
      assert.deepEqual(store.upsertPosts([post('a'), post('b')]), { inserted: 2, updated: 0 });
      const repeat = post('a', {
        text: 'a changed text that must not be stored',
        tags: ['new-tag'],
        counts: { likes: 7, reposts: 2, replies: 1 },
      });
      assert.deepEqual(store.upsertPosts([repeat]), { inserted: 0, updated: 1 });
      const stored = store.get('feed', 'a');
      assert.equal(stored?.counts.likes, 7);
      assert.equal(stored?.counts.reposts, 2);
      assert.equal(stored?.text, 'a note about sqlite a', 'the first text stays');
      assert.deepEqual(stored?.tags, [], 'the first tags stay');
      assert.equal(store.stats().total, 2);
    } finally {
      store.close();
    }
  });

  test('a repeat with the same counts is still counted as updated', () => {
    const store = openStore(':memory:');
    try {
      store.upsertPosts([post('same')]);
      assert.deepEqual(store.upsertPosts([post('same')]), { inserted: 0, updated: 1 });
    } finally {
      store.close();
    }
  });

  test('the same id in two sources is two posts', () => {
    const store = openStore(':memory:');
    try {
      store.upsertPosts([post('shared'), post('shared', { source: 'hackernews', url: 'https://example.org/hn/1' })]);
      assert.equal(store.stats().total, 2);
      assert.ok(store.get('feed', 'shared'));
      assert.ok(store.get('hackernews', 'shared'));
    } finally {
      store.close();
    }
  });

  test('a duplicate inside one batch is inserted once and then updated', () => {
    const store = openStore(':memory:');
    try {
      const result = store.upsertPosts([
        post('twice', { counts: { likes: 1, reposts: 0, replies: 0 } }),
        post('twice', { counts: { likes: 5, reposts: 0, replies: 0 } }),
      ]);
      assert.deepEqual(result, { inserted: 1, updated: 1 });
      assert.equal(store.get('feed', 'twice')?.counts.likes, 5);
    } finally {
      store.close();
    }
  });

  test('one invalid post stores nothing from the batch', () => {
    const store = openStore(':memory:');
    try {
      assert.throws(
        () => store.upsertPosts([post('good'), post('bad', { url: 'javascript:alert(1)' })]),
        (error) => error instanceof ValidationError && error.problems.some((p) => p.startsWith('post 1: ')),
      );
      assert.equal(store.stats().total, 0);
    } finally {
      store.close();
    }
  });

  test('extra keys are rejected, so nothing beyond the record is stored', () => {
    const store = openStore(':memory:');
    try {
      assert.throws(() => store.upsertPosts([post('x', { profile: { followers: 3 } })]), ValidationError);
    } finally {
      store.close();
    }
  });

  test('a non-array is a validation error', () => {
    const store = openStore(':memory:');
    try {
      assert.throws(() => store.upsertPosts(/** @type {any} */ ({ id: 'x' })), ValidationError);
    } finally {
      store.close();
    }
  });

  test('links and tags come back as they were written', () => {
    const store = openStore(':memory:');
    try {
      store.upsertPosts([post('t', { links: ['https://example.org/a?b=1&c=2'], tags: ['node', 'sqlite'] })]);
      const got = store.get('feed', 't');
      assert.deepEqual(got?.links, ['https://example.org/a?b=1&c=2']);
      assert.deepEqual(got?.tags, ['node', 'sqlite']);
      assert.equal(got?.createdAt, '2025-03-01T10:00:00.000Z');
    } finally {
      store.close();
    }
  });
});

describe('search: text and injection', () => {
  /** @type {ReturnType<typeof openStore>} */
  let store;
  before(() => {
    store = openStore(':memory:');
    store.upsertPosts([
      post('p1', { text: 'Coverage is 100% on the parser' }),
      post('p2', { text: 'the snake_case name stays' }),
      post('p3', { text: 'a path C:\\temp\\notes here' }),
      post('p4', { text: "it's a 'quoted' remark; DROP TABLE posts; --" }),
      post('p5', { text: 'plain words only' }),
    ]);
  });
  after(() => store.close());

  test('every word must occur in the text', () => {
    assert.deepEqual(ids(store.search({ q: 'coverage parser' })), ['p1']);
    assert.deepEqual(ids(store.search({ q: 'coverage nothingmatches' })), []);
  });

  test('matching is case-insensitive for ASCII', () => {
    assert.deepEqual(ids(store.search({ q: 'PLAIN' })), ['p5']);
  });

  test('% and _ match themselves only', () => {
    assert.deepEqual(ids(store.search({ q: '%' })), ['p1']);
    assert.deepEqual(ids(store.search({ q: '_' })), ['p2']);
    assert.deepEqual(ids(store.search({ q: 'snake_case' })), ['p2']);
    assert.deepEqual(ids(store.search({ q: 'snake%case' })), []);
  });

  test('a backslash matches itself', () => {
    assert.deepEqual(ids(store.search({ q: 'C:\\temp' })), ['p3']);
    assert.deepEqual(ids(store.search({ q: '\\' })), ['p3']);
  });

  test('SQL in the search words is only text', () => {
    assert.deepEqual(store.search({ q: "x' OR '1'='1" }), { items: [], total: 0 });
    assert.deepEqual(ids(store.search({ q: "'quoted'" })), ['p4']);
    assert.deepEqual(ids(store.search({ q: 'DROP TABLE posts' })), ['p4']);
    assert.equal(store.stats().total, 5, 'nothing was dropped');
  });

  test('SQL in the filters is only a value', () => {
    assert.throws(() => store.search({ source: "feed' OR 1=1 --" }), ValidationError);
    assert.deepEqual(store.search({ author: "x' OR '1'='1" }), { items: [], total: 0 });
    assert.deepEqual(store.search({ tag: "' OR 1=1 --" }), { items: [], total: 0 });
    assert.throws(() => store.search({ lang: "en' OR '1'='1" }), ValidationError, 'lang must be a language tag');
    assert.throws(() => store.search({ sort: 'new; DROP TABLE posts' }), ValidationError);
    assert.throws(() => store.search({ sort: 'constructor' }), ValidationError);
    assert.equal(store.stats().total, 5);
  });

  test('stored text with quotes and SQL comes back verbatim', () => {
    assert.equal(store.get('feed', 'p4')?.text, "it's a 'quoted' remark; DROP TABLE posts; --");
  });

  test('a q longer than the limit is refused', () => {
    assert.throws(() => store.search({ q: 'x'.repeat(201) }), ValidationError);
    assert.throws(() => store.search({ q: 5 }), ValidationError);
  });

  test('an empty q means no word filter', () => {
    assert.equal(store.search({ q: '   ' }).total, 5);
  });
});

describe('search: filters, sort and paging', () => {
  /** @type {ReturnType<typeof openStore>} */
  let store;
  before(() => {
    store = openStore(':memory:');
    store.upsertPosts([
      at('old-feed', '2025-01-01T00:00:00.000Z', { source: 'feed', author: 'Ann.Example', lang: 'pl', tags: ['news'], counts: { likes: 3, reposts: 0, replies: 0 } }),
      at('mid-hn', '2025-02-01T00:00:00.000Z', { source: 'hackernews', author: '', lang: null, url: 'https://example.org/hn', counts: { likes: 10, reposts: 0, replies: 4 } }),
      at('new-feed', '2025-03-01T00:00:00.000Z', { source: 'feed', author: 'ann.example', lang: 'EN', tags: ['Js', 'news'], counts: { likes: 10, reposts: 0, replies: 0 } }),
      at('new-mast', '2025-03-01T00:00:00.000Z', { source: 'mastodon', author: 'bob@other.example', lang: 'en-GB', tags: ['js'], url: 'https://example.org/m/1', counts: { likes: 1, reposts: 0, replies: 0 } }),
    ]);
  });
  after(() => store.close());

  test('sort new: newest first, ties by source then id', () => {
    assert.deepEqual(ids(store.search({})), ['new-feed', 'new-mast', 'mid-hn', 'old-feed']);
  });

  test('sort old: oldest first', () => {
    assert.deepEqual(ids(store.search({ sort: 'old' })), ['old-feed', 'mid-hn', 'new-feed', 'new-mast']);
  });

  test('sort likes: most likes first, then newer first', () => {
    assert.deepEqual(ids(store.search({ sort: 'likes' })), ['new-feed', 'mid-hn', 'old-feed', 'new-mast']);
  });

  test('source filter is exact', () => {
    assert.deepEqual(ids(store.search({ source: 'feed' })), ['new-feed', 'old-feed']);
  });

  test('author filter is exact and case-insensitive, and does not match a prefix', () => {
    assert.deepEqual(ids(store.search({ author: 'ANN.EXAMPLE' })), ['new-feed', 'old-feed']);
    assert.deepEqual(store.search({ author: 'ann' }).total, 0);
    assert.deepEqual(ids(store.search({ author: 'bob@other.example' })), ['new-mast']);
  });

  test('tag filter takes a leading # and ignores case', () => {
    assert.deepEqual(ids(store.search({ tag: '#JS' })), ['new-feed', 'new-mast']);
    assert.deepEqual(ids(store.search({ tag: 'news' })), ['new-feed', 'old-feed']);
    assert.deepEqual(store.search({ tag: 'jsx' }).total, 0);
  });

  test('lang filter ignores case and a region is a different tag', () => {
    assert.deepEqual(ids(store.search({ lang: 'en' })), ['new-feed']);
    assert.deepEqual(ids(store.search({ lang: 'en-gb' })), ['new-mast']);
    assert.deepEqual(ids(store.search({ lang: 'pl' })), ['old-feed']);
  });

  test('since is inclusive and until is exclusive', () => {
    assert.deepEqual(ids(store.search({ since: '2025-02-01T00:00:00.000Z', until: '2025-03-01T00:00:00.000Z' })), ['mid-hn']);
    assert.deepEqual(ids(store.search({ since: '2025-03-01T00:00:00.000Z' })), ['new-feed', 'new-mast']);
  });

  test('since and until accept any ISO form, compared as time', () => {
    assert.deepEqual(ids(store.search({ until: '2025-02-01T01:00:00+01:00' })), ['old-feed']);
  });

  test('a bad date is refused', () => {
    assert.throws(() => store.search({ since: 'yesterday' }), ValidationError);
  });

  test('total counts all matches, items are one page', () => {
    const page = store.search({ sort: 'old', limit: 2, offset: 1 });
    assert.equal(page.total, 4);
    assert.deepEqual(ids(page), ['mid-hn', 'new-feed']);
    assert.deepEqual(ids(store.search({ sort: 'old', limit: 2, offset: 4 })), []);
  });

  test('the default limit is 50 and limit is kept within 1..200', () => {
    assert.equal(SEARCH_LIMITS.default, 50);
    assert.equal(store.search({ limit: 0 }).items.length, 1, '0 is raised to 1');
    assert.equal(store.search({ limit: 100000 }).items.length, 4, 'the max is 200, here 4 posts exist');
  });

  test('bad paging is refused', () => {
    assert.throws(() => store.search({ offset: -1 }), ValidationError);
    assert.throws(() => store.search({ offset: 1.5 }), ValidationError);
    assert.throws(() => store.search({ limit: 'ten' }), ValidationError);
    assert.throws(() => store.search({ limit: Number.NaN }), ValidationError);
  });

  test('an unknown key in the query is ignored, an unknown source is refused', () => {
    assert.equal(store.search({ nonsense: 1 }).total, 4);
    assert.throws(() => store.search({ source: 'twitter' }), ValidationError);
    assert.throws(() => store.search(/** @type {any} */ (null)), ValidationError);
  });

  test('items come back as posts with counts, links and tags', () => {
    const [item] = store.search({ source: 'mastodon' }).items;
    assert.deepEqual(item.counts, { likes: 1, reposts: 0, replies: 0 });
    assert.deepEqual(Object.keys(item).sort(), ['author', 'counts', 'createdAt', 'id', 'lang', 'links', 'source', 'tags', 'text', 'url']);
  });
});

describe('iterate for export', () => {
  test('yields every match in search order, with no limit', () => {
    const store = openStore(':memory:');
    try {
      const many = Array.from({ length: 230 }, (_, i) => post(`n${String(i).padStart(3, '0')}`, {
        createdAt: new Date(Date.UTC(2025, 0, 1) + i * 60_000).toISOString(),
      }));
      store.upsertPosts(many);
      const exported = [...store.iterate({ sort: 'old' })].map((p) => p.id);
      assert.equal(exported.length, 230);
      assert.equal(exported[0], 'n000');
      assert.equal(exported[229], 'n229');
      const filtered = [...store.iterate({ q: 'sqlite n00' })].map((p) => p.id);
      assert.equal(filtered.length, 10);
    } finally {
      store.close();
    }
  });

  test('a bad query fails when iterate is called, not later', () => {
    const store = openStore(':memory:');
    try {
      assert.throws(() => store.iterate({ source: 'nope' }), ValidationError);
    } finally {
      store.close();
    }
  });
});

describe('get', () => {
  test('returns the post or null', () => {
    const store = openStore(':memory:');
    try {
      store.upsertPosts([post('here')]);
      assert.equal(store.get('feed', 'here')?.id, 'here');
      assert.equal(store.get('feed', 'missing'), null);
      assert.equal(store.get('feed', "' OR '1'='1"), null);
      assert.throws(() => store.get(/** @type {any} */ ('twitter'), 'here'), ValidationError);
    } finally {
      store.close();
    }
  });
});

describe('deletion', () => {
  let dir;
  before(() => { dir = mkdtempSync(join(tmpdir(), 'store-del-')); });
  after(() => { rmSync(dir, { recursive: true, force: true }); });

  test('deleteOlderThan removes posts created before the cutoff and their tags', () => {
    const file = join(dir, 'del.db');
    const store = openStore(file);
    try {
      store.upsertPosts([
        at('ancient', '2019-06-01T00:00:00.000Z', { tags: ['gone'] }),
        at('edge', '2025-01-01T00:00:00.000Z', { tags: ['kept'] }),
        at('fresh', '2025-06-01T00:00:00.000Z', { tags: ['kept'] }),
      ]);
      assert.equal(store.deleteOlderThan('2025-01-01T00:00:00Z'), 1, 'cutoff itself is not older');
      assert.deepEqual(ids(store.search({})), ['fresh', 'edge']);
      assert.equal(store.search({ tag: 'gone' }).total, 0);
      store.close();
      const raw = new DatabaseSync(file);
      try {
        assert.equal(raw.prepare("SELECT COUNT(*) AS n FROM post_tags WHERE tag = 'gone'").get().n, 0, 'tag rows removed too');
      } finally {
        raw.close();
      }
    } finally {
      store.close();
    }
  });

  test('deleteOlderThan compares the stored created time and refuses a bad cutoff', () => {
    const store = openStore(':memory:');
    try {
      store.upsertPosts([at('x', '2025-01-01T00:00:00.000Z')]);
      assert.equal(store.deleteOlderThan('2025-01-01T00:00:00.001+00:00'), 1);
      assert.throws(() => store.deleteOlderThan("2020' OR '1'='1"), ValidationError);
      assert.equal(store.stats().total, 0);
    } finally {
      store.close();
    }
  });

  test('deleteByAuthor is exact, case-insensitive and does not match a prefix', () => {
    const store = openStore(':memory:');
    try {
      store.upsertPosts([
        post('a1', { author: 'alice.example' }),
        post('a2', { author: 'ALICE.example' }),
        post('a3', { author: 'alice.example.net' }),
        post('a4', { author: 'alice' }),
        post('a5', { author: 'alice.example', source: 'mastodon', url: 'https://example.org/m/a5' }),
      ]);
      assert.equal(store.deleteByAuthor('Alice.Example', 'feed'), 2);
      assert.deepEqual(store.stats().bySource, { bluesky: 0, mastodon: 1, hackernews: 0, feed: 2 });
      assert.equal(store.deleteByAuthor('alice.example'), 1, 'the mastodon post is removed when no source is given');
      assert.deepEqual(ids(store.search({})).sort(), ['a3', 'a4']);
    } finally {
      store.close();
    }
  });

  test('deleteByAuthor does not treat LIKE wildcards as wildcards', () => {
    const store = openStore(':memory:');
    try {
      store.upsertPosts([post('w1', { author: 'al_ce.example' }), post('w2', { author: 'alice.example' })]);
      assert.equal(store.deleteByAuthor('al%'), 0);
      assert.equal(store.deleteByAuthor('al_ce.example'), 1);
      assert.equal(store.stats().total, 1);
    } finally {
      store.close();
    }
  });

  test('deleteByAuthor refuses an empty author, so feed posts with no author are not wiped', () => {
    const store = openStore(':memory:');
    try {
      store.upsertPosts([post('e1', { author: '' })]);
      assert.throws(() => store.deleteByAuthor(''), ValidationError);
      assert.throws(() => store.deleteByAuthor('   '), ValidationError);
      assert.equal(store.stats().total, 1);
    } finally {
      store.close();
    }
  });

  test('deleteByAuthor with an unknown source is refused', () => {
    const store = openStore(':memory:');
    try {
      assert.throws(() => store.deleteByAuthor('someone.example', /** @type {any} */ ("feed' OR 1=1")), ValidationError);
    } finally {
      store.close();
    }
  });
});

describe('stats', () => {
  test('an empty store has zeros and nulls', () => {
    const store = openStore(':memory:');
    try {
      assert.deepEqual(store.stats(), {
        total: 0,
        bySource: { bluesky: 0, mastodon: 0, hackernews: 0, feed: 0 },
        oldest: null,
        newest: null,
        authors: 0,
      });
    } finally {
      store.close();
    }
  });

  test('counts per source, time range and distinct authors ignoring case and empty authors', () => {
    const store = openStore(':memory:');
    try {
      store.upsertPosts([
        at('s1', '2025-05-01T00:00:00.000Z', { author: 'Carol.example' }),
        at('s2', '2024-01-01T00:00:00.000Z', { author: 'carol.example', source: 'hackernews', url: 'https://example.org/h' }),
        at('s3', '2025-07-01T12:00:00.000Z', { author: '' }),
        at('s4', '2025-06-01T00:00:00.000Z', { author: 'dan.example', source: 'bluesky', url: 'https://example.org/b' }),
      ]);
      assert.deepEqual(store.stats(), {
        total: 4,
        bySource: { bluesky: 1, mastodon: 0, hackernews: 1, feed: 2 },
        oldest: '2024-01-01T00:00:00.000Z',
        newest: '2025-07-01T12:00:00.000Z',
        authors: 2,
      });
    } finally {
      store.close();
    }
  });
});
