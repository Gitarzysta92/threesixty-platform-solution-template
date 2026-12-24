#!/usr/bin/env node
// Command line of the collector. Owned by the CLI (docs/contracts.md section 9).
//
// The real parts (store, HTTP client, sources, web server) are loaded lazily, so `search`
// does not load the network code. Tests pass `io.parts` with fakes. This file never reads
// environment variables for transport settings and never imports src/http/testing.js.

import { parseArgs } from 'node:util';
import { createWriteStream, realpathSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { once } from 'node:events';
import { finished } from 'node:stream/promises';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXIT, SOURCES, ConfigError } from './contracts.js';
import { loadConfig, DEFAULT_DATABASE } from './config/index.js';
import { runCollect, watchLoop, exitCodeFor } from './collector/index.js';
import { exportPosts, FORMATS } from './export/index.js';

/** @typedef {import('./contracts.js').SearchQuery} SearchQuery */
/** @typedef {import('./contracts.js').Store} Store */
/** @typedef {import('./contracts.js').Summary} Summary */
/** @typedef {import('./collector/index.js').RunSummary} RunSummary */

/**
 * @typedef {object} Parts
 * @property {(file: string) => Store} openStore
 * @property {(options: object) => import('./contracts.js').HttpClient} createHttpClient
 * @property {Record<string, import('./contracts.js').Source>} sources
 * @property {(options: object) => import('node:http').Server} createWebServer
 */

/**
 * @typedef {object} RunIo
 * @property {{write(s: string): unknown}} [stdout]
 * @property {{write(s: string): unknown}} [stderr]
 * @property {AbortSignal} [signal]          stops watch and serve cleanly
 * @property {Parts} [parts]                 injected parts (tests); default: the real modules
 * @property {() => Date} [now]
 */

export const USAGE = `usage: social-collector <command> [options]

  collect --config FILE            fetch every source once and store the posts
  watch   --config FILE            collect every intervalSeconds until SIGINT or SIGTERM
  search  [--q WORDS] [--source S] [--author A] [--tag T] [--lang L]
          [--since ISO] [--until ISO] [--sort new|old|likes] [--limit N] [--json] [--db FILE]
  export  [--format jsonl|csv] [search filters] [--out FILE] [--db FILE]
  prune   --older-than 30d|12h|2w|ISO-DATE [--db FILE]
  prune   --author NAME [--source S] [--db FILE]
  stats   [--db FILE]
  serve   [--port 8080] [--host 127.0.0.1] [--db FILE]

exit codes: 0 ok, 1 some sources failed, 2 usage or config error, 3 all sources failed
`;

/** Usage mistakes: printed with the usage text, exit 2. */
class UsageError extends Error {}

const STR = { type: 'string' };
const FILTERS = {
  q: STR, source: STR, author: STR, tag: STR, lang: STR, since: STR, until: STR, sort: STR, limit: STR,
};
const DB = { db: STR };

/** @type {Record<string, {options: Record<string, any>, run: (values: Record<string, any>, io: Required<Pick<RunIo, 'stdout'|'stderr'|'signal'|'now'>> & {parts?: Parts}) => Promise<number>}>} */
const COMMANDS = {
  collect: { options: { config: STR, json: { type: 'boolean' } }, run: cmdCollect },
  watch: { options: { config: STR, json: { type: 'boolean' } }, run: cmdWatch },
  search: { options: { ...FILTERS, ...DB, json: { type: 'boolean' } }, run: cmdSearch },
  export: { options: { ...FILTERS, ...DB, format: STR, out: STR }, run: cmdExport },
  prune: { options: { 'older-than': STR, author: STR, source: STR, ...DB }, run: cmdPrune },
  stats: { options: { ...DB, json: { type: 'boolean' } }, run: cmdStats },
  serve: { options: { port: STR, host: STR, ...DB }, run: cmdServe },
};

/**
 * Runs one command line. Returns the exit code; never calls process.exit.
 * @param {string[]} argv  the arguments after the program name
 * @param {RunIo} [io]
 * @returns {Promise<number>}
 */
export async function run(argv, io = {}) {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  const full = {
    stdout, stderr,
    signal: io.signal ?? new AbortController().signal,
    now: io.now ?? (() => new Date()),
    parts: io.parts,
  };
  const [command, ...rest] = argv;
  if (command === undefined || command === '--help' || command === '-h' || command === 'help') {
    (command === undefined ? stderr : stdout).write(USAGE);
    return command === undefined ? EXIT.USAGE : EXIT.OK;
  }
  const spec = Object.hasOwn(COMMANDS, command) ? COMMANDS[command] : undefined;
  if (!spec) {
    stderr.write(`unknown command ${JSON.stringify(command.slice(0, 40))}\n\n${USAGE}`);
    return EXIT.USAGE;
  }

  let values;
  try {
    ({ values } = parseArgs({ args: rest, options: spec.options, strict: true, allowPositionals: false }));
  } catch (err) {
    stderr.write(`${/** @type {Error} */ (err).message}\n\n${USAGE}`);
    return EXIT.USAGE;
  }

  try {
    return await spec.run(values, full);
  } catch (err) {
    if (err instanceof UsageError) {
      stderr.write(`${err.message}\n\n${USAGE}`);
      return EXIT.USAGE;
    }
    if (err instanceof ConfigError) {
      stderr.write(`${err.message}\n`);
      return EXIT.USAGE;
    }
    // The reader of our output went away (`export | head`): not a failure.
    if (/** @type {any} */ (err)?.code === 'EPIPE') return EXIT.OK;
    // Anything else (store, file system, a bug) is not a usage error: exit 1, message only.
    stderr.write(`error: ${err instanceof Error ? err.message : String(err)}\n`);
    return EXIT.PARTIAL;
  }
}

/** The real parts, loaded when a command needs them. */
export async function loadParts() {
  const [store, http, web, bluesky, mastodon, hackernews, feed] = await Promise.all([
    import('./store/index.js'),
    import('./http/index.js'),
    import('./web/index.js'),
    import('./sources/bluesky.js'),
    import('./sources/mastodon.js'),
    import('./sources/hackernews.js'),
    import('./sources/feeds.js'),
  ]);
  return {
    openStore: store.openStore,
    createHttpClient: http.createHttpClient,
    createWebServer: web.createWebServer,
    sources: {
      bluesky: bluesky.source,
      mastodon: mastodon.source,
      hackernews: hackernews.source,
      feed: feed.source,
    },
  };
}

/** @param {Required<Pick<RunIo, 'stdout'|'stderr'|'signal'|'now'>> & {parts?: Parts}} io */
async function partsOf(io) {
  return io.parts ?? loadParts();
}

/**
 * Opens the database, creating its folder first.
 * @param {Parts} parts
 * @param {string} file
 */
async function openDb(parts, file) {
  if (file !== ':memory:') await mkdir(dirname(file), { recursive: true });
  return parts.openStore(file);
}

/** @param {string} line */
const logLine = (line) => `${line}\n`;

/** @param {string} value */
function printable(value) {
  return value.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

// ---- collect and watch --------------------------------------------------

/** @param {Record<string, any>} values @param {any} io */
async function cmdCollect(values, io) {
  if (!values.config) throw new UsageError('collect needs --config FILE');
  const config = await loadConfig(values.config);
  const parts = await partsOf(io);
  const store = await openDb(parts, config.database);
  const http = parts.createHttpClient({
    userAgent: config.userAgent,
    minIntervalMs: config.minIntervalMs,
    timeoutMs: config.timeoutMs,
    maxBytes: config.maxBytes,
  });
  /** @type {RunSummary} */
  let summary;
  try {
    summary = await runCollect({
      config,
      store,
      http,
      sources: parts.sources,
      log: (message) => io.stderr.write(logLine(message)),
      now: io.now,
      signal: io.signal,
    });
  } finally {
    http.close();
    store.close();
  }
  if (values.json) io.stdout.write(logLine(JSON.stringify(summary)));
  else printSummary(summary, io);
  return exitCodeFor(summary);
}

/** @param {Record<string, any>} values @param {any} io */
async function cmdWatch(values, io) {
  if (!values.config) throw new UsageError('watch needs --config FILE');
  const config = await loadConfig(values.config);
  const parts = await partsOf(io);
  const store = await openDb(parts, config.database);
  const http = parts.createHttpClient({
    userAgent: config.userAgent,
    minIntervalMs: config.minIntervalMs,
    timeoutMs: config.timeoutMs,
    maxBytes: config.maxBytes,
  });
  io.stderr.write(logLine(`watching ${config.sources.length} sources every ${config.intervalSeconds} s; stop with SIGINT or SIGTERM`));
  try {
    await watchLoop({
      config,
      store,
      http,
      sources: parts.sources,
      log: (message) => io.stderr.write(logLine(message)),
      now: io.now,
      signal: io.signal,
      onSummary: (summary) => (values.json
        ? io.stdout.write(logLine(JSON.stringify(summary)))
        : printSummary(summary, io)),
    });
  } finally {
    http.close();
    store.close();
  }
  io.stderr.write(logLine('stopped'));
  return EXIT.OK;
}

/**
 * Stdout: one line per source. Stderr: the error of each failed source.
 * @param {RunSummary} summary
 * @param {{stdout: {write(s: string): unknown}, stderr: {write(s: string): unknown}}} io
 */
function printSummary(summary, io) {
  for (const s of summary.sources) {
    if (s.ok) {
      io.stdout.write(logLine(`ok    ${s.name}  fetched ${s.fetched}  inserted ${s.inserted}  updated ${s.updated}`));
    } else {
      io.stdout.write(logLine(`FAIL  ${s.name}`));
      io.stderr.write(logLine(`${s.name}: ${printable(s.error ?? 'unknown error')}`));
    }
  }
  const failed = summary.sources.filter((s) => !s.ok).length;
  const stopped = summary.aborted ? ', stopped by signal' : '';
  io.stdout.write(logLine(`${summary.sources.length - failed} of ${summary.sources.length} sources ok${stopped}`));
}

// ---- search, export, prune, stats, serve -------------------------------

/**
 * @param {Record<string, any>} values
 * @returns {SearchQuery}
 */
export function queryFrom(values) {
  /** @type {SearchQuery} */
  const query = {};
  if (values.q !== undefined) query.q = values.q;
  if (values.author !== undefined) query.author = values.author;
  if (values.tag !== undefined) query.tag = values.tag.replace(/^#/, '').toLowerCase();
  if (values.lang !== undefined) query.lang = values.lang;
  if (values.source !== undefined) {
    if (!SOURCES.includes(values.source)) throw new UsageError(`--source must be one of ${SOURCES.join(', ')}`);
    query.source = values.source;
  }
  if (values.since !== undefined) query.since = isoArg('--since', values.since);
  if (values.until !== undefined) query.until = isoArg('--until', values.until);
  if (values.sort !== undefined) {
    if (!['new', 'old', 'likes'].includes(values.sort)) throw new UsageError('--sort must be new, old or likes');
    query.sort = values.sort;
  }
  if (values.limit !== undefined) query.limit = intArg('--limit', values.limit, 1, 200);
  return query;
}

/** @param {string} flag @param {string} value */
function isoArg(flag, value) {
  const time = Date.parse(value);
  if (!/^\d{4}-\d{2}-\d{2}/.test(value) || Number.isNaN(time)) throw new UsageError(`${flag} needs an ISO date, e.g. 2025-01-02`);
  return new Date(time).toISOString();
}

/** @param {string} flag @param {string} value @param {number} min @param {number} max */
function intArg(flag, value, min, max) {
  const n = /^\d+$/.test(value) ? Number(value) : NaN;
  if (!Number.isSafeInteger(n) || n < min || n > max) throw new UsageError(`${flag} must be a whole number from ${min} to ${max}`);
  return n;
}

/**
 * "30d", "12h", "2w" or an ISO date -> the cutoff as ISO. Posts created before it are removed.
 * @param {string} value
 * @param {Date} now
 */
export function cutoffFrom(value, now) {
  const m = /^(\d{1,6})([hdw])$/.exec(value);
  if (m) {
    const n = Number(m[1]);
    if (n < 1) throw new UsageError('--older-than needs a number of at least 1');
    const unit = { h: 3_600_000, d: 86_400_000, w: 604_800_000 }[/** @type {'h'|'d'|'w'} */ (m[2])];
    return new Date(now.getTime() - n * unit).toISOString();
  }
  return isoArg('--older-than', value);
}

/** @param {Record<string, any>} values @param {any} io */
async function cmdSearch(values, io) {
  const query = queryFrom(values);
  const parts = await partsOf(io);
  const store = await openDb(parts, values.db ?? DEFAULT_DATABASE);
  try {
    const result = store.search({ ...query, limit: query.limit ?? 50 });
    if (values.json) {
      io.stdout.write(logLine(JSON.stringify(result, null, 2)));
      return EXIT.OK;
    }
    io.stdout.write(logLine(`${result.total} posts match, showing ${result.items.length}`));
    for (const post of result.items) {
      const text = printable(post.text.length > 200 ? `${post.text.slice(0, 200)}...` : post.text);
      io.stdout.write(logLine(`\n${post.createdAt}  ${post.source}  ${printable(post.author)}  ${printable(post.url)}`));
      io.stdout.write(logLine(`  ${text}`));
      io.stdout.write(logLine(`  likes ${post.counts.likes}  reposts ${post.counts.reposts}  replies ${post.counts.replies}${post.tags.length ? `  tags ${post.tags.map((t) => printable(t)).join(' ')}` : ''}`));
    }
    return EXIT.OK;
  } finally {
    store.close();
  }
}

/** @param {Record<string, any>} values @param {any} io */
async function cmdExport(values, io) {
  const format = values.format ?? 'jsonl';
  if (!FORMATS.includes(format)) throw new UsageError(`--format must be one of ${FORMATS.join(', ')}`);
  const query = queryFrom(values);
  delete query.limit; // export takes every match; --limit does not apply
  const parts = await partsOf(io);
  const store = await openDb(parts, values.db ?? DEFAULT_DATABASE);
  const file = values.out;
  const out = file ? createWriteStream(file, { encoding: 'utf8' }) : io.stdout;
  let count = 0;
  try {
    count = await exportPosts({ posts: store.iterate(query), format, out: /** @type {any} */ (out) });
  } catch (err) {
    if (file) out.destroy();
    throw err;
  } finally {
    store.close();
  }
  if (file) {
    out.end();
    await finished(out);
    io.stderr.write(logLine(`exported ${count} posts to ${file}`));
  }
  return EXIT.OK;
}

/** @param {Record<string, any>} values @param {any} io */
async function cmdPrune(values, io) {
  const hasOlder = values['older-than'] !== undefined;
  const hasAuthor = values.author !== undefined;
  if (hasOlder === hasAuthor) throw new UsageError('prune needs exactly one of --older-than or --author');
  if (hasOlder && values.source !== undefined) throw new UsageError('--source only goes with --author');
  if (values.source !== undefined && !SOURCES.includes(values.source)) {
    throw new UsageError(`--source must be one of ${SOURCES.join(', ')}`);
  }
  const parts = await partsOf(io);
  const store = await openDb(parts, values.db ?? DEFAULT_DATABASE);
  try {
    if (hasOlder) {
      const cutoff = cutoffFrom(values['older-than'], io.now());
      const deleted = store.deleteOlderThan(cutoff);
      io.stdout.write(logLine(`deleted ${deleted} posts created before ${cutoff}`));
    } else {
      if (!values.author.trim()) throw new UsageError('--author needs a name');
      const deleted = store.deleteByAuthor(values.author, values.source);
      io.stdout.write(logLine(`deleted ${deleted} posts by ${printable(values.author)}`));
    }
    return EXIT.OK;
  } finally {
    store.close();
  }
}

/** @param {Record<string, any>} values @param {any} io */
async function cmdStats(values, io) {
  const parts = await partsOf(io);
  const store = await openDb(parts, values.db ?? DEFAULT_DATABASE);
  try {
    const s = store.stats();
    if (values.json) {
      io.stdout.write(logLine(JSON.stringify(s)));
      return EXIT.OK;
    }
    io.stdout.write(logLine(`posts     ${s.total}`));
    io.stdout.write(logLine(`authors   ${s.authors}`));
    io.stdout.write(logLine(`oldest    ${s.oldest ?? '-'}`));
    io.stdout.write(logLine(`newest    ${s.newest ?? '-'}`));
    for (const [source, count] of Object.entries(s.bySource)) {
      io.stdout.write(logLine(`  ${printable(source)}: ${count}`));
    }
    return EXIT.OK;
  } finally {
    store.close();
  }
}

/** @param {Record<string, any>} values @param {any} io */
async function cmdServe(values, io) {
  const port = values.port === undefined ? 8080 : intArg('--port', values.port, 0, 65535);
  const host = values.host ?? '127.0.0.1';
  if (host === '') throw new UsageError('--host needs an address');
  const parts = await partsOf(io);
  const store = await openDb(parts, values.db ?? DEFAULT_DATABASE);
  const server = parts.createWebServer({ store, host, port });
  try {
    server.listen(port, host);
    await once(server, 'listening');
    const address = server.address();
    const shown = typeof address === 'object' && address !== null
      ? `${address.family === 'IPv6' ? `[${address.address}]` : address.address}:${address.port}`
      : `${host}:${port}`;
    io.stdout.write(logLine(`listening on http://${shown}`));
    if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') {
      io.stderr.write(logLine(`warning: serving on ${printable(host)}, reachable from the network`));
    }
    if (!io.signal.aborted) {
      await new Promise((resolve) => io.signal.addEventListener('abort', resolve, { once: true }));
    }
    await closeServer(server);
    io.stderr.write(logLine('stopped'));
    return EXIT.OK;
  } finally {
    if (server.listening) await closeServer(server);
    store.close();
  }
}

/** @param {import('node:http').Server} server */
async function closeServer(server) {
  const closed = new Promise((resolve) => server.close(resolve));
  server.closeIdleConnections?.();
  server.closeAllConnections?.();
  await closed;
}

// ---- entry point --------------------------------------------------------

function isEntryPoint() {
  const script = process.argv[1];
  if (!script) return false;
  try {
    return realpathSync(script) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  const controller = new AbortController();
  let signals = 0;
  const stop = () => {
    signals += 1;
    if (signals > 1) process.exit(130);
    controller.abort();
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  run(process.argv.slice(2), { signal: controller.signal }).then((code) => {
    process.exitCode = code;
  }, (err) => {
    // The reader of our output went away (`export | head`): that is not a failure.
    if (/** @type {any} */ (err)?.code === 'EPIPE') {
      process.exitCode = EXIT.OK;
      return;
    }
    process.stderr.write(`error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = EXIT.PARTIAL;
  });
}
