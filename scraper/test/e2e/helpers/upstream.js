// One node:http server standing in for every upstream. Each upstream has a path prefix
// (/bsky, /masto, /hn-fb, /hn-algolia, /feed); the CLI reaches it through the test host map.
// Records every request, the time it started and ended, and the most requests in flight per prefix.

import { createServer } from 'node:http';

/**
 * @typedef {object} Answer
 * @property {number} [status]              default 200
 * @property {Record<string, string>} [headers]
 * @property {string} [body]                default ''
 * @property {number} [delayMs]             hold the answer this long (to see overlaps)
 *
 * @typedef {object} Hit
 * @property {string} prefix                '/bsky', ...
 * @property {string} path                  the path after the prefix, with the query
 * @property {string} method
 * @property {string | undefined} host      the Host header the CLI sent
 * @property {number} start                 ms, when the request arrived
 * @property {number} end                   ms, when the answer was finished (0 while open)
 */

/** @param {Record<string, unknown>} obj */
const json = (obj) => JSON.stringify(obj);

export async function startUpstream() {
  /** @type {Map<string, (hit: Hit & {n: number}) => Answer | Promise<Answer>>} */
  const handlers = new Map();
  /** @type {Hit[]} */
  const hits = [];
  /** @type {Map<string, number>} */
  const inFlight = new Map();
  /** @type {Map<string, number>} */
  const maxInFlight = new Map();
  const t0 = performance.now();
  const now = () => performance.now() - t0;

  const server = createServer(async (req, res) => {
    const url = req.url ?? '/';
    const prefix = `/${url.slice(1).split(/[/?]/)[0]}`;
    const path = url.slice(prefix.length) || '/';
    const hit = { prefix, path, method: req.method ?? 'GET', host: req.headers.host, start: now(), end: 0 };
    hits.push(hit);
    const current = (inFlight.get(prefix) ?? 0) + 1;
    inFlight.set(prefix, current);
    maxInFlight.set(prefix, Math.max(maxInFlight.get(prefix) ?? 0, current));
    req.resume(); // drain any body
    const done = () => {
      inFlight.set(prefix, (inFlight.get(prefix) ?? 1) - 1);
      hit.end = now();
    };
    res.on('close', done);

    const handler = handlers.get(prefix);
    const n = hits.filter((h) => h.prefix === prefix).length;
    /** @type {Answer} */
    const answer = handler
      ? await handler({ ...hit, n })
      : { status: 404, headers: { 'content-type': 'application/json' }, body: json({ error: 'no route in fake' }) };
    if (answer.delayMs) await new Promise((resolve) => setTimeout(resolve, answer.delayMs));
    if (res.destroyed) return;
    res.writeHead(answer.status ?? 200, { 'content-type': 'application/json', ...answer.headers });
    res.end(answer.body ?? '');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());

  return {
    port,
    /** Answer every request to `prefix` with `handler` (replaces an earlier one). */
    on(prefix, handler) {
      handlers.set(prefix, handler);
    },
    /** Requests seen for `prefix` (or all), in arrival order. */
    hits(prefix) {
      return prefix === undefined ? hits.slice() : hits.filter((h) => h.prefix === prefix);
    },
    /** The most requests that were open at once for `prefix`. */
    maxInFlight(prefix) {
      return maxInFlight.get(prefix) ?? 0;
    },
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/** The test host map: real origin -> this upstream's prefix. */
export function hostMapFor(upstream) {
  const base = `http://127.0.0.1:${upstream.port}`;
  return {
    'https://public.api.bsky.app': `${base}/bsky`,
    'https://social.example': `${base}/masto`,
    'https://hacker-news.firebaseio.com': `${base}/hn-fb`,
    'https://hn.algolia.com': `${base}/hn-algolia`,
    'https://blog.example': `${base}/feed`,
  };
}
