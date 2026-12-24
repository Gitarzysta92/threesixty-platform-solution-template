// End-to-end: `serve --port 0` on loopback. Escaping, CSP, Host check, methods, clean stop.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { startUpstream, hostMapFor } from './helpers/upstream.js';
import { runCli, spawnCli, waitFor, workdir, writeConfig, configWith } from './helpers/cli.js';
import { blueskyItem } from './helpers/fixtures.js';

const EVIL = "<script>alert('e2e')</script>";

/** Raw request with a chosen Host header. */
function call(port, { method = 'GET', path = '/', host = `127.0.0.1:${port}` } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method, path, headers: { Host: host } }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (d) => { body += d; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

/** A store with one post whose text is a script tag, then `serve` running on port 0. */
async function serving(t) {
  const up = await startUpstream();
  t.after(() => up.close());
  up.on('/bsky', () => ({ body: JSON.stringify({ feed: [blueskyItem({ rkey: 'x1', text: `Hello ${EVIL} sqlite` })] }) }));
  const { dir } = await workdir(t);
  const cfg = await writeConfig(dir, configWith([{ type: 'bluesky', actor: 'alice.example', limit: 1 }]));
  assert.equal((await runCli(['collect', '--config', cfg], { cwd: dir, map: hostMapFor(up) })).code, 0);

  const child = spawnCli(['serve', '--port', '0'], { cwd: dir });
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
  await waitFor(child, 'listening on http://');
  const port = Number(/listening on http:\/\/127\.0\.0\.1:(\d+)/.exec(child.out)?.[1]);
  assert.ok(port > 0, child.out);
  return { child, port };
}

test('serve: the page has no post text in it, and the API returns the text as JSON data', async (t) => {
  const { child, port } = await serving(t);
  const page = await call(port, { path: '/' });
  assert.equal(page.status, 200);
  assert.match(String(page.headers['content-type']), /text\/html/);
  assert.equal(page.body.includes('alert'), false, 'script text is not in the HTML');
  assert.equal(page.body.includes('e2e'), false);

  const api = await call(port, { path: '/api/posts?q=sqlite' });
  assert.equal(api.status, 200);
  assert.match(String(api.headers['content-type']), /application\/json/);
  assert.equal(JSON.parse(api.body).items[0].text.includes(EVIL), true);
  child.kill('SIGTERM');
});

test('serve: every answer carries a strict Content-Security-Policy', async (t) => {
  const { child, port } = await serving(t);
  for (const path of ['/', '/api/stats', '/healthz']) {
    const res = await call(port, { path });
    const csp = String(res.headers['content-security-policy'] ?? '');
    assert.match(csp, /default-src 'none'/, `${path}: ${csp}`);
    assert.equal(csp.includes("'unsafe-inline'"), false, `${path}: ${csp}`);
    assert.equal(csp.includes('*'), false, `${path}: ${csp}`);
  }
  child.kill('SIGTERM');
});

test('serve: a Host header that is not this server gets 400; the bound name gets 200', async (t) => {
  const { child, port } = await serving(t);
  assert.equal((await call(port, { path: '/healthz', host: 'evil.example' })).status, 400);
  assert.equal((await call(port, { path: '/healthz', host: `evil.example:${port}` })).status, 400);
  assert.equal((await call(port, { path: '/healthz', host: `127.0.0.1:${port}` })).status, 200);
  child.kill('SIGTERM');
});

test('serve: POST is answered 405', async (t) => {
  const { child, port } = await serving(t);
  assert.equal((await call(port, { method: 'POST', path: '/api/posts' })).status, 405);
  child.kill('SIGTERM');
});

test('serve: SIGTERM stops it with exit 0', async (t) => {
  const { child, port } = await serving(t);
  assert.ok(port > 0);
  child.kill('SIGTERM');
  const { code, signal } = await child.exited;
  assert.equal(signal, null);
  assert.equal(code, 0, child.err);
});
