import { mkdir } from "node:fs/promises";
import type { ProductPaths } from "./paths.js";

export async function ensureProductDirectories(paths: ProductPaths): Promise<void> {
  const dirs = [
    paths.configDir,
    paths.guidanceDir,
    paths.dataDir,
    paths.sessionsDir,
    paths.logsDir,
    paths.leasesDir,
    paths.memoryDir,
    paths.cacheDir,
    paths.worktreesDir,
  ];
  await Promise.all(dirs.map((directory) => mkdir(directory, { recursive: true, mode: 0o700 })));
}
