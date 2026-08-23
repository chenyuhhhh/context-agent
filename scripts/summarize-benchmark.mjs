#!/usr/bin/env node
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { comparePaired, summarizeVariant } from "../dist/evaluation/metrics.js";

const root = path.resolve(process.argv[2] ?? "");
if (!process.argv[2] || !statSync(root, { throwIfNoEntry: false })?.isDirectory()) {
  process.stderr.write("Usage: node scripts/summarize-benchmark.mjs BENCHMARK_RUN_DIRECTORY\n");
  process.exit(1);
}

function files(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const target = path.join(directory, entry.name);
    return entry.isDirectory() ? files(target) : entry.name === "result.json" ? [target] : [];
  });
}
function millis(start, finish) {
  const value = Date.parse(finish ?? "") - Date.parse(start ?? "");
  return Number.isFinite(value) && value >= 0 ? value : 0;
}
function reward(result) {
  const rewards = result.verifier_result?.rewards;
  if (!rewards) return undefined;
  return Number(rewards.reward ?? Object.values(rewards)[0]);
}
function usage(result, trialDirectory) {
  const value = result.agent_result ?? {};
  const cacheReadTokens = Number(value.n_cache_tokens ?? 0);
  const total = {
    inputTokens: Math.max(0, Number(value.n_input_tokens ?? 0) - cacheReadTokens), outputTokens: Number(value.n_output_tokens ?? 0),
    cacheReadTokens, cacheWriteTokens: 0,
    cost: Number(value.cost_usd ?? 0), modelCalls: Number(value.metadata?.model_calls ?? 0),
    toolCalls: Number(value.metadata?.tool_calls ?? 0),
  };
  // Older adapter results were populated before Harbor downloaded product event artifacts.
  // Backfill Shadow usage from those artifacts unless role-aware metadata proves it was already counted.
  if (!value.metadata?.agent_calls) {
    const trajectory = path.join(trialDirectory, "agent", "pi.txt");
    if (statSync(trajectory, { throwIfNoEntry: false })?.isFile()) {
      for (const line of readFileSync(trajectory, "utf8").split("\n")) {
        let event;
        try { event = JSON.parse(line); } catch { continue; }
        const message = event.type === "message_end" ? event.message : undefined;
        if (message?.role !== "toolResult") continue;
        total.modelCalls += Number(message.details?.result?.usage?.modelCalls ?? 0);
      }
    }
  }
  if (!value.metadata?.agent_calls?.["evidence-shadow"] && !value.metadata?.agent_calls?.["completion-shadow"]) {
    const artifacts = path.join(trialDirectory, "artifacts");
    if (statSync(artifacts, { throwIfNoEntry: false })?.isDirectory()) {
      const eventFiles = (function walk(directory) {
        return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
          const target = path.join(directory, entry.name);
          return entry.isDirectory() ? walk(target) : entry.name.endsWith(".jsonl") ? [target] : [];
        });
      })(artifacts);
      for (const eventFile of eventFiles) for (const line of readFileSync(eventFile, "utf8").split("\n")) {
        let event;
        try { event = JSON.parse(line); } catch { continue; }
        if (event.category !== "shadow" || !event.usage) continue;
        total.inputTokens += Number(event.usage.inputTokens ?? 0);
        total.outputTokens += Number(event.usage.outputTokens ?? 0);
        total.cacheReadTokens += Number(event.usage.cacheReadTokens ?? 0);
        total.cacheWriteTokens += Number(event.usage.cacheWriteTokens ?? 0);
        total.cost += Number(event.usage.cost ?? 0);
        total.modelCalls += Number(event.usage.modelCalls ?? 0);
      }
    }
  }
  return total;
}

const trials = files(root).flatMap((file) => {
  const result = JSON.parse(readFileSync(file, "utf8"));
  if (!result.task_name) return [];
  const variant = result.config?.agent?.kwargs?.variant;
  const seed = Number(result.config?.agent?.kwargs?.seed);
  if (!variant || !Number.isSafeInteger(seed)) return [];
  const score = reward(result);
  const infrastructure = result.exception_info != null || result.agent_result == null || result.verifier_result == null;
  return [{
    taskId: result.task_name, seed, variant,
    outcome: infrastructure ? "infrastructure_failure" : score >= 1 ? "success" : "capability_failure",
    verifierPassed: infrastructure ? undefined : score >= 1,
    durationMs: millis(result.started_at, result.finished_at), usage: usage(result, path.dirname(file)),
    infrastructureReason: infrastructure ? String(result.exception_info?.exception_message ?? result.exception_info?.message ?? "missing agent or verifier result") : undefined,
  }];
});
if (trials.length === 0) throw new Error(`No completed Harbor trial results found under ${root}`);
const variants = [...new Set(trials.map((trial) => trial.variant))];
const summaries = variants.map((variant) => summarizeVariant(variant, trials));
const comparisons = variants.includes("pi-baseline") ? variants.filter((variant) => variant !== "pi-baseline").flatMap((variant) => {
  try { return [comparePaired("pi-baseline", variant, trials)]; } catch { return []; }
}) : [];
const output = { generatedAt: new Date().toISOString(), root, trials, variants: summaries, comparisons };
writeFileSync(path.join(root, "summary.json"), `${JSON.stringify(output, null, 2)}\n`, { mode: 0o600 });
const lines = ["# Terminal-Bench summary", "", "| Variant | Success | Infrastructure failures | Cost |", "|---|---:|---:|---:|"];
for (const item of summaries) lines.push(`| ${item.variant} | ${item.success.rate === undefined ? "n/a" : `${(item.success.rate * 100).toFixed(1)}%`} (${item.success.numerator}/${item.success.denominator}) | ${item.infrastructureFailures} | $${item.usage.cost.toFixed(4)} |`);
lines.push("", "## Paired comparisons", "", "| Candidate | Pairs | Difference | 95% bootstrap CI |", "|---|---:|---:|---:|");
for (const item of comparisons) lines.push(`| ${item.candidate} | ${item.pairs} | ${(item.successRateDifference * 100).toFixed(1)} pp | ${(item.bootstrap95[0] * 100).toFixed(1)} – ${(item.bootstrap95[1] * 100).toFixed(1)} pp |`);
writeFileSync(path.join(root, "summary.md"), `${lines.join("\n")}\n`, { mode: 0o600 });
process.stdout.write(`Wrote ${path.join(root, "summary.json")} and summary.md from ${trials.length} trials.\n`);
