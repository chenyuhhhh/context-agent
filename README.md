# context-agent

A high-assurance coding agent harness built on the public Pi SDK (`@earendil-works/pi-coding-agent` `0.84.1`), focused on two engineering pillars:

1. **Deterministic Runtime Assurance & Isolation**:
   - **Linux `bubblewrap` (`bwrap`) Kernel Sandbox**: Millisecond mount + network namespace confinement (`--ro-bind / /`, `--unshare-net`, masked `~/.ssh` / `~/.aws` / `.env` / `auth.json`) with **inode-verified `.git/hooks` & `.git/config` write-deny** (blocking symlink retargeting and hardlink alias escapes while keeping full access to host toolchains).
   - **Parallel Subagent Offloading & Git Worktree Isolation**: Lightweight `delegate_research` (kernel read-only VFS + network-unshared `bash` for safe parallel `git`/`python3` inspection) and `delegate_execution` (`isolation: "worktree"` for concurrent detached Git checkouts + atomic `apply_worktree_run`, or `isolation: "shared"` under heartbeat `ExecutionLease`), with independent runtime verification of `changedFiles` and `toolCallId` exit codes.
   - **Trust-Gated Context Envelope**: Injects only what the model cannot fetch on its own — user request, project instruction file (`AGENTS.override.md` > `AGENTS.md` > `CLAUDE.md`), and curated memory — enforcing `instruction-authority` boundaries (`true` only after explicit `/trust project`).

2. **Crash-Safe, Code-Grounded Long-Term Memory**:
   - **Multi-Process Consistency**: Append-only `MEMORY.md` + atomic `CONSOLIDATED.md` + `topics/<slug>.md` overflow hierarchy, coordinated via `coordination.sqlite` `BEGIN IMMEDIATE` epochs, prefix-hash consumption cursors, and hard-linked generation journals (`SIGKILL`-recoverable, `/memory forget` fence-safe, dual-pass secret redaction).
   - **Live Repository Grounding**: `verifyMemoryGrounding` cross-checks file paths and exported symbols cited in memory against the live workspace — surfacing `<grounding-drift>` warnings in the Context Packet and feeding missing-artifact reports into Consolidation to prune superseded claims.
   - **Hybrid FTS5 Retrieval**: Section-chunked SQLite FTS5 (`bm25`) + exponential temporal decay on pending session notes + MMR diversity re-ranking via `search_memory` and `get_memory`.

---

## Quick Start

Requires Node.js `>=22.19.0` (and `bubblewrap` on Linux for kernel sandboxing).

```bash
npm install
npm run verify
npm run smoke:sandbox
npm run eval:memory
```

Run interactively or one-shot:

```bash
node dist/cli.js --help
node dist/cli.js --sandbox --print "Summarize this repository"
```

Interactive slash commands: `/context`, `/memory [show|topics|grounding|sessions|path|forget|export]`, `/trust [status|project|revoke]`, `/sandbox`, `/agents`, `/runs`.

---

## Empirical Design Decisions (What Was Falsified & Removed)

Every architectural simplification in `0.2.0` is backed by controlled failure reproduction and pilot telemetry (documented in [`docs/adr/`](./docs/adr/) and [`docs/evaluation/`](./docs/evaluation/)):

- **No pre-retrieval on raw user prompts** ([ADR-0032](./docs/adr/0032-inject-only-what-the-model-cannot-fetch.md)): Running BM25 on "fix the failing test" queries the wrong key and polluted context with lexical coincidences; code and deep memory are reached via tools (`read`, `grep`, `find`, `search_memory`, `get_memory`).
- **Policy in Skill, invariants in Harness** ([ADR-0034](./docs/adr/0034-replace-plan-bureaucracy-and-probabilistic-shadows-with-worktree-delegation.md)): Removed the mandatory 6-step `TaskPlan` approval state machine and probabilistic (`1/3 × 0.3`) Shadow review rolls (which consumed >35% of pilot cost and caused drain timeouts/regressions), replacing single-directory mutex bottlenecks with concurrent Git worktrees.
- **Kernel namespaces over regex filters & heavyweight Docker** ([ADR-0035](./docs/adr/0035-enforce-kernel-process-confinement-with-bubblewrap-and-code-grounded-memory.md)): Replaced bypassable regex shell blacklists and slow whole-container bind-mounts with per-command `bwrap` namespaces + `.git/hooks` write-deny.

---

## Evaluation Suites

1. **Cross-Session Memory, Grounding & Security Suite** (9 scenarios: recall, MMR anti-pollution, cross-project isolation, codebase-mutation staleness pruning, contradiction resolution, noise filtering, `NO_REPLY` restraint, hierarchical topic overflow, and secret redaction / prompt-injection immunity — [**9/9 (100%) live benchmark report**](./docs/evaluation/memory-live-benchmark.md)):
   ```bash
   npm run eval:memory
   # Optional live-model run:
   node scripts/memory-eval.mjs --live --yes
   ```
2. **Controlled Code-Grounding Ablation** (`blind` vs `code-grounded` consolidation across silent repository refactors — [**80.0% -> 0.0% stale-reference leak rate & -8.1% cost across N=20 paired live runs**](./docs/evaluation/memory-grounding-ablation.md)):
   ```bash
   npm run eval:grounding
   # Optional live-model paired ablation:
   node scripts/grounding-ablation.mjs --trials 5 --live --yes
   ```
3. **Paired Terminal-Bench Ablation Harness** (`pi-baseline` vs `single-agent` vs `delegation` vs `full` with matched model, thinking level, and seed; paired bootstrap 95% CI):
   ```bash
   npm run benchmark:setup
   npm run benchmark:prepare
   npm run benchmark:check -- --auth-file "$HOME/.pi/agent/auth.json"
   ```

Domain terminology lives in [`CONTEXT.md`](./CONTEXT.md); full architecture specification lives in [`DESIGN.md`](./DESIGN.md).
