# healthcheck-service

A minimal HTTP health-check service built only on Node.js built-in modules
(Node.js 22, ES modules, no third-party dependencies).

## Endpoints

| Method | Path       | Response                                                                                   |
|--------|------------|--------------------------------------------------------------------------------------------|
| GET    | `/healthz` | `200` `{"status":"ok"}`                                                                    |
| GET    | `/version` | `200` `{"version":"0.1.0"}`, or `200` `0.1.0` as `text/plain` (see Accept below)           |
| GET    | `/version` | `304` with no body when `If-None-Match` matches the ETag (see below)                       |
| HEAD   | `/version` | Same status and headers as GET, with no body (see below)                                   |
| any    | other      | `404` `{"error":"not_found"}`                                                              |

The version is read from the `version` field of `package.json`.

`HEAD /version` answers like `GET /version`: the same status, `Content-Type`, `Content-Length`
(the length of the body GET would send), `ETag` and `Vary`, and the same `304` logic. It
sends no body. Other methods on `/version` give `404`, and `/healthz` answers only `GET`.

### Content negotiation for `/version`

`/version` has two representations of the same version:

- JSON, `Content-Type: application/json; charset=utf-8`: `{"version":"0.1.0"}`
- text, `Content-Type: text/plain; charset=utf-8`: `0.1.0`, with no newline

The `Accept` header picks the representation (RFC 9110 12.5.1):

- The field may be several header lines; they are read as one comma-separated list.
  Items may have OWS, empty items are skipped, empty parameters (a `;` with only OWS
  after it, such as `text/plain;;`) are skipped, and media types and parameter names
  are case-insensitive. Quoted-string values may contain `,`, `;` and `\"`.
- Each media-range gets a weight from its `q` parameter (up to three decimals).
  `q=0` means not acceptable. Parameters after `q` are ignored.
- The most specific range that applies decides the weight. An exact `type/subtype`
  beats `type/*`, which beats `*/*`. For the same kind, a range with more parameters
  beats one with fewer. A range applies when its type and subtype match and each of
  its parameters is in the representation's Content-Type. Parameter names and
  `charset` values are compared case-insensitively. So `text/plain;charset=utf-8`
  applies to `text/plain; charset=utf-8`, and `text/plain;charset=us-ascii` does not.
- Text is sent only when its weight is strictly higher than JSON's. A tie, a missing
  `Accept`, a malformed `Accept`, or neither type acceptable all give JSON.

Examples:

| `Accept`                                        | Response |
|-------------------------------------------------|----------|
| missing, `*/*`, `text/plain, application/json`  | JSON     |
| `text/plain`                                    | text     |
| `text/plain, application/json;q=0.5`            | text     |
| `*/*;q=0.1, text/plain`                         | text     |
| `text/plain;q=0`                                | JSON     |
| `text/*`                                        | text     |
| `TEXT/PLAIN;Q=0.9, application/json;q=0.8`      | text     |
| `text/plain;charset=utf-8`                      | text     |
| `text/plain;`                                   | text     |
| `text/plain;;q=0.5, application/json;q=0.4`     | text     |

### ETag and conditional requests

Each `200` and `304` of `/version` has:

- `ETag`: a strong validator, the SHA-256 of the body in quotes, for example
  `"9f86d0…"` (64 hex digits). The two representations have different ETags.
  The ETag is the same for the same version.
- `Vary: Accept`, because the body depends on `Accept`.

`If-None-Match` is checked against the ETag of the representation the `Accept` header
selected. If it matches, the server sends `304 Not Modified` with no body, no
`Content-Type` and no `Content-Length`. The comparison is weak (a `W/` prefix on
either side is ignored), and `*` matches whenever the resource exists. The field
is a list of entity-tags. A comma inside the quotes of a tag does not split the list.
An invalid field is ignored and gives `200`. `If-None-Match` applies to `GET` and `HEAD`.
Other methods on `/version` give `404`.

So a text ETag does not give `304` for a JSON request, and the reverse.

## Running

Requires Node.js 22 or newer.

```sh
npm start                 # listens on PORT, default 8080
PORT=3000 npm start       # custom port
curl -i http://localhost:8080/healthz
```

The server exits cleanly on `SIGTERM`.

## Testing

```sh
npm test                  # runs node --test
```

Tests start the server on a free port and check the responses of `/healthz`,
`/version` and unknown paths, plus that `SIGTERM` stops a running server process.
The `/version` tests cover Accept negotiation (including the examples above), the
ETag of each representation, `Vary`, and `If-None-Match` (exact, weak, list,
`*`, comma inside a tag, invalid values, and other methods), and `HEAD` (JSON, text,
and `304`), plus a long run of whitespace in the header values.

## Docker

```sh
docker build -t healthcheck-service .
docker run --rm -p 8080:8080 healthcheck-service
```

The image is based on `node:22-alpine`, runs as the non-root `node` user,
and exposes port 8080.
