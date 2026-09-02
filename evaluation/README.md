# Evaluation

Stage 9 evaluates fixed variants under the same task, seed, main model, Pi version, image, timeout, and resources.

## Fixed model configuration

The checked-in `configs/openai-codex.json` contains benchmark model identities and thinking levels only—never credentials; `configs/openai-codex-product.json` is the auditable product counterpart. Benchmark Shadows use `off`/45s/two inspections/240s drain, while normal product Shadows use `low`/300s/proportional inspection/120s drain. Pi credentials remain in product-owned storage. Explicitly import only the selected provider:

```bash
context-agent --import-pi-provider openai-codex
```

This copies the `openai-codex` entry from `~/.pi/agent/auth.json` into context-agent's private `auth.json`; normal startup never reads Pi configuration implicitly.

## Variants

```text
pi-baseline
+ delegation
+ context
+ Shadow
full
```

`src/evaluation/adapter.ts` creates deterministic headless command cells. `pi-baseline` invokes Pi without extensions or user resources. Product feature gates are active runtime behavior: delegation adds governed Research/Execution tools, context adds the ephemeral attributed packet, and Shadow adds seeded, turn-level Evidence advisory plus one asynchronous Completion advisory with bounded headless drain; only the Orchestrator judges task state. Long-term memory is disabled in every variant: a flush writes session notes that a later trial would read, which would make trials order-dependent and their usage non-comparable. There is deliberately no `memory` variant — it would be indistinguishable from `context` — and memory is measured by the cross-session suite instead. Ordinary product runs enable memory; the two feature sets are defined separately so the benchmark's restriction cannot reach users. Local commands use Isolated mode; Harbor uses its externally managed task Docker boundary. Trial results distinguish `capability_failure` from `infrastructure_failure`; infrastructure failures are excluded from capability denominators.

## Cross-session suite

`tasks/cross-session.json` defines eight required classes: correct recall, irrelevant pollution, cross-project isolation, exclusion correctness, contradiction resolution, noise resistance, incorrect inference, and memory cost. These are deterministic fixtures and do not call paid models during `npm test`.

Because the ablation variants disable long-term memory, this suite runs under its own configuration with a dedicated data directory per trial, and its results are not merged into the ablation summary. Trials recorded before the memory rewrite are not comparable with later ones: the `full` variant no longer includes flush calls or their cost.

## Terminal-Bench pilot

`tasks/terminal-bench-pilot.json` fixes ten Terminal-Bench 2.1 pilot tasks and one shared seed. The benchmark commands pin Harbor 0.21.0 and Pi 0.84.1:

```bash
npm run benchmark:setup
npm run benchmark:prepare
npm run benchmark:check -- --auth-file "$HOME/.pi/agent/auth.json"
npm run benchmark:install-smoke -- --auth-file "$HOME/.pi/agent/auth.json"

# Model-backed: review the fixed tasks before confirming expenditure.
npm run benchmark:pilot -- \
  --auth-file "$HOME/.pi/agent/auth.json" \
  --variants pi-baseline,full \
  --yes
```

The runner sets `PYTHONPATH`, builds the npm archive, resolves `terminal-bench/terminal-bench-2-1`, runs trials sequentially, and writes Harbor jobs plus unified `summary.json`/`summary.md` under `benchmark-results/`. Add other fixed variants through `--variants`.

Do not alter task timeout or resources. Harbor's task Docker container is the externally managed hard isolation boundary, so the adapter uses `--external-isolated` rather than attempting unsupported nested Docker. Local, non-Harbor evaluation commands continue to use the product's fresh-container `--isolated` backend. The adapter transfers only the selected OpenAI Codex credential when explicit `pi_auth_file` is supplied.

## Artifacts and metrics

`EvaluationArtifactStore` writes:

```text
<results>/<run-id>/
  manifest.json
  trials.jsonl
  summary.json
  summary.md
```

The summary includes verifier success, paired difference, seeded bootstrap 95% CI, token/cost/model/tool totals, duration, context metrics, Shadow metrics, completion reopens, and infrastructure-failure counts. Benchmark product runs explicitly enable the isolated seven-day debug log so artifacts retain agent exchanges needed for diagnosis: user input, Orchestrator visible output/tool requests, delegated assignments/Context Packets/typed results, and Shadow review inputs/reports/delivery. Reasoning and credentials are never recorded. Normal non-debug product logs continue to omit正文 fields.
