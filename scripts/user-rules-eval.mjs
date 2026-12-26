#!/usr/bin/env node
/**
 * Paid check of user-rule extraction: does it save the lasting rules a user typed, and nothing else?
 *
 * Drives the real extension, so a pick counts only once the harness has checked it and RULES.md holds it.
 *
 *   node scripts/user-rules-eval.mjs --set main|holdout --out results.json --live --yes
 *     [--trials 3] [--cost-cap 0.5] [--provider P --model M --models-file F --auth-file F] [--key-file F]
 */
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os, { homedir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { HOLDOUT, MAIN } from "./user-rules-cases.mjs";

const piDir = path.join(homedir(), ".pi", "agent");
const { values: args } = parseArgs({
  options: {
    set: { type: "string", default: "main" },
    out: { type: "string" },
    trials: { type: "string", default: "3" },
    "cost-cap": { type: "string", default: "0.5" },
    provider: { type: "string", default: "openai-codex" },
    model: { type: "string", default: "gpt-6-luna" },
    "models-file": { type: "string", default: path.join(piDir, "models.json") },
    "auth-file": { type: "string", default: path.join(piDir, "auth.json") },
    "key-file": { type: "string" },
    live: { type: "boolean", default: false },
    yes: { type: "boolean", default: false },
  },
});
const cases = { main: MAIN, holdout: HOLDOUT }[args.set];
const trials = Number(args.trials);
const costCap = Number(args["cost-cap"]);
if (!cases || !(trials > 0) || !(costCap > 0)) throw new Error("bad --set, --trials or --cost-cap");
console.log(`${args.set}: ${cases.length} sessions x ${trials}, ${args.provider}/${args.model}, cap $${costCap}`);
if (!args.live || !args.yes || !args.out) {
  console.log("This makes paid model calls; pass --out FILE --live --yes to run it.");
  process.exit(2);
}
if (args["key-file"]) {
  // The key stays out of argv, where any local process could read it.
  if (((await stat(args["key-file"])).mode & 0o077) !== 0) throw new Error("key file must not be readable by others (chmod 600)");
  process.env.OPENAI_API_KEY = (await readFile(args["key-file"], "utf8")).trim();
}

const { ModelRuntime } = await import("@earendil-works/pi-coding-agent");
const { MemoryRunner } = await import("../dist/memory/memory-runner.js");
const { MemoryStore } = await import("../dist/memory/memory-store.js");
const { addUserRule, readUserRules } = await import("../dist/memory/user-rules.js");
const { createUserRulesExtension } = await import("../dist/memory/user-rules-extension.js");

const temp = await mkdtemp(path.join(os.tmpdir(), "user-rules-eval-"));
const modelRuntime = await ModelRuntime.create({
  authPath: args["auth-file"],
  modelsPath: args["models-file"],
  modelsStorePath: path.join(temp, "models-store.json"),
});
if (!modelRuntime.getModel(args.provider, args.model)) throw new Error(`${args.provider}/${args.model} is unavailable`);
const runner = new MemoryRunner({
  binding: { provider: args.provider, modelId: args.model, thinkingLevel: "low" }, modelRuntime, cwd: temp,
});

let spent = 0;
async function runSession(item, trial, attempt) {
  const root = path.join(temp, `${item.id}-${trial}-${attempt}`);
  await mkdir(root, { recursive: true });
  const store = new MemoryStore(path.join(root, "memory"), root);
  for (const text of item.saved ?? []) await addUserRule(store, "workspace", { text, now: new Date(Date.now() - 86_400_000) });

  const handlers = new Map();
  const work = [];
  let event;
  let reply;
  let ms;
  createUserRulesExtension({
    store, sessionId: "eval",
    runner: {
      complete: async (...call) => {
        const started = performance.now();
        const result = await runner.complete(...call);
        ms = Math.round(performance.now() - started);
        reply = result.text;
        return result;
      },
    },
    track: (promise) => (work.push(promise), promise),
    onEvent: (value) => { event = value; },
  })({ on: (name, handler) => handlers.set(name, handler) });
  for (const text of item.messages) await handlers.get("input")({ text, source: "interactive" });
  // Compaction and shutdown send the same request; this one has the longer time limit.
  handlers.get("session_before_compact")();
  await Promise.all(work);
  spent += event?.usage?.cost ?? 0;

  const now = (await readUserRules(store, "workspace")).map((rule) => rule.text);
  const added = now.filter((text) => !(item.saved ?? []).includes(text));
  const has = (parts, text) => (parts ?? []).some((part) => text.includes(part));
  return {
    id: item.id, trial, attempt, status: event?.status ?? "none", error: event?.error, ms, cost: event?.usage?.cost, reply, added,
    rejected: event?.rejected,
    missed: (item.keep ?? []).filter((part) => !added.some((text) => text.includes(part))),
    wrong: added.filter((text) => !has(item.keep, text) && !has(item.repeats, text) && !has(item.allow, text)),
    repeated: added.filter((text) => has(item.repeats, text)),
    ...(item.replaces ? { oldRuleGone: !now.includes(item.replaces) } : {}),
  };
}

const rows = [];
const failures = [];
const queue = Array.from({ length: trials }, (_, trial) => cases.map((item) => ({ item, trial }))).flat();
let stopped = false;
try {
  await Promise.all(Array.from({ length: 6 }, async () => {
    for (let job = queue.shift(); job && !stopped; job = queue.shift()) {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        if (spent >= costCap) { stopped = true; break; }
        const row = await runSession(job.item, job.trial, attempt);
        // An unreadable reply is the product's own failure; anything else is the provider's and is retried.
        if (row.status === "completed" || row.reply !== undefined) { rows.push(row); break; }
        failures.push(row);
        await new Promise((resolve) => setTimeout(resolve, 2_000 * (attempt + 1)));
      }
    }
  }));
} finally {
  await rm(temp, { recursive: true, force: true });
}

const byId = new Map(cases.map((item) => [item.id, item]));
const sum = (values) => values.reduce((total, value) => total + value, 0);
const expected = sum(rows.map((row) => byId.get(row.id).keep?.length ?? 0));
const times = rows.map((row) => row.ms).sort((a, b) => a - b);
const wrongIds = rows.filter((row) => row.wrong.length > 0).map((row) => row.id);
const summary = {
  set: args.set, model: `${args.provider}/${args.model}`, planned: cases.length * trials, scored: rows.length,
  stoppedAtCostCap: stopped, providerFailures: failures.length, unreadableReplies: rows.filter((row) => row.status !== "completed").length,
  costUsd: Number(spent.toFixed(4)),
  wrongSessions: wrongIds.length,
  wrongSessionRate: wrongIds.length / rows.length,
  repeatedlyWrong: [...new Set(wrongIds)].filter((id) => wrongIds.filter((other) => other === id).length >= 2),
  criticalWrong: [...new Set(wrongIds)].filter((id) => byId.get(id).critical),
  expectedRules: expected,
  savedRules: expected - sum(rows.map((row) => row.missed.length)),
  recall: 1 - sum(rows.map((row) => row.missed.length)) / expected,
  oldRuleReplaced: `${rows.filter((row) => row.oldRuleGone).length}/${rows.filter((row) => row.oldRuleGone !== undefined).length}`,
  repeatedSessions: rows.filter((row) => row.repeated.length > 0).length,
  carriedRequest: `${rows.filter((row) => byId.get(row.id).carries && row.missed.length === 0).length}/${rows.filter((row) => byId.get(row.id).carries).length}`,
  latencyMs: { median: times[Math.floor(times.length / 2)], max: times.at(-1), over15s: times.filter((ms) => ms > 15_000).length },
};
await mkdir(path.dirname(path.resolve(args.out)), { recursive: true });
await writeFile(args.out, `${JSON.stringify({ summary, rows, failures }, null, 2)}\n`);
console.log(JSON.stringify(summary, null, 2));
