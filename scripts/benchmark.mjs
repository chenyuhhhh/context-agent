#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { homedir, platform } from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const venv = path.join(root, ".benchmark", "venv");
const harbor = path.join(venv, platform() === "win32" ? "Scripts/harbor.exe" : "bin/harbor");
const python = path.join(venv, platform() === "win32" ? "Scripts/python.exe" : "bin/python");
const archive = path.join(root, "release", "context-agent-0.2.0.tgz");
const fixture = JSON.parse(readFileSync(path.join(root, "evaluation/tasks/terminal-bench-pilot.json"), "utf8"));
const allowedVariants = new Set(["pi-baseline", "single-agent", "delegation", "full"]);

function run(command, args, options = {}) {
  process.stdout.write(`+ ${[command, ...args].map((item) => JSON.stringify(item)).join(" ")}\n`);
  const result = spawnSync(command, args, {
    cwd: root,
    stdio: "inherit",
    env: { ...process.env, PYTHONPATH: [root, process.env.PYTHONPATH].filter(Boolean).join(path.delimiter) },
    ...options,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${path.basename(command)} exited with ${result.status}`);
}

function assertHarborSucceeded(jobsDir) {
  if (!existsSync(jobsDir)) throw new Error(`Harbor did not create ${jobsDir}`);
  const results = readdirSync(jobsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(path.join(jobsDir, entry.name, "result.json")))
    .map((entry) => path.join(jobsDir, entry.name, "result.json"))
    .sort((left, right) => statSync(right).mtimeMs - statSync(left).mtimeMs);
  if (results.length === 0) throw new Error(`Harbor produced no job result under ${jobsDir}`);
  const result = JSON.parse(readFileSync(results[0], "utf8"));
  if (Number(result.stats?.n_errored_trials ?? 0) > 0 || Number(result.stats?.n_cancelled_trials ?? 0) > 0) {
    throw new Error(
      `Harbor job contains ${result.stats?.n_errored_trials ?? 0} errored and ${
        result.stats?.n_cancelled_trials ?? 0
      } cancelled trials: ${results[0]}`,
    );
  }
}

function runHarbor(args, jobsDir) {
  run(harbor, args);
  assertHarborSucceeded(jobsDir);
}

function value(args, name, fallback) {
  const index = args.indexOf(name);
  return index < 0 ? fallback : args[index + 1];
}

function setup() {
  mkdirSync(path.dirname(venv), { recursive: true });
  if (!existsSync(python)) run(platform() === "win32" ? "python" : "python3", ["-m", "venv", venv]);
  run(python, ["-m", "pip", "install", "--disable-pip-version-check", "harbor==0.21.0"]);
}

function prepare() {
  run(platform() === "win32" ? "npm.cmd" : "npm", ["run", "verify"]);
  rmSync(path.join(root, "release"), { recursive: true, force: true });
  rmSync(path.join(root, "evaluation", "__pycache__"), { recursive: true, force: true });
  rmSync(path.join(root, "evaluation", "terminal_bench", "__pycache__"), { recursive: true, force: true });
  mkdirSync(path.join(root, "release"), { recursive: true });
  run(platform() === "win32" ? "npm.cmd" : "npm", ["pack", "--pack-destination", "release"]);
  if (!existsSync(archive)) throw new Error(`Benchmark package was not created: ${archive}`);
}

function validateAuth(file) {
  if (!file) throw new Error("Pass --auth-file pointing to a Pi auth.json with openai-codex credentials");
  const resolved = path.resolve(file.replace(/^~(?=$|[\\/])/, homedir()));
  const auth = JSON.parse(readFileSync(resolved, "utf8"));
  if (!auth["openai-codex"]) throw new Error(`${resolved} has no openai-codex credential`);
  return resolved;
}

function harborArgs({
  variant,
  authFile,
  installOnly = false,
  tasks = [fixture.tasks[8]],
  agentTimeoutMultiplier = 1,
  jobsDir,
}) {
  const args = [
    "run",
    ...(installOnly ? ["--install-only"] : []),
    "-d",
    fixture.dataset,
    "-a",
    "evaluation.terminal_bench.harbor_agent:ContextAgentBench",
    "-m",
    "openai-codex/gpt-5.6-sol",
    "--agent-kwarg",
    `variant=${variant}`,
    "--agent-kwarg",
    `seed=${fixture.seeds[0]}`,
    "--agent-kwarg",
    `pi_auth_file=${authFile}`,
    "--artifact",
    "/logs/artifacts",
    "--agent-timeout-multiplier",
    String(agentTimeoutMultiplier),
    "-n",
    "1",
    "-r",
    "2",
    "--retry-include",
    "NonZeroAgentExitCodeError",
    "-y",
    "--jobs-dir",
    jobsDir,
  ];
  for (const task of tasks) args.push("-i", task);
  return args;
}

function check(authFile) {
  if (!existsSync(harbor)) throw new Error("Harbor is not installed; run npm run benchmark:setup");
  if (!existsSync(archive)) throw new Error("Release archive is missing; run npm run benchmark:prepare");
  run(python, [
    "-c",
    "from evaluation.terminal_bench.harbor_agent import ContextAgentBench; print(ContextAgentBench.name())",
  ]);
  run(harbor, [
    ...harborArgs({ variant: "full", authFile, jobsDir: path.join(root, "benchmark-results", "check") }),
    "--print-config",
  ]);
}

const [action = "help", ...args] = process.argv.slice(2);
try {
  if (action === "setup") setup();
  else if (action === "prepare") prepare();
  else if (action === "check") check(validateAuth(value(args, "--auth-file")));
  else if (action === "install-smoke") {
    const authFile = validateAuth(value(args, "--auth-file"));
    check(authFile);
    const jobsDir = path.join(root, "benchmark-results", "install-smoke");
    runHarbor(harborArgs({ variant: "full", authFile, installOnly: true, jobsDir }), jobsDir);
  } else if (action === "pilot") {
    if (!args.includes("--yes")) {
      throw new Error("Pilot makes paid/model-backed calls; repeat with --yes after reviewing the fixed task list");
    }
    const authFile = validateAuth(value(args, "--auth-file"));
    const variants = value(args, "--variants", "pi-baseline,single-agent,full").split(",").filter(Boolean);
    if (variants.some((variant) => !allowedVariants.has(variant))) {
      throw new Error(`Unknown variant in --variants: ${variants.join(",")}`);
    }
    const requestedTasks = value(args, "--tasks", fixture.tasks.join(",")).split(",").filter(Boolean);
    const unknownTasks = requestedTasks.filter((task) => !fixture.tasks.includes(task));
    if (unknownTasks.length) throw new Error(`Tasks are outside the fixed pilot: ${unknownTasks.join(",")}`);
    const agentTimeoutMultiplier = Number(value(args, "--agent-timeout-multiplier", "1"));
    if (!Number.isFinite(agentTimeoutMultiplier) || agentTimeoutMultiplier < 1 || agentTimeoutMultiplier > 4) {
      throw new Error("--agent-timeout-multiplier must be between 1 and 4");
    }
    check(authFile);
    const runId = new Date().toISOString().replaceAll(":", "-");
    const resultsRoot = path.join(root, "benchmark-results", runId);
    for (const variant of variants) {
      const jobsDir = path.join(resultsRoot, variant);
      runHarbor(harborArgs({ variant, authFile, tasks: requestedTasks, agentTimeoutMultiplier, jobsDir }), jobsDir);
    }
    run(process.execPath, [path.join(root, "scripts", "summarize-benchmark.mjs"), resultsRoot]);
  } else {
    process.stdout.write(
      `Usage: node scripts/benchmark.mjs <setup|prepare|check|install-smoke|pilot> [options]\n\n` +
        `  setup          Create .benchmark/venv and install Harbor 0.21.0\n` +
        `  prepare        Verify, build, and pack context-agent\n` +
        `  check          Validate adapter and resolved Harbor config\n` +
        `  install-smoke  Build one task environment and install the adapter (no model call)\n` +
        `  pilot          Run paired tasks; requires --yes and defaults to pi-baseline,single-agent,full\n\n` +
        `Options: --auth-file FILE --variants LIST --tasks LIST --agent-timeout-multiplier N --yes\n`,
    );
  }
} catch (error) {
  process.stderr.write(`benchmark: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
