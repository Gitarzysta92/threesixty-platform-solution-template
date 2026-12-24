// Small, safe HTML -> plain text conversion. Shared by the sources.
// Nothing is parsed into a tree and nothing returned is markup: tags are dropped,
// entities are decoded exactly once (a literal `&amp;lt;` becomes `&lt;`).

const NAMED = Object.freeze({
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  hellip: '…', mdash: '—', ndash: '–', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”',
  copy: '©', reg: '®', trade: '™', laquo: '«', raquo: '»', bull: '•', middot: '·',
});
const BLOCK = new Set(['p', 'br', 'li', 'div', 'tr', 'ul', 'ol', 'blockquote', 'pre', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'table', 'section', 'article']);
const DROP = new Set(['script', 'style', 'noscript', 'template', 'head', 'svg']);

/** @param {string} s */
function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-fA-F]{1,6}|#[0-9]{1,7}|[a-zA-Z][a-zA-Z0-9]{1,8});/g, (whole, body) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      if (code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return '�';
      return String.fromCodePoint(code);
    }
    return Object.hasOwn(NAMED, body) ? NAMED[body] : whole;
  });
}

const TAG = /<!--[\s\S]*?(?:-->|$)|<([!?])[^>]*>?|<(\/?)([a-zA-Z][a-zA-Z0-9:-]*)((?:"[^"]*"|'[^']*'|[^'">])*)>?/g;

/**
 * @param {string} html
 * @returns {{text: string, links: string[]}}
 */
function walk(html) {
  const input = String(html ?? '');
  let text = '';
  const links = [];
  let last = 0;
  let dropUntil = null;
  for (const m of input.matchAll(TAG)) {
    if (dropUntil === null) text += decodeEntities(input.slice(last, m.index));
    last = m.index + m[0].length;
    const closing = m[2] === '/';
    const name = (m[3] ?? '').toLowerCase();
    if (!name) continue; // comment, doctype, processing instruction, stray '<'
    if (dropUntil !== null) {
      if (closing && name === dropUntil) dropUntil = null;
      continue;
    }
    if (!closing && DROP.has(name) && !m[4].trimEnd().endsWith('/')) { dropUntil = name; continue; }
    if (BLOCK.has(name)) text += '\n';
    if (name === 'a' && !closing) {
      const href = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i.exec(m[4]);
      const value = href && decodeEntities(href[1] ?? href[2] ?? href[3] ?? '').trim();
      if (value) {
        try {
          const u = new URL(value);
          if ((u.protocol === 'http:' || u.protocol === 'https:') && !links.includes(u.href)) links.push(u.href);
        } catch { /* not a URL: ignored */ }
      }
    }
  }
  if (dropUntil === null) text += decodeEntities(input.slice(last));
  return { text, links };
}

/**
 * Plain text of an HTML fragment. Block tags and <br> become line breaks, white
 * space collapses, content of script/style is dropped.
 * @param {string} html
 * @returns {string}
 */
export function htmlToText(html) {
  return walk(html).text
    .replace(/[ \t\f\v\r]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * The http(s) targets of `<a href>` in document order, normalised, without repeats.
 * @param {string} html
 * @returns {string[]}
 */
export function htmlLinks(html) {
  return walk(html).links;
}
