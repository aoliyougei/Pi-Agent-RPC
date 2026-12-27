import type { IncomingMessage, ServerResponse } from "node:http";
import { agentError, type AgentStreamEvent } from "@aoliyougei/pi-agent-contract";
import type { AgentRouteAdapter, AgentRouteRuntime } from "./agent.js";
import { toClientAgentEvent } from "../dependencies/agent-event-wire.js";
import { EventBuffer } from "../runtime/event-buffer.js";

const HEARTBEAT_MS = 30_000;

type EventRuntime = AgentRouteRuntime & {
  isStreaming?: boolean;
  onEvent(listener: (event: unknown) => void): () => void;
  currentFrames?(): unknown[];
  streamingMessage?: unknown;
};

type Writer = {
  send(event: AgentStreamEvent): void;
  start(frames: (AgentStreamEvent | string)[]): void;
  heartbeat(): void;
  close(): void;
};

class EventChannel {
  readonly buffer: EventBuffer;
  private readonly writers = new Set<Writer>();
  private readonly unsubscribe: () => void;

  constructor(readonly runtime: EventRuntime, capacity: number) {
    this.buffer = new EventBuffer(capacity);
    const initial = new Map<string, number>();
    for (const frame of runtime.currentFrames?.() ?? []) {
      const key = JSON.stringify(frame);
      initial.set(key, (initial.get(key) ?? 0) + 1);
    }
    this.unsubscribe = runtime.onEvent((payload) => {
      if (!payload || typeof payload !== "object") return;
      const projected = toClientAgentEvent(payload as { type: string; [key: string]: unknown });
      if (!projected) return;
      const key = JSON.stringify(projected);
      const remaining = initial.get(key) ?? 0;
      if (remaining > 0) {
        if (remaining === 1) initial.delete(key);
        else initial.set(key, remaining - 1);
        return;
      }
      const event = this.buffer.append(projected);
      for (const writer of this.writers) writer.send(event);
    });
  }

  add(writer: Writer): () => void {
    this.writers.add(writer);
    return () => this.writers.delete(writer);
  }

  close(): void {
    this.unsubscribe();
    for (const writer of this.writers) writer.close();
    this.writers.clear();
  }
}

export class AgentEventChannels {
  private readonly channels = new Map<string, EventChannel>();

  constructor(private readonly capacity: number) {}

  get(id: string, runtime: EventRuntime): EventChannel {
    const existing = this.channels.get(id);
    if (existing?.runtime === runtime) return existing;
    existing?.close();
    const channel = new EventChannel(runtime, this.capacity);
    this.channels.set(id, channel);
    return channel;
  }

  close(): void {
    for (const channel of this.channels.values()) channel.close();
    this.channels.clear();
  }
}

function eventFrame(event: AgentStreamEvent): string {
  return `id: ${event.id}\ndata: ${event.data}\n\n`;
}

function writer(response: ServerResponse): Writer {
  const maxPendingBytes = 8 * 1024 * 1024;
  const drainTimeoutMs = 30_000;
  let closed = false;
  let blocked = false;
  // Keep references to the retained window, not a second queue of serialized history.
  let initial: (AgentStreamEvent | string)[] = [];
  let pending: string[] = [];
  let pendingBytes = 0;
  let deadline: ReturnType<typeof setTimeout> | undefined;

  const clearDeadline = () => {
    if (deadline) clearTimeout(deadline);
    deadline = undefined;
  };
  const dispose = () => {
    closed = true;
    initial = [];
    pending = [];
    pendingBytes = 0;
    clearDeadline();
    response.off("drain", drain);
    response.off("error", fail);
    response.off("close", dispose);
  };
  const fail = () => {
    if (closed) return;
    dispose();
    response.destroy();
  };
  const write = (text: string) => {
    if (closed || response.destroyed || response.writableEnded) return;
    if (blocked) {
      const bytes = Buffer.byteLength(text);
      if (pendingBytes + bytes > maxPendingBytes) {
        fail();
        return;
      }
      pending.push(text);
      pendingBytes += bytes;
      return;
    }
    try {
      // false means this frame was accepted; only subsequent frames must wait.
      if (!response.write(text)) {
        blocked = true;
        response.once("drain", drain);
        deadline = setTimeout(fail, drainTimeoutMs);
        deadline.unref();
      }
    } catch {
      fail();
    }
  };
  function drain() {
    clearDeadline();
    blocked = false;
    while (!closed && !blocked && initial.length) {
      const frame = initial.pop()!;
      write(typeof frame === "string" ? frame : eventFrame(frame));
    }
    if (blocked || closed) return;
    let consumed = 0;
    while (!closed && !blocked && consumed < pending.length) {
      const text = pending[consumed];
      pending[consumed++] = "";
      pendingBytes -= Buffer.byteLength(text);
      write(text);
    }
    pending = pending.slice(consumed);
  }
  response.once("close", dispose);
  response.once("error", fail);
  return {
    send: (event) => write(eventFrame(event)),
    start(frames) {
      initial = frames.reverse();
      drain();
    },
    heartbeat: () => { if (!blocked) write(":\n\n"); },
    close() {
      if (closed) return;
      const incomplete = blocked;
      dispose();
      if (incomplete) response.destroy();
      else if (!response.destroyed && !response.writableEnded) response.end();
    },
  };
}

export async function routeAgentEvents(
  request: IncomingMessage,
  response: ServerResponse,
  path: string,
  requestId: string,
  agent: AgentRouteAdapter,
  channels: AgentEventChannels,
): Promise<boolean> {
  const match = /^\/internal\/v1\/api\/agent\/([^/]+)\/events$/.exec(path);
  if (request.method !== "GET" || !match) return false;
  let id: string;
  try { id = decodeURIComponent(match[1]); } catch { id = ""; }
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(id)) {
    response.writeHead(400, { "content-type": "application/json; charset=utf-8" });
    response.end(JSON.stringify(agentError("invalid_request", "Invalid session id", requestId)));
    return true;
  }

  const runtime = await agent.open(id) as EventRuntime | null;
  if (response.destroyed || response.closed || response.writableEnded) return true;
  if (!runtime || typeof runtime.onEvent !== "function") {
    response.writeHead(404, { "content-type": "application/json; charset=utf-8" });
    response.end(JSON.stringify(agentError("session_not_found", "Session not found", requestId)));
    return true;
  }
  const channel = channels.get(id, runtime);
  const cursor = request.headers["last-event-id"]?.toString();
  const replay = channel.buffer.replayAfter(cursor);
  if (replay.resyncRequired) {
    response.writeHead(409, { "content-type": "application/json; charset=utf-8" });
    response.end(JSON.stringify(agentError("resync_required", "Event cursor is no longer available", requestId)));
    return true;
  }

  // Capture mutable snapshots at the same boundary as the replay, before any asynchronous drain.
  const data = (payload: unknown) => `data: ${JSON.stringify(payload)}\n\n`;
  const initial: (AgentStreamEvent | string)[] = [
    ":\n\n",
    data({ type: "connected", sessionId: id, isStreaming: runtime.isStreaming ?? false }),
    ...replay.events,
  ];
  for (const frame of runtime.currentFrames?.() ?? []) {
    if (cursor === undefined || (frame && typeof frame === "object" && "method" in frame && frame.method === "custom")) {
      initial.push(data(frame));
    }
  }
  const message = cursor === undefined ? runtime.streamingMessage : undefined;
  if (message != null) initial.push(data({ type: "message_start", message }));
  response.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });
  const streamWriter = writer(response);
  const remove = channel.add(streamWriter);
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  const cleanup = () => {
    if (heartbeat) clearInterval(heartbeat);
    streamWriter.close();
    remove();
  };
  response.once("close", cleanup);

  streamWriter.start(initial);
  if (!response.destroyed) heartbeat = setInterval(() => streamWriter.heartbeat(), HEARTBEAT_MS);
  return true;
}
