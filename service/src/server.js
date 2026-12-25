import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const packageJsonPath = fileURLToPath(new URL('../package.json', import.meta.url));
const { version } = JSON.parse(readFileSync(packageJsonPath, 'utf8'));

// HEAD gets the same status and headers as GET, including the Content-Length
// of the GET body, but no body.
function sendJson(req, res, statusCode, body, extraHeaders = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    ...extraHeaders,
  });
  res.end(req.method === 'HEAD' ? undefined : payload);
}

const ROUTES = new Map([
  ['/healthz', () => ({ status: 'ok' })],
  ['/version', () => ({ version })],
]);

// A client can send a target that is not a valid URL, such as `//`. It has no
// path here, so it gets the 404 of an unknown path instead of an exception.
function pathOf(target) {
  try {
    return new URL(target, 'http://localhost').pathname;
  } catch {
    return undefined;
  }
}

export function createHealthServer() {
  return createServer((req, res) => {
    const pathname = pathOf(req.url ?? '/');
    const route = ROUTES.get(pathname);

    if (route === undefined) {
      sendJson(req, res, 404, { error: 'not_found' });
    } else if (req.method === 'GET' || req.method === 'HEAD') {
      sendJson(req, res, 200, route());
    } else {
      sendJson(req, res, 405, { error: 'method_not_allowed' }, { Allow: 'GET, HEAD' });
    }
  });
}

export function startServer({ port = Number(process.env.PORT ?? 8080), host } = {}) {
  const server = createHealthServer();
  server.listen(port, host);
  return server;
}

const isMain = process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  const server = startServer();
  server.on('listening', () => {
    const { port } = server.address();
    console.log(`listening on port ${port}`);
  });

  const shutdown = () => {
    server.close(() => process.exit(0));
    // Force exit if connections linger.
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on('SIGTERM', shutdown);
}
