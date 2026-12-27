import { MemoryStore } from "./app/dist/memory/memory-store.js";
import { MemorySearchIndex } from "./app/dist/memory/memory-index.js";
import { createLocalRunMeasurement } from "./app/dist/agent-runtime/local-measurement.js";
import { buildWorkspaceSensitiveScanIndex } from "./app/dist/tool-policy/sensitive-paths.js";
import { performance } from "node:perf_hooks";
import fs from "node:fs";
import assert from "node:assert/strict";
const root = fs.mkdtempSync(process.cwd() + "/micro-");
async function timed(name, scale, k, fn) {
  const cpu = process.cpuUsage(),
    start = performance.now();
  const res = await fn();
  const ms = performance.now() - start;
  const usage = process.cpuUsage(cpu);
  console.log(
    JSON.stringify({
      name,
      scale,
      k,
      ms,
      cpu: (usage.user + usage.system) / 1000,
      rss: process.memoryUsage().rss,
      res,
    }),
  );
}
for (const scale of ["workspace", "installed"]) {
  const cwd = process.cwd() + "/" + scale,
    measure = createLocalRunMeasurement(cwd);
  for (let k = 0; k < 11; k++) {
    await timed("scan", scale, k, () => {
      const idx = buildWorkspaceSensitiveScanIndex(cwd, {
        collectGitEntries: true,
        collectNestedGitProtected: true,
        collectGitAttributes: true,
      });
      return idx.maskedFileSet.size;
    });
    await timed("snapshots", scale, k, async () => {
      const prev = await measure.begin("r", { task: "inspect" });
      const changes = await measure.changedFiles(prev);
      assert.equal(changes.length, 0);
      return prev.files.size;
    });
  }
}
for (const n of [1, 100, 1000]) {
  const store = new MemoryStore(root, String(n));
  fs.mkdirSync(store.sessionsDir, { recursive: true });
  for (let j = 0; j < n; j++)
    fs.writeFileSync(
      store.sessionsDir + "/s" + j + ".md",
      "# Note " + j + "\n- keyvalue" + j + " marker for release.\n",
    );
  const idx = new MemorySearchIndex(store.searchIndexFile);
  for (let k = 0; k < 11; k++) {
    await timed(k ? "repeat" : "initial", n, k, async () => {
      const hits = await idx.search(store, { query: "keyvalue0" });
      assert(hits.length === 1);
      return hits.length;
    });
    fs.writeFileSync(store.sessionsDir + "/s0.md", "# Note zero\n- keyvalue0 changed version" + k + "\n");
    await timed("one-changed", n, k, async () => {
      const hits = await idx.search(store, { query: "keyvalue0" });
      assert(hits[0].snippet.includes("version" + k));
      return hits.length;
    });
  }
  idx.close();
}
