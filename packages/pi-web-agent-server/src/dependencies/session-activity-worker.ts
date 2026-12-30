import { readSync } from "node:fs";
import { ActivityPriority } from "./session-activity-priority.js";
import { parentPort } from "node:worker_threads";
import { consumeBatch, type Batch, type RuntimeInput } from "./session-activity-transfer.js";
import { ActivityBudget, ActivityError, limit, maxEntries, MiB, serializeActivity, SessionActivity, unavailable } from "./session-activity.js";

// Only the parent opens/closes the checked, read-only fd. Never send entries across threads.
export type ScanInput = { fd: number; id: string; size: number; snapshotAt: string; cwd: string };
function changed(): never {
  throw new ActivityError(409, "analytics_session_changed", "Session changed during analysis");
}
async function scan({ fd, id, size, snapshotAt, cwd }: ScanInput, budget: ActivityBudget) {
  const buffer = Buffer.allocUnsafe(64 * 1024);
  let position = 0, length = 0, lines = 0;
  let pending: Buffer | undefined;
  let activity: SessionActivity | undefined;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  function consume(line: Buffer, tail: boolean) {
    let text: string;
    try { text = decoder.decode(line); }
    catch {
      if (!activity) unavailable();
      if (++lines > maxEntries) limit();
      activity.skip(tail);
      return;
    }
    if (!text.trim() && activity) return;
    if (activity && ++lines > maxEntries) limit();
    let entry;
    try { entry = JSON.parse(text); }
    catch {
      if (!activity) unavailable();
      activity.skip(tail);
      return;
    }
    if (!activity) {
      if (entry?.type !== "session" || typeof entry.cwd !== "string") unavailable();
      if (entry.id !== id || entry.cwd !== cwd) changed();
      if (entry.version !== 3) throw new ActivityError(422, "analytics_unsupported_format", "Unsupported session format");
      activity = new SessionActivity(id, "session_file", entry.cwd, budget, snapshotAt);
    } else return activity.add(entry);
  }
  while (position < size) {
    budget.check();
    const bytesRead = readSync(fd, buffer, 0, Math.min(buffer.length, size - position), null);
    if (!bytesRead) changed();
    position += bytesRead;
    const chunk = buffer.subarray(0, bytesRead);
    let start = 0;
    while (start < bytesRead) {
      const newline = chunk.indexOf(10, start);
      const part = chunk.subarray(start, newline < 0 ? bytesRead : newline);
      if (length + part.length > 4 * MiB) limit();
      if (length || newline < 0) {
        pending ??= Buffer.allocUnsafe(4 * MiB);
        part.copy(pending, length);
        length += part.length;
      }
      if (newline < 0) break;
      if (budget.due()) await budget.yield();
      const added = consume(length ? pending!.subarray(0, length) : part, false);
      if (added) await added;
      length = 0;
      start = newline + 1;
    }
  }
  if (length) await consume(pending!.subarray(0, length), true);
  if (!activity) unavailable();
  return serializeActivity(await activity.finish());
}

async function runtimeScan(input: RuntimeInput, budget: ActivityBudget) {
  // Account for the parent's shallow snapshot. The one bounded message fits the scratch allowance.
  budget.charge(input.count * 8);
  const pending = input.pending ? new Set<string>() : undefined;
  const activity = new SessionActivity(input.id, "runtime", input.cwd, budget, input.snapshotAt, pending);
  let count = 0, ended = false;
  for (;;) {
    const batch = await new Promise<Batch | null>(resolve => {
      parentPort!.once("message", resolve);
      parentPort!.postMessage(null);
    });
    if (!batch) break;
    budget.check();
    if (ended) unavailable();
    const result = consumeBatch(activity, batch, pending, budget);
    count += result.count;
    ended = result.end;
  }
  if (!ended || count !== input.count) unavailable();
  budget.beginRuntimeFinalization();
  return serializeActivity(await activity.finish());
}

// Only one listener owns the port at a time: the dispatcher or the current scan's next pull.
async function run(input: (ScanInput | RuntimeInput) & { promptUntil: BigInt64Array; deadline: number }) {
  try {
    const priority = new ActivityPriority(input.promptUntil, input.deadline);
    // Only projected runtime strings are already detached by structured clone.
    const budget = new ActivityBudget(new AbortController().signal, undefined, undefined, "runtime" in input, priority);
    const json = "runtime" in input ? await runtimeScan(input, budget) : await scan(input, budget);
    parentPort!.once("message", run);
    parentPort!.postMessage(json);
  }
  catch (error) {
    if (!(error instanceof ActivityError)) throw error;
    parentPort!.postMessage({ status: error.status, code: error.code, message: error.message });
  }
}
parentPort!.once("message", run);
