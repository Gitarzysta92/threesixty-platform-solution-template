import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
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

// fetch always adds `Accept: */*` and cannot send a missing Accept or repeated
// header lines, so the negotiation tests use node:http.
function request(base, { path = '/version', method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(`${base}${path}`, { method, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('error', reject);
    req.end();
  });
}

const TEXT_TYPE = 'text/plain; charset=utf-8';
const JSON_TYPE = 'application/json; charset=utf-8';
const ETAG_RE = /^"[0-9a-f]{64}"$/;

function assertText(res) {
  assert.equal(res.status, 200);
  assert.equal(res.headers['content-type'], TEXT_TYPE);
  assert.equal(res.body, pkg.version); // no newline
}

function assertJson(res) {
  assert.equal(res.status, 200);
  assert.equal(res.headers['content-type'], JSON_TYPE);
  assert.equal(res.body, JSON.stringify({ version: pkg.version }));
}

// The ETag of each representation, read from the server.
async function etagsOf(base) {
  const text = await request(base, { headers: { accept: 'text/plain' } });
  const json = await request(base, { headers: { accept: 'application/json' } });
  return { text: text.headers.etag, json: json.headers.etag };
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

// --- Accept: which representation is chosen ---

test('no Accept header and Accept: */* give JSON', async () => {
  await withServer(async (base) => {
    assertJson(await request(base));
    assertJson(await request(base, { headers: { accept: '*/*' } }));
  });
});

test('an empty Accept header gives JSON', async () => {
  await withServer(async (base) => {
    assertJson(await request(base, { headers: { accept: '' } }));
  });
});

test('Accept chooses text/plain only when it is strictly preferred', async () => {
  const cases = [
    ['text/plain', 'text'],
    ['application/json', 'json'],
    ['text/plain, application/json;q=0.5', 'text'],
    ['application/json, text/plain;q=0.5', 'json'],
    ['*/*;q=0.1, text/plain', 'text'],
    ['text/plain;q=0', 'json'],
    ['TEXT/PLAIN;Q=0.9, application/json;q=0.8', 'text'],
    // `text/*` makes text/plain acceptable and JSON not, so text wins (RFC 9110 12.5.1).
    ['text/*', 'text'],
    ['text/plain, application/json', 'json'], // tie
    ['text/plain;q=0.5, application/json;q=0.5', 'json'], // tie
    ['text/plain;q=0.5, */*;q=0.5', 'json'], // tie through */*
    ['image/png', 'json'], // neither acceptable
    ['image/png, text/plain;q=0', 'json'],
  ];
  await withServer(async (base) => {
    for (const [accept, expected] of cases) {
      const res = await request(base, { headers: { accept } });
      if (expected === 'text') assertText(res);
      else assertJson(res);
    }
  });
});

test('a charset parameter on the range matches the representation charset', async () => {
  const cases = [
    ['text/plain;charset=utf-8', 'text'],
    ['text/plain;charset=UTF-8', 'text'],
    ['text/plain;charset="utf-8"', 'text'],
    ['text/plain; Charset=utf-8', 'text'],
    // A charset that is not utf-8 does not apply, so text is not acceptable.
    ['text/plain;charset=us-ascii', 'json'],
    ['text/plain;charset=us-ascii, text/plain;q=0.5', 'text'],
  ];
  await withServer(async (base) => {
    for (const [accept, expected] of cases) {
      const res = await request(base, { headers: { accept } });
      if (expected === 'text') assertText(res);
      else assertJson(res);
    }
  });
});

test('OWS around items and separators, and empty list elements, are allowed', async () => {
  await withServer(async (base) => {
    assertText(await request(base, { headers: { accept: '  text/plain ; q=0.9 ,application/json;q=0.8  ' } }));
    assertText(await request(base, { headers: { accept: ', text/plain,,' } }));
    assertText(await request(base, { headers: { accept: ' ,, text/plain ,' } }));
  });
});

test('q-values have up to three decimals and are compared exactly', async () => {
  await withServer(async (base) => {
    assertText(await request(base, { headers: { accept: 'text/plain;q=1.000, application/json;q=0.999' } }));
    assertJson(await request(base, { headers: { accept: 'text/plain;q=0.999, application/json;q=1' } }));
    assertText(await request(base, { headers: { accept: 'text/plain;q=0.001, application/json;q=0.' } }));
  });
});

test('parameters after q are accept-ext and do not change the weight', async () => {
  await withServer(async (base) => {
    assertText(await request(base, { headers: { accept: 'text/plain;q=0.5;level=1, application/json;q=0.4' } }));
  });
});

test('commas, semicolons and escaped quotes inside a quoted-string do not split', async () => {
  await withServer(async (base) => {
    // Split at the comma inside the quotes, the first item would be malformed and JSON chosen.
    assertText(await request(base, {
      headers: { accept: 'text/plain;q=0.6;note="a,b;q=0.9", application/json;q=0.5' },
    }));
    assertText(await request(base, {
      headers: { accept: 'text/plain;q=0.5;note="a\\"b,c", application/json;q=0.4' },
    }));
    // A quoted weight is not a qvalue, so the whole field is malformed.
    assertJson(await request(base, { headers: { accept: 'text/plain;q="0.9", application/json;q=0.5' } }));
  });
});

test('specificity: exact type/subtype beats type/* beats */*, and more parameters beat fewer', async () => {
  const cases = [
    ['text/*;q=0.9, text/plain;q=0.1, application/json;q=0.5', 'json'],
    ['text/*;q=0, text/plain;q=0.5', 'text'],
    ['*/*;q=0, text/plain', 'text'],
    ['*/*;q=0.9, text/plain;q=0.1, application/json;q=0.5', 'json'],
    ['text/plain;q=0.5, text/plain;charset=utf-8;q=0.2, application/json;q=0.3', 'json'],
    ['text/plain;q=0.2, text/plain;charset=utf-8;q=0.9, application/json;q=0.5', 'text'],
  ];
  await withServer(async (base) => {
    for (const [accept, expected] of cases) {
      const res = await request(base, { headers: { accept } });
      if (expected === 'text') assertText(res);
      else assertJson(res);
    }
  });
});

test('several Accept header lines are read as one list', async () => {
  await withServer(async (base) => {
    assertText(await request(base, {
      headers: { accept: ['application/json;q=0.5', 'text/plain'] },
    }));
    assertJson(await request(base, {
      headers: { accept: ['text/plain;q=0', 'application/json'] },
    }));
  });
});

test('a malformed Accept gives JSON, even when another item alone would give text', async () => {
  const malformed = [
    'text/plain, application/json;q=2',
    'text/plain;q=1.5',
    'text/plain;q=0.1234',
    'text/plain;q',
    'text/plain;;q=1.5',
    'text/plain;=utf-8',
    'text/plain x',
    'text/plain;charset="utf-8',
    'text',
    '*/json, text/plain',
    'text/plain, junk',
  ];
  await withServer(async (base) => {
    for (const accept of malformed) {
      assertJson(await request(base, { headers: { accept } }));
    }
  });
});

test('empty parameter elements (a `;` with only OWS after it) are allowed', async () => {
  await withServer(async (base) => {
    assertText(await request(base, { headers: { accept: 'text/plain;' } }));
    assertText(await request(base, { headers: { accept: 'text/plain;;' } }));
    assertText(await request(base, { headers: { accept: 'text/plain;;q=0.5, application/json;q=0.4' } }));
    assertText(await request(base, { headers: { accept: 'text/plain; ' } }));
    assertText(await request(base, { headers: { accept: 'text/plain;charset=utf-8;' } }));
    assertText(await request(base, { headers: { accept: 'text/plain;q=0.5;, application/json;q=0.4' } }));
    assertText(await request(base, { headers: { accept: 'text/plain; ;\t; q=0.5, application/json;q=0.4' } }));
    // The control: the same weights without the empty elements.
    assertText(await request(base, { headers: { accept: 'text/plain;q=0.5, application/json;q=0.4' } }));
    // An empty element does not hide a malformed one after it.
    assertJson(await request(base, { headers: { accept: 'text/plain;;q=2' } }));
    assertJson(await request(base, { headers: { accept: 'text/plain;; junk' } }));
  });
});

// --- ETag, Vary ---

test('200 responses have a strong quoted ETag, different per representation and stable', async () => {
  await withServer(async (base) => {
    const text = await request(base, { headers: { accept: 'text/plain' } });
    const json = await request(base, { headers: { accept: 'application/json' } });
    assert.match(text.headers.etag, ETAG_RE);
    assert.match(json.headers.etag, ETAG_RE);
    assert.notEqual(text.headers.etag, json.headers.etag);

    assert.equal(
      text.headers.etag,
      `"${createHash('sha256').update(text.body).digest('hex')}"`,
    );
    assert.equal(
      json.headers.etag,
      `"${createHash('sha256').update(json.body).digest('hex')}"`,
    );

    const again = await etagsOf(base);
    assert.equal(again.text, text.headers.etag);
    assert.equal(again.json, json.headers.etag);
  });
});

test('200 and 304 responses of /version send Vary: Accept', async () => {
  await withServer(async (base) => {
    const { text, json } = await etagsOf(base);
    const ok = await request(base, { headers: { accept: 'text/plain' } });
    const notModified = await request(base, {
      headers: { accept: 'text/plain', 'if-none-match': text },
    });
    assert.equal(ok.headers.vary, 'Accept');
    assert.equal(notModified.status, 304);
    assert.equal(notModified.headers.vary, 'Accept');

    const okJson = await request(base);
    const notModifiedJson = await request(base, { headers: { 'if-none-match': json } });
    assert.equal(okJson.headers.vary, 'Accept');
    assert.equal(notModifiedJson.status, 304);
    assert.equal(notModifiedJson.headers.vary, 'Accept');
  });
});

// --- If-None-Match ---

test('exact If-None-Match gives 304 with no body, ETag and Vary, and no body headers', async () => {
  await withServer(async (base) => {
    const { json } = await etagsOf(base);
    const res = await request(base, { headers: { 'if-none-match': json } });
    assert.equal(res.status, 304);
    assert.equal(res.body, '');
    assert.equal(res.headers.etag, json);
    assert.equal(res.headers.vary, 'Accept');
    assert.equal(res.headers['content-type'], undefined);
    assert.equal(res.headers['content-length'], undefined);
  });
});

test('the 304 of the text representation has no body either', async () => {
  await withServer(async (base) => {
    const { text } = await etagsOf(base);
    const res = await request(base, { headers: { accept: 'text/plain', 'if-none-match': text } });
    assert.equal(res.status, 304);
    assert.equal(res.body, '');
    assert.equal(res.headers.etag, text);
    assert.equal(res.headers['content-type'], undefined);
  });
});

test('If-None-Match is compared with the ETag of the selected representation only', async () => {
  await withServer(async (base) => {
    const { text, json } = await etagsOf(base);
    // The text ETag does not match the JSON representation: 200 JSON.
    assertJson(await request(base, { headers: { 'if-none-match': text } }));
    // The JSON ETag does not match the text representation: 200 text.
    assertText(await request(base, { headers: { accept: 'text/plain', 'if-none-match': json } }));
  });
});

test('weak comparison: a W/ prefix on either side is ignored', async () => {
  await withServer(async (base) => {
    const { json } = await etagsOf(base);
    const weakRequest = await request(base, { headers: { 'if-none-match': `W/${json}` } });
    assert.equal(weakRequest.status, 304);
    assert.equal(weakRequest.headers.etag, json); // the server's ETag is strong
  });
});

test('If-None-Match can be a list of entity-tags, with OWS and empty elements', async () => {
  await withServer(async (base) => {
    const { json } = await etagsOf(base);
    const list = await request(base, { headers: { 'if-none-match': `"x", ${json}` } });
    assert.equal(list.status, 304);

    const spaced = await request(base, {
      headers: { 'if-none-match': ` ,"x" ,, W/${json} , ` },
    });
    assert.equal(spaced.status, 304);

    const lines = await request(base, { headers: { 'if-none-match': ['"x"', json] } });
    assert.equal(lines.status, 304);
  });
});

test('a comma inside an opaque-tag does not split the list', async () => {
  await withServer(async (base) => {
    const { json } = await etagsOf(base);
    // `"a,b"` is one entity-tag, so the list is valid and matches the JSON ETag.
    const valid = await request(base, { headers: { 'if-none-match': `"a,b", ${json}` } });
    assert.equal(valid.status, 304);

    // `"x,"` is one entity-tag, and `"hex"` follows without a comma. The list is invalid
    // and is ignored. Splitting at the comma inside the quotes would wrongly match.
    const invalid = await request(base, { headers: { 'if-none-match': `"x,"${json}` } });
    assertJson(invalid);
  });
});

test('If-None-Match: * matches whenever the resource exists, for both representations', async () => {
  await withServer(async (base) => {
    const json = await request(base, { headers: { 'if-none-match': '*' } });
    assert.equal(json.status, 304);
    assert.equal(json.body, '');
    assert.match(json.headers.etag, ETAG_RE);

    const text = await request(base, { headers: { accept: 'text/plain', 'if-none-match': '*' } });
    assert.equal(text.status, 304);
    assert.equal(text.body, '');
  });
});

test('a non-matching If-None-Match gives 200 with the body', async () => {
  await withServer(async (base) => {
    assertJson(await request(base, { headers: { 'if-none-match': '"0000"' } }));
    assertJson(await request(base, { headers: { 'if-none-match': '"a", "b"' } }));
  });
});

test('an invalid If-None-Match is ignored and gives 200', async () => {
  await withServer(async (base) => {
    const { json } = await etagsOf(base);
    const invalid = [
      json.slice(1, -1), // unquoted
      `"${json.slice(1, -1)}`, // unterminated
      `*, ${json}`, // `*` is not in a list
      `W/ ${json}`, // no space after W/
      `${json} junk`,
      `${json}"`,
      ',',
    ];
    for (const value of invalid) {
      assertJson(await request(base, { headers: { 'if-none-match': value } }));
    }
  });
});

// --- HEAD ---

test('HEAD /version json: GET headers with Content-Length of the JSON body, and no body', async () => {
  await withServer(async (base) => {
    const get = await request(base);
    const res = await request(base, { method: 'HEAD' });
    assert.equal(res.status, 200);
    assert.equal(res.body, '');
    assert.equal(res.headers['content-type'], JSON_TYPE);
    assert.equal(res.headers['content-length'], String(Buffer.byteLength(get.body)));
    assert.equal(res.headers.etag, get.headers.etag);
    assert.equal(res.headers.vary, 'Accept');
  });
});

test('HEAD /version text: GET headers with Content-Length of the text body, and no body', async () => {
  await withServer(async (base) => {
    const get = await request(base, { headers: { accept: 'text/plain' } });
    const res = await request(base, { method: 'HEAD', headers: { accept: 'text/plain' } });
    assert.equal(res.status, 200);
    assert.equal(res.body, '');
    assert.equal(res.headers['content-type'], TEXT_TYPE);
    assert.equal(res.headers['content-length'], String(Buffer.byteLength(pkg.version)));
    assert.equal(res.headers.etag, get.headers.etag);
    assert.equal(res.headers.vary, 'Accept');
  });
});

test('HEAD /version with a matching If-None-Match gives 304 with no body, as GET does', async () => {
  await withServer(async (base) => {
    const { json, text } = await etagsOf(base);
    const res = await request(base, { method: 'HEAD', headers: { 'if-none-match': json } });
    assert.equal(res.status, 304);
    assert.equal(res.body, '');
    assert.equal(res.headers.etag, json);
    assert.equal(res.headers.vary, 'Accept');
    assert.equal(res.headers['content-type'], undefined);
    assert.equal(res.headers['content-length'], undefined);

    const textRes = await request(base, {
      method: 'HEAD',
      headers: { accept: 'text/plain', 'if-none-match': text },
    });
    assert.equal(textRes.status, 304);
    assert.equal(textRes.body, '');
  });
});

test('HEAD on /healthz and on unknown paths gives 404', async () => {
  await withServer(async (base) => {
    const health = await request(base, { path: '/healthz', method: 'HEAD' });
    assert.equal(health.status, 404);
    const unknown = await request(base, { path: '/nope', method: 'HEAD' });
    assert.equal(unknown.status, 404);
  });
});

test('methods other than GET and HEAD on /version stay 404, even with a matching If-None-Match', async () => {
  await withServer(async (base) => {
    const { json } = await etagsOf(base);
    const res = await request(base, {
      method: 'POST',
      headers: { 'if-none-match': json },
    });
    assert.equal(res.status, 404);
    assert.deepEqual(JSON.parse(res.body), { error: 'not_found' });
  });
});

// --- Long inputs ---

test('a long run of spaces and tabs in Accept and If-None-Match is trimmed correctly', async () => {
  await withServer(async (base) => {
    // Kept under Node's default 16 KB header limit.
    const pad = ' \t'.repeat(1500);
    assertText(await request(base, {
      headers: { accept: `${pad}text/plain${pad};q=0.9${pad}, application/json;q=0.5${pad}` },
    }));
    const { json } = await etagsOf(base);
    const res = await request(base, { headers: { 'if-none-match': `${pad}${json}${pad}` } });
    assert.equal(res.status, 304);
  });
});
