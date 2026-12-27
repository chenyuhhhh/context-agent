import { readdir } from "node:fs/promises";
import { Worker } from "node:worker_threads";
import { withLocalQueue } from "./local-queue.js";
import { MemorySearchIndex, type MemorySearchHit, type SearchMemoryOptions } from "./memory-index.js";
import type { MemoryStore } from "./memory-store.js";

// The measured SQLite write phase reaches ~50 ms at this scale. For small stores the
// thread startup alone costs more than a complete query.
const INTERACTIVE_WORKER_THRESHOLD = 2_000;

export interface SearchRequest {
  root: string;
  project: string;
  options: SearchMemoryOptions;
}

export async function searchMemoryStore(
  store: MemoryStore,
  index: MemorySearchIndex | undefined,
  options: SearchMemoryOptions,
  interactive: boolean,
  signal?: AbortSignal,
): Promise<MemorySearchHit[]> {
  signal?.throwIfAborted();
  if (index) {
    const hits = await index.search(store, options);
    signal?.throwIfAborted();
    return hits;
  }

  if (interactive) {
    const entries = await readdir(store.sessionsDir).catch(() => []);
    if (entries.length >= INTERACTIVE_WORKER_THRESHOLD) {
      // Only one worker per index. Do not block the editor on synchronous FTS writes or
      // let simultaneous searches create an unbounded number of SQLite connections.
      return withLocalQueue(store.searchIndexFile, async () => {
        signal?.throwIfAborted();
        const epoch = await store.readEpoch();
        const hits = await workerSearch({ root: store.globalDir, project: store.projectId, options });
        signal?.throwIfAborted();
        if (epoch !== await store.readEpoch()) throw new Error("Workspace memory was cleared during search");
        return hits;
      });
    }
  }

  const owned = new MemorySearchIndex(store.searchIndexFile);
  try {
    const hits = await owned.search(store, options);
    signal?.throwIfAborted();
    return hits;
  } finally {
    owned.close();
  }
}

function workerSearch(request: SearchRequest): Promise<MemorySearchHit[]> {
  return new Promise((resolve, reject) => {
    // src/memory, dist/memory and the CLI's dist/chunks all live two levels below the package root.
    const worker = new Worker(new URL("../../dist/memory/search-worker.js", import.meta.url), {
      workerData: request,
      // The main thread already reports the experimental SQLite warning at startup.
      execArgv: ["--disable-warning=ExperimentalWarning"],
    });
    let result: MemorySearchHit[] | undefined;
    worker.once("message", hits => { result = hits; });
    let failure: Error | undefined;
    worker.once("error", error => { failure = error; });
    worker.once("exit", code => {
      if (failure) reject(failure);
      else if (code === 0 && result) resolve(result);
      else reject(new Error("Memory search worker exited without returning results"));
    });
  });
}
