// Strict loader of collector.json. Owned by the CLI (docs/contracts.md section 8).
// Unknown keys are an error at every level. There is no key for local addresses:
// that is a test-only transport in src/http/testing.js and is never read from config.

import { readFile, stat } from 'node:fs/promises';
import {
  ConfigError, DEFAULT_USER_AGENT, DEFAULT_MIN_INTERVAL_MS, DEFAULT_TIMEOUT_MS, DEFAULT_MAX_BYTES,
} from '../contracts.js';

/**
 * @typedef {import('../contracts.js').SourceSpec} SourceSpec
 * @typedef {object} Config
 * @property {string} userAgent
 * @property {string} database
 * @property {number} minIntervalMs
 * @property {number} intervalSeconds
 * @property {number} timeoutMs
 * @property {number} maxBytes
 * @property {SourceSpec[]} sources
 */

export const DEFAULT_DATABASE = 'data/posts.db';
export const DEFAULT_INTERVAL_SECONDS = 900;
export const MIN_INTERVAL_SECONDS = 60;

const MAX_FILE_BYTES = 1024 * 1024;
const MAX_SOURCES = 50;
const TOP_KEYS = Object.freeze([
  'userAgent', 'database', 'minIntervalMs', 'intervalSeconds', 'timeoutMs', 'maxBytes', 'sources',
]);
const SOURCE_KEYS = Object.freeze({
  bluesky: ['type', 'actor', 'limit'],
  mastodon: ['type', 'instance', 'hashtag', 'account', 'limit'],
  hackernews: ['type', 'mode', 'query', 'limit'],
  feed: ['type', 'url', 'limit'],
});
const HN_MODES = Object.freeze(['top', 'new', 'best', 'search']);
const ACTOR = /^(did:[a-z]+:[A-Za-z0-9._:%-]+|[A-Za-z0-9][A-Za-z0-9.-]*)$/;
const HASHTAG = /^#?[A-Za-z0-9_]{1,100}$/;
const ACCOUNT = /^@?[A-Za-z0-9_]{1,100}(@[A-Za-z0-9.-]{1,253})?$/;
const CONTROL = /[\u0000-\u001f\u007f]/;

/** @param {unknown} v */
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Key names come from the user's file: echo them short and quoted. */
const show = (key) => JSON.stringify(String(key).slice(0, 64));

/** @param {unknown} value @returns {string} */
function parseBaseUrl(value) {
  if (typeof value !== 'string' || value.length > 2048) return null;
  let url;
  try { url = new URL(value); } catch { return null; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username !== '' || url.password !== '') return null;
  return url;
}

/**
 * Reads and checks a collector.json file.
 * @param {string} file
 * @returns {Promise<Config>}
 */
export async function loadConfig(file) {
  let text;
  try {
    const info = await stat(file);
    if (info.size > MAX_FILE_BYTES) throw new ConfigError(`config ${file} is larger than 1 MiB`);
    text = await readFile(file, 'utf8');
  } catch (err) {
    if (err instanceof ConfigError) throw err;
    throw new ConfigError(`cannot read config ${file}: ${err.code ?? err.message}`, { cause: err });
  }
  let value;
  try {
    value = JSON.parse(text);
  } catch (err) {
    throw new ConfigError(`config ${file} is not valid JSON: ${err.message}`, { cause: err });
  }
  return parseConfig(value);
}

/**
 * Checks a parsed config object. Returns a new frozen object with defaults filled in.
 * @param {unknown} input
 * @returns {Config}
 */
export function parseConfig(input) {
  if (!isObject(input)) throw new ConfigError('config must be a JSON object');
  /** @type {string[]} */
  const problems = [];
  for (const key of Object.keys(input)) {
    if (!TOP_KEYS.includes(key)) problems.push(`unknown key ${show(key)}`);
  }
  const raw = /** @type {Record<string, any>} */ (input);

  const userAgent = raw.userAgent ?? DEFAULT_USER_AGENT;
  if (typeof userAgent !== 'string' || userAgent.length < 1 || userAgent.length > 200 || CONTROL.test(userAgent)) {
    problems.push('userAgent must be 1-200 printable characters');
  }
  const database = raw.database ?? DEFAULT_DATABASE;
  if (typeof database !== 'string' || database.length < 1 || database.length > 1024 || CONTROL.test(database)) {
    problems.push('database must be a file path');
  }
  const minIntervalMs = intOption(raw, 'minIntervalMs', DEFAULT_MIN_INTERVAL_MS, 0, 60_000, problems);
  const intervalSeconds = intOption(raw, 'intervalSeconds', DEFAULT_INTERVAL_SECONDS, MIN_INTERVAL_SECONDS, 86_400, problems);
  const timeoutMs = intOption(raw, 'timeoutMs', DEFAULT_TIMEOUT_MS, 1000, 120_000, problems);
  const maxBytes = intOption(raw, 'maxBytes', DEFAULT_MAX_BYTES, 1024, 52_428_800, problems);

  /** @type {SourceSpec[]} */
  const sources = [];
  if (!Array.isArray(raw.sources) || raw.sources.length === 0) {
    problems.push('sources must be a non-empty list');
  } else if (raw.sources.length > MAX_SOURCES) {
    problems.push(`sources: at most ${MAX_SOURCES} entries`);
  } else {
    raw.sources.forEach((spec, i) => {
      const found = checkSource(spec);
      if (found.problems.length > 0) {
        for (const p of found.problems) problems.push(`sources[${i}]: ${p}`);
      } else {
        sources.push(found.spec);
      }
    });
  }

  if (problems.length > 0) throw new ConfigError(`invalid config: ${problems.join('; ')}`);
  return Object.freeze({
    userAgent, database, minIntervalMs, intervalSeconds, timeoutMs, maxBytes,
    sources: Object.freeze(sources),
  });
}

/**
 * @param {Record<string, any>} raw
 * @param {string} key
 * @param {number} def
 * @param {number} min
 * @param {number} max
 * @param {string[]} problems
 */
function intOption(raw, key, def, min, max, problems) {
  const value = raw[key] ?? def;
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    problems.push(`${key} must be an integer from ${min} to ${max}`);
    return def;
  }
  return value;
}

/**
 * Shape check of one source spec. The source itself checks the details again.
 * @param {unknown} spec
 * @returns {{spec: SourceSpec, problems: string[]}}
 */
function checkSource(spec) {
  /** @type {string[]} */
  const problems = [];
  if (!isObject(spec)) return { spec: /** @type {any} */ ({}), problems: ['must be an object'] };
  const raw = /** @type {Record<string, any>} */ (spec);
  const type = raw.type;
  if (typeof type !== 'string' || !Object.hasOwn(SOURCE_KEYS, type)) {
    return { spec: /** @type {any} */ ({}), problems: [`type must be one of ${Object.keys(SOURCE_KEYS).join(', ')}`] };
  }
  for (const key of Object.keys(raw)) {
    if (!SOURCE_KEYS[/** @type {keyof typeof SOURCE_KEYS} */ (type)].includes(key)) {
      problems.push(`unknown key ${show(key)} for type ${type}`);
    }
  }
  if (raw.limit !== undefined && (!Number.isSafeInteger(raw.limit) || raw.limit < 1 || raw.limit > 100)) {
    problems.push('limit must be an integer from 1 to 100');
  }

  switch (type) {
    case 'bluesky':
      if (typeof raw.actor !== 'string' || raw.actor.length > 256 || !ACTOR.test(raw.actor)) {
        problems.push('actor must be a handle or a did:');
      }
      break;
    case 'mastodon': {
      const instance = parseBaseUrl(raw.instance);
      if (!instance || (instance.pathname !== '/' && instance.pathname !== '') || instance.search !== '' || instance.hash !== '') {
        problems.push('instance must be an http(s) server URL such as https://social.example, without user name or password');
      }
      const hasTag = raw.hashtag !== undefined;
      const hasAccount = raw.account !== undefined;
      if (hasTag === hasAccount) {
        problems.push('give exactly one of hashtag or account');
      } else if (hasTag && (typeof raw.hashtag !== 'string' || !HASHTAG.test(raw.hashtag))) {
        problems.push('hashtag must be letters, digits or _ (1-100)');
      } else if (hasAccount && (typeof raw.account !== 'string' || !ACCOUNT.test(raw.account))) {
        problems.push('account must be a user name, or user@domain');
      }
      break;
    }
    case 'hackernews':
      if (!HN_MODES.includes(raw.mode)) {
        problems.push(`mode must be one of ${HN_MODES.join(', ')}`);
      } else if (raw.mode === 'search') {
        if (typeof raw.query !== 'string' || raw.query.trim() === '' || raw.query.length > 200) {
          problems.push('search needs a query of 1-200 characters');
        }
      } else if (raw.query !== undefined) {
        problems.push('query is only for mode search');
      }
      break;
    case 'feed': {
      const url = parseBaseUrl(raw.url);
      if (!url) problems.push('url must be an http(s) URL without user name or password');
      break;
    }
    default:
      break;
  }
  return { spec: /** @type {SourceSpec} */ ({ ...raw }), problems };
}
