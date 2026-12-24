import { test } from 'node:test';
import assert from 'node:assert/strict';
import { htmlToText, htmlLinks } from '../../src/text/index.js';

test('tags are dropped and blocks become line breaks', () => {
  assert.equal(htmlToText('<p>Hello <b>world</b></p><p>Second<br>line</p>'), 'Hello world\n\nSecond\nline');
});
test('script and style content is dropped', () => {
  assert.equal(htmlToText('a<script>alert(1)</script>b<style>p{}</style>c'), 'abc');
  assert.equal(htmlToText('a<SCRIPT >x</SCRIPT>b'), 'ab');
  assert.equal(htmlToText('a<script>never closed'), 'a');
});
test('entities are decoded exactly once', () => {
  assert.equal(htmlToText('Tom &amp; Jerry &#39;x&#x27; &lt;b&gt;'), "Tom & Jerry 'x' <b>");
  assert.equal(htmlToText('&amp;lt;'), '&lt;');
  assert.equal(htmlToText('&unknown; &#0; &#x110000;'), '&unknown; � �');
});
test('output of an encoded tag is text, not markup, and stays inert', () => {
  assert.equal(htmlToText('&lt;img src=x onerror=alert(1)&gt;'), '<img src=x onerror=alert(1)>');
});
test('comments, doctype, broken tags', () => {
  assert.equal(htmlToText('a<!-- x > y -->b<!DOCTYPE html>c<br/'), 'abc');
  assert.equal(htmlToText('1 < 2 and <3'), '1 < 2 and <3');
  assert.equal(htmlToText(null), '');
});
test('links: http(s) only, in order, decoded, de-duplicated', () => {
  const html = '<a href="https://a.example/?x=1&amp;y=2">a</a> <a href=\'http://b.example/\'>b</a>' +
    '<a href="javascript:alert(1)">c</a><a href="mailto:x@y.example">d</a><a href="https://a.example/?x=1&y=2">e</a><a>f</a>';
  assert.deepEqual(htmlLinks(html), ['https://a.example/?x=1&y=2', 'http://b.example/']);
});
test('large hostile input stays fast', () => {
  const t = Date.now();
  htmlToText('<'.repeat(100000) + '<a '.repeat(20000) + '&'.repeat(100000));
  assert.ok(Date.now() - t < 2000);
});
