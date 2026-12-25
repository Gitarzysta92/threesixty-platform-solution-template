import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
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

// Sends a request with exactly the given headers. Unlike fetch, this adds no
// default Accept header, and an array value is sent as repeated header lines.
function rawRequest(base, path, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(new URL(path, base), { method, headers }, async (res) => {
      const chunks = [];
      for await (const chunk of res) chunks.push(chunk);
      resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      });
    });
    req.on('error', reject);
    req.end();
  });
}

const JSON_TYPE = 'application/json; charset=utf-8';
const TEXT_TYPE = 'text/plain; charset=utf-8';

function assertJsonVersion(res) {
  assert.equal(res.status, 200);
  assert.equal(res.headers['content-type'], JSON_TYPE);
  assert.deepEqual(JSON.parse(res.body), { version: pkg.version });
}

function assertTextVersion(res) {
  assert.equal(res.status, 200);
  assert.equal(res.headers['content-type'], TEXT_TYPE);
  assert.equal(res.body, pkg.version); // bare version, no newline, no JSON
}

const negotiationCases = [
  // [Accept header, expected representation]
  ['text/plain', 'text'],
  ['text/plain, */*;q=0.1', 'text'],
  ['text/*', 'text'],
  ['*/*', 'json'],
  ['application/json, text/plain', 'json'],
  ['text/plain;q=0', 'json'],
  ['text/plain;q=0.5, application/json;q=0.4', 'text'],
  ['text/plain;q=0.5, application/json;q=0.5', 'json'],
  ['text/plain;q=0.001, application/json;q=0.000', 'text'],
  ['text/plain;q=1.5', 'json'], // invalid q: that range is ignored
  ['text/plain;charset=UTF-8', 'text'],
  ['text/plain;charset="utf-8"', 'text'],
  ['text/plain;charset=iso-8859-1', 'json'], // parameter does not match
  ['text/plain;format=flowed', 'json'], // a parameter the representation lacks
  ['text/*;q=0, */*', 'json'], // a type/* range is more specific than */*
  ['text/plain;q=0.5;charset=utf-8, application/json;q=0.4', 'text'], // params after q are accept-ext
  ['TEXT/Plain;Q=0.5, Application/JSON;q=0.4', 'text'], // names are case-insensitive
  ['  text/plain  ;  q=0.5 ,   application/json;q=0.4  ', 'text'], // OWS
  [', , text/plain,', 'text'], // empty list elements are ignored
  ['text/*;charset=utf-8;q=0, text/*', 'json'], // type/* with params (rank 5) beats plain type/* (rank 4)
  ['text/*;q=0, text/*;charset=utf-8', 'text'],
  ['application/x"a, text/plain', 'text'], // stray quote: that element is dropped alone
  ['text/plain;charset=utf-8"x, text/plain;q=0.5, application/json;q=0.4', 'text'],
  ['text/"plain, application/json', 'json'],
  ['text/html', 'json'], // nothing listed is acceptable: JSON, not 406
  ['garbage', 'json'],
  ['', 'json'],
];

for (const [accept, expected] of negotiationCases) {
  test(`GET /version with Accept "${accept}" answers ${expected}`, async () => {
    await withServer(async (base) => {
      const res = await rawRequest(base, '/version', { headers: { accept } });
      if (expected === 'text') assertTextVersion(res);
      else assertJsonVersion(res);
    });
  });
}

test('GET /version without an Accept header answers JSON', async () => {
  await withServer(async (base) => {
    assertJsonVersion(await rawRequest(base, '/version'));
  });
});

test('repeated Accept header lines are combined into one list', async () => {
  await withServer(async (base) => {
    const text = await rawRequest(base, '/version', {
      headers: { accept: ['application/json;q=0.1', 'text/plain'] },
    });
    assertTextVersion(text);

    const json = await rawRequest(base, '/version', {
      headers: { accept: ['text/plain;q=0', 'application/json'] },
    });
    assertJsonVersion(json);
  });
});

test('a comma inside a quoted parameter value does not split the Accept list', async () => {
  await withServer(async (base) => {
    // Split at the quoted comma, "text/plain;q=1" would win. Read correctly,
    // the only text/plain range is inside an accept-ext value, so JSON wins.
    const res = await rawRequest(base, '/version', {
      headers: { accept: 'application/json;q=0.5;ext="x,text/plain;q=1,y"' },
    });
    assertJsonVersion(res);
  });
});

test('a stray quote in Accept drops only its own element', async () => {
  await withServer(async (base) => {
    // The quote is not after `=`, so it does not open a quoted-string. Had it
    // opened one, the comma would be swallowed and text/plain lost.
    const res = await rawRequest(base, '/version', {
      headers: { accept: 'application/x"a, text/plain' },
    });
    assertTextVersion(res);
  });
});

test('quoted parameter values may hold commas and semicolons', async () => {
  await withServer(async (base) => {
    const res = await rawRequest(base, '/version', {
      headers: { accept: 'text/plain;charset="a,b;c", application/json;q=0.5' },
    });
    assertJsonVersion(res);
  });
});

test('GET /version answers with a strong ETag and Vary: Accept on 200', async () => {
  await withServer(async (base) => {
    const json = await rawRequest(base, '/version');
    const text = await rawRequest(base, '/version', { headers: { accept: 'text/plain' } });

    for (const res of [json, text]) {
      assert.match(res.headers.etag, /^"[^"W/]+"$/); // quoted, not weak
      assert.equal(res.headers.vary, 'Accept');
    }
  });
});

test('the two representations have different ETags', async () => {
  await withServer(async (base) => {
    const json = await rawRequest(base, '/version');
    const text = await rawRequest(base, '/version', { headers: { accept: 'text/plain' } });
    assert.notEqual(json.headers.etag, text.headers.etag);
  });
});

test('If-None-Match with the ETag of the chosen representation returns 304 with no body', async () => {
  await withServer(async (base) => {
    const first = await rawRequest(base, '/version', { headers: { accept: 'text/plain' } });
    const res = await rawRequest(base, '/version', {
      headers: { accept: 'text/plain', 'if-none-match': first.headers.etag },
    });

    assert.equal(res.status, 304);
    assert.equal(res.body, '');
    assert.equal(res.headers['content-type'], undefined);
    assert.equal(res.headers['content-length'], undefined);
    assert.equal(res.headers.etag, first.headers.etag);
    assert.equal(res.headers.vary, 'Accept');
  });
});

test('If-None-Match with the ETag of the other representation does not return 304', async () => {
  await withServer(async (base) => {
    const json = await rawRequest(base, '/version');
    const res = await rawRequest(base, '/version', {
      headers: { accept: 'text/plain', 'if-none-match': json.headers.etag },
    });
    assertTextVersion(res);
  });
});

test('If-None-Match * returns 304 for both representations', async () => {
  await withServer(async (base) => {
    for (const accept of ['text/plain', 'application/json']) {
      const res = await rawRequest(base, '/version', {
        headers: { accept, 'if-none-match': '*' },
      });
      assert.equal(res.status, 304);
      assert.equal(res.body, '');
    }
  });
});

test('If-None-Match matches within a list of entity-tags', async () => {
  await withServer(async (base) => {
    const first = await rawRequest(base, '/version');
    const res = await rawRequest(base, '/version', {
      headers: { 'if-none-match': `"other", ${first.headers.etag}, "more"` },
    });
    assert.equal(res.status, 304);
  });
});

test('If-None-Match compares weakly, so a W/ prefix still matches', async () => {
  await withServer(async (base) => {
    const first = await rawRequest(base, '/version');
    const res = await rawRequest(base, '/version', {
      headers: { 'if-none-match': `W/${first.headers.etag}` },
    });
    assert.equal(res.status, 304);
  });
});

test('If-None-Match handles commas inside quoted entity-tags', async () => {
  await withServer(async (base) => {
    const first = await rawRequest(base, '/version');
    const res = await rawRequest(base, '/version', {
      headers: { 'if-none-match': `W/"a,b", ${first.headers.etag}` },
    });
    assert.equal(res.status, 304);
  });
});

test('a malformed If-None-Match entity-tag matches nothing and returns 200', async () => {
  await withServer(async (base) => {
    const first = await rawRequest(base, '/version');
    for (const value of [`${first.headers.etag.slice(1, -1)}`, `"abc`]) {
      const res = await rawRequest(base, '/version', { headers: { 'if-none-match': value } });
      assertJsonVersion(res);
    }
  });
});

test('a malformed If-None-Match element is dropped alone, the matching entity-tag still counts', async () => {
  await withServer(async (base) => {
    const first = await rawRequest(base, '/version');
    const res = await rawRequest(base, '/version', {
      headers: { 'if-none-match': `${first.headers.etag}, bad` },
    });
    assert.equal(res.status, 304);
  });
});

test('a stray quote in If-None-Match does not swallow the entity-tag after it', async () => {
  await withServer(async (base) => {
    // The quote in abc"def is not at the start of an element, so it does not
    // open a quoted-string. Had it opened one, the matching tag would be lost.
    const first = await rawRequest(base, '/version');
    const res = await rawRequest(base, '/version', {
      headers: { 'if-none-match': `abc"def, ${first.headers.etag}` },
    });
    assert.equal(res.status, 304);
  });
});

test('If-None-Match takes precedence over If-Modified-Since', async () => {
  await withServer(async (base) => {
    const future = new Date(Date.now() + 86_400_000).toUTCString();
    const mismatch = await rawRequest(base, '/version', {
      headers: { 'if-none-match': '"nope"', 'if-modified-since': future },
    });
    assertJsonVersion(mismatch);

    const alone = await rawRequest(base, '/version', {
      headers: { 'if-modified-since': future },
    });
    assertJsonVersion(alone);
  });
});

test('POST, PUT and DELETE on /version still return 404', async () => {
  await withServer(async (base) => {
    for (const method of ['POST', 'PUT', 'DELETE']) {
      const res = await rawRequest(base, '/version', { method });
      assert.equal(res.status, 404, method);
      assert.deepEqual(JSON.parse(res.body), { error: 'not_found' }, method);
    }
  });
});

test('HEAD /version answers with the GET headers and no body', async () => {
  await withServer(async (base) => {
    for (const accept of [undefined, 'text/plain']) {
      const headers = accept === undefined ? {} : { accept };
      const get = await rawRequest(base, '/version', { headers });
      const head = await rawRequest(base, '/version', { method: 'HEAD', headers });

      assert.equal(head.status, 200);
      assert.equal(head.body, '');
      assert.equal(head.headers['content-type'], get.headers['content-type']);
      assert.equal(head.headers['content-length'], get.headers['content-length']);
      assert.equal(head.headers.etag, get.headers.etag);
      assert.equal(head.headers.vary, 'Accept');
    }
  });
});

test('HEAD /version with a matching If-None-Match returns 304 with no body', async () => {
  await withServer(async (base) => {
    const first = await rawRequest(base, '/version');
    const res = await rawRequest(base, '/version', {
      method: 'HEAD',
      headers: { 'if-none-match': first.headers.etag },
    });
    assert.equal(res.status, 304);
    assert.equal(res.body, '');
    assert.equal(res.headers.etag, first.headers.etag);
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
