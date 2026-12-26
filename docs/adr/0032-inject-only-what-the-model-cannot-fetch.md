# Inject only what the model cannot fetch

The Context Packet carries the current user request, the project's instruction file, and consolidated long-term memory. It performs no retrieval. Code, prior runs, and session history are reached by the model through `read`, `grep`, `find`, and `search_memory` when it judges them relevant.

This supersedes the retrieval half of ADR-0006. That design ran the user's message through BM25 over a chunked code index and the curated session archive and injected the top hits as packet candidates. The premise was that pre-selected evidence beats letting the model look things up, and it does not hold: the query is wrong. "Fix the failing test" carries almost no signal for an index, while the model — having read the failure — knows exactly what to search for. Retrieved chunks also arrived with authority 0.9, second only to the user's own request, so a lexical coincidence outranked consolidated memory.

Both reference implementations reach the same conclusion from opposite starting points. Pi injects its context files and nothing else. grok-build owns a full hybrid retrieval stack — FTS5, embeddings, MMR, temporal decay across three scopes — and still exposes it as `memory_search`/`memory_get` tools whose descriptions tell the model when to call them, including after compaction. Neither pre-selects on the user's behalf.

What the packet keeps is the part retrieval was never providing: every block is attributed with its source and fingerprint, carries an explicit `instruction-authority` flag that only the request and a trusted project's instruction file may set, and is accounted against a per-role budget that `/context` can explain. Assembly, provenance, and authority are the value; guessing is not.

The knowledge index and its FTS5 tables are removed rather than left unused, along with archive search. The archive remains written for inspection and export, and is read as an ordered list. ADR-0013's SQLite retrieval projections therefore no longer exist; the coordination database described in ADR-0031 stores integers only and is unrelated.

Amended by ADR-0038: rules stored in the user's own words also carry instruction authority.
