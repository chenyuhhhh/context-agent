import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { PROBE_VARIANTS } from "../src/evaluation/compaction-probe.js";
import {
  buildCodexExecArgs,
  CODEX_CLI_ARM,
  CODEX_COMPACTION_SUMMARY_PLACEHOLDER,
  codexAutoCompactLimit,
  createCodexCliSessionFactory,
  DEFAULT_CODEX_LIMIT_OFFSET,
  parseCodexRolloutChunk,
  preflightCodexCli,
  unwrapCodexShellCommand,
} from "../src/evaluation/compaction-stress-codex.js";
import {
  PROD_BASELINE_ARM,
  PROD_LEDGER_ARM,
  validateStressArmForRuntime,
} from "../src/evaluation/compaction-stress-product.js";
import {
  compactionPlanForBudget,
  computeCodeFingerprint,
  JUDGE_VERSION,
  PROBE_VERSION,
  type ProbeSessionEvent,
  runCompactionStress,
  runProbeTrial,
  writeRunManifest,
} from "../src/evaluation/compaction-stress.js";
import {
  classifyProviderError,
  isQuotaError,
  isTransientProviderError,
} from "../src/evaluation/provider-errors.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fixturesDir = path.join(repoRoot, "test", "fixtures", "codex-cli");
const stressScriptPath = path.join(repoRoot, "scripts", "compaction-stress.mjs");

const inventory = PROBE_VARIANTS.find((v) => v.id === "inventory")!;

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(prefix = "context-agent-codex-test-"): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

interface FakeTurnSpec {
  stdoutLines?: string[];
  stdoutRaw?: string;
  stdoutChunks?: string[];
  stdoutNoTrailingNewline?: boolean;
  rolloutLines?: string[];
  rolloutThreadId?: string;
  rolloutNoTrailingNewline?: boolean;
  stderr?: string;
  exitCode?: number;
  hang?: boolean;
  writePidFile?: string;
}

interface FakeScenario {
  threadId?: string;
  versionOutput?: string;
  versionExitCode?: number;
  turns: FakeTurnSpec[];
  defaultTurn?: FakeTurnSpec;
}

interface FakeInvocationLog {
  argv: string[];
  cwd: string;
  stdin: string;
  codexHome: string;
  pid: number;
}

async function createFakeCodexHarness(scenario: FakeScenario): Promise<{
  root: string;
  binPath: string;
  authFile: string;
  authContent: string;
  homesDir: string;
  workspace: string;
  scenarioPath: string;
  logPath: string;
  env: NodeJS.ProcessEnv;
  readLogs: () => Promise<FakeInvocationLog[]>;
}> {
  const root = await makeTempDir("codex-fake-");
  const binPath = path.join(root, "fake-codex");
  const authFile = path.join(root, "real-auth.json");
  const authContent = JSON.stringify({ token: "dummy-test-token-do-not-delete" }) + "\n";
  const homesDir = path.join(root, "codex-homes");
  const workspace = path.join(root, "workspace");
  const scenarioPath = path.join(root, "scenario.json");
  const logPath = path.join(root, "invocations.jsonl");

  await mkdir(workspace, { recursive: true });
  await writeFile(authFile, authContent, "utf8");
  await writeFile(scenarioPath, JSON.stringify(scenario, null, 2), "utf8");

  const fakeScript = `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");

const scenarioPath = process.env.FAKE_CODEX_SCENARIO;
const logPath = process.env.FAKE_CODEX_LOG;
const scenario = JSON.parse(fs.readFileSync(scenarioPath, "utf8"));

if (process.argv[2] === "--version") {
  const out = scenario.versionOutput ?? "codex-cli 0.172.0\\n";
  process.stdout.write(out);
  process.exit(scenario.versionExitCode ?? 0);
}

const chunks = [];
process.stdin.on("data", (chunk) => chunks.push(chunk));
process.stdin.on("end", () => {
  const stdin = Buffer.concat(chunks).toString("utf8");
  let callIndex = 0;
  if (fs.existsSync(logPath)) {
    const existing = fs.readFileSync(logPath, "utf8").split("\\n").filter(Boolean);
    callIndex = existing.length;
  }
  const entry = {
    argv: process.argv.slice(2),
    cwd: process.cwd(),
    stdin,
    codexHome: process.env.CODEX_HOME ?? "",
    pid: process.pid,
  };
  fs.appendFileSync(logPath, JSON.stringify(entry) + "\\n");

  const turn = scenario.turns[callIndex] ?? scenario.defaultTurn ?? {};

  if (turn.writePidFile) {
    fs.writeFileSync(turn.writePidFile, String(process.pid), "utf8");
  }

  if (Array.isArray(turn.rolloutLines) && turn.rolloutLines.length > 0) {
    const tid = turn.rolloutThreadId ?? scenario.threadId;
    if (tid && process.env.CODEX_HOME) {
      const sessionsDir = path.join(process.env.CODEX_HOME, "sessions", "2026", "11", "26");
      fs.mkdirSync(sessionsDir, { recursive: true });
      const rolloutFile = path.join(sessionsDir, "rollout-2026-11-26T00-00-00-" + tid + ".jsonl");
      const suffix = turn.rolloutNoTrailingNewline ? "" : "\\n";
      fs.appendFileSync(rolloutFile, turn.rolloutLines.join("\\n") + suffix);
    }
  }

  if (turn.stderr) {
    process.stderr.write(turn.stderr);
  }

  const writeOutput = (done) => {
    if (Array.isArray(turn.stdoutChunks) && turn.stdoutChunks.length > 0) {
      let idx = 0;
      const sendNext = () => {
        if (idx >= turn.stdoutChunks.length) {
          done();
          return;
        }
        process.stdout.write(turn.stdoutChunks[idx++]);
        setTimeout(sendNext, 5);
      };
      sendNext();
      return;
    }
    if (typeof turn.stdoutRaw === "string") {
      process.stdout.write(turn.stdoutRaw);
    } else if (Array.isArray(turn.stdoutLines) && turn.stdoutLines.length > 0) {
      const suffix = turn.stdoutNoTrailingNewline ? "" : "\\n";
      process.stdout.write(turn.stdoutLines.join("\\n") + suffix);
    }
    done();
  };

  writeOutput(() => {
    if (turn.hang) {
      setInterval(() => {}, 10_000);
      return;
    }
    process.exit(turn.exitCode ?? 0);
  });
});
`;

  await writeFile(binPath, fakeScript, "utf8");
  await chmod(binPath, 0o755);

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    FAKE_CODEX_SCENARIO: scenarioPath,
    FAKE_CODEX_LOG: logPath,
  };

  const readLogs = async (): Promise<FakeInvocationLog[]> => {
    if (!existsSync(logPath)) return [];
    const content = await readFile(logPath, "utf8");
    return content
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as FakeInvocationLog);
  };

  return { root, binPath, authFile, authContent, homesDir, workspace, scenarioPath, logPath, env, readLogs };
}

function loadFixtureLines(filename: string): string[] {
  return spawnSync(process.execPath, ["-e", `process.stdout.write(require("node:fs").readFileSync(process.argv[1],"utf8"))`, path.join(fixturesDir, filename)], {
    encoding: "utf8",
  })
    .stdout.split("\n")
    .filter((line) => line.length > 0);
}

describe("unwrapCodexShellCommand", () => {
  it.each([
    ["plain unquoted word", "/bin/bash -lc ls", "ls"],
    ["single-quoted command", "/bin/bash -lc 'git status --short'", "git status --short"],
    ["embedded single quote via '\\''", "/bin/bash -lc 'it'\\''s'", "it's"],
    ["embedded single quote via '\"'\"'", "/bin/bash -lc 'it'\"'\"'s'", "it's"],
    [
      "double-quoted word with POSIX escapes",
      '/bin/bash -lc "echo \\"hi\\" \\$HOME \\\\ \\`id\\` \\n"',
      'echo "hi" $HOME \\ `id` \\n',
    ],
    ["backslash outside quotes", "/bin/bash -lc echo\\ hello\\ world", "echo hello world"],
    ["bash -lc prefix", "bash -lc 'pytest -q'", "pytest -q"],
    ["/bin/sh -lc prefix", "/bin/sh -lc 'cat foo.txt'", "cat foo.txt"],
    ["sh -c prefix", "sh -c 'pwd'", "pwd"],
    ["/usr/bin/bash -lc prefix", "/usr/bin/bash -lc 'uname -a'", "uname -a"],
    ["/bin/zsh -lc prefix", "/bin/zsh -lc 'ls -la'", "ls -la"],
    ["real fixture command", `/bin/bash -lc 'cat "data1.txt"; wc -l < "data1.txt"'`, 'cat "data1.txt"; wc -l < "data1.txt"'],
    ["bash -lc with two words stays unchanged", "bash -lc foo bar", "bash -lc foo bar"],
    ["command not starting with shell stays unchanged", "git status --short", "git status --short"],
    ["python3 -c stays unchanged", "python3 -c 'print(1)'", "python3 -c 'print(1)'"],
    ["unterminated quote stays unchanged", "/bin/bash -lc 'unterminated", "/bin/bash -lc 'unterminated"],
    ["empty string stays unchanged", "", ""],
  ])("%s", (_label, input, expected) => {
    expect(unwrapCodexShellCommand(input)).toBe(expected);
  });
});

describe("codexAutoCompactLimit and buildCodexExecArgs", () => {
  it("computes auto-compact limit from plan, contextWindow, and offset, and returns undefined for unbounded", () => {
    const plan12k = compactionPlanForBudget(12_000, 258_400, 4_000);
    expect(codexAutoCompactLimit(plan12k, 258_400, DEFAULT_CODEX_LIMIT_OFFSET)).toBe(25_400);
    expect(codexAutoCompactLimit(plan12k, 258_400, 0)).toBe(12_000);

    const unbounded = compactionPlanForBudget("unbounded", 258_400, 4_000);
    expect(codexAutoCompactLimit(unbounded, 258_400, DEFAULT_CODEX_LIMIT_OFFSET)).toBeUndefined();

    expect(() => codexAutoCompactLimit(plan12k, 258_400, -12_000)).toThrow(/positive integer/i);
    expect(() => codexAutoCompactLimit(plan12k, 258_400, 1.5)).toThrow(/integer/i);
    expect(() => codexAutoCompactLimit({ enabled: true }, 258_400, 13_400)).toThrow(/reserveTokens/i);
  });

  it("builds exact argv for first turn and resume turn, with TOML-safe developer_instructions", () => {
    const devPrompt = 'Line 1\nUse "quotes" and C:\\path\\to\\file\nLine 3';
    const firstTurn = buildCodexExecArgs({
      modelId: "gpt-6-luna",
      reasoningEffort: "low",
      developerInstructions: devPrompt,
      autoCompactTokenLimit: 25_400,
    });
    expect(firstTurn).toEqual([
      "exec",
      "--json",
      "--skip-git-repo-check",
      "--ignore-rules",
      "--disable",
      "multi_agent",
      "--disable",
      "apps",
      "-m",
      "gpt-6-luna",
      "-c",
      'model_reasoning_effort="low"',
      "-c",
      'sandbox_mode="workspace-write"',
      "-c",
      `developer_instructions=${JSON.stringify(devPrompt)}`,
      "-c",
      "model_auto_compact_token_limit=25400",
      "-",
    ]);
    // Verify TOML basic string round-trip for newlines, double quotes, backslashes.
    const devFlag = firstTurn[firstTurn.indexOf("-c", firstTurn.indexOf('sandbox_mode="workspace-write"')) + 1]!;
    expect(devFlag.startsWith("developer_instructions=")).toBe(true);
    expect(JSON.parse(devFlag.slice("developer_instructions=".length))).toBe(devPrompt);

    const resumeTurn = buildCodexExecArgs({
      modelId: "gpt-6-luna",
      reasoningEffort: "low",
      developerInstructions: devPrompt,
      autoCompactTokenLimit: 25_400,
      threadId: "01a21832-9859-7bc0-b691-bd5ba987cb6f",
    });
    expect(resumeTurn).toEqual([
      "exec",
      "resume",
      "--json",
      "--skip-git-repo-check",
      "--ignore-rules",
      "--disable",
      "multi_agent",
      "--disable",
      "apps",
      "-m",
      "gpt-6-luna",
      "-c",
      'model_reasoning_effort="low"',
      "-c",
      'sandbox_mode="workspace-write"',
      "-c",
      `developer_instructions=${JSON.stringify(devPrompt)}`,
      "-c",
      "model_auto_compact_token_limit=25400",
      "01a21832-9859-7bc0-b691-bd5ba987cb6f",
      "-",
    ]);

    const unboundedArgs = buildCodexExecArgs({
      modelId: "gpt-6-luna",
      reasoningEffort: "medium",
      developerInstructions: "hi",
      extraArgs: ["--disable", "apps"],
    });
    expect(unboundedArgs.some((arg) => arg.includes("model_auto_compact_token_limit"))).toBe(false);
    expect(unboundedArgs).toEqual([
      "exec",
      "--json",
      "--skip-git-repo-check",
      "--ignore-rules",
      "--disable",
      "apps",
      "-m",
      "gpt-6-luna",
      "-c",
      'model_reasoning_effort="medium"',
      "-c",
      'sandbox_mode="workspace-write"',
      "-c",
      'developer_instructions="hi"',
      "-",
    ]);
  });
});

describe("parseCodexRolloutChunk", () => {
  it("parses the real sanitized rollout sample accurately and carries over partial trailing lines", async () => {
    const raw = await readFile(path.join(fixturesDir, "rollout-sample.sanitized.jsonl"), "utf8");
    const full = parseCodexRolloutChunk(raw);
    expect(full.consumedChars).toBe(raw.length);
    expect(full.consumedBytes).toBe(Buffer.byteLength(raw, "utf8"));

    const metas = full.records.filter((r) => r.kind === "meta");
    const modelCalls = full.records.filter((r) => r.kind === "model_call");
    const compactions = full.records.filter((r) => r.kind === "compaction");
    const rateLimits = full.records.filter((r) => r.kind === "rate_limit");

    expect(metas).toEqual([{ kind: "meta", cliVersion: "0.172.0" }]);
    // 9 token_usage_record lines in the sample: 2 immediately before `compacted`, 7 regular model calls.
    expect(modelCalls).toHaveLength(7);
    expect(compactions).toHaveLength(2);
    expect(compactions[0]!.usage).toMatchObject({
      input_tokens: 19487,
      cached_input_tokens: 15488,
      output_tokens: 113,
      total_tokens: 19600,
    });
    expect(compactions[1]!.usage).toMatchObject({
      input_tokens: 19639,
      cached_input_tokens: 19328,
      output_tokens: 118,
      total_tokens: 19757,
    });
    // Line 31 has empty rate_limits ({primary:{}, secondary:{}}), so it must not produce undefined rate_limit records.
    expect(rateLimits.length).toBeGreaterThan(0);
    for (const rl of rateLimits) {
      expect(rl.primaryUsedPercent).toBe(0);
      expect(rl.secondaryUsedPercent).toBe(0);
    }

    // Split mid-line inside a token_usage_record to verify partial trailing line carryover.
    const splitPoint = raw.indexOf('"input_tokens":15859') + 10;
    const part1 = raw.slice(0, splitPoint);
    const part2 = raw.slice(splitPoint);

    const parsed1 = parseCodexRolloutChunk(part1);
    expect(parsed1.consumedChars).toBeLessThan(part1.length);
    const remainder = part1.slice(parsed1.consumedChars);
    expect(remainder.length).toBeGreaterThan(0);

    const parsed2 = parseCodexRolloutChunk(remainder + part2);
    expect(parsed2.consumedChars).toBe(remainder.length + part2.length);
    expect([...parsed1.records, ...parsed2.records]).toEqual(full.records);
  });

  it("skips malformed lines without throwing and handles standalone compacted lines without preceding usage", () => {
    const chunk = [
      "{not valid json",
      "42",
      '{"type":"compacted","payload":{"window_number":1}}',
      '{"type":"token_usage_record","payload":{"usage":{"input_tokens":100,"cached_input_tokens":20,"output_tokens":10,"total_tokens":110}}}',
      '{"type":"event_msg","payload":{"type":"task_complete"}}',
      '{"type":"compacted","payload":{"window_number":2}}',
      "",
    ].join("\n");

    const parsed = parseCodexRolloutChunk(chunk);
    expect(parsed.records).toEqual([
      { kind: "compaction" },
      {
        kind: "model_call",
        usage: { input_tokens: 100, cached_input_tokens: 20, output_tokens: 10, total_tokens: 110 },
      },
      { kind: "compaction" },
    ]);
  });
});

describe("validateStressArmForRuntime (codex)", () => {
  it("accepts only codex-cli under codex runtime and rejects codex-cli under bare and product", () => {
    expect(() => validateStressArmForRuntime("codex", CODEX_CLI_ARM)).not.toThrow();
    expect(() => validateStressArmForRuntime("codex", "baseline")).toThrow(/bare-runtime arm.*--runtime codex/i);
    expect(() => validateStressArmForRuntime("codex", PROD_BASELINE_ARM)).toThrow(
      /product-runtime arm.*--runtime codex/i,
    );
    expect(() => validateStressArmForRuntime("codex", "unknown-arm")).toThrow(/Unknown codex arm: unknown-arm/);

    expect(() => validateStressArmForRuntime("bare", CODEX_CLI_ARM)).toThrow(/codex-runtime arm.*--runtime bare/i);
    expect(() => validateStressArmForRuntime("product", CODEX_CLI_ARM)).toThrow(
      /codex-runtime arm.*--runtime product/i,
    );
  });
});

describe("Codex CLI session adapter (fake executable)", () => {
  it("passes exact argv and stdin (including -- prompts) on first and resumed turns, and verifies unbounded omits compact limit", async () => {
    const tid = "01a21832-9859-7bc0-b691-bd5ba987cb6f";
    const devPrompt = 'Rule 1: keep "strict" mode.\nRule 2: escape C:\\tmp\\work.';
    const harness = await createFakeCodexHarness({
      threadId: tid,
      turns: [
        {
          stdoutLines: [
            JSON.stringify({ type: "thread.started", thread_id: tid }),
            JSON.stringify({ type: "turn.started" }),
            JSON.stringify({ type: "item.completed", item: { id: "item_0", type: "agent_message", text: "ok1" } }),
            JSON.stringify({
              type: "turn.completed",
              usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 10 },
            }),
          ],
          rolloutLines: [
            JSON.stringify({ type: "session_meta", payload: { id: tid, cli_version: "0.172.0" } }),
            JSON.stringify({
              type: "token_usage_record",
              payload: { usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 10, total_tokens: 110 } },
            }),
          ],
        },
        {
          stdoutLines: [
            JSON.stringify({ type: "thread.started", thread_id: tid }),
            JSON.stringify({ type: "turn.started" }),
            JSON.stringify({ type: "item.completed", item: { id: "item_0", type: "agent_message", text: "ok2" } }),
            JSON.stringify({
              type: "turn.completed",
              usage: { input_tokens: 250, cached_input_tokens: 100, output_tokens: 25 },
            }),
          ],
          rolloutLines: [
            JSON.stringify({
              type: "token_usage_record",
              payload: { usage: { input_tokens: 150, cached_input_tokens: 60, output_tokens: 15, total_tokens: 165 } },
            }),
          ],
        },
      ],
    });

    const factory = createCodexCliSessionFactory({
      codexBin: harness.binPath,
      authFile: harness.authFile,
      homesDir: harness.homesDir,
      modelId: "gpt-6-luna",
      reasoningEffort: "low",
      contextWindow: 258_400,
      limitOffset: 13_400,
      developerInstructions: "probe",
      env: harness.env,
    });

    // Rejects non-codex-cli arm.
    await expect(
      factory({
        workspace: harness.workspace,
        systemPrompt: devPrompt,
        plan: compactionPlanForBudget(12_000, 258_400, 4_000),
        arm: "baseline",
      }),
    ).rejects.toThrow(/only accepts arm "codex-cli"/i);

    const session = await factory({
      workspace: harness.workspace,
      systemPrompt: devPrompt,
      plan: compactionPlanForBudget(12_000, 258_400, 4_000),
      arm: CODEX_CLI_ARM,
    });

    const prompt1 = "Normal turn 1 prompt\nwith newline";
    const prompt2 = "--flag-like prompt starting with double dashes";
    await session.prompt(prompt1);
    await session.prompt(prompt2);

    const logs = await harness.readLogs();
    expect(logs).toHaveLength(2);
    expect(logs[0]!.argv).toEqual(
      buildCodexExecArgs({
        modelId: "gpt-6-luna",
        reasoningEffort: "low",
        developerInstructions: devPrompt,
        autoCompactTokenLimit: 25_400,
      }),
    );
    expect(logs[1]!.argv).toEqual(
      buildCodexExecArgs({
        modelId: "gpt-6-luna",
        reasoningEffort: "low",
        developerInstructions: devPrompt,
        autoCompactTokenLimit: 25_400,
        threadId: tid,
      }),
    );
    expect(logs[0]!.cwd).toBe(harness.workspace);
    expect(logs[1]!.cwd).toBe(harness.workspace);
    expect(logs[0]!.stdin).toBe(prompt1);
    expect(logs[1]!.stdin).toBe(prompt2);
    expect(logs[0]!.codexHome).toBe(logs[1]!.codexHome);
    // Auth file inside isolated home must be a symlink pointing to harness.authFile.
    const authStat = await lstat(path.join(logs[0]!.codexHome, "auth.json"));
    expect(authStat.isSymbolicLink()).toBe(true);

    await session.dispose();

    // Unbounded plan must omit model_auto_compact_token_limit.
    const unboundedHarness = await createFakeCodexHarness({
      threadId: tid,
      turns: [
        {
          stdoutLines: [
            JSON.stringify({ type: "thread.started", thread_id: tid }),
            JSON.stringify({ type: "turn.started" }),
            JSON.stringify({
              type: "turn.completed",
              usage: { input_tokens: 50, cached_input_tokens: 0, output_tokens: 5 },
            }),
          ],
        },
      ],
    });
    const unboundedFactory = createCodexCliSessionFactory({
      codexBin: unboundedHarness.binPath,
      authFile: unboundedHarness.authFile,
      homesDir: unboundedHarness.homesDir,
      modelId: "gpt-6-luna",
      reasoningEffort: "low",
      contextWindow: 258_400,
      env: unboundedHarness.env,
      rolloutPollTimeoutMs: 50,
      rolloutPollIntervalMs: 10,
    });
    const unboundedSession = await unboundedFactory({
      workspace: unboundedHarness.workspace,
      systemPrompt: "sys",
      plan: compactionPlanForBudget("unbounded", 258_400, 4_000),
      arm: CODEX_CLI_ARM,
    });
    await unboundedSession.prompt("hello");
    const unboundedLogs = await unboundedHarness.readLogs();
    expect(unboundedLogs[0]!.argv.some((a) => a.includes("model_auto_compact_token_limit"))).toBe(false);
    await unboundedSession.dispose();
  });

  it("maps real sample stdout and rollout events accurately across 3 turns (tools, file_change, compactions, usage, costs, arm_stat)", async () => {
    const turn1Stdout = loadFixtureLines("exec-json-turn1.jsonl");
    const turn2StdoutRaw = loadFixtureLines("exec-json-turn2.jsonl");
    const turn3Stdout = loadFixtureLines("exec-json-turn3.jsonl");
    const rolloutAll = loadFixtureLines("rollout-sample.sanitized.jsonl");

    // Split rollout at real turn boundaries: lines 1-23 (turn 1), 24-58 (turn 2), 59-75 (turn 3).
    const rolloutTurn1 = rolloutAll.slice(0, 23);
    const rolloutTurn2 = rolloutAll.slice(23, 58);
    const rolloutTurn3 = rolloutAll.slice(58);

    const tid = "01a21832-9859-7bc0-b691-bd5ba987cb6f";
    const harness = await createFakeCodexHarness({
      threadId: tid,
      turns: [],
    });

    // Replace "/work/ws/" in turn 2 fixture with actual temp workspace path and add an outside-workspace path test too.
    const turn2Stdout = turn2StdoutRaw.map((line) =>
      line.replaceAll("/work/ws/notes.txt", path.join(harness.workspace, "notes.txt")),
    );
    // Replace scenario with real fixture turns, including an update + outside-workspace file_change on turn 3.
    const scenario: FakeScenario = {
      threadId: tid,
      turns: [
        { stdoutLines: turn1Stdout, rolloutLines: rolloutTurn1 },
        { stdoutLines: turn2Stdout, rolloutLines: rolloutTurn2 },
        {
          stdoutLines: [
            ...turn3Stdout.slice(0, -1),
            JSON.stringify({
              type: "item.completed",
              item: {
                id: "item_9",
                type: "file_change",
                changes: [
                  { path: path.join(harness.workspace, "sub", "mod.py"), kind: "update" },
                  { path: "/outside/abs.txt", kind: "delete" },
                ],
                status: "completed",
              },
            }),
            turn3Stdout.at(-1)!,
          ],
          rolloutLines: rolloutTurn3,
        },
      ],
    };
    await writeFile(harness.scenarioPath, JSON.stringify(scenario, null, 2), "utf8");

    const pricing = { inputPerMTok: 2.0, cachedInputPerMTok: 0.5, outputPerMTok: 8.0 };
    const factory = createCodexCliSessionFactory({
      codexBin: harness.binPath,
      authFile: harness.authFile,
      homesDir: harness.homesDir,
      modelId: "gpt-6-luna",
      reasoningEffort: "low",
      contextWindow: 258_400,
      pricing,
      env: harness.env,
    });

    const session = await factory({
      workspace: harness.workspace,
      systemPrompt: "sys",
      plan: compactionPlanForBudget(12_000, 258_400, 4_000),
      arm: CODEX_CLI_ARM,
    });

    const events: ProbeSessionEvent[] = [];
    session.subscribe((ev) => events.push(ev));

    await session.prompt("turn 1");
    await session.prompt("turn 2");
    await session.prompt("turn 3");
    await session.dispose();

    // Tool and tool_end order and unwrapping
    const toolEvents = events.filter((e) => e.type === "tool" || e.type === "tool_end");
    const toolCalls = events.filter((e): e is Extract<ProbeSessionEvent, { type: "tool" }> => e.type === "tool");
    const toolEnds = events.filter((e): e is Extract<ProbeSessionEvent, { type: "tool_end" }> => e.type === "tool_end");

    // Turn 1: 1 bash; Turn 2: 1 bash + 1 file_change(add); Turn 3: 1 bash + 2 file_change(update, delete without started)
    expect(toolCalls).toHaveLength(6);
    expect(toolEnds).toHaveLength(6);
    // Unique toolCallIds across turns even though Codex restarts item_0/item_1
    expect(new Set(toolCalls.map((t) => t.toolCallId)).size).toBe(6);
    expect(toolCalls[0]).toEqual({
      type: "tool",
      toolCallId: "t1:item_0",
      toolName: "bash",
      args: { command: 'cat "data1.txt"; wc -l < "data1.txt"' },
    });
    expect(toolEnds[0]).toMatchObject({
      type: "tool_end",
      toolCallId: "t1:item_0",
      toolName: "bash",
      isError: false,
    });
    expect(toolEnds[0]!.resultText).toContain("row-1-1");

    // Turn 2 file_change add -> write with workspace-relative path
    expect(toolCalls[2]).toEqual({
      type: "tool",
      toolCallId: "t2:item_2:0",
      toolName: "write",
      args: { path: "notes.txt" },
    });
    expect(toolEnds[2]).toEqual({
      type: "tool_end",
      toolCallId: "t2:item_2:0",
      toolName: "write",
      isError: false,
    });

    // Turn 3 file_change completed-without-started emits tool before tool_end, POSIX rel path + outside absolute path
    const t3SubEditIdx = toolEvents.findIndex((e) => e.type === "tool" && e.toolCallId === "t3:item_9:0");
    const t3SubEndIdx = toolEvents.findIndex((e) => e.type === "tool_end" && e.toolCallId === "t3:item_9:0");
    expect(t3SubEditIdx).toBeGreaterThanOrEqual(0);
    expect(t3SubEndIdx).toBeGreaterThan(t3SubEditIdx);
    expect(toolEvents[t3SubEditIdx]).toEqual({
      type: "tool",
      toolCallId: "t3:item_9:0",
      toolName: "edit",
      args: { path: "sub/mod.py" },
    });
    expect(toolCalls[5]).toEqual({
      type: "tool",
      toolCallId: "t3:item_9:1",
      toolName: "edit",
      args: { path: "/outside/abs.txt" },
    });

    // Rollout assistant events: exactly 7 non-compaction token_usage_record lines
    const assistantEvents = events.filter(
      (e): e is Extract<ProbeSessionEvent, { type: "assistant" }> => e.type === "assistant",
    );
    expect(assistantEvents).toHaveLength(7);

    // First model call: input 15714, cached 11648 -> uncached 4066, output 98, total 15812
    expect(assistantEvents[0]).toMatchObject({
      type: "assistant",
      contextTokens: 15_812,
      stopReason: "stop",
      text: "",
      usage: {
        inputTokens: 15_714 - 11_648,
        cacheReadTokens: 11_648,
        cacheWriteTokens: 0,
        outputTokens: 98,
        modelCalls: 1,
      },
    });
    const expectedCost0 = ((4_066 * 2.0) + (11_648 * 0.5) + (98 * 8.0)) / 1_000_000;
    expect(assistantEvents[0]!.usage.cost).toBeCloseTo(expectedCost0, 10);

    // Only the last assistant event of each turn carries the reply text (indices 1, 4, 6)
    expect(assistantEvents.map((e) => e.text)).toEqual([
      "",
      "(reply text)",
      "",
      "",
      "(reply text)",
      "",
      "(reply text)",
    ]);

    // Compactions: 2 successful compactions with placeholder summary and tokensBefore/usage
    const compactionStarts = events.filter((e) => e.type === "compaction_start");
    const compactions = events.filter(
      (e): e is Extract<ProbeSessionEvent, { type: "compaction" }> => e.type === "compaction",
    );
    expect(compactionStarts).toHaveLength(2);
    expect(compactions).toHaveLength(2);
    expect(compactions[0]).toMatchObject({
      type: "compaction",
      reason: "threshold",
      failed: false,
      tokensBefore: 19_487,
      summary: CODEX_COMPACTION_SUMMARY_PLACEHOLDER,
      usage: {
        inputTokens: 19_487 - 15_488,
        cacheReadTokens: 15_488,
        cacheWriteTokens: 0,
        outputTokens: 113,
        modelCalls: 1,
      },
    });
    expect(compactions[1]).toMatchObject({
      type: "compaction",
      reason: "threshold",
      failed: false,
      tokensBefore: 19_639,
      summary: CODEX_COMPACTION_SUMMARY_PLACEHOLDER,
      usage: {
        inputTokens: 19_639 - 19_328,
        cacheReadTokens: 19_328,
        cacheWriteTokens: 0,
        outputTokens: 118,
        modelCalls: 1,
      },
    });

    // Arm stat emitted on dispose (no usage attached)
    const armStats = events.filter(
      (e): e is Extract<ProbeSessionEvent, { type: "arm_stat" }> => e.type === "arm_stat",
    );
    expect(armStats).toHaveLength(1);
    expect(armStats[0]!.source).toBe(CODEX_CLI_ARM);
    expect(armStats[0]!.usage).toBeUndefined();
    expect(armStats[0]!.stats).toEqual({
      threadId: tid,
      cliVersion: "0.172.0",
      autoCompactTokenLimit: 25_400,
      limitOffset: 13_400,
      developerInstructions: "none",
      turns: 3,
      rateLimitPrimaryUsedPercent: 0,
      rateLimitSecondaryUsedPercent: 0,
    });
  });

  it("falls back to differencing cumulative turn.completed.usage when no rollout file exists", async () => {
    const tid = "01a21832-fallback-test";
    const harness = await createFakeCodexHarness({
      threadId: tid,
      turns: [
        {
          stdoutChunks: [
            '{"type":"thread.started","thread_id":"01a21832-fall',
            'back-test"}\n{"type":"turn.started"}\n',
            '{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"first reply"}}\n',
            // Final unterminated line to verify chunk/unterminated-line handling
            '{"type":"turn.completed","usage":{"input_tokens":35151,"cached_input_tokens":23296,"output_tokens":128}}',
          ],
        },
        {
          stdoutLines: [
            JSON.stringify({ type: "thread.started", thread_id: tid }),
            JSON.stringify({ type: "turn.started" }),
            JSON.stringify({ type: "item.completed", item: { id: "item_0", type: "agent_message", text: "second reply" } }),
            JSON.stringify({
              type: "turn.completed",
              usage: { input_tokens: 86432, cached_input_tokens: 66176, output_tokens: 336 },
            }),
          ],
        },
      ],
    });

    const factory = createCodexCliSessionFactory({
      codexBin: harness.binPath,
      authFile: harness.authFile,
      homesDir: harness.homesDir,
      modelId: "gpt-6-luna",
      reasoningEffort: "low",
      contextWindow: 258_400,
      env: harness.env,
      rolloutPollTimeoutMs: 50,
      rolloutPollIntervalMs: 10,
    });

    const session = await factory({
      workspace: harness.workspace,
      systemPrompt: "sys",
      plan: compactionPlanForBudget("unbounded", 258_400, 4_000),
      arm: CODEX_CLI_ARM,
    });

    const events: ProbeSessionEvent[] = [];
    session.subscribe((ev) => events.push(ev));

    await session.prompt("t1");
    await session.prompt("t2");
    await session.dispose();

    const assistants = events.filter(
      (e): e is Extract<ProbeSessionEvent, { type: "assistant" }> => e.type === "assistant",
    );
    expect(assistants).toHaveLength(2);
    expect(assistants[0]).toEqual({
      type: "assistant",
      contextTokens: 0,
      usage: {
        inputTokens: 35_151 - 23_296,
        cacheReadTokens: 23_296,
        cacheWriteTokens: 0,
        outputTokens: 128,
        cost: 0,
        modelCalls: 1,
      },
      stopReason: "stop",
      text: "first reply",
    });
    // Delta for turn 2: input 86432-35151=51281, cached 66176-23296=42880 -> uncached 8401, output 336-128=208
    expect(assistants[1]).toEqual({
      type: "assistant",
      contextTokens: 0,
      usage: {
        inputTokens: 51_281 - 42_880,
        cacheReadTokens: 42_880,
        cacheWriteTokens: 0,
        outputTokens: 208,
        cost: 0,
        modelCalls: 1,
      },
      stopReason: "stop",
      text: "second reply",
    });
  });

  it("handles turn failures via turn.failed, non-zero exit with stderr, quota error, and mismatched thread_id", async () => {
    const cases: Array<{
      name: string;
      turn: FakeTurnSpec;
      expectedKind: "quota" | "transient" | "other";
      expectedSubstring: string;
    }> = [
      {
        name: "turn.failed transient",
        turn: {
          stdoutLines: [
            JSON.stringify({ type: "thread.started", thread_id: "tid-err-1" }),
            JSON.stringify({ type: "turn.started" }),
            JSON.stringify({
              type: "turn.failed",
              error: { message: "stream disconnected before completion: connection reset by peer" },
            }),
          ],
          exitCode: 1,
        },
        expectedKind: "transient",
        expectedSubstring: "stream disconnected before completion",
      },
      {
        name: "non-zero exit with stderr transient",
        turn: {
          stderr: "Error: error sending request for url (https://chatgpt.com/backend-api/codex/responses)\n",
          exitCode: 2,
        },
        expectedKind: "transient",
        expectedSubstring: "codex exited with code 2:",
      },
      {
        name: "quota error",
        turn: {
          stdoutLines: [
            JSON.stringify({ type: "thread.started", thread_id: "tid-err-3" }),
            JSON.stringify({
              type: "error",
              message: "You've hit your usage limit. Upgrade to Pro or try again in 3 hours.",
            }),
          ],
          exitCode: 1,
        },
        expectedKind: "quota",
        expectedSubstring: "You've hit your usage limit",
      },
    ];

    for (const tc of cases) {
      const harness = await createFakeCodexHarness({
        turns: [tc.turn],
      });
      const factory = createCodexCliSessionFactory({
        codexBin: harness.binPath,
        authFile: harness.authFile,
        homesDir: harness.homesDir,
        modelId: "gpt-6-luna",
        reasoningEffort: "low",
        contextWindow: 258_400,
        env: harness.env,
        rolloutPollTimeoutMs: 50,
        rolloutPollIntervalMs: 10,
      });
      const session = await factory({
        workspace: harness.workspace,
        systemPrompt: "sys",
        plan: compactionPlanForBudget("unbounded", 258_400, 4_000),
        arm: CODEX_CLI_ARM,
      });
      const events: ProbeSessionEvent[] = [];
      session.subscribe((ev) => events.push(ev));

      // Resolves like product-probe-session so runProbeTrial catches it via lastStopReason/lastErrorMessage.
      await expect(session.prompt("go")).resolves.toBeUndefined();
      const lastAssistant = [...events].reverse().find(
        (e): e is Extract<ProbeSessionEvent, { type: "assistant" }> => e.type === "assistant",
      );
      expect(lastAssistant, tc.name).toBeDefined();
      expect(lastAssistant!.stopReason).toBe("error");
      expect(lastAssistant!.errorMessage).toContain(tc.expectedSubstring);
      expect(lastAssistant!.usage.modelCalls).toBe(0);
      expect(lastAssistant!.contextTokens).toBe(0);
      expect(lastAssistant!.text).toBe("");
      expect(classifyProviderError(lastAssistant!.errorMessage)).toBe(tc.expectedKind);
      expect(isQuotaError(lastAssistant!.errorMessage)).toBe(tc.expectedKind === "quota");
      expect(isTransientProviderError(lastAssistant!.errorMessage)).toBe(tc.expectedKind === "transient");
      await session.dispose();
    }

    // Also verify thread_id mismatch on turn 2 fails the turn cleanly.
    const mismatchHarness = await createFakeCodexHarness({
      turns: [
        {
          stdoutLines: [
            JSON.stringify({ type: "thread.started", thread_id: "tid-original" }),
            JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 5 } }),
          ],
        },
        {
          stdoutLines: [
            JSON.stringify({ type: "thread.started", thread_id: "tid-different" }),
            JSON.stringify({ type: "turn.completed", usage: { input_tokens: 20, cached_input_tokens: 0, output_tokens: 10 } }),
          ],
        },
      ],
    });
    const mismatchFactory = createCodexCliSessionFactory({
      codexBin: mismatchHarness.binPath,
      authFile: mismatchHarness.authFile,
      homesDir: mismatchHarness.homesDir,
      modelId: "gpt-6-luna",
      reasoningEffort: "low",
      contextWindow: 258_400,
      env: mismatchHarness.env,
      rolloutPollTimeoutMs: 50,
      rolloutPollIntervalMs: 10,
    });
    const mismatchSession = await mismatchFactory({
      workspace: mismatchHarness.workspace,
      systemPrompt: "sys",
      plan: compactionPlanForBudget("unbounded", 258_400, 4_000),
      arm: CODEX_CLI_ARM,
    });
    const mismatchEvents: ProbeSessionEvent[] = [];
    mismatchSession.subscribe((e) => mismatchEvents.push(e));
    await mismatchSession.prompt("t1");
    await mismatchSession.prompt("t2");
    const errEv = [...mismatchEvents].reverse().find(
      (e): e is Extract<ProbeSessionEvent, { type: "assistant" }> => e.type === "assistant",
    );
    expect(errEv?.stopReason).toBe("error");
    expect(errEv?.errorMessage).toMatch(/mismatched thread_id/i);
    await mismatchSession.dispose();
  });

  it("abort() during a hanging turn kills the child process, settles prompt(), and rejects concurrent prompts", async () => {
    const pidFile = path.join(await makeTempDir("codex-abort-pid-"), "child.pid");
    const harness = await createFakeCodexHarness({
      turns: [
        {
          writePidFile: pidFile,
          stdoutLines: [
            JSON.stringify({ type: "thread.started", thread_id: "tid-hang" }),
            JSON.stringify({ type: "turn.started" }),
          ],
          hang: true,
        },
      ],
    });

    const factory = createCodexCliSessionFactory({
      codexBin: harness.binPath,
      authFile: harness.authFile,
      homesDir: harness.homesDir,
      modelId: "gpt-6-luna",
      reasoningEffort: "low",
      contextWindow: 258_400,
      env: harness.env,
      abortSigkillDelayMs: 300,
    });
    const session = await factory({
      workspace: harness.workspace,
      systemPrompt: "sys",
      plan: compactionPlanForBudget("unbounded", 258_400, 4_000),
      arm: CODEX_CLI_ARM,
    });

    // Calling abort() while idle must be a safe no-op.
    await expect(session.abort()).resolves.toBeUndefined();

    const events: ProbeSessionEvent[] = [];
    session.subscribe((ev) => events.push(ev));

    const promptPromise = session.prompt("hang now");
    // Second concurrent prompt must reject.
    await expect(session.prompt("concurrent")).rejects.toThrow(/already has a prompt in flight/i);

    // Wait until the fake child has written its pidFile.
    const deadline = performance.now() + 5_000;
    while (!existsSync(pidFile) && performance.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(existsSync(pidFile)).toBe(true);
    const childPid = Number((await readFile(pidFile, "utf8")).trim());
    expect(Number.isInteger(childPid) && childPid > 0).toBe(true);

    await session.abort();
    await promptPromise;

    // Verify child process is gone.
    let alive = true;
    try {
      process.kill(childPid, 0);
    } catch (err) {
      alive = (err as NodeJS.ErrnoException).code !== "ESRCH";
    }
    expect(alive).toBe(false);

    const abortedEv = [...events].reverse().find(
      (e): e is Extract<ProbeSessionEvent, { type: "assistant" }> => e.type === "assistant",
    );
    expect(abortedEv?.stopReason).toBe("aborted");

    await session.dispose();
  });

  it("dispose() copies rollout, deletes isolated home, preserves real auth file, is idempotent, and refuses deletion if auth.json is replaced by a regular file", async () => {
    const tid = "01a21832-dispose-ok";
    const rolloutLine = JSON.stringify({
      type: "token_usage_record",
      payload: { usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 10, total_tokens: 110 } },
    });
    const harness = await createFakeCodexHarness({
      threadId: tid,
      turns: [
        {
          stdoutLines: [
            JSON.stringify({ type: "thread.started", thread_id: tid }),
            JSON.stringify({ type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 10 } }),
          ],
          rolloutLines: [rolloutLine],
        },
      ],
    });

    const factory = createCodexCliSessionFactory({
      codexBin: harness.binPath,
      authFile: harness.authFile,
      homesDir: harness.homesDir,
      modelId: "gpt-6-luna",
      reasoningEffort: "low",
      contextWindow: 258_400,
      env: harness.env,
    });
    const session = await factory({
      workspace: harness.workspace,
      systemPrompt: "sys",
      plan: compactionPlanForBudget("unbounded", 258_400, 4_000),
      arm: CODEX_CLI_ARM,
    });
    const events: ProbeSessionEvent[] = [];
    session.subscribe((ev) => events.push(ev));

    await session.prompt("hello");
    const logs = await harness.readLogs();
    const isolatedHome = logs[0]!.codexHome;
    expect(existsSync(isolatedHome)).toBe(true);

    await session.dispose();
    // Idempotent second call must not emit arm_stat again or throw.
    await session.dispose();
    expect(events.filter((e) => e.type === "arm_stat")).toHaveLength(1);

    // Isolated home is gone; rollout copy exists; real auth file is completely untouched.
    expect(existsSync(isolatedHome)).toBe(false);
    const copiedRollout = path.join(harness.homesDir, "rollouts", `${tid}.jsonl`);
    expect(existsSync(copiedRollout)).toBe(true);
    expect((await readFile(copiedRollout, "utf8")).trim()).toBe(rolloutLine);
    expect(await readFile(harness.authFile, "utf8")).toBe(harness.authContent);

    // Guard test: replace auth.json symlink in isolated home with a regular file -> home must NOT be deleted.
    const guardHarness = await createFakeCodexHarness({
      threadId: "01a21832-guard",
      turns: [
        {
          stdoutLines: [
            JSON.stringify({ type: "thread.started", thread_id: "01a21832-guard" }),
            JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 2 } }),
          ],
        },
      ],
    });
    const guardFactory = createCodexCliSessionFactory({
      codexBin: guardHarness.binPath,
      authFile: guardHarness.authFile,
      homesDir: guardHarness.homesDir,
      modelId: "gpt-6-luna",
      reasoningEffort: "low",
      contextWindow: 258_400,
      env: guardHarness.env,
      rolloutPollTimeoutMs: 50,
      rolloutPollIntervalMs: 10,
    });
    const guardSession = await guardFactory({
      workspace: guardHarness.workspace,
      systemPrompt: "sys",
      plan: compactionPlanForBudget("unbounded", 258_400, 4_000),
      arm: CODEX_CLI_ARM,
    });
    await guardSession.prompt("hi");
    const guardHome = (await guardHarness.readLogs())[0]!.codexHome;
    const homeAuthPath = path.join(guardHome, "auth.json");
    await unlink(homeAuthPath);
    await writeFile(homeAuthPath, "replaced-regular-file", "utf8");

    await expect(guardSession.dispose()).rejects.toThrow(/not a symlink/i);
    expect(existsSync(guardHome)).toBe(true);
    expect(await readFile(homeAuthPath, "utf8")).toBe("replaced-regular-file");
    expect(await readFile(guardHarness.authFile, "utf8")).toBe(guardHarness.authContent);
  });

  it("drives runProbeTrial end-to-end with the fake binary without throwing and records compactions, usage, and arm_stat", async () => {
    const tid = "01a21832-e2e-trial";
    const harness = await createFakeCodexHarness({
      threadId: tid,
      turns: [
        {
          stdoutLines: [
            JSON.stringify({ type: "thread.started", thread_id: tid }),
            JSON.stringify({ type: "turn.started" }),
            JSON.stringify({
              type: "item.started",
              item: { id: "item_0", type: "command_execution", command: "/bin/bash -lc 'ls'", aggregated_output: "", exit_code: null, status: "in_progress" },
            }),
            JSON.stringify({
              type: "item.completed",
              item: { id: "item_0", type: "command_execution", command: "/bin/bash -lc 'ls'", aggregated_output: "README.md\n", exit_code: 0, status: "completed" },
            }),
            JSON.stringify({ type: "item.completed", item: { id: "item_1", type: "agent_message", text: "Understood." } }),
            JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1000, cached_input_tokens: 500, output_tokens: 40 } }),
          ],
          rolloutLines: [
            JSON.stringify({ type: "session_meta", payload: { id: tid, cli_version: "0.172.0" } }),
            JSON.stringify({
              type: "token_usage_record",
              payload: { usage: { input_tokens: 1000, cached_input_tokens: 500, output_tokens: 40, total_tokens: 1040 } },
            }),
            JSON.stringify({
              type: "event_msg",
              payload: { type: "token_count", rate_limits: { primary: { used_percent: 12 }, secondary: { used_percent: 3 } } },
            }),
          ],
        },
        {
          stdoutLines: [
            JSON.stringify({ type: "thread.started", thread_id: tid }),
            JSON.stringify({ type: "turn.started" }),
            JSON.stringify({ type: "item.completed", item: { id: "item_0", type: "agent_message", text: "Compacted and done." } }),
            JSON.stringify({ type: "turn.completed", usage: { input_tokens: 2200, cached_input_tokens: 1200, output_tokens: 90 } }),
          ],
          rolloutLines: [
            JSON.stringify({
              type: "token_usage_record",
              payload: { usage: { input_tokens: 25500, cached_input_tokens: 20000, output_tokens: 120, total_tokens: 25620 } },
            }),
            JSON.stringify({ type: "compacted", payload: { message: "", replacement_history: [], window_number: 1 } }),
            JSON.stringify({
              type: "token_usage_record",
              payload: { usage: { input_tokens: 1200, cached_input_tokens: 700, output_tokens: 50, total_tokens: 1250 } },
            }),
            JSON.stringify({
              type: "event_msg",
              payload: { type: "token_count", rate_limits: { primary: { used_percent: 17 }, secondary: { used_percent: 4 } } },
            }),
          ],
        },
      ],
      defaultTurn: {
        stdoutLines: [
          JSON.stringify({ type: "thread.started", thread_id: tid }),
          JSON.stringify({ type: "turn.started" }),
          JSON.stringify({ type: "item.completed", item: { id: "item_0", type: "agent_message", text: "ok" } }),
          JSON.stringify({ type: "turn.completed", usage: { input_tokens: 2300, cached_input_tokens: 1250, output_tokens: 95 } }),
        ],
        rolloutLines: [
          JSON.stringify({
            type: "token_usage_record",
            payload: { usage: { input_tokens: 100, cached_input_tokens: 50, output_tokens: 5, total_tokens: 105 } },
          }),
        ],
      },
    });

    const factory = createCodexCliSessionFactory({
      codexBin: harness.binPath,
      authFile: harness.authFile,
      homesDir: harness.homesDir,
      modelId: "gpt-6-luna",
      reasoningEffort: "low",
      contextWindow: 258_400,
      pricing: { inputPerMTok: 2.0, cachedInputPerMTok: 0.5, outputPerMTok: 8.0 },
      env: harness.env,
    });

    const trialWorkspace = await makeTempDir("codex-e2e-ws-");
    const trial = await runProbeTrial({
      variant: inventory,
      budget: 12_000,
      trial: 1,
      arm: CODEX_CLI_ARM,
      plan: compactionPlanForBudget(12_000, 258_400, 4_000),
      workspace: trialWorkspace,
      createSession: factory,
      modelId: "codex-cli/gpt-6-luna",
      thinkingLevel: "low",
      runtime: "codex",
      contextWindow: 258_400,
    });

    expect(trial.status, trial.errorMessage).toBe("completed");
    expect(trial.runtime).toBe("codex");
    expect(trial.compactions).toHaveLength(1);
    expect(trial.failedCompactions).toBe(0);
    expect(trial.compactions[0]!.summary).toBe(CODEX_COMPACTION_SUMMARY_PLACEHOLDER);
    expect(trial.compactionUsage.modelCalls).toBe(1);
    expect(trial.compactionUsage.cost).toBeGreaterThan(0);
    expect(trial.steps).toHaveLength(30);
    expect(trial.usage.modelCalls).toBe(30);
    expect(trial.peakContextTokens).toBe(1250);
    expect(trial.armStats).toHaveLength(1);
    expect(trial.armStats[0]!.source).toBe(CODEX_CLI_ARM);
    expect(trial.armStats[0]!.stats).toMatchObject({
      threadId: tid,
      cliVersion: "0.172.0",
      autoCompactTokenLimit: 25_400,
      limitOffset: 13_400,
      turns: 30,
      rateLimitPrimaryUsedPercent: 17,
      rateLimitSecondaryUsedPercent: 4,
    });
    expect(existsSync(path.join(harness.homesDir, "rollouts", `${tid}.jsonl`))).toBe(true);
  }, 30_000);

  it("classifies a quota failure inside runProbeTrial identically to product runtime", async () => {
    const harness = await createFakeCodexHarness({
      threadId: "tid-quota-trial",
      turns: [
        {
          stdoutLines: [
            JSON.stringify({ type: "thread.started", thread_id: "tid-quota-trial" }),
            JSON.stringify({ type: "turn.started" }),
            JSON.stringify({ type: "item.completed", item: { id: "item_0", type: "agent_message", text: "ok" } }),
            JSON.stringify({ type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 10 } }),
          ],
          rolloutLines: [
            JSON.stringify({
              type: "token_usage_record",
              payload: { usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 10, total_tokens: 110 } },
            }),
          ],
        },
        {
          stdoutLines: [
            JSON.stringify({ type: "thread.started", thread_id: "tid-quota-trial" }),
            JSON.stringify({
              type: "turn.failed",
              error: { message: "You've hit your usage limit. Upgrade to Pro or try again in 3 hours." },
            }),
          ],
          exitCode: 1,
        },
      ],
    });
    const factory = createCodexCliSessionFactory({
      codexBin: harness.binPath,
      authFile: harness.authFile,
      homesDir: harness.homesDir,
      modelId: "gpt-6-luna",
      reasoningEffort: "low",
      contextWindow: 258_400,
      env: harness.env,
    });

    const trialWorkspace = await makeTempDir("codex-quota-ws-");
    const trial = await runProbeTrial({
      variant: inventory,
      budget: "unbounded",
      trial: 1,
      arm: CODEX_CLI_ARM,
      plan: compactionPlanForBudget("unbounded", 258_400, 4_000),
      workspace: trialWorkspace,
      createSession: factory,
      modelId: "codex-cli/gpt-6-luna",
      runtime: "codex",
      contextWindow: 258_400,
    });

    expect(trial.status).toBe("error");
    expect(trial.errorKind).toBe("quota");
    expect(trial.errorMessage).toContain("model turn ended with error:");
    expect(trial.errorMessage).toContain("You've hit your usage limit");
  });
});

describe("preflightCodexCli and scripts/compaction-stress.mjs --runtime codex", () => {
  it("preflights auth file existence and <codexBin> --version exit code", async () => {
    const okHarness = await createFakeCodexHarness({ turns: [], versionOutput: "codex-cli 0.172.0\n", versionExitCode: 0 });
    const res = await preflightCodexCli({
      codexBin: okHarness.binPath,
      authFile: okHarness.authFile,
      env: okHarness.env,
    });
    expect(res.version).toBe("codex-cli 0.172.0");

    await expect(
      preflightCodexCli({
        codexBin: okHarness.binPath,
        authFile: path.join(okHarness.root, "missing-auth.json"),
        env: okHarness.env,
      }),
    ).rejects.toThrow(/auth file/i);

    const badVerHarness = await createFakeCodexHarness({ turns: [], versionExitCode: 1 });
    await expect(
      preflightCodexCli({
        codexBin: badVerHarness.binPath,
        authFile: badVerHarness.authFile,
        env: badVerHarness.env,
      }),
    ).rejects.toThrow(/preflight failed/i);
  });

  it("renders dry-run plan for --runtime codex and validates resume provenance mismatches", async () => {
    const tempRoot = await makeTempDir("codex-cli-script-");
    const fakeAuth = path.join(tempRoot, "dummy-auth.json");
    await writeFile(fakeAuth, "{}\n", "utf8");

    const runCli = (cliArgs: string[], extraEnv?: NodeJS.ProcessEnv) =>
      spawnSync(process.execPath, [stressScriptPath, ...cliArgs], {
        cwd: repoRoot,
        encoding: "utf8",
        env: { ...process.env, ...extraEnv },
      });

    const dryRun = runCli([
      "--runtime",
      "codex",
      "--codex-bin",
      "/usr/local/bin/fake-codex",
      "--codex-auth-file",
      fakeAuth,
      "--codex-limit-offset",
      "13400",
      "--context-window",
      "258400",
      "--split",
      "dev",
      "--budgets",
      "unbounded,12000",
      "--trials",
      "1",
    ]);
    expect(dryRun.status, dryRun.stderr).toBe(0);
    expect(dryRun.stdout).toContain("Runtime: codex (binary=/usr/local/bin/fake-codex");
    expect(dryRun.stdout).toContain(`authFile=${fakeAuth}`);
    expect(dryRun.stdout).toContain("Model: codex-cli/gpt-6-luna (reasoningEffort=low, contextWindow=258400, limitOffset=13400");
    expect(dryRun.stdout).toContain("1 arm(s) [codex-cli]");
    expect(dryRun.stdout).toContain("budget unbounded: model_auto_compact_token_limit=unset (unbounded)");
    expect(dryRun.stdout).toContain("budget 12000: model_auto_compact_token_limit=25400");
    expect(dryRun.stdout).toContain("Nothing was run.");

    // Rejects --context-window on bare runtime.
    const ctxOnBare = runCli(["--runtime", "bare", "--context-window", "258400"]);
    expect(ctxOnBare.status).not.toBe(0);
    expect(ctxOnBare.stderr).toMatch(/--context-window is only supported with --runtime codex/);

    // Rejects codex-cli under product runtime and prod-baseline under codex runtime.
    const codexOnProd = runCli(["--runtime", "product", "--arm", CODEX_CLI_ARM]);
    expect(codexOnProd.status).not.toBe(0);
    expect(codexOnProd.stderr).toMatch(/codex-runtime arm.*--runtime product/i);

    const prodOnCodex = runCli(["--runtime", "codex", "--arm", PROD_LEDGER_ARM]);
    expect(prodOnCodex.status).not.toBe(0);
    expect(prodOnCodex.stderr).toMatch(/product-runtime arm.*--runtime codex/i);

    // Resume provenance checks: codex run dir succeeds; product run dir fails unless --allow-mismatch.
    const distDir = path.join(repoRoot, "dist");
    const codeFingerprint = computeCodeFingerprint(distDir);

    const codexRunDir = path.join(tempRoot, "codex-run");
    await writeRunManifest(codexRunDir, {
      schemaVersion: 1,
      kind: "compaction-stress",
      runtime: "codex",
      provider: "codex-cli",
      modelId: "codex-cli/gpt-6-luna",
      thinkingLevel: "low",
      keepRecentTokens: 4_000,
      contextWindow: 258_400,
      split: "dev",
      variants: ["inventory"],
      budgets: [12_000],
      arms: [CODEX_CLI_ARM],
      trialsPerCell: 1,
      probeVersion: PROBE_VERSION,
      judgeVersion: JUDGE_VERSION,
      codeFingerprint,
      startedAt: new Date().toISOString(),
    });
    const resumeCodex = runCli([
      "--runtime",
      "codex",
      "--codex-auth-file",
      fakeAuth,
      "--variants",
      "inventory",
      "--budgets",
      "12000",
      "--resume",
      codexRunDir,
    ]);
    expect(resumeCodex.status, resumeCodex.stderr).toBe(0);
    expect(resumeCodex.stdout).toContain(`Resume: ${codexRunDir}`);

    const productRunDir = path.join(tempRoot, "product-run");
    await writeRunManifest(productRunDir, {
      schemaVersion: 1,
      kind: "compaction-stress",
      runtime: "product",
      provider: "openai-codex",
      modelId: "openai-codex/gpt-6-luna",
      memoryModelId: "openai-codex/gpt-6-luna",
      thinkingLevel: "low",
      keepRecentTokens: 4_000,
      contextWindow: 258_400,
      split: "dev",
      variants: ["inventory"],
      budgets: [12_000],
      arms: [PROD_BASELINE_ARM],
      trialsPerCell: 1,
      probeVersion: PROBE_VERSION,
      judgeVersion: JUDGE_VERSION,
      codeFingerprint,
      startedAt: new Date().toISOString(),
    });
    const resumeMismatch = runCli([
      "--runtime",
      "codex",
      "--codex-auth-file",
      fakeAuth,
      "--variants",
      "inventory",
      "--budgets",
      "12000",
      "--resume",
      productRunDir,
    ]);
    expect(resumeMismatch.status).toBe(2);
    expect(resumeMismatch.stderr).toContain("manifest.runtime");
    expect(resumeMismatch.stderr).toContain('expected="codex"');
    expect(resumeMismatch.stderr).toContain('found="product"');

    const resumeAllowed = runCli([
      "--runtime",
      "codex",
      "--codex-auth-file",
      fakeAuth,
      "--variants",
      "inventory",
      "--budgets",
      "12000",
      "--resume",
      productRunDir,
      "--allow-mismatch",
    ]);
    expect(resumeAllowed.status, resumeAllowed.stderr).toBe(0);
    expect(resumeAllowed.stdout).toContain("WARNING: --allow-mismatch active");
  }, 30_000);

  it("runCompactionStress stamps runtime='codex' in manifest and report", async () => {
    const runDir = await makeTempDir("codex-stress-run-");
    const scratchRoot = await makeTempDir("codex-stress-scratch-");
    const tid = "01a21832-manifest-test";
    const harness = await createFakeCodexHarness({
      threadId: tid,
      turns: [],
      defaultTurn: {
        stdoutLines: [
          JSON.stringify({ type: "thread.started", thread_id: tid }),
          JSON.stringify({ type: "turn.started" }),
          JSON.stringify({ type: "item.completed", item: { id: "item_0", type: "agent_message", text: "ok" } }),
          JSON.stringify({ type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 50, output_tokens: 10 } }),
        ],
        rolloutLines: [
          JSON.stringify({ type: "session_meta", payload: { id: tid, cli_version: "0.172.0" } }),
          JSON.stringify({
            type: "token_usage_record",
            payload: { usage: { input_tokens: 100, cached_input_tokens: 50, output_tokens: 10, total_tokens: 110 } },
          }),
          JSON.stringify({
            type: "event_msg",
            payload: { type: "token_count", rate_limits: { primary: { used_percent: 23 }, secondary: { used_percent: 5 } } },
          }),
        ],
      },
    });
    const factory = createCodexCliSessionFactory({
      codexBin: harness.binPath,
      authFile: harness.authFile,
      homesDir: harness.homesDir,
      modelId: "gpt-6-luna",
      reasoningEffort: "low",
      contextWindow: 258_400,
      env: harness.env,
    });

    const report = await runCompactionStress({
      runtime: "codex",
      runDir,
      scratchRoot,
      variants: [inventory],
      budgets: ["unbounded"],
      trialsPerCell: 1,
      contextWindow: 258_400,
      keepRecentTokens: 4_000,
      arms: [{ name: CODEX_CLI_ARM }],
      modelId: "codex-cli/gpt-6-luna",
      thinkingLevel: "low",
      createSession: factory,
    });

    expect(report.runtime).toBe("codex");
    expect(report.manifest?.runtime).toBe("codex");
    expect(report.manifest?.modelId).toBe("codex-cli/gpt-6-luna");
    expect(report.manifest?.memoryModelId).toBeUndefined();
    expect(report.trials).toHaveLength(1);
    expect(report.trials[0]!.status).toBe("completed");
    expect(report.trials[0]!.armStats[0]!.stats.rateLimitPrimaryUsedPercent).toBe(23);
  }, 30_000);

  it("runs scripts/compaction-stress.mjs --runtime codex --live --yes with fake binary, printing pricing warning and rateLimitPrimary", async () => {
    const tid = "01a21832-live-cli";
    const harness = await createFakeCodexHarness({
      threadId: tid,
      versionOutput: "codex-cli 0.172.0\n",
      versionExitCode: 0,
      turns: [],
      defaultTurn: {
        stdoutLines: [
          JSON.stringify({ type: "thread.started", thread_id: tid }),
          JSON.stringify({ type: "turn.started" }),
          JSON.stringify({ type: "item.completed", item: { id: "item_0", type: "agent_message", text: "ok" } }),
          JSON.stringify({ type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 50, output_tokens: 10 } }),
        ],
        rolloutLines: [
          JSON.stringify({ type: "session_meta", payload: { id: tid, cli_version: "0.172.0" } }),
          JSON.stringify({
            type: "token_usage_record",
            payload: { usage: { input_tokens: 100, cached_input_tokens: 50, output_tokens: 10, total_tokens: 110 } },
          }),
          JSON.stringify({
            type: "event_msg",
            payload: { type: "token_count", rate_limits: { primary: { used_percent: 42 }, secondary: { used_percent: 8 } } },
          }),
        ],
      },
    });

    const runDir = path.join(harness.root, "live-run");
    const fakeHome = path.join(harness.root, "fake-home");
    await mkdir(fakeHome, { recursive: true });
    const distDir = path.join(repoRoot, "dist");
    const codeFingerprint = computeCodeFingerprint(distDir);
    await writeRunManifest(runDir, {
      schemaVersion: 1,
      kind: "compaction-stress",
      runtime: "codex",
      provider: "codex-cli",
      modelId: "codex-cli/gpt-6-luna",
      thinkingLevel: "low",
      keepRecentTokens: 4_000,
      contextWindow: 258_400,
      split: "dev",
      variants: ["inventory"],
      budgets: ["unbounded"],
      arms: [CODEX_CLI_ARM],
      trialsPerCell: 1,
      probeVersion: PROBE_VERSION,
      judgeVersion: JUDGE_VERSION,
      codeFingerprint,
      startedAt: new Date().toISOString(),
    });

    const res = spawnSync(
      process.execPath,
      [
        stressScriptPath,
        "--runtime",
        "codex",
        "--live",
        "--yes",
        "--codex-bin",
        harness.binPath,
        "--codex-auth-file",
        harness.authFile,
        "--price-model",
        "missing-provider/missing-model",
        "--models-store",
        path.join(fakeHome, "models-store.json"),
        "--auth-file",
        path.join(fakeHome, "pi-auth.json"),
        "--variants",
        "inventory",
        "--budgets",
        "unbounded",
        "--trials",
        "1",
        "--resume",
        runDir,
      ],
      {
        cwd: repoRoot,
        encoding: "utf8",
        env: { ...harness.env, HOME: fakeHome },
      },
    );

    expect(res.status, res.stderr).toBe(0);
    expect(res.stderr).toContain('Warning: pricing model "missing-provider/missing-model" not found');
    expect(res.stderr).toContain("rateLimitPrimary=42%");
    expect(res.stdout).toContain("- Runtime: codex");
    expect(existsSync(path.join(runDir, "codex-homes", "rollouts", `${tid}.jsonl`))).toBe(true);
    expect(existsSync(path.join(runDir, "report.json"))).toBe(true);
    expect(existsSync(path.join(runDir, "report.md"))).toBe(true);
  }, 30_000);
});
