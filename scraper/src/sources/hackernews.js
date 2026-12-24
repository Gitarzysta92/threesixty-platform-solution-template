// Hacker News source (owner: News). Two official interfaces, nothing else:
//   - Firebase API: topstories / newstories / beststories ids, then one
//     item request per story (the HTTP client paces them, one at a time);
//   - Algolia search: one request, all fields in the answer.
// Requests go only through ctx.http, only to the two HN hosts below.

import { CollectorError, ConfigError, HttpStatusError, ParseError, ValidationError, validatePost } from '../contracts.js';
import { htmlLinks, htmlToText } from '../text/index.js';

/** @typedef {import('../contracts.js').Post} Post */
/** @typedef {import('../contracts.js').SourceContext} SourceContext */
/** @typedef {import('../contracts.js').SourceSpec} SourceSpec */

const FIREBASE = 'https://hacker-news.firebaseio.com/v0';
const ALGOLIA = 'https://hn.algolia.com/api/v1/search_by_date';
const ITEM_PAGE = 'https://news.ycombinator.com/item?id=';
const LISTS = Object.freeze({ top: 'topstories', new: 'newstories', best: 'beststories' });
const SPEC_KEYS = Object.freeze(['type', 'mode', 'query', 'limit']);
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const MAX_QUERY = 200;
const MAX_LINKS = 50;

/** Reason an item is left out without failing the source. */
class Skip extends Error {}

/** @param {unknown} value */
function isHttpUrl(value) {
  if (typeof value !== 'string' || value.length > 2048) return false;
  try {
    const { protocol } = new URL(value);
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}

/** @param {unknown} value */
function isItemId(value) {
  return Number.isSafeInteger(value) && /** @type {number} */ (value) > 0;
}

/** @param {unknown} value */
function count(value) {
  return Number.isSafeInteger(value) && /** @type {number} */ (value) >= 0 ? /** @type {number} */ (value) : 0;
}

/**
 * Checks the spec as written in collector.json. Throws ConfigError.
 * @param {SourceSpec} spec
 * @returns {{ mode: 'top' | 'new' | 'best' | 'search', query: string, limit: number }}
 */
function readSpec(spec) {
  if (spec === null || typeof spec !== 'object' || Array.isArray(spec)) {
    throw new ConfigError('hackernews: spec must be an object');
  }
  const s = /** @type {Record<string, unknown>} */ (spec);
  for (const key of Object.keys(s)) {
    if (!SPEC_KEYS.includes(key)) throw new ConfigError(`hackernews: unknown key ${key}`);
  }
  if (s.type !== 'hackernews') throw new ConfigError('hackernews: type must be "hackernews"');

  const limit = s.limit === undefined ? DEFAULT_LIMIT : s.limit;
  if (!Number.isSafeInteger(limit) || /** @type {number} */ (limit) < 1 || /** @type {number} */ (limit) > MAX_LIMIT) {
    throw new ConfigError(`hackernews: limit must be an integer from 1 to ${MAX_LIMIT}`);
  }

  if (s.mode === 'search') {
    const query = typeof s.query === 'string' ? s.query.trim() : '';
    if (query === '' || query.length > MAX_QUERY) {
      throw new ConfigError(`hackernews: search needs a query of 1 to ${MAX_QUERY} characters`);
    }
    return { mode: 'search', query, limit: /** @type {number} */ (limit) };
  }
  if (typeof s.mode !== 'string' || !Object.hasOwn(LISTS, s.mode)) {
    throw new ConfigError('hackernews: mode must be top, new, best or search');
  }
  if (s.query !== undefined) throw new ConfigError('hackernews: query is only for mode search');
  return { mode: /** @type {'top' | 'new' | 'best'} */ (s.mode), query: '', limit: /** @type {number} */ (limit) };
}

/**
 * Shared mapping of one HN story to a Post. Throws Skip for stories that are
 * not kept; ValidationError is left to the caller.
 * @param {{ id: number | string, author: unknown, title: unknown, html: unknown,
 *   url: unknown, createdAtSec: unknown, score: unknown, comments: unknown }} story
 * @returns {Post}
 */
function toPost(story) {
  if (!Number.isSafeInteger(story.createdAtSec) || /** @type {number} */ (story.createdAtSec) <= 0) {
    throw new Skip('no valid time');
  }
  const created = new Date(/** @type {number} */ (story.createdAtSec) * 1000);
  if (Number.isNaN(created.getTime())) throw new Skip('time out of range');

  const title = typeof story.title === 'string' ? story.title : '';
  const html = typeof story.html === 'string' ? story.html : '';
  const body = html === '' ? '' : htmlToText(html);
  const links = [];
  if (isHttpUrl(story.url)) links.push(/** @type {string} */ (story.url));
  if (html !== '') links.push(...htmlLinks(html));

  return validatePost({
    source: 'hackernews',
    id: String(story.id),
    url: ITEM_PAGE + String(story.id),
    author: typeof story.author === 'string' ? story.author : '',
    text: [title, body].filter((part) => part !== '').join('\n\n'),
    createdAt: created.toISOString(),
    lang: null,
    counts: { likes: count(story.score), reposts: 0, replies: count(story.comments) },
    links: [...new Set(links)].slice(0, MAX_LINKS),
    tags: [],
  });
}

/**
 * Firebase item -> Post. A null answer, deleted or dead items, and anything
 * that is not a story are normal and skipped.
 * @param {unknown} item
 * @param {number} requestedId
 * @returns {Post}
 */
function fromFirebase(item, requestedId) {
  if (item === null || item === undefined) throw new Skip('no item');
  if (typeof item !== 'object' || Array.isArray(item)) throw new Skip('not an item');
  const i = /** @type {Record<string, any>} */ (item);
  if (i.deleted === true || i.dead === true) throw new Skip('deleted or dead');
  if (i.type !== 'story') throw new Skip('not a story');
  if (i.id !== requestedId) throw new Skip('id differs from the request');
  return toPost({
    id: i.id, author: i.by, title: i.title, html: i.text, url: i.url,
    createdAtSec: i.time, score: i.score, comments: i.descendants,
  });
}

/**
 * Algolia hit -> Post. Hits have the same fields as the items, under other names.
 * @param {unknown} hit
 * @returns {Post}
 */
function fromAlgolia(hit) {
  if (hit === null || typeof hit !== 'object' || Array.isArray(hit)) throw new Skip('not a hit');
  const h = /** @type {Record<string, any>} */ (hit);
  if (typeof h.objectID !== 'string' || !/^[0-9]{1,15}$/.test(h.objectID)) throw new Skip('bad objectID');
  return toPost({
    id: h.objectID, author: h.author, title: h.title, html: h.story_text, url: h.url,
    createdAtSec: h.created_at_i, score: h.points, comments: h.num_comments,
  });
}

/**
 * Runs one mapping and turns skips and validation failures into log lines.
 * @param {() => Post} build
 * @param {string} label
 * @param {SourceContext} ctx
 * @returns {Post | null}
 */
function accept(build, label, ctx) {
  try {
    return build();
  } catch (error) {
    if (error instanceof Skip || error instanceof ValidationError) {
      ctx.log(`hackernews: ${label} skipped: ${error.message}`);
      return null;
    }
    throw error;
  }
}

/** @param {SourceContext} ctx */
function throwIfAborted(ctx) {
  if (ctx.signal?.aborted) {
    throw new CollectorError('aborted', 'hackernews: collection aborted', { cause: ctx.signal.reason });
  }
}

/**
 * An item that cannot be read is skipped; a refusal, a timeout or a server
 * failure ends the source (never a silent partial result).
 * @param {unknown} error
 */
function isSkippableItemError(error) {
  return error instanceof ParseError || (error instanceof HttpStatusError && error.status === 404);
}

/**
 * Top, new or best stories: the list of ids, then one item request each.
 * @param {'top' | 'new' | 'best'} mode
 * @param {number} limit
 * @param {SourceContext} ctx
 * @returns {Promise<Post[]>}
 */
async function listStories(mode, limit, ctx) {
  const listUrl = `${FIREBASE}/${LISTS[mode]}.json`;
  const listed = (await ctx.http.get(listUrl, { signal: ctx.signal })).json();
  if (!Array.isArray(listed)) throw new ParseError(`hackernews: ${LISTS[mode]} is not a list`);
  const ids = listed.filter(isItemId).slice(0, limit);

  /** @type {Post[]} */
  const posts = [];
  for (const id of ids) {
    throwIfAborted(ctx);
    let item;
    try {
      item = (await ctx.http.get(`${FIREBASE}/item/${id}.json`, { signal: ctx.signal })).json();
    } catch (error) {
      if (!isSkippableItemError(error)) throw error;
      ctx.log(`hackernews: item ${id} skipped: ${/** @type {Error} */ (error).message}`);
      continue;
    }
    const post = accept(() => fromFirebase(item, id), `item ${id}`, ctx);
    if (post) posts.push(post);
  }
  return posts;
}

/**
 * Algolia search over stories, newest first. One request for all of it.
 * @param {string} query
 * @param {number} limit
 * @param {SourceContext} ctx
 * @returns {Promise<Post[]>}
 */
async function searchStories(query, limit, ctx) {
  const params = new URLSearchParams({ tags: 'story', query, hitsPerPage: String(limit) });
  const body = (await ctx.http.get(`${ALGOLIA}?${params}`, { signal: ctx.signal })).json();
  if (body === null || typeof body !== 'object' || !Array.isArray(body.hits)) {
    throw new ParseError('hackernews: search answer has no hits list');
  }
  /** @type {Post[]} */
  const posts = [];
  for (const [index, hit] of body.hits.slice(0, limit).entries()) {
    const post = accept(() => fromAlgolia(hit), `hit ${index + 1}`, ctx);
    if (post) posts.push(post);
  }
  return posts;
}

/** @type {{ type: 'hackernews', collect: (spec: SourceSpec, ctx: SourceContext) => Promise<Post[]> }} */
export const source = {
  type: 'hackernews',
  async collect(spec, ctx) {
    const { mode, query, limit } = readSpec(spec);
    throwIfAborted(ctx);
    return mode === 'search' ? searchStories(query, limit, ctx) : listStories(mode, limit, ctx);
  },
};
