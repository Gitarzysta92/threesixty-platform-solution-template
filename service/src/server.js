import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const packageJsonPath = fileURLToPath(new URL('../package.json', import.meta.url));
const { version } = JSON.parse(readFileSync(packageJsonPath, 'utf8'));

function sendJson(res, statusCode, body) {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

// Splits on `separator` except where it sits inside a quoted-string. A `"`
// opens one only where `opensQuote(elementSoFar)` says the grammar allows it;
// elsewhere it is an ordinary character. `escapes` says whether a backslash
// quotes the next character inside a quoted-string.
function splitOutside(text, separator, { opensQuote, escapes }) {
  const parts = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (escapes && ch === '\\' && i + 1 < text.length) {
        current += ch + text[++i];
        continue;
      }
      if (ch === '"') inQuotes = false;
      current += ch;
    } else if (ch === '"' && opensQuote(current)) {
      inQuotes = true;
      current += ch;
    } else if (ch === separator) {
      parts.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  parts.push(current);
  return parts;
}

const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const QUOTED_STRING = /^"((?:[\t \x21\x23-\x5b\x5d-\x7e\x80-\xff]|\\[\t \x21-\x7e\x80-\xff])*)"$/;
const QVALUE = /^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/;

// Returns the value of a parameter, or null when it is malformed.
function parseParamValue(value) {
  if (value.startsWith('"')) {
    const match = QUOTED_STRING.exec(value);
    return match ? match[1].replace(/\\(.)/g, '$1') : null;
  }
  return TOKEN.test(value) ? value : null;
}

// Parses one element of an Accept list. Returns null when it is malformed.
// Parameter names and values are lower-cased; parameters after `q` are ignored.
function parseMediaRange(element) {
  const [mediaRange, ...rawParams] = splitOutside(element, ';', ACCEPT_SPLIT).map((part) => part.trim());
  const [type = '', subtype = '', ...rest] = mediaRange.split('/');
  if (rest.length > 0 || !TOKEN.test(type) || !TOKEN.test(subtype)) return null;
  if (type === '*' && subtype !== '*') return null;

  const params = new Map();
  let q = 1;
  for (const raw of rawParams) {
    if (raw === '') continue;
    const eq = raw.indexOf('=');
    if (eq < 0) return null;
    const name = raw.slice(0, eq).trim().toLowerCase();
    const value = raw.slice(eq + 1).trim();
    if (!TOKEN.test(name)) return null;
    if (name === 'q') {
      if (!QVALUE.test(value)) return null;
      q = Number(value);
      break;
    }
    const parsed = parseParamValue(value);
    if (parsed === null) return null;
    params.set(name, parsed.toLowerCase());
  }
  return { type: type.toLowerCase(), subtype: subtype.toLowerCase(), params, q };
}

// In Accept a quoted-string can only be a parameter value, so it opens right after `=`.
const ACCEPT_SPLIT = {
  opensQuote: (current) => current.trimEnd().endsWith('='),
  escapes: true,
};

function parseAccept(header) {
  const ranges = [];
  for (const element of splitOutside(header, ',', ACCEPT_SPLIT)) {
    const trimmed = element.trim();
    if (trimmed === '') continue;
    const range = parseMediaRange(trimmed);
    if (range) ranges.push(range);
  }
  return ranges;
}

// How specifically a media range applies to a representation: -1 when it does
// not apply, otherwise higher is more specific. The ranks are 7, 6, 5, 4, 1, 0:
// type/subtype with params, type/subtype, type/* with params, type/*,
// */* with params, */*. The README documents this order.
function matchSpecificity(range, representation) {
  if (range.type !== '*' && range.type !== representation.type) return -1;
  if (range.subtype !== '*' && range.subtype !== representation.subtype) return -1;
  for (const [name, value] of range.params) {
    if (representation.params.get(name) !== value) return -1;
  }
  return (range.type === '*' ? 0 : 4) +
    (range.subtype === '*' ? 0 : 2) +
    (range.params.size > 0 ? 1 : 0);
}

// The q of the most specific range that applies. Ties keep the first range.
function acceptQuality(ranges, representation) {
  let bestSpecificity = -1;
  let q = 0;
  for (const range of ranges) {
    const specificity = matchSpecificity(range, representation);
    if (specificity > bestSpecificity) {
      bestSpecificity = specificity;
      q = range.q;
    }
  }
  return q;
}

function strongEtag(body) {
  return `"${createHash('sha256').update(body).digest('hex').slice(0, 32)}"`;
}

const VERSION_REPRESENTATIONS = {
  text: {
    type: 'text',
    subtype: 'plain',
    params: new Map([['charset', 'utf-8']]),
    contentType: 'text/plain; charset=utf-8',
    body: version,
  },
  json: {
    type: 'application',
    subtype: 'json',
    params: new Map([['charset', 'utf-8']]),
    contentType: 'application/json; charset=utf-8',
    body: JSON.stringify({ version }),
  },
};
for (const representation of Object.values(VERSION_REPRESENTATIONS)) {
  representation.etag = strongEtag(representation.body);
}

// JSON unless the client prefers text/plain (strictly higher q). No 406.
function negotiateVersion(acceptHeader) {
  const ranges = parseAccept(acceptHeader ?? '');
  const textQ = acceptQuality(ranges, VERSION_REPRESENTATIONS.text);
  const jsonQ = acceptQuality(ranges, VERSION_REPRESENTATIONS.json);
  return textQ > jsonQ ? VERSION_REPRESENTATIONS.text : VERSION_REPRESENTATIONS.json;
}

const ETAG_LIST_ITEM = /^(?:W\/)?"[\x21\x23-\x7e\x80-\xff]*"$/;

// In If-None-Match a quoted-string can only start an entity-tag: at the start
// of a list element, or right after its `W/`. Backslashes are not escapes.
const IF_NONE_MATCH_SPLIT = {
  opensQuote: (current) => ['', 'W/'].includes(current.trim()),
  escapes: false,
};

function opaqueTag(etag) {
  return etag.startsWith('W/') ? etag.slice(2) : etag;
}

// Weak comparison. A malformed entity-tag is dropped alone; the others still count.
function ifNoneMatchMatches(header, etag) {
  if (header === undefined) return false;
  if (header.trim() === '*') return true;
  const items = splitOutside(header, ',', IF_NONE_MATCH_SPLIT)
    .map((item) => item.trim())
    .filter((item) => item !== '');
  return items.some((item) => ETAG_LIST_ITEM.test(item) && opaqueTag(item) === opaqueTag(etag));
}

// Answers GET and HEAD. A HEAD response has the headers of the GET response and no body.
function sendVersion(req, res) {
  const representation = negotiateVersion(req.headers.accept);
  const headers = { ETag: representation.etag, Vary: 'Accept' };

  if (ifNoneMatchMatches(req.headers['if-none-match'], representation.etag)) {
    res.writeHead(304, headers);
    res.end();
    return;
  }

  res.writeHead(200, {
    ...headers,
    'Content-Type': representation.contentType,
    'Content-Length': Buffer.byteLength(representation.body),
  });
  res.end(req.method === 'HEAD' ? undefined : representation.body);
}

// A client can send a target that is not a valid URL, such as `//`. It has no
// path here, so it gets the 404 of an unknown path instead of an exception.
function pathOf(target) {
  try {
    return new URL(target, 'http://localhost').pathname;
  } catch {
    return undefined;
  }
}

export function createHealthServer() {
  return createServer((req, res) => {
    const pathname = pathOf(req.url ?? '/');

    if (req.method === 'GET' && pathname === '/healthz') {
      sendJson(res, 200, { status: 'ok' });
    } else if ((req.method === 'GET' || req.method === 'HEAD') && pathname === '/version') {
      sendVersion(req, res);
    } else {
      sendJson(res, 404, { error: 'not_found' });
    }
  });
}

export function startServer({ port = Number(process.env.PORT ?? 8080), host } = {}) {
  const server = createHealthServer();
  server.listen(port, host);
  return server;
}

const isMain = process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  const server = startServer();
  server.on('listening', () => {
    const { port } = server.address();
    console.log(`listening on port ${port}`);
  });

  const shutdown = () => {
    server.close(() => process.exit(0));
    // Force exit if connections linger.
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on('SIGTERM', shutdown);
}
