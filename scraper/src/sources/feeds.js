// Feed source: RSS 2.0, Atom and YouTube channel feeds. Owned by Feeds (see docs/contracts.md).
// Requests go only through ctx.http, only to the spec's own URL.

import { createHash } from 'node:crypto';
import { ConfigError, ParseError, ValidationError, validatePost } from '../contracts.js';
import { htmlLinks, htmlToText } from '../text/index.js';
import { childNamed, childrenNamed, deepText, parseXml } from '../xml/index.js';

/** @typedef {import('../contracts.js').Post} Post */
/** @typedef {import('../contracts.js').SourceContext} SourceContext */
/** @typedef {import('../xml/index.js').XmlElement} XmlElement */

const ATOM = 'http://www.w3.org/2005/Atom';
const RSS_CONTENT = 'http://purl.org/rss/1.0/modules/content/';
const DUBLIN_CORE = 'http://purl.org/dc/elements/1.1/';
const MEDIA = 'http://search.yahoo.com/mrss/';
const YOUTUBE = 'http://www.youtube.com/xml/schemas/2015';

const DEFAULT_LIMIT = 30;
const MAX_LIMIT = 100;
const MAX_TEXT = 100_000;
const MAX_ID = 512;
const MAX_AUTHOR = 256;
const MAX_URL = 2048;
const MAX_LINKS = 50;
const MAX_TAG = 100;
const LANG = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}(?:[Tt ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?)?(?:[Zz]|[+-]\d{2}:?\d{2})?$/;
const RFC822_DATE = /^(?:[A-Za-z]{3},\s*)?\d{1,2}\s+[A-Za-z]{3}\s+\d{2,4}\s+\d{1,2}:\d{2}(?::\d{2})?(?:\s*[A-Za-z]{1,4}|\s*[+-]\d{4})?$/;

/**
 * Checks a feed spec as written in collector.json.
 * @param {unknown} spec
 * @returns {{url: string, limit: number}}
 */
export function checkFeedSpec(spec) {
  if (spec === null || typeof spec !== 'object' || Array.isArray(spec)) {
    throw new ConfigError('feed spec must be an object');
  }
  const { url, limit = DEFAULT_LIMIT } = /** @type {Record<string, unknown>} */ (spec);
  if (typeof url !== 'string' || url.length > MAX_URL) {
    throw new ConfigError('feed url must be a string of at most 2048 characters');
  }
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new ConfigError('feed url is not a valid URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ConfigError('feed url must be http or https');
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new ConfigError('feed url must not contain credentials');
  }
  if (!Number.isSafeInteger(limit) || /** @type {number} */ (limit) < 1 || /** @type {number} */ (limit) > MAX_LIMIT) {
    throw new ConfigError(`feed limit must be an integer from 1 to ${MAX_LIMIT}`);
  }
  return { url: parsed.href, limit: /** @type {number} */ (limit) };
}

/**
 * The feed source.
 * @type {import('../contracts.js').Source}
 */
export const source = {
  type: 'feed',
  async collect(spec, ctx) {
    const { url, limit } = checkFeedSpec(spec);
    const res = await ctx.http.get(url, { signal: ctx.signal });
    const root = parseXml(res.body);
    const feedKey = createHash('sha256').update(url).digest('hex').slice(0, 16);
    const { lang, entries } = readFeed(root, url);
    const posts = [];
    for (const entry of entries.slice(0, limit)) {
      const post = toPost(entry, { url, feedKey, lang }, ctx);
      if (post) posts.push(post);
    }
    return posts;
  },
};

/**
 * Entry as read from the XML, before the common mapping.
 * @typedef {object} Entry
 * @property {string} id            guid / atom id / yt:videoId, '' if none
 * @property {string | null} link   href or permalink, unresolved
 * @property {string} title         plain text
 * @property {string} body          description or content
 * @property {boolean} bodyIsHtml   body is HTML (escaped in XML, decoded once by htmlToText)
 * @property {string} date          raw date string
 * @property {string} author        display name only, never an e-mail
 * @property {string[]} hrefs       extra links: enclosures
 * @property {string[]} tags        raw tags
 * @property {string | null} lang   raw language tag
 */

/**
 * @param {XmlElement} root
 * @param {string} feedUrl
 * @returns {{lang: string | null, entries: Entry[]}}
 */
function readFeed(root, feedUrl) {
  if (root.uri === ATOM && root.name === 'feed') {
    const lang = root.attrs['xml:lang'] ?? null;
    return { lang, entries: childrenNamed(root, ATOM, 'entry').map(readAtomEntry) };
  }
  if (root.uri === '' && root.name === 'rss') {
    const channel = childNamed(root, '', 'channel');
    if (!channel) throw new ParseError('RSS without channel');
    const language = childNamed(channel, '', 'language');
    return {
      lang: language ? text(language) : null,
      entries: childrenNamed(channel, '', 'item').map(readRssItem),
    };
  }
  throw new ParseError(`unsupported feed format: ${root.name} in ${feedUrl}`);
}

/** @param {XmlElement} el @returns {string} */
function text(el) {
  return el.text.trim();
}

/**
 * @param {XmlElement} item
 * @returns {Entry}
 */
function readRssItem(item) {
  const guid = childNamed(item, '', 'guid');
  const link = childNamed(item, '', 'link');
  const title = childNamed(item, '', 'title');
  const description = childNamed(item, '', 'description');
  const encoded = childNamed(item, RSS_CONTENT, 'encoded');
  const pubDate = childNamed(item, '', 'pubDate') ?? childNamed(item, DUBLIN_CORE, 'date');
  const creator = childNamed(item, DUBLIN_CORE, 'creator');
  const isPermalink = guid?.attrs.isPermaLink !== 'false';
  const guidText = guid ? text(guid) : '';
  const bodyEl = encoded ?? description;
  return {
    id: guidText,
    link: link ? text(link) : isPermalink && /^https?:\/\//i.test(guidText) ? guidText : null,
    title: title ? text(title) : '',
    body: bodyEl ? bodyEl.text : '',
    bodyIsHtml: true,
    date: pubDate ? text(pubDate) : '',
    author: creator ? text(creator) : '',
    hrefs: childrenNamed(item, '', 'enclosure').map((e) => e.attrs.url ?? ''),
    tags: [
      ...childrenNamed(item, '', 'category').map(text),
      ...childrenNamed(item, DUBLIN_CORE, 'subject').map(text),
    ],
    lang: null,
  };
}

/**
 * @param {XmlElement} entry
 * @returns {Entry}
 */
function readAtomEntry(entry) {
  const id = childNamed(entry, ATOM, 'id');
  const title = childNamed(entry, ATOM, 'title');
  const content = childNamed(entry, ATOM, 'content');
  const summary = childNamed(entry, ATOM, 'summary');
  const published = childNamed(entry, ATOM, 'published') ?? childNamed(entry, ATOM, 'updated');
  const author = childNamed(entry, ATOM, 'author');
  const authorName = author ? childNamed(author, ATOM, 'name') : undefined;
  const links = childrenNamed(entry, ATOM, 'link');
  const alternate = links.find((l) => !l.attrs.rel || l.attrs.rel === 'alternate');
  const group = childNamed(entry, MEDIA, 'group');
  const videoId = childNamed(entry, YOUTUBE, 'videoId');
  const mediaDescription = group ? childNamed(group, MEDIA, 'description') : undefined;
  const mediaKeywords = group ? childNamed(group, MEDIA, 'keywords') : undefined;

  // Body: content first, else summary, else the YouTube media description (plain text).
  let body = '';
  let bodyIsHtml = false;
  const main = content ?? summary;
  if (main) {
    const type = main.attrs.type ?? 'text';
    if (type === 'xhtml') body = deepText(main);
    else if (type === 'html') {
      body = main.text;
      bodyIsHtml = true;
    } else body = main.text;
  } else if (mediaDescription) {
    body = mediaDescription.text;
  }

  const tags = childrenNamed(entry, ATOM, 'category').map((c) => c.attrs.term ?? '');
  if (mediaKeywords) tags.push(...text(mediaKeywords).split(','));

  return {
    id: id ? text(id) : videoId ? text(videoId) : '',
    link: alternate?.attrs.href ?? null,
    title: title ? deepText(title).trim() : '',
    body,
    bodyIsHtml,
    date: published ? text(published) : '',
    author: authorName ? text(authorName) : '',
    hrefs: [
      ...links.filter((l) => l.attrs.rel === 'enclosure').map((l) => l.attrs.href ?? ''),
      ...(main?.attrs.type === 'xhtml' ? anchorHrefs(main) : []),
    ],
    tags,
    lang: entry.attrs['xml:lang'] ?? null,
  };
}

/**
 * Maps one entry to a Post, or returns null after logging why it was skipped.
 * @param {Entry} entry
 * @param {{url: string, feedKey: string, lang: string | null}} feed
 * @param {SourceContext} ctx
 * @returns {Post | null}
 */
function toPost(entry, feed, ctx) {
  const log = (/** @type {string} */ why) => ctx.log?.(`feed ${feed.url}: skipped an entry (${why})`);

  const url = resolveHttpUrl(entry.link, feed.url);
  if (!url) {
    log('no http(s) link');
    return null;
  }
  const createdAt = parseDate(entry.date);
  if (!createdAt) {
    log('no valid date');
    return null;
  }

  const bodyText = entry.bodyIsHtml ? htmlToText(entry.body) : entry.body.trim();
  const title = entry.title.replace(/\s+/g, ' ').trim();
  const fullText = [title, bodyText].filter(Boolean).join('\n\n').slice(0, MAX_TEXT);

  const rawId = entry.id || '';
  const id = `${feed.feedKey}:${rawId && rawId.length <= MAX_ID - 17 ? rawId : sha256(url)}`;

  const hrefs = entry.bodyIsHtml ? htmlLinks(entry.body) : [];
  const links = [...new Set([...hrefs, ...entry.hrefs]
    .map((h) => resolveHttpUrl(h, feed.url))
    .filter((u) => u !== null && u !== url))].slice(0, MAX_LINKS);

  const tags = [...new Set(entry.tags
    .map((t) => t.replace(/^#/, '').trim().toLowerCase())
    .filter((t) => t !== '' && t.length <= MAX_TAG))].slice(0, MAX_LINKS);

  const lang = entry.lang ?? feed.lang;
  const candidate = {
    source: 'feed',
    id,
    url,
    author: entry.author.slice(0, MAX_AUTHOR),
    text: fullText,
    createdAt,
    lang: lang && LANG.test(lang) ? lang : null,
    counts: { likes: 0, reposts: 0, replies: 0 },
    links,
    tags,
  };
  try {
    return validatePost(candidate);
  } catch (err) {
    if (err instanceof ValidationError) {
      log(err.message);
      return null;
    }
    throw err;
  }
}

/**
 * @param {string | null} href
 * @param {string} base
 * @returns {string | null}
 */
function resolveHttpUrl(href, base) {
  if (!href) return null;
  try {
    const u = new URL(href.trim(), base);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.href.length <= MAX_URL ? u.href : null;
  } catch {
    return null;
  }
}

/**
 * Parses an RFC 822 or ISO 8601 date. A date without a zone is read as UTC.
 * Returns ISO UTC text or null. Never falls back to the current time.
 * @param {string} raw
 * @returns {string | null}
 */
export function parseDate(raw) {
  const s = raw.trim();
  const iso = ISO_DATE.test(s);
  if (!iso && !RFC822_DATE.test(s)) return null;
  const hasZone = /[A-Za-z]$|[+-]\d{2}:?\d{2}$/.test(s);
  const hasTime = /\d:\d/.test(s);
  let candidate = s;
  if (hasTime && !hasZone) candidate = iso ? `${s}Z` : `${s} GMT`;
  const ms = Date.parse(candidate);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

/**
 * href values of every <a> below `el` (used for xhtml content, which has no escaped HTML).
 * @param {XmlElement} el
 * @returns {string[]}
 */
function anchorHrefs(el) {
  const out = el.name === 'a' && el.attrs.href !== undefined ? [el.attrs.href] : [];
  for (const child of el.children) out.push(...anchorHrefs(child));
  return out;
}

/** @param {string} value @returns {string} */
function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}
