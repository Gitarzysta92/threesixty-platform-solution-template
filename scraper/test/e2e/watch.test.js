// End-to-end: `watch` runs one pass, then waits intervalSeconds; SIGTERM and SIGINT end it with exit 0.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startUpstream, hostMapFor } from './helpers/upstream.js';
import { spawnCli, waitFor, workdir, writeConfig, configWith } from './helpers/cli.js';
import { blueskyFeed } from './helpers/fixtures.js';

for (const signal of ['SIGTERM', 'SIGINT']) {
  test(`watch: after a pass it waits, and ${signal} ends it with exit 0`, async (t) => {
    const up = await startUpstream();
    t.after(() => up.close());
    up.on('/bsky', () => ({ body: JSON.stringify(blueskyFeed(1, 'w')) }));
    const { dir } = await workdir(t);
    // intervalSeconds 60 is the minimum: the second pass would start only after a minute.
    const cfg = await writeConfig(dir, configWith([{ type: 'bluesky', actor: 'alice.example', limit: 1 }], { intervalSeconds: 60 }));

    const child = spawnCli(['watch', '--config', cfg], { cwd: dir, map: hostMapFor(up) });
    await waitFor(child, '1 of 1 sources ok');
    const started = Date.now();
    child.kill(signal);
    const { code, signal: got } = await child.exited;
    assert.equal(got, null, 'the process exits by itself, not by a signal');
    assert.equal(code, 0, child.err);
    assert.ok(Date.now() - started < 5000, 'it stops during the wait, not after it');
    assert.match(child.err, /stopped/);
    assert.equal(up.hits('/bsky').length, 1, 'no second pass');
  });
}
