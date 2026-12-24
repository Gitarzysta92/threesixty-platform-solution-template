// Query side of the store: checks the search and delete arguments and builds the
// SQL. Every user value becomes a bound parameter; only fixed column names and
// the fixed ORDER BY fragments are ever put into the SQL text.

import { SOURCES, ValidationError } from '../contracts.js';

/** Limits of a search page. The store enforces them; the web and CLI may check too. */
export const SEARCH_LIMITS = Object.freeze({ default: 50, min: 1, max: 200 });

const MAX_Q = 200;
const MAX_TEXT_ARG = 256;
const MAX_TAG_ARG = 100;
const LANG = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;

/** Fixed ORDER BY fragments, one per sort name. Ties are broken by source and id. */
const ORDER = Object.freeze({
  new: 'p.created_at DESC, p.source ASC, p.id ASC',
  old: 'p.created_at ASC, p.source ASC, p.id ASC',
  likes: 'p.likes DESC, p.created_at DESC, p.source ASC, p.id ASC',
});

/** Columns read for a Post, in the order rowToPost expects. */
export const POST_COLUMNS = 'p.source, p.id, p.url, p.author, p.text, p.created_at, p.lang, ' +
  'p.likes, p.reposts, p.replies, p.links, p.tags';

/** @param {string} message */
function fail(message) {
  throw new ValidationError([message]);
}

/**
 * Escapes LIKE wildcards so a search word matches itself, with ESCAPE '\'.
 * @param {string} word
 */
export function escapeLike(word) {
  return word.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/**
 * @param {unknown} value
 * @param {string} name
 * @param {number} max
 * @returns {string}
 */
function nonEmptyText(value, name, max) {
  if (typeof value !== 'string' || value.trim() === '' || value.length > max) {
    fail(`${name} must be a non-empty string of at most ${max} characters`);
  }
  return value;
}

/**
 * @param {unknown} value
 * @param {string} name
 * @returns {string} the ISO UTC form, so that text comparison is time comparison
 */
function isoTime(value, name) {
  const time = typeof value === 'string' ? new Date(value) : new Date(NaN);
  if (Number.isNaN(time.getTime())) fail(`${name} must be an ISO date`);
  return time.toISOString();
}

/**
 * @param {unknown} value
 * @param {string} name
 * @returns {number}
 */
function integer(value, name) {
  if (!Number.isSafeInteger(value)) fail(`${name} must be an integer`);
  return /** @type {number} */ (value);
}

/**
 * Checks a SearchQuery and fills in the defaults.
 * @param {unknown} query
 * @returns {{
 *   words: string[], source: string | null, author: string | null, tag: string | null,
 *   lang: string | null, since: string | null, until: string | null,
 *   sort: 'new' | 'old' | 'likes', limit: number, offset: number
 * }}
 */
export function normaliseSearch(query) {
  if (query === undefined) query = {};
  if (query === null || typeof query !== 'object' || Array.isArray(query)) fail('query must be an object');
  const q = /** @type {Record<string, unknown>} */ (query);
  const out = {
    words: /** @type {string[]} */ ([]), source: /** @type {string | null} */ (null),
    author: /** @type {string | null} */ (null), tag: /** @type {string | null} */ (null),
    lang: /** @type {string | null} */ (null), since: /** @type {string | null} */ (null),
    until: /** @type {string | null} */ (null), sort: /** @type {'new' | 'old' | 'likes'} */ ('new'),
    limit: SEARCH_LIMITS.default, offset: 0,
  };
  if (q.q !== undefined) {
    if (typeof q.q !== 'string' || q.q.length > MAX_Q) fail(`q must be a string of at most ${MAX_Q} characters`);
    out.words = q.q.split(/\s+/).filter((w) => w !== '');
  }
  if (q.source !== undefined) {
    if (!SOURCES.includes(/** @type {any} */ (q.source))) fail('source unknown');
    out.source = /** @type {string} */ (q.source);
  }
  if (q.author !== undefined) out.author = nonEmptyText(q.author, 'author', MAX_TEXT_ARG);
  if (q.tag !== undefined) {
    const tag = nonEmptyText(q.tag, 'tag', MAX_TAG_ARG).replace(/^#/, '').toLowerCase();
    if (tag === '') fail('tag must not be empty');
    out.tag = tag;
  }
  if (q.lang !== undefined) {
    if (typeof q.lang !== 'string' || !LANG.test(q.lang)) fail('lang must be a language tag');
    out.lang = q.lang;
  }
  if (q.since !== undefined) out.since = isoTime(q.since, 'since');
  if (q.until !== undefined) out.until = isoTime(q.until, 'until');
  if (q.sort !== undefined) {
    if (typeof q.sort !== 'string' || !Object.hasOwn(ORDER, q.sort)) fail('sort must be new, old or likes');
    out.sort = /** @type {'new' | 'old' | 'likes'} */ (q.sort);
  }
  if (q.limit !== undefined) {
    const limit = integer(q.limit, 'limit');
    out.limit = Math.min(SEARCH_LIMITS.max, Math.max(SEARCH_LIMITS.min, limit));
  }
  if (q.offset !== undefined) {
    const offset = integer(q.offset, 'offset');
    if (offset < 0) fail('offset must be 0 or more');
    out.offset = offset;
  }
  return out;
}

/**
 * Builds the WHERE clause shared by search, iterate and the counts.
 * @param {ReturnType<typeof normaliseSearch>} f
 * @returns {{ where: string, params: (string | number)[] }}
 */
export function buildWhere(f) {
  /** @type {string[]} */
  const clauses = [];
  /** @type {(string | number)[]} */
  const params = [];
  for (const word of f.words) {
    clauses.push("p.text LIKE ? ESCAPE '\\'");
    params.push(`%${escapeLike(word)}%`);
  }
  if (f.source !== null) {
    clauses.push('p.source = ?');
    params.push(f.source);
  }
  if (f.author !== null) {
    clauses.push('lower(p.author) = lower(?)');
    params.push(f.author);
  }
  if (f.tag !== null) {
    clauses.push('EXISTS (SELECT 1 FROM post_tags t WHERE t.source = p.source AND t.id = p.id AND t.tag = ?)');
    params.push(f.tag);
  }
  if (f.lang !== null) {
    clauses.push('lower(p.lang) = lower(?)');
    params.push(f.lang);
  }
  if (f.since !== null) {
    clauses.push('p.created_at >= ?');
    params.push(f.since);
  }
  if (f.until !== null) {
    clauses.push('p.created_at < ?');
    params.push(f.until);
  }
  return { where: clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '', params };
}

/** @param {'new' | 'old' | 'likes'} sort */
export function orderBy(sort) {
  return ORDER[sort];
}

/**
 * @param {Record<string, any>} row
 * @returns {import('../contracts.js').Post}
 */
export function rowToPost(row) {
  return {
    source: row.source,
    id: row.id,
    url: row.url,
    author: row.author,
    text: row.text,
    createdAt: row.created_at,
    lang: row.lang,
    counts: { likes: row.likes, reposts: row.reposts, replies: row.replies },
    links: JSON.parse(row.links),
    tags: JSON.parse(row.tags),
  };
}

export { isoTime, nonEmptyText, fail, MAX_TEXT_ARG };
