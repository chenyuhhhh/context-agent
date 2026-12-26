#!/usr/bin/env node
// Merge completed trials from several compaction-stress run directories into one report, so that
// arms run separately (for example a Codex CLI arm and the product arms) can be compared on the
// same probe instances. Nothing is re-run and nothing is re-judged: every trial keeps the verdicts
// stored in its own run directory.
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  loadCompletedTrials,
  parseCompareSpecs,
  renderStressMarkdown,
  summarizeStress,
} from "../dist/evaluation/compaction-stress.js";

const args = process.argv.slice(2);
const runDirs = [];
let compareArg = "";
let outDir = "";
let armFilter;
for (let i = 0; i < args.length; i += 1) {
  const arg = args[i];
  if (arg === "--compare") compareArg = args[++i] ?? "";
  else if (arg === "--out") outDir = args[++i] ?? "";
  else if (arg === "--arms") armFilter = new Set((args[++i] ?? "").split(",").map((name) => name.trim()).filter(Boolean));
  else if (arg === "--help" || arg === "-h") runDirs.length = 0;
  else if (arg.startsWith("-")) throw new Error(`Unknown option: ${arg}`);
  else runDirs.push(path.resolve(arg));
}
if (runDirs.length < 2 || !compareArg) {
  process.stderr.write(
    "Usage: node scripts/merge-stress-runs.mjs --compare candidate:reference[,…] [--arms a,b,c] [--out <dir>] <run-dir> <run-dir> [...]\n",
  );
  process.exit(2);
}

const comparisons = parseCompareSpecs(compareArg);
const trials = [];
const sources = [];
const seenIds = new Map();
for (const runDir of runDirs) {
  const loaded = (await loadCompletedTrials(runDir)).filter((trial) => !armFilter || armFilter.has(trial.arm));
  for (const trial of loaded) {
    const previous = seenIds.get(trial.id);
    if (previous) throw new Error(`Trial ${trial.id} is present in both ${previous} and ${runDir}`);
    seenIds.set(trial.id, runDir);
    trials.push(trial);
  }
  sources.push({ runDir, trials: loaded.length });
}
if (trials.length === 0) throw new Error("No completed trials found");

// Verdicts are only comparable when the probe and the judge are the same on both sides.
const distinct = (pick) => [...new Set(trials.map(pick).map((value) => String(value)))];
for (const [label, pick] of [
  ["probeVersion", (trial) => trial.probeVersion],
  ["judgeVersion", (trial) => trial.judgeVersion],
  ["split", (trial) => trial.split],
]) {
  const values = distinct(pick);
  if (values.length !== 1) throw new Error(`Cannot merge: trials disagree on ${label} (${values.join(", ")})`);
}

const arms = distinct((trial) => trial.arm);
for (const pair of comparisons) {
  for (const arm of [pair.candidateArm, pair.baselineArm]) {
    if (!arms.includes(arm)) throw new Error(`--compare arm "${arm}" has no trials (arms present: ${arms.join(", ")})`);
  }
}

const perArm = arms.map((arm) => {
  const own = trials.filter((trial) => trial.arm === arm);
  const of = (pick) => [...new Set(own.map(pick).map((value) => String(value)))].join(" | ");
  return {
    arm,
    trials: own.length,
    runtime: of((trial) => trial.runtime),
    modelId: of((trial) => trial.modelId),
    thinkingLevel: of((trial) => trial.thinkingLevel),
    codeFingerprint: of((trial) => String(trial.codeFingerprint ?? "").slice(0, 12)),
  };
});

const numericBudgets = (values) =>
  values.map((value) => (value === "unbounded" ? "unbounded" : Number(value))).sort((a, b) => (a === "unbounded" ? -1 : b === "unbounded" ? 1 : b - a));
const report = summarizeStress(trials, {
  arms,
  comparisons,
  modelId: distinct((trial) => trial.modelId).join(" | "),
  thinkingLevel: distinct((trial) => trial.thinkingLevel).join(" | "),
  keepRecentTokens: trials[0].keepRecentTokens ?? 0,
  budgets: numericBudgets(distinct((trial) => trial.budget)),
  variants: distinct((trial) => trial.variantId),
  trialsPerCell: Math.max(...trials.map((trial) => trial.trial)),
  probeVersion: trials[0].probeVersion,
  judgeVersion: trials[0].judgeVersion,
});

const header = [
  "# Merged compaction-stress report",
  "",
  "Trials below come from separate runs and keep the verdicts stored in their own run directory. Arms are paired on (variant, trial, budget), which fixes the probe instance; they were not interleaved in time.",
  "",
  "| Arm | Trials | Runtime | Model | Thinking | Code fingerprint |",
  "| --- | ---: | --- | --- | --- | --- |",
  ...perArm.map((row) => `| ${row.arm} | ${row.trials} | ${row.runtime} | ${row.modelId} | ${row.thinkingLevel} | ${row.codeFingerprint} |`),
  "",
  "Sources:",
  ...sources.map((source) => `- ${source.runDir} (${source.trials} trial(s) used)`),
  "",
  "",
].join("\n");
// The single-run renderer lists every trial whose code fingerprint differs from the first one and
// prints one run-level runtime. In a merged report both are expected to differ per arm and are
// already in the table above, so the per-trial list is folded into one line.
const body = renderStressMarkdown(report)
  .split("\n")
  .filter((line) => !/^  - `[^`]+`: codeFingerprint: /.test(line))
  .map((line) => (/^- Runtime: /.test(line) ? "- Runtime: per arm, see the table above" : line))
  .map((line) =>
    /^- Mismatched trials \(\d+\):$/.test(line)
      ? `${line.slice(0, -1)} — code fingerprints differ between source runs (expected for a merge; per-arm fingerprints are in the table above).`
      : line,
  )
  .join("\n");
const markdown = header + body;

if (outDir) {
  const resolved = path.resolve(outDir);
  await mkdir(resolved, { recursive: true });
  await writeFile(path.join(resolved, "report.json"), `${JSON.stringify({ sources, perArm, report }, null, 2)}\n`);
  await writeFile(path.join(resolved, "report.md"), markdown);
}
process.stdout.write(markdown);
