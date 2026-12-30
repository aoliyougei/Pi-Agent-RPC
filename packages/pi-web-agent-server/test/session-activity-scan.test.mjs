import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import threads from 'node:worker_threads';

// Observe real isolates, including termination, without adding a production diagnostic API.
const Original = threads.Worker;
let created = 0, exited = 0, last;
threads.Worker = class extends Original {
  constructor(...args) {
    assert.equal(created, exited);
    super(...args);
    created++;
    last = this;
    this.once('exit', () => exited++);
  }
};
syncBuiltinESMExports();
const { scan, closeIdleActivityWorker } = await import('../dist/dependencies/session-activity-scan.js');
const { createAgentServer } = await import('../dist/server.js');

test('isolate reuse, timeout, abort, premature exit, error recovery and shutdown', async t => {
  const cwd = fs.mkdtempSync(join(tmpdir(), 'rpc-activity-scan-'));
  t.after(async () => {
    await closeIdleActivityWorker();
    threads.Worker = Original;
    syncBuiltinESMExports();
    fs.rmSync(cwd, { recursive: true, force: true });
  });
  function fixture(id, version, body) {
    const path = join(cwd, id + '.jsonl');
    const snapshotAt = new Date().toISOString();
    fs.writeFileSync(path, JSON.stringify({ type: 'session', id, version, cwd, timestamp: snapshotAt }) + '\n' + body);
    const fd = fs.openSync(path, 'r');
    t.after(() => fs.closeSync(fd));
    return { fd, id, size: fs.fstatSync(fd).size, snapshotAt, cwd };
  }
  const run = (input, ms = 5000, signal = new AbortController().signal) =>
    scan(input, signal, () => true, performance.now() + ms).then(JSON.parse);
  const body = JSON.stringify({ id: 'a', type: 'message', parentId: null, message: { role: 'assistant',
    content: [{ type: 'toolCall', id: 'c', name: 'read', arguments: { path: 'private' } }] } });
  assert.equal((await run(fixture('one', 3, body))).tools.total, 1);
  const empty = await run(fixture('two', 3, ''));
  assert.equal(empty.tools.total, 0);
  assert.equal(empty.sessionId, 'two');
  assert.equal(created, 1);
  await delay(1200);
  assert.equal(exited, 1);
  await assert.rejects(run(fixture('old', 2, '')), { code: 'analytics_unsupported_format' });
  assert.equal(exited, 2);
  await assert.rejects(run(fixture('timeout', 3, ''), 0), { code: 'analytics_timeout' });
  assert.equal(created, exited);
  const c = new AbortController();
  const aborted = run(fixture('abort', 3, ''), 1, c.signal);
  c.abort();
  await assert.rejects(aborted, { name: 'AbortError' });
  assert.equal(created, exited);
  const interrupted = run(fixture('exit', 3, ''));
  void last.terminate();
  await assert.rejects(interrupted, { code: 'analytics_unavailable' });
  assert.equal(created, exited);
  assert.equal((await run(fixture('recovery', 3, body))).tools.total, 1);
  const app = createAgentServer({ token: crypto.randomUUID(), version: { protocolVersion: 1 } });
  app.beginShutdown();
  await app.close();
  assert.equal(created, exited);
});
