import type { AgentMessage, AgentUsage, SessionEntry } from "./types.js";

type Purpose = "conversation" | "tool" | "cache_warm" | "compaction" | "branch_summary" | "unknown";
type Bucket = {
  usageCount: number; missingCostCount: number;
  input: number; output: number; cacheRead: number; cacheWrite: number; totalTokens: number;
  cost?: number; costSource?: SessionFileStats["costSource"];
};
type ModelBucket = Bucket & ({ provider: string; modelId: string } | { unattributed: true });
type PurposeBucket = Bucket & { purpose: Purpose };

export interface SessionFileStats {
  usageBreakdown?: {
    scope: "session_file_all_entries";
    costCoverage: { knownCount: number; missingCount: number };
    byModel: ModelBucket[];
    byPurpose: PurposeBucket[];
  };
  userMessages: number;
  assistantMessages: number;
  toolCalls: number;
  toolResults: number;
  totalMessages: number;
  tokens: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    total: number;
  };
  cost: number;
  costSource?: "provider" | "estimated" | "mixed";
}

function emptyStats(): SessionFileStats {
  return {
    userMessages: 0,
    assistantMessages: 0,
    toolCalls: 0,
    toolResults: 0,
    totalMessages: 0,
    tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    cost: 0,
  };
}

function emptyBucket(): Bucket {
  return { usageCount: 0, missingCostCount: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };
}

class Breakdown {
  readonly models: ModelBucket[] = [];
  private readonly providers = new Map<string, Map<string, ModelBucket>>();
  private unattributed?: ModelBucket;
  readonly purposes = new Map<Purpose, PurposeBucket>();
  readonly costCoverage = { knownCount: 0, missingCount: 0 };

  model(provider?: string, modelId?: string): ModelBucket {
    if (typeof provider !== "string" || !provider.trim() || typeof modelId !== "string" || !modelId.trim()) {
      if (!this.unattributed) {
        this.unattributed = { ...emptyBucket(), unattributed: true };
        this.models.push(this.unattributed);
      }
      return this.unattributed;
    }
    let models = this.providers.get(provider);
    if (!models) this.providers.set(provider, models = new Map());
    let bucket = models.get(modelId);
    if (!bucket) {
      bucket = { ...emptyBucket(), provider, modelId };
      models.set(modelId, bucket);
      this.models.push(bucket);
    }
    return bucket;
  }

  purpose(purpose: Purpose): PurposeBucket {
    let bucket = this.purposes.get(purpose);
    if (!bucket) this.purposes.set(purpose, bucket = { purpose, ...emptyBucket() });
    return bucket;
  }
}

function addCost(target: Pick<Bucket, "cost" | "costSource">, total: number, provider: boolean) {
  target.cost = (target.cost ?? 0) + total;
  const source = provider ? "provider" : "estimated";
  target.costSource = target.costSource && target.costSource !== source ? "mixed" : source;
}

function finiteTokens(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function addUsage(stats: SessionFileStats, usage: AgentUsage | undefined, groups: Breakdown | undefined,
  purpose: Purpose, provider?: string, modelId?: string): void {
  if (!usage || typeof usage !== "object" || Array.isArray(usage)) return;
  const input = finiteTokens(usage.input), output = finiteTokens(usage.output);
  const read = finiteTokens(usage.cacheRead), write = finiteTokens(usage.cacheWrite);
  stats.tokens.input += input;
  stats.tokens.output += output;
  stats.tokens.cacheRead += read;
  stats.tokens.cacheWrite += write;
  const total = usage.cost?.total;
  const known = typeof total === "number" && Number.isFinite(total);
  const reported = usage.cost?.totalFromProvider === true;
  if (known) addCost(stats, total, reported);
  if (!groups) return;
  groups.costCoverage[known ? "knownCount" : "missingCount"]++;
  for (const bucket of [groups.model(provider, modelId), groups.purpose(purpose)]) {
    bucket.usageCount++;
    bucket.input += input;
    bucket.output += output;
    bucket.cacheRead += read;
    bucket.cacheWrite += write;
    bucket.totalTokens += input + output + read + write;
    if (known) addCost(bucket, total, reported);
    else bucket.missingCostCount++;
  }
}

function addMessage(stats: SessionFileStats, message: AgentMessage, groups?: Breakdown): void {
  stats.totalMessages += 1;
  if (message.role === "user") {
    stats.userMessages += 1;
  } else if (message.role === "toolResult") {
    stats.toolResults += 1;
    addUsage(stats, message.usage, groups, "tool");
  } else if (message.role === "assistant") {
    stats.assistantMessages += 1;
    if (Array.isArray(message.content)) {
      stats.toolCalls += message.content.filter((c) => c.type === "toolCall").length;
    }
    addUsage(stats, message.usage, groups, "conversation", message.provider, message.responseModel ?? message.model);
  }
}

function finishStats(stats: SessionFileStats): SessionFileStats {
  stats.tokens.total = stats.tokens.input + stats.tokens.output + stats.tokens.cacheRead + stats.tokens.cacheWrite;
  return stats;
}

function computeMessageStats(messages: AgentMessage[]): SessionFileStats {
  const stats = emptyStats();
  for (const message of messages) {
    if (message.role !== "custom") addMessage(stats, message);
  }
  return finishStats(stats);
}

export function mergeSessionStats(
  fileStats: SessionFileStats | undefined,
  loadedMessages: AgentMessage[],
  currentMessages: AgentMessage[],
): SessionFileStats {
  const current = computeMessageStats(currentMessages);
  if (!fileStats) return current;

  const loaded = computeMessageStats(loadedMessages);
  const delta = (now: number, before: number) => Math.max(0, now - before);
  const tokens = {
    input: fileStats.tokens.input + delta(current.tokens.input, loaded.tokens.input),
    output: fileStats.tokens.output + delta(current.tokens.output, loaded.tokens.output),
    cacheRead: fileStats.tokens.cacheRead + delta(current.tokens.cacheRead, loaded.tokens.cacheRead),
    cacheWrite: fileStats.tokens.cacheWrite + delta(current.tokens.cacheWrite, loaded.tokens.cacheWrite),
    total: 0,
  };
  tokens.total = tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite;
  return {
    userMessages: fileStats.userMessages + delta(current.userMessages, loaded.userMessages),
    assistantMessages: fileStats.assistantMessages + delta(current.assistantMessages, loaded.assistantMessages),
    toolCalls: fileStats.toolCalls + delta(current.toolCalls, loaded.toolCalls),
    toolResults: fileStats.toolResults + delta(current.toolResults, loaded.toolResults),
    totalMessages: fileStats.totalMessages + delta(current.totalMessages, loaded.totalMessages),
    tokens,
    cost: fileStats.cost + delta(current.cost, loaded.cost),
  };
}

/**
 * Aggregate usage across ALL entries in a session file.
 *
 * Mirrors the SDK's `AgentSession.getSessionStats()`: besides assistant
 * (and tool-result) messages, this also counts usage recorded on compaction
 * and branch-summary entries. Compaction only appends a summary entry — the
 * summarized history stays in the file — so these totals grow monotonically
 * for the life of the session. Totals computed over the active context alone
 * (the compaction-aware message list) shrink whenever old history is
 * summarized away, which is what made the UI token/cost counters appear to be
 * reset after compaction.
 */
export function computeSessionStats(entries: SessionEntry[]): SessionFileStats {
  const stats = emptyStats();

  const groups = new Breakdown();
  for (const entry of entries) {
    if (entry.type === "usage") {
      addUsage(stats, entry.usage, groups, entry.kind === "cache_warm" ? "cache_warm" : "unknown", entry.provider, entry.model);
    } else if (entry.type === "compaction" || entry.type === "branch_summary") {
      addUsage(stats, entry.usage, groups, entry.type);
    } else if (entry.type === "message") {
      addMessage(stats, entry.message, groups);
    }
  }
  stats.usageBreakdown = {
    scope: "session_file_all_entries", costCoverage: groups.costCoverage,
    byModel: groups.models, byPurpose: [...groups.purposes.values()],
  };

  return finishStats(stats);
}
