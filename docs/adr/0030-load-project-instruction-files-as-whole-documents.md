# Load project instruction files as whole documents

The project's instruction file is loaded verbatim into the Context Packet's Constraints section. Candidates are tried in the order `AGENTS.override.md`, `AGENTS.md`, `AGENTS.MD`, `CLAUDE.md`, `CLAUDE.MD`, and the first that exists is the only one used — matching Pi's own resource loader, and preserving the point of an override file, which is to replace the instructions it supersedes rather than be applied alongside them. A file too large for its packet allowance is truncated with an in-band notice rather than dropped, since silently ignoring a project's instructions is worse than applying the part that fits.

In a trusted project the file carries instruction authority; in an untrusted one it is attributed data with no authority, consistent with ADR-0014. Trust is explicit and per-project, never inferred, and is granted through `/trust project` after the command shows which file will gain authority.

Previously these files were treated as ordinary repository markdown: chunked by heading into the retrieval index and surfaced as code evidence when BM25 happened to match the user's wording. That gave the project's own instructions a lower standing than the source files they describe, admitted them only in fragments, and made their presence depend on vocabulary overlap with the current request. Instruction files are small and already curated, so retrieval adds nothing and partial recall actively misleads.

This gives the `trusted-instruction` source type defined by ADR-0014 its first producer and makes the trust boundary asserted in ADR-0020 real rather than declared. Project instructions still cannot override role contracts, result protocols, credential exclusions, or host safety policy.
