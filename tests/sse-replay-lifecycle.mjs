// Installed RPC route, synthetic events, real loopback TCP peers that do not read.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { AgentEventChannels, routeAgentEvents } from '/usr/local/lib/node_modules/@aoliyougei/pi-web-agent-server/dist/routes/events.js';

const path = '/internal/v1/api/agent/slow/events';
async function check(reason) {
  const channels = new AgentEventChannels(256);
  let emit, response, blockedAt, last, writes = 0, destroys = 0;
  const runtime = { onEvent(fn) { emit = fn; return () => { emit = undefined; }; } };
  const buffer = channels.get('slow', runtime).buffer;
  const payload = { type: 'fixture', text: 'a'.repeat(64 * 1024) };
  for (let i = 0; i < 256; i++) buffer.append(payload);
  const closed = Promise.withResolvers();
  const other = { onEvent: () => () => {} };
  const otherPath = path.replace('/slow/', '/other/');
  channels.get('other', other).buffer.append({ type: 'independent' });
  const server = createServer((req, res) => {
    if (req.url === otherPath || req.headers['last-event-id'] === '255') {
      const source = req.url === otherPath ? other : runtime;
      routeAgentEvents(req, res, req.url, 'test', { open: async () => source }, channels).catch(closed.reject);
      return;
    }
    response = res;
    const write = res.write.bind(res), destroy = res.destroy.bind(res);
    res.write = (text, ...args) => {
      writes++;
      const ok = write(text, ...args);
      if (!ok) { blockedAt = performance.now(); last = Number(/^id: (\d+)/.exec(text)?.[1]); }
      return ok;
    };
    res.destroy = (...args) => { destroys++; return destroy(...args); };
    res.on('drain', () => { blockedAt = undefined; });
    res.once('close', () => closed.resolve(performance.now()));
    routeAgentEvents(req, res, path, 'test', { open: async () => runtime }, channels).catch(closed.reject);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const socket = connect(server.address().port, '127.0.0.1');
  socket.on('error', error => { if (error.code !== 'ECONNRESET') closed.reject(error); });
  try {
    socket.write(`GET ${path} HTTP/1.1\r\nHost: localhost\r\nLast-Event-ID: 0\r\n\r\n`);
    for (let i = 0; i < 100 && (!blockedAt || performance.now() - blockedAt < 200); i++) await delay(25);
    assert.ok(blockedAt && last > 0 && last < 256, 'no sustained replay backpressure');
    assert.ok(response.writableNeedDrain);
    const since = blockedAt, before = writes;
    const baseline = response.listenerCount('drain');
    if (reason === 'overflow') {
      for (const [url, cursor, expected] of [[path, '255', 256], [otherPath, '0', 1]]) {
        const peer = await fetch(`http://127.0.0.1:${server.address().port}${url}`, {
          headers: { 'last-event-id': cursor }, signal: AbortSignal.timeout(3000),
        });
        assert.equal(peer.status, 200);
        let text = '';
        for await (const chunk of peer.body) {
          text += Buffer.from(chunk).toString();
          if (text.includes(`id: ${expected}\n`) && text.endsWith('\n\n')) break;
        }
        assert.deepEqual(JSON.parse(text.split(`id: ${expected}\ndata: `)[1]), expected === 1 ? { type: 'independent' } : payload);
      }
      console.log('PASS same-session and other-session HTTP peers while slow replay is suspended');
      const overhead = Buffer.byteLength('id: 257\ndata: {"type":"fixture","text":""}\n\n');
      emit({ type: 'fixture', text: 'y'.repeat(8388608 - overhead) });
      assert.equal(destroys, 0);
      emit(payload);
      assert.equal(destroys, 1);
    } else if (reason === 'disconnect') socket.destroy();
    else if (reason === 'replace') channels.get('slow', { onEvent: () => () => {} });
    else if (reason === 'shutdown') channels.close();
    const end = await Promise.race([closed.promise, delay(35000, null, { ref: false })]);
    assert.notEqual(end, null);
    assert.equal(blockedAt, since);
    assert.equal(response.listenerCount('drain'), baseline - 1);
    if (reason === 'timeout') { assert.ok(end - since >= 29990); assert.equal(destroys, 1); }
    if (reason === 'shutdown' || reason === 'replace') assert.equal(emit, undefined);
    emit?.(payload);
    assert.equal(writes, before);
    console.log({ reason, last, blockedMs: +(end - since).toFixed(2), destroys, lateWrites: writes - before });
  } finally {
    socket.destroy(); channels.close(); server.closeAllConnections(); server.close();
  }
}
for (const reason of ['overflow', 'disconnect', 'replace', 'shutdown', 'timeout']) await check(reason);
console.log('PASS installed replay: bounded live queue, disconnect, runtime replacement, shutdown and actual drain timeout');
