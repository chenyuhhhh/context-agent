#!/usr/bin/env node
import { rejudgeRunDirectory } from "../dist/evaluation/rejudge.js";

const args = process.argv.slice(2);
let outDir;
const positionals = [];
for (let i = 0; i < args.length; i += 1) {
  const arg = args[i];
  if (arg === "--out" || arg === "-o") {
    outDir = args[i + 1];
    if (!outDir || outDir.startsWith("-")) {
      console.error("--out requires an output directory path");
      process.exit(1);
    }
    i += 1;
  } else if (arg.startsWith("--out=")) {
    outDir = arg.slice("--out=".length);
    if (!outDir) {
      console.error("--out requires an output directory path");
      process.exit(1);
    }
  } else if (!arg.startsWith("-")) {
    positionals.push(arg);
  }
}
const runDir = positionals[0];

if (!runDir || args.includes("--help") || args.includes("-h")) {
  console.error("Usage: node scripts/rejudge-stress.mjs <run-dir> [--out <output-dir>]");
  console.error(
    "Re-evaluates a single-session or cross-session stress run directory from stored steps[].invocations,",
  );
  console.error(
    "writes report.rejudged.json and report.rejudged.md next to the originals (or into --out without writing to <run-dir>),",
  );
  console.error(
    "and prints old vs new judgeVersion, outcome changes by arm/kind and by trial/kind, and non-rejudgeable rule counts.",
  );
  process.exit(runDir ? 0 : 1);
}

try {
  const result = await rejudgeRunDirectory(runDir, outDir ? { outDir } : undefined);
  console.log(result.summaryText);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
