import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { AgentEventChannels, routeAgentEvents } from "../dist/routes/events.js";

async function setup(t, { replay = [], blocked = true, capacity = 1000, frames = [], streamingMessage } = {}) {
  const listeners = new Set();
  const runtime = {
    onEvent(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    currentFrames: () => frames,
    streamingMessage,
  };
  const channels = new AgentEventChannels(capacity);
  const channel = channels.get("known", runtime);
  for (const event of replay) channel.buffer.append(event);
  class Response extends EventEmitter {
    destroyed = false;
    writableEnded = false;
    blocked = blocked;
    frames = [];
    destroys = 0;
    writeHead() {}
    write(text) { this.frames.push(text); return !this.blocked; }
    end() { this.writableEnded = true; this.emit("close"); }
    destroy() { this.destroys++; this.destroyed = true; this.emit("close"); }
  }
  async function connect(id, slow, headers = { "last-event-id": "0" }) {
    const target = new Response();
    target.blocked = slow;
    const source = id === "known" ? runtime : { onEvent: () => () => {} };
    await routeAgentEvents({ method: "GET", headers }, target,
      `/internal/v1/api/agent/${id}/events`, "test", { open: async () => source }, channels);
    return target;
  }
  t.after(() => channels.close());
  const response = await connect("known", blocked, streamingMessage ? {} : undefined);
  return {
    response,
    channels, connect, listenerCount: () => listeners.size,
    emit(event) { for (const listener of listeners) listener(event); },
  };
}
const event = (n, size = 1) => ({ type: "test", n, text: "x".repeat(size) });
const ids = response => response.frames.flatMap(text => [...text.matchAll(/^id: (\d+)/gm)].map(match => match[1]));

test("waits for drain, preserves replay/live order and never repeats the accepted frame", async t => {
  const { response, emit } = await setup(t, { replay: [event(1), event(2)] });
  assert.equal(response.destroyed, false);
  assert.deepEqual(response.frames, [":\n\n"]);
  emit(event(3));
  response.blocked = false;
  response.emit("drain");
  assert.deepEqual(ids(response), ["1", "2", "3"]);
  assert.equal(response.frames.filter(frame => frame === ":\n\n").length, 1);
  assert.equal(response.listenerCount("drain"), 0);
  emit(event(4));
  assert.deepEqual(ids(response), ["1", "2", "3", "4"]);
});

test("repeated backpressure waits again without duplicating queued events", async t => {
  const { response } = await setup(t, { replay: [event(1), event(2)] });
  response.emit("drain"); // connected is accepted but immediately backpressures again
  assert.equal(response.destroyed, false);
  assert.equal(response.frames.length, 2);
  assert.equal(response.listenerCount("drain"), 1);
  response.blocked = false;
  response.emit("drain");
  assert.deepEqual(ids(response), ["1", "2"]);
});

test("bounds pending frames by UTF-8 bytes and disconnects only on overflow", async t => {
  const { response, emit } = await setup(t);
  emit({ type: "test", text: "界".repeat(2_000_000) }); // ~6 MB, not character count
  assert.equal(response.destroyed, false);
  emit(event(2, 3 * 1024 * 1024));
  assert.equal(response.destroyed, true);
  assert.equal(response.destroys, 1);
  assert.equal(response.listenerCount("drain"), 0);
  emit(event(3));
  response.emit("drain");
  assert.equal(response.frames.length, 1);
});

test("allows exactly 8 MiB pending and disconnects on the next byte-bearing frame", async t => {
  const { response, emit } = await setup(t);
  // The connected snapshot is part of initialization, not the live backlog.
  const overhead = Buffer.byteLength('id: 1\ndata: {"type":"test","n":1,"text":""}\n\n');
  emit(event(1, 8 * 1024 * 1024 - overhead));
  assert.equal(response.destroyed, false);
  emit(event(2));
  assert.equal(response.destroyed, true);
});

test("disconnects after 30 seconds without drain and skips blocked heartbeats", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const { response } = await setup(t);
  t.mock.timers.tick(29_999);
  assert.equal(response.destroyed, false);
  t.mock.timers.tick(1);
  assert.equal(response.destroyed, true);
  assert.equal(response.frames.length, 1);
  assert.equal(response.listenerCount("drain"), 0);
});

test("drain cancels its deadline; a later backpressure episode gets a fresh deadline", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const { response, emit } = await setup(t);
  t.mock.timers.tick(20_000);
  response.blocked = false;
  response.emit("drain");
  t.mock.timers.tick(20_000);
  assert.equal(response.destroyed, false);
  response.blocked = true;
  emit(event(1));
  t.mock.timers.tick(29_999);
  assert.equal(response.destroyed, false);
  t.mock.timers.tick(1);
  assert.equal(response.destroyed, true);
});

for (const reason of ["close", "error", "shutdown"]) {
  test(`${reason} releases pending frames, listeners and the drain deadline`, async t => {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    const { response, channels, emit } = await setup(t, { replay: [event(1), event(2)] });
    response.emit('drain'); response.emit('drain');
    assert.deepEqual(ids(response), ['1']);
    emit(event(3));
    if (reason === "shutdown") {
      channels.close();
      assert.equal(response.destroyed, true);
      assert.equal(response.writableEnded, false);
    }
    else response.emit(reason, reason === "error" ? new Error("socket failed") : undefined);
    const count = response.frames.length;
    const destroys = response.destroys;
    response.emit("drain");
    emit(event(4));
    t.mock.timers.tick(60_000);
    assert.equal(response.frames.length, count);
    assert.equal(response.destroys, destroys);
    assert.equal(response.listenerCount("drain"), 0);
    assert.equal(response.listenerCount("error"), 0);
  });
}

test("large replay survives eviction and drains before custom UI and concurrent live events", async t => {
  const replay = [event(1, 5 * 1024 * 1024), event(2, 4 * 1024 * 1024)];
  const { response, emit, connect } = await setup(t, { replay, capacity: 2, frames: [{ method: 'custom' }] });
  assert.equal(response.destroyed, false);
  const fast = await connect('known', false);
  const other = await connect('other', false);
  assert.equal(other.frames.length, 2);
  response.emit('drain'); // connected
  response.emit('drain'); // accepted ID 1
  assert.deepEqual(ids(response), ['1']);
  emit(event(3)); emit(event(4)); emit(event(5));
  assert.deepEqual(ids(fast), ['1','2','3','4','5']);
  assert.deepEqual(ids(other), []);
  assert.equal(other.destroyed, false);
  response.blocked = false;
  response.emit('drain');
  assert.deepEqual(ids(response), ['1','2','3','4','5']);
  assert.equal(response.frames[4], 'data: {"method":"custom"}\n\n');
  assert.equal(response.listenerCount('drain'), 0);
});

test("large initial streaming snapshot is fixed before live changes and not queued as live bytes", async t => {
  const streamingMessage = { text: 'a'.repeat(8 * 1024 * 1024 + 1) };
  const { response, emit } = await setup(t, { streamingMessage, frames: [{ method: 'dialog' }] });
  streamingMessage.text = 'changed';
  emit(event(1));
  assert.equal(response.destroyed, false);
  response.blocked = false;
  response.emit('drain');
  assert.equal(response.frames.length, 5);
  assert.match(response.frames[2], /dialog/);
  assert.equal(JSON.parse(response.frames[3].slice(6)).message.text.length, 8 * 1024 * 1024 + 1);
  assert.deepEqual(ids(response), ['1']);
});

test("only live backlog is charged during blocked replay; overflow disconnects just that writer", async t => {
  const { response, emit, connect } = await setup(t, { replay: [event(1), event(2, 1024)] });
  const fast = await connect('known', false);
  response.emit('drain'); response.emit('drain');
  const overhead = Buffer.byteLength('id: 3\ndata: {"type":"test","n":3,"text":""}\n\n');
  emit(event(3, 8 * 1024 * 1024 - overhead));
  assert.equal(response.destroyed, false);
  emit(event(4));
  assert.equal(response.destroys, 1);
  assert.deepEqual(ids(fast), ['1','2','3','4']);
});

test("runtime replacement cancels a suspended replay and unsubscribes the old runtime", async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const { channels, response, listenerCount } = await setup(t, { replay: [event(1), event(2)] });
  response.emit('drain'); response.emit('drain');
  assert.equal(listenerCount(), 1);
  channels.get('known', { onEvent: () => () => {} });
  assert.equal(listenerCount(), 0);
  response.emit('drain'); t.mock.timers.tick(60_000);
  assert.deepEqual(ids(response), ['1']);
  assert.equal(response.destroys, 1);
  for (const name of ['drain', 'error', 'close']) assert.equal(response.listenerCount(name), 0);
});

test('a disconnect while opening the runtime leaves no replay writer or heartbeat', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const channels = new AgentEventChannels(1);
  t.after(() => channels.close());
  const response = new EventEmitter();
  response.writeHead = () => assert.fail('response already closed');
  const open = async () => {
    response.destroyed = true;
    response.emit('close');
    return { onEvent: () => assert.fail('subscribed after close') };
  };
  await routeAgentEvents({ method: 'GET', headers: {} }, response,
    '/internal/v1/api/agent/known/events', 'test', { open }, channels);
  assert.deepEqual(response.eventNames(), []);
});

test("synchronous write failure closes and releases the writer", async t => {
  const { response, emit } = await setup(t, { blocked: false });
  response.write = () => { throw new Error("write failed"); };
  assert.doesNotThrow(() => emit(event(1)));
  assert.equal(response.destroyed, true);
  assert.equal(response.listenerCount("drain"), 0);
});
