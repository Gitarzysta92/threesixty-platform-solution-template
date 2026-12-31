import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const packageJsonPath = fileURLToPath(new URL('../package.json', import.meta.url));
const { version } = JSON.parse(readFileSync(packageJsonPath, 'utf8'));

// The two representations of GET /version. Their bodies differ, so each has
// its own ETag. The ETag is a hash of the body, so it is stable for a version.
function entityTag(body) {
  return `"${createHash('sha256').update(body).digest('hex')}"`;
}

const textVersion = { contentType: 'text/plain; charset=utf-8', body: version };
const jsonVersion = { contentType: 'application/json; charset=utf-8', body: JSON.stringify({ version }) };
textVersion.etag = entityTag(textVersion.body);
jsonVersion.etag = entityTag(jsonVersion.body);

// Media types that the two representations have, with their parameters.
const TEXT_TYPE = { type: 'text', subtype: 'plain', params: new Map([['charset', 'utf-8']]) };
const JSON_TYPE = { type: 'application', subtype: 'json', params: new Map([['charset', 'utf-8']]) };

function sendJson(res, statusCode, body) {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
  });
  res.end(payload);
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

// --- Grammar pieces (RFC 9110 5.6.2, 5.6.4, 5.6.6, 12.4.2) ---

const OWS = '[ \\t]*';
const TOKEN = "[!#$%&'*+.^_`|~0-9A-Za-z-]+";
const QUOTED_STRING = '"(?:[\\t \\x21\\x23-\\x5b\\x5d-\\x7e\\x80-\\xff]|\\\\[\\t \\x21-\\x7e\\x80-\\xff])*"';

const MEDIA_RANGE = new RegExp(`^(${TOKEN})/(${TOKEN})`);
// Sticky: matched at lastIndex. `;` OWS [ name [ "=" value ] ], where the value
// is a token or a quoted-string, so a `,` or `;` inside quotes is not a separator.
// The name is optional: an empty parameter element (RFC 9110 5.6.6) matches with no name.
const PARAMETER = new RegExp(`${OWS};${OWS}(?:(${TOKEN})(?:=(${TOKEN}|${QUOTED_STRING}))?)?`, 'y');
// Sticky: an entity-tag. `,` is allowed inside the quotes of an opaque-tag.
const ENTITY_TAG = /(?:W\/)?("[\x21\x23-\x7e\x80-\xff]*")/y;

// Scans from both ends. A regex like /[ \t]+$/g is quadratic on a long run of spaces.
function trimOws(text) {
  let start = 0;
  let end = text.length;
  while (start < end && (text[start] === ' ' || text[start] === '\t')) start++;
  while (end > start && (text[end - 1] === ' ' || text[end - 1] === '\t')) end--;
  return text.slice(start, end);
}

function skipOws(text, pos) {
  while (text[pos] === ' ' || text[pos] === '\t') pos++;
  return pos;
}

function unquote(quoted) {
  return quoted.slice(1, -1).replace(/\\(.)/g, '$1');
}

// Splits a list on the commas that are outside quoted-strings.
// Returns null when a quoted-string is not closed.
function splitOutsideQuotes(text) {
  const items = [];
  let item = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '\\') {
        item += c + (text[i + 1] ?? '');
        i++;
        continue;
      }
      if (c === '"') inQuotes = false;
      item += c;
    } else if (c === '"') {
      inQuotes = true;
      item += c;
    } else if (c === ',') {
      items.push(item);
      item = '';
    } else {
      item += c;
    }
  }
  if (inQuotes) return null;
  items.push(item);
  return items;
}

// A weight is a qvalue, in thousandths. Returns null when it is not a qvalue.
function parseWeight(text) {
  const m = /^(?:(0)(?:\.(\d{0,3}))?|1(?:\.(0{0,3}))?)$/.exec(text);
  if (m === null) return null;
  if (m[1] === undefined) return 1000; // "1", "1.", "1.000"
  return Number((m[2] ?? '').padEnd(3, '0'));
}

// Parses one media-range with its parameters and weight. Returns null when it is malformed.
// Parameters after the weight are accept-ext and are ignored.
function parseMediaRange(text) {
  const head = MEDIA_RANGE.exec(text);
  if (head === null) return null;
  const type = head[1].toLowerCase();
  const subtype = head[2].toLowerCase();
  if (type === '*' && subtype !== '*') return null;

  const range = { type, subtype, params: [], weight: 1000 };
  let weighted = false;
  let pos = head[0].length;
  for (;;) {
    PARAMETER.lastIndex = pos;
    const p = PARAMETER.exec(text);
    if (p === null) break;
    pos = PARAMETER.lastIndex;
    if (p[1] === undefined) continue; // an empty parameter element is skipped
    const name = p[1].toLowerCase();
    const value = p[2];
    if (name === 'q' && !weighted) {
      if (value === undefined || value.startsWith('"')) return null;
      const weight = parseWeight(value);
      if (weight === null) return null;
      range.weight = weight;
      weighted = true;
    } else if (!weighted) {
      if (value === undefined) return null;
      range.params.push([name, value.startsWith('"') ? unquote(value) : value]);
    }
  }
  if (trimOws(text.slice(pos)) !== '') return null;
  return range;
}

// Returns the media-ranges of an Accept field value, or null when the field is malformed.
// Empty list elements are allowed (RFC 9110 5.6.1).
function parseAccept(value) {
  const items = splitOutsideQuotes(value);
  if (items === null) return null;
  const ranges = [];
  for (const item of items) {
    const text = trimOws(item);
    if (text === '') continue;
    const range = parseMediaRange(text);
    if (range === null) return null;
    ranges.push(range);
  }
  return ranges;
}

// A media-range applies to a media type when its type and subtype match (`*` matches anything)
// and each of its parameters is also a parameter of the media type. This is the rule of
// RFC 9110 12.5.1, applied to the Content-Type we send. Names are case-insensitive. The charset
// value is compared case-insensitively too (RFC 9110 8.3.1), so `text/plain;charset=utf-8`
// applies to our `text/plain; charset=utf-8`. Any other charset, such as `us-ascii`, does not
// apply, so that range says nothing about text and the server does not try to convert.
function rangeAppliesTo(range, mediaType) {
  if (range.type !== '*' && range.type !== mediaType.type) return false;
  if (range.subtype !== '*' && range.subtype !== mediaType.subtype) return false;
  return range.params.every(([name, value]) => {
    const actual = mediaType.params.get(name);
    if (actual === undefined) return false;
    return name === 'charset' ? actual === value.toLowerCase() : actual === value;
  });
}

// The quality of a media type (in thousandths), from the most specific applicable range.
// An exact type/subtype beats type/*, which beats */*. For the same kind, a range with more
// parameters beats one with fewer. If two ranges are equally specific, the higher weight wins.
// A media type that no range applies to has quality 0 (not acceptable).
function qualityOf(ranges, mediaType) {
  let best = null; // { level, count, weight }
  for (const range of ranges) {
    if (!rangeAppliesTo(range, mediaType)) continue;
    const level = range.type === '*' ? 0 : range.subtype === '*' ? 1 : 2;
    const count = range.params.length;
    if (best === null || level > best.level || (level === best.level && count > best.count)) {
      best = { level, count, weight: range.weight };
    } else if (level === best.level && count === best.count) {
      best.weight = Math.max(best.weight, range.weight);
    }
  }
  return best === null ? 0 : best.weight;
}

// True when the client prefers text/plain over application/json. Ties, a missing or malformed
// Accept, and neither being acceptable all give JSON.
function prefersText(accept) {
  if (accept === undefined) return false;
  const ranges = parseAccept(accept);
  if (ranges === null) return false;
  return qualityOf(ranges, TEXT_TYPE) > qualityOf(ranges, JSON_TYPE);
}

// Returns '*', the list of entity-tags (quotes kept, W/ removed), or null when the field is
// invalid. An invalid field is ignored (RFC 9110 13.1.2).
function parseIfNoneMatch(value) {
  const text = trimOws(value);
  if (text === '*') return '*';
  const tags = [];
  let pos = 0;
  for (;;) {
    pos = skipOws(text, pos);
    if (pos === text.length) break;
    if (text[pos] === ',') { // empty list element
      pos++;
      continue;
    }
    ENTITY_TAG.lastIndex = pos;
    const m = ENTITY_TAG.exec(text);
    if (m === null) return null;
    tags.push(m[1]);
    pos = skipOws(text, ENTITY_TAG.lastIndex);
    if (pos < text.length) {
      if (text[pos] !== ',') return null;
      pos++;
    }
  }
  return tags;
}

// Weak comparison (RFC 9110 13.1.2): W/ is ignored. Our ETags are strong, so comparing
// the opaque-tags is enough.
function ifNoneMatchMatches(value, etag) {
  if (value === undefined) return false;
  const tags = parseIfNoneMatch(value);
  if (tags === null) return false;
  return tags === '*' || tags.includes(etag);
}

// GET and HEAD /version. The representation is chosen by Accept, then If-None-Match is checked
// against the ETag of that representation only. HEAD gets the same status and headers as GET,
// including the Content-Length of the body GET would send, but no body (RFC 9110 9.3.2).
function sendVersion(req, res) {
  const representation = prefersText(req.headers.accept) ? textVersion : jsonVersion;
  const validators = { ETag: representation.etag, Vary: 'Accept' };

  if (ifNoneMatchMatches(req.headers['if-none-match'], representation.etag)) {
    res.writeHead(304, validators);
    res.end();
    return;
  }
  res.writeHead(200, {
    ...validators,
    'Content-Type': representation.contentType,
    'Content-Length': Buffer.byteLength(representation.body),
  });
  res.end(req.method === 'HEAD' ? undefined : representation.body);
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
