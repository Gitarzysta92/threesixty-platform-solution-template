// Bluesky source: the public posts of one account, through the public AppView.
// No sign-in. Only `app.bsky.feed.getAuthorFeed` is used: searchPosts answers
// 403 on the public AppView, so there is no search spec in v1.

import { ConfigError, ParseError, validatePost } from '../contracts.js';

/** @typedef {import('../contracts.js').Post} Post */
/** @typedef {import('../contracts.js').SourceContext} SourceContext */
/** @typedef {import('../contracts.js').Source} Source */

const HOST = 'https://public.api.bsky.app';
const FEED_PATH = '/xrpc/app.bsky.feed.getAuthorFeed';
const DEFAULT_LIMIT = 30;
const MAX_LIMIT = 100;
const MAX_LINKS = 50;
const MAX_TAGS = 50;
const MAX_URL_LENGTH = 2048;

const SPEC_KEYS = ['type', 'actor', 'limit'];
/** Handle: dot-separated labels, last label a letter-initial TLD. */
const HANDLE = /^(?=.{1,253}$)([a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/;
const DID = /^did:(plc|web):[a-zA-Z0-9._:%-]{1,512}$/;
/** at://<did>/app.bsky.feed.post/<rkey> */
const POST_URI = /^at:\/\/(did:[^/]+)\/app\.bsky\.feed\.post\/([A-Za-z0-9._~:-]{1,512})$/;
const LANG = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;

const LINK_FEATURE = 'app.bsky.richtext.facet#link';
const TAG_FEATURE = 'app.bsky.richtext.facet#tag';
const REASON_PIN = 'app.bsky.feed.defs#reasonPin';

/**
 * Checks the spec from collector.json. Throws ConfigError.
 * @param {unknown} spec
 * @returns {{actor: string, limit: number}}
 */
function checkSpec(spec) {
  if (spec === null || typeof spec !== 'object' || Array.isArray(spec)) {
    throw new ConfigError('bluesky source: spec must be an object');
  }
  const s = /** @type {Record<string, unknown>} */ (spec);
  for (const key of Object.keys(s)) {
    if (!SPEC_KEYS.includes(key)) throw new ConfigError(`bluesky source: unknown key ${key}`);
  }
  if (typeof s.actor !== 'string') throw new ConfigError('bluesky source: actor must be a handle or a did:');
  const actor = s.actor.replace(/^@/, '');
  if (!HANDLE.test(actor) && !(DID.test(actor) && actor.length <= 512)) {
    throw new ConfigError('bluesky source: actor must be a handle such as alice.example or a did:plc / did:web');
  }
  const limit = s.limit === undefined ? DEFAULT_LIMIT : s.limit;
  if (!Number.isSafeInteger(limit) || /** @type {number} */ (limit) < 1 || /** @type {number} */ (limit) > MAX_LIMIT) {
    throw new ConfigError(`bluesky source: limit must be an integer from 1 to ${MAX_LIMIT}`);
  }
  return { actor, limit: /** @type {number} */ (limit) };
}

/** @param {unknown} value @returns {value is Record<string, any>} */
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** @param {unknown} n @returns {number} */
function count(n) {
  return Number.isSafeInteger(n) && /** @type {number} */ (n) >= 0 ? /** @type {number} */ (n) : 0;
}

/** @param {unknown} url */
function httpUrlOrNull(url) {
  if (typeof url !== 'string' || url.length > MAX_URL_LENGTH) return null;
  try {
    const { protocol } = new URL(url);
    return protocol === 'http:' || protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
}

/**
 * Links and tags of one post: facets (record), and the external embed (view or record form).
 * @param {Record<string, any>} post   the post view
 * @param {Record<string, any>} record the post record
 */
function linksAndTags(post, record) {
  /** @type {string[]} */ const links = [];
  /** @type {string[]} */ const tags = [];
  const facets = Array.isArray(record.facets) ? record.facets : [];
  for (const facet of facets) {
    const features = isObject(facet) && Array.isArray(facet.features) ? facet.features : [];
    for (const feature of features) {
      if (!isObject(feature)) continue;
      if (feature.$type === LINK_FEATURE) links.push(feature.uri);
      if (feature.$type === TAG_FEATURE && typeof feature.tag === 'string') tags.push(feature.tag);
    }
  }
  if (Array.isArray(record.tags)) {
    for (const tag of record.tags) if (typeof tag === 'string') tags.push(tag);
  }
  for (const embed of [post.embed, record.embed]) {
    if (!isObject(embed)) continue;
    links.push(embed.external?.uri, embed.media?.external?.uri);
  }
  const cleanLinks = [...new Set(links.map(httpUrlOrNull).filter((u) => u !== null))].slice(0, MAX_LINKS);
  const cleanTags = [...new Set(tags.filter((t) => t.trim() !== '' && t.length <= 100))].slice(0, MAX_TAGS);
  return { links: cleanLinks, tags: cleanTags };
}

/**
 * Maps one feed item to a Post. Throws on anything unusable; the caller skips it.
 * @param {Record<string, any>} item
 * @returns {Post}
 */
function toPost(item) {
  const post = item.post;
  if (!isObject(post)) throw new Error('no post');
  const match = typeof post.uri === 'string' ? POST_URI.exec(post.uri) : null;
  if (!match) throw new Error('uri is not an app.bsky.feed.post');
  const author = post.author;
  const handle = isObject(author) ? author.handle : undefined;
  if (typeof handle !== 'string' || !HANDLE.test(handle)) throw new Error('author handle missing');
  const record = isObject(post.record) ? post.record : {};
  const langs = Array.isArray(record.langs) ? record.langs : [];
  const lang = typeof langs[0] === 'string' && LANG.test(langs[0]) ? langs[0] : null;
  const { links, tags } = linksAndTags(post, record);
  return validatePost({
    source: 'bluesky',
    id: post.uri,
    url: `https://bsky.app/profile/${handle}/post/${encodeURIComponent(match[2])}`,
    author: handle,
    text: typeof record.text === 'string' ? record.text : '',
    createdAt: record.createdAt,
    lang,
    counts: {
      likes: count(post.likeCount),
      reposts: count(post.repostCount),
      replies: count(post.replyCount),
    },
    links,
    tags,
  });
}

/** @type {Source} */
export const source = {
  type: 'bluesky',

  /**
   * @param {unknown} spec
   * @param {SourceContext} ctx
   * @returns {Promise<Post[]>}
   */
  async collect(spec, ctx) {
    const { actor, limit } = checkSpec(spec);
    const params = new URLSearchParams({ actor, limit: String(limit) });
    const url = `${HOST}${FEED_PATH}?${params}`;
    // One request only. No fallback to another endpoint or host, even on 401/403.
    const res = await ctx.http.get(url, { signal: ctx.signal });
    const body = res.json();
    if (!isObject(body) || !Array.isArray(body.feed)) {
      throw new ParseError('bluesky: getAuthorFeed answer has no feed array');
    }

    /** @type {Post[]} */
    const posts = [];
    for (const item of body.feed.slice(0, limit)) {
      try {
        if (!isObject(item)) throw new Error('item is not an object');
        // A repost is someone else's post. A pinned post is the account's own.
        if (isObject(item.reason) && item.reason.$type !== REASON_PIN) continue;
        posts.push(toPost(item));
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        ctx.log(`bluesky: skipped one item from ${actor}: ${reason}`);
      }
    }
    return posts;
  },
};
