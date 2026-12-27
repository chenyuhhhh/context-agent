import { homedir } from "node:os";
import path from "node:path";
import { readPrivateJson, updatePrivateJson } from "./private-json.js";
import type { ProductPaths } from "./paths.js";

interface ProviderDocument {
  providers?: Record<string, unknown>;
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
  const [sourceAuth, sourceModels] = await Promise.all([
    readPrivateJson(path.join(source, "auth.json")),
    readPrivateJson(path.join(source, "models.json")) as Promise<ProviderDocument>,
  ]);
  const sourceProviders = sourceModels.providers ?? {};
  const credentialsImported = providers.filter(provider => Object.hasOwn(sourceAuth, provider));
  const modelDefinitionsImported = providers.filter(provider => Object.hasOwn(sourceProviders, provider));

  // Validate both destinations before publishing either one. The locked edit re-reads the
  // latest file so another process cannot lose an unrelated provider update.
  if (credentialsImported.length && modelDefinitionsImported.length) {
    await readPrivateJson(options.paths.modelsFile);
  }
  if (credentialsImported.length) {
    const credentials = Object.fromEntries(credentialsImported.map(name => [name, sourceAuth[name]]));
    await updatePrivateJson(options.paths.authFile, current => ({ ...current, ...credentials }));
  }
  if (modelDefinitionsImported.length) {
    const definitions = Object.fromEntries(modelDefinitionsImported.map(name => [name, sourceProviders[name]]));
    await updatePrivateJson(options.paths.modelsFile, (current: ProviderDocument) => ({
      ...current,
      providers: { ...current.providers, ...definitions },
    }));
  }
  if (credentialsImported.length === 0 && modelDefinitionsImported.length === 0) {
    throw new Error(`Selected providers were not found in ${source}`);
  }
  return { providers, credentialsImported, modelDefinitionsImported };
}
