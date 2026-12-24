// Read-only web interface of the collector: a JSON API, two health routes and
// one page (HTML, CSS and JS from src/web/public, no external requests).
//
// Every request passes the same checks, in this order: the Host header (DNS
// rebinding), the method (GET and HEAD only), the path, then the parameters.
// Bad input gets 400 or 404 JSON, never an exception.

import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { parseSearch, ParamError } from './params.js';

/**
 * @typedef {object} WebStore
 * @property {(query?: import('../contracts.js').SearchQuery) => {items: import('../contracts.js').Post[], total: number}} search
 * @property {() => {total: number, bySource: Record<string, number>, oldest: string | null, newest: string | null, authors: number}} stats
 */

const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; " +
  "base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const SECURITY_HEADERS = Object.freeze({
  'Content-Security-Policy': CSP,
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Cache-Control': 'no-store',
});

const MAX_URL_LENGTH = 4096;
const WILDCARD_HOSTS = new Set(['0.0.0.0', '::', '[::]', '']);

// The page is read once at start-up; these files are the whole front end.
const PUBLIC = new URL('./public/', import.meta.url);
/** @type {Record<string, {type: string, body: Buffer}>} */
const PAGES = {
  '/': { type: 'text/html; charset=utf-8', body: readPublic('index.html') },
  '/app.js': { type: 'text/javascript; charset=utf-8', body: readPublic('app.js') },
  '/app.css': { type: 'text/css; charset=utf-8', body: readPublic('app.css') },
};

/** @param {string} name */
function readPublic(name) {
  return readFileSync(new URL(name, PUBLIC));
}

/**
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {unknown} body
 * @param {boolean} head
 */
function sendJson(res, status, body, head) {
  const payload = Buffer.from(JSON.stringify(body));
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': payload.length,
  });
  res.end(head ? undefined : payload);
}

/**
 * @param {import('node:http').ServerResponse} res
 * @param {{type: string, body: Buffer}} page
 * @param {boolean} head
 */
function sendPage(res, page, head) {
  res.writeHead(200, {
    ...SECURITY_HEADERS,
    'Content-Type': page.type,
    'Content-Length': page.body.length,
  });
  res.end(head ? undefined : page.body);
}

/**
 * Only the fields of a Post; nothing else of a stored row leaves the server.
 * @param {import('../contracts.js').Post} post
 */
function publicPost(post) {
  return {
    source: post.source,
    id: post.id,
    url: post.url,
    author: post.author,
    text: post.text,
    createdAt: post.createdAt,
    lang: post.lang,
    counts: { likes: post.counts.likes, reposts: post.counts.reposts, replies: post.counts.replies },
    links: [...post.links],
    tags: [...post.tags],
  };
}

/**
 * The Host header must name this server (DNS rebinding defence): loopback names
 * and the configured host, with the port the server is bound to.
 * @param {string | undefined} hostHeader
 * @param {number} boundPort
 * @param {Set<string>} names
 */
function hostAllowed(hostHeader, boundPort, names) {
  if (typeof hostHeader !== 'string') return false;
  const value = hostHeader.toLowerCase();
  for (const name of names) {
    if (value === `${name}:${boundPort}`) return true;
  }
  return false;
}

/**
 * Creates the web server. It is not started: the caller calls
 * `server.listen(port, host)`. Requests whose Host header is not this server
 * (loopback names or `host`, with the bound port) get 400.
 *
 * @param {{store: WebStore, host?: string, port?: number, log?: (message: string) => void}} options
 * @returns {import('node:http').Server}
 */
export function createWebServer({ store, host = '127.0.0.1', port = 8080, log = () => {} }) {
  if (!store || typeof store.search !== 'function' || typeof store.stats !== 'function') {
    throw new TypeError('createWebServer needs a store with search() and stats()');
  }
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new RangeError('port must be an integer from 0 to 65535');
  }
  if (typeof host !== 'string') throw new TypeError('host must be a string');

  // Names this server answers to: 127.0.0.1 and localhost, plus the configured
  // host unless it is a wildcard. An IPv6 host is written in brackets in Host.
  const configuredHost = host.toLowerCase();
  const names = new Set(['127.0.0.1', 'localhost']);
  if (!WILDCARD_HOSTS.has(configuredHost)) {
    names.add(configuredHost.includes(':') && !configuredHost.startsWith('[') ? `[${configuredHost}]` : configuredHost);
  }

  /**
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   */
  function handle(req, res) {
    const head = req.method === 'HEAD';
    const address = req.socket.localPort;
    if (!hostAllowed(req.headers.host, address, names)) {
      return sendJson(res, 400, { error: 'bad_host' }, head);
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.setHeader('Allow', 'GET, HEAD');
      return sendJson(res, 405, { error: 'method_not_allowed' }, head);
    }

    const target = req.url ?? '';
    if (target.length > MAX_URL_LENGTH) return sendJson(res, 414, { error: 'uri_too_long' }, head);
    // Only origin-form targets; `//host/...` would be read as an authority.
    if (!target.startsWith('/') || target.startsWith('//')) return sendJson(res, 404, { error: 'not_found' }, head);

    let url;
    try {
      url = new URL(target, 'http://localhost');
    } catch {
      return sendJson(res, 404, { error: 'not_found' }, head);
    }
    const { pathname } = url;

    if (pathname === '/healthz') return sendJson(res, 200, { status: 'ok' }, head);
    if (pathname === '/api/stats') return apiStats(res, head);
    if (pathname === '/api/posts') return apiPosts(url.searchParams, res, head);
    if (Object.hasOwn(PAGES, pathname)) return sendPage(res, PAGES[pathname], head);
    return sendJson(res, 404, { error: 'not_found' }, head);
  }

  /** @param {import('node:http').ServerResponse} res @param {boolean} head */
  function apiStats(res, head) {
    try {
      const stats = store.stats();
      return sendJson(res, 200, {
        total: stats.total,
        bySource: { ...stats.bySource },
        oldest: stats.oldest,
        newest: stats.newest,
        authors: stats.authors,
      }, head);
    } catch (error) {
      log(`stats failed: ${error instanceof Error ? error.message : String(error)}`);
      return sendJson(res, 500, { error: 'internal_error' }, head);
    }
  }

  /**
   * @param {URLSearchParams} params
   * @param {import('node:http').ServerResponse} res
   * @param {boolean} head
   */
  function apiPosts(params, res, head) {
    let query;
    try {
      query = parseSearch(params);
    } catch (error) {
      if (error instanceof ParamError) {
        return sendJson(res, 400, { error: 'invalid_parameter', parameter: error.param }, head);
      }
      throw error;
    }
    try {
      const { items, total } = store.search(query);
      return sendJson(res, 200, {
        items: items.map(publicPost),
        total,
        limit: query.limit,
        offset: query.offset,
      }, head);
    } catch (error) {
      log(`search failed: ${error instanceof Error ? error.message : String(error)}`);
      return sendJson(res, 500, { error: 'internal_error' }, head);
    }
  }

  return createServer((req, res) => {
    try {
      handle(req, res);
    } catch (error) {
      log(`request failed: ${error instanceof Error ? error.message : String(error)}`);
      if (!res.headersSent) sendJson(res, 500, { error: 'internal_error' }, req.method === 'HEAD');
      else res.destroy();
    }
  });
}
