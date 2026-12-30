import { Worker } from "node:worker_threads";
import type { Batch, RuntimeInput } from "./session-activity-transfer.js";
import type { ScanInput } from "./session-activity-worker.js";
import { ActivityError, limit } from "./session-activity.js";
import { ActivityPriority, promptUntil } from "./session-activity-priority.js";

// The reader owns the single heavy-task slot. Only a successful scan may leave an idle isolate.
let idle: Worker | undefined;
let expiry: NodeJS.Timeout | undefined;
let retiring: Promise<number> | undefined;

function discard() {
  if (idle) {
    const worker = idle;
    idle = undefined;
    clearTimeout(expiry);
    retiring = worker.terminate().finally(() => { retiring = undefined; });
  }
  return retiring;
}

function idleFailure(this: Worker) {
  if (idle === this) void discard();
}

export async function closeIdleActivityWorker() {
  await discard();
}

export async function scan(input: ScanInput | RuntimeInput, signal: AbortSignal, ready: () => boolean,
  deadline: number, batches?: Generator<Batch>) {
  if (retiring) await retiring;
  signal.throwIfAborted();
  if (!ready()) throw new ActivityError(503, "agent_unavailable", "Agent unavailable");
  clearTimeout(expiry);
  const worker = idle ?? new Worker(new URL("./session-activity-worker.js", import.meta.url), {
    execArgv: [], env: {}, resourceLimits: { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 16 },
  });
  idle = undefined;
  worker.ref();
  worker.off("error", idleFailure);
  worker.off("exit", idleFailure);
  const priority = new ActivityPriority(promptUntil, deadline);
  let deferred: NodeJS.Timeout | undefined;
  let failure: Error | undefined, expired = false;
  const failed = (error: Error) => { failure = error; };
  const stop = () => { void worker.terminate(); };
  const timer = setTimeout(() => { expired = true; stop(); }, Math.max(0, deadline - performance.now()));
  signal.addEventListener("abort", stop, { once: true });
  worker.once("error", failed);
  try {
    const reply = await new Promise<string | ActivityError | undefined>((resolve, reject) => {
      const exit = () => { worker.off("message", message); resolve(undefined); };
      const message = (data: string | ActivityError | null) => {
        if (data !== null) { worker.off("exit", exit); resolve(data); return; }
        // A pull from the worker acknowledges consumption of the previous batch.
        try {
          signal.throwIfAborted();
          if (!batches) throw new Error("Unexpected analytics batch request");
          const delay = priority.delay();
          if (delay) {
            // No listener or second batch until this pull is served.
            deferred = setTimeout(() => message(null), delay);
            return;
          }
          const next = batches.next();
          worker.once("message", message);
          worker.postMessage(next.done ? null : next.value);
        } catch (error) {
          worker.off("exit", exit);
          reject(error);
        }
      };
      worker.once("exit", exit);
      worker.once("message", message);
      worker.postMessage({ ...input, promptUntil, deadline });
    });
    signal.throwIfAborted();
    if (!ready()) throw new ActivityError(503, "agent_unavailable", "Agent unavailable");
    if ((failure as NodeJS.ErrnoException | undefined)?.code === "ERR_WORKER_OUT_OF_MEMORY") limit();
    if (failure) throw failure;
    if (expired || performance.now() >= deadline) throw new ActivityError(503, "analytics_timeout", "Session analytics timed out");
    if (reply === undefined) throw new ActivityError(422, "analytics_unavailable", "Cannot analyze session history");
    if (typeof reply !== "string") throw new ActivityError(reply.status, reply.code, reply.message);
    idle = worker;
    worker.once("error", idleFailure);
    worker.once("exit", idleFailure);
    expiry = setTimeout(discard, 1000).unref();
    worker.unref();
    return reply;
  } finally {
    clearTimeout(deferred);
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
    // Never close the reader's fd or release its slot while a failed/cancelled scan can still read.
    if (worker !== idle) await worker.terminate();
    worker.off("error", failed);
  }
}
