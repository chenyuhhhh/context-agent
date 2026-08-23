import { mkdir } from "node:fs/promises";
import type { ProductPaths } from "./paths.js";

export async function ensureProductDirectories(paths: ProductPaths): Promise<void> {
  await Promise.all(
    [
      paths.configDir,
      paths.guidanceDir,
      paths.shadowsDir,
      paths.dataDir,
      paths.sessionsDir,
      paths.logsDir,
      paths.leasesDir,
      paths.cacheDir,
    ].map((path) => mkdir(path, { recursive: true, mode: 0o700 })),
  );
}
