#!/usr/bin/env node
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os, { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { MemoryRunner } from "../dist/memory/memory-runner.js";
import {
  renderMemoryBenchmarkMarkdown,
  runCrossSessionMemoryBenchmark,
} from "../dist/evaluation/memory-eval.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const live = args.includes("--live");

if (live && !args.includes("--yes")) {
  process.stderr.write("Live model memory benchmark makes paid calls; pass --live --yes.\n");
  process.exit(2);
}

let driver;
let tempRoot;
try {
  if (live) {
    tempRoot = await mkdtemp(path.join(os.tmpdir(), "context-agent-live-mem-eval-"));
    const authIndex = args.indexOf("--auth-file");
    const piDir = path.join(homedir(), ".pi", "agent");
    const authFile = authIndex >= 0 ? args[authIndex + 1] : path.join(piDir, "auth.json");
    const modelIndex = args.indexOf("--model");
    const modelId = modelIndex >= 0 ? args[modelIndex + 1] : "gpt-5.6-luna";
    const providerIndex = args.indexOf("--provider");
    const provider = providerIndex >= 0 ? args[providerIndex + 1] : "openai-codex";
    const binding = { provider, modelId, thinkingLevel: "low" };
    const modelRuntime = await ModelRuntime.create({
      authPath: authFile,
      modelsPath: path.join(piDir, "models.json"),
      modelsStorePath: path.join(piDir, "models-store.json"),
    });
    if (!modelRuntime.getModel(binding.provider, binding.modelId)) {
      throw new Error(`Model ${binding.provider}/${binding.modelId} is unavailable`);
    }
    const runner = new MemoryRunner({ binding, modelRuntime, cwd: tempRoot });
    driver = {
      mode: "live-model",
      modelId: `${binding.provider}/${binding.modelId}`,
      complete: async (systemPrompt, userMessage) => runner.complete(systemPrompt, userMessage),
    };
  }

  const report = await runCrossSessionMemoryBenchmark(driver);
  const markdown = renderMemoryBenchmarkMarkdown(report);
  process.stdout.write(markdown);

  if (live) {
    const resultsDir = path.join(root, "benchmark-results", "memory-live");
    await mkdir(resultsDir, { recursive: true });
    await writeFile(path.join(resultsDir, "latest.json"), `${JSON.stringify(report, null, 2)}\n`);
    await writeFile(path.join(resultsDir, "latest.md"), markdown);
    await writeFile(path.join(root, "docs", "evaluation", "memory-live-benchmark.md"), markdown);
  }

  if (report.passed !== report.total) {
    process.exitCode = 1;
  }
} finally {
  if (tempRoot) await rm(tempRoot, { recursive: true, force: true });
}
