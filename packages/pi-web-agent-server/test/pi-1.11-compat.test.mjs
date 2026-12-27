import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { computeSessionStats } from '../dist/dependencies/session-stats.js';
import { writeModelsConfig, readModelsConfig } from '../dist/dependencies/models-config-store.js';
import { copyRpcSession } from '../dist/runtime/session-copy.js';

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'rpc-111-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('costSource includes standalone usage, summaries, tool results and provider zeroes', () => {
  const usage = (total, totalFromProvider) => ({ input: 1, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total, totalFromProvider } });
  const entries = [{ type: 'usage', usage: usage(0, true) }];
  assert.equal(computeSessionStats([]).costSource, undefined);
  assert.equal(computeSessionStats(entries).costSource, 'provider');
  entries.push({ type: 'compaction', usage: usage(2, true) }, { type: 'branch_summary', usage: usage(3, true) },
    { type: 'message', message: { role: 'toolResult', usage: usage(4, true) } });
  assert.equal(computeSessionStats(entries).costSource, 'provider');
  const estimated = { type: 'message', message: { role: 'assistant', usage: usage(0) } };
  assert.equal(computeSessionStats([estimated]).costSource, 'estimated');
  const stats = computeSessionStats([...entries, estimated]);
  assert.equal(stats.costSource, 'mixed');
  assert.equal(stats.cost, 9);
  assert.equal(stats.tokens.total, 5);
});

test('chat config writes preserve non-chat models and overrides; explicit removal stays removed', t => {
  const path = join(temp(t), 'models.json');
  const models = ['image', 'classifier'].map(type => ({ type, id: type, cost: { input: 2, output: 3 } }));
  const provider = { models, imageModelOverrides: { a: { name: 'A' } }, classifierModelOverrides: { b: { name: 'B' } } };
  writeModelsConfig({ providers: { custom: provider } }, path);
  assert.deepEqual(readModelsConfig(path).providers.custom, provider);
  writeModelsConfig({ providers: {} }, path);
  assert.deepEqual(readModelsConfig(path), { providers: {} });
});

test('a cold branch copy stays beside the project session with an independent ID', t => {
  const cwd = temp(t);
  const dir = join(cwd, '.pi', 'sessions');
  const manager = SessionManager.create(cwd, dir);
  const leaf = manager.appendMessage({ role: 'assistant', content: [], timestamp: Date.now(), stopReason: 'stop' });
  const copy = copyRpcSession(manager.getSessionFile(), leaf, join(cwd, 'locks'));
  assert.equal(dirname(copy.file), dir);
  assert.notEqual(copy.id, manager.getSessionId());
});
