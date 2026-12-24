// Test hooks shared by src/http/index.js and src/http/testing.js. Internal to src/http.
// They live on globalThis under Symbol.for keys, so they are reachable only from code that
// runs in the process (a test preload), never from a config file or an environment variable.
// src/cli.js and src/config never import this file or testing.js.

export const HOST_MAP_KEY = Symbol.for('social-collector.e2e-transport');

/**
 * @returns {Map<string, {origin: string, prefix: string}> | null}
 *   real origin (e.g. https://public.api.bsky.app) -> loopback target
 */
export function readHostMap() {
  const value = /** @type {any} */ (globalThis)[HOST_MAP_KEY];
  return value instanceof Map ? value : null;
}
