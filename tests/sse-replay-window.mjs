// Installed route + synthetic channel, real loopback HTTP with a normal consumer.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { routeAgentEvents, AgentEventChannels } from '/usr/local/lib/node_modules/@aoliyougei/pi-web-agent-server/dist/routes/events.js';

const channels = new AgentEventChannels(191);
let emit;
const runtime = { onEvent(fn) { emit = fn; return () => { emit = undefined; }; } };
const path = '/internal/v1/api/agent/probe/events';
const buffer = channels.get('probe', runtime).buffer;
const payload = { type: 'fixture', text: 'X'.repeat(48 * 1024) };
for (let i = 0; i < 191; i++) buffer.append(payload);
let stats;
const server = createServer((req, res) => {
  const s = stats = { drains: 0, blocks: 0 };
  const write = res.write.bind(res);
  res.write = (text, ...args) => {
    const accepted = write(text, ...args);
    if (!accepted) s.blocks++;
    return accepted;
  };
  res.on('drain', () => {
    if (++s.drains === 1 && req.headers['x-overlap']) {
      // The writer has accepted its first batch and is still suspended here.
      for (let i = 0; i < 20; i++) emit(payload);
    }
  });
  routeAgentEvents(req, res, path, 'test', { open: async () => runtime }, channels).catch(e => res.destroy(e));
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
async function probe(cursor, overlap = false) {
  const last = overlap ? 211 : 191;
  const headers = { 'last-event-id': String(cursor), ...(overlap ? { 'x-overlap': '1' } : {}) };
  const ids = [];
  let tail = '', bytes = 0;
  const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { headers, signal: AbortSignal.timeout(10000) });
  assert.equal(res.status, 200);
  for await (const chunk of res.body) {
    const frames = (tail + Buffer.from(chunk).toString('ascii')).split('\n\n');
    tail = frames.pop();
    for (const frame of frames) {
      if (!frame.startsWith('id: ')) continue;
      const [id, data] = frame.split('\n');
      ids.push(Number(id.slice(4)));
      assert.deepEqual(JSON.parse(data.slice(6)), payload);
      bytes += Buffer.byteLength(frame) + 2;
    }
    if (ids.at(-1) === last) break;
  }
  assert.deepEqual(ids, Array.from({ length: last - cursor }, (_, i) => cursor + 1 + i));
  assert.equal(bytes > 8 * 1024 * 1024, cursor === 11);
  assert.ok(stats.drains > 1);
  console.log({ cursor, overlap, first: ids[0], last, count: ids.length, bytes, ...stats });
}
try {
  for (const cursor of [31, 11, 11, 31]) await probe(cursor);
  await probe(11, true);
  const large = { type: 'fixture', text: 'Z'.repeat(8 * 1024 * 1024 + 1) };
  const url = `http://127.0.0.1:${server.address().port}${path}`;
  for (const snapshot of [false, true]) {
    if (snapshot) runtime.streamingMessage = large;
    else buffer.append(large);
    const res = await fetch(url, { headers: snapshot ? {} : { 'last-event-id': '211' }, signal: AbortSignal.timeout(10000) });
    assert.equal(res.status, 200);
    const chunks = [];
    let received = 0, end = '';
    for await (const chunk of res.body) {
      chunks.push(chunk);
      end = (end + Buffer.from(chunk.slice(-2)).toString()).slice(-2);
      received += chunk.length;
      if (received > large.text.length && end === '\n\n') break;
    }
    const frames = Buffer.concat(chunks).toString().split('\n\n');
    assert.equal(frames.length, 4);
    const frame = frames[2];
    assert.ok(frame.startsWith(snapshot ? 'data: ' : 'id: 212\ndata: '));
    const value = JSON.parse(frame.slice(frame.indexOf('data: ') + 6));
    assert.deepEqual(value, snapshot ? { type: 'message_start', message: large } : large);
    console.log({ snapshot, bytes: Buffer.byteLength(frame) + 2, ...stats });
  }
  console.log('PASS real HTTP: retained cursors, repeated drains, replay/live overlap, large single frame and snapshot');
} finally {
  channels.close();
  server.closeAllConnections();
  server.close();
}
