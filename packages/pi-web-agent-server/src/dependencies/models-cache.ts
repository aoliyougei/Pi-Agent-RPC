import type { Api, Model } from "@earendil-works/pi-ai";

type Cost = Model<Api>["cost"];
function validRate(n: number) { return Number.isFinite(n) && n >= 0; }
function rates(value: Cost) {
  if (!value) return;
  const { input, output, cacheRead, cacheWrite } = value;
  if ([input, output, cacheRead, cacheWrite].every(validRate)) return { input, output, cacheRead, cacheWrite };
}

function pricing(cost: Cost) {
  const base = rates(cost);
  if (!base || (cost.imageOutput !== undefined && !validRate(cost.imageOutput))) return;
  const tiers = [];
  if (cost.tiers !== undefined) {
    if (!Array.isArray(cost.tiers)) return;
    const thresholds = new Set<number>();
    for (const tier of cost.tiers) {
      const prices = rates(tier);
      if (!prices) return;
      const { inputTokensAbove } = tier;
      if (!Number.isSafeInteger(inputTokensAbove) || inputTokensAbove < 0 || thresholds.has(inputTokensAbove)) return;
      thresholds.add(inputTokensAbove);
      tiers.push({ inputTokensAbove, ...prices });
    }
  }
  return { currency: "USD" as const, unitTokens: 1000000 as const, ...base,
    ...(cost.imageOutput !== undefined ? { imageOutput: cost.imageOutput } : {}), ...(tiers.length ? { tiers } : {}) };
}

export function modelMetadata(model: Model<Api>, recommended?: string) {
  const { contextWindow, maxTokens, reasoning, rank } = model;
  const label = typeof model.label === "string" ? model.label.replace(/\p{Cc}/gu, "").trim().slice(0, 128) : undefined;
  const input = Array.isArray(model.input) ? model.input.filter(x => x === "text" || x === "image") : [];
  const price = pricing(model.cost);
  return {
    type: "chat" as const,
    ...(Number.isSafeInteger(contextWindow) && contextWindow > 0 ? { contextWindow } : {}),
    ...(Number.isSafeInteger(maxTokens) && maxTokens > 0 ? { maxTokens } : {}),
    ...(typeof reasoning === "boolean" ? { reasoning } : {}),
    ...(Number.isFinite(rank) ? { rank } : {}), ...(label ? { label } : {}),
    ...(input.length ? { input } : {}), ...(price ? { pricing: price } : {}),
    ...(typeof recommended === "string" && recommended.trim() ? { providerRecommended: recommended === model.id } : {}),
  };
}

export interface ModelsData {
  models: Record<string, string>;
  modelList: { id: string; name: string; provider: string; metadata?: ReturnType<typeof modelMetadata> }[];
  defaultModel: { provider: string; modelId: string } | null;
  thinkingLevels: Record<string, string[]>;
  thinkingLevelMaps: Record<string, Record<string, string | null>>;
  /** `provider/modelId` → thinking level pinned by an `enabledModels` `:level` suffix. */
  thinkingLevelPins: Record<string, string>;
  modelError?: string;
  /** Warnings from resolving the `enabledModels` scope (e.g. a pattern matched nothing). */
  modelScopeWarnings?: string[];
}

interface ModelsCacheState {
  entries: Map<string, { data: ModelsData; expiresAt: number }>;
  inFlight: Map<string, Promise<ModelsData>>;
  generation: number;
}

declare global {
  var __piModelsCacheState: ModelsCacheState | undefined;
}

const MODELS_CACHE_TTL_MS = 60_000;
const MAX_MODELS_CACHE_ENTRIES = 32;
// Never interpolate the caught error here; SDK errors can contain paths and provider details.
const SAFE_MODEL_LOAD_FAILURE_MESSAGE = "Model list is temporarily unavailable. Check your configuration and try again.";

function getModelsCacheState(): ModelsCacheState {
  if (!globalThis.__piModelsCacheState) {
    globalThis.__piModelsCacheState = {
      entries: new Map(),
      inFlight: new Map(),
      generation: 0,
    };
  }
  return globalThis.__piModelsCacheState;
}

export function invalidateModelsCache(): void {
  const state = getModelsCacheState();
  state.generation += 1;
  state.entries.clear();
  state.inFlight.clear();
}

export function withModelRuntimeError(data: ModelsData, modelError: string | undefined): ModelsData {
  return modelError ? { ...data, modelError } : data;
}

export function withSafeModelLoadFailure(data: ModelsData): ModelsData {
  return { ...data, modelError: SAFE_MODEL_LOAD_FAILURE_MESSAGE };
}

export function loadModelsWithCache(cwd: string, loader: () => Promise<ModelsData>): Promise<ModelsData> {
  const state = getModelsCacheState();
  const cached = state.entries.get(cwd);
  if (cached) {
    if (cached.expiresAt > Date.now()) return Promise.resolve(cached.data);
    state.entries.delete(cwd);
  }

  const existingLoad = state.inFlight.get(cwd);
  if (existingLoad) return existingLoad;

  const generation = state.generation;
  const loadPromise: Promise<ModelsData> = Promise.resolve()
    .then(loader)
    .then((data) => {
      if (state.generation === generation && state.inFlight.get(cwd) === loadPromise) {
        const now = Date.now();
        for (const [key, entry] of state.entries) {
          if (entry.expiresAt <= now) state.entries.delete(key);
        }
        while (state.entries.size >= MAX_MODELS_CACHE_ENTRIES) {
          const oldestKey = state.entries.keys().next().value;
          if (oldestKey === undefined) break;
          state.entries.delete(oldestKey);
        }
        state.entries.set(cwd, { data, expiresAt: now + MODELS_CACHE_TTL_MS });
      }
      return data;
    })
    .finally(() => {
      if (state.inFlight.get(cwd) === loadPromise) state.inFlight.delete(cwd);
    });

  state.inFlight.set(cwd, loadPromise);
  return loadPromise;
}
