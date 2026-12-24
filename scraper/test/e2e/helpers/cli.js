// Runs the real CLI in a child process: node --import <test host map> src/cli.js ...
// The child gets a fixed, minimal environment and a fresh temporary working directory.

import { spawn } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const SCRAPER = join(HERE, '..', '..', '..');
const CLI = join(SCRAPER, 'src', 'cli.js');
const TESTING = join(SCRAPER, 'src', 'http', 'testing.js');

const ENV = Object.freeze({ PATH: process.env.PATH ?? '/usr/bin:/bin', TZ: 'UTC', LANG: 'C.UTF-8' });

/**
 * A temporary working directory, removed by `t.after(dir.cleanup)` or by the caller.
 * @param {{after?: (fn: () => unknown) => unknown}} [t]  the node:test context, if any
 */
export async function workdir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'collector-e2e-'));
  const cleanup = () => rm(dir, { recursive: true, force: true });
  t?.after?.(cleanup);
  return { dir, cleanup };
}

/** Writes collector.json into `dir`. `config` is an object, or a string written as is. */
export async function writeConfig(dir, config, name = 'collector.json') {
  const text = typeof config === 'string' ? config : JSON.stringify(config, null, 2);
  await writeFile(join(dir, name), text);
  return name;
}

/** Arguments that install the test host map before the CLI runs. */
function importArgs(map) {
  const code = `import {setTestHostMap} from ${JSON.stringify(pathToFileURL(TESTING).href)};`
    + ` setTestHostMap(${JSON.stringify(map)}, (m) => process.stderr.write(m + '\\n'));`;
  return ['--import', `data:text/javascript,${encodeURIComponent(code)}`];
}

/**
 * Starts the CLI. Returns the child with `stdout`/`stderr` collected as strings on `.out` and `.err`.
 * @param {string[]} args
 * @param {{cwd: string, map?: Record<string, string>}} options
 */
export function spawnCli(args, { cwd, map = {} }) {
  const child = spawn(process.execPath, [...importArgs(map), CLI, ...args], { cwd, env: ENV, stdio: ['ignore', 'pipe', 'pipe'] });
  child.out = '';
  child.err = '';
  child.stdout.on('data', (d) => { child.out += d; });
  child.stderr.on('data', (d) => { child.err += d; });
  child.exited = new Promise((resolve) => {
    child.on('exit', (code, signal) => resolve({ code, signal }));
  });
  return child;
}

/**
 * Runs the CLI to the end.
 * @param {string[]} args
 * @param {{cwd: string, map?: Record<string, string>, timeoutMs?: number}} options
 * @returns {Promise<{code: number | null, signal: string | null, stdout: string, stderr: string}>}
 */
export async function runCli(args, options) {
  const child = spawnCli(args, options);
  const timer = setTimeout(() => child.kill('SIGKILL'), options.timeoutMs ?? 60_000);
  try {
    const { code, signal } = await child.exited;
    return { code, signal, stdout: child.out, stderr: child.err };
  } finally {
    clearTimeout(timer);
  }
}

/** Resolves when `child.out` (or `child.err`) contains `text`; rejects after `ms`. */
export function waitFor(child, text, ms = 20_000, stream = 'out') {
  return new Promise((resolve, reject) => {
    const check = () => {
      if (child[stream].includes(text)) {
        clearInterval(poll);
        clearTimeout(timer);
        resolve(child[stream]);
      }
    };
    const poll = setInterval(check, 20);
    const timer = setTimeout(() => {
      clearInterval(poll);
      reject(new Error(`timed out waiting for ${JSON.stringify(text)} on ${stream}; got ${JSON.stringify(child[stream].slice(-500))}`));
    }, ms);
    check();
  });
}

/** Minimal config with the given sources; the database is inside the working directory. */
export function configWith(sources, extra = {}) {
  return {
    userAgent: 'social-collector/0.1',
    database: 'data/posts.db',
    minIntervalMs: 50,
    intervalSeconds: 60,
    timeoutMs: 5000,
    maxBytes: 5 * 1024 * 1024,
    sources,
    ...extra,
  };
}
