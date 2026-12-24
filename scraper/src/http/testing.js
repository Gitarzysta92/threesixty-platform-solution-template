// Test-only controls for the HTTP client. Nothing outside tests imports this file:
// src/cli.js and src/config never do, and no config key or environment variable reaches it.
//
// - setTestHostMap(map): sends requests for a real origin to a local fake server. The
//   sources keep their real hosts; only the connection goes to the target. Targets must be
//   http://127.0.0.1:PORT or http://[::1]:PORT, optionally with a path prefix.
//   Invalid entries are ignored and reported once through the logger. Loopback is allowed
//   for mapped targets only; there is no process-wide loopback switch.
// - clearTestHooks(): removes the map.

import { HOST_MAP_KEY } from './hooks.js';

/**
 * @param {Record<string, string>} map  e.g. { 'https://public.api.bsky.app': 'http://127.0.0.1:4010/bsky' }
 * @param {(message: string) => void} [log]
 */
export function setTestHostMap(map, log = () => {}) {
  const entries = new Map();
  for (const [from, to] of Object.entries(map)) {
    let origin;
    let target;
    try {
      origin = new URL(from).origin;
      target = new URL(to);
    } catch {
      log(`test host map: bad entry ${from}`);
      continue;
    }
    const loopback = target.hostname === '127.0.0.1' || target.hostname === '[::1]';
    if (target.protocol !== 'http:' || !loopback || target.port === '') {
      log(`test host map: target for ${from} must be http on 127.0.0.1 or [::1] with a port`);
      continue;
    }
    entries.set(origin, { origin: target.origin, prefix: target.pathname.replace(/\/+$/, '') });
  }
  /** @type {any} */ (globalThis)[HOST_MAP_KEY] = entries;
}

export function clearTestHooks() {
  delete (/** @type {any} */ (globalThis))[HOST_MAP_KEY];
}
