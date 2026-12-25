# healthcheck-service

A minimal HTTP health-check service built only on Node.js built-in modules
(Node.js 22, ES modules, no third-party dependencies).

## Endpoints

| Method | Path                    | Response                                                                 |
|--------|-------------------------|--------------------------------------------------------------------------|
| GET    | `/healthz`              | `200` `{"status":"ok"}`                                                  |
| HEAD   | `/healthz`              | `200`, same headers as GET, no body                                      |
| GET    | `/version`              | `200` `{"version":"0.1.0"}`                                              |
| HEAD   | `/version`              | `200`, same headers as GET, no body                                      |
| any other | `/healthz`, `/version` | `405` `{"error":"method_not_allowed"}` with header `Allow: GET, HEAD`    |
| any    | other path              | `404` `{"error":"not_found"}`; HEAD gets the same status with no body    |

The version is read from the `version` field of `package.json`.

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

Tests start the server on a free port and check the GET and HEAD responses,
the `405` responses with `Allow`, the `404` responses, plus that `SIGTERM`
stops a running server process.

## Docker

```sh
docker build -t healthcheck-service .
docker run --rm -p 8080:8080 healthcheck-service
```

The image is based on `node:22-alpine`, runs as the non-root `node` user,
and exposes port 8080.
