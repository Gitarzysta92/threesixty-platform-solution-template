import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createHealthServer } from '../src/server.js';

const pkg = JSON.parse(
  readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8'),
);

async function withServer(fn) {
  const server = createHealthServer();
  server.listen(0, '127.0.0.1'); // port 0 = OS picks a free port
  await once(server, 'listening');
  const { port } = server.address();
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    server.close();
    await once(server, 'close');
  }
}

test('GET /healthz returns 200 with status ok', async () => {
  await withServer(async (base) => {
    const res = await fetch(`${base}/healthz`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /^application\/json/);
    assert.deepEqual(await res.json(), { status: 'ok' });
  });
});

test('GET /version returns 200 with the package.json version', async () => {
  await withServer(async (base) => {
    const res = await fetch(`${base}/version`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { version: pkg.version });
  });
});

test('unknown path returns 404 with not_found error', async () => {
  await withServer(async (base) => {
    const res = await fetch(`${base}/nope`);
    assert.equal(res.status, 404);
    assert.deepEqual(await res.json(), { error: 'not_found' });
  });
});

test('a path that is not a valid URL returns 404 and the server keeps running', async () => {
  await withServer(async (base) => {
    const res = await fetch(`${base}//`);
    assert.equal(res.status, 404);
    assert.deepEqual(await res.json(), { error: 'not_found' });

    const health = await fetch(`${base}/healthz`);
    assert.equal(health.status, 200);
    await health.body.cancel();
  });
});

test('HEAD on /healthz and /version returns the GET status and headers with no body', async () => {
  await withServer(async (base) => {
    for (const path of ['/healthz', '/version']) {
      const get = await fetch(`${base}${path}`);
      const getBody = await get.text();

      const head = await fetch(`${base}${path}`, { method: 'HEAD' });
      assert.equal(head.status, 200);
      assert.equal(head.headers.get('content-type'), get.headers.get('content-type'));
      assert.equal(head.headers.get('content-length'), String(Buffer.byteLength(getBody)));
      assert.equal(await head.text(), '');
    }
  });
});

test('HEAD on an unknown path returns 404 with no body', async () => {
  await withServer(async (base) => {
    const res = await fetch(`${base}/nope`, { method: 'HEAD' });
    assert.equal(res.status, 404);
    assert.match(res.headers.get('content-type'), /^application\/json/);
    assert.equal(await res.text(), '');
  });
});

test('other methods on /healthz and /version return 405 with Allow and a JSON error', async () => {
  await withServer(async (base) => {
    for (const path of ['/healthz', '/version']) {
      for (const method of ['POST', 'PUT', 'DELETE', 'OPTIONS']) {
        const res = await fetch(`${base}${path}`, { method });
        assert.equal(res.status, 405, `${method} ${path}`);
        assert.equal(res.headers.get('allow'), 'GET, HEAD', `${method} ${path}`);
        assert.match(res.headers.get('content-type'), /^application\/json/);
        assert.deepEqual(await res.json(), { error: 'method_not_allowed' }, `${method} ${path}`);
      }
    }
  });
});

test('other methods on an unknown path still return 404 not_found', async () => {
  await withServer(async (base) => {
    for (const method of ['POST', 'PUT', 'DELETE', 'OPTIONS']) {
      const res = await fetch(`${base}/nope`, { method });
      assert.equal(res.status, 404, method);
      assert.equal(res.headers.get('allow'), null, method);
      assert.deepEqual(await res.json(), { error: 'not_found' }, method);
    }
  });
});

test('SIGTERM stops the server process cleanly', async () => {
  const child = spawn(process.execPath, ['src/server.js'], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env: { ...process.env, PORT: '0' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  await once(child.stdout, 'data'); // wait for "listening" log line
  child.kill('SIGTERM');
  const [code, signal] = await once(child, 'exit');
  assert.equal(signal, null);
  assert.equal(code, 0);
});
