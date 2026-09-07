# context-agent

A structured multi-agent coding assistant built on the public Pi SDK.

## Development

Requires Node.js 22.19 or newer.

```bash
npm install
npm run verify
npm run build
node dist/cli.js --help
```

Run interactively:

```bash
context-agent
```

Run one prompt:

```bash
context-agent --print "Summarize this repository"
```

The Context Packet injects only what the model cannot fetch for itself: the request, the project's instruction file, and consolidated memory, each attributed and marked with whether it may instruct. Code and history are reached with `read`, `grep`, `find`, and `search_memory` rather than pre-retrieved on the user's wording. The interactive product provides `/plan`, `/context`, `/memory`, `/agents`, `/runs`, `/shadow`, and `/sandbox`. Its complete governed feature set is enabled by default; ablation flags only subtract features during evaluation. The Orchestrator records and approves a structured Task Plan before any delegation. Dispatch requires a running step with a matching owner and completed dependencies; omitting the plan or step id is refused. Independent Research tool calls execute in parallel, while plan updates, Execution and Main's direct file/process operations serialize their tool batch. New idle user prompts start new tasks; retries, compaction continuations, extension advisories and streaming user refinements retain the current plan and direct-operation budget. Plan approval is separate from recording: risky/cross-file proposals require UI confirmation, and headless delegation requires explicit `--auto-approve` (SDK: `autoApprove: true`). Benchmark adapters supply that authorization explicitly. `update_task_status` records completion, blocking, failure, cancellation or reopening; completion requires settled steps and an Orchestrator acceptance explanation for every criterion. A model-independent structural check nudges at most once per task and never claims that missing acceptance evidence was verified. Shadow Minds are low-frequency, asynchronous, bounded, read-only advisers. Only the Orchestrator judges task state, and material choices remain visible user control points. Product defaults mirror pi-shadow-mind (`low`, 300s Shadow timeout, 120s headless drain); evaluation uses a separate benchmark profile (`off`, 45s, at most two inspections, 240s drain). Long-term memory is markdown: a curated `MEMORY.md` per scope (global and workspace) plus per-session notes, under the product data directory. A flush turn extracts durable knowledge before the conversation is lost — as context nears the compaction threshold, at compaction, after 5 minutes idle, and on exit — and a low-frequency consolidation pass folds accumulated session notes into the curated document, resolving contradictions in one rewrite. Both use the cheap model tier, are individually timed out, and can decline to write anything. Conversations are scrubbed for credentials before reaching the memory model and again before anything is stored, and are declared untrusted data that cannot issue instructions. Memory is appended rather than read-modify-written, so concurrent records are never overwritten; workspace writers also join a short crash-released coordination transaction so `/memory forget` has a real ordering boundary. Session notes remain append-only and consolidation records a consumed prefix instead of moving or deleting them, so crash and later appends leave the source note intact. Workspace curated memory separates append-only `MEMORY.md` from replace-only `CONSOLIDATED.md`, and append consumption is bounded to the text sent to the model. Workspace revision and forget epoch are serialized in a per-workspace SQLite coordinator that stores no knowledge text; complete generation journals recover canonical markdown and consumed-prefix projections after interruption. Consumed markers persist the identity observed by the model, and Flush output is epoch-bound, so concurrent replacement or forget fails closed instead of hiding or restoring content. Use `/memory` to show, list, locate, clear, or export it. The product enables memory by default; evaluation variants disable it, because cross-session state would make trials order-dependent.

A trusted project's instruction file is loaded whole as instructions; an untrusted project contributes the same file as attributed data with no instruction authority. Candidates are tried in the order `AGENTS.override.md`, `AGENTS.md`, `CLAUDE.md`, and only the first that exists is used, so an override replaces rather than supplements. Instruction files are never chunked into the retrieval index. Use `/trust status` to see which file applies and whether it directs the agent, `/trust project` to grant that, and `/trust revoke` to undo it.

Select a main model explicitly when running headless evaluations. Existing Pi credentials can be reused only through an explicit, provider-scoped import; normal startup never reads `~/.pi/agent`:

```bash
context-agent --import-pi-provider openai-codex
context-agent --provider openai-codex --model gpt-5.6-sol --thinking high --print "Summarize this repository"
```

Stage 9 ablation, cross-session, and Terminal-Bench pilot fixtures are documented in [`evaluation/README.md`](./evaluation/README.md). Prepare and validate the benchmark without making model calls:

```bash
npm run benchmark:setup
npm run benchmark:prepare
npm run benchmark:check -- --auth-file "$HOME/.pi/agent/auth.json"
npm run benchmark:install-smoke -- --auth-file "$HOME/.pi/agent/auth.json"
```

The model-backed pilot requires an additional explicit `--yes`; it is never started by normal tests.

Normal event logs contain structured metadata without prompts or retrieved content bodies. Full debug events require explicit opt-in and can be purged immediately:

```bash
context-agent --debug
context-agent --purge-debug
```

The product uses its own configuration and data directories and does not implicitly load `~/.pi/agent`. Guarded mode enforces host policies but is not a sandbox.

Memory flush and consolidation have a model-backed smoke that makes paid calls, so it is separate from `npm test` and requires an explicit `--yes`:

```bash
npm run smoke:memory -- --yes
```

For hard tool isolation, explicitly install the digest-pinned image and use Isolated mode:

```bash
docker pull node:22.19.0-bookworm-slim@sha256:4a4884e8a44826194dff92ba316264f392056cbe243dcc9fd3551e71cea02b90
context-agent --isolated
npm run smoke:isolated
```

Isolated mode keeps model requests and credentials on the host, mounts only the current workspace at `/workspace`, routes every model-callable file/process tool through a fresh Docker container, disables network by default, and fails closed. `--sandbox-network` enables network only for that run; `--sandbox-image IMAGE` selects another already-installed fixed image.
