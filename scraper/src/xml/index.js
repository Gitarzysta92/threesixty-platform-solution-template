// Small, safe XML reader for feeds. Owned by Feeds (see docs/contracts.md).
//
// What it does: elements, attributes, text, CDATA, namespaces (resolved to
// URIs), comments and processing instructions (skipped), the five predefined
// entities and numeric character references.
//
// What it refuses (ParseError): any DOCTYPE, so no entity declarations exist
// and nothing can be expanded (billion laughs, external entities); any other
// named entity; a declared encoding other than UTF-8; control characters that
// XML 1.0 forbids; unbalanced or duplicate attributes; unknown prefixes.
// Limits: input length, element count and depth (SizeLimitError / ParseError).

import { ParseError, SizeLimitError } from '../contracts.js';

/**
 * @typedef {object} XmlElement
 * @property {string} name                  local name, e.g. 'item' for <rss:item>
 * @property {string} uri                   namespace URI, '' when none
 * @property {Record<string, string>} attrs attributes by qualified name, e.g. 'xml:lang'
 * @property {XmlElement[]} children
 * @property {string} text                  direct character data (text + CDATA), not trimmed
 */

/**
 * @typedef {object} XmlLimits
 * @property {number} [maxChars=5242880]    input length in UTF-16 units
 * @property {number} [maxNodes=50000]      elements in the document
 * @property {number} [maxDepth=64]         nesting depth
 */

const XML_NS = 'http://www.w3.org/XML/1998/namespace';
const PREDEFINED = Object.freeze({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" });
const NAME_START = /[A-Za-z_:À-￿]/;
const NAME_CHAR = /[A-Za-z0-9_:.\-·À-￿]/;
// Characters XML 1.0 forbids (surrogates are handled by the code-point check).
const FORBIDDEN = /[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/;

/**
 * Parses an XML document. Throws ParseError or SizeLimitError.
 * @param {string} input
 * @param {XmlLimits} [limits]
 * @returns {XmlElement} the root element
 */
export function parseXml(input, limits = {}) {
  const maxChars = limits.maxChars ?? 5 * 1024 * 1024;
  const maxNodes = limits.maxNodes ?? 50_000;
  const maxDepth = limits.maxDepth ?? 64;
  if (typeof input !== 'string') throw new ParseError('XML input must be a string');
  if (input.length > maxChars) throw new SizeLimitError(`XML longer than ${maxChars} characters`);
  return new Parser(input, maxNodes, maxDepth).document();
}

/**
 * Children of `el` with the given namespace URI and local name.
 * @param {XmlElement} el
 * @param {string} uri
 * @param {string} name
 * @returns {XmlElement[]}
 */
export function childrenNamed(el, uri, name) {
  return el.children.filter((c) => c.uri === uri && c.name === name);
}

/**
 * First child with the given namespace URI and local name, or undefined.
 * @param {XmlElement} el
 * @param {string} uri
 * @param {string} name
 * @returns {XmlElement | undefined}
 */
export function childNamed(el, uri, name) {
  return el.children.find((c) => c.uri === uri && c.name === name);
}

/**
 * All character data below `el`, in document order, without markup.
 * @param {XmlElement} el
 * @returns {string}
 */
export function deepText(el) {
  let out = el.text;
  for (const child of el.children) out += deepText(child);
  return out;
}

class Parser {
  /**
   * @param {string} src
   * @param {number} maxNodes
   * @param {number} maxDepth
   */
  constructor(src, maxNodes, maxDepth) {
    this.src = src;
    this.pos = 0;
    this.nodes = 0;
    this.maxNodes = maxNodes;
    this.maxDepth = maxDepth;
  }

  /** @returns {XmlElement} */
  document() {
    if (this.src.charCodeAt(0) === 0xfeff) this.pos = 1;
    this.prolog();
    const root = this.element([{ xml: XML_NS, '': '' }], 1);
    this.misc();
    if (this.pos < this.src.length) this.fail('content after the root element');
    return root;
  }

  /** @param {string} message @returns {never} */
  fail(message) {
    throw new ParseError(`XML: ${message} at ${this.pos}`);
  }

  prolog() {
    if (this.src.startsWith('<?xml', this.pos) && /\s/.test(this.src.charAt(this.pos + 5))) {
      const end = this.src.indexOf('?>', this.pos);
      if (end < 0) this.fail('unterminated XML declaration');
      const decl = this.src.slice(this.pos, end);
      const enc = /\sencoding\s*=\s*["']([^"']*)["']/.exec(decl);
      if (enc && enc[1].toLowerCase() !== 'utf-8' && enc[1].toLowerCase() !== 'utf8') {
        throw new ParseError(`XML: declared encoding ${enc[1]} is not supported, only UTF-8`);
      }
      this.pos = end + 2;
    }
    this.misc();
    if (this.src.startsWith('<!DOCTYPE', this.pos)) {
      throw new ParseError('XML: DOCTYPE is not allowed (no entity declarations)');
    }
  }

  /** Skips whitespace, comments and processing instructions. */
  misc() {
    for (;;) {
      this.skipSpace();
      if (this.src.startsWith('<!--', this.pos)) this.comment();
      else if (this.src.startsWith('<?', this.pos)) this.processingInstruction();
      else return;
    }
  }

  skipSpace() {
    while (this.pos < this.src.length && ' \t\r\n'.includes(this.src.charAt(this.pos))) this.pos++;
  }

  comment() {
    const end = this.src.indexOf('-->', this.pos + 4);
    if (end < 0) this.fail('unterminated comment');
    this.pos = end + 3;
  }

  processingInstruction() {
    const end = this.src.indexOf('?>', this.pos + 2);
    if (end < 0) this.fail('unterminated processing instruction');
    this.pos = end + 2;
  }

  /**
   * @param {Array<Record<string, string>>} scopes  namespace bindings, innermost last
   * @param {number} depth
   * @returns {XmlElement}
   */
  element(scopes, depth) {
    if (depth > this.maxDepth) throw new ParseError(`XML: nesting deeper than ${this.maxDepth}`);
    if (++this.nodes > this.maxNodes) throw new SizeLimitError(`XML: more than ${this.maxNodes} elements`);
    this.expect('<');
    const qname = this.name();
    /** @type {Record<string, string>} */
    const attrs = Object.create(null);
    for (;;) {
      const hadSpace = this.skipSpaceCount() > 0;
      const c = this.src.charAt(this.pos);
      if (c === '>' || c === '/') break;
      if (!hadSpace) this.fail('expected space before attribute');
      const attrName = this.name();
      this.skipSpace();
      this.expect('=');
      this.skipSpace();
      const attrValue = this.attributeValue();
      if (attrName in attrs) this.fail(`duplicate attribute ${attrName}`);
      attrs[attrName] = attrValue;
    }

    // Namespace bindings declared on this element.
    /** @type {Record<string, string>} */
    const bindings = Object.create(null);
    for (const [key, value] of Object.entries(attrs)) {
      if (key === 'xmlns') bindings[''] = value;
      else if (key.startsWith('xmlns:')) bindings[key.slice(6)] = value;
    }
    const scope = [...scopes, bindings];
    const { prefix, local } = splitName(qname);
    const uri = lookupNamespace(scope, prefix);
    if (uri === undefined) this.fail(`unknown namespace prefix ${prefix}`);

    /** @type {XmlElement} */
    const el = { name: local, uri, attrs: { ...attrs }, children: [], text: '' };

    if (this.src.charAt(this.pos) === '/') {
      this.expect('/>');
      return el;
    }
    this.expect('>');

    const parts = [];
    for (;;) {
      if (this.pos >= this.src.length) this.fail(`unclosed element ${qname}`);
      if (this.src.startsWith('</', this.pos)) {
        this.pos += 2;
        const closing = this.name();
        if (closing !== qname) this.fail(`mismatched end tag ${closing}, expected ${qname}`);
        this.skipSpace();
        this.expect('>');
        break;
      }
      if (this.src.startsWith('<![CDATA[', this.pos)) {
        const end = this.src.indexOf(']]>', this.pos + 9);
        if (end < 0) this.fail('unterminated CDATA');
        parts.push(this.checkChars(this.src.slice(this.pos + 9, end)));
        this.pos = end + 3;
      } else if (this.src.startsWith('<!--', this.pos)) {
        this.comment();
      } else if (this.src.startsWith('<?', this.pos)) {
        this.processingInstruction();
      } else if (this.src.charAt(this.pos) === '<') {
        el.children.push(this.element(scope, depth + 1));
      } else {
        parts.push(this.characterData());
      }
    }
    el.text = parts.join('');
    return el;
  }

  /** @returns {string} */
  characterData() {
    const start = this.pos;
    let end = this.src.indexOf('<', start);
    if (end < 0) end = this.src.length;
    const raw = this.src.slice(start, end);
    this.pos = end;
    return this.checkChars(this.decode(raw));
  }

  /** @returns {string} */
  attributeValue() {
    const quote = this.src.charAt(this.pos);
    if (quote !== '"' && quote !== "'") this.fail('attribute value must be quoted');
    const end = this.src.indexOf(quote, this.pos + 1);
    if (end < 0) this.fail('unterminated attribute value');
    const raw = this.src.slice(this.pos + 1, end);
    if (raw.includes('<')) this.fail('"<" in attribute value');
    this.pos = end + 1;
    // Literal whitespace in attributes becomes a space; character references stay as they are.
    return this.checkChars(this.decode(raw.replace(/[\t\r\n]/g, ' ')));
  }

  /**
   * Replaces the five predefined entities and numeric references. Anything
   * else starting with '&' is an error: no entity can be declared or expanded.
   * @param {string} raw
   * @returns {string}
   */
  decode(raw) {
    if (!raw.includes('&')) return raw;
    return raw.replace(/&([^;&\s<]*)(;?)/g, (whole, body, semi) => {
      if (!semi) this.fail('"&" without ";"');
      if (body in PREDEFINED) return /** @type {any} */ (PREDEFINED)[body];
      const m = /^#(x[0-9A-Fa-f]+|[0-9]+)$/.exec(body);
      if (!m) this.fail(`entity &${body}; is not allowed`);
      const code = m[1][0] === 'x' ? parseInt(m[1].slice(1), 16) : parseInt(m[1], 10);
      if (code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
        this.fail('invalid character reference');
      }
      return String.fromCodePoint(code);
    });
  }

  /**
   * @param {string} text
   * @returns {string}
   */
  checkChars(text) {
    if (FORBIDDEN.test(text)) this.fail('character not allowed in XML');
    return text;
  }

  /** @returns {string} */
  name() {
    const start = this.pos;
    if (!NAME_START.test(this.src.charAt(this.pos))) this.fail('expected a name');
    while (this.pos < this.src.length && NAME_CHAR.test(this.src.charAt(this.pos))) this.pos++;
    return this.src.slice(start, this.pos);
  }

  /** @returns {number} characters skipped */
  skipSpaceCount() {
    const start = this.pos;
    this.skipSpace();
    return this.pos - start;
  }

  /** @param {string} token */
  expect(token) {
    if (!this.src.startsWith(token, this.pos)) this.fail(`expected "${token}"`);
    this.pos += token.length;
  }
}

/**
 * @param {string} qname
 * @returns {{prefix: string, local: string}}
 */
function splitName(qname) {
  const i = qname.indexOf(':');
  if (i < 0) return { prefix: '', local: qname };
  return { prefix: qname.slice(0, i), local: qname.slice(i + 1) };
}

/**
 * @param {Array<Record<string, string>>} scopes
 * @param {string} prefix
 * @returns {string | undefined}
 */
function lookupNamespace(scopes, prefix) {
  for (let i = scopes.length - 1; i >= 0; i--) {
    if (prefix in scopes[i]) return scopes[i][prefix];
  }
  return undefined;
}
