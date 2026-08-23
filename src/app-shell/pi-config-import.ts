import { homedir } from "node:os";
import path from "node:path";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import type { ProductPaths } from "./paths.js";

interface ProviderDocument {
  providers?: Record<string, unknown>;
}

async function readJson(file: string): Promise<Record<string, unknown>> {
  try {
    const value: unknown = JSON.parse(await readFile(file, "utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("expected a JSON object");
    return value as Record<string, unknown>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error(`Cannot read Pi configuration ${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function writePrivateJson(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await writeFile(file, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  await chmod(file, 0o600);
}

export interface ImportPiConfigurationOptions {
  paths: ProductPaths;
  providers: readonly string[];
  sourceDirectory?: string;
}

export interface ImportPiConfigurationResult {
  providers: string[];
  credentialsImported: string[];
  modelDefinitionsImported: string[];
}

/** Explicitly copies only selected provider credentials and custom model definitions into product-owned files. */
export async function importPiConfiguration(options: ImportPiConfigurationOptions): Promise<ImportPiConfigurationResult> {
  const providers = [...new Set(options.providers.map((item) => item.trim()).filter(Boolean))];
  if (providers.length === 0) throw new Error("At least one Pi provider must be selected for import");
  const source = options.sourceDirectory ?? path.join(homedir(), ".pi", "agent");
  const [sourceAuth, targetAuth, sourceModels, targetModels] = await Promise.all([
    readJson(path.join(source, "auth.json")),
    readJson(options.paths.authFile),
    readJson(path.join(source, "models.json")) as Promise<ProviderDocument>,
    readJson(options.paths.modelsFile) as Promise<ProviderDocument>,
  ]);

  const credentialsImported: string[] = [];
  for (const provider of providers) {
    if (provider in sourceAuth) {
      targetAuth[provider] = structuredClone(sourceAuth[provider]);
      credentialsImported.push(provider);
    }
  }
  if (credentialsImported.length > 0) await writePrivateJson(options.paths.authFile, targetAuth);

  const sourceProviderModels = sourceModels.providers ?? {};
  const mergedProviderModels = { ...(targetModels.providers ?? {}) };
  const modelDefinitionsImported: string[] = [];
  for (const provider of providers) {
    if (provider in sourceProviderModels) {
      mergedProviderModels[provider] = structuredClone(sourceProviderModels[provider]);
      modelDefinitionsImported.push(provider);
    }
  }
  if (modelDefinitionsImported.length > 0) {
    await writePrivateJson(options.paths.modelsFile, { ...targetModels, providers: mergedProviderModels });
  }
  if (credentialsImported.length === 0 && modelDefinitionsImported.length === 0) {
    throw new Error(`Selected providers were not found in ${source}`);
  }
  return { providers, credentialsImported, modelDefinitionsImported };
}
