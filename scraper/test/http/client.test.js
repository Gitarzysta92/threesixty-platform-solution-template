// The client against local fake servers, reached through the test host map (see fake-server.js).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHttpClient } from '../../src/http/index.js';
import { clearTestHooks, setTestHostMap } from '../../src/http/testing.js';
import {
  BlockedAddressError, CollectorError, ConfigError, HttpStatusError, ParseError,
  SizeLimitError, TimeoutError, DEFAULT_USER_AGENT,
} from '../../src/contracts.js';
import { startFake, send } from './fake-server.js';

after(() => clearTestHooks());

/** @returns {Promise<{code?: string}>} */
async function failure(promise) {
  try {
    await promise;
  } catch (error) {
    return /** @type {any} */ (error);
  }
  assert.fail('expected a failure');
}

test('a 200 answer gives status, lower-case headers, body and json()', async () => {
  const fake = await startFake((req, res) => send(res, 200, { 'X-Demo': 'yes' }, '{"ok":true}'));
  const http = createHttpClient({ minIntervalMs: 0 });
  try {
    const res = await http.get(`${fake.base}/api?x=1`);
    assert.equal(res.status, 200);
    assert.equal(res.headers['x-demo'], 'yes');
    assert.equal(res.headers['content-type'], 'application/json');
    assert.equal(res.body, '{"ok":true}');
    assert.deepEqual(res.json(), { ok: true });
    assert.equal(res.url, `${fake.base}/api?x=1`);
  } finally {
    http.close();
    await fake.close();
  }
});

test('the default User-Agent and an Accept header are sent; a set User-Agent is used', async () => {
  const fake = await startFake((req, res) => send(res, 200, {}, '{}'));
  const http = createHttpClient({ minIntervalMs: 0 });
  const custom = createHttpClient({ minIntervalMs: 0, userAgent: 'my-test/1.0' });
  try {
    await http.get(`${fake.base}/a`);
    await custom.get(`${fake.base}/b`);
    assert.equal(fake.hits[0].headers['user-agent'], DEFAULT_USER_AGENT);
    assert.equal(fake.hits[0].headers['user-agent'], 'social-collector/0.1');
    assert.equal(fake.hits[1].headers['user-agent'], 'my-test/1.0');
    assert.ok(fake.hits[0].headers.accept);
  } finally {
    http.close();
    custom.close();
    await fake.close();
  }
});

test('cookies are never kept or sent', async () => {
  const fake = await startFake((req, res) => {
    if (req.url === '/set') send(res, 200, { 'Set-Cookie': 'session=abc; Path=/' }, '{}');
    else send(res, 200, {}, '{}');
  });
  const http = createHttpClient({ minIntervalMs: 0 });
  try {
    const first = await http.get(`${fake.base}/set`);
    assert.equal(first.headers['set-cookie'], undefined);
    await http.get(`${fake.base}/next`);
    assert.equal(fake.hits[1].headers.cookie, undefined);
  } finally {
    http.close();
    await fake.close();
  }
});

test('401 and 403 are thrown at once, with one request', async () => {
  for (const status of [401, 403]) {
    const fake = await startFake((req, res) => send(res, status, {}, '<html>blocked</html>'));
    const http = createHttpClient({ minIntervalMs: 0, backoffMs: 1 });
    try {
      const error = await failure(http.get(`${fake.base}/x`));
      assert.ok(error instanceof HttpStatusError);
      assert.equal(error.status, status);
      assert.equal(error.code, `http_${status}`);
      assert.equal(fake.hits.length, 1);
    } finally {
      http.close();
      await fake.close();
    }
  }
});

test('429 with a long Retry-After fails at once and reports the wait', async () => {
  const fake = await startFake((req, res) => send(res, 429, { 'Retry-After': '3600' }, '{}'));
  const http = createHttpClient({ minIntervalMs: 0 });
  try {
    const error = await failure(http.get(`${fake.base}/x`));
    assert.ok(error instanceof HttpStatusError);
    assert.equal(error.code, 'rate_limited');
    assert.equal(error.retryAfterMs, 3_600_000);
    assert.equal(fake.hits.length, 1);
  } finally {
    http.close();
    await fake.close();
  }
});

test('429 without any wait is not retried', async () => {
  const fake = await startFake((req, res) => send(res, 429, {}, '{}'));
  const http = createHttpClient({ minIntervalMs: 0 });
  try {
    const error = await failure(http.get(`${fake.base}/x`));
    assert.equal(error.code, 'rate_limited');
    assert.equal(fake.hits.length, 1);
  } finally {
    http.close();
    await fake.close();
  }
});

test('429 with a short Retry-After waits as told and then succeeds', async () => {
  const fake = await startFake((req, res, n) => {
    if (n === 1) send(res, 429, { 'Retry-After': '1' }, '{}');
    else send(res, 200, {}, '{"done":1}');
  });
  const http = createHttpClient({ minIntervalMs: 0 });
  try {
    const started = Date.now();
    const res = await http.get(`${fake.base}/x`);
    assert.equal(res.json().done, 1);
    assert.equal(fake.hits.length, 2);
    assert.ok(Date.now() - started >= 900, 'waited about one second');
  } finally {
    http.close();
    await fake.close();
  }
});

test('a rate-limit reset of zero remaining makes the next request wait for it', async () => {
  const fake = await startFake((req, res) => {
    send(res, 200, { 'RateLimit-Remaining': '0', 'RateLimit-Reset': '1' }, '{}');
  });
  const http = createHttpClient({ minIntervalMs: 0 });
  try {
    await http.get(`${fake.base}/one`);
    const started = Date.now();
    await http.get(`${fake.base}/two`);
    assert.ok(Date.now() - started >= 800, 'second request waited for the reset');
    assert.equal(fake.hits.length, 2);
  } finally {
    http.close();
    await fake.close();
  }
});

test('a rate-limit reset too far away is not waited for: the host is refused', async () => {
  const fake = await startFake((req, res) => {
    send(res, 200, { 'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset': '3600' }, '{}');
  });
  const http = createHttpClient({ minIntervalMs: 0 });
  try {
    await http.get(`${fake.base}/one`);
    const error = await failure(http.get(`${fake.base}/two`));
    assert.equal(error.code, 'rate_limited');
    assert.equal(fake.hits.length, 1, 'no request was sent to the refused host');
  } finally {
    http.close();
    await fake.close();
  }
});

test('a 5xx without Retry-After is retried with backoff', async () => {
  const fake = await startFake((req, res, n) => {
    if (n < 3) send(res, 500, {}, 'oops');
    else send(res, 200, {}, '{"third":true}');
  });
  const http = createHttpClient({ minIntervalMs: 0, backoffMs: 10, maxRetries: 2 });
  try {
    const res = await http.get(`${fake.base}/x`);
    assert.deepEqual(res.json(), { third: true });
    assert.equal(fake.hits.length, 3);
  } finally {
    http.close();
    await fake.close();
  }
});

test('a 5xx that keeps failing stops after maxRetries', async () => {
  const fake = await startFake((req, res) => send(res, 502, {}, 'bad gateway'));
  const http = createHttpClient({ minIntervalMs: 0, backoffMs: 1, maxRetries: 2 });
  try {
    const error = await failure(http.get(`${fake.base}/x`));
    assert.equal(error.code, 'http_502');
    assert.equal(fake.hits.length, 3);
  } finally {
    http.close();
    await fake.close();
  }
});

test('a body larger than the limit is refused by Content-Length before it is read', async () => {
  const fake = await startFake((req, res) => send(res, 200, { 'Content-Length': '100' }, 'x'.repeat(100)));
  const http = createHttpClient({ minIntervalMs: 0, maxBytes: 50 });
  try {
    const error = await failure(http.get(`${fake.base}/x`));
    assert.ok(error instanceof SizeLimitError);
    assert.equal(error.code, 'size_limit');
  } finally {
    http.close();
    await fake.close();
  }
});

test('a streamed body over the limit is cut off without Content-Length', async () => {
  const fake = await startFake((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    let sent = 0;
    const timer = setInterval(() => {
      sent += 1;
      res.write('y'.repeat(20));
      if (sent === 20) { clearInterval(timer); res.end(); }
    }, 5);
    res.on('close', () => clearInterval(timer));
  });
  const http = createHttpClient({ minIntervalMs: 0, maxBytes: 100 });
  try {
    const error = await failure(http.get(`${fake.base}/stream`));
    assert.ok(error instanceof SizeLimitError);
  } finally {
    http.close();
    await fake.close();
  }
});

test('an answer that never comes ends with a timeout', async () => {
  const fake = await startFake(() => { /* never answers */ });
  const http = createHttpClient({ minIntervalMs: 0, timeoutMs: 100, maxRetries: 0 });
  try {
    const error = await failure(http.get(`${fake.base}/slow`));
    assert.ok(error instanceof TimeoutError);
    assert.equal(error.code, 'timeout');
  } finally {
    http.close();
    await fake.close();
  }
});

test('redirects are followed by hand and the final URL is returned', async () => {
  const fake = await startFake((req, res) => {
    if (req.url === '/start') send(res, 302, { Location: '/middle' }, '');
    else if (req.url === '/middle') send(res, 301, { Location: `${fake.base}/final` }, '');
    else send(res, 200, {}, '{"at":"final"}');
  });
  const http = createHttpClient({ minIntervalMs: 0 });
  try {
    const res = await http.get(`${fake.base}/start`);
    assert.equal(res.json().at, 'final');
    assert.equal(res.url, `${fake.base}/final`);
    assert.equal(fake.hits.length, 3);
  } finally {
    http.close();
    await fake.close();
  }
});

test('more than five redirects are refused', async () => {
  const fake = await startFake((req, res) => {
    const n = Number(req.url.slice(2)) + 1;
    send(res, 302, { Location: `/r${n}` }, '');
  });
  const http = createHttpClient({ minIntervalMs: 0 });
  try {
    const error = await failure(http.get(`${fake.base}/r0`));
    assert.equal(error.code, 'too_many_redirects');
    assert.equal(fake.hits.length, 6);
  } finally {
    http.close();
    await fake.close();
  }
});

test('a redirect to another host is refused and not sent (DECISION §14)', async () => {
  const other = await startFake((req, res) => send(res, 200, {}, '{}'));
  const fake = await startFake((req, res) => send(res, 302, { Location: 'https://other.fake.example/x' }, ''));
  setTestHostMap({ 'https://fake.example': fake.target, 'https://other.fake.example': other.target });
  const http = createHttpClient({ minIntervalMs: 0 });
  try {
    const error = await failure(http.get(`${fake.base}/start`));
    assert.ok(error instanceof BlockedAddressError);
    assert.equal(other.hits.length, 0);
  } finally {
    http.close();
    await fake.close();
    await other.close();
  }
});

test('a redirect to a private address is refused and not requested', async () => {
  const fake = await startFake((req, res) => send(res, 302, { Location: 'http://10.0.0.7/admin' }, ''));
  const http = createHttpClient({ minIntervalMs: 0 });
  try {
    const error = await failure(http.get(`${fake.base}/start`));
    assert.ok(error instanceof BlockedAddressError);
    assert.equal(fake.hits.length, 1);
  } finally {
    http.close();
    await fake.close();
  }
});

test('the scheme and credentials of the URL are checked', async () => {
  const http = createHttpClient({ minIntervalMs: 0 });
  try {
    assert.ok(await failure(http.get('file:///etc/passwd')) instanceof BlockedAddressError);
    assert.ok(await failure(http.get('ftp://example.test/x')) instanceof BlockedAddressError);
    assert.ok(await failure(http.get('https://user:secret@example.test/x')) instanceof BlockedAddressError);
    assert.ok(await failure(http.get('not a url')) instanceof ConfigError);
  } finally {
    http.close();
  }
});

test('only the Accept request header may be set by a caller', async () => {
  const http = createHttpClient({ minIntervalMs: 0 });
  try {
    await assert.rejects(http.get('http://127.0.0.1:9/x', { headers: { Cookie: 'a=b' } }), ConfigError);
    await assert.rejects(http.get('http://127.0.0.1:9/x', { headers: { Authorization: 'x' } }), ConfigError);
  } finally {
    http.close();
  }
});

test('requests to one host are one at a time, with the pause between them', async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  const starts = [];
  const fake = await startFake((req, res) => {
    starts.push(Date.now());
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    setTimeout(() => {
      inFlight -= 1;
      send(res, 200, {}, '{}');
    }, 30);
  });
  const http = createHttpClient({ minIntervalMs: 120 });
  try {
    await Promise.all([1, 2, 3].map((n) => http.get(`${fake.base}/${n}`)));
    assert.equal(maxInFlight, 1);
    for (let i = 1; i < starts.length; i += 1) {
      assert.ok(starts[i] - starts[i - 1] >= 140, `gap ${starts[i] - starts[i - 1]} ms`);
    }
  } finally {
    http.close();
    await fake.close();
  }
});

test('an abort during a Retry-After wait ends the call at once', async () => {
  const fake = await startFake((req, res) => send(res, 429, { 'Retry-After': '30' }, '{}'));
  const http = createHttpClient({ minIntervalMs: 0, maxWaitMs: 60_000 });
  const controller = new AbortController();
  try {
    const started = Date.now();
    setTimeout(() => controller.abort(), 100);
    const error = await failure(http.get(`${fake.base}/x`, { signal: controller.signal }));
    assert.equal(error.code, 'aborted');
    assert.ok(Date.now() - started < 2000);
  } finally {
    http.close();
    await fake.close();
  }
});

test('after close() no request is sent', async () => {
  const http = createHttpClient({ minIntervalMs: 0 });
  http.close();
  const error = await failure(http.get('http://127.0.0.1:9/x'));
  assert.ok(error instanceof CollectorError);
  assert.equal(error.code, 'closed');
});

test('invalid options are a ConfigError', () => {
  assert.throws(() => createHttpClient({ minIntervalMs: -1 }), ConfigError);
  assert.throws(() => createHttpClient({ userAgent: 'a\r\nb' }), ConfigError);
  assert.throws(() => createHttpClient({ maxBytes: 0 }), ConfigError);
});

test('a body that is not JSON gives a ParseError from json()', async () => {
  const fake = await startFake((req, res) => send(res, 200, {}, '<html>'));
  const http = createHttpClient({ minIntervalMs: 0 });
  try {
    const res = await http.get(`${fake.base}/x`);
    assert.throws(() => res.json(), ParseError);
  } finally {
    http.close();
    await fake.close();
  }
});
