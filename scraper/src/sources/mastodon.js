// Mastodon source: public REST API of one instance (no sign-in).
// Requests go only through ctx.http, to the origin of the configured instance.
import { ConfigError, ParseError, ValidationError, validatePost } from '../contracts.js';
import { htmlLinks, htmlToText } from '../text/index.js';

/** @typedef {import('../contracts.js').Post} Post */
/** @typedef {import('../contracts.js').SourceContext} SourceContext */

const DEFAULT_LIMIT = 30;
const MAX_LIMIT = 100;
const SPEC_KEYS = ['type', 'instance', 'hashtag', 'account', 'limit'];
const HASHTAG = /^[\p{L}\p{N}_]{1,100}$/u;
const ACCOUNT = /^[A-Za-z0-9_.-]{1,100}(@[A-Za-z0-9.-]{1,253})?$/;

/** @param {unknown} value @returns {value is string} */
function isHttpUrl(value) {
  if (typeof value !== 'string') return false;
  try {
    const { protocol } = new URL(value);
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Checks the shape of one `mastodon` spec. Exactly one of `hashtag` or `account`.
 * @param {any} spec
 * @returns {{origin: string, host: string, hashtag?: string, account?: string, limit: number}}
 */
export function checkSpec(spec) {
  if (spec === null || typeof spec !== 'object' || Array.isArray(spec)) {
    throw new ConfigError('mastodon source: spec must be an object');
  }
  for (const key of Object.keys(spec)) {
    if (!SPEC_KEYS.includes(key)) throw new ConfigError(`mastodon source: unknown key ${key}`);
  }
  if (typeof spec.instance !== 'string') throw new ConfigError('mastodon source: instance must be a URL string');
  let url;
  try {
    url = new URL(spec.instance);
  } catch {
    throw new ConfigError('mastodon source: instance is not a valid URL');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new ConfigError('mastodon source: instance must be http or https');
  }
  if (url.username !== '' || url.password !== '') {
    throw new ConfigError('mastodon source: instance must not contain credentials');
  }
  if ((url.pathname !== '/' && url.pathname !== '') || url.search !== '' || url.hash !== '') {
    throw new ConfigError('mastodon source: instance must be an origin, without path, query or fragment');
  }

  const hasTag = spec.hashtag !== undefined;
  const hasAccount = spec.account !== undefined;
  if (hasTag === hasAccount) {
    throw new ConfigError('mastodon source: give exactly one of hashtag or account');
  }

  /** @type {{origin: string, host: string, hashtag?: string, account?: string, limit: number}} */
  const out = { origin: url.origin, host: url.host, limit: DEFAULT_LIMIT };

  if (hasTag) {
    if (typeof spec.hashtag !== 'string') throw new ConfigError('mastodon source: hashtag must be a string');
    const tag = spec.hashtag.replace(/^#/, '');
    if (!HASHTAG.test(tag)) throw new ConfigError('mastodon source: hashtag has characters that are not allowed');
    out.hashtag = tag;
  } else {
    if (typeof spec.account !== 'string') throw new ConfigError('mastodon source: account must be a string');
    const acct = spec.account.replace(/^@/, '');
    if (!ACCOUNT.test(acct)) throw new ConfigError('mastodon source: account must be name or name@domain');
    out.account = acct;
  }

  if (spec.limit !== undefined) {
    if (!Number.isSafeInteger(spec.limit) || spec.limit < 1 || spec.limit > MAX_LIMIT) {
      throw new ConfigError(`mastodon source: limit must be an integer 1..${MAX_LIMIT}`);
    }
    out.limit = spec.limit;
  }
  return out;
}

/**
 * Maps one Mastodon status to a Post. Returns null for statuses that are not
 * our kind (boosts, non-public visibility). Throws ValidationError or TypeError
 * for bad data; the caller skips such a status.
 * @param {any} status
 * @param {string} host  the configured instance host (id prefix); never res.url
 * @returns {Post | null}
 */
export function statusToPost(status, host) {
  if (status === null || typeof status !== 'object') throw new TypeError('status is not an object');
  if (status.reblog) return null;
  if (status.visibility !== 'public') return null;
  if (typeof status.id !== 'string') throw new TypeError('status id is not a string');

  const content = typeof status.content === 'string' ? status.content : '';
  const card = status.card && typeof status.card === 'object' ? status.card : null;
  const links = [...htmlLinks(content), card?.url].filter(isHttpUrl);
  const tags = Array.isArray(status.tags)
    ? status.tags.map((t) => t?.name).filter((n) => typeof n === 'string' && n.length > 0 && n.length <= 100)
    : [];

  return validatePost({
    source: 'mastodon',
    id: `${host}:${status.id}`,
    url: status.url ?? status.uri,
    author: typeof status.account?.acct === 'string' ? status.account.acct : '',
    text: htmlToText(content),
    createdAt: status.created_at,
    lang: typeof status.language === 'string' && status.language !== '' ? status.language : null,
    counts: {
      likes: status.favourites_count,
      reposts: status.reblogs_count,
      replies: status.replies_count,
    },
    links,
    tags,
  });
}

/**
 * @param {unknown} list
 * @param {string} host
 * @param {SourceContext} ctx
 * @returns {Post[]}
 */
function mapStatuses(list, host, ctx) {
  if (!Array.isArray(list)) throw new ParseError('mastodon: statuses answer is not a list');
  /** @type {Post[]} */
  const posts = [];
  for (const status of list) {
    try {
      const post = statusToPost(status, host);
      if (post) posts.push(post);
    } catch (error) {
      const id = typeof status?.id === 'string' ? status.id : '?';
      const problems = error instanceof ValidationError ? error.problems.join('; ') : String(error?.message ?? error);
      ctx.log(`mastodon ${host}: skipped status ${id}: ${problems}`);
    }
  }
  return posts;
}

/**
 * @param {string} url
 * @param {SourceContext} ctx
 */
async function getJson(url, ctx) {
  const res = await ctx.http.get(url, { signal: ctx.signal });
  return res.json();
}

export const source = {
  type: 'mastodon',

  /**
   * @param {any} spec
   * @param {SourceContext} ctx
   * @returns {Promise<Post[]>}
   */
  async collect(spec, ctx) {
    const s = checkSpec(spec);
    const pageParams = new URLSearchParams({ limit: String(s.limit) });

    if (s.hashtag !== undefined) {
      const url = `${s.origin}/api/v1/timelines/tag/${encodeURIComponent(s.hashtag)}?${pageParams}`;
      return mapStatuses(await getJson(url, ctx), s.host, ctx);
    }

    const lookup = await getJson(
      `${s.origin}/api/v1/accounts/lookup?${new URLSearchParams({ acct: s.account ?? '' })}`,
      ctx,
    );
    if (lookup === null || typeof lookup !== 'object' || typeof lookup.id !== 'string') {
      throw new ParseError('mastodon: account lookup answer has no id');
    }
    pageParams.set('exclude_reblogs', 'true');
    const url = `${s.origin}/api/v1/accounts/${encodeURIComponent(lookup.id)}/statuses?${pageParams}`;
    return mapStatuses(await getJson(url, ctx), s.host, ctx);
  },
};
