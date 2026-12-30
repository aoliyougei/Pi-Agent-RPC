// One process-wide advisory timestamp. No prompt data, callback or task reference.
export const promptUntil = new BigInt64Array(new SharedArrayBuffer(BigInt64Array.BYTES_PER_ELEMENT));

export function notifyAcceptedPrompt() {
  Atomics.store(promptUntil, 0, process.hrtime.bigint() + 34_000_000n);
}

// Each side of a scan can defer at most 40 times. Repeated prompts extend the
// interactive window, never the scan deadline or its allowance for yielding.
export class ActivityPriority {
  private remaining = 120;
  constructor(private readonly until: BigInt64Array, private readonly deadline: number) {}

  delay() {
    if (!this.remaining || performance.now() + 250 >= this.deadline || process.hrtime.bigint() >= Atomics.load(this.until, 0)) return 0;
    this.remaining -= 3;
    return 3;
  }
}
