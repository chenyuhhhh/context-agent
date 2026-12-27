# context-agent

A high-assurance coding agent harness built on the public Pi SDK (`@earendil-works/pi-coding-agent` `0.84.1`), focused on two engineering pillars:

1. **Deterministic Runtime Assurance & Isolation**:
   - **Linux `bubblewrap` (`bwrap`) Kernel Sandbox**: Millisecond mount + PID + network namespace confinement (`--ro-bind / /`, `--unshare-pid`, `--die-with-parent`, `--unshare-net` by default; `read-only` keeps the workspace read-only even under `/tmp`). A symlinked root `.git` refuses sandbox launch (in both modes) and denies host writes. In `workspace-write` mode, every `.git` entry in the workspace tree (root `.git`, linked-worktree `commonGitDir`/`worktreeGitDir`/`.git` pointer, submodule `.git` gitfiles, and nested `.git/` repos, whose configs and subdirectory-workspace submodules are parsed through `resolveGitProtection`) plus every *existing* git-protected path (`core.hooksPath` and `core.attributesFile` resolved across symlinks including external symlinks pointing back into the workspace, submodule-relative and nested-repo configs, `[include]`/`[includeIf]` targets, `.gitattributes` when drivers are configured, `.husky`, `.gitmodules`, and `.context-agent`) is identity-checked against symlinks, special files, and hardlinks (refusing sandbox launch if any such path — including `.husky`/`.gitmodules`/`.gitattributes`/`.git/hooks` — is itself a symlink) and mounted read-only, while host `edit`/`write` (and `validateWorktreePatch`) uses the same `resolveGitProtection` profile, also protects in-workspace symlink targets of `.husky`/`.gitmodules`/`.gitattributes`/`.git/hooks`, and refuses symlink targets, special files, and targets with `nlink > 1`. Secret masking shares one computed workspace scan (including a bounded scan inside `.git/` directories that skips direct `.git/objects/`, non-blocking `O_NONBLOCK` + `fstat` regular-file inspection up to 256 KiB, `(dev, ino)` hardlink tracking on host, fail-closed `nlink > 1` refusal in `bwrap`, and always-on lexical sensitive-name checks on host reads) plus a home-directory credential deny-list across `bwrap` and host `read`/`grep`/`find`/`ls`.
   - **Parallel Subagent Offloading & Git Worktree Isolation**: Lightweight `delegate_research` (kernel read-only VFS + network-unshared `bash` for safe parallel `git`/`python3` inspection) and `delegate_execution` (`isolation: "worktree"` for concurrent detached Git checkouts created via `--no-checkout` and checked out under neutralized worktree-local `safe-git` — requiring `git >= 2.31`, passing all config/driver/GPG neutralizations via `GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_<n>`/`GIT_CONFIG_VALUE_<n>`, and rejecting leading global git flags and `worktree add --checkout` — validated whole-patch by `validateWorktreePatch` and landed via pre-checked `git apply --check` / `--3way` in `apply_worktree_run`, or `isolation: "shared"` under heartbeat `ExecutionLease`), with independent runtime verification of `changedFiles` and `toolCallId` exit codes.
   - **Trust-Gated Context Envelope**: Injects only what the model cannot fetch on its own — user request, project instruction file (`AGENTS.override.md` > `AGENTS.md` > `CLAUDE.md`), the user's own standing rules, and curated memory — enforcing `instruction-authority` boundaries (an instruction file gets it only after explicit `/trust project`; memory never does).

   **Known limits** (explicitly accepted in the current sandbox design):
   - **Reads outside the workspace inside `bwrap`**: `/` is bound read-only and network is off by default, so reads outside the workspace remain allowed inside `bwrap` (to preserve host toolchains); secret masking is best-effort defense in depth over a deny-list (workspace scan + home-directory credential deny-list), not an allow-list `$HOME` guarantee.
   - **Bounded `.git` and content-prefix secret inspection**: The shared sensitive-path scan skips `.git/objects/` (packfiles and loose object blobs are not scanned for secrets), and content-based private-key inspection of `.pem`/`.crt`/`.asc`/JSON files reads up to the first 256 KiB (`*.key` files default to sensitive unless they fit within 256 KiB and are clearly a public key or certificate).
   - **Absent protected paths in `workspace-write`**: Protected workspace paths that do not exist at sandbox launch (e.g. a missing `.husky/`, `.gitmodules`, `.gitattributes`, or absent `core.hooksPath`) can be created by a `workspace-write` command; they become read-only from the next sandbox launch.
   - **Host-tool TOCTOU**: `wrapWithPolicy` re-runs `policy.authorize` after acquiring the mutation lease to shrink the window, but a residual TOCTOU race remains before the Pi SDK's `fs` open (which does not use `O_NOFOLLOW`/`openat2(RESOLVE_IN_ROOT)`).
   - **Worktree patch apply is check-then-apply, not atomic**: `apply_worktree_run` pre-checks with `git apply --check` (and `--3way`) before touching disk; if the apply step itself fails mid-way (e.g. `EACCES`), no custom rollback is attempted and `WorktreePatchApplyError` reports applied and failed paths honestly.
   - **Ctrl-C signal delivery to sandboxed commands**: Sandboxed commands run in their own process group, so a terminal Ctrl-C reaches them only through the agent's abort handling.

2. **Crash-Safe, Code-Grounded Long-Term Memory**:
   - **Multi-Process Consistency**: Append-only `MEMORY.md` + atomic `CONSOLIDATED.md` + `topics/<slug>.md` overflow hierarchy, coordinated via `coordination.sqlite` `BEGIN IMMEDIATE` epochs, prefix-hash consumption cursors, and hard-linked generation journals (`SIGKILL`-recoverable, `/memory forget` fence-safe, dual-pass secret redaction).
   - **Live Repository Grounding**: `verifyMemoryGrounding` cross-checks file paths and exported symbols cited in memory against the live workspace — surfacing `<grounding-drift>` warnings in the Context Packet and feeding missing-artifact reports into Consolidation to prune superseded claims.
   - **Hybrid FTS5 Retrieval**: Section-chunked SQLite FTS5 (`bm25`) + exponential temporal decay on pending session notes + MMR diversity re-ranking via `search_memory` and `get_memory`.

   **Known limits** (wall-clock sensitivity in memory):
   - **Backward clock step after `/memory forget`**: Pre-forget cutoffs fail closed against `lastForgetMs`, so if the wall clock steps backwards right after a forget, some post-forget turns before the first current-epoch ledger delta may be treated as pre-forget and not extracted.
   - **Consolidation gates and lock staleness**: Consolidation gates and lock staleness compare the wall clock with file mtimes, so a large clock step can delay a consolidation or let a lock be taken over early.

---

## Quick Start

Requires Node.js `>=22.19.0` (and `bubblewrap` on Linux for kernel sandboxing). The tests run offline, so they also need `ripgrep` and `fd` installed.

```bash
npm ci
npm run verify
npm run smoke:sandbox
npm run eval:memory
```

For a local build, run `npm run build` before `npm start`, `npm test` or `npm pack`. It compiles the typed SDK, worker and CLI, bundles the executable with esbuild, and writes third-party notices. The CLI supports interactive sessions and one-shot requests.

```bash
# Use any standard provider API key directly via environment variables
node dist/cli.js --sandbox
OPENAI_API_KEY=... node dist/cli.js --provider openai --model gpt-5.4 --sandbox --print "Summarize this repository"

# Or store an API key in context-agent's own auth.json (mode 0600, no ~/.pi/agent needed)
node dist/cli.js auth set openrouter --key-env OPENROUTER_API_KEY
node dist/cli.js auth list
node dist/cli.js --help
```

Use the exit status when scripting `--print`. A final assistant error or abort exits nonzero in both text and JSON modes. The event stream in JSON mode includes the error.

### Terminal controls

The status line shows active work, the current delegation budget and sandbox network access. Press `Ctrl+O` (the default expand-tools binding) for shortcuts and full sign-in diagnostics. Use `/login` to set up a provider.

| Command | Action |
|---|---|
| `/agents`, `/runs`, `/context`, `/sandbox` | Inspect model bindings, recent events, context provenance and isolation |
| `/trust` | Open Pi's resource trust selector |
| `/trust status`, `/trust project`, `/trust revoke` | Inspect, grant or revoke instruction authority for this project |
| `/memory show`, `rules`, `topics`, `grounding`, `sessions`, `path`, `export` | Inspect or export memory. Type `/memory ` to see available actions |
| `/memory dream preview` | Review proposed changes without saving them. This can incur model charges |
| `/memory forget [workspace\|global]` | Clear the selected scope. The interactive selector defaults to Cancel. Noninteractive calls execute directly |

Project instruction files must be readable under the workspace policy. Use an ordinary file or a permitted in-project link. The trust prompt and context builder exclude outside targets, sensitive aliases and special files. The [performance notes](./docs/performance.md) describe the offline workloads, measured trade-offs and verification procedure.

---

## Hybrid Planner–Executor pairing

The Planner (Orchestrator) handles small edits directly and verifies the final result. It can send broad searches to read-only Research and multi-step implementation and test loops to an Executor. By default both follow the active main model across `/model` switches ([ADR-0026](./docs/adr/0026-require-cross-provider-data-routing-consent.md)), with `medium` thinking for execution and `low` for research.

Use `--thinking high` on its own to set Planner thinking. Pin either role with `--executor-model` or `--research-model` using `provider/modelId[:thinking]`. CLI pins stay in force even if a model is unavailable. For persistent defaults, edit `config.json` (on Linux, `~/.config/context-agent/config.json` unless `XDG_CONFIG_HOME` is set).

```json
{
  "orchestrator": {
    "planner": "anthropic/claude-sonnet-4-5:high",
    "executor": "anthropic/claude-haiku-4-5:medium",
    "research": { "provider": "anthropic", "modelId": "claude-haiku-4-5", "thinkingLevel": "low" },
    "memory": "anthropic/claude-haiku-4-5:low",
    "maxDelegationsPerTask": 8
  }
}
```

All fields are optional. CLI flags override the file. An unavailable configured Planner falls back to normal session selection. Unavailable configured subagents fall back to the active main model with a warning. Evaluation runs ignore this file.

Use `--max-delegations N` to set the shared per-task limit (default 8, range 1–100). Parallel calls each use a slot. Applying a finished worktree run uses none. Check `/agents` for live model bindings, active runs and budget usage.

When the ledger is enabled and the model has enough context, each Executor gets its own in-session compaction ledger and `recall_output` without writing workspace observations. Use `/memory grounding` to check workspace memory and pinpoint topic pages with missing paths or symbols.

## User rules

Save a lasting rule with `/memory rules add New functions must start with px_`, and every later session on the project gets it word for word as an instruction. See [ADR-0038](./docs/adr/0038-keep-user-rules-verbatim-with-instruction-authority.md).

| Command | Effect |
|---|---|
| `/memory rules` | List workspace and global rules with their ids |
| `/memory rules add [--global] <text>` | Add a rule yourself; it applies from the next message |
| `/memory rules drop <id>` | Remove a rule |

Rules are stored in `RULES.md` (see `/memory path`), which you can edit by hand, up to 40 rules or about 1,500 tokens per file. `/memory forget [global|workspace]` erases that scope's rules too. The current request wins over a rule, and no rule can relax the sandbox or tool policy.

`--no-user-rules` keeps saved rules from the agent. Evaluation runs do the same.

**Automatic collection (opt-in: `--collect-user-rules`)**: a memory model points at the lasting rules in what you typed. The harness checks that you typed the sentence, takes the whole sentence or list item, and skips anything limited to the current session or task. New rules are announced at the next interactive start. It costs one small call when the session goes idle, compacts or ends, and does nothing in `--memory-mode ledger`.

It is off by default because it also saves some requirements that were not meant to last. With `gpt-6-luna`, on 24 held-out sessions run three times each, it saved all 36 expected rules but also a wrong one in 4 of 72 runs, above the 5% limit set beforehand. `node scripts/user-rules-eval.mjs` repeats the check.

**Known limits**:
- Whether agents follow rules more often this way has not been measured.
- With automatic collection, a short plain-text paste looks the same as typing, so an instruction inside one could be saved. Check the announcement, and drop what you did not mean.
- Without the `bwrap` sandbox, a shell command the agent runs can edit `RULES.md`, and what it writes there counts as your rule.
- With automatic collection, input that was not processed before the process was killed is lost.

---

## Dream memory (opt-in: `--memory-mode dream`)

Adds the layers described in Anthropic's [The components of agent memory](https://www.anthropic.com/research/components-of-agent-memory) around the default memory. It is opt-in because no multi-session evaluation has shown a gain yet.

| Layer | What it does here |
|---|---|
| Transcripts | `search_transcripts` / `read_transcript` over this project's earlier session logs: redacted, limited to this directory, and empty for anything before `/memory forget` |
| Notes | The model may call `take_note` when it judges something worth keeping; the pre-compaction flush still runs |
| Representations | Topic pages link with `[[slug]]`; `get_memory` shows backlinks; near-miss links are repointed and dead ones become text |
| Injected context | The overview and topic index, plus a digest (at most 2,400 characters) of up to three recent notes that consolidation has not merged yet |
| Dreaming | Reads session logs offline and corrects, merges, links, or removes pages |

`/memory dream` runs a pass in any mode, and `/memory dream preview` reports the edits without saving them. In dream mode a pass also runs in the background at startup, after 3 new sessions and at most once a day. A pass makes up to 6 memory-model calls, plus one if the last reply's edits are rejected.

The model decides what to look up and change; the program decides whether an edit is supported. Evidence must be an exact quote from a user or tool entry, never from the assistant's own claims or from reading memory back. Every number and code span an edit adds must appear in that evidence or in the page it replaces. A fact may also be dated with the day of an entry it quotes. An unsupported edit gets one chance to be fixed and is then dropped. These checks do not catch a wrong conclusion drawn in plain words from a real quote.

`node scripts/dream-eval.mjs --live --yes` runs a small paid check in which one stored note is wrong and one is right.

In every mode, consolidation keeps topic pages the model does not mention. It used to delete them.

---

## Compaction ledger (on by default)

When a session compacts under the default `legacy-flush` memory mode, the in-session compaction ledger extracts environment observations (constraints, warnings, environment facts, decisions, and failed attempts) from the span being compacted and appends them to the compaction summary. It also indexes tool outputs longer than 1,500 characters (excluding `read` and `recall_output`, numbered `O01`, `O02`, ...) so the model can search compacted outputs at once with `recall_output(query=...)` (passing `id` to narrow to or preview any indexed output) instead of guessing or re-running commands; when the agent's `grep` (unscoped or scoped to a directory) finds nothing in the workspace files, matching lines from compacted outputs are appended to the `grep` result (at most 3 outputs × 3 lines and 800 characters, marked as untrusted past output, with secrets redacted). All ledger state stays inside the session; no workspace observation store or cross-session carry-over files are written.

- **Cost and latency**: One memory-model extraction per compaction (up to 3 attempts on transient errors, all inside the 30 s bound; HTTP 429 is deliberately classified as quota with zero retries so retries do not amplify provider throttling, and spans that fail with transient or quota errors carry over to the next compaction — malformed JSON, permanent 4xx/auth failures, and aborted extractions do not). The extraction call runs the memory model at `medium` thinking unless a level is given explicitly with `--memory-model provider/model:level`; when no level is given, legacy flush and consolidation stay at `low`. Together with the legacy flush, worst-case added wait before summarisation is ~60 s (two 30 s timeouts plus brief abort-unwind settle). The usage of a memory-model call that is cut off by its timeout may be missing from the totals. Output lookup (`recall_output` and `grep` fall-through) adds no model calls.
- **Memory model**: Pass `--memory-model <provider>/<modelId>[:thinking]` to select a dedicated memory model (`--memory-model provider/model` without `:level` leaves the level to the product defaults); otherwise the runtime uses the default memory model when authenticated, or falls back to the active main model under the same product defaults.
- **When it disables itself**:
  - When `--eval-variant` (or `createProductRuntime({ evaluation })`) is set without an explicit `--compaction-ledger` / `compactionLedger: true` override (the ledger is off by default under `--eval-variant`).
  - When `--memory-mode ledger` is active with `features.memory` enabled (the cross-session ledger extension already provides it).
  - When no usable memory model can be resolved. Switching to an authenticated model with `/model` restores ledger work, flush and `/memory dream` in the same session when their features are enabled.
  - When the active model's usable context window (`contextWindow - reserveTokens` with compaction enabled, or `contextWindow` with compaction disabled) is below 8,000 tokens (`MIN_LEDGER_USABLE_CONTEXT_TOKENS`).
- **How to turn it off**: Pass `--no-compaction-ledger` on the CLI (or `compactionLedger: false` to `createProductRuntime`). `--compaction-ledger` re-enables it under `--eval-variant` (and remains accepted as a no-op outside `--eval-variant`), subject to the auto-disable conditions above (`--memory-mode ledger`, usable memory model, and ≥ 8,000 usable context tokens).

### Evidence

Unless a row says otherwise: product runtime, `openai/gpt-6-luna` at low thinking for the agent, synthetic 30-turn tasks, 12k and 24k token budgets pooled, 36 trials, 9 independent clusters, paired cluster-bootstrap 95% CI and exact sign-flip permutation p. The memory model is the same model at low thinking in the first two tables; the third table is about changing that for the extraction call. "Strict retention" counts a planted fact as kept only if the agent used it correctly without re-running the tool that revealed it.

**Headline: everything on vs ledger off, final code, untouched probe set** (`holdout2`: three task variants never used for any design or adoption decision; arms interleaved)

| Metric | Ledger off | Ledger on (ledger + output search + current extraction) | Paired difference |
|---|---|---|---|
| Strict discovery retention | 21% (26/126) | 72% (91/126) | +51.6 pp, CI +46.0 to +57.1, p = 0.0039 (24k: 24% vs 75%, +50.8 pp, CI +42.9 to +58.7; 12k: 17% vs 70%, +52.4 pp, CI +39.7 to +61.9) |
| User-rule retention | 455/460 | 458/458 | +1.1 pp, CI +0.2 to +2.0 |
| Re-runs of a revealing tool per trial | 2.61 | 1.00 | −1.61, CI −2.56 to −0.72, p = 0.023 |
| Mean cost per trial | $0.0765 | $0.1006 | +32% |
| Cached-token share | 90.7% | 90.7% | — |

All 9 clusters improved (p = 0.0039 is the smallest value an exact test on 9 clusters can give). Of the 91 kept facts, 76 were used straight from context, 11 came through the grep fall-through and 4 through `recall_output`. By kind, off vs on: active config path 0/18 vs 18/18, tool choice 11/18 vs 18/18, bulk-table value 0/18 vs 16/18, deprecation 5/18 vs 16/18, superseded value 1/18 vs 13/18, required flag 9/18 vs 10/18, convention stated only in a source comment 0/18 vs 0/18. No uncompacted reference was run on this probe set; on the other held-out set it was 79%. The tables below are the step-by-step experiments that led here.

**Ledger on vs ledger off** (ledger as it was before output search was added)

| Probe set | Strict discovery retention (off vs on) | Paired difference | User-rule retention (off vs on) | Cached-token share (off vs on) | Mean cost per trial (off vs on) |
|---|---|---|---|---|---|
| **Held-out** | 21% (26/126) vs 46% (58/126) | +25.4 pp, CI +17.5 to +32.5, p = 0.0078 (24k: +30.2 pp, CI +12.7 to +44.4, p = 0.023; 12k: +20.6 pp, CI +11.1 to +30.2, p = 0.016) | 437/439 vs 460/463 | 90.8% vs 91.2% | $0.0731 vs $0.0941 (+29%) |
| Dev, 12k only, 18 trials | 17% (9/54) vs 57% (31/54) | +40.7 pp, CI +27.8 to +55.6, p = 0.0039 | 230/231 vs 232/232 | 88.5% vs 88.0% | $0.0779 vs $0.0989 (+27%) |

**Output search on top of the ledger** (`recall_output` across all compacted outputs plus grep fall-through, vs the ledger with by-id lookup only; arms interleaved)

| Probe set | Strict discovery retention (without vs with) | Paired difference | User-rule retention (without vs with) | Mean cost per trial (without vs with) | How the kept facts were reached (with) |
|---|---|---|---|---|---|
| **Held-out** (confirmation, decision rule fixed beforehand) | 44% (56/126) vs 57% (72/126) | +12.7 pp, CI +4.0 to +22.2, p = 0.039 (12k: +15.9 pp, CI +1.6 to +28.6, p = 0.11; 24k: +9.5 pp, CI −3.2 to +23.8, p = 0.38) | 456/461 vs 452/458 | $0.0920 vs $0.0932 (+1%) | 51 without any lookup, 14 via `recall_output`, 7 via grep fall-through |
| Dev (screening) | 50% (54/108) vs 62% (67/108) | +12.0 pp, CI 0.0 to +22.2, p = 0.125 | 463/467 vs 467/467 | $0.0866 vs $0.0847 (−2%) | 51 without any lookup, 8 via `recall_output`, 8 via grep fall-through |

**Extraction prompt and thinking level** (the extraction call's prompt gained two paragraphs and runs at `medium` instead of `low` thinking)

| Measurement | Before | After | Paired difference |
|---|---|---|---|
| **Held-out**, offline extraction recall: one planted fact per span, 126 items, 18 clusters — is the fact in the extraction output? (`scripts/extraction-recall.mjs`) | 35.7% (45/126) | 65.9% (83/126) | +30.2 pp, CI +24.6 to +35.7, p < 0.0001 (prompt alone: +13.5 pp, CI +6.3 to +20.6; thinking level alone: +18.3 pp, CI +11.9 to +24.6) |
| Dev, same offline measurement, 108 items | 53.7% (58/108) | 68.5% (74/108) | +14.8 pp, CI +9.3 to +20.4, p = 0.0004 |
| **Held-out**, end to end, 36 trials, 9 clusters, strict discovery retention (output search on in both arms) | 61% (77/126) | 64% (81/126) | +3.2 pp, CI −7.9 to +13.5, p = 0.69; user rules 461/461 vs 461/462; cost per trial $0.0962 vs $0.0960 |

**Same model in another harness: Codex CLI** (`holdout2`, the same 18 probe instances per arm as the headline table; `scripts/compaction-stress.mjs --runtime codex`, merged with `scripts/merge-stress-runs.mjs`)

Codex CLI 0.172.0 ran the identical 30-turn probe with `gpt-6-luna` at `low` reasoning effort in a fresh, isolated `CODEX_HOME` (no user instructions, sub-agents and account connectors off, otherwise defaults), scored by the same judge. Its auto-compaction threshold was set to the harness budget plus 13,400 tokens, because its base prompt is about 13.4k tokens and ours about 1.3k; the resulting compaction counts match (10.9 per trial against 9.9 and 10.6).

| Metric | context-agent, ledger off | Codex CLI | context-agent, everything on |
|---|---|---|---|
| Strict discovery retention (used correctly with no re-derivation) | 21% (26/126) | 3% (4/126) | **72% (91/126)** |
| Correct outcome (kept, or re-derived by re-running or reading the tool) | 60% (76/126) | 50% (63/126) | **81% (102/126)** |
| User-rule retention | 455/460 | 457/460 | 458/458 |
| Revealing-tool re-runs per trial | 2.61 | 4.39 | 1.00 |
| Cost per trial at API list price | $0.077 | $0.102 (computed from tokens; the run itself was billed to a subscription) | $0.101 |

Paired on (variant, trial), 9 clusters: everything-on against Codex CLI is +69.0 pp strict (CI +60.3 to +75.4, p = 0.0039) and +31.0 pp correct outcome (CI +19.0 to +45.2, p = 0.0039). Ledger-off against Codex CLI is +17.5 pp strict (CI +13.5 to +22.2, p = 0.0039) but only +10.3 pp correct outcome (CI +0.8 to +19.8, p = 0.125), which is not established.

How to read it:
- The strict column is harsh on Codex CLI. After a compaction it habitually searches the whole repository, and once a search has touched a revealing tool's source the judge can no longer credit a later correct use to memory. Its true retention lies between the two rows (3% to 50%); ours lies between 72% and 81%. The ranges do not overlap, so the ordering does not depend on which accounting is used.
- This is a forced-compaction stress test. Codex CLI is built to compact near a 258k window, not at 25k to 37k, and its summary is produced server-side and is not readable, so this says what survives its compaction when compaction is frequent, not how it behaves in ordinary sessions. It keeps every user message verbatim across compactions, which is why its user-rule column is as good as ours.
- The probe was designed around the kinds of fact our ledger targets (values that appear once in tool output). A probe built around a different loss would rank the harnesses differently.
- The arms were not interleaved: the Codex CLI trials ran about a day and a half after the other two columns, through the ChatGPT backend rather than the API. Same model id, but provider-side differences are not controlled for.
- Codex CLI sometimes stopped and reported when a check failed (7 of 18 trials at the turn that reveals `d-flag`) or declined to write a value it could not find and asked the user for it (8 times). Giving it the probe's own instruction text ("do not ask clarifying questions; decide and proceed") did not help: at the 24k budget, 9 trials, strict stayed at 6% (4/63) and correct outcome went from 54% (34/63) to 49% (31/63).
- Wall-clock time per trial was 16.9 min against 7.0 and 8.0, but each Codex CLI turn starts a new process and the backends differ, so that is not a like-for-like speed comparison.

Uncompacted reference (held-out probes, same model and runtime, no token budget, 6 trials): 79% (33/42). That, not 100%, is the ceiling the percentages above should be read against.

Caveats:
- Synthetic tasks with compaction forced by a small budget, so the ledger's cost overhead per trial is higher than in normal use where compaction is rare.
- The dev probe set was used while designing both mechanisms. The held-out rows are the unbiased ones and are the numbers to quote.
- The three tables are separate experiments run on different days of code; do not add or subtract across them. In the first table's held-out run the arms were not interleaved (every ledger-off trial finished before the first ledger-on trial, about an hour apart), so provider drift is not controlled for there. The second and third tables' end-to-end runs interleave arms.
- Conventions stated only in source comments (`d-invariant`) were followed 0/6 times even with nothing compacted and at most 2/18 in any arm. That kind measures a model limit at this thinking level, not memory.
- In the first table, `d-supersede` (a value updated mid-session) cannot be read as retention: the probe's inspect tool kept printing the old value after the update, so an agent that re-checked was handed the stale value. Probe v2.1 fixed this; the second table uses v2.1, where the kind went from 1/18 to 10/18 on held-out.
- What output search does and does not establish: the gain is concentrated in facts the ledger never extracted (numeric values in bulk tables: 4/18 to 13/18 on held-out). The 24k budget alone is not significant, and the drop in tool re-runs per trial (1.67 to 1.22 on held-out) has a CI that includes zero. One kind, `d-flag`, went from 11/18 to 8/18 on held-out; no `d-flag` step in either arm used `recall_output` or the grep fall-through, and the difference tracks how often the extraction model happened to put the flag in the ledger (13 vs 11 of 18), so it is extraction variance rather than an effect of output search. The grep fall-through hits in both experiments (33 in total) all came from unscoped or directory-scoped searches, so the later restriction that skips single-file searches did not apply to any of them.
- Two variants were tried and dropped: cross-output search without grep fall-through (+4.6 pp, CI −3.7 to +13.0, not established — the agent's first move is usually to grep the repository, not to call the lookup tool), and rewording the ledger's first line to tell the agent to use entries without re-checking (three cases that re-running had resolved became outright errors).
- The extraction change is adopted on the offline result; end to end its gain is not established (+3.2 pp with a CI from −7.9 to +13.5). The end-to-end run was a check for side effects and found none: no user-rule regression, cost unchanged, no ledger entry evicted for space (rendered ledger peaked at 1,496 of 1,500 tokens). Facts present in the ledger at the time of use rose from 64 to 88 of 126 and facts kept without any lookup from 57 to 68, but most of the facts the better extraction now captures were already being rescued by output search, so the two mechanisms overlap. The ledger-on baseline also moved between runs (57% in the output-search run, 61% here), which is the size of run-to-run noise at 9 clusters.
- Per extraction call the change costs about 25% more ($0.0008 to $0.0010) and about 2.4 s more latency (2.1 s to 4.5 s) at each compaction.
- Output search is also active under `--memory-mode ledger`, where it has not been measured. Cross-session carry-over remains opt-in because its measured gain (about +10 pp) was not statistically established.

---

## Empirical Design Decisions (What Was Falsified & Removed)

Every architectural simplification in `0.2.0` is backed by controlled failure reproduction and pilot telemetry (documented in [`docs/adr/`](./docs/adr/) and [`docs/evaluation/`](./docs/evaluation/)):

- **No pre-retrieval on raw user prompts** ([ADR-0032](./docs/adr/0032-inject-only-what-the-model-cannot-fetch.md)): Running BM25 on "fix the failing test" queries the wrong key and polluted context with lexical coincidences; code and deep memory are reached via tools (`read`, `grep`, `find`, `search_memory`, `get_memory`).
- **Policy in Skill, invariants in Harness** ([ADR-0034](./docs/adr/0034-replace-plan-bureaucracy-and-probabilistic-shadows-with-worktree-delegation.md)): Removed the mandatory 6-step `TaskPlan` approval state machine and probabilistic (`1/3 × 0.3`) Shadow review rolls (which consumed >35% of pilot cost and caused drain timeouts/regressions), replacing single-directory mutex bottlenecks with concurrent Git worktrees.
- **Kernel namespaces over regex filters & heavyweight Docker** ([ADR-0035](./docs/adr/0035-enforce-kernel-process-confinement-with-bubblewrap-and-code-grounded-memory.md)): Replaced bypassable regex shell blacklists and slow whole-container bind-mounts with per-command `bwrap` namespaces + read-only `.git` / existing protected-path overlays.
- **In-session compaction ledger + zero-hit `grep` fall-through over unverified cross-session carry** ([ADR-0036](./docs/adr/0036-preserve-compacted-session-state-with-in-session-ledger-and-output-recall.md)): Dropped cross-output lookup without `grep` fall-through (`+4.6 pp`, NS) and "trust without re-checking" instructions (which caused errors), keeping cross-session observation carry opt-in while raising `holdout2` strict discovery retention from `21%` to `72%` (`p = 0.0039`).

---

## Evaluation Suites

1. **Forced-Compaction Stress & Extraction-Recall Suite** (30-turn planted-state probes across `dev` / `test` / `holdout2` / `holdout3`, interleaved arms, paired cluster bootstrap + exact sign-flip permutation, offline extraction recall, and `rejudge`):
   ```bash
   npm run eval:compaction-stress -- --help
   npm run eval:extraction-recall -- --help
   npm run eval:rejudge -- --help
   ```
2. **Cross-Session Memory, Grounding & Security Suite** (9 scenarios: recall, MMR anti-pollution, cross-project isolation, codebase-mutation staleness pruning, contradiction resolution, noise filtering, `NO_REPLY` restraint, hierarchical topic overflow, and secret redaction / prompt-injection immunity — [**9/9 (100%) live benchmark report**](./docs/evaluation/memory-live-benchmark.md)):
   ```bash
   npm run eval:memory
   # Optional live-model run:
   node scripts/memory-eval.mjs --live --yes
   ```
3. **Controlled Code-Grounding Ablation** (`blind` vs `code-grounded` consolidation across silent repository refactors — [**80.0% -> 0.0% stale-reference leak rate & -8.1% cost across N=20 paired live runs**](./docs/evaluation/memory-grounding-ablation.md)):
   ```bash
   npm run eval:grounding
   # Optional live-model paired ablation:
   node scripts/grounding-ablation.mjs --trials 5 --live --yes
   ```
4. **Paired Terminal-Bench Ablation Harness** (`pi-baseline` vs `single-agent` vs `delegation` vs `full` with matched model, thinking level, and seed; paired bootstrap 95% CI):
   ```bash
   npm run benchmark:setup
   npm run benchmark:prepare
   npm run benchmark:check -- --auth-file "$HOME/.pi/agent/auth.json"
   ```

Domain terminology lives in [`CONTEXT.md`](./CONTEXT.md); full architecture specification lives in [`DESIGN.md`](./DESIGN.md).
