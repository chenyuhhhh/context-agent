import { stat } from "node:fs/promises";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { ThinkingLevel } from "../agent-runtime/model-bindings.js";
import { DEFAULT_SPAN_MAX_CHARS } from "../context-engine/compaction/span-serializer.js";
import { DEFAULT_MEMORY_THINKING_LEVEL, type MemoryModelBinding } from "./memory-runner.js";

/** Conservative chars-per-token estimate for dense code, JSON, and tool outputs. */
export const MEMORY_SPAN_CHARS_PER_TOKEN = 3;
/** Token reserve for extraction/flush system prompt, active ledger / prior flush, and XML framing. */
export const MEMORY_PROMPT_RESERVE_TOKENS = 4_096;
/** Default token reserve for memory-model output + low thinking when model maxTokens is absent. */
export const MEMORY_DEFAULT_OUTPUT_RESERVE_TOKENS = 8_192;
/** Upper bound on output reserve so models with huge maxTokens (e.g. 64k) still leave input headroom. */
export const MEMORY_MAX_OUTPUT_RESERVE_TOKENS = 16_384;
/** Minimum floor for span budgets on very small context windows. */
export const MEMORY_MIN_SPAN_CHARS = 1_024;

export type ResolvedMemoryModelSource = "explicit" | "default" | "main" | "disabled";

export interface ResolvedMemoryModel {
  /** Binding to invoke when memory work runs (`undefined` when `source === "disabled"`). */
  binding?: MemoryModelBinding & { thinkingLevel: ThinkingLevel };
  /** Model metadata from `ModelRuntime` when registered. */
  model?: Model<Api>;
  /** How the memory model was chosen. */
  source: ResolvedMemoryModelSource;
  /** True iff an explicit thinking level was supplied by the caller (`--memory-model p/m:level` or `options.memoryModel.thinkingLevel`). */
  thinkingLevelExplicit: boolean;
  /** True iff the resolved model is registered in `ModelRuntime` AND its provider has offline credentials. */
  usable: boolean;
  /** Human-readable reason when unusable (`explicit` unusable or `disabled`). */
  unavailableReason?: string;
  /** Serialized span character budget derived from `model.contextWindow`, capped at `DEFAULT_SPAN_MAX_CHARS`. */
  maxSpanChars: number;
}

export interface MemoryModelResolverOptions {
  modelRuntime: ModelRuntime;
  explicitMemoryModel?: MemoryModelBinding;
  defaultMemoryModel: MemoryModelBinding;
  authFilePath?: string;
  getMainModel: () => Model<Api> | undefined;
}

/**
 * Compute the maximum serialized span length (in characters) that safely fits inside a memory
 * model's context window while leaving room for the prompt, active ledger / previous flush, and
 * output tokens.
 *
 * Formula:
 *   promptReserve = min(4_096, floor(contextWindow * 0.20))
 *   outputReserve = min(maxOutputTokens ?? 8_192, 16_384, floor(contextWindow * 0.25))
 *   availableTokens = max(0, contextWindow - promptReserve - outputReserve)
 *   maxSpanChars = clamp(floor(availableTokens * 3), floor, 400_000)
 * where `floor = min(1_024, max(256, floor(contextWindow * 0.50 * 3)))`.
 * When `contextWindow` is missing or non-positive, falls back to `DEFAULT_SPAN_MAX_CHARS` (400,000).
 */
export function computeMemoryMaxSpanChars(
  contextWindow?: number,
  maxOutputTokens?: number,
): number {
  if (typeof contextWindow !== "number" || !Number.isFinite(contextWindow) || contextWindow <= 0) {
    return DEFAULT_SPAN_MAX_CHARS;
  }
  const promptReserve = Math.min(MEMORY_PROMPT_RESERVE_TOKENS, Math.floor(contextWindow * 0.2));
  const rawOutputReserve =
    typeof maxOutputTokens === "number" && Number.isFinite(maxOutputTokens) && maxOutputTokens > 0
      ? maxOutputTokens
      : MEMORY_DEFAULT_OUTPUT_RESERVE_TOKENS;
  const outputReserve = Math.min(
    rawOutputReserve,
    MEMORY_MAX_OUTPUT_RESERVE_TOKENS,
    Math.floor(contextWindow * 0.25),
  );
  const availableTokens = Math.max(0, contextWindow - promptReserve - outputReserve);
  const computed = Math.floor(availableTokens * MEMORY_SPAN_CHARS_PER_TOKEN);
  const floor = Math.min(
    MEMORY_MIN_SPAN_CHARS,
    Math.max(256, Math.floor(contextWindow * 0.5 * MEMORY_SPAN_CHARS_PER_TOKEN)),
  );
  return Math.min(DEFAULT_SPAN_MAX_CHARS, Math.max(floor, computed));
}

/**
 * Check whether a provider has credentials configured using Pi's offline `ModelRuntime.checkAuth()`
 * API (inspects stored credentials in auth.json, runtime API keys, configured provider keys, and
 * environment variables without performing OAuth token refresh or any network request).
 */
export async function checkProviderUsableOffline(
  modelRuntime: ModelRuntime,
  providerId: string,
): Promise<boolean> {
  try {
    if (typeof modelRuntime.checkAuth === "function") {
      const auth = await modelRuntime.checkAuth(providerId);
      return auth !== undefined;
    }
    if (typeof modelRuntime.hasConfiguredAuth === "function") {
      return modelRuntime.hasConfiguredAuth(providerId);
    }
    return false;
  } catch {
    return false;
  }
}

const MISSING_AUTH_ERROR_PATTERNS: readonly RegExp[] = [
  /\bNo API key found for\b/i,
  /\bNo API key for\b/i,
  /\bProvider is not configured:/i,
  /\bAuthentication failed for\b/i,
  /\bAPI key auth failed for provider\b/i,
  /\bMemory model [^\s]+ is unavailable\b/i,
];

/**
 * True when an error message from a memory call indicates an unavailable model or missing provider
 * credentials, so callers can deduplicate reporting to once per session.
 */
export function isMemoryModelUnavailableError(
  errorMessage: string | undefined,
  binding?: MemoryModelBinding,
): boolean {
  if (!errorMessage) return false;
  if (binding) {
    const exactUnavailable = `Memory model ${binding.provider}/${binding.modelId} is unavailable`;
    if (errorMessage === exactUnavailable || errorMessage.includes(exactUnavailable)) {
      return true;
    }
  }
  return MISSING_AUTH_ERROR_PATTERNS.some((pattern) => pattern.test(errorMessage));
}

async function readAuthFileStamp(authFilePath: string | undefined): Promise<string> {
  if (!authFilePath) return "none";
  try {
    const info = await stat(authFilePath);
    return `${info.mtimeMs}:${info.size}`;
  } catch {
    return "missing";
  }
}

/**
 * Resolves the memory model once per runtime and re-evaluates whenever credentials, the
 * availability snapshot, or the active main model change:
 *  - `modelRuntime.getAvailableSnapshot()` reference changes,
 *  - `auth.json` file stat (`mtimeMs:size`) changes on disk (external credential update/import),
 *  - active main model identity changes (`/model` switch or new session), or
 *  - explicit `invalidate()` after an unexpected runtime auth failure.
 */
export class MemoryModelResolver {
  readonly #options: MemoryModelResolverOptions;
  #cached?: ResolvedMemoryModel;
  #cachedSnapshotRef?: readonly Model<Api>[];
  #cachedMainKey?: string;
  #cachedAuthStamp?: string;
  #generation = 0;
  #lastObservedMainKey?: string;
  #inFlight?: {
    generation: number;
    snapshotRef: readonly Model<Api>[] | undefined;
    authStamp: string;
    promise: Promise<ResolvedMemoryModel>;
  };

  constructor(options: MemoryModelResolverOptions) {
    this.#options = options;
  }

  /** Return the most recently resolved result without triggering I/O. */
  peek(): ResolvedMemoryModel | undefined {
    return this.#cached;
  }

  /** Force the next `resolve()` call to re-evaluate credentials and bindings. */
  invalidate(): void {
    this.#generation += 1;
    this.#cached = undefined;
    this.#cachedSnapshotRef = undefined;
    this.#cachedMainKey = undefined;
    this.#cachedAuthStamp = undefined;
    this.#inFlight = undefined;
  }

  async resolve(): Promise<ResolvedMemoryModel> {
    const readSnapshotRef = (): readonly Model<Api>[] | undefined =>
      typeof this.#options.modelRuntime.getAvailableSnapshot === "function"
        ? this.#options.modelRuntime.getAvailableSnapshot()
        : undefined;
    const authStamp = await readAuthFileStamp(this.#options.authFilePath);
    const snapshotRef = readSnapshotRef();
    const mainModel = this.#options.getMainModel();
    const mainKey = mainModel ? `${mainModel.provider}\0${mainModel.id}` : "";

    if (this.#lastObservedMainKey !== undefined && this.#lastObservedMainKey !== mainKey) {
      this.#generation += 1;
      this.#inFlight = undefined;
    }
    this.#lastObservedMainKey = mainKey;

    if (
      this.#cached &&
      this.#cachedSnapshotRef === snapshotRef &&
      this.#cachedMainKey === mainKey &&
      this.#cachedAuthStamp === authStamp
    ) {
      return this.#cached;
    }

    if (
      this.#inFlight &&
      this.#inFlight.generation === this.#generation &&
      this.#inFlight.snapshotRef === snapshotRef &&
      this.#inFlight.authStamp === authStamp
    ) {
      return this.#inFlight.promise;
    }

    if (this.#inFlight) {
      this.#generation += 1;
      this.#inFlight = undefined;
    }

    const myGeneration = this.#generation;
    const work = this.#evaluate(mainModel).then((resolved) => {
      const postMainModel = this.#options.getMainModel();
      const postMainKey = postMainModel ? `${postMainModel.provider}\0${postMainModel.id}` : "";
      if (this.#generation === myGeneration && postMainKey === mainKey) {
        this.#cached = resolved;
        this.#cachedSnapshotRef = snapshotRef;
        this.#cachedMainKey = mainKey;
        this.#cachedAuthStamp = authStamp;
      }
      return resolved;
    });
    const flight = { generation: myGeneration, snapshotRef, authStamp, promise: work };
    this.#inFlight = flight;
    try {
      return await work;
    } finally {
      if (this.#inFlight === flight) {
        this.#inFlight = undefined;
      }
    }
  }

  async #evaluate(mainModel: Model<Api> | undefined): Promise<ResolvedMemoryModel> {
    const { modelRuntime, explicitMemoryModel, defaultMemoryModel } = this.#options;

    // 1. Explicit options.memoryModel / --memory-model: never silently replaced by a fallback.
    if (explicitMemoryModel) {
      const thinkingLevelExplicit = explicitMemoryModel.thinkingLevel !== undefined;
      const resolvedExplicitBinding = {
        provider: explicitMemoryModel.provider,
        modelId: explicitMemoryModel.modelId,
        thinkingLevel: explicitMemoryModel.thinkingLevel ?? DEFAULT_MEMORY_THINKING_LEVEL,
      };
      const model = modelRuntime.getModel(explicitMemoryModel.provider, explicitMemoryModel.modelId);
      if (!model) {
        return {
          binding: resolvedExplicitBinding,
          model: undefined,
          source: "explicit",
          thinkingLevelExplicit,
          usable: false,
          unavailableReason: `Memory model ${explicitMemoryModel.provider}/${explicitMemoryModel.modelId} is unavailable. Pass a registered provider/model via --memory-model <provider>/<modelId>[:thinking].`,
          maxSpanChars: DEFAULT_SPAN_MAX_CHARS,
        };
      }
      const hasAuth = await checkProviderUsableOffline(modelRuntime, explicitMemoryModel.provider);
      if (!hasAuth) {
        return {
          binding: resolvedExplicitBinding,
          model,
          source: "explicit",
          thinkingLevelExplicit,
          usable: false,
          unavailableReason: `No API key found for ${explicitMemoryModel.provider} (configured memory model ${explicitMemoryModel.provider}/${explicitMemoryModel.modelId}). Configure credentials for ${explicitMemoryModel.provider} or pass --memory-model <provider>/<modelId>[:thinking].`,
          maxSpanChars: computeMemoryMaxSpanChars(model.contextWindow, model.maxTokens),
        };
      }
      return {
        binding: resolvedExplicitBinding,
        model,
        source: "explicit",
        thinkingLevelExplicit,
        usable: true,
        maxSpanChars: computeMemoryMaxSpanChars(model.contextWindow, model.maxTokens),
      };
    }

    // 2. Configured default memory model, only if registered AND has credentials offline.
    const defaultModel = modelRuntime.getModel(defaultMemoryModel.provider, defaultMemoryModel.modelId);
    if (defaultModel && (await checkProviderUsableOffline(modelRuntime, defaultMemoryModel.provider))) {
      return {
        binding: {
          provider: defaultMemoryModel.provider,
          modelId: defaultMemoryModel.modelId,
          thinkingLevel: defaultMemoryModel.thinkingLevel ?? DEFAULT_MEMORY_THINKING_LEVEL,
        },
        model: defaultModel,
        source: "default",
        thinkingLevelExplicit: false,
        usable: true,
        maxSpanChars: computeMemoryMaxSpanChars(defaultModel.contextWindow, defaultModel.maxTokens),
      };
    }

    // 3. Session's active main model at low thinking, if registered AND has credentials offline.
    let registeredMainForReason: Model<Api> | undefined;
    if (mainModel) {
      const registeredMain = modelRuntime.getModel(mainModel.provider, mainModel.id);
      registeredMainForReason = registeredMain;
      if (registeredMain && (await checkProviderUsableOffline(modelRuntime, registeredMain.provider))) {
        return {
          binding: {
            provider: registeredMain.provider,
            modelId: registeredMain.id,
            thinkingLevel: DEFAULT_MEMORY_THINKING_LEVEL,
          },
          model: registeredMain,
          source: "main",
          thinkingLevelExplicit: false,
          usable: true,
          maxSpanChars: computeMemoryMaxSpanChars(registeredMain.contextWindow, registeredMain.maxTokens),
        };
      }
    }

    // 4. None usable: disable memory work quietly for this session and report once.
    const defaultSpec = `${defaultMemoryModel.provider}/${defaultMemoryModel.modelId}`;
    const mainDesc = registeredMainForReason
      ? ` and active main model ${registeredMainForReason.provider}/${registeredMainForReason.id} has no configured credentials`
      : " and no usable active main model is available";
    return {
      binding: undefined,
      model: undefined,
      source: "disabled",
      thinkingLevelExplicit: false,
      usable: false,
      unavailableReason: `Memory work disabled for this session: default memory model ${defaultSpec} is not usable (missing registration or credentials)${mainDesc}. Configure provider credentials or pass --memory-model <provider>/<modelId>[:thinking].`,
      maxSpanChars: DEFAULT_SPAN_MAX_CHARS,
    };
  }
}
