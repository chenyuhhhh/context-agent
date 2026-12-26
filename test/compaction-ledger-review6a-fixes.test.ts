import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
  type Context,
  type TextContent,
} from "@earendil-works/pi-ai";
import { SessionManager, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EMPTY_USAGE } from "../src/agent-runtime/results.js";
import { resolveProductPaths } from "../src/app-shell/paths.js";
import { createProductRuntime } from "../src/app-shell/runtime.js";
import {
  buildLedgerExtractionUserMessage,
  LEDGER_ENTRY_TYPE,
  ObservationLedger,
  parseLedgerDraftsWithTelemetry,
  parseUserInstructionDraftsWithTelemetry,
  renderLedger,
  type LedgerEntry,
} from "../src/context-engine/compaction/ledger.js";
import {
  createLedgerExtension,
  type LedgerExtractionRecord,
} from "../src/context-engine/compaction/ledger-extension.js";
import { MemoryRunner } from "../src/memory/memory-runner.js";
import { MemoryStore } from "../src/memory/memory-store.js";
import { WorkspaceObservationStore } from "../src/memory/observation-store.js";
import { createHermeticModelRuntime } from "./helpers/hermetic-model-runtime.js";

const tempDirs: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(prefix = "review6a-fix-"): Promise<string> {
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
  role: "user" | "assistant" | "toolResult",
  text: string,
  extra?: Record<string, unknown>,
): SessionEntry {
  const ts = "2026-01-01T00:00:00.000Z";
  if (role === "user") {
    return {
      type: "message",
      id,
      parentId,
      timestamp: ts,
      message: { role: "user", content: text, timestamp: 1 },
    } as SessionEntry;
  }
  if (role === "toolResult") {
    return {
      type: "message",
      id,
      parentId,
      timestamp: ts,
      message: {
        role: "toolResult",
        toolCallId: (extra?.toolCallId as string) ?? `tc-${id}`,
        toolName: (extra?.toolName as string) ?? "bash",
        content: [{ type: "text", text }],
        isError: false,
        timestamp: 1,
      },
    } as SessionEntry;
  }
  return {
    type: "message",
    id,
    parentId,
    timestamp: ts,
    message: fauxAssistantMessage(text),
  } as SessionEntry;
}

function messageText(msg: Context["messages"][number]): string {
  if (typeof msg.content === "string") return msg.content;
  return msg.content
    .filter((block): block is TextContent => block.type === "text")
    .map((block) => block.text)
    .join("");
}

async function readEventLogs(logsDir: string): Promise<Array<Record<string, unknown>>> {
  const eventsDir = path.join(logsDir, "events");
  if (!existsSync(eventsDir)) return [];
  const files = await readdir(eventsDir);
  const out: Array<Record<string, unknown>> = [];
  for (const name of files) {
    if (!name.endsWith(".jsonl")) continue;
    const content = await readFile(path.join(eventsDir, name), "utf8");
    for (const line of content.split("\n")) {
      if (!line.trim()) continue;
      out.push(JSON.parse(line) as Record<string, unknown>);
    }
  }
  return out;
}

describe("Review 6a H2: legacy v1 kind='fact' entries ignored on v2 rebuild", () => {
  it("H2 regression (Repro 1): ignores legacy v1 fact entries in v2 rebuild so they do not occupy budget, appear in <active-ledger>, or evict new v2 constraints", () => {
    const legacyFacts: LedgerEntry[] = Array.from({ length: 25 }, (_, i) => ({
      id: `L${String(i + 1).padStart(2, "0")}`,
      kind: "fact",
      claim: `Legacy v1 fact #${i + 1} from older code.`,
      anchors: [],
      durability: "session",
      sourceEpoch: 1,
      createdAt: "2026-01-01T00:00:00.000Z",
    }));

    const mixedConstraint: LedgerEntry = {
      id: "L26",
      kind: "constraint",
      claim: "Existing v1-era constraint that remains valid in v2.",
      anchors: [],
      durability: "workspace",
      sourceEpoch: 1,
      createdAt: "2026-01-01T00:00:00.000Z",
    };

    const historyEntries: SessionEntry[] = [
      {
        type: "custom",
        id: "d1",
        parentId: null,
        timestamp: "2026-01-01T00:00:01.000Z",
        customType: LEDGER_ENTRY_TYPE,
        data: { version: 1, epoch: 1, added: [...legacyFacts, mixedConstraint], supersededIds: [], evictedIds: ["L01"] },
      } as SessionEntry,
    ];

    // v2 ignores all 25 legacy "fact" entries while keeping the valid constraint and advancing nextSequence past historic IDs.
    const ledgerV2 = new ObservationLedger({ version: 2, maxEntries: 25, maxTokens: 1_500 });
    ledgerV2.rebuildFromSessionEntries(historyEntries);

    expect(ledgerV2.log().some((e) => e.kind === "fact")).toBe(false);
    expect(ledgerV2.activeEntries()).toHaveLength(1);
    expect(ledgerV2.activeEntries()[0]!.id).toBe("L26");

    const promptMsg = buildLedgerExtractionUserMessage(ledgerV2.activeEntries(), "span");
    expect(promptMsg).not.toContain("Legacy v1 fact");
    expect(promptMsg).toContain("Existing v1-era constraint");

    const res = ledgerV2.applyDrafts(
      [
        {
          kind: "constraint",
          claim: "CRITICAL_V2_CONSTRAINT: always pass --frozen-lockfile",
          anchors: [{ type: "command", value: "pnpm install" }],
          durability: "workspace",
        },
      ],
      { sourceEpoch: 2 },
    );

    expect(res.delta.added).toHaveLength(1);
    expect(res.delta.added[0]!.id).toBe("L27");
    expect(res.delta.evictedIds).toEqual([]);
    expect(ledgerV2.activeEntries().some((e) => e.claim.includes("CRITICAL_V2_CONSTRAINT"))).toBe(true);
    expect(renderLedger(ledgerV2.activeEntries(), { version: 2 })).toContain("CRITICAL_V2_CONSTRAINT");

    // v1 still preserves "fact" entries unchanged.
    const ledgerV1 = new ObservationLedger({ version: 1, maxEntries: 30, maxTokens: 10_000 });
    ledgerV1.rebuildFromSessionEntries(historyEntries);
    expect(ledgerV1.activeEntries().filter((e) => e.kind === "fact")).toHaveLength(24); // 25 minus evicted L01
    expect(renderLedger(ledgerV1.activeEntries(), { version: 1 })).toContain("### Facts");
  });
});

describe("Review 6a H3: single-ride carry-over, entry-ID overlap, and header-aware cap", () => {
  it("H3a regression (Repro 2): detects overlap by entry identity when Pi compaction also fails, while still carrying non-overlapping spans after a successful Pi compaction", async () => {
    const seenInputs: string[] = [];
    const records: LedgerExtractionRecord[] = [];
    const handlers: Record<string, (e: unknown, ctx?: unknown) => Promise<unknown> | unknown> = {};
    let call = 0;

    createLedgerExtension({
      version: 2,
      onExtraction: (r) => records.push(r),
      complete: async (_sys, user) => {
        call += 1;
        seenInputs.push(user);
        if (call === 1 || call === 3) throw new Error("503 Service unavailable");
        return { text: JSON.stringify({ observations: [] }), usage: { ...EMPTY_USAGE, modelCalls: 1 } };
      },
    })({
      on: (event: string, fn: (e: unknown, ctx?: unknown) => Promise<unknown> | unknown) => {
        handlers[event] = fn;
      },
      registerTool: () => {},
      appendEntry: () => {},
    } as never);

    const m1 = makeMsgEntry("m1", null, "user", "UNIQUE_TURN_ALPHA_1");
    const m2 = makeMsgEntry("m2", "m1", "assistant", "UNIQUE_REPLY_ALPHA_2");
    const m3 = makeMsgEntry("m3", "m2", "user", "keep1");
    const branch1 = [m1, m2, m3];

    // Compaction #1 fails with 503 (both ledger & Pi compact fail -> no compaction entry on branch).
    await handlers.session_before_compact?.(
      {
        reason: "threshold",
        branchEntries: branch1,
        signal: new AbortController().signal,
        preparation: {
          firstKeptEntryId: "m3",
          messagesToSummarize: [(m1 as { message: unknown }).message, (m2 as { message: unknown }).message],
          turnPrefixMessages: [],
          fileOps: { read: [], written: [], edited: [] },
        },
      },
      { sessionManager: { getBranch: () => branch1 } },
    );
    expect(records[0]!.spansCarriedOver).toBe(1);

    // Compaction #2 runs over [m1, m2, m3] with firstKeptEntryId="m4" (m1 is inside current span).
    const m4 = makeMsgEntry("m4", "m3", "user", "keep2");
    const branch2 = [m1, m2, m3, m4];
    await handlers.session_before_compact?.(
      {
        reason: "threshold",
        branchEntries: branch2,
        signal: new AbortController().signal,
        preparation: {
          firstKeptEntryId: "m4",
          messagesToSummarize: [
            (m1 as { message: unknown }).message,
            (m2 as { message: unknown }).message,
            (m3 as { message: unknown }).message,
          ],
          turnPrefixMessages: [],
          fileOps: { read: [], written: [], edited: [] },
        },
      },
      { sessionManager: { getBranch: () => branch2 } },
    );

    // Must NOT duplicate UNIQUE_TURN_ALPHA_1 and must NOT report it as lost or recovered via carry-over.
    expect(seenInputs[1]!.match(/UNIQUE_TURN_ALPHA_1/g) ?? []).toHaveLength(1);
    expect(records[1]!.spansRecoveredViaCarryOver ?? 0).toBe(0);
    expect(records[1]!.spansLost ?? 0).toBe(0);

    // Now verify non-overlapping carry-over when Pi compaction DOES succeed after extraction fails:
    // Compaction #3 compacts [m4, m5], ledger fails with 503, Pi writes compaction entry c1 (firstKeptEntryId="m6").
    const c0 = {
      type: "compaction",
      id: "c0",
      parentId: "m4",
      timestamp: "2026-01-01T00:00:05.000Z",
      summary: "Summary 0",
      firstKeptEntryId: "m4",
      tokensBefore: 1000,
    } as SessionEntry;
    const m5 = makeMsgEntry("m5", "c0", "assistant", "NON_OVERLAP_CARRY_SPAN_5");
    const m6 = makeMsgEntry("m6", "m5", "user", "keep6");
    const branch3 = [m1, m2, m3, m4, c0, m5, m6];
    await handlers.session_before_compact?.(
      {
        reason: "threshold",
        branchEntries: branch3,
        signal: new AbortController().signal,
        preparation: {
          firstKeptEntryId: "m6",
          messagesToSummarize: [(m4 as { message: unknown }).message, (m5 as { message: unknown }).message],
          turnPrefixMessages: [],
          fileOps: { read: [], written: [], edited: [] },
        },
      },
      { sessionManager: { getBranch: () => branch3 } },
    );
    expect(records[2]!.spansCarriedOver).toBe(1);

    // Pi compaction wrote c1 (firstKeptEntryId="m6"); Compaction #4 compacts [m6, m7] with firstKeptEntryId="m8".
    const c1 = {
      type: "compaction",
      id: "c1",
      parentId: "m6",
      timestamp: "2026-01-01T00:00:06.000Z",
      summary: "Summary 1",
      firstKeptEntryId: "m6",
      tokensBefore: 1000,
    } as SessionEntry;
    const m7 = makeMsgEntry("m7", "c1", "assistant", "CURRENT_SPAN_7");
    const m8 = makeMsgEntry("m8", "m7", "user", "keep8");
    const branch4 = [m1, m2, m3, m4, c0, m5, m6, c1, m7, m8];
    await handlers.session_before_compact?.(
      {
        reason: "threshold",
        branchEntries: branch4,
        signal: new AbortController().signal,
        preparation: {
          firstKeptEntryId: "m8",
          messagesToSummarize: [(m6 as { message: unknown }).message, (m7 as { message: unknown }).message],
          turnPrefixMessages: [],
          fileOps: { read: [], written: [], edited: [] },
        },
      },
      { sessionManager: { getBranch: () => branch4 } },
    );
    expect(seenInputs[3]).toContain("NON_OVERLAP_CARRY_SPAN_5");
    expect(seenInputs[3]).toContain("CURRENT_SPAN_7");
    expect(records[3]!.spansRecoveredViaCarryOver).toBe(1);
    expect(records[3]!.spansLost ?? 0).toBe(0);
  });

  it("H3b regression (Repro 3a): accounts for carried-span header overhead so a full-size span is trimmed & carried deterministically instead of immediately dropped", async () => {
    const records: LedgerExtractionRecord[] = [];
    const seenInputs: string[] = [];
    const handlers: Record<string, (e: unknown, ctx?: unknown) => Promise<unknown> | unknown> = {};
    let call = 0;

    createLedgerExtension({
      version: 2,
      resolveMaxSpanChars: () => 300,
      onExtraction: (r) => records.push(r),
      complete: async (_sys, user) => {
        call += 1;
        seenInputs.push(user);
        if (call === 1) throw new Error("503 Service unavailable");
        return { text: JSON.stringify({ observations: [] }), usage: { ...EMPTY_USAGE, modelCalls: 1 } };
      },
    })({
      on: (event: string, fn: (e: unknown, ctx?: unknown) => Promise<unknown> | unknown) => {
        handlers[event] = fn;
      },
      registerTool: () => {},
      appendEntry: () => {},
    } as never);

    const bigMsg = makeMsgEntry("m1", null, "user", `BIG_SPAN_${"x".repeat(500)}`);
    const keep1 = makeMsgEntry("m2", "m1", "user", "keep1");
    await handlers.session_before_compact?.(
      {
        reason: "threshold",
        branchEntries: [bigMsg, keep1],
        signal: new AbortController().signal,
        preparation: {
          firstKeptEntryId: "m2",
          messagesToSummarize: [(bigMsg as { message: unknown }).message],
          turnPrefixMessages: [],
          fileOps: { read: [], written: [], edited: [] },
        },
      },
      { sessionManager: { getBranch: () => [bigMsg, keep1] } },
    );

    expect(records[0]!.spansCarriedOver).toBe(1);
    expect(records[0]!.spansLost ?? 0).toBe(0);

    // Next compaction has a short current span; carried span rides along trimmed from the carried side within maxSpanChars=300.
    const c1 = {
      type: "compaction",
      id: "c1",
      parentId: "m2",
      timestamp: "2026-01-01T00:00:02.000Z",
      summary: "S1",
      firstKeptEntryId: "m2",
      tokensBefore: 500,
    } as SessionEntry;
    const tiny = makeMsgEntry("m3", "c1", "user", "TINY_NEXT");
    const keep2 = makeMsgEntry("m4", "m3", "user", "keep2");
    await handlers.session_before_compact?.(
      {
        reason: "threshold",
        branchEntries: [bigMsg, keep1, c1, tiny, keep2],
        signal: new AbortController().signal,
        preparation: {
          firstKeptEntryId: "m4",
          messagesToSummarize: [(tiny as { message: unknown }).message],
          turnPrefixMessages: [],
          fileOps: { read: [], written: [], edited: [] },
        },
      },
      { sessionManager: { getBranch: () => [bigMsg, keep1, c1, tiny, keep2] } },
    );

    const discarded = seenInputs[1]!.split("<discarded-span>\n")[1]!.split("\n</discarded-span>")[0]!;
    expect(discarded.length).toBeLessThanOrEqual(300);
    expect(discarded).toContain("BIG_SPAN_");
    expect(discarded).toContain("TINY_NEXT");
    expect(records[1]!.spansRecoveredViaCarryOver).toBe(1);
    expect(records[1]!.spansLost ?? 0).toBe(0);
  });

  it("H3c regression (Repro 3b): carried span rides at most once — never poisons later compactions after non-eligible error, malformed JSON, or consecutive carry-eligible failures", async () => {
    // 1. Non-eligible failure (400 context_length_exceeded) drops carried span as lost and recovers immediately on compaction #3.
    const seen1: string[] = [];
    const recs1: LedgerExtractionRecord[] = [];
    const handlers1: Record<string, (e: unknown, ctx?: unknown) => Promise<unknown> | unknown> = {};
    let call1 = 0;
    createLedgerExtension({
      version: 2,
      onExtraction: (r) => recs1.push(r),
      complete: async (_sys, user) => {
        call1 += 1;
        seen1.push(user);
        if (call1 === 1) throw new Error("503 Service unavailable");
        if (user.includes("POISON_SPAN_1")) {
          throw new Error("400 Bad Request: context_length_exceeded");
        }
        return { text: JSON.stringify({ observations: [] }), usage: { ...EMPTY_USAGE, modelCalls: 1 } };
      },
    })({
      on: (event: string, fn: (e: unknown, ctx?: unknown) => Promise<unknown> | unknown) => {
        handlers1[event] = fn;
      },
      registerTool: () => {},
      appendEntry: () => {},
    } as never);

    const emitCompact = async (
      h: Record<string, (e: unknown, ctx?: unknown) => Promise<unknown> | unknown>,
      marker: string,
    ) => {
      await h.session_before_compact?.(
        {
          reason: "threshold",
          branchEntries: [],
          signal: new AbortController().signal,
          preparation: {
            firstKeptEntryId: undefined,
            messagesToSummarize: [{ role: "user", content: [{ type: "text", text: marker }], timestamp: Date.now() }],
            turnPrefixMessages: [],
            fileOps: { read: [], written: [], edited: [] },
          },
        },
        { sessionManager: { getBranch: () => [] } },
      );
    };

    await emitCompact(handlers1, "POISON_SPAN_1");
    await emitCompact(handlers1, "HEALTHY_SPAN_2");
    await emitCompact(handlers1, "HEALTHY_SPAN_3");
    await emitCompact(handlers1, "HEALTHY_SPAN_4");

    expect(seen1[1]).toContain("POISON_SPAN_1");
    expect(seen1[2]).not.toContain("POISON_SPAN_1");
    expect(seen1[3]).not.toContain("POISON_SPAN_1");
    expect(recs1.map((r) => Boolean(r.error))).toEqual([true, true, false, false]);
    expect(recs1[0]!.spansCarriedOver).toBe(1);
    expect(recs1[1]!.spansCarriedOver ?? 0).toBe(0);
    expect(recs1[1]!.spansLost).toBe(1);
    expect(recs1[2]!.spansLost ?? 0).toBe(0);

    // 2. Consecutive carry-eligible failures + malformed JSON: nothing rides more than once.
    const seen2: string[] = [];
    const recs2: LedgerExtractionRecord[] = [];
    const handlers2: Record<string, (e: unknown, ctx?: unknown) => Promise<unknown> | unknown> = {};
    let call2 = 0;
    createLedgerExtension({
      version: 2,
      onExtraction: (r) => recs2.push(r),
      complete: async (_sys, user) => {
        call2 += 1;
        seen2.push(user);
        if (call2 === 1) throw new Error("503 Service unavailable");
        if (call2 === 2) throw new Error("503 Service unavailable");
        if (call2 === 3) return { text: "not valid json", usage: { ...EMPTY_USAGE, modelCalls: 1 } };
        return { text: JSON.stringify({ observations: [] }), usage: { ...EMPTY_USAGE, modelCalls: 1 } };
      },
    })({
      on: (event: string, fn: (e: unknown, ctx?: unknown) => Promise<unknown> | unknown) => {
        handlers2[event] = fn;
      },
      registerTool: () => {},
      appendEntry: () => {},
    } as never);

    await emitCompact(handlers2, "SPAN_A");
    await emitCompact(handlers2, "SPAN_B");
    await emitCompact(handlers2, "SPAN_C");
    await emitCompact(handlers2, "SPAN_D");

    // Call 2 sees SPAN_A + SPAN_B; fails 503 -> SPAN_A lost (1), only SPAN_B carried (1).
    expect(seen2[1]).toContain("SPAN_A");
    expect(seen2[1]).toContain("SPAN_B");
    expect(recs2[1]!.spansLost).toBe(1);
    expect(recs2[1]!.spansCarriedOver).toBe(1);

    // Call 3 sees ONLY SPAN_B + SPAN_C (NOT SPAN_A); returns malformed JSON -> SPAN_B lost (1), nothing carried (0).
    expect(seen2[2]).not.toContain("SPAN_A");
    expect(seen2[2]).toContain("SPAN_B");
    expect(seen2[2]).toContain("SPAN_C");
    expect(recs2[2]!.error).toBe("malformed_extraction_json");
    expect(recs2[2]!.spansLost).toBe(1);
    expect(recs2[2]!.spansCarriedOver ?? 0).toBe(0);

    // Call 4 sees ONLY SPAN_D (buffer empty) and succeeds cleanly.
    expect(seen2[3]).not.toContain("SPAN_B");
    expect(seen2[3]).not.toContain("SPAN_C");
    expect(seen2[3]).toContain("SPAN_D");
    expect(recs2[3]!.error).toBeUndefined();
    expect(recs2[3]!.spansRecoveredViaCarryOver ?? 0).toBe(0);
    expect(recs2[3]!.spansLost ?? 0).toBe(0);
  });
});

describe("Review 6a H5: forget epochs honoured in compactionLedger mode without workspace observation store persistence", () => {
  it("H5 regression (Repro 8): resumed compactionLedger:true session drops pre-forget entries, stamps current epoch on new deltas, and never creates observations.jsonl or reads cross-session observations", async () => {
    const workspace = await makeTempDir("h5-ws-");
    const home = await makeTempDir("h5-home-");
    const paths = makePaths(home);

    const store = new MemoryStore(paths.memoryDir, workspace);
    await store.ensureScaffold();

    // Seed a persistent session file written in memoryMode='ledger' at memoryEpoch=0, then run forget("workspace") -> epoch=1.
    const forgottenEntry: LedgerEntry = {
      id: "Ls1-01",
      kind: "constraint",
      claim: "ERASED_BY_FORGET_WORKSPACE_SECRET_FACT",
      anchors: [],
      durability: "workspace",
      sourceEpoch: 1,
      createdAt: "2026-01-01T00:00:00.000Z",
    };

    const smSeed = SessionManager.create(workspace, paths.sessionsDir);
    smSeed.appendMessage({ role: "user", content: "Old pre-forget turn", timestamp: 1 });
    smSeed.appendMessage(fauxAssistantMessage("Old assistant reply"));
    smSeed.appendCustomEntry(LEDGER_ENTRY_TYPE, {
      version: 1,
      epoch: 1,
      memoryEpoch: 0,
      added: [forgottenEntry],
      supersededIds: [],
      evictedIds: [],
    });
    const keptId = smSeed.appendMessage({ role: "user", content: "Kept message", timestamp: 2 });
    smSeed.appendCompaction("Old compaction summary", keptId, 1000);
    smSeed.appendMessage(fauxAssistantMessage("Ready to resume"));

    await store.forget("workspace");
    expect(await store.readEpoch("workspace")).toBe(1);
    expect(existsSync(store.observationsFile)).toBe(false);

    const seenMainContexts: Context[] = [];
    const seenExtractionInputs: string[] = [];
    const provider = fauxProvider({
      provider: `h5-provider-${crypto.randomUUID()}`,
      models: [
        {
          id: "h5-model",
          name: "H5 Model",
          reasoning: false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 32_000,
          maxTokens: 4_096,
        },
      ],
    });
    provider.setResponses(
      Array.from({ length: 15 }, () => (ctx: Context) => {
        const sys = ctx.systemPrompt ?? "";
        if (sys.includes("memory assistant")) return fauxAssistantMessage("NO_REPLY");
        if (sys.includes("observation ledger")) {
          seenExtractionInputs.push(ctx.messages.map((m) => messageText(m)).join("\n"));
          return fauxAssistantMessage(
            JSON.stringify({
              observations: [
                {
                  kind: "constraint",
                  claim: "POST_FORGET_NEW_CONSTRAINT_EPOCH1",
                  anchors: [],
                  durability: "workspace",
                },
              ],
            }),
          );
        }
        if (sys.includes("summariz")) return fauxAssistantMessage("## Goal\nPost-forget summary.");
        seenMainContexts.push(ctx);
        return fauxAssistantMessage("Post-resume reply.");
      }) as never,
    );

    const modelRuntime = await createHermeticModelRuntime({ directory: home });
    modelRuntime.registerNativeProvider(provider.provider);
    await modelRuntime.refresh({ allowNetwork: false });
    const model = provider.getModel();

    // Resume in default legacy-flush + compactionLedger: true mode.
    const rt = await createProductRuntime({
      cwd: workspace,
      paths,
      continueRecent: true,
      persistent: true,
      safetyMode: "guarded",
      modelRuntime,
      compactionLedger: true,
      compaction: { enabled: true, reserveTokens: 16_000, keepRecentTokens: 1 },
      features: { delegation: false },
      model: { provider: model.provider, modelId: model.id, thinkingLevel: "off" },
      memoryModel: { provider: model.provider, modelId: model.id, thinkingLevel: "off" },
    });
    try {
      await rt.session.prompt("Turn after resume.");
      await rt.session.prompt(`Another turn. ${"pad ".repeat(60)}`);
      await rt.session.compact();
      await rt.session.prompt("Turn after new compaction.");
    } finally {
      await rt.dispose();
    }

    // 1. Erased pre-forget entry MUST NOT appear in any resumed prompt context!
    expect(seenMainContexts.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(seenMainContexts[0]!.messages)).not.toContain("ERASED_BY_FORGET_WORKSPACE_SECRET_FACT");
    expect(JSON.stringify(seenMainContexts.at(-1)!.messages)).not.toContain("ERASED_BY_FORGET_WORKSPACE_SECRET_FACT");
    // 2. Post-forget extraction succeeds and is injected.
    expect(JSON.stringify(seenMainContexts.at(-1)!.messages)).toContain("POST_FORGET_NEW_CONSTRAINT_EPOCH1");
    // 3. No workspace observation-store file was created in compactionLedger mode!
    expect(existsSync(store.observationsFile)).toBe(false);
    expect(existsSync(store.pendingDir)).toBe(false);

    // 4. Verify that even if an observations.jsonl file already exists (from another session),
    //    compactionLedger:true neither reads external observations into <active-ledger> nor appends to it.
    const obsStore = new WorkspaceObservationStore(store);
    await obsStore.appendBatch({
      sessionId: "other-session",
      expectedEpoch: 1,
      added: [
        {
          id: "Lother-01",
          kind: "constraint",
          claim: "OTHER_SESSION_WORKSPACE_OBSERVATION",
          anchors: [],
          durability: "workspace",
          sourceEpoch: 1,
          createdAt: "2026-01-01T00:00:00.000Z",
        },
      ],
    });
    const beforeObsContent = await readFile(store.observationsFile, "utf8");
    const extractInputs2: string[] = [];
    const provider2 = fauxProvider({
      provider: `h5-provider2-${crypto.randomUUID()}`,
      models: [
        {
          id: "h5-model-2",
          name: "H5 Model 2",
          reasoning: false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 32_000,
          maxTokens: 4_096,
        },
      ],
    });
    provider2.setResponses(
      Array.from({ length: 12 }, () => (ctx: Context) => {
        const sys = ctx.systemPrompt ?? "";
        if (sys.includes("memory assistant")) return fauxAssistantMessage("NO_REPLY");
        if (sys.includes("observation ledger")) {
          extractInputs2.push(ctx.messages.map((m) => messageText(m)).join("\n"));
          return fauxAssistantMessage(
            JSON.stringify({
              observations: [
                { kind: "env", claim: "IN_SESSION_ONLY_OBS", anchors: [], durability: "workspace" },
              ],
            }),
          );
        }
        if (sys.includes("summariz")) return fauxAssistantMessage("## Goal\nCompacted.");
        return fauxAssistantMessage("Reply.");
      }) as never,
    );
    const rt2ModelRuntime = await createHermeticModelRuntime({ directory: home });
    rt2ModelRuntime.registerNativeProvider(provider2.provider);
    await rt2ModelRuntime.refresh({ allowNetwork: false });
    const m2 = provider2.getModel();

    const rt2 = await createProductRuntime({
      cwd: workspace,
      paths,
      persistent: false,
      safetyMode: "guarded",
      modelRuntime: rt2ModelRuntime,
      compactionLedger: true,
      compaction: { enabled: true, reserveTokens: 16_000, keepRecentTokens: 1 },
      features: { delegation: false },
      model: { provider: m2.provider, modelId: m2.id, thinkingLevel: "off" },
      memoryModel: { provider: m2.provider, modelId: m2.id, thinkingLevel: "off" },
    });
    try {
      await rt2.session.prompt("Turn 1");
      await rt2.session.prompt("Turn 2");
      await rt2.session.compact();
    } finally {
      await rt2.dispose();
    }
    expect(extractInputs2).toHaveLength(1);
    expect(extractInputs2[0]).not.toContain("OTHER_SESSION_WORKSPACE_OBSERVATION");
    expect(await readFile(store.observationsFile, "utf8")).toBe(beforeObsContent);
  });

  it("H5 neighbour: when features.memory === false with compactionLedger:true, epoch filtering is not applicable and no observation store is created", async () => {
    const workspace = await makeTempDir("h5-nomem-ws-");
    const home = await makeTempDir("h5-nomem-home-");
    const paths = makePaths(home);
    const store = new MemoryStore(paths.memoryDir, workspace);
    await store.ensureScaffold();
    await store.forget("workspace");

    const smSeed = SessionManager.create(workspace, paths.sessionsDir);
    smSeed.appendMessage({ role: "user", content: "Old turn", timestamp: 1 });
    smSeed.appendCustomEntry(LEDGER_ENTRY_TYPE, {
      version: 1,
      epoch: 1,
      memoryEpoch: 0,
      added: [
        {
          id: "L01",
          kind: "constraint",
          claim: "SESSION_ONLY_NO_MEMORY_FEATURE_RULE",
          anchors: [],
          durability: "session",
          sourceEpoch: 1,
          createdAt: "2026-01-01T00:00:00.000Z",
        },
      ],
      supersededIds: [],
      evictedIds: [],
    });
    const keptId = smSeed.appendMessage({ role: "user", content: "Kept", timestamp: 2 });
    smSeed.appendCompaction("Old summary", keptId, 1000);
    smSeed.appendMessage(fauxAssistantMessage("Ready to resume"));

    const seenContexts: Context[] = [];
    const provider = fauxProvider({
      provider: `h5-nomem-${crypto.randomUUID()}`,
      models: [
        {
          id: "m-nomem",
          name: "M NoMem",
          reasoning: false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 32_000,
          maxTokens: 4_096,
        },
      ],
    });
    provider.setResponses(
      Array.from({ length: 6 }, () => (ctx: Context) => {
        seenContexts.push(ctx);
        return fauxAssistantMessage("Reply.");
      }) as never,
    );
    const modelRuntime = await createHermeticModelRuntime({ directory: home });
    modelRuntime.registerNativeProvider(provider.provider);
    await modelRuntime.refresh({ allowNetwork: false });
    const m = provider.getModel();

    const rt = await createProductRuntime({
      cwd: workspace,
      paths,
      continueRecent: true,
      persistent: true,
      safetyMode: "guarded",
      modelRuntime,
      compactionLedger: true,
      compaction: { enabled: true, reserveTokens: 16_000, keepRecentTokens: 1 },
      features: { memory: false, delegation: false },
      model: { provider: m.provider, modelId: m.id, thinkingLevel: "off" },
      memoryModel: { provider: m.provider, modelId: m.id, thinkingLevel: "off" },
    });
    try {
      await rt.session.prompt("Continue without memory feature.");
    } finally {
      await rt.dispose();
    }

    expect(seenContexts).toHaveLength(1);
    expect(JSON.stringify(seenContexts[0]!.messages)).toContain("SESSION_ONLY_NO_MEMORY_FEATURE_RULE");
    expect(existsSync(store.observationsFile)).toBe(false);
  });
});

describe("Review 6a M1: runner deadline is timeout authority, preserving usage and retries", () => {
  it("M1 regression (Repro 4): timeout inside MemoryRunner preserves accumulated usage, cost, and extractionRetries while keeping outer safety net bounded", async () => {
    const cwd = await makeTempDir("m1-");
    const provider = fauxProvider({
      provider: `m1-${crypto.randomUUID()}`,
      models: [
        {
          id: "m1-costed",
          name: "M1 Costed",
          reasoning: false,
          input: ["text"],
          cost: { input: 2.5, output: 10, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 128_000,
          maxTokens: 4_096,
        },
      ],
    });
    let callNum = 0;
    provider.setResponses([
      () => {
        callNum += 1;
        return fauxAssistantMessage("", {
          stopReason: "error",
          errorMessage: "503 Service unavailable",
        });
      },
      async (_ctx: unknown, opts?: { signal?: AbortSignal }) => {
        callNum += 1;
        await new Promise((_res, rej) => {
          opts?.signal?.addEventListener("abort", () => rej(new Error("aborted")));
        });
        return fauxAssistantMessage("never");
      },
    ] as never);

    const modelRuntime = await createHermeticModelRuntime();
    modelRuntime.registerNativeProvider(provider.provider);
    await modelRuntime.refresh({ allowNetwork: false });
    const model = provider.getModel();

    const runner = new MemoryRunner({
      modelRuntime,
      binding: { provider: model.provider, modelId: model.id, thinkingLevel: "off" },
      cwd,
    });

    const records: LedgerExtractionRecord[] = [];
    const handlers: Record<string, (e: unknown, ctx?: unknown) => Promise<unknown> | unknown> = {};
    createLedgerExtension({
      version: 2,
      timeoutMs: 120,
      onExtraction: (r) => records.push(r),
      complete: (sys, user, sig, timeoutMs) =>
        runner.complete(sys, user, sig, timeoutMs, { retry: { maxAttempts: 3, baseDelayMs: 10 } }),
    })({
      on: (event: string, fn: (e: unknown, ctx?: unknown) => Promise<unknown> | unknown) => {
        handlers[event] = fn;
      },
      registerTool: () => {},
      appendEntry: () => {},
    } as never);

    const t0 = Date.now();
    await handlers.session_before_compact?.(
      {
        reason: "threshold",
        branchEntries: [],
        signal: new AbortController().signal,
        preparation: {
          firstKeptEntryId: undefined,
          messagesToSummarize: [{ role: "user", content: [{ type: "text", text: "test usage preservation" }], timestamp: 1 }],
          turnPrefixMessages: [],
          fileOps: { read: [], written: [], edited: [] },
        },
      },
      { sessionManager: { getBranch: () => [] } },
    );
    const elapsed = Date.now() - t0;

    expect(callNum).toBe(2);
    expect(records).toHaveLength(1);
    expect(records[0]!.error).toMatch(/timed out/i);
    expect(records[0]!.usage.modelCalls).toBeGreaterThanOrEqual(1);
    expect(records[0]!.usage.inputTokens).toBeGreaterThan(0);
    expect(records[0]!.extractionRetries).toBe(1);
    // Settled promptly near timeoutMs (well inside timeoutMs + 250ms grace).
    expect(elapsed).toBeLessThan(120 + 250);
  });

  it("M1 neighbour: safety-net timer still bounds a non-cooperative driver that ignores timeoutMs within timeoutMs + 250ms grace", async () => {
    const records: LedgerExtractionRecord[] = [];
    const handlers: Record<string, (e: unknown, ctx?: unknown) => Promise<unknown> | unknown> = {};
    createLedgerExtension({
      version: 2,
      timeoutMs: 80,
      onExtraction: (r) => records.push(r),
      complete: () => new Promise(() => {}),
    })({
      on: (event: string, fn: (e: unknown, ctx?: unknown) => Promise<unknown> | unknown) => {
        handlers[event] = fn;
      },
      registerTool: () => {},
      appendEntry: () => {},
    } as never);

    const t0 = Date.now();
    await handlers.session_before_compact?.(
      {
        reason: "threshold",
        branchEntries: [],
        signal: new AbortController().signal,
        preparation: {
          firstKeptEntryId: undefined,
          messagesToSummarize: [{ role: "user", content: [{ type: "text", text: "hang" }], timestamp: 1 }],
          turnPrefixMessages: [],
          fileOps: { read: [], written: [], edited: [] },
        },
      },
      { sessionManager: { getBranch: () => [] } },
    );
    const elapsed = Date.now() - t0;

    expect(records).toHaveLength(1);
    expect(records[0]!.error).toContain("Ledger extraction timed out");
    expect(elapsed).toBeLessThan(80 + 250 + 150);
  });
});

describe("Review 6a M2: small context windows disable ledger cleanly and render cache invalidates on cap change", () => {
  it("M2a regression (Repro 12 part 2 & Repro 13): disables ledger when usable context < 8000 (16k and 17k windows) — no extraction calls, no injection, no recall_output tool/prompt, one disabled event", async () => {
    for (const contextWindow of [16_000, 17_000]) {
      const workspace = await makeTempDir(`m2-${contextWindow}-ws-`);
      const home = await makeTempDir(`m2-${contextWindow}-home-`);
      const paths = makePaths(home);

      let extractionCalls = 0;
      const seenContexts: Context[] = [];
      const provider = fauxProvider({
        provider: `m2-small-${contextWindow}-${crypto.randomUUID()}`,
        models: [
          {
            id: `small-${contextWindow}`,
            name: `Small ${contextWindow}`,
            reasoning: false,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow,
            maxTokens: 4_096,
          },
        ],
      });
      provider.setResponses(
        Array.from({ length: 25 }, () => (ctx: Context) => {
          const sys = ctx.systemPrompt ?? "";
          if (sys.includes("memory assistant")) return fauxAssistantMessage("NO_REPLY");
          if (sys.includes("observation ledger")) {
            extractionCalls += 1;
            return fauxAssistantMessage(
              JSON.stringify({
                observations: [{ kind: "constraint", claim: "Should never be extracted.", anchors: [], durability: "session" }],
              }),
            );
          }
          if (sys.includes("summariz")) return fauxAssistantMessage("## Goal\nCompacted.");
          seenContexts.push(ctx);
          return fauxAssistantMessage("Reply.");
        }) as never,
      );

      const modelRuntime = await createHermeticModelRuntime({ directory: home });
      modelRuntime.registerNativeProvider(provider.provider);
      await modelRuntime.refresh({ allowNetwork: false });
      const m = provider.getModel();

      const recs: LedgerExtractionRecord[] = [];
      const rt = await createProductRuntime({
        cwd: workspace,
        paths,
        persistent: false,
        safetyMode: "guarded",
        modelRuntime,
        compactionLedger: true,
        compaction: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 1 },
        features: { delegation: false },
        model: { provider: m.provider, modelId: m.id, thinkingLevel: "off" },
        memoryModel: { provider: m.provider, modelId: m.id, thinkingLevel: "off" },
        observer: { onLedgerExtraction: (r) => recs.push(r) },
      });
      try {
        // Immediately on startup, recall_output must NOT be active or promised in system prompt.
        expect(rt.session.getActiveToolNames()).not.toContain("recall_output");
        expect(rt.session.systemPrompt).not.toContain("recall_output");

        await rt.session.prompt("Turn 1");
        await rt.session.prompt("Turn 2");
        if (rt.session.sessionManager.getBranch().every((e) => e.type !== "compaction")) {
          await rt.session.compact();
        }
        await rt.session.prompt("Turn 3");
        const compactCountBefore = rt.session.sessionManager.getBranch().filter((e) => e.type === "compaction").length;
        await rt.session.prompt("Turn 4");
        if (rt.session.sessionManager.getBranch().filter((e) => e.type === "compaction").length === compactCountBefore) {
          await rt.session.compact();
        }
        await rt.session.prompt("Turn 5");
      } finally {
        await rt.dispose();
      }

      expect(extractionCalls, `window=${contextWindow}`).toBe(0);
      expect(recs, `window=${contextWindow}`).toHaveLength(0);
      for (const ctx of seenContexts) {
        expect((ctx.tools ?? []).map((t) => t.name)).not.toContain("recall_output");
        expect(ctx.systemPrompt ?? "").not.toContain("recall_output");
        expect(JSON.stringify(ctx.messages)).not.toContain("<session-observation-ledger>");
      }

      const events = await readEventLogs(paths.logsDir);
      const disabledEvents = events.filter((e) => e.type === "ledger_disabled");
      expect(disabledEvents, `window=${contextWindow}`).toHaveLength(1);
      expect(String((disabledEvents[0]!.data as { reason?: string })?.reason ?? "")).toMatch(/usable|context/i);
    }
  });

  it("M2b regression (Repro 7c): invalidates cached compaction render when effective cap changes (e.g. /model switch) and stops injecting when switched to disabled small model", async () => {
    const handlers: Record<string, (e: unknown, ctx?: unknown) => Promise<unknown> | unknown> = {};
    const bigEntries: LedgerEntry[] = Array.from({ length: 15 }, (_, i) => ({
      id: `L${String(i + 1).padStart(2, "0")}`,
      kind: "constraint",
      claim: `Important workspace constraint number ${i + 1}: ${"detail ".repeat(15)}`,
      anchors: [],
      durability: "session",
      sourceEpoch: 1,
      createdAt: "2026-01-01T00:00:00Z",
    }));
    const branch: SessionEntry[] = [
      makeMsgEntry("m1", null, "user", "hi"),
      {
        type: "custom",
        id: "d1",
        parentId: "m1",
        timestamp: "2026-01-01T00:00:01Z",
        customType: LEDGER_ENTRY_TYPE,
        data: { version: 1, epoch: 1, added: bigEntries, supersededIds: [], evictedIds: [] },
      } as SessionEntry,
      {
        type: "compaction",
        id: "c1",
        parentId: "d1",
        timestamp: "2026-01-01T00:00:02Z",
        summary: "Summary",
        firstKeptEntryId: "m2",
        tokensBefore: 10_000,
      } as SessionEntry,
      makeMsgEntry("m2", "c1", "user", "next"),
    ];

    createLedgerExtension({
      version: 2,
      resolveMaxTokens: (cw) => {
        if (cw === undefined) return 1_500;
        if (cw < 18_000) return 0;
        return cw < 30_000 ? 150 : 1_500;
      },
      complete: async () => ({ text: "[]", usage: { ...EMPTY_USAGE } }),
    })({
      on: (event: string, fn: (e: unknown, ctx?: unknown) => Promise<unknown> | unknown) => {
        handlers[event] = fn;
      },
      registerTool: () => {},
      appendEntry: () => {},
    } as never);

    // Turn 1 on 200k model (cap=1500)
    const rBig = (await handlers.context?.(
      { messages: [{ role: "compactionSummary", summary: "Summary", tokensBefore: 10_000, timestamp: 1 }] },
      { sessionManager: { getBranch: () => branch }, model: { contextWindow: 200_000 } },
    )) as { messages: Array<{ summary: string }> };

    // Turn 2 after /model switch to 20k model (cap=150) -> MUST invalidate cache and respect 150-token cap!
    const rSmall = (await handlers.context?.(
      { messages: [{ role: "compactionSummary", summary: "Summary", tokensBefore: 10_000, timestamp: 1 }] },
      { sessionManager: { getBranch: () => branch }, model: { contextWindow: 20_000 } },
    )) as { messages: Array<{ summary: string }> };

    expect(rSmall.messages[0]!.summary).not.toBe(rBig.messages[0]!.summary);
    const injectedLedgerPart = rSmall.messages[0]!.summary.replace(/^Summary\n\n/, "");
    expect(Math.ceil(injectedLedgerPart.length / 4)).toBeLessThanOrEqual(150);

    // Turn 3 after /model switch to 16k model (cap=0, disabled) -> MUST NOT inject ledger!
    const rDisabled = await handlers.context?.(
      { messages: [{ role: "compactionSummary", summary: "Summary", tokensBefore: 10_000, timestamp: 1 }] },
      { sessionManager: { getBranch: () => branch }, model: { contextWindow: 16_000 } },
    );
    expect(rDisabled).toBeUndefined();
  });

  it("M2c boundary & live /model switch: usable=8000 is enabled, usable=7999 is disabled, and switching models via session.setModel toggles recall_output and prompt dynamically", async () => {
    const workspace = await makeTempDir("m2c-ws-");
    const home = await makeTempDir("m2c-home-");
    const paths = makePaths(home);

    const provider = fauxProvider({
      provider: `m2c-switch-${crypto.randomUUID()}`,
      models: [
        {
          id: "m-below-floor",
          name: "Below Floor (7999 usable)",
          reasoning: false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 23_999,
          maxTokens: 4_096,
        },
        {
          id: "m-at-floor",
          name: "At Floor (8000 usable)",
          reasoning: false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 24_000,
          maxTokens: 4_096,
        },
      ],
    });
    const capturedToolLists: string[][] = [];
    provider.setResponses(
      Array.from({ length: 12 }, () => (ctx: Context) => {
        const sys = ctx.systemPrompt ?? "";
        if (sys.includes("memory assistant")) return fauxAssistantMessage("NO_REPLY");
        if (sys.includes("observation ledger")) return fauxAssistantMessage(JSON.stringify({ observations: [] }));
        if (sys.includes("summariz")) return fauxAssistantMessage("## Goal\nCompacted.");
        capturedToolLists.push((ctx.tools ?? []).map((t) => t.name));
        return fauxAssistantMessage("Reply.");
      }) as never,
    );
    const modelRuntime = await createHermeticModelRuntime({ directory: home });
    modelRuntime.registerNativeProvider(provider.provider);
    await modelRuntime.refresh({ allowNetwork: false });
    const providerName = provider.getModel().provider;
    const smallModel = modelRuntime.getModel(providerName, "m-below-floor")!;
    const floorModel = modelRuntime.getModel(providerName, "m-at-floor")!;

    const rt = await createProductRuntime({
      cwd: workspace,
      paths,
      persistent: false,
      safetyMode: "guarded",
      modelRuntime,
      compactionLedger: true,
      compaction: { enabled: true, reserveTokens: 16_000, keepRecentTokens: 1 },
      features: { delegation: false },
      model: { provider: smallModel.provider, modelId: smallModel.id, thinkingLevel: "off" },
      memoryModel: { provider: floorModel.provider, modelId: floorModel.id, thinkingLevel: "off" },
    });
    try {
      // Started at 23,999 - 16,000 = 7,999 usable (< 8,000) -> disabled!
      expect(rt.session.getActiveToolNames()).not.toContain("recall_output");
      expect(rt.session.systemPrompt).not.toContain("recall_output");
      await rt.session.prompt("Turn on 23999 model");
      expect(capturedToolLists.at(-1)).not.toContain("recall_output");

      // Switch to 24,000 - 16,000 = 8,000 usable (>= 8,000) -> re-enabled!
      await rt.session.setModel(floorModel);
      expect(rt.session.getActiveToolNames()).toContain("recall_output");
      await rt.session.prompt("Turn on 24000 model");
      expect(capturedToolLists.at(-1)).toContain("recall_output");

      // Switch back to 23,999 -> disabled again!
      await rt.session.setModel(smallModel);
      expect(rt.session.getActiveToolNames()).not.toContain("recall_output");
      await rt.session.prompt("Turn back on 23999 model");
      expect(capturedToolLists.at(-1)).not.toContain("recall_output");
    } finally {
      await rt.dispose();
    }
  });
});

describe("Review 6a L1: pre-extraction setup overrun does not launch a late background model call", () => {
  it("L1 regression (Repro 11): does not start a model call when syncEpoch overruns timeoutMs or compactTimer", async () => {
    for (const stallMs of [150, 400]) {
      const workspace = await makeTempDir(`l1-${stallMs}-ws-`);
      const memRoot = await makeTempDir(`l1-${stallMs}-mem-`);
      const store = new MemoryStore(memRoot, workspace);
      await store.ensureScaffold();

      const origReadEpochInfo = store.readEpochInfo.bind(store);
      let delayedOnce = false;
      vi.spyOn(store, "readEpochInfo").mockImplementation(async (scope) => {
        if (!delayedOnce) {
          delayedOnce = true;
          await new Promise((r) => setTimeout(r, stallMs));
        }
        return origReadEpochInfo(scope);
      });

      let completeCalls = 0;
      const handlers: Record<string, (e: unknown, ctx?: unknown) => Promise<unknown> | unknown> = {};
      createLedgerExtension({
        version: 2,
        timeoutMs: 50,
        memoryStore: store,
        sessionId: `s-l1-${stallMs}`,
        complete: async () => {
          completeCalls += 1;
          return { text: JSON.stringify({ observations: [] }), usage: { ...EMPTY_USAGE, modelCalls: 1 } };
        },
      })({
        on: (event: string, fn: (e: unknown, ctx?: unknown) => Promise<unknown> | unknown) => {
          handlers[event] = fn;
        },
        registerTool: () => {},
        appendEntry: () => {},
      } as never);

      const m1 = makeMsgEntry("m1", null, "user", "work");
      const m2 = makeMsgEntry("m2", "m1", "user", "keep");
      await handlers.session_before_compact?.(
        {
          reason: "threshold",
          branchEntries: [m1, m2],
          signal: new AbortController().signal,
          preparation: {
            firstKeptEntryId: "m2",
            messagesToSummarize: [(m1 as { message: unknown }).message],
            turnPrefixMessages: [],
            fileOps: { read: [], written: [], edited: [] },
          },
        },
        { sessionManager: { getBranch: () => [m1, m2] } },
      );

      // Wait past stallMs to confirm no late background call fires after hook returns.
      await new Promise((r) => setTimeout(r, stallMs + 80));
      expect(completeCalls, `stallMs=${stallMs}`).toBe(0);
    }
  });
});

describe("Review 6a L2 (second half): fenced JSON payloads containing triple backticks in strings", () => {
  it("L2 regression: parses fenced JSON arrays/objects whose string values contain triple backticks without loosening strict validation", () => {
    const fencedV2 = [
      "Here are the extracted observations:",
      "```json",
      JSON.stringify(
        {
          observations: [
            {
              kind: "constraint",
              claim: "Code samples in docs must use ```ts\\nexport {}\\n``` fences.",
              anchors: [{ type: "path", value: "docs/style.md" }],
              durability: "workspace",
            },
          ],
        },
        null,
        2,
      ),
      "```",
    ].join("\n");

    const parsedV2 = parseLedgerDraftsWithTelemetry(fencedV2, { version: 2 });
    expect(parsedV2.parseValid).toBe(true);
    expect(parsedV2.drafts).toHaveLength(1);
    expect(parsedV2.drafts[0]!.claim).toContain("```ts");

    const fencedV1WithTrailingFence = [
      "```json",
      JSON.stringify([
        {
          kind: "constraint",
          claim: "Use ```bash fences for shell examples.",
          anchors: [],
          durability: "workspace",
        },
      ]),
      "```",
      "Note: avoid ```plain``` fences.",
    ].join("\n");

    const parsedV1 = parseLedgerDraftsWithTelemetry(fencedV1WithTrailingFence, { version: 1 });
    expect(parsedV1.parseValid).toBe(true);
    expect(parsedV1.drafts).toHaveLength(1);
    expect(parsedV1.drafts[0]!.claim).toContain("```bash");

    const fencedUser = [
      "```json",
      JSON.stringify([
        {
          kind: "constraint",
          claim: "Always format snippets with ```python fences.",
          anchors: [],
          durability: "workspace",
        },
      ]),
      "```",
    ].join("\n");
    const parsedUser = parseUserInstructionDraftsWithTelemetry(fencedUser);
    expect(parsedUser.parseValid).toBe(true);
    expect(parsedUser.drafts).toHaveLength(1);
    expect(parsedUser.drafts[0]!.claim).toContain("```python");

    // Strict validation must stay intact: non-object arrays and unfenced prose are still rejected.
    expect(parseLedgerDraftsWithTelemetry("```json\n[429]\n```", { version: 2 }).parseValid).toBe(false);
    expect(parseLedgerDraftsWithTelemetry("```json\n[\"not an object\"]\n```", { version: 2 }).parseValid).toBe(false);
    expect(parseLedgerDraftsWithTelemetry("Rate limited [429] please retry.", { version: 2 }).parseValid).toBe(false);
    expect(parseLedgerDraftsWithTelemetry("Tool returned empty list [] due to error.", { version: 2 }).parseValid).toBe(false);
    expect(
      parseLedgerDraftsWithTelemetry('Upstream error: [{"code": 429, "msg": "limit"}] retry.', { version: 2 }).parseValid,
    ).toBe(false);
  });
});
