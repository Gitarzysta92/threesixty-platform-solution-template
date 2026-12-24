# social-collector

Collects **public** posts from Bluesky, Mastodon, Hacker News and RSS/Atom feeds,
stores them in a local SQLite file without duplicates, and lets you search, browse
and export them. Node.js 22 or newer, no third-party packages.

```
cd scraper
cp collector.example.json collector.json     # edit the sources
node src/cli.js collect --config collector.json
node src/cli.js search --q sqlite --source hackernews
node src/cli.js serve                        # http://127.0.0.1:8080
npm test
```

## Sources

All through public interfaces that need no account.

| `type` | Interface | Spec |
| --- | --- | --- |
| `bluesky` | `public.api.bsky.app` `getAuthorFeed` | `{"type":"bluesky","actor":"alice.example","limit":30}` (handle or `did:`). Own posts only, reposts are skipped. Post search needs a sign-in (the server answers 403), so there is none. |
| `mastodon` | public REST API of the instance you name | `{"type":"mastodon","instance":"https://social.example","hashtag":"nodejs"}` or `"account":"bob"` / `"bob@other.example"`. One of the two. Only `public` statuses, no boosts. Some instances require a login for these endpoints; then the source fails, nothing else is tried. |
| `hackernews` | Firebase API (`top`, `new`, `best`) and Algolia (`search`) | `{"type":"hackernews","mode":"top","limit":20}`, `{"type":"hackernews","mode":"search","query":"sqlite"}`. Firebase costs one request per item, so with the 1 s pause `limit` 20 takes about 20 s. |
| `feed` | RSS 2.0, Atom, YouTube channel feeds by URL | `{"type":"feed","url":"https://blog.example/atom.xml"}`; YouTube: `https://www.youtube.com/feeds/videos.xml?channel_id=...` |

`limit` is 1..100 (default 30; 20 for Hacker News). Each run fetches the newest posts;
the store removes duplicates by `(source, id)` and refreshes the counts of a post it
already has. There is no paging through older history.

### collector.json

```json
{ "userAgent": "social-collector/0.1", "database": "data/posts.db",
  "minIntervalMs": 1000, "intervalSeconds": 900, "timeoutMs": 15000, "maxBytes": 5242880,
  "sources": [ { "type": "hackernews", "mode": "top", "limit": 20 } ] }
```
Unknown keys are an error. `intervalSeconds` is at least 60. The database path is
relative to the directory you run in.

## Commands

| Command | What it does |
| --- | --- |
| `collect --config FILE [--json]` | One pass over all sources. A failing source does not stop the others. Exit code 0 all ok, 1 some failed, 3 all failed, 2 usage or config error. `--json` prints the summary as one JSON line. |
| `watch --config FILE [--json]` | `collect` on an interval; SIGTERM and SIGINT end it cleanly (exit 0), also in the middle of a wait. |
| `search [--q WORDS] [--source S] [--author A] [--tag T] [--lang L] [--since ISO] [--until ISO] [--sort new\|old\|likes] [--limit N] [--json] [--db FILE]` | Every word must occur in the text. `--author` is exact, case-insensitive. |
| `export --format jsonl\|csv [filters] [--out FILE] [--db FILE]` | All matching posts. CSV cells are all quoted; a cell that starts with `= + - @`, tab or CR gets a leading `'` so a spreadsheet does not run it. |
| `prune --older-than 30d` / `--author NAME [--source S]` | `--older-than` takes `<n>d`, `<n>h`, `<n>w` or an ISO date and compares the post time. `--author` deletes everything by that handle (exact, case-insensitive). |
| `stats [--json]` | Counts per source, number of authors, oldest and newest post. |
| `serve [--port 8080] [--host 127.0.0.1] [--db FILE]` | Read-only JSON API (`/api/posts`, `/api/stats`, `/healthz`) and one page to search and filter. Prints `listening on http://host:port`. |

## What is stored

Per post: source, id, URL, the author's public handle, text, time, language, three counts
(likes, reposts, replies; for Hacker News points and comments), links and tags. No profiles,
no follower lists, no display names, no avatars. Bluesky ids are the `at://` URI of the
post, which contains the account's DID (a technical identifier, not a profile).
Ids of Mastodon posts and feed entries carry the instance host or a hash of the feed URL.

## Rules it keeps

- Only public data, no sign-in, no cookies, no accounts. On 401, 403 or 429 the program stops
  or waits as the server says (`Retry-After`, `RateLimit-Reset`, up to 60 s; longer fails at once).
  It never tries another endpoint, host or way around.
- One request at a time per host, `minIntervalMs` (default 1000 ms) between requests,
  a timeout (15 s) and a size limit (5 MiB) on every response.
- User-Agent `social-collector/0.1`, changeable with `userAgent`.
- Requests go only to the hosts of your sources. A URL must be http or https and must not lead
  to a private, loopback, link-local or unique-local address (the address is checked after DNS
  resolution and the connection goes to the checked address). A redirect is followed only to the
  same host; a redirect to another host fails, and the message names it so you can configure
  the final URL. Nothing in configuration or environment can switch the checks off; the only
  exception is a test hook in `src/http/testing.js` that no production code imports.
- Text is untrusted: stored with bound SQL parameters, shown by the page with `textContent`
  only, served with a strict Content-Security-Policy, and exported to CSV with formula protection.
  HTML in Mastodon, Hacker News and feed text is reduced to plain text by `src/text/html.js`.
- XML is read by `src/xml/`: no DOCTYPE, no entity expansion, limits on size, depth and nodes.

## Limits

- Search is a `LIKE` scan per word (no FTS); fine for a personal collector, slow for millions of posts.
  Case folding is ASCII only.
- No paging back in time, no incremental cursors; each run asks for the newest `limit` posts.
- Bluesky: author feeds only. Mastodon: no pagination; only public statuses. Feeds: RSS 2.0 and Atom
  only (no RSS 1.0), UTF-8 only, any DOCTYPE or undeclared entity such as `&nbsp;` in the XML makes
  the feed fail. Items without a valid date are skipped (a made-up time would sort wrongly).
- `export --out` does not create missing parent folders (the database path does).
- `watch` waits `intervalSeconds` after each pass ends, so the period drifts by the pass duration.
- `serve` accepts only the Host values of its own address (a reverse proxy needs matching host and port).
  The page script has been tested by static checks, not in a real browser.
- No authentication on `serve`: keep it on 127.0.0.1 unless you know what you do.
