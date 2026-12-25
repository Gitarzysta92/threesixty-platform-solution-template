# healthcheck-service

A minimal HTTP health-check service built only on Node.js built-in modules
(Node.js 22, ES modules, no third-party dependencies).

## Endpoints

| Method | Path       | Response                          |
|--------|------------|-----------------------------------|
| GET    | `/healthz` | `200` `{"status":"ok"}`           |
| GET    | `/version` | `200` `{"version":"0.1.0"}`, or `200` `0.1.0` as `text/plain` when the client prefers it; `304` when `If-None-Match` matches |
| HEAD   | `/version` | The same status and headers as GET, with no body |
| any    | other      | `404` `{"error":"not_found"}`     |

`HEAD` is answered for `/version` only; `HEAD /healthz` is `404` like any other
method that is not `GET`. `POST`, `PUT` and `DELETE` on `/version` are `404`.

The version is read from the `version` field of `package.json`.

### `/version` negotiation

The response format follows the `Accept` header (RFC 9110 §12.5.1):

- `text/plain; charset=utf-8` with the bare version (no newline) when the
  client ranks `text/plain` strictly higher than `application/json`.
- `application/json; charset=utf-8` with `{"version":"..."}` otherwise. This is
  the default when `Accept` is missing, empty, unparseable, or lists neither
  type. The server never answers `406`.

Each media range applies to a representation through its most specific match.
A range with parameters applies only when all its parameters match the
representation. The ranks, highest first, are:

1. `type/subtype` with parameters
2. `type/subtype`
3. `type/*` with parameters
4. `type/*`
5. `*/*` with parameters
6. `*/*`

When two ranges that apply have the same rank, the one listed first decides.
Repeated `Accept` headers count as one list, and `q=0` means not acceptable.

A quoted-string in `Accept` can only be a parameter value, so a `"` opens one
only right after `=`. An element that is not a valid media range is dropped
alone; the other elements still count.

### ETag and conditional requests

Each representation has its own strong ETag (a quoted hash of its body), and
both `200` and `304` responses send `Vary: Accept`.

When `If-None-Match` matches the ETag of the representation chosen for the
request (weak comparison, `*` matches anything), the server answers `304` with
the `ETag` and `Vary` headers and no body. This applies to `HEAD` as well as
`GET`. A quoted-string in `If-None-Match` can only start an entity-tag, so a
`"` opens one only at the start of a list element or right after `W/`. A
malformed entity-tag is dropped alone; the other entity-tags still count.
`If-Modified-Since` is ignored.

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

Tests start the server on a free port and check the endpoints and 404 cases,
the `/version` negotiation table (`Accept`), repeated `Accept` headers, ETags,
`Vary`, `If-None-Match` (`*`, lists, weak comparison, malformed values) and
304 responses with no body, `HEAD /version` (GET headers, no body, 304), that
`POST`, `PUT` and `DELETE` on `/version` are `404`, plus that `SIGTERM` stops a
running server process.

## Docker

```sh
docker build -t healthcheck-service .
docker run --rm -p 8080:8080 healthcheck-service
```

The image is based on `node:22-alpine`, runs as the non-root `node` user,
and exposes port 8080.
