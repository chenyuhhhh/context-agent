# Evaluation Guide

`context-agent` separates evaluation into two orthogonal suites so cross-session state never contaminates single-task ablations.

## 1. Cross-Session Memory, Grounding & Security Suite

Exercises all 9 memory invariants end-to-end (recall, MMR anti-pollution, cross-project isolation, codebase-mutation staleness pruning, contradiction resolution, noise filtering, `NO_REPLY` restraint, hierarchical `topics/*.md` overflow + FTS5 retrieval, and credential redaction / instruction-authority immunity). Live report: [`docs/evaluation/memory-live-benchmark.md`](../docs/evaluation/memory-live-benchmark.md).

```bash
# Deterministic offline suite (fast, zero API cost):
npm run eval:memory

# Live model-backed suite (requires explicit --yes):
node scripts/memory-eval.mjs --live --yes
```

## 2. Controlled Code-Grounding Ablation (`blind` vs `code-grounded`)

Measures stale-reference leak rate, valid-fact retention, and token/cost overhead when codebase mutations happen outside agent sessions (`deleted-module`, `silent-path-migration`, `removed-exported-symbol`, `deleted-build-script`). Live report: [`docs/evaluation/memory-grounding-ablation.md`](../docs/evaluation/memory-grounding-ablation.md).

```bash
# Deterministic offline paired suite:
npm run eval:grounding

# Live model-backed paired ablation (N=5 trials x 4 scenarios x 2 modes = 40 calls):
node scripts/grounding-ablation.mjs --trials 5 --live --yes
```

## 3. Paired Terminal-Bench 2.1 Ablations (Harbor)

Compares `pi-baseline`, `single-agent`, `delegation`, and `full` under identical main model (`gpt-5.6-sol`, `thinking=high`) and uint32 seed:

```bash
# 1. Explicitly import provider credentials (optional helper):
node dist/cli.js --import-pi-provider openai-codex

# 2. Prepare Harbor venv and release tarball (no model calls):
npm run benchmark:setup
npm run benchmark:prepare
npm run benchmark:check -- --auth-file "$HOME/.pi/agent/auth.json"
npm run benchmark:install-smoke -- --auth-file "$HOME/.pi/agent/auth.json"

# 3. Run paired pilot trials (requires explicit --yes):
npm run benchmark:pilot -- \
  --auth-file "$HOME/.pi/agent/auth.json" \
  --variants pi-baseline,single-agent,full \
  --yes
```
