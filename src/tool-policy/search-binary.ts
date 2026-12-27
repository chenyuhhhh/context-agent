import which from "which";
import { existsSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { getAgentDir, getPackageDir } from "@earendil-works/pi-coding-agent";

export type PiEnsureToolFn = (tool: "rg" | "fd", silent?: boolean) => Promise<string | null | undefined>;

let cachedPiEnsureToolPromise: Promise<PiEnsureToolFn | undefined> | undefined;

/**
 * Dynamically load Pi's internal `ensureTool` helper so guarded `grep`/`find` preserve Pi's
 * automatic binary acquisition (`rg`/`fd`) when not installed locally.
 */
export async function loadPiEnsureTool(): Promise<PiEnsureToolFn | undefined> {
  if (!cachedPiEnsureToolPromise) {
    cachedPiEnsureToolPromise = (async () => {
      try {
        const packageDir = getPackageDir();
        const candidatePaths = [
          path.join(packageDir, "dist", "utils", "tools-manager.js"),
          path.join(packageDir, "utils", "tools-manager.js"),
        ];
        const modulePath = candidatePaths.find((candidate) => existsSync(candidate));
        if (!modulePath) return undefined;
        const mod = (await import(pathToFileURL(modulePath).href)) as { ensureTool?: PiEnsureToolFn };
        return typeof mod.ensureTool === "function" ? mod.ensureTool : undefined;
      } catch {
        return undefined;
      }
    })();
  }
  return cachedPiEnsureToolPromise;
}

/** Respect explicit overrides and Pi's managed bin directory before probing the system. */
export function resolveSearchBinary(tool: "rg" | "fd", ensureTool?: PiEnsureToolFn): string | Promise<string | null> {
  const override = process.env[tool === "rg" ? "CONTEXT_AGENT_RG_BINARY" : "CONTEXT_AGENT_FD_BINARY"]?.trim();
  if (override && existsSync(override)) return override;

  const localPath = path.join(getAgentDir(), "bin", process.platform === "win32" ? tool + ".exe" : tool);
  if (existsSync(localPath)) return localPath;

  for (const name of tool === "rg" ? ["rg"] : ["fd", "fdfind"]) {
    const executable = which.sync(name, { nothrow: true });
    if (executable) return executable;
  }
  return acquireSearchBinary(tool, ensureTool);
}

async function acquireSearchBinary(tool: "rg" | "fd", ensureTool?: PiEnsureToolFn): Promise<string | null> {
  try {
    const acquire = ensureTool ?? await loadPiEnsureTool();
    return (await acquire?.(tool, true)) || null;
  } catch {
    return null;
  }
}
