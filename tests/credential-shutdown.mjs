import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { AuthStorage } from '/usr/local/lib/node_modules/@earendil-works/pi-coding-agent/dist/core/auth-storage.js';

for (const fail of [false, true]) {
  const root = mkdtempSync(join(tmpdir(), 'rpc-credential-'));
  const token = randomBytes(32).toString('hex');
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json', connection: 'close' };
  const env = { ...process.env, HOME: root, PI_CODING_AGENT_DIR: join(root, 'agent'), PI_AGENT_RPC_TOKEN_FILE: join(root, 'token'),
    PI_AGENT_RPC_PORT: '18279', PI_AGENT_RPC_HOST: '127.0.0.1', PROBE_FAIL: fail ? '1' : '0',
    NODE_OPTIONS: `--import=${new URL('./fixtures/credential-gate.mjs', import.meta.url).href}` };
  writeFileSync(env.PI_AGENT_RPC_TOKEN_FILE, token, { mode: 0o400 });
  const child = spawn('pi-agent-rpc', [], { cwd: root, env, stdio: ['ignore','ignore','inherit'] });
  const exit = once(child, 'exit');
  const log = () => readFileSync(join(root, 'timeline'), 'utf8');
  const url = 'http://127.0.0.1:18279/internal/v1';
  async function until(fn) {
    for (let i = 0; i < 200; i++) {
      if (await fn()) return;
      assert.equal(child.exitCode ?? child.signalCode, null);
      await delay(50);
    }
    throw Error('gate timed out ' + (existsSync(join(root, 'timeline')) ? log() : 'no signal'));
  }
  try {
    await until(() => fetch(url + '/version', { headers }).then(r => r.ok, () => false));
    const response = await fetch(url + '/api/agent/new', { method: 'POST', headers, body: JSON.stringify({ type: 'ensure_session', cwd: root }) });
    assert.ok((await response.json()).sessionId);
    writeFileSync(join(root, 'start'), '');
    await until(() => existsSync(join(root, 'timeline')) && log().includes('pending'));
    child.kill('SIGTERM');
    const [code] = await Promise.race([exit, delay(8000, -1, { ref: false })]);
    console.log(fail ? 'failure' : 'success', log().trim());
    assert.equal(code, 0);
    const events = log().trim().split('\n').map(line => line.split(' ')[1]);
    assert.deepEqual(events, ['start','shared-1','pending','SIGTERM','settle-start','release',fail ? 'failed' : 'written','settle-end','exit']);
    const stored = await AuthStorage.create(join(root, 'agent/auth.json')).read('gate-probe');
    assert.ok(fail ? !stored : stored?.type === 'api_key' && stored.key.length === 64);
    console.log('PASS fresh credential store', fail ? 'unchanged' : 'persisted');
  } finally {
    if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await exit; }
    rmSync(root, { recursive: true, force: true });
  }
}
