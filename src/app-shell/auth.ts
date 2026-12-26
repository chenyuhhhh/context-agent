import { randomUUID } from "node:crypto";
import { chmod, mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import path from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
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

async function readAuthDocument(authFile: string): Promise<Record<string, unknown>> {
  try {
    const parsed: unknown = JSON.parse(await readFile(authFile, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("expected a JSON object");
    }
    return parsed as Record<string, unknown>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error(`Cannot read auth file ${authFile}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function writeAuthDocument(authFile: string, data: Record<string, unknown>): Promise<void> {
  await mkdir(path.dirname(authFile), { recursive: true, mode: 0o700 });
  const tempFile = `${authFile}.${randomUUID()}.tmp`;
  const handle = await open(tempFile, "wx", 0o600);
  try {
    try {
      await handle.writeFile(`${JSON.stringify(data, null, 2)}\n`, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await chmod(tempFile, 0o600);
    await rename(tempFile, authFile);
  } catch (error) {
    await unlink(tempFile).catch(() => undefined);
    throw error;
  }
}

/** Save a provider API key in product-owned `auth.json` (`0o600`), independent of `~/.pi/agent`. */
export async function setProviderApiKey(authFile: string, provider: string, apiKey: string): Promise<string> {
  const normalizedProvider = validateProvider(provider);
  const key = apiKey.trim();
  if (!key || /[\r\n]/.test(key)) {
    throw new Error("API key must be a non-empty single-line value");
  }
  const document = await readAuthDocument(authFile);
  document[normalizedProvider] = { type: "api_key", key };
  await writeAuthDocument(authFile, document);
  return normalizedProvider;
}

/** Remove stored credentials for a provider from product-owned `auth.json`. */
export async function removeProviderAuth(authFile: string, provider: string): Promise<boolean> {
  const normalizedProvider = validateProvider(provider);
  const document = await readAuthDocument(authFile);
  if (!(normalizedProvider in document)) return false;
  delete document[normalizedProvider];
  await writeAuthDocument(authFile, document);
  return true;
}

/** List providers configured in product-owned `auth.json` and via process environment variables. */
export async function listProviderAuth(
  paths: ProductPaths,
  modelRuntime?: ModelRuntime,
): Promise<ProviderAuthStatus> {
  const document = await readAuthDocument(paths.authFile);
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
  const runtime =
    modelRuntime ??
    (await ModelRuntime.create({
      authPath: paths.authFile,
      modelsPath: paths.modelsFile,
      modelsStorePath: paths.modelsStoreFile,
    }));

  const knownProviders = new Set<string>([
    ...runtime.getProviders().map((provider) => provider.id),
    ...runtime.getRegisteredProviderIds(),
  ]);
  const environment = [...knownProviders]
    .filter((provider) => !storedSet.has(provider) && runtime.hasConfiguredAuth(provider))
    .sort();

  return { authFile: paths.authFile, stored, environment };
}
