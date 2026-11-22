#!/usr/bin/env node
import { mkdtemp, rm } from "node:fs/promises";
import os, { homedir } from "node:os";
import path from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { MemoryRunner } from "../dist/memory/memory-runner.js";
import {
  renderMemoryBenchmarkMarkdown,
  runCrossSessionMemoryBenchmark,
} from "../dist/evaluation/memory-eval.js";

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
    const binding = { provider: "openai-codex", modelId: "gpt-5.6-luna", thinkingLevel: "low" };
    const modelRuntime = await ModelRuntime.create({
      authPath: authFile,
      modelsPath: path.join(piDir, "models.json"),
      modelsStorePath: path.join(piDir, "models-store.json"),
    });
    const runner = new MemoryRunner({ binding, modelRuntime, cwd: tempRoot });
    driver = {
      mode: "live-model",
      complete: async (systemPrompt, userMessage) => (await runner.complete(systemPrompt, userMessage)).text,
    };
  }

  const report = await runCrossSessionMemoryBenchmark(driver);
  process.stdout.write(renderMemoryBenchmarkMarkdown(report));
  if (report.passed !== report.total) {
    process.exitCode = 1;
  }
} finally {
  if (tempRoot) await rm(tempRoot, { recursive: true, force: true });
}
