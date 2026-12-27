import { parentPort, workerData } from "node:worker_threads";
import { MemoryStore } from "./memory-store.js";
import { searchMemoryStore, type SearchRequest } from "./search.js";

const { root, project, options } = workerData as SearchRequest;
const store = new MemoryStore(root, project);
parentPort!.postMessage(await searchMemoryStore(store, undefined, options, false));
