import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { ConfigError, HttpStatusError, ParseError, validatePost } from '../../src/contracts.js';
import { checkFeedSpec, parseDate, source } from '../../src/sources/feeds.js';

const FEED_URL = 'https://blog.example/feed.xml';

/** Fake ctx.http: answers with the given body for every URL. Records each request. */
function fakeCtx(body, options = {}) {
  const requests = [];
  const logs = [];
  const http = {
    async get(url, opts) {
      requests.push({ url, opts });
      if (options.fail) throw options.fail;
      return { status: 200, headers: {}, url, body, json() { throw new ParseError('not json'); } };
    },
    close() {},
  };
  return {
    requests,
    logs,
    ctx: { http, signal: undefined, log: (m) => logs.push(m), now: () => new Date('2030-01-01T00:00:00Z') },
  };
}

const RSS = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:dc="http://purl.org/dc/elements/1.1/">
  <channel>
    <title>Example Blog</title>
    <link>https://blog.example/</link>
    <language>en-GB</language>
    <item>
      <title>First &amp; best</title>
      <link>https://blog.example/posts/first</link>
      <guid isPermaLink="false">post-1</guid>
      <description>&lt;p&gt;Hello &lt;b&gt;there&lt;/b&gt;, see &lt;a href="https://example.org/a?x=1&amp;amp;y=2"&gt;this&lt;/a&gt;.&lt;/p&gt;&lt;script&gt;alert(1)&lt;/script&gt;</description>
      <pubDate>Tue, 02 Jan 2024 03:04:05 +0200</pubDate>
      <author>someone@example.com</author>
      <dc:creator>Dana Example</dc:creator>
      <category>Node</category>
      <category>#Web</category>
      <category>node</category>
      <enclosure url="https://cdn.example.net/audio.mp3" type="audio/mpeg" length="1"/>
    </item>
    <item>
      <title>Second</title>
      <link>https://blog.example/posts/second</link>
      <guid>https://blog.example/posts/second</guid>
      <content:encoded><![CDATA[<p>Full <i>text</i> &amp; more</p>]]></content:encoded>
      <description>short</description>
      <pubDate>Wed, 03 Jan 2024 10:00:00 GMT</pubDate>
    </item>
  </channel>
</rss>`;

describe('RSS 2.0', () => {
  test('maps items to posts', async () => {
    const { ctx } = fakeCtx(RSS);
    const posts = await source.collect({ type: 'feed', url: FEED_URL }, ctx);
    assert.equal(posts.length, 2);
    const [first, second] = posts;

    assert.equal(first.source, 'feed');
    assert.match(first.id, /^[0-9a-f]{16}:post-1$/);
    assert.equal(first.url, 'https://blog.example/posts/first');
    assert.equal(first.author, 'Dana Example');
    assert.equal(first.createdAt, '2024-01-02T01:04:05.000Z');
    assert.equal(first.lang, 'en-GB');
    assert.deepEqual(first.counts, { likes: 0, reposts: 0, replies: 0 });
    assert.deepEqual(first.tags, ['node', 'web']);
    assert.deepEqual(first.links, ['https://example.org/a?x=1&y=2', 'https://cdn.example.net/audio.mp3']);
    assert.equal(first.text, 'First & best\n\nHello there, see this.');

    assert.equal(second.id.slice(17), 'https://blog.example/posts/second');
    assert.equal(second.text, 'Second\n\nFull text & more');
    assert.equal(second.createdAt, '2024-01-03T10:00:00.000Z');
  });

  test('every post passes validatePost unchanged', async () => {
    const { ctx } = fakeCtx(RSS);
    for (const post of await source.collect({ type: 'feed', url: FEED_URL }, ctx)) {
      assert.deepEqual(validatePost(post), post);
    }
  });

  test('an RSS author element (an e-mail address) is never stored', async () => {
    const { ctx } = fakeCtx(RSS);
    const posts = await source.collect({ type: 'feed', url: FEED_URL }, ctx);
    assert.equal(JSON.stringify(posts).includes('someone@example.com'), false);
  });

  test('script content and tags never reach the text', async () => {
    const { ctx } = fakeCtx(RSS);
    const [first] = await source.collect({ type: 'feed', url: FEED_URL }, ctx);
    assert.equal(first.text.includes('alert'), false);
    assert.equal(first.text.includes('<'), false);
  });

  test('a relative link is resolved against the feed URL', async () => {
    const xml = `<rss version="2.0"><channel><item><title>t</title><link>/posts/rel</link><guid>g1</guid>
      <pubDate>Tue, 02 Jan 2024 03:04:05 GMT</pubDate></item></channel></rss>`;
    const { ctx } = fakeCtx(xml);
    const [post] = await source.collect({ type: 'feed', url: FEED_URL }, ctx);
    assert.equal(post.url, 'https://blog.example/posts/rel');
  });

  test('a guid that is a permalink stands in for a missing link', async () => {
    const xml = `<rss version="2.0"><channel><item><title>t</title><guid>https://blog.example/p/9</guid>
      <pubDate>Tue, 02 Jan 2024 03:04:05 GMT</pubDate></item></channel></rss>`;
    const { ctx } = fakeCtx(xml);
    const [post] = await source.collect({ type: 'feed', url: FEED_URL }, ctx);
    assert.equal(post.url, 'https://blog.example/p/9');
  });

  test('an item without an http(s) link is skipped and logged', async () => {
    const xml = `<rss version="2.0"><channel>
      <item><title>no link</title><guid>x</guid><pubDate>Tue, 02 Jan 2024 03:04:05 GMT</pubDate></item>
      <item><title>js link</title><link>javascript:alert(1)</link><guid>y</guid><pubDate>Tue, 02 Jan 2024 03:04:05 GMT</pubDate></item>
      <item><title>ok</title><link>https://blog.example/ok</link><guid>z</guid><pubDate>Tue, 02 Jan 2024 03:04:05 GMT</pubDate></item>
    </channel></rss>`;
    const { ctx, logs } = fakeCtx(xml);
    const posts = await source.collect({ type: 'feed', url: FEED_URL }, ctx);
    assert.deepEqual(posts.map((p) => p.url), ['https://blog.example/ok']);
    assert.equal(logs.length, 2);
  });

  test('a channel without items gives no posts', async () => {
    const { ctx } = fakeCtx('<rss version="2.0"><channel><title>empty</title></channel></rss>');
    assert.deepEqual(await source.collect({ type: 'feed', url: FEED_URL }, ctx), []);
  });

  test('an RSS document without a channel is a parse error', async () => {
    const { ctx } = fakeCtx('<rss version="2.0"></rss>');
    await assert.rejects(source.collect({ type: 'feed', url: FEED_URL }, ctx), ParseError);
  });
});

const ATOM = `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xml:lang="de">
  <id>tag:blog.example,2024:feed</id>
  <title>Atom Example</title>
  <entry xml:lang="en">
    <id>tag:blog.example,2024:entry-1</id>
    <title>Atom entry</title>
    <link rel="self" href="https://blog.example/self"/>
    <link rel="alternate" href="/entries/1"/>
    <link rel="enclosure" href="https://cdn.example.net/pic.png" type="image/png"/>
    <published>2024-02-03T04:05:06+01:00</published>
    <updated>2024-02-04T00:00:00Z</updated>
    <author><name>Eve Example</name><email>eve@example.com</email></author>
    <category term="Rust"/>
    <category term="  Systems "/>
    <summary type="html">&lt;p&gt;Summary &lt;em&gt;here&lt;/em&gt;&lt;/p&gt;</summary>
    <content type="xhtml"><div xmlns="http://www.w3.org/1999/xhtml"><p>Body <a href="https://example.org/b">link</a></p></div></content>
  </entry>
  <entry>
    <id>tag:blog.example,2024:entry-2</id>
    <title>Only summary</title>
    <link href="https://blog.example/entries/2"/>
    <updated>2024-02-05T00:00:00Z</updated>
    <summary>Plain &lt;b&gt;words&lt;/b&gt;</summary>
  </entry>
</feed>`;

describe('Atom', () => {
  test('maps entries, relative links, dates and tags', async () => {
    const { ctx } = fakeCtx(ATOM);
    const [first, second] = await source.collect({ type: 'feed', url: FEED_URL }, ctx);

    assert.match(first.id, /^[0-9a-f]{16}:tag:blog\.example,2024:entry-1$/);
    assert.equal(first.url, 'https://blog.example/entries/1');
    assert.equal(first.author, 'Eve Example');
    assert.equal(first.createdAt, '2024-02-03T03:05:06.000Z');
    assert.equal(first.lang, 'en');
    assert.deepEqual(first.tags, ['rust', 'systems']);
    assert.deepEqual(first.links, ['https://cdn.example.net/pic.png', 'https://example.org/b']);
    assert.equal(first.text, 'Atom entry\n\nBody link');

    assert.equal(second.lang, 'de');
    assert.equal(second.createdAt, '2024-02-05T00:00:00.000Z');
    // type absent = plain text by Atom's rule: the markup-looking words stay literal text.
    assert.equal(second.text, 'Only summary\n\nPlain <b>words</b>');
    assert.equal(second.author, '');
  });

  test('an Atom author e-mail is never stored', async () => {
    const { ctx } = fakeCtx(ATOM);
    const posts = await source.collect({ type: 'feed', url: FEED_URL }, ctx);
    assert.equal(JSON.stringify(posts).includes('eve@example.com'), false);
  });

  test('an entry without a date is skipped and logged, the current time is never used', async () => {
    const xml = `<feed xmlns="http://www.w3.org/2005/Atom"><entry><id>nodate</id><title>x</title>
      <link href="https://blog.example/x"/></entry></feed>`;
    const { ctx, logs } = fakeCtx(xml);
    assert.deepEqual(await source.collect({ type: 'feed', url: FEED_URL }, ctx), []);
    assert.equal(logs.length, 1);
    assert.match(logs[0], /no valid date/);
  });

  test('without an id the id is a hash of the link, prefixed with the feed hash', async () => {
    const xml = `<feed xmlns="http://www.w3.org/2005/Atom"><entry><title>x</title>
      <link href="https://blog.example/no-id"/><updated>2024-01-01T00:00:00Z</updated></entry></feed>`;
    const { ctx } = fakeCtx(xml);
    const [a] = await source.collect({ type: 'feed', url: FEED_URL }, ctx);
    const { ctx: ctx2 } = fakeCtx(xml);
    const [b] = await source.collect({ type: 'feed', url: FEED_URL }, ctx2);
    assert.match(a.id, /^[0-9a-f]{16}:[0-9a-f]{64}$/);
    assert.equal(a.id, b.id);
    const { ctx: other } = fakeCtx(xml);
    const [c] = await source.collect({ type: 'feed', url: 'https://other.example/feed' }, other);
    assert.notEqual(c.id.slice(0, 16), a.id.slice(0, 16));
  });

  test('an id longer than the store allows is replaced by a hash', async () => {
    const longId = 'x'.repeat(600);
    const xml = `<feed xmlns="http://www.w3.org/2005/Atom"><entry><id>${longId}</id><title>x</title>
      <link href="https://blog.example/long"/><updated>2024-01-01T00:00:00Z</updated></entry></feed>`;
    const { ctx } = fakeCtx(xml);
    const [post] = await source.collect({ type: 'feed', url: FEED_URL }, ctx);
    assert.ok(post.id.length <= 512);
    assert.match(post.id, /^[0-9a-f]{16}:[0-9a-f]{64}$/);
  });
});

const YOUTUBE = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns:media="http://search.yahoo.com/mrss/" xmlns="http://www.w3.org/2005/Atom">
  <link rel="alternate" href="https://www.youtube.com/channel/UCexample"/>
  <title>Example Channel</title>
  <entry>
    <id>yt:video:AbC_dEf-123</id>
    <yt:videoId>AbC_dEf-123</yt:videoId>
    <yt:channelId>UCexample</yt:channelId>
    <title>Video title</title>
    <link rel="alternate" href="https://www.youtube.com/watch?v=AbC_dEf-123"/>
    <author><name>Example Channel</name><uri>https://www.youtube.com/channel/UCexample</uri></author>
    <published>2024-03-01T12:00:00+00:00</published>
    <updated>2024-03-02T12:00:00+00:00</updated>
    <media:group>
      <media:title>Video title</media:title>
      <media:content url="https://www.youtube.com/v/AbC_dEf-123" type="application/x-shockwave-flash"/>
      <media:description>First line &lt;not markup&gt;
Second line</media:description>
      <media:keywords>tutorial, Rust , tutorial</media:keywords>
    </media:group>
    <media:community><media:statistics views="12345"/></media:community>
  </entry>
</feed>`;

describe('YouTube channel feed', () => {
  test('maps a video entry', async () => {
    const { ctx } = fakeCtx(YOUTUBE);
    const [post] = await source.collect({ type: 'feed', url: 'https://www.youtube.com/feeds/videos.xml?channel_id=UCexample' }, ctx);
    assert.match(post.id, /^[0-9a-f]{16}:yt:video:AbC_dEf-123$/);
    assert.equal(post.url, 'https://www.youtube.com/watch?v=AbC_dEf-123');
    assert.equal(post.author, 'Example Channel');
    assert.equal(post.createdAt, '2024-03-01T12:00:00.000Z');
    assert.equal(post.text, 'Video title\n\nFirst line <not markup>\nSecond line');
    assert.deepEqual(post.tags, ['tutorial', 'rust']);
    assert.deepEqual(post.counts, { likes: 0, reposts: 0, replies: 0 });
    assert.deepEqual(post.links, []);
  });

  test('the video embed (media:content) is not stored as a link', async () => {
    const { ctx } = fakeCtx(YOUTUBE);
    const [post] = await source.collect({ type: 'feed', url: FEED_URL }, ctx);
    assert.equal(post.links.includes('https://www.youtube.com/v/AbC_dEf-123'), false);
  });
});

describe('dates', () => {
  test('RFC 822 with a numeric offset, a named zone and no zone (UTC)', () => {
    assert.equal(parseDate('Tue, 02 Jan 2024 03:04:05 +0200'), '2024-01-02T01:04:05.000Z');
    assert.equal(parseDate('02 Jan 2024 03:04:05 GMT'), '2024-01-02T03:04:05.000Z');
    assert.equal(parseDate('02 Jan 2024 03:04:05'), '2024-01-02T03:04:05.000Z');
  });

  test('ISO 8601 with a zone, with fraction, and without a zone (UTC)', () => {
    assert.equal(parseDate('2024-01-02T03:04:05+01:00'), '2024-01-02T02:04:05.000Z');
    assert.equal(parseDate('2024-01-02T03:04:05.5Z'), '2024-01-02T03:04:05.500Z');
    assert.equal(parseDate('2024-01-02T03:04:05'), '2024-01-02T03:04:05.000Z');
    assert.equal(parseDate('2024-01-02'), '2024-01-02T00:00:00.000Z');
  });

  test('anything else is null, not the current time', () => {
    assert.equal(parseDate('yesterday'), null);
    assert.equal(parseDate(''), null);
    assert.equal(parseDate('2024-13-45T99:99:99Z'), null);
    assert.equal(parseDate('1'), null);
  });
});

describe('spec', () => {
  test('a valid spec gets the default limit', () => {
    assert.deepEqual(checkFeedSpec({ type: 'feed', url: FEED_URL }), { url: FEED_URL, limit: 30 });
  });

  test('bad specs are ConfigError', () => {
    const bad = [
      null,
      { type: 'feed' },
      { type: 'feed', url: 'ftp://blog.example/feed' },
      { type: 'feed', url: 'file:///etc/hosts' },
      { type: 'feed', url: 'not a url' },
      { type: 'feed', url: 'https://user:pw@blog.example/feed' },
      { type: 'feed', url: FEED_URL, limit: 0 },
      { type: 'feed', url: FEED_URL, limit: 101 },
      { type: 'feed', url: FEED_URL, limit: 1.5 },
      { type: 'feed', url: FEED_URL, limit: '5' },
      { type: 'feed', url: `https://blog.example/${'a'.repeat(2100)}` },
    ];
    for (const spec of bad) {
      assert.throws(() => checkFeedSpec(spec), ConfigError, JSON.stringify(spec));
    }
  });

  test('a bad spec makes no request', async () => {
    const { ctx, requests } = fakeCtx(RSS);
    await assert.rejects(source.collect({ type: 'feed', url: 'ftp://x.example/' }, ctx), ConfigError);
    assert.equal(requests.length, 0);
  });

  test('the limit keeps the first items in document order', async () => {
    const items = Array.from({ length: 5 }, (_, i) =>
      `<item><title>t${i}</title><link>https://blog.example/${i}</link><guid>g${i}</guid><pubDate>Tue, 02 Jan 2024 03:04:05 GMT</pubDate></item>`);
    const { ctx } = fakeCtx(`<rss version="2.0"><channel>${items.join('')}</channel></rss>`);
    const posts = await source.collect({ type: 'feed', url: FEED_URL, limit: 2 }, ctx);
    assert.deepEqual(posts.map((p) => p.text), ['t0', 't1']);
  });
});

describe('requests and refusals', () => {
  test('the only request is the spec URL, through ctx.http, with the signal', async () => {
    const { ctx, requests } = fakeCtx(RSS);
    const controller = new AbortController();
    ctx.signal = controller.signal;
    await source.collect({ type: 'feed', url: FEED_URL }, ctx);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, FEED_URL);
    assert.equal(requests[0].opts.signal, controller.signal);
  });

  test('an HTTP error from ctx.http is passed on unchanged', async () => {
    const err = new HttpStatusError(403, FEED_URL);
    const { ctx } = fakeCtx('', { fail: err });
    await assert.rejects(source.collect({ type: 'feed', url: FEED_URL }, ctx), (e) => e === err);
  });

  test('a body that is not XML is a parse error', async () => {
    const { ctx } = fakeCtx('<html><body>Not a feed</body></html>');
    await assert.rejects(source.collect({ type: 'feed', url: FEED_URL }, ctx), ParseError);
  });

  test('an unknown feed format is a parse error', async () => {
    const { ctx } = fakeCtx('<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"/>');
    await assert.rejects(source.collect({ type: 'feed', url: FEED_URL }, ctx), ParseError);
  });

  test('a billion-laughs feed is refused and nothing is expanded', async () => {
    const xml = `<?xml version="1.0"?><!DOCTYPE rss [
      <!ENTITY a "aaaaaaaaaa"><!ENTITY b "&a;&a;&a;&a;&a;&a;&a;&a;&a;&a;">
      <!ENTITY c "&b;&b;&b;&b;&b;&b;&b;&b;&b;&b;">]><rss version="2.0"><channel><item><title>&c;</title></item></channel></rss>`;
    const { ctx } = fakeCtx(xml);
    await assert.rejects(source.collect({ type: 'feed', url: FEED_URL }, ctx), ParseError);
  });

  test('an XXE feed is refused and no file is read', async () => {
    const xml = `<?xml version="1.0"?><!DOCTYPE rss [<!ENTITY xxe SYSTEM "file:///example/private.txt">]>
      <rss version="2.0"><channel><item><title>&xxe;</title><link>https://blog.example/x</link></item></channel></rss>`;
    const { ctx } = fakeCtx(xml);
    await assert.rejects(source.collect({ type: 'feed', url: FEED_URL }, ctx), ParseError);
  });
});
