# Contracts v1

The code is in `src/contracts.js` (types as JSDoc, errors, `validatePost`). Items marked **DECIDED, see §12** are for discussion.

## 1. Rules (binding, word for word)

1. Only public data through official interfaces. No sign-in, no cookies, no accounts, no way around a login, a rate limit, a CAPTCHA or a block. When a server says no (401, 403, 429), the program stops or waits as told; it does not try another way.
2. At most one request at a time per host, with a pause between them (default 1 second), honoring Retry-After and rate-limit headers. A timeout and a size limit on every response.
3. The User-Agent is `social-collector/0.1` and can be set by the user. No personal data of anybody in code, settings, tests, fixtures or messages: invent the examples.
4. Store only what a post needs: source, id, URL, the author's public handle, text, time, language, counts, links and tags. No profiles, no follower lists. One command deletes posts older than a given age, one deletes everything by one author.
5. Text from the networks is untrusted: it is never run, never put into HTML without escaping, never put into SQL without parameters, and never written to CSV so that a spreadsheet runs it as a formula.
6. Requests go only to the hosts of the chosen sources. A feed or instance URL must be http or https and must not lead to a private, loopback or link-local address, also not after a redirect. (Tests need a way to allow a local fake server; it must not be reachable by configuration.)

## 2. Layout

```
scraper/
  package.json  README.md  collector.example.json
  docs/         cooperation.md contracts.md how-we-worked.md
  src/contracts.js   cli.js
  src/http/  src/store/  src/sources/{bluesky,mastodon,hackernews,feeds}.js
  src/xml/  src/collector/  src/config/  src/export/  src/web/
  test/<same folders>  test/e2e/
```
Each folder has an `index.js` that exports its public functions. Modules import each other only through `index.js` and `src/contracts.js`. Style as `service/`: ES modules, JSDoc types, `node:test`, no packages.

## 3. Post record

```js
{ source: 'bluesky', id: 'at://did:plc:example/app.bsky.feed.post/3abc',
  url: 'https://bsky.app/profile/alice.example/post/3abc', author: 'alice.example',
  text: 'Hello', createdAt: '2025-01-02T03:04:05.000Z', lang: 'en',
  counts: { likes: 1, reposts: 2, replies: 3 }, links: ['https://example.org/a'], tags: ['hello'] }
```
`validatePost(x)` returns a normalised copy or throws `ValidationError`; unknown keys are rejected. Every source passes each post through it. Mapping: HN points -> `likes`, HN comments -> `replies`; feeds have counts 0, `author` may be `''`.
- **DECIDED, see §12** id of Mastodon posts: the bare status id collides across instances. Proposal: `<instance host>:<status id>`.
- **DECIDED, see §12** id of feed entries: `guid`/`id` or, if missing, a hash of the link; prefixed with a hash of the feed URL?
- **DECIDED, see §12** is `text` for Mastodon/feeds stripped HTML (proposal: yes, plain text, done by the source)?

## 4. Errors (all extend `CollectorError` with `.code`)

`ConfigError`(config), `ValidationError`(validation), `BlockedAddressError`(blocked_address), `TimeoutError`(timeout), `SizeLimitError`(size_limit), `ParseError`(parse), `HttpStatusError`(`http_<status>`, `rate_limited` for 429; `.status`, `.retryAfterMs`).

## 5. HTTP client (`src/http/index.js`)

```js
const http = createHttpClient({ userAgent, minIntervalMs: 1000, timeoutMs: 15000, maxBytes: 5242880, maxRetries: 2, maxWaitMs: 60000 });
const res = await http.get('https://public.api.bsky.app/xrpc/app.bsky.feed.getAuthorFeed?actor=alice.example&limit=30');
res.status; res.headers['content-type']; res.body; res.json();
http.close();
```
- One queue per host: one request at a time, `minIntervalMs` between the end of one and the start of the next.
- 2xx returns. 429 and 503 with `Retry-After` (seconds or date) or `RateLimit-Reset`/`X-RateLimit-Reset`: wait as told if `<= maxWaitMs`, retry at most `maxRetries` times, else throw `HttpStatusError`. When `RateLimit-Remaining` is 0 the next request waits for the reset. 401, 403 and every other non-2xx: throw at once, no retry. 5xx without `Retry-After`: backoff retry. Network errors: no retry beyond `maxRetries`.
- Redirects: followed by hand, at most 5, every hop checked (scheme, address after DNS resolution, same queue rules for its host). The check resolves the host and connects to the checked address (no second lookup).
- Never sends cookies or credentials; ignores `Set-Cookie`. Headers: User-Agent, Accept.
- Errors: `TimeoutError`, `SizeLimitError` (also when `Content-Length` is too big), `BlockedAddressError`, `HttpStatusError`.
- **DECIDED, see §12** test-only way to allow loopback. Proposal: `src/http/testing.js` exports `allowLoopback` policy that `createHttpClient({ addressPolicy })` accepts; the config loader and CLI never import it and never read env for it. For the real CLI in e2e tests: run `node --import test/e2e/allow-local.js src/cli.js ...`; the preload sets a `Symbol.for(...)` flag on `globalThis` that only the testing module understands. Quality and HTTP to settle.
- **DECIDED, see §12** is the pause per host or per host:port? (Proposal: per host name.)

## 6. Source (`src/sources/*.js`)

```js
export const source = { type: 'bluesky', async collect(spec, ctx) { /* -> Post[] */ } };
// spec examples (collector.json "sources"):
{ "type": "bluesky",    "actor": "alice.example", "limit": 50 }
{ "type": "mastodon",   "instance": "https://social.example", "hashtag": "nodejs", "limit": 40 }
{ "type": "mastodon",   "instance": "https://social.example", "account": "bob" }
{ "type": "hackernews", "mode": "top", "limit": 30 }          // top|new|best via Firebase
{ "type": "hackernews", "mode": "search", "query": "sqlite" }  // Algolia
{ "type": "feed",       "url": "https://blog.example/atom.xml" }
```
`ctx = { http, signal, log, now }`. A source makes requests only through `ctx.http` and only to its own host(s) (Bluesky: public.api.bsky.app; Mastodon: the instance; HN: hacker-news.firebaseio.com and hn.algolia.com; feed: its URL). Specs are checked by `src/config` (shape) and by the source (it throws `ConfigError`). Returns validated posts (skip one bad item, do not fail the whole source; report skipped via `ctx.log`). `limit` default 30, max 100 (HN top/new/best: one request per item, so keep it small).
- **DECIDED, see §12** pagination and "since" cursors: proposal is none in v1, each run fetches the newest `limit`; the store de-duplicates.
- **DECIDED, see §12** what else Bluesky offers without login (search posts by `app.bsky.feed.searchPosts` currently needs no sign in?) -> Bluesky agent checks and proposes spec shapes (`actor` / `query` / `feed`).
- **DECIDED, see §12** Mastodon `hashtag` and `account` together or separate specs? Account lookup needs `/api/v1/accounts/lookup`.

## 7. Store (`src/store/index.js`)

```js
const store = openStore('data/posts.db');       // ':memory:' allowed; creates/migrates schema (PRAGMA user_version)
store.upsertPosts(posts);                        // -> { inserted, updated }  (one transaction)
store.search({ q: 'node', source: 'feed', tag: 'js', sort: 'new', limit: 50, offset: 0 }); // -> { items, total }
store.deleteOlderThan('2025-01-01T00:00:00.000Z'); store.deleteByAuthor('alice.example'); store.stats(); store.close();
```
`node:sqlite` only, every value a bound parameter. Unique key `(source, id)`; on a repeat the counts are updated, other fields are kept. `deleteByAuthor` compares the author case-insensitively; `source` narrows it. `q`: each word must occur in the text (FTS5 if the build has it, else LIKE with escaped `%_`). **DECIDED, see §12** FTS5 or LIKE; `author` filter exact or prefix; whether `deleteOlderThan` uses `createdAt` or the time of collection (proposal: `createdAt`).

## 8. Collector and config

```js
const summary = await runCollect({ config, store, http, sources /* registry by type */, log, now });
// -> { startedAt, finishedAt, ok, sources: [{ name, ok, fetched, inserted, updated, error? }] }
```
Sources run one after the other (one failing source never stops the rest). Posts are stored per source right after it returns. `watch` calls `runCollect` every `intervalSeconds` (min 60) and stops cleanly on SIGTERM/SIGINT (abort via `ctx.signal`, finish the store write, close). Exit codes (`EXIT` in contracts): 0 all ok, 1 some failed, 2 usage/config error, 3 all failed.

`collector.json`:
```json
{ "userAgent": "social-collector/0.1", "database": "data/posts.db", "minIntervalMs": 1000,
  "intervalSeconds": 900, "timeoutMs": 15000, "maxBytes": 5242880,
  "sources": [ { "type": "hackernews", "mode": "top", "limit": 20 } ] }
```
Unknown keys are an error. There is no key for allowing local addresses.

## 9. CLI

```
collect --config FILE            watch --config FILE
search [--q W] [--source S] [--author A] [--tag T] [--lang L] [--since ISO] [--until ISO] [--sort new|old|likes] [--limit N] [--json] [--db FILE]
export --format jsonl|csv [filters as search] [--out FILE] [--db FILE]
prune --older-than 30d | --author NAME [--source S] [--db FILE]
stats [--db FILE]
serve [--port 8080] [--host 127.0.0.1] [--db FILE]
```
Summary of `collect` goes to stdout, problems to stderr. CSV: a cell starting with `= + - @ TAB CR` gets a leading `'`, all cells quoted. **DECIDED, see §12** the "older than" syntax (`30d`, `12h`, ISO date?).

## 10. Web (`src/web/index.js`)

`createWebServer({ store, host, port }) -> http.Server`. Read-only: only GET/HEAD, other methods 405. `GET /api/posts?q=&source=&author=&tag=&lang=&since=&until=&sort=&limit=&offset=` -> `{ items, total, limit, offset }`; `GET /api/stats`; `GET /healthz`; `GET /` one page (HTML+CSS+JS served from the code, no external requests). Headers: `Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`. The page builds the DOM with `textContent`, never `innerHTML`. Links from posts get `rel="noopener noreferrer"` and only http(s). **DECIDED, see §12** `/app.js` and `/app.css` as separate files (CSP `'self'`) vs. a nonce.

## 11. Tests

Fake servers only; invented data. `npm test` runs `node --test` in `scraper/`. Quality owns `test/e2e/` and runs the real command line.

## 12. Decisions of contracts v1 (these override anything above)

1. **Ids.** Mastodon: `<instance host>:<status id>`. Feed: `<first 16 hex of sha256(feed URL)>:<guid | Atom id | sha256(link)>`. Bluesky: the `at://` uri. HN: the item id as a string. (Mastodon, Feeds)
2. **Text** is plain text made by the source. Shared `src/text/index.js` (lead): `htmlToText(html): string` (block tags and `<br>` become newlines, script/style dropped, entities decoded exactly once) and `htmlLinks(html): string[]` (http(s) `<a href>`, in order, no repeats). Sources use it and write no tokenizer of their own. (Mastodon, News, Feeds)
3. **No date, no post.** An item without a valid date is skipped and logged; `ctx.now()` is never used as a post time. A missing/null Firebase item or a deleted/dead item is a normal skip, not an error; only a failed list/main request throws. (Feeds, News)
4. **Abort.** Every source passes `ctx.signal` to every `ctx.http.get`; HTTP makes Retry-After and pause sleeps abortable; an aborted request ends the source (it is not "skip one item"). (CLI, HTTP)
5. **HTTP pacing** is per host name. Non-2xx throws `HttpStatusError` before the body is read (so a 403 HTML page is never parsed). Bodies are always UTF-8 decoded; a feed declaring another encoding is a `ParseError` (Feeds). The client does not encode query strings: sources build URLs with `URLSearchParams`.
6. **Test-only transport.** Sources keep their real hosts; there is no base-URL setting anywhere. `src/http/testing.js` (HTTP) exports `setTestHostMap(map)` only; there is no global loopback switch, so a user-typed `http://127.0.0.1:P/feed` stays refused. It sets a flag in `globalThis` under a `Symbol.for(...)` key which the default transport reads. A map entry (key: origin of the real host, e.g. `https://public.api.bsky.app`; value: `http://127.0.0.1:PORT/prefix`, prefix prepended to the request path) is applied at the transport only (queue key, Host header, and the URL the source sees stay real). Targets must be http on 127.0.0.1 with a port, else the entry is ignored and logged once. Every host not in the map is checked as usual, also after a redirect. No config key, no env variable, no CLI option, and `cli.js`/`config` never import `testing.js`. There is no preload file under `test/` (the default `node --test` glob would load it); e2e starts the CLI with `node --import 'data:text/javascript,...'` which imports `testing.js` by absolute file URL and calls `setTestHostMap`. Ids come from the spec, never from `res.url`. (HTTP, Quality, Lead)
7. **Store.** `q` = every word as `LIKE ... ESCAPE '\'`, AND-ed, no FTS5 (its tokenizer does not match "word occurs in the text"). `deleteOlderThan` compares `createdAt`. `search` and `iterate` share one filter builder. `total` is an exact count. The store clamps `limit` to 1..200 (default 50) and throws on a bad `offset`. `upsertPosts` validates every post. (Store, Web, CLI)
8. **Bluesky** spec is `{actor, limit}` only (handle or did). `searchPosts` answers 403 without sign-in, so no search spec. Reposts in the feed are skipped; only the account's own posts count. (Bluesky)
9. **Mastodon** hashtag and account are separate specs; both together is a `ConfigError`. `account` is `bob` or `bob@other.example`, looked up on the named instance; boosts are excluded. (Mastodon)
10. **HN** `links` = `[item.url]` when http(s); `url` is the HN item page. Algolia search costs one request; Firebase lists cost one request per item, so the default `limit` for top/new/best is 20 and the maximum 100. (News)
11. **Wiring.** `cli.js` builds the source registry by importing each `source`, and calls `createHttpClient` without any address policy. `createWebServer` returns an unstarted `http.Server`; the CLI calls `listen`. Web checks the Host header (127.0.0.1, localhost, [::1] with the bound port, else 400), serves `/app.js` and `/app.css` separately (no nonce). (CLI, Web)
12. **prune `--older-than`** is `<n>d`, `<n>h`, `<n>w` or an ISO date/time. (Lead)

Not taken: FTS5 (see 7); a Bluesky search spec (403, and we do not go around it); inventing a time from `ctx.now()` (Feeds, CLI, News: wrong sort and wrong `--since`); a preload file in `test/` (Quality); a nonce CSP (Web).

13. **Details settled in the talk.** 5xx without Retry-After: backoff 200 ms then 400 ms (internal `backoffMs`, not in config). 429/503 with Retry-After above `maxWaitMs` fails at once. `upsertPosts` counts `updated` for every existing row, even if counts are equal. `deleteByAuthor` is exact and case-insensitive. `serve` prints one stdout line `listening on http://<host>:<port>`; SIGTERM/SIGINT on `watch` and `serve` exit 0. No source falls back to another endpoint or host after 401/403/429. (Quality, HTTP, Store, CLI)
14. **Redirects stay on the host.** A redirect is followed only to the same host name (http to https, another path). A redirect to another host is refused with `BlockedAddressError` (message names the target host, so the user can put the final URL into the configuration). This is rule 6 read literally: requests go only to the hosts of the chosen sources. (Quality)
