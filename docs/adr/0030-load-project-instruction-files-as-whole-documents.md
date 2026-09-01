# Load project instruction files as whole documents

`AGENTS.md`, `AGENTS.override.md`, and `CLAUDE.md` are loaded verbatim into the Context Packet's Constraints section and excluded from the knowledge index. In a trusted project they carry instruction authority; in an untrusted one the same files are attributed data with no authority, consistent with ADR-0014. Trust is explicit and per-project, never inferred.

Previously these files were treated as ordinary repository markdown: chunked by heading into the retrieval index and surfaced as code evidence when BM25 happened to match the user's wording. That gave the project's own instructions a lower standing than the source files they describe, admitted them only in fragments, and made their presence depend on vocabulary overlap with the current request. Instruction files are small and already curated, so retrieval adds nothing and partial recall actively misleads.

This gives the `trusted-instruction` source type defined by ADR-0014 its first producer and makes the trust boundary asserted in ADR-0020 real rather than declared. Project instructions still cannot override role contracts, result protocols, credential exclusions, or host safety policy.
