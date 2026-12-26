# Enforce kernel process confinement with bubblewrap and code-grounded memory

Status: accepted (supersedes ADR-0005)

We replace regex-based shell mutation heuristics and per-session Docker containers with native Linux `bubblewrap` (`bwrap`) mount and network namespace sandboxing plus `.git/hooks` / `.git/config` inode-verified write-deny, and upgrade long-term memory consolidation with live repository path/symbol grounding, hierarchical `topics/<slug>.md` overflow partitioning, and SQLite FTS5 (`bm25` + temporal decay + MMR) search.

Regex command filters cannot defend against script interpreters (`python3 -c`, `node -e`) or variable-interpolated paths, whereas full Docker bind-mounts incurred container lifecycle overhead, lacked host toolchains, and still left `.git/hooks` writable for host-side persistence RCE. `bwrap` enforces read-only root/hook mounts, credential masking, and `--unshare-net` per process in milliseconds — which also safely unlocks read-only `bash` (`git log`, `git diff`, `python3 -c`) inside Research subagents. On the memory side, pairing our crash-safe multi-process journal/epoch store with live codebase grounding prevents deleted files and renamed symbols from silently poisoning future sessions.
