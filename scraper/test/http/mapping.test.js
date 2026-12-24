// Default address policy (no loopback allowed) and the test host map.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHttpClient } from '../../src/http/index.js';
import { setTestHostMap, clearTestHooks } from '../../src/http/testing.js';
import { BlockedAddressError } from '../../src/contracts.js';
import { startFake, send } from './fake-server.js';

beforeEach(() => clearTestHooks());
afterEach(() => clearTestHooks());

test('without the test map a local fake server is refused and never reached', async () => {
  const fake = await startFake((req, res) => send(res, 200, {}, '{}'));
  clearTestHooks(); // startFake maps its logical origin; here the raw loopback address is used
  const http = createHttpClient({ minIntervalMs: 0 });
  try {
    await assert.rejects(http.get(`${fake.target}/x`), BlockedAddressError);
    assert.equal(fake.hits.length, 0);
  } finally {
    http.close();
    await fake.close();
  }
});

test('a mapped real origin is sent to the fake server; the URL seen by the caller is the real one', async () => {
  const fake = await startFake((req, res) => send(res, 200, {}, '{"from":"fake"}'));
  setTestHostMap({ 'https://social.example': fake.target });
  const http = createHttpClient({ minIntervalMs: 0 });
  try {
    const res = await http.get('https://social.example/api/v1/timelines?limit=2');
    assert.equal(res.json().from, 'fake');
    assert.equal(res.url, 'https://social.example/api/v1/timelines?limit=2');
    assert.equal(fake.hits[0].url, '/api/v1/timelines?limit=2');
  } finally {
    http.close();
    await fake.close();
  }
});

test('a map value with a path prefix is added to the request path', async () => {
  const fake = await startFake((req, res) => send(res, 200, {}, '{}'));
  setTestHostMap({ 'https://public.api.example': `${fake.target}/bsky/` });
  const http = createHttpClient({ minIntervalMs: 0 });
  try {
    await http.get('https://public.api.example/xrpc/app.feed?actor=a&limit=1');
    assert.equal(fake.hits[0].url, '/bsky/xrpc/app.feed?actor=a&limit=1');
  } finally {
    http.close();
    await fake.close();
  }
});

test('a redirect from a mapped host to an unmapped loopback address is refused', async () => {
  const other = await startFake((req, res) => send(res, 200, {}, '{}'));
  const fake = await startFake((req, res) => send(res, 302, { Location: `${other.target}/secret` }, ''));
  setTestHostMap({ 'https://social.example': fake.target });
  const http = createHttpClient({ minIntervalMs: 0 });
  try {
    await assert.rejects(http.get('https://social.example/start'), BlockedAddressError);
    assert.equal(other.hits.length, 0);
  } finally {
    http.close();
    await fake.close();
    await other.close();
  }
});

test('map entries whose target is not loopback are ignored and logged', async () => {
  const logged = [];
  setTestHostMap({ 'https://social.example': 'http://93.184.216.34:8080' }, (m) => logged.push(m));
  assert.equal(logged.length, 1);
  const http = createHttpClient({ minIntervalMs: 0 });
  try {
    // The entry is not used, so the request follows the normal check: a private address is refused.
    await assert.rejects(http.get('http://10.1.2.3/x'), BlockedAddressError);
  } finally {
    http.close();
  }
});
