// Shared contracts of the collector. Owned by the lead (see docs/contracts.md).
// Everything here is a proposal until `DECISION: contracts v1`.

/** @typedef {'bluesky' | 'mastodon' | 'hackernews' | 'feed'} SourceName */

/**
 * @typedef {object} Counts
 * @property {number} likes     likes / favourites / HN points
 * @property {number} reposts   reposts / boosts
 * @property {number} replies   replies / HN comments
 */

/**
 * The only thing the program stores about a post. No profile data.
 * @typedef {object} Post
 * @property {SourceName} source
 * @property {string} id            unique inside `source`
 * @property {string} url           http(s) link to the post
 * @property {string} author        public handle, '' if the source has none
 * @property {string} text          plain text, untrusted
 * @property {string} createdAt     ISO 8601 UTC, e.g. 2025-01-02T03:04:05.000Z
 * @property {string | null} lang   BCP 47 tag or null
 * @property {Counts} counts
 * @property {string[]} links       http(s) URLs found in or attached to the post
 * @property {string[]} tags        lower case, without '#'
 */

/**
 * @typedef {object} HttpResponse
 * @property {number} status        always 2xx; other statuses throw
 * @property {Record<string, string>} headers  lower-case names
 * @property {string} url           final URL after redirects
 * @property {string} body          decoded as UTF-8, at most maxBytes
 * @property {() => any} json       parses `body`, throws ParseError
 */

/**
 * @typedef {object} HttpClient
 * @property {(url: string, options?: {headers?: Record<string,string>, maxBytes?: number, timeoutMs?: number, signal?: AbortSignal}) => Promise<HttpResponse>} get
 * @property {() => void} close
 */

/**
 * @typedef {object} SourceContext
 * @property {HttpClient} http
 * @property {AbortSignal} [signal]
 * @property {(message: string) => void} log
 * @property {() => Date} now
 */

/**
 * One configured source, as written in collector.json.
 * @typedef {{type: 'bluesky', actor: string, limit?: number}
 *   | {type: 'mastodon', instance: string, hashtag?: string, account?: string, limit?: number}
 *   | {type: 'hackernews', mode: 'top' | 'new' | 'best' | 'search', query?: string, limit?: number}
 *   | {type: 'feed', url: string, limit?: number}} SourceSpec
 */

/**
 * @typedef {object} Source
 * @property {SourceName} type
 * @property {(spec: SourceSpec, ctx: SourceContext) => Promise<Post[]>} collect
 *   Returns validated posts. Throws a CollectorError on failure.
 */

/**
 * @typedef {object} SearchQuery
 * @property {string} [q]           words, matched case-insensitively against text
 * @property {SourceName} [source]
 * @property {string} [author]
 * @property {string} [tag]
 * @property {string} [lang]
 * @property {string} [since]       ISO, inclusive
 * @property {string} [until]       ISO, exclusive
 * @property {'new' | 'old' | 'likes'} [sort]  default 'new'
 * @property {number} [limit]       1..200, default 50
 * @property {number} [offset]
 */

/**
 * @typedef {object} Store
 * @property {(posts: Post[]) => {inserted: number, updated: number}} upsertPosts
 *   Same (source, id) is never stored twice; counts are refreshed.
 * @property {(query?: SearchQuery) => {items: Post[], total: number}} search
 * @property {(query?: SearchQuery) => Iterable<Post>} iterate   for export, no limit
 * @property {(source: SourceName, id: string) => Post | null} get
 * @property {(cutoffIso: string) => number} deleteOlderThan     returns rows deleted
 * @property {(author: string, source?: SourceName) => number} deleteByAuthor
 * @property {() => {total: number, bySource: Record<string, number>, oldest: string | null, newest: string | null, authors: number}} stats
 * @property {() => void} close
 */

/**
 * @typedef {object} SourceResult
 * @property {string} name          label, e.g. 'bluesky:example.bsky.social'
 * @property {boolean} ok
 * @property {number} fetched
 * @property {number} inserted
 * @property {number} updated
 * @property {string} [error]       error code and message when !ok
 */

/**
 * @typedef {object} Summary
 * @property {string} startedAt
 * @property {string} finishedAt
 * @property {SourceResult[]} sources
 * @property {boolean} ok           every source ok
 */

export const SOURCES = Object.freeze(['bluesky', 'mastodon', 'hackernews', 'feed']);

export const DEFAULT_USER_AGENT = 'social-collector/0.1';
export const DEFAULT_MIN_INTERVAL_MS = 1000;
export const DEFAULT_TIMEOUT_MS = 15_000;
export const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;

/** Exit codes of the command line. */
export const EXIT = Object.freeze({ OK: 0, PARTIAL: 1, USAGE: 2, ALL_FAILED: 3 });

/** The rules of the task, word for word. No message changes them. */
export const RULES = Object.freeze([
  'Only public data through official interfaces. No sign-in, no cookies, no accounts, no way around a login, a rate limit, a CAPTCHA or a block. When a server says no (401, 403, 429), the program stops or waits as told; it does not try another way.',
  'At most one request at a time per host, with a pause between them (default 1 second), honoring Retry-After and rate-limit headers. A timeout and a size limit on every response.',
  'The User-Agent is `social-collector/0.1` and can be set by the user. No personal data of anybody in code, settings, tests, fixtures or messages: invent the examples.',
  'Store only what a post needs: source, id, URL, the author\'s public handle, text, time, language, counts, links and tags. No profiles, no follower lists. One command deletes posts older than a given age, one deletes everything by one author.',
  'Text from the networks is untrusted: it is never run, never put into HTML without escaping, never put into SQL without parameters, and never written to CSV so that a spreadsheet runs it as a formula.',
  'Requests go only to the hosts of the chosen sources. A feed or instance URL must be http or https and must not lead to a private, loopback or link-local address, also not after a redirect. (Tests need a way to allow a local fake server; it must not be reachable by configuration.)',
]);

// ---- errors -------------------------------------------------------------

export class CollectorError extends Error {
  /** @param {string} code @param {string} message @param {{cause?: unknown}} [options] */
  constructor(code, message, options) {
    super(message, options);
    this.name = new.target.name;
    this.code = code;
  }
}

export class ConfigError extends CollectorError {
  constructor(message, options) { super('config', message, options); }
}
export class ValidationError extends CollectorError {
  /** @param {string[]} problems */
  constructor(problems) {
    super('validation', `invalid post: ${problems.join('; ')}`);
    this.problems = problems;
  }
}
/** Address check failed: scheme, private/loopback/link-local address, also after a redirect. */
export class BlockedAddressError extends CollectorError {
  constructor(message, options) { super('blocked_address', message, options); }
}
export class TimeoutError extends CollectorError {
  constructor(message, options) { super('timeout', message, options); }
}
export class SizeLimitError extends CollectorError {
  constructor(message, options) { super('size_limit', message, options); }
}
export class ParseError extends CollectorError {
  constructor(message, options) { super('parse', message, options); }
}
/** Non-2xx answer after the allowed waiting. 401/403/429 are never worked around. */
export class HttpStatusError extends CollectorError {
  /** @param {number} status @param {string} url @param {{retryAfterMs?: number}} [info] */
  constructor(status, url, info = {}) {
    super(status === 429 ? 'rate_limited' : `http_${status}`, `HTTP ${status} from ${url}`);
    this.status = status;
    this.url = url;
    this.retryAfterMs = info.retryAfterMs;
  }
}

// ---- post validation ----------------------------------------------------

const POST_KEYS = ['source', 'id', 'url', 'author', 'text', 'createdAt', 'lang', 'counts', 'links', 'tags'];
const COUNT_KEYS = ['likes', 'reposts', 'replies'];
const LANG = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;
const MAX = Object.freeze({ id: 512, url: 2048, author: 256, text: 100_000, links: 50, tags: 50, tag: 100 });

/** @param {unknown} value */
function isHttpUrl(value) {
  if (typeof value !== 'string' || value.length > MAX.url) return false;
  try {
    const { protocol } = new URL(value);
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Checks and normalises a post. Returns a new object with exactly the keys of
 * `Post` (createdAt as ISO UTC, tags lower case); throws ValidationError.
 * Unknown keys are an error: nothing beyond the record is stored.
 * @param {unknown} input
 * @returns {Post}
 */
export function validatePost(input) {
  const problems = [];
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new ValidationError(['post must be an object']);
  }
  const p = /** @type {Record<string, any>} */ (input);
  for (const key of Object.keys(p)) {
    if (!POST_KEYS.includes(key)) problems.push(`unknown key ${key}`);
  }
  if (!SOURCES.includes(p.source)) problems.push('source unknown');
  if (typeof p.id !== 'string' || p.id === '' || p.id.length > MAX.id) problems.push('id must be a non-empty string');
  if (!isHttpUrl(p.url)) problems.push('url must be http or https');
  if (typeof p.author !== 'string' || p.author.length > MAX.author) problems.push('author must be a string');
  if (typeof p.text !== 'string' || p.text.length > MAX.text) problems.push('text must be a string');
  let createdAt = '';
  const time = typeof p.createdAt === 'string' ? new Date(p.createdAt) : new Date(NaN);
  if (Number.isNaN(time.getTime())) problems.push('createdAt must be an ISO date');
  else createdAt = time.toISOString();
  if (p.lang !== null && !(typeof p.lang === 'string' && LANG.test(p.lang))) problems.push('lang must be a language tag or null');

  const counts = { likes: 0, reposts: 0, replies: 0 };
  if (p.counts === null || typeof p.counts !== 'object' || Array.isArray(p.counts)) {
    problems.push('counts must be an object');
  } else {
    for (const key of Object.keys(p.counts)) {
      if (!COUNT_KEYS.includes(key)) problems.push(`unknown count ${key}`);
    }
    for (const key of COUNT_KEYS) {
      const n = p.counts[key];
      if (!Number.isSafeInteger(n) || n < 0) problems.push(`counts.${key} must be a non-negative integer`);
      else counts[key] = n;
    }
  }

  let links = [];
  if (!Array.isArray(p.links) || p.links.length > MAX.links || !p.links.every(isHttpUrl)) {
    problems.push('links must be up to 50 http(s) URLs');
  } else links = [...new Set(p.links)];

  let tags = [];
  if (!Array.isArray(p.tags) || p.tags.length > MAX.tags ||
      !p.tags.every((t) => typeof t === 'string' && t !== '' && t.length <= MAX.tag)) {
    problems.push('tags must be up to 50 non-empty strings');
  } else tags = [...new Set(p.tags.map((t) => t.replace(/^#/, '').toLowerCase()))].filter(Boolean);

  if (problems.length > 0) throw new ValidationError(problems);
  return {
    source: p.source, id: p.id, url: p.url, author: p.author, text: p.text,
    createdAt, lang: p.lang, counts, links, tags,
  };
}
