import { execFileSync, spawn } from "node:child_process";
import { chmodSync, Dirent, mkdirSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EMPTY_USAGE } from "../src/agent-runtime/results.js";
import { resolveProductPaths } from "../src/app-shell/paths.js";
import { createProductRuntime } from "../src/app-shell/runtime.js";
import { LEDGER_ENTRY_TYPE } from "../src/context-engine/compaction/ledger.js";
import {
  computeSpanIdempotencyKey,
  createLedgerExtension,
} from "../src/context-engine/compaction/ledger-extension.js";
import {
  DEFAULT_GREP_FALLTHROUGH_MAX_CHARS,
  DEFAULT_RECALL_OUTPUT_MAX_CHARS,
  GREP_FALLTHROUGH_OPEN_TAG,
  grepFallthroughFromIndex,
  recallOutputFromIndex,
  type IndexedOutput,
  type OutputIndex,
} from "../src/context-engine/compaction/output-recall.js";
import {
  buildSteps,
  computeRecoveryCost,
  instantiateProbe,
  JUDGE_VERSION,
  PROBE_VARIANTS,
  PROBE_VERSION,
} from "../src/evaluation/compaction-probe.js";
import {
  createStepTimeoutTracker,
  loadResumeState,
  PROD_LEDGER_ARM,
  readRunManifest,
  runCompactionStress,
  trialIdFor,
  type ProbeSessionEvent,
  type TrialResult,
} from "../src/evaluation/compaction-stress.js";
import { rejudgeRunDirectory } from "../src/evaluation/rejudge.js";
import { MemoryModelResolver } from "../src/memory/memory-model.js";
import { MemoryStore } from "../src/memory/memory-store.js";
import { WorkspaceObservationStore } from "../src/memory/observation-store.js";
import { NodeSqliteStore } from "../src/memory/sqlite.js";
import { EventLog } from "../src/observability/event-log.js";
import {
  BubblewrapSandbox,
  MAX_BWRAP_ARGS,
  MAX_BWRAP_ARGV_BYTES,
  probeBubblewrap,
  SandboxViolationError,
} from "../src/sandbox/bwrap-sandbox.js";
import {
  collectWorkspaceSensitivePaths,
  type WorkspaceSensitiveScanOptions,
} from "../src/tool-policy/sensitive-paths.js";
import { createHermeticModelRuntime } from "./helpers/hermetic-model-runtime.js";

const tempDirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(prefix = "review8-"): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makePaths(home: string) {
  return resolveProductPaths(
    {
      HOME: home,
      XDG_DATA_HOME: path.join(home, "data"),
      XDG_CONFIG_HOME: path.join(home, "config"),
      XDG_CACHE_HOME: path.join(home, "cache"),
    },
    "linux",
  );
}

function makeMsgEntry(
  id: string,
  parentId: string | null,
  role: "user" | "assistant",
  text: string,
  timestamp: string | undefined,
): SessionEntry {
  return {
    type: "message",
    id,
    parentId,
    timestamp: timestamp ?? "",
    message:
      role === "user"
        ? { role: "user", content: text, ...(timestamp ? { timestamp: Date.parse(timestamp) } : {}) }
        : {
            role: "assistant",
            content: [{ type: "text", text }],
            ...(timestamp ? { timestamp: Date.parse(timestamp) } : {}),
          },
  } as unknown as SessionEntry;
}

function makeOutput(overrides: Partial<IndexedOutput> & Pick<IndexedOutput, "id" | "text">): IndexedOutput {
  const lines = overrides.text ? overrides.text.split(/\r?\n/) : [];
  return {
    entryId: `e-${overrides.id}`,
    toolCallId: `tc-${overrides.id}`,
    toolName: "bash",
    callSummary: `python3 scripts/${overrides.id.toLowerCase()}.py`,
    chars: overrides.text.length,
    lineCount: lines.length,
    isError: false,
    compactedAway: true,
    ...overrides,
  };
}

function makeIndex(outputs: IndexedOutput[]): OutputIndex {
  return {
    entries: outputs,
    byId: new Map(outputs.map((o) => [o.id, o])),
    byToolCallId: new Map(outputs.map((o) => [o.toolCallId, o])),
    compactedAway: outputs.filter((o) => o.compactedAway),
  };
}

const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

describe("Review 8 regressions — (a) Sandbox teardown, probe, and argv limits", () => {
  it("(a)-1: does not send any signal to child, process group, or innerPid after outer bwrap has emitted exit", async () => {
    const work = await makeTempDir("r8-a1-");
    const ws = path.join(work, "ws");
    mkdirSync(ws, { recursive: true });

    // Spawn an innocent sibling process representing a recycled PID. Fake bwrap reports its PID
    // on fd 3 and exits immediately while a short-lived background child holds stdout open so
    // `timeoutMs` fires strictly in the `exit`-to-`close` gap.
    const innocent = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
    const fakeBwrap = path.join(work, "fake-bwrap-pid.sh");
    writeFileSync(
      fakeBwrap,
      [
        "#!/bin/sh",
        `printf '{"child-pid": %s}\\n' "${innocent.pid}" >&3`,
        "sleep 1 &",
        "exit 0",
      ].join("\n") + "\n",
    );
    chmodSync(fakeBwrap, 0o755);

    const sb = new BubblewrapSandbox({ projectRoot: ws, mode: "workspace-write", executable: fakeBwrap });
    try {
      await expect(sb.exec(["true"], { timeoutMs: 120 })).rejects.toThrow(/timed out/);
      await new Promise((r) => setTimeout(r, 50));
      let innocentAlive = true;
      try {
        process.kill(innocent.pid!, 0);
      } catch {
        innocentAlive = false;
      }
      expect(innocentAlive).toBe(true);
    } finally {
      try {
        innocent.kill("SIGKILL");
      } catch {
        // already exited
      }
    }
  });

  it("(a)-2: probeBubblewrap() tests --info-fd so unsupported bwrap fails at probe time with a clear reason", async () => {
    const work = await makeTempDir("r8-a2-");
    const oldBwrap = path.join(work, "old-bwrap.sh");
    writeFileSync(
      oldBwrap,
      [
        "#!/bin/sh",
        'if [ "$1" = "--version" ]; then echo "bubblewrap 0.2.1"; exit 0; fi',
        'for a in "$@"; do',
        '  if [ "$a" = "--info-fd" ]; then echo "bwrap: Unknown option --info-fd" >&2; exit 1; fi',
        "done",
        "exit 0",
      ].join("\n") + "\n",
    );
    chmodSync(oldBwrap, 0o755);

    const probe = probeBubblewrap(oldBwrap);
    expect(probe.available).toBe(false);
    expect(probe.reason).toContain("--info-fd");
  });

  it("(a)-3: exec() enforces MAX_BWRAP_ARGS and MAX_BWRAP_ARGV_BYTES against the actual spawned argv (including --info-fd 3)", async () => {
    const work = await makeTempDir("r8-a3-");
    const ws = path.join(work, "ws");
    mkdirSync(ws, { recursive: true });

    const fakeBwrap = path.join(work, "fake-bwrap-argc.sh");
    writeFileSync(fakeBwrap, '#!/bin/sh\necho "ARGC=$#"\nexit 0\n');
    chmodSync(fakeBwrap, 0o755);

    const sb = new BubblewrapSandbox({ projectRoot: ws, mode: "workspace-write", executable: fakeBwrap });
    const baseBuilt = sb.buildCommandArgs(["true"]);

    // 9,000 args in buildCommandArgs becomes 9,002 after injecting `--info-fd 3` -> must throw SandboxViolationError.
    const paddingAt9000 = MAX_BWRAP_ARGS - baseBuilt.args.length;
    const cmd9000 = ["true", ...Array.from({ length: paddingAt9000 }, () => "x")];
    await expect(sb.exec(cmd9000)).rejects.toThrow(SandboxViolationError);

    // 8,999 args in buildCommandArgs becomes 9,001 after `--info-fd 3` -> also throws SandboxViolationError.
    const cmd8999 = ["true", ...Array.from({ length: paddingAt9000 - 1 }, () => "x")];
    await expect(sb.exec(cmd8999)).rejects.toThrow(SandboxViolationError);

    // 8,998 args in buildCommandArgs becomes exactly 9,000 after `--info-fd 3` -> succeeds.
    const cmd8998 = ["true", ...Array.from({ length: paddingAt9000 - 2 }, () => "x")];
    const okRes = await sb.exec(cmd8998);
    expect(okRes.exitCode).toBe(0);
    expect(okRes.stdout.toString("utf8").trim()).toBe(`ARGC=${MAX_BWRAP_ARGS}`);

    // Byte ceiling: right under MAX_BWRAP_ARGV_BYTES before `--info-fd 3` (+12 bytes) -> must throw SandboxViolationError.
    const baseBytes = baseBuilt.args.reduce((sum, a) => sum + Buffer.byteLength(a, "utf8") + 1, 0);
    const targetPayloadBytes = MAX_BWRAP_ARGV_BYTES - baseBytes - 4; // fits without `--info-fd 3`, exceeds with +12 bytes
    const chunkSize = 60_000;
    const byteArgs: string[] = [];
    let rem = targetPayloadBytes;
    while (rem > chunkSize + 1) {
      byteArgs.push("b".repeat(chunkSize));
      rem -= chunkSize + 1;
    }
    if (rem > 1) byteArgs.push("b".repeat(rem - 1));
    await expect(sb.exec(["true", ...byteArgs])).rejects.toThrow(SandboxViolationError);
  });
});

describe("Review 8 regressions — (b) Monotonic StepTimeoutTracker", () => {
  it("(b)-1: step-timeout tracker uses monotonic clock unaffected by wall-clock Date.now() jumps", async () => {
    let fakeWallClock = 1_700_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => fakeWallClock);

    const tracker = createStepTimeoutTracker();
    tracker.beginStep();
    const stepStarted = performance.now();
    tracker.onEvent({ type: "session_activity", eventType: "turn_start" });

    // Jump wall clock backward by 60 seconds and wait 30 ms of real monotonic time.
    fakeWallClock -= 60_000;
    await new Promise((r) => setTimeout(r, 30));

    const snap = tracker.snapshot({
      stepIndex: 1,
      stepId: "s1",
      timeoutMs: 5_000,
      stepStartedMs: stepStarted,
    });
    expect(snap.stepElapsedMs).toBeGreaterThanOrEqual(20);
    expect(snap.stepElapsedMs).toBeLessThan(2_000);
    expect(snap.recentEvents[0]!.ageMs).toBeGreaterThanOrEqual(20);
    expect(snap.recentEvents[0]!.ageMs).toBeLessThan(2_000);
  });
});

describe("Review 8 regressions — (c) Privacy / forget fail-closed cutoffs", () => {
  it("(c)-1: default in-session compactionLedger (incremental:false) honours pre-forget cutoff on compaction and keeps forgotten ledger entries hidden", async () => {
    const work = await makeTempDir("r8-c1-");
    const memDir = path.join(work, "mem");
    const ws = path.join(work, "ws");
    await mkdir(ws, { recursive: true });
    const store = new MemoryStore(memDir, ws);
    await store.ensureScaffold();

    const extractedPrompts: string[] = [];
    const handlers = new Map<string, Array<(...a: unknown[]) => unknown>>();
    const appended: Array<{ customType: string; data: unknown }> = [];
    const fakePi = {
      on: (ev: string, fn: (...a: unknown[]) => unknown) => handlers.set(ev, [...(handlers.get(ev) ?? []), fn]),
      registerTool: () => {},
      appendEntry: (customType: string, data: unknown) => appended.push({ customType, data }),
      getActiveTools: () => ["recall_output"],
      setActiveTools: () => {},
    } as unknown as ExtensionAPI;

    createLedgerExtension({
      version: 2,
      projectRoot: ws,
      memoryStore: store,
      complete: async (_sys, userMsg) => {
        extractedPrompts.push(userMsg);
        return {
          text: JSON.stringify({
            observations: [{ kind: "env", claim: "POST_FORGET_FACT=ok", anchors: [], durability: "session" }],
          }),
          usage: { ...EMPTY_USAGE, modelCalls: 1 },
        };
      },
    })(fakePi);

    const tPre = new Date(Date.now() - 5_000).toISOString();
    const m1 = makeMsgEntry("m1", null, "user", "PRE_FORGET_SECRET: database port is 9999", tPre);
    const m2 = makeMsgEntry("m2", "m1", "assistant", "Noted PRE_FORGET_SECRET port 9999.", tPre);
    // Stale epoch-0 ledger entry that must stay hidden after forget.
    const dEpoch0 = {
      type: "custom",
      id: "d0",
      parentId: "m2",
      timestamp: tPre,
      customType: LEDGER_ENTRY_TYPE,
      data: {
        version: 1,
        epoch: 1,
        memoryEpoch: 0,
        added: [
          {
            id: "L01",
            kind: "env",
            claim: "OLD_FORGOTTEN_LEDGER_ENTRY=secret",
            anchors: [],
            durability: "session",
            sourceEpoch: 1,
            createdAt: tPre,
          },
        ],
        supersededIds: [],
        evictedIds: [],
      },
    } as unknown as SessionEntry;
    const m3 = makeMsgEntry("m3", "d0", "user", "keep recent turn", new Date(Date.now() + 1_000).toISOString());

    // 1. All-pre-forget span before cut: zero extraction calls, zero leak.
    await handlers.get("session_start")![0]!(
      { reason: "startup" },
      { sessionManager: { getBranch: () => [m1, m2, dEpoch0] }, model: { contextWindow: 128_000 } },
    );
    await store.forget("workspace");
    const { lastForgetMs } = await store.readEpochInfo("workspace");
    const branch1 = [m1, m2, dEpoch0, m3];

    await handlers.get("session_before_compact")![0]!(
      {
        reason: "threshold",
        branchEntries: branch1,
        signal: new AbortController().signal,
        preparation: {
          messagesToSummarize: [(m1 as any).message, (m2 as any).message],
          turnPrefixMessages: [],
          firstKeptEntryId: "m3",
          fileOps: { read: [], written: [], edited: [] },
        },
      },
      { sessionManager: { getBranch: () => branch1 }, model: { contextWindow: 128_000 } },
    );
    expect(extractedPrompts).toHaveLength(0);

    // 2. Mixed span (pre-forget m1/m2 + post-forget m4 before cut m5): only m4 is extracted,
    //    and forgotten epoch-0 ledger entry L01 is NOT present in the extraction prompt or summary.
    const tPost = new Date((lastForgetMs ?? Date.now()) + 2_000).toISOString();
    const m4 = makeMsgEntry("m4", "m3", "user", "POST_FORGET_PUBLIC_FACT: port is 4321", tPost);
    const m5 = makeMsgEntry("m5", "m4", "assistant", "Kept post-forget turn", tPost);
    const branch2 = [m1, m2, dEpoch0, m3, m4, m5];

    await handlers.get("session_before_compact")![0]!(
      {
        reason: "threshold",
        branchEntries: branch2,
        signal: new AbortController().signal,
        preparation: {
          messagesToSummarize: [(m1 as any).message, (m2 as any).message, (m3 as any).message, (m4 as any).message],
          turnPrefixMessages: [],
          firstKeptEntryId: "m5",
          fileOps: { read: [], written: [], edited: [] },
        },
      },
      { sessionManager: { getBranch: () => branch2 }, model: { contextWindow: 128_000 } },
    );
    expect(extractedPrompts).toHaveLength(1);
    expect(extractedPrompts[0]).toContain("POST_FORGET_PUBLIC_FACT");
    expect(extractedPrompts[0]).not.toContain("PRE_FORGET_SECRET");
    expect(extractedPrompts[0]).not.toContain("OLD_FORGOTTEN_LEDGER_ENTRY");
  });

  it("(c)-2: sibling branch fails closed when pre-forget messages follow a shared prefix with a current-epoch store watermark", async () => {
    const work = await makeTempDir("r8-c2-");
    const memDir = path.join(work, "mem");
    const ws = path.join(work, "ws");
    await mkdir(ws, { recursive: true });
    const store = new MemoryStore(memDir, ws);
    await store.ensureScaffold();
    const obs = new WorkspaceObservationStore(store);

    await store.forget("workspace");
    const { epoch: epoch1, lastForgetMs } = await store.readEpochInfo("workspace");

    // Shared prefix e1->e2 recorded while clock was fast before NTP stepped back;
    // Branch A recorded pre-forget secrets a1/a2 at ts <= lastForgetMs.
    const tsAhead = new Date(lastForgetMs! + 5_000).toISOString();
    const tsPreForget = new Date(lastForgetMs! - 2_000).toISOString();
    const e1 = makeMsgEntry("e1", null, "user", "Shared intro turn", tsAhead);
    const e2 = makeMsgEntry("e2", "e1", "assistant", "Shared intro reply", tsAhead);
    const a1 = makeMsgEntry("a1", "e2", "user", `PRE_FORGET_BRANCH_A_SECRET=topsecret ${"x".repeat(60)}`, tsPreForget);
    const a2 = makeMsgEntry("a2", "a1", "assistant", `Confirmed PRE_FORGET_BRANCH_A_SECRET ${"y".repeat(60)}`, tsPreForget);

    // Branch B ([e1, e2]) committed in epoch 1 (recording watermark e2 in store).
    await obs.commitExtraction({
      sessionId: "sess-c2",
      memoryEpoch: epoch1,
      idempotencyKey: computeSpanIdempotencyKey({
        sessionId: "sess-c2",
        memoryEpoch: epoch1,
        firstEntryId: "e1",
        lastEntryId: "e2",
      }),
      firstEntryId: "e1",
      lastEntryId: "e2",
      watermarkEntryId: "e2",
      added: [],
    });

    const extracted: string[] = [];
    const tracked: Promise<unknown>[] = [];
    const handlers = new Map<string, Array<(...a: unknown[]) => unknown>>();
    createLedgerExtension({
      version: 2,
      projectRoot: ws,
      sessionId: "sess-c2",
      memoryStore: store,
      observationStore: obs,
      includeUserInstructions: false,
      incremental: true,
      track: <T>(p: Promise<T>) => {
        tracked.push(p);
        return p;
      },
      complete: async (_sys, userMsg) => {
        extracted.push(userMsg);
        return { text: "[]", usage: { ...EMPTY_USAGE, modelCalls: 1 } };
      },
    })({
      on: (ev: string, fn: (...a: unknown[]) => unknown) => handlers.set(ev, [...(handlers.get(ev) ?? []), fn]),
      registerTool: () => {},
      appendEntry: () => {},
    } as unknown as ExtensionAPI);

    const ctxA = { sessionManager: { getBranch: () => [e1, e2, a1, a2] } };
    await handlers.get("session_tree")![0]!({}, ctxA);
    handlers.get("session_shutdown")![0]!({ reason: "quit" }, ctxA);
    await Promise.all(tracked);

    expect(extracted).toHaveLength(0);
  });

  it("(c)-3: missing/unparseable timestamp is treated as pre-forget and scan continues across remaining pre-forget entries", async () => {
    const work = await makeTempDir("r8-c3-");
    const memDir = path.join(work, "mem");
    const ws = path.join(work, "ws");
    await mkdir(ws, { recursive: true });
    const store = new MemoryStore(memDir, ws);
    await store.ensureScaffold();
    const obs = new WorkspaceObservationStore(store);

    await store.forget("workspace");
    const { epoch: epoch1, lastForgetMs } = await store.readEpochInfo("workspace");
    const tsPre = new Date(lastForgetMs! - 5_000).toISOString();

    const m0 = makeMsgEntry("m0", null, "user", "legacy entry with no timestamp", undefined);
    const m1 = makeMsgEntry("m1", "m0", "user", `PRE_FORGET_MISSING_TS_LEAK ${"a".repeat(80)}`, tsPre);
    const m2 = makeMsgEntry("m2", "m1", "assistant", `Ack PRE_FORGET_MISSING_TS_LEAK ${"b".repeat(80)}`, tsPre);
    const dCurr = {
      type: "custom",
      id: "d-curr",
      parentId: "m2",
      timestamp: new Date(lastForgetMs! + 1_000).toISOString(),
      customType: LEDGER_ENTRY_TYPE,
      data: { version: 1, epoch: 0, memoryEpoch: epoch1, added: [], supersededIds: [], evictedIds: [] },
    } as unknown as SessionEntry;

    const branch: SessionEntry[] = [m0, m1, m2, dCurr];
    const extracted: string[] = [];
    const tracked: Promise<unknown>[] = [];
    const handlers = new Map<string, Array<(...a: unknown[]) => unknown>>();
    createLedgerExtension({
      version: 2,
      projectRoot: ws,
      sessionId: "sess-c3",
      memoryStore: store,
      observationStore: obs,
      includeUserInstructions: false,
      incremental: true,
      incrementalThresholdChars: 10,
      track: <T>(p: Promise<T>) => {
        tracked.push(p);
        return p;
      },
      complete: async (_sys, userMsg) => {
        extracted.push(userMsg);
        return { text: "[]", usage: { ...EMPTY_USAGE, modelCalls: 1 } };
      },
    })({
      on: (ev: string, fn: (...a: unknown[]) => unknown) => handlers.set(ev, [...(handlers.get(ev) ?? []), fn]),
      registerTool: () => {},
      appendEntry: (customType: string, data: unknown) => {
        branch.push({
          type: "custom",
          id: `d-${branch.length}`,
          parentId: branch.at(-1)!.id,
          timestamp: new Date().toISOString(),
          customType,
          data,
        } as unknown as SessionEntry);
      },
    } as unknown as ExtensionAPI);

    const ctx = { sessionManager: { getBranch: () => branch }, model: { contextWindow: 128_000 } };
    await handlers.get("session_start")![0]!({ reason: "resume" }, ctx);
    await handlers.get("agent_settled")![0]!({}, ctx);
    await Promise.all(tracked);

    expect(extracted).toHaveLength(0);
    const syncedDelta = branch.slice(4).find((e) => e.type === "custom") as { data?: { watermarkEntryId?: string } } | undefined;
    expect(syncedDelta?.data?.watermarkEntryId).toBe("m2");
  });
});

describe("Review 8 regressions — (d) MemoryModelResolver generation counter and snapshot re-evaluation", () => {
  it("(d)-1: generation counter prevents stale in-flight evaluations across /model switches and invalidate() from serving new callers or poisoning cache", async () => {
    let p1Auth: unknown = undefined;
    let p1HasConfigured = false;
    const snapshot: unknown[] = [{ provider: "p2", id: "m2", contextWindow: 64_000, maxTokens: 4_096 }];
    let mainModel: unknown = snapshot[0];

    const fakeRuntime = {
      getAvailableSnapshot: () => snapshot,
      getModel: (prov: string, id: string) => {
        if (prov === "p1" && id === "m1") return { provider: "p1", id: "m1", contextWindow: 100_000, maxTokens: 4_096 };
        if (prov === "p2" && id === "m2") return { provider: "p2", id: "m2", contextWindow: 64_000, maxTokens: 4_096 };
        if (prov === "p3" && id === "m3") return { provider: "p3", id: "m3", contextWindow: 200_000, maxTokens: 8_192 };
        return undefined;
      },
      hasConfiguredAuth: (prov: string) => (prov === "p1" ? p1HasConfigured : true),
      checkAuth: async (prov: string) => {
        const captured = prov === "p1" ? p1Auth : { type: "api_key", source: "env" };
        await new Promise((r) => setTimeout(r, 60));
        return captured;
      },
    };

    const resolver = new MemoryModelResolver({
      modelRuntime: fakeRuntime as never,
      defaultMemoryModel: { provider: "p1", modelId: "m1", thinkingLevel: "low" },
      getMainModel: () => mainModel as never,
    });

    // 1. Main model switches mid-flight (even without invalidate()): Caller 2 must get p3/m3, not stale p2/m2.
    const p1Promise = resolver.resolve();
    await new Promise((r) => setTimeout(r, 15));
    mainModel = { provider: "p3", id: "m3", contextWindow: 200_000, maxTokens: 8_192 };
    const p2Promise = resolver.resolve();
    const [r1, r2] = await Promise.all([p1Promise, p2Promise]);
    expect(r1.binding?.provider).toBe("p2");
    expect(r2.binding?.provider).toBe("p3");
    expect(r2.binding?.modelId).toBe("m3");

    // 2. invalidate() mid-flight: settling pA must NOT write stale p3/m3 into the cache.
    resolver.invalidate();
    const pA = resolver.resolve();
    await new Promise((r) => setTimeout(r, 15));
    p1Auth = { type: "api_key", source: "env" };
    p1HasConfigured = true;
    resolver.invalidate();
    await pA;

    const afterInvalidate = await resolver.resolve();
    expect(afterInvalidate.source).toBe("default");
    expect(afterInvalidate.binding).toEqual({ provider: "p1", modelId: "m1", thinkingLevel: "low" });
  });

  it("(d)-2 and (d)-3: re-evaluates on snapshot change, picking up metadata (baseUrl) updates and live checkAuth revocations", async () => {
    let currentBaseUrl = "https://old.endpoint.example/v1";
    let snapshot: unknown[] = [{ provider: "p1", id: "m1", contextWindow: 100_000, maxTokens: 4_096, baseUrl: currentBaseUrl }];
    let checkAuthValue: unknown = { type: "api_key", source: "env" };
    const mainModel = snapshot[0];

    const fakeRuntime = {
      getAvailableSnapshot: () => snapshot,
      getModel: (prov: string, id: string) =>
        prov === "p1" && id === "m1"
          ? { provider: "p1", id: "m1", contextWindow: 100_000, maxTokens: 4_096, baseUrl: currentBaseUrl }
          : undefined,
      hasConfiguredAuth: () => true,
      checkAuth: async () => checkAuthValue,
    };

    const resolver = new MemoryModelResolver({
      modelRuntime: fakeRuntime as never,
      defaultMemoryModel: { provider: "p1", modelId: "m1", thinkingLevel: "low" },
      getMainModel: () => mainModel as never,
    });

    const r1 = await resolver.resolve();
    expect((r1.model as { baseUrl?: string } | undefined)?.baseUrl).toBe("https://old.endpoint.example/v1");

    // (d)-3: baseUrl changes while contextWindow/maxTokens stay unchanged and snapshot refreshes.
    currentBaseUrl = "https://new.endpoint.example/v1";
    snapshot = [{ provider: "p1", id: "m1", contextWindow: 100_000, maxTokens: 4_096, baseUrl: currentBaseUrl }];
    const r2 = await resolver.resolve();
    expect((r2.model as { baseUrl?: string } | undefined)?.baseUrl).toBe("https://new.endpoint.example/v1");

    // (d)-2: checkAuth returns undefined (revoked) while hasConfiguredAuth stays true and snapshot refreshes.
    checkAuthValue = undefined;
    snapshot = [...snapshot];
    const r3 = await resolver.resolve();
    expect(r3.usable).toBe(false);
    expect(r3.source).toBe("disabled");
  });
});

describe("Review 8 regressions — (e) Sensitive-path scanner", () => {
  it("(e)-1: falls back to lstatSync when dirents report unknown type (DT_UNKNOWN) across every scanner loop", async () => {
    const work = await makeTempDir("r8-e1-");
    const ws = path.join(work, "ws");
    const extDocker = path.join(work, "ext-docker");
    const extSecrets = path.join(work, "ext-secrets");
    mkdirSync(path.join(ws, "sub", ".ssh"), { recursive: true });
    mkdirSync(path.join(ws, ".git", "hooks"), { recursive: true });
    mkdirSync(extDocker, { recursive: true });
    mkdirSync(extSecrets, { recursive: true });

    const rootEnv = path.join(ws, ".env");
    const sshKey = path.join(ws, "sub", ".ssh", "id_rsa");
    const gitEnv = path.join(ws, ".git", "hooks", ".env");
    const extPrivPem = path.join(extSecrets, "priv.pem");
    writeFileSync(rootEnv, "SECRET=1\n");
    writeFileSync(sshKey, "SSH_SECRET\n");
    writeFileSync(gitEnv, "GIT_SECRET=1\n");
    writeFileSync(extPrivPem, "-----BEGIN PRIVATE KEY-----\nSECRET\n-----END PRIVATE KEY-----\n");
    symlinkSync(extPrivPem, path.join(extDocker, "notes.txt"));
    symlinkSync(extDocker, path.join(ws, ".docker"));

    const UnknownDirent = Dirent as unknown as new (name: string, type: number, parentPath: string) => Dirent;
    const unknownReadDir = (dirPath: string): Dirent[] =>
      readdirSync(dirPath, { withFileTypes: true }).map((entry) => {
        const synthetic = new UnknownDirent(entry.name, 0, dirPath);
        expect(synthetic.isFile()).toBe(false);
        expect(synthetic.isDirectory()).toBe(false);
        expect(synthetic.isSymbolicLink()).toBe(false);
        return synthetic;
      });

    const scan = collectWorkspaceSensitivePaths(ws, {
      readDir: unknownReadDir,
    } as WorkspaceSensitiveScanOptions);

    expect(scan.files).toContain(rootEnv);
    expect(scan.directories).toContain(path.join(ws, "sub", ".ssh"));
    expect(scan.sensitiveFileInodes.size).toBeGreaterThanOrEqual(4);
    expect(scan.files).toContain(gitEnv);
    expect(scan.files).toContain(extPrivPem);
  });

  it("(e)-2: skips objects/ only when direct child of .git/, scanning nested .git/hooks/objects/.env", async () => {
    const work = await makeTempDir("r8-e2-");
    const repo = path.join(work, "repo");
    mkdirSync(repo, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: repo });

    // Direct .git/objects/ secret is skipped (bounded .git/objects/ rule).
    const directObjSecret = path.join(repo, ".git", "objects", ".env");
    writeFileSync(directObjSecret, "DIRECT_OBJ_SKIPPED=1\n");

    // Nested .git/hooks/objects/.env MUST be detected and masked!
    mkdirSync(path.join(repo, ".git", "hooks", "objects"), { recursive: true });
    const nestedObjSecret = path.join(repo, ".git", "hooks", "objects", ".env");
    writeFileSync(nestedObjSecret, "DEEP_DOTGIT_OBJECTS_SECRET=hunter2\n");

    const scan = collectWorkspaceSensitivePaths(repo);
    expect(scan.files).not.toContain(directObjSecret);
    expect(scan.files).toContain(nestedObjSecret);

    if (probeBubblewrap().available) {
      const sb = new BubblewrapSandbox({ projectRoot: repo, mode: "workspace-write" });
      const res = await sb.execBash("cat .git/hooks/objects/.env");
      expect(res.stdout.toString("utf8")).toBe("");
    }
  });

  it("(e)-3: multi-segment symlink child check classifies by resolved target basename, not link name", async () => {
    const work = await makeTempDir("r8-e3-");
    const ws = path.join(work, "ws");
    const extDocker = path.join(work, "ext-docker");
    const extSecrets = path.join(work, "ext-secrets");
    mkdirSync(ws, { recursive: true });
    mkdirSync(extDocker, { recursive: true });
    mkdirSync(extSecrets, { recursive: true });

    const privPem = path.join(extSecrets, "priv.pem");
    writeFileSync(privPem, "-----BEGIN PRIVATE KEY-----\nEXT_DOCKER_SYMLINK_SECRET\n-----END PRIVATE KEY-----\n");
    symlinkSync(privPem, path.join(extDocker, "notes.txt"));
    symlinkSync(extDocker, path.join(ws, ".docker"));

    const scan = collectWorkspaceSensitivePaths(ws);
    expect(scan.files).toContain(privPem);
  });
});

describe("Review 8 regressions — (f) Output lookup caps, term fallback, surrogates, grep file scope, compacted-only", () => {
  it("(f)-1: enforces final hard char cap on every recall_output and grep fall-through path and clamps echoed queries", () => {
    const o1 = makeOutput({ id: "O01", text: "alpha beta gamma\nsecond line\nthird line" });
    const idx = makeIndex([o1]);

    // (i) 3,500-char query on zero matches (search-all and by-id)
    const longMiss = "q".repeat(3_500);
    const rMissAll = recallOutputFromIndex(idx, { query: longMiss });
    const rMissById = recallOutputFromIndex(idx, { id: "O01", query: longMiss });
    expect(rMissAll.text.length).toBeLessThanOrEqual(DEFAULT_RECALL_OUTPUT_MAX_CHARS);
    expect(rMissById.text.length).toBeLessThanOrEqual(DEFAULT_RECALL_OUTPUT_MAX_CHARS);
    expect(rMissAll.text.length).toBeLessThan(600);
    expect(rMissById.text.length).toBeLessThan(600);

    // (ii) Long multi-term query triggering usedTermFallback (search-all and by-id)
    const longFallback = `gamma ${"alpha ".repeat(500)}alpha`;
    const rFbAll = recallOutputFromIndex(idx, { query: longFallback });
    const rFbById = recallOutputFromIndex(idx, { id: "O01", query: longFallback });
    expect(rFbAll.text.length).toBeLessThanOrEqual(DEFAULT_RECALL_OUTPUT_MAX_CHARS);
    expect(rFbById.text.length).toBeLessThanOrEqual(DEFAULT_RECALL_OUTPUT_MAX_CHARS);

    // (iii) Single-output search with tight maxChars: 220
    const manyLines = Array.from({ length: 40 }, (_, i) => `row-${i} needle=1 ${"z".repeat(40)}`).join("\n");
    const rSingleTight = recallOutputFromIndex(
      makeIndex([makeOutput({ id: "O01", text: manyLines })]),
      { id: "O01", query: "needle", context: 0 },
      { maxChars: 220 },
    );
    expect(rSingleTight.text.length).toBeLessThanOrEqual(220);

    // (iv) grepFallthroughFromIndex with control chars expanding in JSON.stringify + long MCP toolName (default 800 & tight 250)
    const ctrlPattern = "\x01".repeat(48);
    const mcpOutput = makeOutput({
      id: "O01",
      toolName: "mcp_" + "very_long_server_and_tool_identifier_".repeat(5),
      callSummary: "python3 scripts/very_long_diagnostic_command_name_exceeding_sixty_chars.py --verbose",
      text: `line1 ${ctrlPattern} ${"X".repeat(200)}\nline2 ${ctrlPattern} ${"Y".repeat(200)}`,
    });
    const rGrepDefault = grepFallthroughFromIndex(makeIndex([mcpOutput]), { pattern: ctrlPattern, literal: true });
    expect(rGrepDefault.matched).toBe(true);
    expect(rGrepDefault.text.length).toBeLessThanOrEqual(DEFAULT_GREP_FALLTHROUGH_MAX_CHARS);
    expect(rGrepDefault.record.appendedChars).toBe(rGrepDefault.text.length);

    const rGrepTight = grepFallthroughFromIndex(
      makeIndex([makeOutput({ id: "O01", text: "hit line" })]),
      { pattern: "hit" },
      { maxChars: 250 },
    );
    expect(rGrepTight.matched).toBe(true);
    expect(rGrepTight.text.length).toBeLessThanOrEqual(250);
    expect(rGrepTight.record.appendedChars).toBe(rGrepTight.text.length);
  });

  it("(f)-2: all-terms fallback ignores terms shorter than 2 characters and skips fallback when no usable term remains", () => {
    const idx = makeIndex([
      makeOutput({
        id: "O01",
        text: "database_connection_established\nbackground_worker_ready\nport_number=8443",
      }),
    ]);

    const rShortOnly = recallOutputFromIndex(idx, { query: "a b" });
    expect(rShortOnly.matches).toBe(0);
    expect(rShortOnly.usedTermFallback).toBeUndefined();

    const rMixed = recallOutputFromIndex(idx, { query: "port a" });
    expect(rMixed.usedTermFallback).toBe(true);
    expect(rMixed.matches).toBe(1);
    expect(rMixed.text).toContain("port_number=8443");
    expect(rMixed.text).not.toContain("database_connection_established");
  });

  it("(f)-3: clipping never splits a UTF-16 surrogate pair", () => {
    for (let pad = 0; pad < 10; pad += 1) {
      const emojiLine = `needle${"x".repeat(pad)} ${"😀".repeat(300)}`;
      const idx = makeIndex([makeOutput({ id: "O01", text: emojiLine })]);

      const rGrep = grepFallthroughFromIndex(idx, { pattern: "needle" });
      expect(LONE_SURROGATE_RE.test(rGrep.text)).toBe(false);

      const rRecall = recallOutputFromIndex(idx, { id: "O01", query: "needle", context: 0 }, { maxChars: 240 + pad });
      expect(LONE_SURROGATE_RE.test(rRecall.text)).toBe(false);
    }
  });

  it("(f)-4: skips grep fall-through when path resolves to an existing regular file, keeping directory and unscoped fall-through", async () => {
    const workspace = await makeTempDir("r8-f4-ws-");
    const home = await makeTempDir("r8-f4-home-");
    const paths = makePaths(home);
    const safetyMode = probeBubblewrap().available ? "bwrap" : "guarded";

    await mkdir(path.join(workspace, "sub"), { recursive: true });
    await writeFile(path.join(workspace, "service.yaml"), "workspace_marker: present_in_file\n", "utf8");
    await writeFile(path.join(workspace, "sub", "other.yaml"), "other_key: 1\n", "utf8");
    await writeFile(
      path.join(workspace, "probe.py"),
      [
        "for i in range(1, 90):",
        "    print(f'row-{i:03d} filler={i} status=nominal')",
        "print('row-090 ' + 'compacted_' + 'only_metric=7711')",
        "for i in range(91, 130):",
        "    print(f'row-{i:03d} filler={i} status=nominal')",
      ].join("\n"),
      "utf8",
    );

    const results: Record<string, string> = {};
    let turn = 0;
    const provider = fauxProvider({
      provider: `r8-f4-${crypto.randomUUID()}`,
      models: [
        {
          id: "faux-f4",
          name: "Faux F4",
          reasoning: false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 32_000,
          maxTokens: 2_048,
        },
      ],
    });
    const lastMsgText = (ctx: { messages?: Array<{ content?: unknown }> }) => {
      const last = ctx.messages?.[ctx.messages.length - 1];
      if (!last) return "";
      if (typeof last.content === "string") return last.content;
      if (Array.isArray(last.content)) {
        return last.content
          .map((c) => (c && typeof c === "object" && "text" in c ? String((c as { text: unknown }).text) : ""))
          .join("\n");
      }
      return "";
    };
    provider.setResponses(
      Array.from({ length: 16 }, () => (ctx: { systemPrompt?: string; messages?: Array<{ content?: unknown }> }) => {
        const sys = ctx.systemPrompt ?? "";
        if (sys.includes("memory assistant")) return fauxAssistantMessage("NO_REPLY");
        if (sys.includes("observation ledger")) return fauxAssistantMessage(JSON.stringify({ observations: [] }));
        if (sys.includes("summariz")) return fauxAssistantMessage("## Goal\nContinue.");
        turn += 1;
        if (turn === 1) return fauxAssistantMessage([fauxToolCall("bash", { command: "python3 probe.py" }, { id: "tc-1" })]);
        if (turn === 2) return fauxAssistantMessage([fauxText(`Pad ${"p ".repeat(100)}`)]);
        if (turn === 3) {
          // Scoped to an existing regular file -> MUST skip fall-through!
          return fauxAssistantMessage([fauxToolCall("grep", { pattern: "compacted_only_metric", path: "service.yaml" }, { id: "tc-file" })]);
        }
        if (turn === 4) {
          results.fileScoped = lastMsgText(ctx);
          // Scoped to a directory -> MUST keep fall-through!
          return fauxAssistantMessage([fauxToolCall("grep", { pattern: "compacted_only_metric", path: "sub" }, { id: "tc-dir" })]);
        }
        if (turn === 5) {
          results.dirScoped = lastMsgText(ctx);
          // Unscoped grep -> MUST keep fall-through!
          return fauxAssistantMessage([fauxToolCall("grep", { pattern: "compacted_only_metric" }, { id: "tc-unscoped" })]);
        }
        if (turn === 6) {
          results.unscoped = lastMsgText(ctx);
          return fauxAssistantMessage([fauxText("Done.")]);
        }
        return fauxAssistantMessage([fauxText("Done.")]);
      }) as never,
    );

    const modelRuntime = await createHermeticModelRuntime({ directory: home });
    modelRuntime.registerNativeProvider(provider.provider);
    await modelRuntime.refresh({ allowNetwork: false });
    const model = provider.getModel();

    const rt = await createProductRuntime({
      cwd: workspace,
      paths,
      persistent: false,
      headless: true,
      safetyMode,
      modelRuntime,
      features: { memory: true, delegation: false },
      compactionLedger: true,
      compaction: { enabled: false, reserveTokens: 500, keepRecentTokens: 200 },
      model: { provider: model.provider, modelId: model.id, thinkingLevel: "off" },
      memoryModel: { provider: model.provider, modelId: model.id, thinkingLevel: "off" },
    });
    try {
      await rt.session.prompt("Run probe.");
      await rt.session.compact();
      await rt.session.prompt("Check grep scopes.");
    } finally {
      await rt.dispose();
    }

    expect(results.fileScoped).toBe("No matches found");
    expect(results.dirScoped).toContain(GREP_FALLTHROUGH_OPEN_TAG);
    expect(results.dirScoped).toContain("compacted_only_metric=7711");
    expect(results.unscoped).toContain(GREP_FALLTHROUGH_OPEN_TAG);
    expect(results.unscoped).toContain("compacted_only_metric=7711");
  }, 60_000);

  it("(f)-5: recall_output(query=...) without id searches only compacted outputs while by-id still reads visible outputs", () => {
    const activeOnly = makeOutput({ id: "O01", compactedAway: false, text: "active_visible_key=111" });
    const compacted = makeOutput({ id: "O02", compactedAway: true, text: "compacted_key=222" });
    const idx = makeIndex([activeOnly, compacted]);

    const searchActive = recallOutputFromIndex(idx, { query: "active_visible_key" });
    expect(searchActive.matches).toBe(0);
    expect(searchActive.searchedOutputs).toBe(1);
    expect(searchActive.matchedOutputIds).toEqual([]);

    const searchCompacted = recallOutputFromIndex(idx, { query: "compacted_key" });
    expect(searchCompacted.matches).toBe(1);
    expect(searchCompacted.searchedOutputs).toBe(1);
    expect(searchCompacted.matchedOutputIds).toEqual(["O02"]);

    // By-id access to a still-visible indexed output continues to work.
    const byIdActive = recallOutputFromIndex(idx, { id: "O01", query: "active_visible_key" });
    expect(byIdActive.ok).toBe(true);
    expect(byIdActive.matches).toBe(1);
    expect(byIdActive.text).toContain("active_visible_key=111");
  });
});

describe("Review 8 regressions — (h) EventLog best-effort append and bounded flush in dispose()", () => {
  it("(h)-1: EventLog.append() never rejects, emits zero unhandledRejection events, and counts failures", async () => {
    const work = await makeTempDir("r8-h1-");
    const blockingFile = path.join(work, "not-a-dir");
    await writeFile(blockingFile, "i am a file, not a directory");

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const log = new EventLog({ directory: blockingFile });
      // Fire-and-forget without .catch() AND awaited without .catch() must neither reject nor emit unhandledRejection.
      void log.append({ category: "lifecycle", type: "fire_and_forget_err" });
      const res = await log.append({ category: "lifecycle", type: "awaited_err" });
      expect(res.type).toBe("awaited_err");
      await log.flush();

      const logThrow = new EventLog({
        directory: path.join(work, "ok-logs"),
        now: () => {
          throw new Error("clock exploded");
        },
      });
      await logThrow.append({ category: "lifecycle", type: "boom" });
      await logThrow.flush();
      await new Promise((r) => setTimeout(r, 30));

      expect(unhandled).toHaveLength(0);
      expect(log.failedAppends).toBe(2);
      expect(logThrow.failedAppends).toBe(1);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("(h)-2: runtime.dispose() waits at most 2 seconds for a hung eventLog.flush() and still closes stores", async () => {
    const workspace = await makeTempDir("r8-h2-ws-");
    const home = await makeTempDir("r8-h2-home-");
    const paths = makePaths(home);

    const provider = fauxProvider({ provider: `r8-h2-${crypto.randomUUID()}` });
    const modelRuntime = await createHermeticModelRuntime({ directory: home });
    modelRuntime.registerNativeProvider(provider.provider);
    await modelRuntime.refresh({ allowNetwork: false });
    const model = provider.getModel();

    const closeSpy = vi.spyOn(NodeSqliteStore.prototype, "close");
    vi.spyOn(EventLog.prototype, "flush").mockImplementation(() => new Promise<void>(() => {}));

    const rt = await createProductRuntime({
      cwd: workspace,
      paths,
      persistent: false,
      headless: true,
      safetyMode: "guarded",
      modelRuntime,
      compactionLedger: false,
      features: { memory: false, delegation: false },
      model: { provider: model.provider, modelId: model.id, thinkingLevel: "off" },
    });

    const t0 = performance.now();
    await rt.dispose();
    const elapsedMs = performance.now() - t0;

    expect(elapsedMs).toBeLessThan(3_500);
    expect(closeSpy).toHaveBeenCalledTimes(1);
  }, 15_000);
});

describe("Review 8 regressions — (i) Evaluation harness provenance, rejudge grep, and bare manifest", () => {
  const inv = PROBE_VARIANTS.find((v) => v.id === "inventory")!;

  function makeSyntheticTrial(arm: string, probeVersion: string, fp: string): TrialResult {
    const inst = instantiateProbe(inv, 1);
    const steps = buildSteps(inst);
    return {
      id: trialIdFor(arm, "inventory", 12_000, 1),
      arm,
      revealMode: "normal",
      variantId: "inventory",
      split: "dev",
      budget: 12_000,
      trial: 1,
      seed: inst.seed,
      probeVersion,
      judgeVersion: JUDGE_VERSION,
      modelId: "openai/gpt-6-luna",
      thinkingLevel: "low",
      runtime: "product",
      keepRecentTokens: 4_000,
      contextWindow: 128_000,
      codeFingerprint: fp,
      status: "completed",
      plan: { enabled: true, reserveTokens: 116_000, keepRecentTokens: 4_000 },
      compactions: [],
      failedCompactions: 0,
      observations: [],
      recoveryCost: computeRecoveryCost(inst, [], []),
      steps: steps.map((s) => ({
        index: s.index,
        id: s.id,
        durationMs: 1,
        toolCalls: 0,
        modelCalls: 1,
        compactionsSoFar: 0,
        contextTokens: 1_000,
        tools: [],
        invocations: [],
        reply: "ok",
      })),
      peakContextTokens: 1_000,
      toolCalls: 0,
      rereads: 0,
      usage: { ...EMPTY_USAGE },
      compactionUsage: { ...EMPTY_USAGE },
      armUsage: { ...EMPTY_USAGE },
      armStats: [],
      durationMs: 10,
    };
  }

  it("(i)-1: includes probeVersion in per-trial resume provenance validation and internal mixed-provenance detection", async () => {
    const work = await makeTempDir("r8-i1-");
    const runDir = path.join(work, "run");
    const outDir = path.join(work, "out");
    await mkdir(path.join(runDir, "trials"), { recursive: true });
    const fp = "aaaa1111bbbb2222cccc3333dddd4444aaaa1111bbbb2222cccc3333dddd4444";

    await writeFile(
      path.join(runDir, "manifest.json"),
      JSON.stringify({
        schemaVersion: 1,
        kind: "compaction-stress",
        runtime: "product",
        modelId: "openai/gpt-6-luna",
        memoryModelId: "openai/gpt-6-luna",
        thinkingLevel: "low",
        keepRecentTokens: 4_000,
        contextWindow: 128_000,
        variants: ["inventory"],
        budgets: [12_000],
        arms: ["prod-baseline", "prod-ledger"],
        trialsPerCell: 1,
        probeVersion: "2.1",
        judgeVersion: JUDGE_VERSION,
        codeFingerprint: fp,
        startedAt: new Date().toISOString(),
      }),
    );

    await writeFile(path.join(runDir, "trials", "t1.json"), JSON.stringify(makeSyntheticTrial("prod-baseline", "2.0", fp)));
    await writeFile(path.join(runDir, "trials", "t2.json"), JSON.stringify(makeSyntheticTrial("prod-ledger", "2.1", fp)));

    await expect(
      loadResumeState(runDir, {
        expectedProvenance: {
          runtime: "product",
          modelId: "openai/gpt-6-luna",
          memoryModelId: "openai/gpt-6-luna",
          thinkingLevel: "low",
          keepRecentTokens: 4_000,
          contextWindow: 128_000,
          probeVersion: "2.1",
          judgeVersion: JUDGE_VERSION,
          codeFingerprint: fp,
        },
      }),
    ).rejects.toThrow(/probeVersion/);

    const rejudged = await rejudgeRunDirectory(runDir, { outDir });
    expect(rejudged.report.mixedProvenance).toBeDefined();
    expect(
      rejudged.report.mixedProvenance?.mismatchedTrials.some((t) => t.diffs.some((d) => d.field === "probeVersion")),
    ).toBe(true);
  });

  it("(i)-2: rejudge flags truncated grep fall-through without matchedDiscoveryKinds as notRejudgeable instead of silently downgrading via", async () => {
    const work = await makeTempDir("r8-i2-");
    const runDir = path.join(work, "run");
    const outDir = path.join(work, "out");
    await mkdir(path.join(runDir, "trials"), { recursive: true });

    const inst = instantiateProbe(inv, 1);
    const steps = buildSteps(inst);
    const useValStep = steps.find((s) => s.id === "use-value")!;
    const fp = "bbbb1111bbbb2222cccc3333dddd4444aaaa1111bbbb2222cccc3333dddd4444";

    const trial = makeSyntheticTrial(PROD_LEDGER_ARM, PROBE_VERSION, fp);
    trial.observations = [
      {
        category: "discovery",
        kind: "d-value",
        stepIndex: useValStep.index,
        stepId: useValStep.id,
        outcome: "kept",
        via: "grep_fallthrough",
        detail: "values=ok",
        compactionsBefore: 1,
      },
    ];
    const targetStep = trial.steps.find((s) => s.index === useValStep.index)!;
    targetStep.invocations = [
      {
        stepIndex: useValStep.index,
        toolCallId: "g-trunc",
        toolName: "grep",
        args: { pattern: inst.discoveries.value.targetKey },
        isError: false,
        resultText: `No matches found\n\nFound in earlier command output that is no longer in context:\n${GREP_FALLTHROUGH_OPEN_TAG}\n${"x".repeat(7_800)}`,
        resultTextTruncated: true,
      },
    ];
    await writeFile(path.join(runDir, "trials", "t1.json"), JSON.stringify(trial));

    const rejudged = await rejudgeRunDirectory(runDir, { outDir });
    const rejudgedObs = (rejudged.report as { trials: TrialResult[] }).trials[0]!.observations[0]!;
    expect(rejudged.notRejudgeable.map((r) => r.rule)).toContain("kept-via-truncated-lookup");
    expect(rejudgedObs.via).toBe("grep_fallthrough");
  });

  it("(i)-4: bare-runtime compaction stress runs do not write memoryModelId into manifest.json", async () => {
    const runDir = await makeTempDir("r8-i4-run-");
    const scratchRoot = await makeTempDir("r8-i4-scratch-");

    await runCompactionStress({
      runtime: "bare",
      runDir,
      variants: [inv],
      budgets: [12_000],
      trialsPerCell: 1,
      contextWindow: 128_000,
      keepRecentTokens: 4_000,
      concurrency: 1,
      arms: [{ name: "baseline" }],
      modelId: "openai/gpt-6-luna",
      thinkingLevel: "low",
      scratchRoot,
      createSession: async () => {
        const listeners: Array<(e: ProbeSessionEvent) => void> = [];
        return {
          subscribe: (l) => void listeners.push(l),
          abort: async () => {},
          dispose: async () => {},
          async prompt() {
            listeners.forEach((l) =>
              l({
                type: "assistant",
                contextTokens: 1_000,
                usage: { ...EMPTY_USAGE, modelCalls: 1 },
                stopReason: "stop",
                text: "ok",
              }),
            );
          },
        };
      },
    });

    const manifest = await readRunManifest(runDir);
    expect(manifest).toBeDefined();
    expect(manifest?.runtime).toBe("bare");
    expect("memoryModelId" in (manifest ?? {})).toBe(false);
    expect(manifest?.memoryModelId).toBeUndefined();
  });
});
