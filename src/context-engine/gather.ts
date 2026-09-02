import type { ContextCandidate } from "./context-packet.js";

export interface GatherContextOptions {
  current: ContextCandidate[];
  artifacts?: ContextCandidate[];
}

/**
 * Collect the candidates a packet is assembled from.
 *
 * Deliberately no retrieval. An earlier version ran the user's message through BM25 over the code
 * index and the session archive and injected whatever it hit, which searches on the wrong key: "fix
 * this bug" tells an index almost nothing, while the model — after reading the error — knows exactly
 * what to grep for. Pi injects only its context files, and grok-build, despite owning a full hybrid
 * retrieval stack, still exposes memory search as a tool the model calls when it judges it useful.
 *
 * So the packet carries what the model cannot ask for — the request, the project's instructions, and
 * consolidated memory — and everything else is reached through read, grep, find, and search_memory.
 */
export function gatherContext(options: GatherContextOptions): ContextCandidate[] {
  return [...options.current, ...(options.artifacts ?? [])];
}
