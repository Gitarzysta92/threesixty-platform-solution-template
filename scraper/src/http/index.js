// HTTP client of the collector: one queue per host name, pauses, Retry-After and rate-limit
// headers, retries, timeouts, size limits, an address check on every hop, manual redirects.
// Public surface: createHttpClient (see docs/contracts.md section 5).

import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import {
  DEFAULT_MAX_BYTES, DEFAULT_MIN_INTERVAL_MS, DEFAULT_TIMEOUT_MS, DEFAULT_USER_AGENT,
  BlockedAddressError, CollectorError, ConfigError, HttpStatusError, ParseError,
  SizeLimitError, TimeoutError,
} from '../contracts.js';
import { resolveChecked } from './address.js';
import { readHostMap } from './hooks.js';

/** @typedef {import('../contracts.js').HttpClient} HttpClient */
/** @typedef {import('../contracts.js').HttpResponse} HttpResponse */

const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const DEFAULT_ACCEPT = 'application/json, application/atom+xml, application/rss+xml, application/xml;q=0.9, text/xml;q=0.9, */*;q=0.1';
const DEFAULT_MAX_WAIT_MS = 60_000;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_BACKOFF_MS = 200;

/**
 * @param {unknown} value
 * @param {string} name
 * @param {{min: number, integer?: boolean}} rule
 */
function checkNumber(value, name, rule) {
  if (typeof value !== 'number' || Number.isNaN(value) || value < rule.min ||
      (rule.integer && !Number.isInteger(value))) {
    throw new ConfigError(`http option ${name} must be ${rule.integer ? 'an integer' : 'a number'} >= ${rule.min}`);
  }
  return value;
}

/**
 * @param {Partial<Options>} options
 * @returns {Required<Options>}
 */
function normaliseOptions(options) {
  const userAgent = options.userAgent ?? DEFAULT_USER_AGENT;
  if (typeof userAgent !== 'string' || userAgent.trim() === '' || /[\r\n]/.test(userAgent)) {
    throw new ConfigError('http option userAgent must be a non-empty single-line string');
  }
  return {
    userAgent,
    minIntervalMs: checkNumber(options.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS, 'minIntervalMs', { min: 0 }),
    timeoutMs: checkNumber(options.timeoutMs ?? DEFAULT_TIMEOUT_MS, 'timeoutMs', { min: 1 }),
    maxBytes: checkNumber(options.maxBytes ?? DEFAULT_MAX_BYTES, 'maxBytes', { min: 1, integer: true }),
    maxRetries: checkNumber(options.maxRetries ?? DEFAULT_MAX_RETRIES, 'maxRetries', { min: 0, integer: true }),
    maxWaitMs: checkNumber(options.maxWaitMs ?? DEFAULT_MAX_WAIT_MS, 'maxWaitMs', { min: 0 }),
    backoffMs: checkNumber(options.backoffMs ?? DEFAULT_BACKOFF_MS, 'backoffMs', { min: 0 }),
  };
}

/**
 * @typedef {object} Options
 * @property {string} [userAgent]
 * @property {number} [minIntervalMs]  pause between the end of one request and the start of the next to the same host
 * @property {number} [timeoutMs]      whole attempt: connect, headers and body
 * @property {number} [maxBytes]       body limit
 * @property {number} [maxRetries]     retries per get() call, for 429/503 with a wait, 5xx, timeouts and network errors
 * @property {number} [maxWaitMs]      longest wait accepted from Retry-After or a rate-limit reset
 * @property {number} [backoffMs]      base of the 5xx backoff (200, 400, ...)
 */

/**
 * @typedef {object} HostState
 * @property {Promise<void>} tail     settles when the last queued request has released the host
 * @property {number} nextAt          earliest start of the next request (ms since epoch)
 * @property {number} refuseUntil     while in the future, requests are not sent (reset too far away)
 * @property {number} refuseWaitMs    wait reported with that refusal
 */

/** @param {string} [message] */
function abortedError(message = 'request aborted') {
  return new CollectorError('aborted', message);
}

/** Resolves when `promise` settles or throws when the signal aborts first. */
function abortable(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortedError());
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortedError());
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener('abort', onAbort); resolve(value); },
      (error) => { signal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
}

/** @param {number} ms @param {AbortSignal} [signal] */
function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortedError());
    const onAbort = () => { clearTimeout(timer); reject(abortedError()); };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(undefined);
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Seconds (integer) or an HTTP date, as milliseconds from now.
 * @param {string | undefined} value
 * @param {number} now
 */
function parseRetryAfter(value, now) {
  if (value === undefined) return undefined;
  const s = value.trim();
  if (/^\d+$/.test(s)) return Number(s) * 1000;
  const t = Date.parse(s);
  return Number.isNaN(t) ? undefined : Math.max(0, t - now);
}

/**
 * A rate-limit reset: seconds from now, Unix seconds (large values), or a date.
 * @param {string | undefined} value
 * @param {number} now
 */
function parseReset(value, now) {
  if (value === undefined) return undefined;
  const s = value.trim();
  if (/^\d+(\.\d+)?$/.test(s)) {
    const n = Number(s);
    return Math.max(0, Math.round(n > 1e9 ? n * 1000 - now : n * 1000));
  }
  const t = Date.parse(s);
  return Number.isNaN(t) ? undefined : Math.max(0, t - now);
}

/** @param {Record<string, string>} headers */
function parseNumberHeader(headers, ...names) {
  for (const name of names) {
    const v = headers[name];
    if (v !== undefined && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  }
  return undefined;
}

/** @param {Record<string, string>} headers */
function headerValue(headers, ...names) {
  for (const name of names) if (headers[name] !== undefined) return headers[name];
  return undefined;
}

/**
 * Wait the server asked for, if any: Retry-After first, then the rate-limit reset.
 * @param {Record<string, string>} headers
 * @param {number} now
 */
function serverWaitMs(headers, now) {
  const retryAfter = parseRetryAfter(headerValue(headers, 'retry-after'), now);
  if (retryAfter !== undefined) return retryAfter;
  return parseReset(headerValue(headers, 'ratelimit-reset', 'x-ratelimit-reset'), now);
}

/**
 * @param {import('node:http').IncomingHttpHeaders} raw
 * @returns {Record<string, string>}
 */
function normaliseHeaders(raw) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const [name, value] of Object.entries(raw)) {
    if (value === undefined || name === 'set-cookie') continue; // cookies are never kept
    out[name.toLowerCase()] = Array.isArray(value) ? value.join(', ') : String(value);
  }
  return out;
}

/** Makes the address check the only lookup: the socket connects to the address checked above. */
function pinnedLookup(address, family) {
  return (_hostname, options, callback) => {
    if (options && options.all) callback(null, [{ address, family }]);
    else callback(null, address, family);
  };
}

/** @param {string} hostname */
function bareHost(hostname) {
  return hostname.replace(/^\[/, '').replace(/\]$/, '');
}

/**
 * Parses a URL the client may request. Only http and https, no credentials.
 * @param {string} input
 * @returns {URL}
 */
function parseTarget(input) {
  let url;
  try {
    url = new URL(input);
  } catch (cause) {
    throw new ConfigError(`not a URL: ${String(input).slice(0, 200)}`, { cause });
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new BlockedAddressError(`scheme ${url.protocol} is not allowed`);
  }
  if (url.username !== '' || url.password !== '') {
    throw new BlockedAddressError('credentials in a URL are not allowed');
  }
  if (bareHost(url.hostname) === '') throw new ConfigError('URL without host');
  return url;
}

/**
 * One request to `dest` connected to `address`. The body is read only for 2xx answers;
 * other answers are returned without body. Limits: whole attempt timeout, body size.
 * @param {URL} dest
 * @param {{address: string, family: number}} pinned
 * @param {{headers: Record<string, string>, maxBytes: number, timeoutMs: number, signal: AbortSignal}} opts
 * @returns {Promise<{status: number, headers: Record<string, string>, body: Buffer | null}>}
 */
function requestOnce(dest, pinned, opts) {
  const { headers, maxBytes, timeoutMs, signal } = opts;
  const transport = dest.protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    let settled = false;
    /** @type {import('node:http').ClientRequest | undefined} */
    let req;
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer;
    const finish = (/** @type {unknown} */ error, /** @type {any} */ value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      if (error) reject(error);
      else resolve(value);
    };
    const onAbort = () => { finish(abortedError()); req?.destroy(); };
    const networkError = (/** @type {Error} */ e) => new CollectorError('network', `request to ${dest.host} failed: ${e.message}`, { cause: e });

    if (signal.aborted) return onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => {
      finish(new TimeoutError(`no complete answer from ${dest.host} within ${timeoutMs} ms`));
      req?.destroy();
    }, timeoutMs);

    req = transport(dest, {
      method: 'GET',
      headers,
      agent: false,
      lookup: pinnedLookup(pinned.address, pinned.family),
    }, (res) => {
      const status = res.statusCode ?? 0;
      const resHeaders = normaliseHeaders(res.headers);
      if (status < 200 || status >= 300) {
        res.resume();
        finish(null, { status, headers: resHeaders, body: null });
        return;
      }
      const declared = resHeaders['content-length'];
      if (declared !== undefined && Number(declared) > maxBytes) {
        res.destroy();
        finish(new SizeLimitError(`body of ${dest.host} is larger than ${maxBytes} bytes (Content-Length)`));
        return;
      }
      /** @type {Buffer[]} */
      const chunks = [];
      let total = 0;
      res.on('data', (/** @type {Buffer} */ chunk) => {
        total += chunk.length;
        if (total > maxBytes) {
          res.destroy();
          finish(new SizeLimitError(`body of ${dest.host} is larger than ${maxBytes} bytes`));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => finish(null, { status, headers: resHeaders, body: Buffer.concat(chunks, total) }));
      res.on('error', (e) => finish(networkError(e)));
      res.on('close', () => { if (!res.complete) finish(networkError(new Error('connection closed early'))); });
    });
    req.on('error', (e) => finish(networkError(e)));
    req.end();
  });
}

/**
 * @param {Partial<Options>} [options]
 * @returns {HttpClient}
 */
export function createHttpClient(options = {}) {
  const cfg = normaliseOptions(options);
  /** @type {Map<string, HostState>} */
  const hosts = new Map();
  /** @type {Set<AbortController>} */
  const active = new Set();
  let closed = false;

  /** @param {string} name */
  function hostState(name) {
    let state = hosts.get(name);
    if (!state) {
      state = { tail: Promise.resolve(), nextAt: 0, refuseUntil: 0, refuseWaitMs: 0 };
      hosts.set(name, state);
    }
    return state;
  }

  /**
   * Queue of one host: waits for the previous request to finish, then for the pause,
   * then runs `fn`. The slot is released in every case, after the previous request ended.
   * @template T
   * @param {HostState} state
   * @param {AbortSignal} signal
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  async function inSlot(state, signal, fn) {
    const previous = state.tail;
    /** @type {() => void} */
    let release = () => {};
    state.tail = new Promise((resolve) => { release = resolve; });
    let acquired = false;
    try {
      await abortable(previous, signal);
      acquired = true;
      const pause = state.nextAt - Date.now();
      if (pause > 0) await sleep(pause, signal);
      return await fn();
    } finally {
      if (acquired) {
        state.nextAt = Math.max(state.nextAt, Date.now() + cfg.minIntervalMs);
        release();
      } else {
        previous.then(release); // never let the next request overtake the one still running
      }
    }
  }

  /** @param {HostState} state @param {number} ms */
  function holdFor(state, ms) {
    state.nextAt = Math.max(state.nextAt, Date.now() + ms);
  }

  /**
   * Rate-limit headers: at 0 remaining, the next request waits for the reset. A reset too far
   * away is not waited for; the host is then refused until it passes.
   * @param {HostState} state @param {Record<string, string>} headers @param {number} now
   */
  function applyRateLimit(state, headers, now) {
    const remaining = parseNumberHeader(headers, 'ratelimit-remaining', 'x-ratelimit-remaining');
    if (remaining !== 0) return;
    const wait = parseReset(headerValue(headers, 'ratelimit-reset', 'x-ratelimit-reset'), now);
    if (wait === undefined || wait === 0) return;
    if (wait <= cfg.maxWaitMs) holdFor(state, wait);
    else {
      state.refuseUntil = now + wait;
      state.refuseWaitMs = wait;
    }
  }

  /**
   * One attempt against one hop: address check (or mapped test target), then the request.
   * @param {URL} logical  the URL as the caller and the redirects know it
   * @param {HostState} state
   * @param {{headers: Record<string, string>, maxBytes: number, timeoutMs: number, signal: AbortSignal}} opts
   */
  async function attempt(logical, state, opts) {
    if (state.refuseUntil > Date.now()) {
      throw new HttpStatusError(429, logical.href, { retryAfterMs: state.refuseUntil - Date.now() });
    }
    const mapped = readHostMap()?.get(logical.origin);
    /** @type {URL} */
    let dest = logical;
    if (mapped) dest = new URL(mapped.prefix + logical.pathname + logical.search, mapped.origin);
    // Loopback is allowed for a mapped target only: a redirect elsewhere on loopback is refused.
    const pinned = await resolveChecked(bareHost(dest.hostname), { allowLoopback: mapped !== undefined });
    const res = await requestOnce(dest, pinned, opts);
    applyRateLimit(state, res.headers, Date.now());
    return res;
  }

  /**
   * @param {string} url
   * @param {{headers?: Record<string, string>, maxBytes?: number, timeoutMs?: number, signal?: AbortSignal}} [callOptions]
   * @returns {Promise<HttpResponse>}
   */
  async function get(url, callOptions = {}) {
    if (closed) throw new CollectorError('closed', 'the HTTP client is closed');
    const headers = { 'user-agent': cfg.userAgent, accept: DEFAULT_ACCEPT };
    for (const [name, value] of Object.entries(callOptions.headers ?? {})) {
      if (name.toLowerCase() !== 'accept') throw new ConfigError(`request header ${name} is not allowed`);
      headers.accept = String(value);
    }
    const maxBytes = checkNumber(callOptions.maxBytes ?? cfg.maxBytes, 'maxBytes', { min: 1, integer: true });
    const timeoutMs = checkNumber(callOptions.timeoutMs ?? cfg.timeoutMs, 'timeoutMs', { min: 1 });

    const controller = new AbortController();
    active.add(controller);
    const onCallerAbort = () => controller.abort();
    if (callOptions.signal) {
      if (callOptions.signal.aborted) controller.abort();
      else callOptions.signal.addEventListener('abort', onCallerAbort, { once: true });
    }
    const signal = controller.signal;
    try {
      let current = parseTarget(url);
      const callHost = current.hostname; // DECISION §14: redirects only to this same host name
      let redirects = 0;
      let retries = 0;
      const canRetry = () => retries < cfg.maxRetries && !signal.aborted;
      for (;;) {
        const state = hostState(current.hostname);
        let res;
        try {
          res = await inSlot(state, signal, () => attempt(current, state, { headers, maxBytes, timeoutMs, signal }));
        } catch (error) {
          const code = /** @type {any} */ (error).code;
          if ((code === 'timeout' || code === 'network') && canRetry()) {
            retries += 1;
            holdFor(state, cfg.backoffMs * 2 ** (retries - 1));
            continue;
          }
          throw error;
        }

        const { status, headers: resHeaders } = res;
        if (status >= 200 && status < 300) {
          const body = (res.body ?? Buffer.alloc(0)).toString('utf8');
          return {
            status,
            headers: resHeaders,
            url: current.href,
            body,
            json() {
              try {
                return JSON.parse(body);
              } catch (cause) {
                throw new ParseError(`invalid JSON from ${current.host}`, { cause });
              }
            },
          };
        }

        const location = resHeaders.location;
        if (REDIRECT_STATUSES.has(status) && location !== undefined) {
          if (redirects >= MAX_REDIRECTS) throw new CollectorError('too_many_redirects', `more than ${MAX_REDIRECTS} redirects from ${url}`);
          redirects += 1;
          let next;
          try {
            next = new URL(location, current);
          } catch (cause) {
            throw new BlockedAddressError('redirect to an invalid URL', { cause });
          }
          if (next.hostname !== callHost) {
            throw new BlockedAddressError(`redirect from ${callHost} to ${next.hostname} is not followed; configure ${next.href} as the URL`);
          }
          current = parseTarget(next.href); // checked again at the next attempt
          continue;
        }

        const now = Date.now();
        const wait = serverWaitMs(resHeaders, now);
        const isRetryableStatus = status === 429 || status >= 500;
        if (isRetryableStatus && wait !== undefined) {
          // 429 or 5xx that says when: wait as told, or stop if the wait is too long
          if (wait <= cfg.maxWaitMs && canRetry()) {
            retries += 1;
            holdFor(state, wait);
            continue;
          }
          throw new HttpStatusError(status, current.href, { retryAfterMs: wait });
        }
        if (status >= 500 && canRetry()) {
          retries += 1;
          holdFor(state, cfg.backoffMs * 2 ** (retries - 1));
          continue;
        }
        // 401, 403, 429 without a wait, other 4xx, 5xx out of retries: never worked around
        throw new HttpStatusError(status, current.href, wait === undefined ? {} : { retryAfterMs: wait });
      }
    } finally {
      callOptions.signal?.removeEventListener('abort', onCallerAbort);
      active.delete(controller);
    }
  }

  function close() {
    closed = true;
    for (const controller of active) controller.abort();
    active.clear();
    hosts.clear();
  }

  return { get, close };
}
