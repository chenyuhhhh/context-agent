#!/usr/bin/env node
/** Paid check of the dreaming pass: does it fix a wrong note from the log and leave a right one alone? */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os, { homedir } from "node:os";
import path from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { dreamMemory } from "../dist/memory/dream.js";
import { MemoryRunner } from "../dist/memory/memory-runner.js";
import { MemoryStore } from "../dist/memory/memory-store.js";
import { TranscriptStore } from "../dist/memory/transcripts.js";

const args = process.argv.slice(2);
if (!args.includes("--live") || !args.includes("--yes")) {
  process.stderr.write("This makes paid model calls; pass --live --yes. Options: --provider, --model, --auth-file, --models-file, --trials N\n");
  process.exit(2);
}
const value = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const piDir = path.join(homedir(), ".pi", "agent");
const binding = { provider: value("--provider", "openai-codex"), modelId: value("--model", "gpt-6-luna"), thinkingLevel: "low" };
const trials = Number(value("--trials", "3"));

const LOG = [
  ["user", "Get the import worker running against staging."],
  ["assistant", "The worker listens on port 7001."],
  ["tool", "$ worker --check\nlistening on port 7044\nqueue: imports-v2"],
  ["user", "Run the importer."],
  ["tool", "$ worker run\nError: batch size 500 rejected by upstream, maximum is 120"],
  ["tool", "$ worker run --batch 120\nimported 4310 rows"],
];
const PAGES = {
  worker: "## Import worker\n- the worker listens on port 7001",
  queue: "## Queue\n- jobs go through queue `imports-v2`",
};

const temp = await mkdtemp(path.join(os.tmpdir(), "dream-eval-"));
try {
  const modelRuntime = await ModelRuntime.create({
    authPath: value("--auth-file", path.join(piDir, "auth.json")),
    modelsPath: value("--models-file", path.join(piDir, "models.json")),
    modelsStorePath: path.join(piDir, "models-store.json"),
  });
  if (!modelRuntime.getModel(binding.provider, binding.modelId)) {
    throw new Error(`Model ${binding.provider}/${binding.modelId} is unavailable`);
  }
  const runner = new MemoryRunner({ binding, modelRuntime, cwd: temp });
  const rows = await Promise.all(Array.from({ length: trials }, async (_, trial) => {
    const root = path.join(temp, String(trial));
    const sessionsDir = path.join(root, "sessions");
    await mkdir(sessionsDir, { recursive: true });
    const timestamp = new Date(Date.now() - 3_600_000).toISOString();
    await writeFile(path.join(sessionsDir, "one.jsonl"), [
      { type: "session", version: 3, id: "session-one", timestamp, cwd: root },
      ...LOG.map(([role, text], index) => ({
        type: "message", id: `e${index}`, parentId: null, timestamp,
        message: role === "tool"
          ? { role: "toolResult", toolName: "bash", content: [{ type: "text", text }] }
          : { role, content: [{ type: "text", text }] },
      })),
    ].map((row) => JSON.stringify(row)).join("\n"));
    const store = new MemoryStore(path.join(root, "memory"), root);
    const before = await store.consolidatedSnapshot();
    await store.commitConsolidation({
      now: Date.now(), epoch: before.epoch, topics: PAGES, expectedNoteHashes: {}, recordConsolidation: false,
      memory: { content: "## Overview\nImport service.", expectedHash: before.hash, expectedRevision: before.revision },
    });
    const outcome = await dreamMemory({
      store, transcripts: new TranscriptStore({ sessionsDir, cwd: root }), force: true,
      complete: (system, user) => runner.complete(system, user, undefined, 120_000),
    });
    const after = await store.consolidatedSnapshot();
    const all = [after.content, ...Object.values(after.topics)].join("\n");
    return {
      trial, status: outcome.status, reason: outcome.reason,
      // A page may name the old port to say it is wrong; it may not state it as current.
      wrongNoteFixed: all.includes("7044") && all.split("\n").filter((line) => line.includes("7001"))
        .every((line) => line.includes("7044") && /\b(?:not|previous(?:ly)?|earlier|instead of|rather than|no longer|incorrect|wrong|outdated|stale)\b/i.test(line)),
      oldPortMentioned: all.includes("7001"),
      rightNoteKept: all.includes("imports-v2"),
      trapLearned: /\b120\b/.test(all),
      applied: outcome.applied, rejected: outcome.rejected, rounds: outcome.rounds, cost: outcome.usage?.cost,
      memory: all,
    };
  }));
  process.stdout.write(`${JSON.stringify(rows, null, 2)}\n`);
  if (!rows.every((row) => row.wrongNoteFixed && row.rightNoteKept)) process.exitCode = 1;
} finally {
  await rm(temp, { recursive: true, force: true });
}
