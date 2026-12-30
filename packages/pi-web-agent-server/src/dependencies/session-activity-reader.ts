import { constants, type BigIntStats } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { scan } from "./session-activity-scan.js";
import { batches, WideRecord } from "./session-activity-transfer.js";
import { getRpcSession, getRunningRpcSessionIds } from "../runtime/session-runtime.js";
import { readSessionHeader } from "./session-reader.js";
import { currentSessionCwd, projectSessionsDirectory, regularSessionPath, sessionIdConflict } from "./session-scope.js";
import { ActivityBudget, ActivityError, limit, maxEntries, MiB, serializeActivity, SessionActivity } from "./session-activity.js";

function changed(): never {
  throw new ActivityError(409, "analytics_session_changed", "Session changed during analysis");
}
function busy(): never {
  throw new ActivityError(429, "analytics_busy", "Session analytics is busy");
}
function runtimeFor(id: string) {
  const runtime = getRpcSession(id);
  return runtime?.isAlive() ? runtime : undefined;
}
function stamp(s: BigIntStats) { return `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`; }

async function analyzeFile(id: string, path: string, expected: string, signal: AbortSignal, ready: () => boolean, deadline: number) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stats = await handle.stat({ bigint: true });
    if (!stats.isFile() || stamp(stats) !== expected) changed();
    if (stats.size > 128 * MiB) limit();
    const header = readSessionHeader(path);
    if (header?.id !== id) changed();
    const selected = currentSessionCwd();
    if (selected && dirname(path) === join(selected, ".pi", "sessions")) {
      if (!projectSessionsDirectory(selected) || await realpath(header.cwd) !== selected) changed();
    }
    const json = await scan({ fd: handle.fd, size: Number(stats.size), id, cwd: header.cwd,
      snapshotAt: new Date().toISOString() }, signal, ready, deadline);
    // Metadata cannot prove an append left the prefix untouched. Reject changes rather than mix snapshots.
    if (stamp(await handle.stat({ bigint: true })) !== expected || stamp(await lstat(path, { bigint: true })) !== expected
      || runtimeFor(id)) changed();
    return json;
  } finally { await handle.close(); }
}

type Runtime = NonNullable<ReturnType<typeof runtimeFor>>;
async function analyzeRuntime(id: string, runtime: Runtime, budget: ActivityBudget, signal: AbortSignal, ready: () => boolean) {
  const manager = runtime.inner.sessionManager;
  if (manager.getSessionId() !== id) throw sessionIdConflict();
  if (manager.getEntryCount() > maxEntries) limit();
  const snapshotAt = new Date().toISOString();
  const entries = manager.getEntries();
  if (entries.length > maxEntries) limit();
  budget.charge(entries.length * 8);
  // The SDK replaces its pending Set on each execution boundary.
  const pending = runtime.inner.agent.state.pendingToolCalls;
  const cwd = manager.getHeader()?.cwd ?? "";
  let json: string | undefined;
  if (entries.length >= 1024 && cwd.length <= 4096) {
    try {
      json = await scan({ id, cwd, snapshotAt, runtime: true, count: entries.length, pending: !!pending },
        signal, ready, budget.end, batches(entries, pending, budget));
    } catch (error) {
      if (!(error instanceof WideRecord)) throw error;
      budget.check();
    }
  }
  if (json === undefined) {
    const activity = new SessionActivity(id, "runtime", cwd, budget, snapshotAt, pending);
    for (const entry of entries) {
      if (budget.due()) await budget.yield();
      const added = activity.add(entry);
      if (added) await added;
    }
    json = serializeActivity(await activity.finish());
  }
  if (runtimeFor(id) !== runtime || runtime.inner.sessionManager !== manager || manager.getSessionId() !== id) changed();
  return json;
}

type Task = {
  key: string; runtime?: Runtime; pending?: ReadonlySet<string>;
  controller: AbortController; waiters: Set<(error: unknown, json?: string) => void>;
};
let current: Task | undefined;

// Only in-flight work is shared. Router checks token, cwd, path and live identity for every caller.
export async function readSessionActivity(id: string, file: string | null, signal: AbortSignal, ready: () => boolean) {
  const runtime = runtimeFor(id);
  const pending = runtime?.inner.agent.state.pendingToolCalls;
  let version: string;
  if (runtime) {
    const manager = runtime.inner.sessionManager;
    version = `${manager.getEntryCount()}:${manager.getLeafId()}`;
  } else {
    if (!file) throw new ActivityError(404, "session_not_found", "Session not found");
    if (!regularSessionPath(file, dirname(file))) changed();
    const stat = await lstat(file, { bigint: true });
    if (!stat.isFile() || runtimeFor(id)) changed();
    version = stamp(stat);
  }
  signal.throwIfAborted();
  if (!ready()) throw new ActivityError(503, "agent_unavailable", "Agent unavailable");
  const key = JSON.stringify([currentSessionCwd(), id, file, version]);
  if (!current) {
    const controller = new AbortController();
    const budget = new ActivityBudget(controller.signal, ready, () => getRunningRpcSessionIds().length > 0);
    const task: Task = { key, runtime, pending, controller, waiters: new Set() };
    current = task;
    const finish = (error: unknown, json?: string) => {
      current = undefined;
      for (const notify of task.waiters) notify(error, json);
      task.waiters.clear();
    };
    void (runtime ? analyzeRuntime(id, runtime, budget, controller.signal, ready) : analyzeFile(id, file!, version, controller.signal, ready, budget.end))
      .then(json => { budget.check(); finish(null, json); }).catch(finish);
  }
  const task = current;
  if (task.key !== key || task.runtime !== runtime || task.pending !== pending || task.controller.signal.aborted || task.waiters.size >= 8) busy();
  return new Promise<string>((resolve, reject) => {
    const leave = () => {
      task.waiters.delete(notify);
      if (!task.waiters.size) task.controller.abort();
      reject(signal.reason);
    };
    const notify = (error: unknown, json?: string) => {
      signal.removeEventListener("abort", leave);
      if (json === undefined) reject(error);
      else resolve(json);
    };
    task.waiters.add(notify);
    signal.addEventListener("abort", leave, { once: true });
  });
}
