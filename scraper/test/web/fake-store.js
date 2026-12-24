// In-memory stand-in for the Store contract (contracts §7), used because
// src/store/ does not exist yet. Invented data only. Text fields carry XSS
// strings on purpose: the web layer must return them as plain JSON text.

/** @typedef {import('../../src/contracts.js').Post} Post */

export const XSS_TEXT = '<img src=x onerror="alert(1)"> <script>alert("x")</script>';
export const XSS_TEXT_2 = '"><svg onload=alert(2)>&lt;b&gt; javascript:alert(3)';

/** @type {Post[]} */
export const SAMPLE_POSTS = [
  {
    source: 'bluesky', id: 'at://did:plc:example/app.bsky.feed.post/3abc',
    url: 'https://bsky.app/profile/alice.example/post/3abc', author: 'alice.example',
    text: `Hello node ${XSS_TEXT}`, createdAt: '2025-01-02T03:04:05.000Z', lang: 'en',
    counts: { likes: 5, reposts: 2, replies: 1 }, links: ['https://example.org/a'], tags: ['nodejs'],
  },
  {
    source: 'mastodon', id: 'social.example:110000001',
    url: 'https://social.example/@bob/110000001', author: 'bob@social.example',
    text: `Sqlite tips ${XSS_TEXT_2}`, createdAt: '2025-03-10T10:00:00.000Z', lang: 'de',
    counts: { likes: 0, reposts: 0, replies: 0 }, links: [], tags: ['sqlite', 'database'],
  },
  {
    source: 'hackernews', id: '424242', url: 'https://news.ycombinator.com/item?id=424242',
    author: 'carol', text: 'Show HN: a tiny parser',
    createdAt: '2025-06-01T12:00:00.000Z', lang: null,
    counts: { likes: 120, reposts: 0, replies: 48 }, links: ['https://example.net/parser'], tags: [],
  },
  {
    source: 'feed', id: 'abcdef0123456789:guid-7', url: 'https://blog.example/posts/7',
    author: '', text: 'Release notes', createdAt: '2025-07-07T07:07:07.000Z', lang: 'en',
    counts: { likes: 0, reposts: 0, replies: 0 }, links: [], tags: ['release'],
  },
];

/** @param {string} text */
const words = (text) => text.toLowerCase().split(/\s+/).filter(Boolean);

/**
 * @param {Post[]} [posts]
 * @param {{extraField?: boolean}} [options] extraField adds a key the API must not leak
 */
export function createFakeStore(posts = SAMPLE_POSTS, options = {}) {
  /** @type {any[]} */
  const calls = [];
  const rows = posts.map((post) => (options.extraField ? { ...post, secret: 'do-not-leak' } : post));

  return {
    calls,
    /** @param {any} [query] */
    search(query = {}) {
      calls.push(query);
      const limit = query.limit ?? 50;
      const offset = query.offset ?? 0;
      let matched = rows.filter((post) => {
        if (query.source && post.source !== query.source) return false;
        if (query.author && post.author.toLowerCase() !== query.author.toLowerCase()) return false;
        if (query.tag && !post.tags.includes(query.tag)) return false;
        if (query.lang && post.lang !== query.lang) return false;
        if (query.since && post.createdAt < query.since) return false;
        if (query.until && post.createdAt >= query.until) return false;
        if (query.q) {
          const haystack = post.text.toLowerCase();
          if (!words(query.q).every((w) => haystack.includes(w))) return false;
        }
        return true;
      });
      const sort = query.sort ?? 'new';
      matched = [...matched].sort((a, b) => {
        if (sort === 'old') return a.createdAt.localeCompare(b.createdAt);
        if (sort === 'likes') return b.counts.likes - a.counts.likes;
        return b.createdAt.localeCompare(a.createdAt);
      });
      return { items: matched.slice(offset, offset + limit), total: matched.length };
    },
    stats() {
      /** @type {Record<string, number>} */
      const bySource = {};
      for (const post of rows) bySource[post.source] = (bySource[post.source] ?? 0) + 1;
      const times = rows.map((post) => post.createdAt).sort();
      return {
        total: rows.length,
        bySource,
        oldest: times[0] ?? null,
        newest: times.at(-1) ?? null,
        authors: new Set(rows.map((post) => post.author)).size,
      };
    },
    close() {},
  };
}
