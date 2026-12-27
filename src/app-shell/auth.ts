import { stat } from "node:fs/promises";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { readPrivateJson, updatePrivateJson } from "./private-json.js";
import type { ProductPaths } from "./paths.js";

const PROVIDER_PATTERN = /^[a-zA-Z0-9._-]+$/;

export interface StoredProviderAuthSummary {
  provider: string;
  type: string;
}

export interface ProviderAuthStatus {
  authFile: string;
  stored: StoredProviderAuthSummary[];
  environment: string[];
}

function validateProvider(provider: string): string {
  const normalized = provider.trim();
  if (!normalized || !PROVIDER_PATTERN.test(normalized)) {
    throw new Error(`Invalid provider name: "${provider}"`);
  }
  return normalized;
}

/** Save a provider API key in product-owned `auth.json` (`0o600`), independent of `~/.pi/agent`. */
export async function setProviderApiKey(authFile: string, provider: string, apiKey: string): Promise<string> {
  const normalizedProvider = validateProvider(provider);
  const key = apiKey.trim();
  if (!key || /[\r\n]/.test(key)) {
    throw new Error("API key must be a non-empty single-line value");
  }
  await updatePrivateJson(authFile, document => ({
    ...document,
    [normalizedProvider]: { type: "api_key", key },
  }));
  return normalizedProvider;
}

/** Remove stored credentials for a provider from product-owned `auth.json`. */
export async function removeProviderAuth(authFile: string, provider: string): Promise<boolean> {
  const normalizedProvider = validateProvider(provider);
  return updatePrivateJson(authFile, document => {
    if (!Object.hasOwn(document, normalizedProvider)) return undefined;
    delete document[normalizedProvider];
    return document;
  });
}

/** List providers configured in product-owned `auth.json` and via process environment variables. */
export async function listProviderAuth(
  paths: ProductPaths,
  modelRuntime?: ModelRuntime,
): Promise<ProviderAuthStatus> {
  const document = await readPrivateJson(paths.authFile);
  const stored: StoredProviderAuthSummary[] = Object.entries(document)
    .map(([provider, value]) => {
      const type =
        value && typeof value === "object" && "type" in value && typeof (value as { type?: unknown }).type === "string"
          ? (value as { type: string }).type
          : "unknown";
      return { provider, type };
    })
    .sort((left, right) => left.provider.localeCompare(right.provider));

  const storedSet = new Set(stored.map((item) => item.provider));
  let runtime = modelRuntime;
  if (!runtime) {
    // A custom catalog can override the built-in provider authentication rules.
    // Without one, stored IDs are already accounted for and only Pi's built-in checks are needed.
    const custom = await stat(paths.modelsFile).catch(error => {
      if (error.code !== "ENOENT") throw error;
    });
    if (!custom) {
      const { configuredBuiltins } = await import("./builtin-auth.js");
      return { authFile: paths.authFile, stored, environment: await configuredBuiltins(storedSet) };
    }
    const { ModelRuntime } = await import("@earendil-works/pi-coding-agent");
    runtime = await ModelRuntime.create({
      authPath: paths.authFile,
      modelsPath: paths.modelsFile,
      modelsStorePath: paths.modelsStoreFile,
    });
  }

  const knownProviders = new Set<string>([
    ...runtime.getProviders().map((provider) => provider.id),
    ...runtime.getRegisteredProviderIds(),
  ]);
  const environment = [...knownProviders]
    .filter((provider) => !storedSet.has(provider) && runtime.hasConfiguredAuth(provider))
    .sort();

  return { authFile: paths.authFile, stored, environment };
}
