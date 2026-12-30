import { posix, win32 } from "node:path";
import type { ActivityPriority } from "./session-activity-priority.js";
import { setImmediate, setTimeout } from "node:timers/promises";
import type {
  AgentErrorCode, FileActivityByPath, FileOperationCounts, SessionActivityAnalytics,
  SessionActivitySource, ToolActivityByName,
} from "@aoliyougei/pi-agent-contract";
import { parseSavedSshEnvironment } from "./middleware/ssh-remote-status/ssh-environment.js";

export const MiB = 1024 * 1024;
export const maxEntries = 250_000;
export class ActivityError extends Error {
  constructor(readonly status: number, readonly code: AgentErrorCode, message: string) { super(message); }
}
export function limit(): never {
  throw new ActivityError(422, "analytics_limit_exceeded", "Session exceeds analytics limits");
}
export function unavailable(): never {
  throw new ActivityError(422, "analytics_unavailable", "Cannot analyze session history");
}

// Conservative allocation accounting, not a hard V8 heap limit. Include scratch space for decoding a line.
export class ActivityBudget {
  readonly end = performance.now() + 5000;
  private slice = performance.now();
  private sliceMs = 2;
  private runtimeFinalization = false;
  private bytes = 12 * MiB;
  private strings = 0;
  constructor(private readonly signal: AbortSignal, private readonly ready: () => boolean = () => true,
    private readonly busy: () => boolean = () => false, private readonly detachedStrings = false,
    private readonly priority?: ActivityPriority) {}
  charge(bytes: number) {
    this.bytes += bytes;
    if (this.bytes > 64 * MiB) limit();
  }
  keep(s: string): string {
    if (s.length > 16 * MiB) limit();
    this.accountString(s.length, Buffer.byteLength(s));
    // Do not pin an entire JSONL line (including tool output) through a V8 sliced string.
    return this.detachedStrings || s.length < 13 ? s : Buffer.from(s, "utf16le").toString("utf16le");
  }
  accountString(units: number, bytes: number) {
    this.strings += bytes;
    if (this.strings > 16 * MiB) limit();
    this.charge(24 + units * 2);
  }
  check() {
    this.signal.throwIfAborted();
    if (!this.ready()) throw new ActivityError(503, "agent_unavailable", "Agent unavailable");
    if (performance.now() >= this.end) throw new ActivityError(503, "analytics_timeout", "Session analytics timed out");
  }
  beginRuntimeFinalization() {
    // Once IPC pulls stop, the worker must yield on its own during correlation and ranking.
    this.runtimeFinalization = true;
  }
  due() { return performance.now() - this.slice >= this.sliceMs; }
  async yield() {
    // Leave headroom for streaming callbacks while a prompt/tool is running.
    const busy = this.busy();
    // Give interactive callbacks a short head start without throttling the whole scan on long prompts.
    const interactive = busy && this.end - performance.now() > 4950;
    this.sliceMs = interactive || this.runtimeFinalization ? 0.5 : 2;
    if (busy) await setTimeout(interactive ? 6 : 3, undefined, { signal: this.signal });
    else await setImmediate();
    if (this.priority) {
      for (let delay = this.priority.delay(); delay; delay = this.priority.delay()) await setTimeout(delay);
    }
    this.check();
    this.slice = performance.now();
  }
}

type Workspace = { workspaceKind: "local" | "ssh"; workspaceId: string; cwd: string; windows: boolean };
type Operation = "reads" | "edits" | "writes";
type Call = {
  id?: string; tool: ToolActivityByName; operation?: Operation; file?: FileActivityByPath;
  previous?: Call; result?: "success" | "errorResults" | "ambiguous";
};
type Result = { id: string; name: string | null; error?: boolean };
type Node = { workspace?: Workspace; child?: Node; sibling?: Node; start: number; end: number; result?: Result };
export function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
export function valid(value: unknown): value is string {
  return typeof value === "string" && !!value.trim() && !/[\x00-\x1f]/.test(value);
}
export function workspaceState(entry: unknown) {
  const { environment: ssh, warning } = parseSavedSshEnvironment([entry]);
  if (warning) return undefined;
  if (!ssh) return null;
  return { key: JSON.stringify([ssh.target, ssh.port ?? 22, ssh.configFile, ssh.remotePlatform, ssh.remoteCwd]),
    cwd: ssh.remoteCwd, windows: ssh.remotePlatform === "windows" };
}
function operations(): FileOperationCounts { return { attempts: 0, success: 0, errors: 0, unresolved: 0 }; }
function attempts(f: FileActivityByPath) { return f.reads.attempts + f.edits.attempts + f.writes.attempts; }
function compare(a: string | null, b: string | null) { return a === b ? 0 : b === null || (a !== null && a < b) ? -1 : 1; }

// Keep only the ordered first 100; never synchronously sort an entire high-cardinality history.
async function rank<T>(items: Iterable<T>, order: (a: T, b: T) => number, budget: ActivityBudget) {
  const top: T[] = [];
  for (const item of items) {
    if (budget.due()) await budget.yield();
    let lo = 0, hi = top.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (order(item, top[mid]) < 0) hi = mid;
      else lo = mid + 1;
    }
    if (lo < 100) top.splice(lo, 0, item);
    if (top.length > 100) top.pop();
  }
  return top;
}

export class SessionActivity {
  private roots: Node = { start: 0, end: 0 };
  private nodes = new Map<string, Node>();
  private calls: Call[] = [];
  private names = new Map<string | null, ToolActivityByName>();
  private paths = new Map<string, FileActivityByPath>();
  private workspaces = new Map<string, Workspace>();
  private results = 0;
  private entries = 0;
  private readonly data: SessionActivityAnalytics;

  constructor(sessionId: string, source: SessionActivitySource, cwd: string, private readonly budget: ActivityBudget,
    snapshotAt: string, private readonly pending?: ReadonlySet<string>) {
    this.data = {
      sessionId, scope: "session_file_all_entries", source, snapshotAt, complete: true,
      tools: { total: 0, success: 0, errorResults: 0, unresolved: 0, byName: [], byNameTruncated: false },
      files: { uniqueFiles: 0, uniqueSuccessfulFiles: 0, reads: operations(), edits: operations(), writes: operations(),
        byPath: [], byPathTruncated: false, unattributedOperations: 0 },
      diagnostics: { malformedCalls: 0, duplicateResults: 0, orphanResults: 0, ambiguousCalls: 0, skippedEntries: 0 },
    };
    if (valid(cwd) && posix.isAbsolute(cwd)) {
      this.roots.workspace = { workspaceKind: "local", workspaceId: "local-1", cwd: budget.keep(cwd), windows: false };
      this.workspaces.set("local", this.roots.workspace);
    }
  }

  skip(tail = false) {
    this.data.complete = false;
    if (!tail || !this.data.incompleteReason) this.data.incompleteReason = tail ? "incomplete_tail" : "malformed_entries";
    this.data.diagnostics.skippedEntries++;
  }

  private environment(key: string, cwd: string, windows: boolean, units = key.length, bytes = Buffer.byteLength(key)) {
    let ws = this.workspaces.get(key);
    if (!ws) {
      if (this.workspaces.size >= 256) limit();
      ws = { workspaceKind: "ssh", workspaceId: `ssh-${this.workspaces.size + (this.roots.workspace ? 0 : 1)}`,
        cwd: this.budget.keep(cwd), windows };
      this.budget.accountString(units, bytes);
      this.workspaces.set(key, ws);
    }
    return ws;
  }

  private file(ws: Workspace | undefined, raw: unknown) {
    if (!ws || !valid(raw) || /^~([\\/]|$)|^[a-z]+:\/\//i.test(raw)) return;
    if (raw.length > 256 * 1024) limit();
    // Reject drive-relative and root-relative Windows names: never consult process cwd or drive state.
    if (ws.windows && /^[a-z]:($|[^\\/])|^[\\/](?![\\/])/i.test(raw)) return;
    if (!ws.windows && /^[a-z]:[\\/]|^\\\\/i.test(raw)) return;
    const path = (ws.windows ? win32 : posix).resolve(ws.cwd, raw);
    const key = ws.workspaceId + "\0" + path;
    let file = this.paths.get(key);
    if (!file) {
      if (this.paths.size >= 20_000) limit();
      this.budget.charge(400 + key.length * 2);
      file = { workspaceKind: ws.workspaceKind, workspaceId: ws.workspaceId, path: this.budget.keep(path),
        reads: operations(), edits: operations(), writes: operations() };
      this.paths.set(key, file);
    }
    return file;
  }

  private call(node: Node, rawId: unknown, rawName: unknown, path: unknown, badArgs: boolean) {
    if (this.calls.length >= 100_000) limit();
    this.budget.charge(176);
    const name = valid(rawName) ? rawName : null;
    if (name && name.length > 256 * 1024) limit();
    let tool = this.names.get(name);
    if (!tool) {
      if (this.names.size >= 2048) limit();
      tool = { name: name === null ? null : this.budget.keep(name), calls: 0, success: 0, errorResults: 0, unresolved: 0 };
      this.names.set(tool.name, tool);
    }
    const id = valid(rawId) ? this.budget.keep(rawId) : undefined;
    if (!name || !id || badArgs) this.data.diagnostics.malformedCalls++;
    const call: Call = { id, tool, operation: undefined, file: undefined, previous: undefined, result: undefined };
    const op = name === "read" ? "reads" : name === "edit" ? "edits" : name === "write" ? "writes" : undefined;
    if (op) {
      call.operation = op;
      if (!badArgs) call.file = this.file(node.workspace, path);
      if (!call.file) this.data.files.unattributedOperations++;
    }
    node.end = this.calls.push(call);
  }

  // SDK entries are append-only; a parent must precede its children. Never attach a broken chain to another branch.
  private linked = false;
  private current?: Node;
  private start(id: string, parentId: unknown) {
    if (this.nodes.has(id)) unavailable();
    const parent = parentId === null ? this.roots : valid(parentId) ? this.nodes.get(parentId) : undefined;
    this.linked = !!parent;
    if (!parent) this.skip();
    const link = parent ?? this.roots;
    this.budget.charge(152);
    // Calls in each entry are contiguous. Share the flat array instead of allocating a list per assistant.
    const node: Node = { workspace: parent?.workspace, sibling: link.child, child: undefined,
      start: this.calls.length, end: this.calls.length, result: undefined };
    link.child = node;
    this.nodes.set(this.budget.keep(id), node);
    return node;
  }

  add(entry: unknown): void | Promise<void> {
    if (++this.entries > maxEntries) limit();
    if (!record(entry) || !valid(entry.type) || !valid(entry.id)) return this.skip();
    if (entry.type === "session") unavailable();
    const node = this.start(entry.id, entry.parentId);
    const linked = this.linked;
    if (entry.type === "custom" && (entry.customType === "pi-ssh-remote-state" || entry.customType === "pi-ssh-local-state")) {
      const state = workspaceState(entry);
      node.workspace = state === null ? this.roots.workspace : state && this.environment(state.key, state.cwd, state.windows);
    }
    if (entry.type !== "message") return;
    const m = entry.message;
    if (!record(m) || !valid(m.role)) { if (linked) this.skip(); return; }
    if (m.role === "assistant") {
      if (!Array.isArray(m.content)) { if (linked) this.skip(); return; }
      if (m.content.length > 1) return this.blocks(node, m.content, linked);
      if (m.content.length && !this.block(node, m.content[0]) && linked) this.skip();
    } else if (m.role === "toolResult") {
      this.result(node, m.toolCallId, m.toolName, m.isError);
    }
  }

  private result(node: Node, id: unknown, name: unknown, error: unknown) {
    if (++this.results > 150_000) limit();
    if (!valid(id)) { this.data.diagnostics.orphanResults++; return; }
    this.budget.charge(64);
    node.result = { id: this.budget.keep(id), name: valid(name) ? this.budget.keep(name) : null,
      error: typeof error === "boolean" ? error : undefined };
  }

  // Runtime batches may split an assistant entry. Continuations extend its existing
  // call interval; they are not new entries and must not change the branch.
  projectedStart(id: unknown, parentId: unknown) {
    if (++this.entries > maxEntries) limit();
    this.current = undefined;
    if (!valid(id)) return this.skip();
    this.current = this.start(id, parentId);
  }

  projectedMalformed() {
    if (this.current && this.linked) this.skip();
  }

  projectedCall(id: unknown, name: unknown, path: unknown, badArgs: boolean) {
    if (!this.current) unavailable();
    this.call(this.current, id, name, path, badArgs);
  }

  projectedResult(id: unknown, name: unknown, error: unknown) {
    if (!this.current) unavailable();
    this.result(this.current, id, name, error);
  }

  projectedWorkspace(ref: number, cwd: string, windows: boolean, units: number, bytes: number) {
    if (!this.current) unavailable();
    this.current.workspace = ref < 0 ? undefined : ref === 0 ? this.roots.workspace
      : this.environment(String(ref), cwd, windows, units, bytes);
  }

  private block(node: Node, block: unknown) {
    if (!record(block) || !valid(block.type)) return false;
    if (block.type === "toolCall") {
      const args = block.argumentsError === undefined && record(block.arguments) ? block.arguments : undefined;
      const path = block.name === "read" || block.name === "edit" || block.name === "write" ? args?.path : undefined;
      this.call(node, block.id, block.name, path, !args);
    }
    return true;
  }

  private async blocks(node: Node, blocks: unknown[], linked: boolean) {
    let malformed = false;
    for (const block of blocks) {
      if (this.budget.due()) await this.budget.yield();
      if (!this.block(node, block)) malformed = true;
    }
    if (malformed && linked) this.skip();
  }

  private match(active: Map<string, Call>, r: Result) {
    const diagnostics = this.data.diagnostics;
    const c = active.get(r.id);
    if (!c) diagnostics.orphanResults++;
    else {
      const status = !c.previous && r.name !== null && c.tool.name === r.name && typeof r.error === "boolean"
        ? r.error ? "errorResults" : "success" : "ambiguous";
      if (c.result) diagnostics.duplicateResults++;
      c.result = c.result && c.result !== status ? "ambiguous" : status;
    }
  }

  // DFS enter/leave restores the previous call for each ID. Siblings never see each other's results.
  private async correlate() {
    const active = new Map<string, Call>();
    const stack: Node[] = [];
    let node = this.roots.child;
    while (node || stack.length) {
      if (this.budget.due()) await this.budget.yield();
      if (!node) {
        const done = stack.pop()!;
        for (let i = done.end - 1; i >= done.start; i--) {
          if (this.budget.due()) await this.budget.yield();
          const c = this.calls[i];
          if (c.id) {
            if (c.previous) {
              if (c.result === "ambiguous") c.previous.result = "ambiguous";
              active.set(c.id, c.previous);
            } else active.delete(c.id);
          }
        }
        node = done.sibling;
        continue;
      }
      for (let i = node.start; i < node.end; i++) {
        const c = this.calls[i];
        if (this.budget.due()) await this.budget.yield();
        if (c.id) {
          c.previous = active.get(c.id);
          active.set(c.id, c);
        }
      }
      if (node.result) this.match(active, node.result);
      stack.push(node);
      node = node.child;
    }
  }

  async finish() {
    this.budget.check();
    if (!this.nodes.size && !this.data.complete) unavailable();
    this.nodes.clear();
    await this.correlate();
    this.roots.child = undefined;
    const { tools, files, diagnostics } = this.data;
    const waiting = new Map<string, Call | null>();
    for (const c of this.calls) {
      if (this.budget.due()) await this.budget.yield();
      if (c.id && this.pending?.has(c.id)) waiting.set(c.id, waiting.has(c.id) ? null : c);
      if (c.result === "ambiguous") diagnostics.ambiguousCalls++;
      const status = !c.result || c.result === "ambiguous" ? "unresolved" : c.result;
      tools.total++;
      tools[status]++;
      c.tool.calls++;
      c.tool[status]++;
      if (c.operation) {
        const key = status === "errorResults" ? "errors" : status;
        const all = files[c.operation];
        all.attempts++;
        all[key]++;
        if (c.file) {
          const group = c.file[c.operation];
          group.attempts++;
          group[key]++;
        }
      }
    }
    if (this.pending) {
      tools.pending = 0;
      for (const c of waiting.values()) {
        if (this.budget.due()) await this.budget.yield();
        if (c && !c.result) tools.pending++;
      }
    }
    for (const f of this.paths.values()) {
      if (this.budget.due()) await this.budget.yield();
      if (f.reads.success || f.edits.success || f.writes.success) files.uniqueSuccessfulFiles++;
    }
    files.uniqueFiles = this.paths.size;
    tools.byName = await rank(this.names.values(), (a, b) => b.calls - a.calls || compare(a.name, b.name), this.budget);
    files.byPath = await rank(this.paths.values(), (a, b) => attempts(b) - attempts(a) || compare(a.workspaceId, b.workspaceId) || compare(a.path, b.path), this.budget);
    tools.byNameTruncated = tools.byName.length < this.names.size;
    files.byPathTruncated = files.byPath.length < this.paths.size;
    if (tools.byNameTruncated) tools.otherCalls = tools.total - tools.byName.reduce((n, t) => n + t.calls, 0);
    this.budget.check();
    return this.data;
  }
}

export function serializeActivity(data: SessionActivityAnalytics): string {
  const { tools, files } = data;
  const max = 256 * 1024;
  // Measure each row once, not the full response on every eviction.
  const size = (row: ToolActivityByName | FileActivityByPath) => Buffer.byteLength(JSON.stringify(row)) + 1;
  const names = tools.byName, paths = files.byPath;
  tools.byName = [];
  files.byPath = [];
  let bytes = Buffer.byteLength(JSON.stringify(data));
  const sizes = [...names, ...paths].map(size);
  bytes += sizes.reduce((n, s) => n + s, 0);
  while (bytes > max - 32 && paths.length) {
    paths.pop();
    files.byPathTruncated = true;
    bytes -= sizes.pop()!;
  }
  while (bytes > max - 32 && names.length) {
    tools.otherCalls = (tools.otherCalls ?? 0) + names.pop()!.calls;
    tools.byNameTruncated = true;
    bytes -= sizes.pop()!;
  }
  tools.byName = names;
  files.byPath = paths;
  const json = JSON.stringify(data);
  if (Buffer.byteLength(json) > max) limit();
  return json;
}
