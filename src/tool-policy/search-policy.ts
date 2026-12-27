import { resolveSearchBinary } from "./search-binary.js";
import type { GuardedToolPolicy } from "./guarded-tools.js";
import { resolveToolPathLikePi } from "./path-resolution.js";

export type SearchPolicy = Pick<GuardedToolPolicy, "root" | "externalIsolated" | "checkReadAccess" | "createSensitiveScanIndex">;

/** Authorize before any binary discovery or subprocess. Keep the scan local to this invocation. */
export function authorizeSearchRoot(name: "grep" | "ls" | "find", cwd: string, input: string | undefined, policy: SearchPolicy) {
  const searchPath = resolveToolPathLikePi(cwd, input || ".");
  let scanIndex;
  try {
    scanIndex = policy.createSensitiveScanIndex();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Tool policy denied ${name}: Workspace sensitive-path scan failed (${reason})`);
  }
  const access = policy.checkReadAccess(searchPath, scanIndex);
  if (!access.allowed) throw new Error(`Tool policy denied ${name}: ${access.reason}`);
  return { searchPath, real: access.real, scanIndex };
}

/** Never reuse a scan across a potentially long Pi binary download. */
export async function prepareSearch(
  name: "grep" | "find", cwd: string, input: string | undefined, policy: SearchPolicy, signal?: AbortSignal,
) {
  const root = authorizeSearchRoot(name, cwd, input, policy);
  const resolved = resolveSearchBinary(name === "grep" ? "rg" : "fd");
  if (typeof resolved === "string") return { ...root, executable: resolved };
  const executable = await resolved;
  if (signal?.aborted) throw new Error("Operation aborted");
  if (!executable) {
    const tool = name === "grep" ? "ripgrep (rg)" : "fd";
    throw new Error(`${tool} is not available and could not be downloaded`);
  }
  return { ...authorizeSearchRoot(name, cwd, input, policy), executable };
}
