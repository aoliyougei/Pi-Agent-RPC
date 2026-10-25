import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { AgentEventChannels, routeAgentEvents } from "../dist/routes/events.js";

async function setup(t, { replay = [], blocked = true } = {}) {
  const listeners = new Set();
  const runtime = {
    onEvent(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    currentFrames: () => [],
  };
  const channels = new AgentEventChannels(1000);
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
  const response = new Response();
  t.after(() => { response.emit("close"); channels.close(); });
  await routeAgentEvents({ method: "GET", headers: { "last-event-id": "0" } }, response,
    "/internal/v1/api/agent/known/events", "test", { open: async () => runtime }, channels);
  return {
    response,
    channels,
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
  const connectedBytes = Buffer.byteLength('data: {"type":"connected","sessionId":"known","isStreaming":false}\n\n');
  const overhead = Buffer.byteLength('id: 1\ndata: {"type":"test","n":1,"text":""}\n\n');
  emit(event(1, 8 * 1024 * 1024 - connectedBytes - overhead));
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
    const { response, channels, emit } = await setup(t, { replay: [event(1)] });
    if (reason === "shutdown") {
      channels.close();
      assert.equal(response.destroyed, true);
      assert.equal(response.writableEnded, false);
    }
    else response.emit(reason, reason === "error" ? new Error("socket failed") : undefined);
    const count = response.frames.length;
    const destroys = response.destroys;
    response.emit("drain");
    emit(event(2));
    t.mock.timers.tick(60_000);
    assert.equal(response.frames.length, count);
    assert.equal(response.destroys, destroys);
    assert.equal(response.listenerCount("drain"), 0);
    assert.equal(response.listenerCount("error"), 0);
  });
}

test("synchronous write failure closes and releases the writer", async t => {
  const { response, emit } = await setup(t, { blocked: false });
  response.write = () => { throw new Error("write failed"); };
  assert.doesNotThrow(() => emit(event(1)));
  assert.equal(response.destroyed, true);
  assert.equal(response.listenerCount("drain"), 0);
});
