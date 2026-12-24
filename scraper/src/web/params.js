// Query parameters of GET /api/posts. Strict: anything unknown, repeated,
// out of range or malformed is a ParamError, which the server answers with 400.

import { SOURCES } from '../contracts.js';

export const DEFAULT_LIMIT = 50;
export const MAX_LIMIT = 200;
export const MAX_OFFSET = 100_000;

const PARAM_NAMES = Object.freeze(['q', 'source', 'author', 'tag', 'lang', 'since', 'until', 'sort', 'limit', 'offset']);
const SORTS = Object.freeze(['new', 'old', 'likes']);
const LANG = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;
const ISO = /^(\d{4})-(\d{2})-(\d{2})(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2}))?$/;
const CONTROL = /[\u0000-\u001f\u007f]/;

/** A parameter that is unknown, repeated or invalid. `param` names it; the value is never echoed. */
export class ParamError extends Error {
  /** @param {string} param */
  constructor(param) {
    super(`invalid parameter ${param}`);
    this.name = 'ParamError';
    this.param = param;
  }
}

/**
 * @param {URLSearchParams} params
 * @param {string} name
 * @param {number} max
 * @returns {string | undefined}
 */
function text(params, name, max) {
  const value = params.get(name);
  if (value === null || value.trim() === '') return undefined;
  const trimmed = value.trim();
  if (trimmed.length > max || CONTROL.test(trimmed)) throw new ParamError(name);
  return trimmed;
}

/**
 * ISO 8601 with a zone (or a plain date, taken as UTC). Returns the UTC ISO string.
 * @param {URLSearchParams} params
 * @param {'since' | 'until'} name
 * @returns {string | undefined}
 */
function instant(params, name) {
  const value = text(params, name, 40);
  if (value === undefined) return undefined;
  const match = ISO.exec(value);
  if (!match) throw new ParamError(name);
  const time = new Date(value.length === 10 ? `${value}T00:00:00Z` : value);
  // Date rolls 2026-02-31 over to March; reject any date that does not survive the round trip.
  if (Number.isNaN(time.getTime()) || time.toISOString().slice(0, 10) !== value.slice(0, 10)) {
    throw new ParamError(name);
  }
  return time.toISOString();
}

/** @param {URLSearchParams} params @param {string} name @param {number} min @param {number} max @param {number} fallback */
function integer(params, name, min, max, fallback) {
  const value = params.get(name);
  if (value === null || value === '') return fallback;
  if (!/^\d{1,9}$/.test(value)) throw new ParamError(name);
  const n = Number(value);
  if (n < min || n > max) throw new ParamError(name);
  return n;
}

/**
 * Checks the search parameters and returns the SearchQuery for the store
 * (contracts §7), with limit and offset always set.
 * @param {URLSearchParams} params
 * @returns {import('../contracts.js').SearchQuery & {limit: number, offset: number}}
 */
export function parseSearch(params) {
  for (const name of new Set(params.keys())) {
    if (!PARAM_NAMES.includes(name) || params.getAll(name).length > 1) throw new ParamError(name);
  }

  /** @type {Record<string, any>} */
  const query = {};
  const set = (key, value) => { if (value !== undefined) query[key] = value; };

  set('q', text(params, 'q', 200));
  set('author', text(params, 'author', 256));
  set('lang', ((value) => {
    if (value === undefined) return undefined;
    if (!LANG.test(value)) throw new ParamError('lang');
    return value;
  })(text(params, 'lang', 35)));
  set('tag', ((value) => {
    if (value === undefined) return undefined;
    const tag = value.replace(/^#/, '').toLowerCase();
    if (tag === '' || /\s/.test(tag)) throw new ParamError('tag');
    return tag;
  })(text(params, 'tag', 101)));

  const source = text(params, 'source', 20);
  if (source !== undefined) {
    if (!SOURCES.includes(/** @type {any} */ (source))) throw new ParamError('source');
    query.source = source;
  }

  const sort = text(params, 'sort', 10);
  if (sort !== undefined) {
    if (!SORTS.includes(sort)) throw new ParamError('sort');
    query.sort = sort;
  }

  set('since', instant(params, 'since'));
  set('until', instant(params, 'until'));
  if (query.since !== undefined && query.until !== undefined && query.since > query.until) {
    throw new ParamError('until');
  }

  query.limit = integer(params, 'limit', 1, MAX_LIMIT, DEFAULT_LIMIT);
  query.offset = integer(params, 'offset', 0, MAX_OFFSET, 0);
  return /** @type {any} */ (query);
}
