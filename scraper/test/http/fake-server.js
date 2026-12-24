// Local node:http fake server for the HTTP tests. Invented data only.
// The fake is reached through the test host map: callers use the logical origin
// https://fake.example, which the map sends to the loopback fake server.
import { createServer } from 'node:http';
import { setTestHostMap } from '../../src/http/testing.js';

export const LOGICAL_BASE = 'https://fake.example';

/**
 * @param {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse, n: number) => void} handler
 *   n is the number of this request on this server (1-based).
 */
export async function startFake(handler) {
  const hits = [];
  const server = createServer((req, res) => {
    hits.push({ method: req.method, url: req.url, headers: req.headers });
    handler(req, res, hits.length);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
  setTestHostMap({ [LOGICAL_BASE]: `http://127.0.0.1:${port}` });
  return {
    base: LOGICAL_BASE,
    target: `http://127.0.0.1:${port}`,
    hits,
    close: () => new Promise((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve(undefined));
    }),
  };
}

/** @param {import('node:http').ServerResponse} res @param {number} status @param {Record<string,string>} [headers] @param {string} [body] */
export function send(res, status, headers = {}, body = '') {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(body);
}
