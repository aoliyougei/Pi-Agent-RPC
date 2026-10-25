// Diagnostic only: run inside the fixed release image; does not modify installed code.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

const root = '/usr/local/lib/node_modules/@aoliyougei/pi-web-agent-server/dist';
const { routeAgentEvents, AgentEventChannels } = await import(`${root}/routes/events.js`);
const source = readFileSync(`${root}/routes/events.js`);
const start = performance.now();
const log = (kind, data = {}) => console.log(JSON.stringify({ time: new Date().toISOString(), ms: +(performance.now() - start).toFixed(3), kind, ...data }));
log('image-module', { sha256: createHash('sha256').update(source).digest('hex'), destroysOnFalse: /if \(!response.write\(text\)\)/.test(source.toString()) });
const path = '/internal/v1/api/agent/diagnostic/events';
function fixture(count, size) {
  const runtime = { onEvent: () => () => {}, currentFrames: () => [] };
  const channels = new AgentEventChannels(256);
  const channel = channels.get('diagnostic', runtime);
  for (let i = 0; i < 8877; i++) channel.buffer.append({ type: 'diagnostic', text: '' });
  for (let i = 0; i < count; i++) channel.buffer.append({ type: 'diagnostic', text: 'x'.repeat(size) });
  return { runtime, channels, channel };
}
function instrument(response, name) {
  const originalWrite = response.write.bind(response);
  const originalDestroy = response.destroy.bind(response);
  response.write = (text, ...args) => {
    const before = response.writableLength;
    const result = originalWrite(text, ...args);
    log('write', { name, cursor: /^id: (\d+)/m.exec(text)?.[1] ?? null, bytes: Buffer.byteLength(text), result, before, writableLength: response.writableLength, highWaterMark: response.writableHighWaterMark });
    return result;
  };
  response.destroy = (...args) => {
    log('destroy', { name, writableLength: response.writableLength, highWaterMark: response.writableHighWaterMark });
    return originalDestroy(...args);
  };
  response.on('close', () => log('server-close', { name, writableFinished: response.writableFinished }));
  response.on('drain', () => log('drain', { name, writableLength: response.writableLength }));
}

// Unit layer: exercise the installed route and its private writer through a controlled response.
for (const backpressure of [false, true]) {
  const f = fixture(1, 1024);
  class Response extends EventEmitter {
    destroyed = false; writableEnded = false; writableLength = 0; writableHighWaterMark = 65536; calls = 0;
    writeHead() {}
    write(text) { this.calls++; this.writableLength += Buffer.byteLength(text); return !(backpressure && text.startsWith('id:')); }
    destroy() { this.destroyed = true; this.emit('close'); }
    end() { this.writableEnded = true; this.emit('close'); }
  }
  const response = new Response();
  instrument(response, `unit-${backpressure ? 'false' : 'true'}`);
  await routeAgentEvents({ method: 'GET', headers: { 'last-event-id': '8877' } }, response, path, 'diagnostic', { open: async () => f.runtime }, f.channels);
  assert.equal(response.destroyed, backpressure);
  assert.equal(response.calls, 3);
  f.channels.close();
  log('unit-result', { backpressure, destroyed: response.destroyed });
}

async function httpCase(name, { count = 1, size = 128, cursor = '8877', delayed = false } = {}) {
  const f = fixture(count, size);
  const server = createServer((request, response) => {
    instrument(response, name);
    if (delayed) {
      const frames = [];
      f.runtime.currentFrames = () => frames;
      // Deliver a large real-time event after the client has received HTTP headers.
      setTimeout(() => {
        log('live-send', { name });
        for (const listener of listeners) listener({ type: 'diagnostic', text: 'x'.repeat(size) });
      }, 100);
    }
    routeAgentEvents(request, response, path, 'diagnostic', { open: async () => f.runtime }, f.channels).catch(error => { log('server-error', { name, message: error.message }); response.destroy(); });
  });
  const listeners = new Set();
  if (delayed) {
    // Recreate the channel so the installed projection/broadcast path uses this event source.
    f.channels.close();
    f.runtime.onEvent = listener => { listeners.add(listener); return () => listeners.delete(listener); };
  }
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 500);
  let bytes = 0, status, failure, lastCursor;
  const decoder = new TextDecoder();
  let text = '';
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { headers: delayed ? {} : { 'last-event-id': cursor }, signal: controller.signal });
    status = response.status;
    log('client-headers', { name, status });
    for await (const chunk of response.body) {
      bytes += chunk.length;
      text += decoder.decode(chunk, { stream: true });
      lastCursor = [...text.matchAll(/^id: (\d+)$/gm)].at(-1)?.[1];
      log('client-chunk', { name, bytes: chunk.length, total: bytes, lastCursor });
    }
  } catch (error) {
    failure = { message: error.message, code: error.cause?.code, cause: error.cause?.message, aborted: controller.signal.aborted };
    log('client-error', { name, ...failure });
  } finally {
    clearTimeout(timeout);
    f.channels.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
  const result = { name, status, bytes, lastCursor, failure };
  log('http-result', result);
  return result;
}
const small = await httpCase('small-replay');
assert.equal(small.status, 200);
assert.equal(small.lastCursor, '8878');
assert.equal(small.failure?.aborted, true);
const large = await httpCase('large-replay', { size: 128 * 1024 });
assert.equal(large.failure?.code, 'UND_ERR_SOCKET');
const burst = await httpCase('burst-replay', { count: 100, size: 1024 });
assert.equal(burst.failure?.code, 'UND_ERR_SOCKET');
const live = await httpCase('large-live', { size: 128 * 1024, delayed: true });
assert.equal(live.status, 200);
assert.equal(live.failure?.message, 'terminated');
assert.equal(live.failure?.code, 'UND_ERR_SOCKET');
const expired = await httpCase('expired-cursor', { cursor: '1' });
assert.equal(expired.status, 409);
assert.equal(expired.failure, undefined);
log('diagnostic-passed', { note: 'Assertions confirm release behavior, not correctness or production causation. Cursors and payloads are synthetic.' });
