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

function runHarbor(args, jobsDir, { allowTrialErrors = false } = {}) {
  run(harbor, args);
  try {
    assertHarborSucceeded(jobsDir);
  } catch (error) {
    if (!allowTrialErrors) throw error;
    process.stderr.write(`warning: ${error instanceof Error ? error.message : String(error)}\n`);
  }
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

function defaultAuthFile() {
  const candidate = path.join(homedir(), ".local", "share", "context-agent", "auth.json");
  return existsSync(candidate) ? candidate : undefined;
}

function defaultModelsStoreFile() {
  const candidate = path.join(homedir(), ".local", "share", "context-agent", "models-store.json");
  return existsSync(candidate) ? candidate : undefined;
}

function providerOfSpec(spec) {
  if (!spec || !spec.includes("/")) return undefined;
  return spec.split("/", 1)[0].trim() || undefined;
}

function validateAuth(file, requiredProviders) {
  const target = file ?? defaultAuthFile();
  if (!target) throw new Error("Pass --auth-file pointing to an auth.json with credentials for the chosen provider");
  const resolved = path.resolve(target.replace(/^~(?=$|[\\/])/, homedir()));
  const auth = JSON.parse(readFileSync(resolved, "utf8"));
  for (const provider of requiredProviders) {
    if (!auth[provider]) throw new Error(`${resolved} has no ${provider} credential`);
  }
  return resolved;
}

function harborArgs({
  variant,
  authFile,
  modelsStoreFile,
  model = "openai-codex/gpt-5.6-sol",
  thinking = "high",
  executorModel,
  researchModel,
  memoryModel,
  compactionLedger = false,
  maxDelegations,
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
    model,
    "--agent-kwarg",
    `variant=${variant}`,
    "--agent-kwarg",
    `seed=${fixture.seeds[0]}`,
    "--agent-kwarg",
    `thinking=${thinking}`,
    "--agent-kwarg",
    `pi_auth_file=${authFile}`,
    ...(modelsStoreFile ? ["--agent-kwarg", `models_store_file=${modelsStoreFile}`] : []),
    ...(executorModel ? ["--agent-kwarg", `executor_model=${executorModel}`] : []),
    ...(researchModel ? ["--agent-kwarg", `research_model=${researchModel}`] : []),
    ...(memoryModel ? ["--agent-kwarg", `memory_model=${memoryModel}`] : []),
    ...(compactionLedger ? ["--agent-kwarg", "compaction_ledger=true"] : []),
    ...(maxDelegations ? ["--agent-kwarg", `max_delegations=${maxDelegations}`] : []),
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

function check(runConfig) {
  if (!existsSync(harbor)) throw new Error("Harbor is not installed; run npm run benchmark:setup");
  if (!existsSync(archive)) throw new Error("Release archive is missing; run npm run benchmark:prepare");
  run(python, [
    "-c",
    "from evaluation.terminal_bench.harbor_agent import ContextAgentBench; print(ContextAgentBench.name())",
  ]);
  run(harbor, [
    ...harborArgs({ ...runConfig, variant: "full", jobsDir: path.join(root, "benchmark-results", "check") }),
    "--print-config",
  ]);
}

function parseRunConfig(args) {
  const model = value(args, "--model", "openai-codex/gpt-5.6-sol");
  const mainProvider = providerOfSpec(model);
  if (!mainProvider) throw new Error("--model must be <provider>/<modelId>");
  const thinking = value(args, "--thinking", "high");
  const executorModel = value(args, "--executor-model");
  const researchModel = value(args, "--research-model");
  const memoryModel = value(args, "--memory-model");
  const compactionLedger = args.includes("--compaction-ledger");
  const maxDelegations = value(args, "--max-delegations");
  const modelsStoreFileRaw = value(args, "--models-store-file");
  const modelsStoreFile = modelsStoreFileRaw
    ? path.resolve(modelsStoreFileRaw.replace(/^~(?=$|[\\/])/, homedir()))
    : defaultModelsStoreFile();
  const requiredProviders = [
    ...new Set([mainProvider, providerOfSpec(executorModel), providerOfSpec(researchModel), providerOfSpec(memoryModel)].filter(Boolean)),
  ];
  const authFile = validateAuth(value(args, "--auth-file"), requiredProviders);
  return {
    authFile,
    modelsStoreFile,
    model,
    thinking,
    executorModel,
    researchModel,
    memoryModel,
    compactionLedger,
    maxDelegations,
  };
}

const [action = "help", ...args] = process.argv.slice(2);
try {
  if (action === "setup") setup();
  else if (action === "prepare") prepare();
  else if (action === "check") check(parseRunConfig(args));
  else if (action === "install-smoke") {
    const runConfig = parseRunConfig(args);
    check(runConfig);
    const jobsDir = path.join(root, "benchmark-results", "install-smoke");
    runHarbor(harborArgs({ ...runConfig, variant: "full", installOnly: true, jobsDir }), jobsDir);
  } else if (action === "pilot") {
    if (!args.includes("--yes")) {
      throw new Error("Pilot makes paid/model-backed calls; repeat with --yes after reviewing the fixed task list");
    }
    const runConfig = parseRunConfig(args);
    const variants = value(args, "--variants", "pi-baseline,full").split(",").filter(Boolean);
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
    const interleaved = args.includes("--interleaved");
    check(runConfig);
    const runId = new Date().toISOString().replaceAll(":", "-");
    const resultsRoot = path.join(root, "benchmark-results", runId);
    if (interleaved) {
      for (const task of requestedTasks) {
        const taskSlug = task.replaceAll("/", "__");
        for (const variant of variants) {
          const jobsDir = path.join(resultsRoot, variant, taskSlug);
          runHarbor(harborArgs({ ...runConfig, variant, tasks: [task], agentTimeoutMultiplier, jobsDir }), jobsDir, {
            allowTrialErrors: true,
          });
        }
      }
    } else {
      for (const variant of variants) {
        const jobsDir = path.join(resultsRoot, variant);
        runHarbor(harborArgs({ ...runConfig, variant, tasks: requestedTasks, agentTimeoutMultiplier, jobsDir }), jobsDir, {
          allowTrialErrors: true,
        });
      }
    }
    run(process.execPath, [path.join(root, "scripts", "summarize-benchmark.mjs"), resultsRoot]);
  } else {
    process.stdout.write(
      `Usage: node scripts/benchmark.mjs <setup|prepare|check|install-smoke|pilot> [options]\n\n` +
        `  setup          Create .benchmark/venv and install Harbor 0.21.0\n` +
        `  prepare        Verify, build, and pack context-agent\n` +
        `  check          Validate adapter and resolved Harbor config\n` +
        `  install-smoke  Build one task environment and install the adapter (no model call)\n` +
        `  pilot          Run paired tasks; requires --yes and defaults to pi-baseline,full\n\n` +
        `Options: --auth-file FILE --models-store-file FILE --model PROVIDER/ID --thinking LEVEL\n` +
        `         --executor-model SPEC --research-model SPEC --memory-model SPEC --compaction-ledger\n` +
        `         --max-delegations N --variants LIST --tasks LIST --interleaved --agent-timeout-multiplier N --yes\n`,
    );
  }
} catch (error) {
  process.stderr.write(`benchmark: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
