#!/usr/bin/env node
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os, { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { MemoryRunner } from "../dist/memory/memory-runner.js";
import {
  renderGroundingAblationMarkdown,
  runGroundingAblationBenchmark,
} from "../dist/evaluation/grounding-ablation.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const live = args.includes("--live");
const trialsIndex = args.indexOf("--trials");
const trialsPerCase = trialsIndex >= 0 ? Number(args[trialsIndex + 1]) : 3;

if (live && !args.includes("--yes")) {
  process.stderr.write("Live grounding ablation makes paid calls; pass --live --yes.\n");
  process.exit(2);
}

let driver;
let tempRoot;
try {
  if (live) {
    tempRoot = await mkdtemp(path.join(os.tmpdir(), "context-agent-grounding-ablation-live-"));
    const authIndex = args.indexOf("--auth-file");
    const piDir = path.join(homedir(), ".pi", "agent");
    const authFile = authIndex >= 0 ? args[authIndex + 1] : path.join(piDir, "auth.json");
    const binding = { provider: "openai-codex", modelId: "gpt-5.6-luna", thinkingLevel: "low" };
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

  const report = await runGroundingAblationBenchmark({ driver, trialsPerCase });
  const markdown = renderGroundingAblationMarkdown(report);
  process.stdout.write(markdown);

  if (live) {
    const outDir = path.join(root, "benchmark-results", "grounding-ablation");
    await mkdir(outDir, { recursive: true });
    await writeFile(path.join(outDir, "latest.json"), `${JSON.stringify(report, null, 2)}\n`);
    await writeFile(path.join(outDir, "latest.md"), markdown);
    await writeFile(path.join(root, "docs", "evaluation", "memory-grounding-ablation.md"), markdown);
  }
} finally {
  if (tempRoot) await rm(tempRoot, { recursive: true, force: true });
}
