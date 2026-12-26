import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import type { ThinkingLevel } from "../agent-runtime/model-bindings.js";

export const THINKING_LEVELS: ReadonlySet<ThinkingLevel> = new Set<ThinkingLevel>([
  "off", "minimal", "low", "medium", "high", "xhigh", "max",
]);
export const DEFAULT_MAX_DELEGATIONS_PER_TASK = 8;
export const MAX_ALLOWED_DELEGATIONS_PER_TASK = 100;

export interface ModelSpec {
  provider: string;
  modelId: string;
  thinkingLevel?: ThinkingLevel;
}

export interface OrchestratorConfig {
  planner?: ModelSpec;
  executor?: ModelSpec;
  research?: ModelSpec;
  memory?: ModelSpec;
  maxDelegationsPerTask?: number;
}

export interface ProductConfig {
  orchestrator?: OrchestratorConfig;
}

export interface LoadedProductConfig {
  config: ProductConfig;
  file: string;
  exists: boolean;
  warnings: string[];
}

function parseThinkingLevel(value: unknown, optionName: string): ThinkingLevel {
  const level = typeof value === "string" ? value.trim() : "";
  if (!THINKING_LEVELS.has(level as ThinkingLevel)) {
    throw new Error(`${optionName} thinking level requires ${[...THINKING_LEVELS].join("|")}`);
  }
  return level as ThinkingLevel;
}

export function parseModelSpec(spec: string | undefined, optionName = "--model"): ModelSpec {
  const trimmed = spec?.trim() ?? "";
  const slashIndex = trimmed.indexOf("/");
  const provider = trimmed.slice(0, slashIndex).trim();
  const rest = trimmed.slice(slashIndex + 1).trim();
  const lastColon = rest.lastIndexOf(":");
  const modelId = lastColon < 0 ? rest : rest.slice(0, lastColon).trim();
  if (slashIndex <= 0 || !provider || !modelId) {
    throw new Error(`${optionName} requires <provider>/<modelId>[:thinking]`);
  }
  if (lastColon < 0) return { provider, modelId };
  return { provider, modelId, thinkingLevel: parseThinkingLevel(rest.slice(lastColon + 1), optionName) };
}

export function formatModelSpec(spec: ModelSpec): string {
  return `${spec.provider}/${spec.modelId}${spec.thinkingLevel ? `:${spec.thinkingLevel}` : ""}`;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseConfiguredModel(value: unknown, name: string): ModelSpec {
  if (typeof value === "string") return parseModelSpec(value, name);
  if (!isObject(value) || typeof value.provider !== "string" || typeof value.modelId !== "string" ||
      !value.provider.trim() || !value.modelId.trim()) {
    throw new Error(`${name} requires a model spec or an object with non-empty provider and modelId strings`);
  }
  const spec: ModelSpec = { provider: value.provider.trim(), modelId: value.modelId.trim() };
  if (value.thinkingLevel !== undefined) spec.thinkingLevel = parseThinkingLevel(value.thinkingLevel, name);
  return spec;
}

export async function loadProductConfig(configFile: string): Promise<LoadedProductConfig> {
  const result: LoadedProductConfig = { config: {}, file: configFile, exists: true, warnings: [] };
  let root: unknown;
  try {
    root = JSON.parse(await readFile(configFile, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      result.exists = false;
    } else if (error instanceof SyntaxError) {
      result.warnings.push(`Invalid JSON in ${configFile}. Ignoring configuration.`);
    } else {
      result.warnings.push(`Could not read ${configFile}: ${String(error)}`);
    }
    return result;
  }

  if (!isObject(root)) {
    result.warnings.push(`Expected a JSON object at the root of ${configFile}.`);
    return result;
  }
  const section = root.orchestrator;
  if (section === undefined) return result;
  if (!isObject(section)) {
    result.warnings.push(`Expected orchestrator to be an object in ${configFile}.`);
    return result;
  }

  const orchestrator: OrchestratorConfig = {};
  for (const key of ["planner", "executor", "research", "memory"] as const) {
    if (section[key] === undefined) continue;
    try {
      orchestrator[key] = parseConfiguredModel(section[key], `orchestrator.${key}`);
    } catch (error) {
      result.warnings.push(error instanceof Error ? error.message : String(error));
    }
  }
  const limit = section.maxDelegationsPerTask;
  if (limit !== undefined) {
    if (typeof limit === "number" && Number.isSafeInteger(limit) && limit >= 1 && limit <= MAX_ALLOWED_DELEGATIONS_PER_TASK) {
      orchestrator.maxDelegationsPerTask = limit;
    } else {
      result.warnings.push(`orchestrator.maxDelegationsPerTask requires an integer from 1 to ${MAX_ALLOWED_DELEGATIONS_PER_TASK}`);
    }
  }
  result.config.orchestrator = orchestrator;
  return result;
}

export async function saveProductConfig(configFile: string, config: ProductConfig): Promise<void> {
  await mkdir(dirname(configFile), { recursive: true, mode: 0o700 });
  const temporary = `${configFile}.${randomUUID()}.tmp`;
  const handle = await open(temporary, "wx", 0o600);
  try {
    try {
      await handle.writeFile(`${JSON.stringify(config, null, 2)}\n`, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, configFile);
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
}
