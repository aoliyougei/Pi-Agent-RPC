import { ActivityBudget, limit, record, SessionActivity, unavailable, valid, workspaceState } from "./session-activity.js";

export type RuntimeInput = { runtime: true; id: string; cwd: string; snapshotAt: string; count: number; pending: boolean };
type Field = string | boolean | number | null;
export type Batch = Field[];
// An IPC bound, not a history limit. Restart on the same snapshot and deadline for exceptional scalars.
export class WideRecord extends Error {}
const enum Kind { Link, Call, Result, Workspace, Malformed, MoreCalls, BadBlock, End, SuccessPair, ErrorPair }
const scalar = (v: unknown) => typeof v === "string" ? v : null;

// Each row starts with kind, entry ID and parent (except continuations). Only tool calls,
// results and workspace changes have payloads. Never send SDK objects or connection keys.
export function* batches(entries: readonly unknown[], pending: ReadonlySet<string> | undefined, budget: ActivityBudget) {
  const refs = new Map<string, number>();
  let batch: Batch = [], units = 0, work = 0, keyBytes = 0;
  let previous: string | null = null, lastCall = -1;
  function take() {
    budget.check();
    const result = batch;
    batch = [];
    units = work = 0;
    previous = null;
    lastCall = -1;
    return result;
  }
  function push(kind: Kind, id: string | null, parent: string | null, a: Field = null, b: Field = null, c: Field = null, flag: Field = null) {
    const length = (id?.length ?? 0) + (parent?.length ?? 0) + (typeof a === "string" ? a.length : 0)
      + (typeof b === "string" ? b.length : 0) + (typeof c === "string" ? c.length : 0);
    if (length > 20 * 1024) throw new WideRecord();
    units += 128 + length;
    // A direct child result often repeats the preceding call. Encode only its status
    // and entry ID, never infer a match: the worker still creates both DFS nodes.
    if (lastCall >= 0 && kind === Kind.Result && typeof flag === "boolean" && parent === previous
      && batch[lastCall + 3] === a && batch[lastCall + 4] === b) {
      batch[lastCall] = flag ? Kind.ErrorPair : Kind.SuccessPair;
      batch.push(id);
    } else {
      batch.push(kind, id, parent !== null && parent === previous ? true : parent, a, b, c, flag);
    }
    lastCall = kind === Kind.Call ? batch.length - 7 : -1;
    previous = id;
    return batch.length > 64 * 7 - 7 || units >= 32768;
  }
  for (const entry of entries) {
    if (!record(entry) || !valid(entry.type) || !valid(entry.id)) {
      if (push(Kind.Link, null, null)) yield take();
      continue;
    }
    if (entry.type === "session") unavailable();
    const id = entry.id, parent = entry.parentId === null ? null : scalar(entry.parentId) ?? "";
    if (entry.type === "custom" && (entry.customType === "pi-ssh-local-state" || entry.customType === "pi-ssh-remote-state")) {
      const state = workspaceState(entry);
      let ref = state === null ? 0 : -1, keyUnits = 0, bytes = 0;
      if (state) {
        ref = refs.get(state.key) ?? refs.size + 1;
        if (ref > 256) limit();
        if (ref > refs.size) {
          // The worker accounts the original key in its combined budget. Do not charge
          // the parent twice if a later wide record requires the direct snapshot path.
          keyUnits = state.key.length;
          bytes = Buffer.byteLength(state.key);
          keyBytes += bytes;
          if (keyBytes > 16 * 1024 * 1024) limit();
          refs.set(state.key, ref);
        }
      }
      if (push(Kind.Workspace, id, parent, ref, state?.cwd ?? "", keyUnits, state?.windows ? -bytes - 1 : bytes)) yield take();
      continue;
    }
    if (entry.type !== "message") {
      if (push(Kind.Link, id, parent)) yield take();
      continue;
    }
    const m = entry.message;
    if (!record(m) || !valid(m.role) || (m.role === "assistant" && !Array.isArray(m.content))) {
      if (push(Kind.Malformed, id, parent)) yield take();
    } else if (m.role === "toolResult") {
      if (push(Kind.Result, id, parent, scalar(m.toolCallId), scalar(m.toolName), null, typeof m.isError === "boolean" ? m.isError : null)) yield take();
    } else if (m.role === "assistant" && Array.isArray(m.content)) {
      let started = false, malformed = false;
      for (const block of m.content) {
        // Even a single assistant can contain arbitrarily many non-tool blocks.
        if (++work >= 512) yield take();
        if (!record(block) || !valid(block.type)) { malformed = true; continue; }
        if (block.type !== "toolCall") continue;
        const call = scalar(block.id), name = scalar(block.name);
        const args = block.argumentsError === undefined && record(block.arguments) ? block.arguments : undefined;
        const path = args && (name === "read" || name === "edit" || name === "write") ? scalar(args.path) : null;
        const flags = (args ? 0 : 1) | (call && pending?.has(call) ? 2 : 0);
        if (push(started ? Kind.MoreCalls : Kind.Call, started ? null : id, started ? null : parent, call, name, path, flags)) yield take();
        started = true;
      }
      if (!started) {
        if (push(malformed ? Kind.Malformed : Kind.Link, id, parent)) yield take();
      } else if (malformed && push(Kind.BadBlock, null, null)) yield take();
    } else if (push(Kind.Link, id, parent)) yield take();
  }
  // A truncated stream may have delivered the last entry but not its last call.
  push(Kind.End, null, null);
  yield take();
}

export function consumeBatch(activity: SessionActivity, batch: Batch, pending: Set<string> | undefined, budget: ActivityBudget) {
  if (batch.length > 64 * 7) unavailable();
  let count = 0, end = false, previous: Field = null;
  for (let i = 0; i < batch.length; i += 7) {
    if (i + 7 > batch.length) unavailable();
    const kind = batch[i], id = batch[i + 1], parent = batch[i + 2];
    const pair = kind === Kind.SuccessPair || kind === Kind.ErrorPair;
    const a = batch[i + 3], b = batch[i + 4], c = batch[i + 5], flag = batch[i + 6];
    if (kind === Kind.End) {
      if (i + 7 !== batch.length) unavailable();
      end = true;
      break;
    }
    if (kind !== Kind.MoreCalls && kind !== Kind.BadBlock) {
      activity.projectedStart(id, parent === true ? previous : parent);
      count++;
    }
    previous = id;
    if (kind === Kind.Call || kind === Kind.MoreCalls || pair) {
      if (typeof flag !== "number") unavailable();
      if ((flag & 2) && typeof a === "string" && pending && !pending.has(a)) {
        budget.charge(64 + a.length * 2);
        pending.add(a);
      }
      activity.projectedCall(a, b, c, !!(flag & 1));
      if (pair) {
        const resultId = batch[i + 7];
        if (!valid(resultId)) unavailable();
        activity.projectedStart(resultId, id);
        activity.projectedResult(a, b, kind === Kind.ErrorPair);
        previous = resultId;
        count++;
        i++;
      }
    } else if (kind === Kind.Result) activity.projectedResult(a, b, flag);
    else if (kind === Kind.Malformed || kind === Kind.BadBlock) activity.projectedMalformed();
    else if (kind === Kind.Workspace) {
      if (typeof a !== "number" || typeof b !== "string" || typeof c !== "number" || typeof flag !== "number") unavailable();
      activity.projectedWorkspace(a, b, flag < 0, c, flag < 0 ? -flag - 1 : flag);
    } else if (kind !== Kind.Link) unavailable();
  }
  return { count, end };
}
