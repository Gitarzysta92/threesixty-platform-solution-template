import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { readFileSync } from 'node:fs';
import { createWebServer } from '../../src/web/index.js';
import { createFakeStore, SAMPLE_POSTS, XSS_TEXT, XSS_TEXT_2 } from './fake-store.js';

const PUBLIC = new URL('../../src/web/public/', import.meta.url);
const read = (name) => readFileSync(new URL(name, PUBLIC), 'utf8');

/**
 * Sends a raw request to the server and collects the answer.
 * @param {number} port
 * @param {{method?: string, path: string, headers?: Record<string, string>}} options
 * @returns {Promise<{status: number, headers: Record<string, string>, body: string}>}
 */
function call(port, { method = 'GET', path, headers = {} }) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({
        status: res.statusCode ?? 0,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('error', reject);
    req.end();
  });
}

/** @param {number} port @param {string} path */
const getJson = async (port, path) => {
  const res = await call(port, { path });
  return { ...res, json: JSON.parse(res.body) };
};

/**
 * Starts a server on a random loopback port.
 * @param {Parameters<typeof createFakeStore>[0]} [posts]
 * @param {Parameters<typeof createFakeStore>[1]} [options]
 */
async function start(posts, options) {
  const store = createFakeStore(posts, options);
  const server = createWebServer({ store, host: '127.0.0.1', port: 0 });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
  return {
    store,
    server,
    port,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

describe('createWebServer arguments', () => {
  const store = createFakeStore();

  test('returns an unstarted server', () => {
    const server = createWebServer({ store, port: 0 });
    assert.equal(server.listening, false);
  });

  test('rejects a missing store and a bad port', () => {
    assert.throws(() => createWebServer({ store: /** @type {any} */ (null) }), TypeError);
    assert.throws(() => createWebServer({ store, port: 70000 }), RangeError);
    assert.throws(() => createWebServer({ store, port: 1.5 }), RangeError);
  });
});

describe('JSON API', () => {
  /** @type {Awaited<ReturnType<typeof start>>} */
  let app;
  before(async () => { app = await start(); });
  after(async () => { await app.close(); });

  test('GET /api/posts returns the page with the defaults', async () => {
    const res = await getJson(app.port, '/api/posts');
    assert.equal(res.status, 200);
    assert.match(res.headers['content-type'], /^application\/json/);
    assert.equal(res.json.total, SAMPLE_POSTS.length);
    assert.equal(res.json.limit, 50);
    assert.equal(res.json.offset, 0);
    assert.equal(res.json.items.length, SAMPLE_POSTS.length);
  });

  test('XSS strings come back as plain JSON text, unchanged', async () => {
    const res = await getJson(app.port, '/api/posts?source=bluesky');
    assert.equal(res.json.items[0].text, `Hello node ${XSS_TEXT}`);
    const mastodon = await getJson(app.port, '/api/posts?source=mastodon');
    assert.equal(mastodon.json.items[0].text, `Sqlite tips ${XSS_TEXT_2}`);
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
  });

  test('filters reach the store as a search query', async () => {
    const res = await getJson(
      app.port,
      '/api/posts?q=node%20hello&source=bluesky&author=ALICE.example&tag=NodeJS&lang=en' +
      '&since=2025-01-01&until=2025-12-31T00:00:00Z&sort=likes&limit=10&offset=0',
    );
    assert.equal(res.status, 200);
    const query = app.store.calls.at(-1);
    assert.deepEqual(query, {
      q: 'node hello', source: 'bluesky', author: 'ALICE.example', tag: 'nodejs', lang: 'en',
      since: '2025-01-01T00:00:00.000Z', until: '2025-12-31T00:00:00.000Z',
      sort: 'likes', limit: 10, offset: 0,
    });
    assert.equal(res.json.items.length, 1);
    assert.equal(res.json.limit, 10);
  });

  test('until is exclusive: a post exactly at the bound is not in the page', async () => {
    const res = await getJson(app.port, '/api/posts?until=2025-01-02T03:04:05.000Z');
    assert.equal(res.json.total, 0);
  });

  test('a hash in a tag is dropped and the tag is lower case', async () => {
    await getJson(app.port, '/api/posts?tag=%23SQLite');
    assert.equal(app.store.calls.at(-1).tag, 'sqlite');
  });

  test('empty parameters are the same as no parameter', async () => {
    await getJson(app.port, '/api/posts?q=&source=&limit=');
    const query = app.store.calls.at(-1);
    assert.equal(query.q, undefined);
    assert.equal(query.source, undefined);
    assert.equal(query.limit, 50);
  });

  test('limit and offset are bounded', async () => {
    assert.equal((await getJson(app.port, '/api/posts?limit=200')).status, 200);
    assert.equal((await getJson(app.port, '/api/posts?offset=100000')).status, 200);
    assert.equal((await getJson(app.port, '/api/posts?limit=1')).status, 200);
  });

  test('a page beyond the end is empty, not an error', async () => {
    const res = await getJson(app.port, '/api/posts?offset=5000');
    assert.equal(res.status, 200);
    assert.deepEqual(res.json.items, []);
    assert.equal(res.json.total, SAMPLE_POSTS.length);
  });

  test('invalid parameters get 400 naming the parameter, and the store is not called', async () => {
    const bad = [
      ['limit=0', 'limit'], ['limit=201', 'limit'], ['limit=abc', 'limit'], ['limit=-1', 'limit'],
      ['limit=1e3', 'limit'], ['limit=2.5', 'limit'],
      ['offset=-1', 'offset'], ['offset=100001', 'offset'], ['offset=x', 'offset'],
      ['source=twitter', 'source'], ['sort=random', 'sort'],
      ['since=yesterday', 'since'], ['since=2025-01-01T00:00:00', 'since'],
      ['since=2026-02-31', 'since'], ['until=2025-13-01', 'until'],
      ['since=2025-05-01&until=2025-01-01', 'until'],
      ['lang=english%20text', 'lang'], ['tag=two%20words', 'tag'], ['tag=%23', 'tag'],
      ['q=' + 'x'.repeat(201), 'q'], ['author=' + 'x'.repeat(257), 'author'],
      ['q=a%00b', 'q'], ['unknown=1', 'unknown'], ['q=a&q=b', 'q'],
    ];
    for (const [query, name] of bad) {
      const before = app.store.calls.length;
      const res = await getJson(app.port, `/api/posts?${query}`);
      assert.equal(res.status, 400, query);
      assert.equal(res.json.error, 'invalid_parameter', query);
      assert.equal(res.json.parameter, name, query);
      assert.equal(app.store.calls.length, before, `store called for ${query}`);
    }
  });

  test('an invalid parameter value is never echoed back', async () => {
    const res = await call(app.port, { path: '/api/posts?source=%3Cscript%3E' });
    assert.equal(res.status, 400);
    assert.equal(res.body.includes('<script>'), false);
  });

  test('GET /api/stats returns the counts and nothing else', async () => {
    const res = await getJson(app.port, '/api/stats');
    assert.equal(res.status, 200);
    assert.deepEqual(Object.keys(res.json).sort(), ['authors', 'bySource', 'newest', 'oldest', 'total']);
    assert.equal(res.json.total, SAMPLE_POSTS.length);
    assert.equal(res.json.bySource.feed, 1);
  });

  test('GET /healthz answers ok', async () => {
    const res = await getJson(app.port, '/healthz');
    assert.equal(res.status, 200);
    assert.deepEqual(res.json, { status: 'ok' });
  });
});

describe('response shape and errors', () => {
  test('only the Post fields leave the server, even if the store returns more', async () => {
    const app = await start(undefined, { extraField: true });
    try {
      const res = await getJson(app.port, '/api/posts?limit=1');
      assert.equal(res.body.includes('do-not-leak'), false);
      assert.deepEqual(Object.keys(res.json.items[0]).sort(), [
        'author', 'counts', 'createdAt', 'id', 'lang', 'links', 'source', 'tags', 'text', 'url',
      ]);
    } finally {
      await app.close();
    }
  });

  test('a store that throws gives 500 JSON without the message', async () => {
    const store = createFakeStore();
    store.search = () => { throw new Error('disk on fire /secret/path'); };
    store.stats = () => { throw new Error('boom'); };
    const server = createWebServer({ store, host: '127.0.0.1', port: 0, log: () => {} });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
    try {
      const search = await getJson(port, '/api/posts');
      assert.equal(search.status, 500);
      assert.deepEqual(search.json, { error: 'internal_error' });
      assert.equal(search.body.includes('secret'), false);
      assert.equal((await getJson(port, '/api/stats')).status, 500);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  test('unknown paths and bad targets get 404 JSON', async () => {
    const app = await start();
    try {
      for (const path of ['/nope', '/index.html', '/api/posts/', '//evil.example/api/posts', '/%E0%A4%A']) {
        const res = await call(app.port, { path });
        assert.equal(res.status, 404, path);
        assert.match(res.headers['content-type'], /^application\/json/);
      }
    } finally {
      await app.close();
    }
  });

  test('a very long target gets 414', async () => {
    const app = await start();
    try {
      const res = await call(app.port, { path: `/api/posts?q=${'a'.repeat(5000)}` });
      assert.equal(res.status, 414);
    } finally {
      await app.close();
    }
  });
});

describe('methods', () => {
  /** @type {Awaited<ReturnType<typeof start>>} */
  let app;
  before(async () => { app = await start(); });
  after(async () => { await app.close(); });

  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
    test(`${method} gets 405 and no change to the store`, async () => {
      const before = app.store.calls.length;
      const res = await call(app.port, { method, path: '/api/posts' });
      assert.equal(res.status, 405);
      assert.equal(res.headers.allow, 'GET, HEAD');
      assert.equal(app.store.calls.length, before);
    });
  }

  test('HEAD answers the headers of GET without a body', async () => {
    const res = await call(app.port, { method: 'HEAD', path: '/api/posts?limit=2' });
    assert.equal(res.status, 200);
    assert.equal(res.body, '');
    assert.ok(Number(res.headers['content-length']) > 0);
    assert.match(res.headers['content-type'], /^application\/json/);
  });

  test('HEAD on the page and the assets', async () => {
    for (const path of ['/', '/app.js', '/app.css']) {
      const res = await call(app.port, { method: 'HEAD', path });
      assert.equal(res.status, 200, path);
      assert.equal(res.body, '', path);
    }
  });
});

describe('Host header (DNS rebinding defence)', () => {
  /** @type {Awaited<ReturnType<typeof start>>} */
  let app;
  before(async () => { app = await start(); });
  after(async () => { await app.close(); });

  test('loopback names with the bound port are accepted', async () => {
    for (const host of [`127.0.0.1:${app.port}`, `localhost:${app.port}`, `LOCALHOST:${app.port}`]) {
      const res = await call(app.port, { path: '/healthz', headers: { host } });
      assert.equal(res.status, 200, host);
    }
  });

  test('another name, another port or no Host header gets 400', async () => {
    const hosts = [
      'attacker.example', `attacker.example:${app.port}`, `127.0.0.1:${app.port + 1}`,
      `127.0.0.1.attacker.example:${app.port}`, `localhost.attacker.example:${app.port}`,
      `[::1]:${app.port}`,
    ];
    for (const host of hosts) {
      const res = await call(app.port, { path: '/api/posts', headers: { host } });
      assert.equal(res.status, 400, host);
      assert.equal(res.body.includes('attacker'), false);
    }
  });

  test('a request without any Host header gets 400', async () => {
    const res = await new Promise((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port: app.port, path: '/healthz', setHost: false, method: 'GET' }, (r) => {
        r.resume();
        r.on('end', () => resolve(r.statusCode));
      });
      req.on('error', reject);
      req.end();
    });
    assert.equal(res, 400);
  });

  test('a configured host is accepted in addition to the loopback names', async () => {
    const store = createFakeStore();
    const server = createWebServer({ store, host: 'socialbox.local', port: 0 });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
    try {
      assert.equal((await call(port, { path: '/healthz', headers: { host: `socialbox.local:${port}` } })).status, 200);
      assert.equal((await call(port, { path: '/healthz', headers: { host: `127.0.0.1:${port}` } })).status, 200);
      assert.equal((await call(port, { path: '/healthz', headers: { host: `other.local:${port}` } })).status, 400);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  test('a wildcard bind does not make any name acceptable', async () => {
    const store = createFakeStore();
    const server = createWebServer({ store, host: '0.0.0.0', port: 0 });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
    try {
      assert.equal((await call(port, { path: '/healthz', headers: { host: `0.0.0.0:${port}` } })).status, 400);
      assert.equal((await call(port, { path: '/healthz', headers: { host: `127.0.0.1:${port}` } })).status, 200);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe('page and security headers', () => {
  /** @type {Awaited<ReturnType<typeof start>>} */
  let app;
  before(async () => { app = await start(); });
  after(async () => { await app.close(); });

  test('every response carries the strict Content-Security-Policy', async () => {
    const expected = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; " +
      "base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
    for (const path of ['/', '/app.js', '/app.css', '/api/posts', '/api/stats', '/healthz', '/missing']) {
      const res = await call(app.port, { path });
      assert.equal(res.headers['content-security-policy'], expected, path);
      assert.equal(res.headers['x-content-type-options'], 'nosniff', path);
      assert.equal(res.headers['referrer-policy'], 'no-referrer', path);
    }
  });

  test('GET / is the page, with its script and style from this server only', async () => {
    const res = await call(app.port, { path: '/' });
    assert.equal(res.status, 200);
    assert.match(res.headers['content-type'], /^text\/html/);
    assert.match(res.body, /<script src="\/app\.js" defer><\/script>/);
    assert.match(res.body, /<link rel="stylesheet" href="\/app\.css">/);
    assert.match(res.body, /<meta name="viewport" content="width=device-width, initial-scale=1">/);
    assert.doesNotMatch(res.body, /<script>(?!\s*<\/script>)/);
    assert.doesNotMatch(res.body, /\son[a-z]+=/i, 'no inline event handlers');
    assert.doesNotMatch(res.body, /style=/, 'no inline styles');
  });

  test('the assets have their own content types', async () => {
    assert.match((await call(app.port, { path: '/app.js' })).headers['content-type'], /^text\/javascript/);
    assert.match((await call(app.port, { path: '/app.css' })).headers['content-type'], /^text\/css/);
  });

  test('the page makes no request outside this server', () => {
    for (const file of ['index.html', 'app.css']) {
      assert.doesNotMatch(read(file), /https?:\/\//, file);
      assert.doesNotMatch(read(file), /@import|url\(/, file);
    }
    const script = read('app.js');
    assert.doesNotMatch(script, /https?:\/\/[^'"`)]*/, 'no hard-coded URL in the script');
    assert.doesNotMatch(script, /\bimport\s*\(|<script|\bsrc\s*=\s*['"]http/);
  });

  test('the script builds the DOM only with textContent or attributes', () => {
    const script = read('app.js');
    for (const forbidden of [
      /\.innerHTML\b/, /\.outerHTML\b/, /insertAdjacentHTML/, /document\.write/, /\beval\s*\(/,
      /new\s+Function\s*\(/, /setTimeout\s*\(\s*['"`]/, /\.style\./, /\bon[a-z]+\s*=/,
    ]) {
      assert.doesNotMatch(script, forbidden, String(forbidden));
    }
    assert.match(script, /textContent/);
  });

  test('the script links only http and https, with noopener noreferrer', () => {
    const script = read('app.js');
    assert.match(script, /protocol === 'http:' \|\| url\.protocol === 'https:'/);
    assert.match(script, /rel: 'noopener noreferrer'/);
  });
});
