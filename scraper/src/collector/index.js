// runCollect (one pass over the configured sources) and watchLoop (repeat until stopped).
// Owned by the CLI (docs/contracts.md section 8).

import { CollectorError, EXIT } from '../contracts.js';

/** @typedef {import('../contracts.js').SourceSpec} SourceSpec */
/** @typedef {import('../contracts.js').SourceResult} SourceResult */
/** @typedef {import('../contracts.js').Summary} Summary */
/** @typedef {import('../contracts.js').Store} Store */
/** @typedef {import('../contracts.js').HttpClient} HttpClient */
/** @typedef {import('../contracts.js').Source} Source */
/** @typedef {import('../config/index.js').Config} Config */

/**
 * @typedef {object} RunOptions
 * @property {Config} config
 * @property {Store} store
 * @property {HttpClient} http
 * @property {Record<string, Source>} sources   registry by source type
 * @property {(message: string) => void} [log]
 * @property {() => Date} [now]
 * @property {AbortSignal} [signal]
 */

/**
 * @typedef {Summary & {aborted: boolean}} RunSummary  `aborted` is true when a signal stopped the run
 */

/**
 * Human label of a configured source, e.g. `bluesky:example.bsky.social`.
 * @param {SourceSpec} spec
 * @returns {string}
 */
export function sourceLabel(spec) {
  switch (spec.type) {
    case 'bluesky':
      return `bluesky:${spec.actor}`;
    case 'mastodon': {
      let host = spec.instance;
      try { host = new URL(spec.instance).host; } catch { /* keep the raw value */ }
      return spec.hashtag !== undefined ? `mastodon:${host}#${spec.hashtag}` : `mastodon:${host}@${spec.account}`;
    }
    case 'hackernews':
      return spec.mode === 'search' ? `hackernews:search:${spec.query}` : `hackernews:${spec.mode}`;
    case 'feed':
      return `feed:${spec.url}`;
    default:
      return `unknown:${/** @type {any} */ (spec).type}`;
  }
}

/**
 * One line for a failure: the error code and message, never a stack.
 * @param {unknown} err
 */
function describe(err) {
  if (err instanceof CollectorError) return `${err.code}: ${err.message}`;
  if (err instanceof Error) return `error: ${err.message}`;
  return `error: ${String(err)}`;
}

/**
 * Runs every configured source once, one after the other. A failing source is recorded
 * and the next one still runs. Posts are stored right after their source returns.
 * @param {RunOptions} options
 * @returns {Promise<RunSummary>}
 */
export async function runCollect({ config, store, http, sources, log = () => {}, now = () => new Date(), signal }) {
  const startedAt = now().toISOString();
  /** @type {SourceResult[]} */
  const results = [];
  let aborted = false;

  for (const spec of config.sources) {
    if (signal?.aborted) { aborted = true; break; }
    const name = sourceLabel(spec);
    const result = await runOne({ spec, name, store, http, sources, log, now, signal });
    results.push(result);
    if (!result.ok && signal?.aborted) { aborted = true; break; }
  }

  const ok = !aborted && results.every((r) => r.ok);
  return {
    startedAt,
    finishedAt: now().toISOString(),
    ok,
    aborted,
    sources: results,
  };
}

/**
 * @param {object} args
 * @param {SourceSpec} args.spec
 * @param {string} args.name
 * @param {Store} args.store
 * @param {HttpClient} args.http
 * @param {Record<string, Source>} args.sources
 * @param {(message: string) => void} args.log
 * @param {() => Date} args.now
 * @param {AbortSignal | undefined} args.signal
 * @returns {Promise<SourceResult>}
 */
async function runOne({ spec, name, store, http, sources, log, now, signal }) {
  const failed = (/** @type {unknown} */ err) => ({
    name, ok: false, fetched: 0, inserted: 0, updated: 0,
    error: signal?.aborted ? 'aborted: stopped by signal' : describe(err),
  });

  const source = Object.hasOwn(sources, spec.type) ? sources[spec.type] : undefined;
  if (!source) return failed(new CollectorError('config', `no source for type ${spec.type}`));

  let posts;
  try {
    posts = await source.collect(spec, {
      http,
      signal,
      log: (message) => log(`${name}: ${message}`),
      now,
    });
  } catch (err) {
    return failed(err);
  }
  if (!Array.isArray(posts)) return failed(new CollectorError('parse', 'source returned no list of posts'));

  try {
    const { inserted, updated } = store.upsertPosts(posts);
    return { name, ok: true, fetched: posts.length, inserted, updated };
  } catch (err) {
    return failed(err);
  }
}

/**
 * Waits `ms` milliseconds, or until the signal aborts. Never throws.
 * @param {number} ms
 * @param {AbortSignal} [signal]
 * @returns {Promise<void>}
 */
export function abortableSleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

/**
 * Runs a pass now, then again `intervalSeconds` after each pass ends, until the signal aborts.
 * A pass that fails does not stop the loop. The pass in progress finishes its store write
 * when the signal aborts; a source waiting for HTTP is woken by the signal.
 * @param {RunOptions & {
 *   signal: AbortSignal,
 *   sleep?: (ms: number, signal: AbortSignal) => Promise<void>,
 *   onSummary?: (summary: RunSummary) => void,
 * }} options
 * @returns {Promise<number>} number of passes run
 */
export async function watchLoop(options) {
  const { signal, onSummary, config } = options;
  const sleep = options.sleep ?? abortableSleep;
  const intervalMs = Math.max(60, config.intervalSeconds) * 1000;
  let passes = 0;
  while (!signal.aborted) {
    const summary = await runCollect(options);
    passes += 1;
    onSummary?.(summary);
    if (signal.aborted) break;
    await sleep(intervalMs, signal);
  }
  return passes;
}

/**
 * Exit code of one run: 0 all ok, 1 some failed (or stopped), 3 nothing succeeded.
 * @param {Summary} summary
 * @returns {number}
 */
export function exitCodeFor(summary) {
  if (summary.ok) return EXIT.OK;
  const anyOk = summary.sources.some((s) => s.ok);
  if (!anyOk && summary.sources.length > 0) return EXIT.ALL_FAILED;
  return EXIT.PARTIAL;
}
