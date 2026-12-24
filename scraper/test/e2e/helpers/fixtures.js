// Invented upstream answers in the shapes the sources read. Nothing here is real data.
// Dates are relative to the moment the fixture is made, so "recent" stays recent.

const DID = 'did:plc:e2eexample0000000000000000';

/** A post in the shape of app.bsky.feed.getAuthorFeed. */
export function blueskyItem({ rkey, text, createdAt = new Date().toISOString() }) {
  return {
    post: {
      uri: `at://${DID}/app.bsky.feed.post/${rkey}`,
      author: { did: DID, handle: 'alice.example' },
      record: { $type: 'app.bsky.feed.post', createdAt, langs: ['en'], text },
      likeCount: 3, repostCount: 1, replyCount: 0,
    },
  };
}

/** Answer of getAuthorFeed with `count` posts (rkey e2e-<prefix>-<i>), text from `makeText(i)`. */
export function blueskyFeed(count, prefix = 'b', makeText = (i) => `Invented bluesky post ${i} about sqlite`) {
  return { feed: Array.from({ length: count }, (_, i) => blueskyItem({ rkey: `${prefix}${i}`, text: makeText(i) })) };
}

/** A Mastodon status in the shape of the Mastodon API. */
export function mastodonStatus(id, { content = `<p>Invented toot ${id} about nodejs</p>` } = {}) {
  return {
    id: String(id),
    created_at: new Date(Date.now() - 3_600_000).toISOString(),
    visibility: 'public',
    language: 'en',
    url: `https://social.example/@bob/${id}`,
    uri: `https://social.example/users/bob/statuses/${id}`,
    content,
    reblog: null,
    favourites_count: 2,
    reblogs_count: 0,
    replies_count: 0,
    account: { acct: 'bob' },
    tags: [{ name: 'nodejs' }],
    card: null,
  };
}

/** Hacker News item from the Firebase API. */
export function hnItem(id, more = {}) {
  return {
    id,
    type: 'story',
    by: 'quill_example',
    time: Math.floor(Date.now() / 1000) - 3600,
    title: `Invented story ${id}`,
    url: `https://example.org/articles/${id}`,
    score: 10,
    descendants: 1,
    ...more,
  };
}

/** Algolia search hit. */
export function algoliaHit(id, more = {}) {
  return {
    objectID: String(id),
    author: 'quill_example',
    title: `Invented search hit ${id}`,
    url: `https://example.org/hits/${id}`,
    story_text: null,
    created_at_i: Math.floor(Date.now() / 1000) - 3600,
    points: 5,
    num_comments: 0,
    ...more,
  };
}

/** RSS 2.0 document. `items` are {title, link, guid, description, pubDate}. */
export function rss(items) {
  const body = items.map((it) => `    <item>
      <title>${it.title}</title>
      <link>${it.link}</link>
      <guid isPermaLink="false">${it.guid}</guid>
      <description>${it.description ?? ''}</description>
      <pubDate>${it.pubDate ?? new Date(Date.now() - 7_200_000).toUTCString()}</pubDate>
    </item>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>Invented blog</title>
    <link>https://blog.example/</link>
${body}
  </channel>
</rss>
`;
}

/** Atom document with one entry, for a single-source check. */
export function atom(entries) {
  const body = entries.map((e) => `  <entry>
    <id>${e.id}</id>
    <title>${e.title}</title>
    <link href="${e.link}"/>
    <updated>${new Date(Date.now() - 7_200_000).toISOString()}</updated>
    <summary>${e.summary ?? ''}</summary>
  </entry>`).join('\n');
  return `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>Invented feed</title>
  <id>urn:example:feed</id>
  <updated>${new Date().toISOString()}</updated>
${body}
</feed>
`;
}

/** Days before now, as ISO text. */
export function daysAgo(n) {
  return new Date(Date.now() - n * 86_400_000).toISOString();
}
