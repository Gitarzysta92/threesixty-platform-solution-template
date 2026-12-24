import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { ParseError, SizeLimitError } from '../../src/contracts.js';
import { childNamed, childrenNamed, deepText, parseXml } from '../../src/xml/index.js';

const bad = (input, ErrorClass = ParseError, options) => {
  assert.throws(() => parseXml(input, options), (err) => err instanceof ErrorClass);
};

describe('elements, text and attributes', () => {
  test('reads a small document', () => {
    const root = parseXml('<?xml version="1.0" encoding="UTF-8"?>\n<!-- note -->\n<a id="1"><b>hi</b><b>there</b></a>');
    assert.equal(root.name, 'a');
    assert.equal(root.attrs.id, '1');
    assert.equal(root.children.length, 2);
    assert.equal(deepText(root), 'hithere');
  });

  test('accepts a byte order mark and a missing declaration', () => {
    assert.equal(parseXml('﻿<r/>').name, 'r');
  });

  test('decodes the five predefined entities and numeric references', () => {
    const root = parseXml('<t a="&lt;&amp;&quot;&apos;&#65;">&lt;x&gt; &amp; &#x42; &#x1F600;</t>');
    assert.equal(root.attrs.a, '<&"\'A');
    assert.equal(root.text, '<x> & B \u{1F600}');
  });

  test('keeps character references in attributes even when they are whitespace', () => {
    const root = parseXml('<t a="x&#10;y&#9;z"/>');
    assert.equal(root.attrs.a, 'x\ny\tz');
  });

  test('normalises literal newlines in attributes to spaces', () => {
    assert.equal(parseXml('<t a="x\ny"/>').attrs.a, 'x y');
  });

  test('reads CDATA as text, markup inside it is not parsed', () => {
    const root = parseXml('<d><![CDATA[<p>Hello & <b>bye</b></p>]]></d>');
    assert.equal(root.text, '<p>Hello & <b>bye</b></p>');
    assert.equal(root.children.length, 0);
  });

  test('skips comments and processing instructions inside elements', () => {
    const root = parseXml('<d>a<!-- x --><?pi y?>b</d>');
    assert.equal(root.text, 'ab');
  });

  test('accepts self-closing elements and single-quoted attributes', () => {
    const root = parseXml("<d><e k='v'/></d>");
    assert.equal(childNamed(root, '', 'e').attrs.k, 'v');
  });
});

describe('namespaces', () => {
  test('resolves prefixes to URIs, default namespace included', () => {
    const root = parseXml(
      '<feed xmlns="http://www.w3.org/2005/Atom" xmlns:media="http://search.yahoo.com/mrss/">' +
      '<entry><media:title>t</media:title></entry></feed>',
    );
    assert.equal(root.uri, 'http://www.w3.org/2005/Atom');
    const entry = root.children[0];
    assert.equal(entry.uri, 'http://www.w3.org/2005/Atom');
    assert.equal(entry.children[0].uri, 'http://search.yahoo.com/mrss/');
    assert.equal(entry.children[0].name, 'title');
  });

  test('an empty default namespace means no namespace', () => {
    const root = parseXml('<a xmlns="urn:x"><b xmlns=""/></a>');
    assert.equal(root.children[0].uri, '');
  });

  test('the xml prefix is always bound', () => {
    const root = parseXml('<a xml:lang="en"/>');
    assert.equal(root.attrs['xml:lang'], 'en');
  });

  test('an undeclared prefix is an error', () => {
    bad('<a:b/>');
  });

  test('childNamed and childrenNamed match on URI and local name', () => {
    const root = parseXml('<r xmlns:x="urn:x"><x:i/><i/><i/></r>');
    assert.equal(childrenNamed(root, '', 'i').length, 2);
    assert.equal(childrenNamed(root, 'urn:x', 'i').length, 1);
  });
});

describe('refused input', () => {
  test('a DOCTYPE is refused, so no entity can be declared', () => {
    bad('<!DOCTYPE r [<!ENTITY e "x">]><r>&e;</r>');
  });

  test('a billion-laughs style document is refused before anything is expanded', () => {
    const levels = [
      '<!ENTITY lol0 "lol">',
      '<!ENTITY lol1 "&lol0;&lol0;&lol0;&lol0;&lol0;&lol0;&lol0;&lol0;&lol0;&lol0;">',
      '<!ENTITY lol2 "&lol1;&lol1;&lol1;&lol1;&lol1;&lol1;&lol1;&lol1;&lol1;&lol1;">',
    ].join('');
    const doc = `<?xml version="1.0"?><!DOCTYPE lolz [${levels}]><lolz>&lol2;</lolz>`;
    const started = Date.now();
    bad(doc);
    assert.ok(Date.now() - started < 1000);
  });

  test('an external entity (XXE) is refused', () => {
    bad('<?xml version="1.0"?><!DOCTYPE r [<!ENTITY x SYSTEM "file:///example/secret.txt">]><r>&x;</r>');
  });

  test('a reference to an undeclared named entity is refused', () => {
    bad('<r>&nbsp;</r>');
  });

  test('a bare ampersand is refused', () => {
    bad('<r>Tom & Jerry</r>');
  });

  test('a numeric reference to a forbidden code point is refused', () => {
    bad('<r>&#0;</r>');
    bad('<r>&#xD800;</r>');
    bad('<r>&#x110000;</r>');
  });

  test('a control character in the text is refused', () => {
    bad('<r>a\u0001b</r>');
    bad('<r>&#1;</r>');
  });

  test('a "<" in an attribute value is refused', () => {
    bad('<r a="<"/>');
  });

  test('duplicate attributes are refused', () => {
    bad('<r a="1" a="2"/>');
  });

  test('mismatched end tags are refused', () => {
    bad('<a><b></a></b>');
  });

  test('an unclosed element is refused', () => {
    bad('<a><b>');
  });

  test('a second root element is refused', () => {
    bad('<a/><b/>');
  });

  test('text outside the root is refused', () => {
    bad('x<a/>');
  });

  test('an unquoted attribute is refused', () => {
    bad('<a b=1/>');
  });

  test('a declared encoding other than UTF-8 is refused', () => {
    bad('<?xml version="1.0" encoding="ISO-8859-1"?><r>café</r>');
    bad('<?xml version="1.0" encoding="windows-1252"?><r/>');
  });

  test('a declared UTF-8 encoding is accepted in any letter case', () => {
    assert.equal(parseXml('<?xml version="1.0" encoding="utf-8"?><r/>').name, 'r');
  });

  test('not a string is refused', () => {
    assert.throws(() => parseXml(/** @type {any} */ (null)), ParseError);
  });
});

describe('limits', () => {
  test('input longer than maxChars is a size error', () => {
    bad('<r>' + 'x'.repeat(100) + '</r>', SizeLimitError, { maxChars: 50 });
  });

  test('more elements than maxNodes is a size error', () => {
    bad('<r><a/><a/><a/></r>', SizeLimitError, { maxNodes: 3 });
    assert.equal(parseXml('<r><a/><a/></r>', { maxNodes: 3 }).children.length, 2);
  });

  test('nesting deeper than maxDepth is refused', () => {
    const deep = '<a>'.repeat(70) + '</a>'.repeat(70);
    bad(deep);
    assert.ok(parseXml('<a>'.repeat(60) + '</a>'.repeat(60)));
  });

  test('a deeply nested document does not overflow the stack', () => {
    const deep = '<a>'.repeat(10_000) + '</a>'.repeat(10_000);
    bad(deep, ParseError, { maxDepth: 64 });
  });
});
