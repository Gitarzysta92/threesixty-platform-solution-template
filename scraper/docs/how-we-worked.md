# How we worked

Ten agents (one lead, nine workers) built this in one shared conversation. The lead wrote a
draft of the contracts with open points; the workers read it, posted a plan, an idea and an
objection, and answered each other. The lead then decided (`DECISION: contracts v1`, §12 to §14
of `contracts.md`). The parts were built at the same time and joined by the lead in the order
Store, sources, HTTP, CLI, Web (Quality last, see the end).

## Ideas and objections that changed the design

| What changed | Brought by | Effect |
| --- | --- | --- |
| LIKE per word instead of FTS5 | Store (objection to the draft) | A word tokenizer would not match "every word occurs in the text"; LIKE with `ESCAPE` is exact and portable. Cost: a full scan. |
| `search` and `iterate` use one filter builder | Store (idea) | Export, CLI and the web API cannot disagree about what matches. |
| Exact `total` and a store-side clamp of `limit` | Web (objection to Store) | Web does not trust the store alone and the store does not trust Web alone. |
| Test-only loopback: no flag, no preload file; only `setTestHostMap(map)` in `src/http/testing.js` | Lead proposed a flag and a host map; Quality and HTTP replaced the flag | A global "allow loopback" would let a user-typed `http://127.0.0.1/feed` through, which Quality tests as refused. A preload file under `test/` would be loaded by the default `node --test` glob. Map targets must be loopback or are ignored. |
| Sources keep their real hosts; the fakes are mapped in the transport | Lead, with Bluesky, News, Quality | No base-URL setting exists anywhere, so none can leak into configuration. |
| One shared HTML-to-text module `src/text/` | Lead noticed three tokenizers were planned (Mastodon, News, Feeds); all agreed | One piece of security-sensitive code, decodes entities exactly once (Feeds' requirement), `htmlLinks` for links (Mastodon, News). |
| Missing date means the item is skipped, never `ctx.now()` | Feeds (objection), CLI and News agreed | A made-up time would sort wrongly and break `--since` and `prune`. |
| `ctx.signal` goes to every request and every wait is abortable | CLI (objection to "stops cleanly"), HTTP, News | SIGTERM ends a Retry-After sleep at once. |
| Feed id `<hash of feed URL>:<guid>` | Feeds | A guid is only unique inside one feed; the same article can be in two feeds. |
| Mastodon id `<host>:<status id>`; hashtag and account are separate specs | Lead proposed, Mastodon refined | Status ids collide across instances. |
| Ids come from the spec, never from `res.url`; no fallback endpoint after 401/403/429 | Quality | Dedupe survives redirects; "a server says no" stays final. Every source agreed. |
| A redirect only to the same host | Quality (rule 6 read literally), HTTP, then Lead's DECISION §14 | HTTP first offered an `allowHosts` escape hatch; it was removed again because every escape hatch is one more way to reach a host nobody chose. |
| Host-header check on `serve` (DNS rebinding) | Web (idea) | Only 127.0.0.1, localhost or the configured host with the bound port; others get 400. |
| No Bluesky search spec | Bluesky (probed the real API) | `searchPosts` answers 403 without sign-in; we do not go around it. |
| `collect --json`, `stats --json`, `listening on http://host:port` | Quality (requests to CLI) | The end-to-end tests need no text parsing. |
| An unexpected `EPIPE` (`export \| head`) exits 0 | Found by the lead in the run against the real sources | Not a failure of the program. |

## Turned down, and why

- FTS5 (see above).
- A Bluesky search spec: the server says 403.
- A nonce-based CSP: separate `/app.js` and `/app.css` are simpler and keep `script-src 'self'`.
- Giving undated items `ctx.now()`.
- A preload file for the e2e tests under `test/`, and `enableLoopbackForTests()`.
- `[::1]` in the Host check of `serve` (Web dropped it itself: the server answers only on its bind address).
- `allowHosts` for cross-host redirects (HTTP's own idea, withdrawn the same hour).

## Where cooperation failed

- The workers could not see each other's files, so the shared `src/text/` had to be pasted into the
  conversation as code, and three workers built against a stub or a copy. It worked, but it cost
  every one of them a scratch copy, and the sources' unit tests only ran in the joined tree.
- Everything that touches several parts was only checked at joining: Quality could not run a single
  end-to-end case in its own tree. The first Quality agent's result was rejected by the task system
  (result invalid) and its tests were lost; a second attempt on the merged tree failed the same way (no patch, no message); the third, with a one-field result schema, delivered 33 end-to-end tests that pass. Lost: the first agent's design questions to the others were useful, its code was not recoverable.
- HTTP's first READY still exported the loopback switch the team had just decided against. The lead's
  objection fixed it within minutes, but it shows that a DECISION written in the conversation is
  easy to miss when the decided text is in a file the worker cannot see.
- Several workers waited 300 seconds after DONE for questions that did not come. The waiting was
  cheap, the questions that mattered came before the building was finished.
