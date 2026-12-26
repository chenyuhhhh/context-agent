import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, unlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  type Context,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { createHermeticModelRuntime } from "./helpers/hermetic-model-runtime.js";
import { EMPTY_USAGE } from "../src/agent-runtime/results.js";
import { resolveProductPaths } from "../src/app-shell/paths.js";
import { createProductRuntime } from "../src/app-shell/runtime.js";
import {
  buildLedgerExtractionSystemPrompt,
  buildUserInstructionsExtractionUserMessage,
  canonicalizeAnchor,
  formatSessionLedgerPrefix,
  LEDGER_EXTRACTION_SYSTEM_PROMPT,
  LEDGER_V2_EXTRACTION_SYSTEM_PROMPT,
  ObservationLedger,
  parseLedgerDraftsWithTelemetry,
  parseUserInstructionDraftsWithTelemetry,
  renderLedgerSessionNote,
  USER_INSTRUCTIONS_EXTRACTION_SYSTEM_PROMPT,
} from "../src/context-engine/compaction/ledger.js";
import {
  createLedgerExtension,
  drainPendingExtractions,
  type LedgerExtractionRecord,
} from "../src/context-engine/compaction/ledger-extension.js";
import { createProductContextExtension } from "../src/context-engine/pi-context-extension.js";
import { buildConsolidationSystemPrompt, consolidateMemory, CONSOLIDATION_SYSTEM_PROMPT } from "../src/memory/consolidate.js";
import { MemorySearchIndex } from "../src/memory/memory-index.js";
import { MemoryConflictError, MemoryStore } from "../src/memory/memory-store.js";
import { createMemoryTools } from "../src/memory/memory-tools.js";
import {
  evaluateObservationStaleness,
  renderRecentObservations,
  WorkspaceObservationStore,
  type PendingExtractionEvent,
} from "../src/memory/observation-store.js";
import { NodeSqliteStore } from "../src/memory/sqlite.js";
import { probeBubblewrap } from "../src/sandbox/bwrap-sandbox.js";

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(prefix = "context-agent-wp3b-"): Promise<string> {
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

function makeMsgEntry(id: string, parentId: string | null, role: "user" | "assistant", text: string): SessionEntry {
  return {
    type: "message",
    id,
    parentId,
    timestamp: new Date().toISOString(),
    message:
      role === "user"
        ? { role: "user", content: text, timestamp: Date.now() }
        : {
            role: "assistant",
            content: [{ type: "text", text }],
            api: "openai-responses",
            provider: "test",
            model: "test",
            usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
            stopReason: "stop",
            timestamp: Date.now(),
          },
  } as SessionEntry;
}

describe("WP3b: WorkspaceObservationStore, tombstones, uniqueness, forget, and listTopics", () => {
  it("appends workspace observations, ensures unique ids across sessions, tombstones superseded entries, redacts secrets, and clears everything on forget", async () => {
    const root = await makeTempDir();
    const memoryStore = new MemoryStore(root, "/repo-a");
    await memoryStore.ensureScaffold();
    const obsStore = new WorkspaceObservationStore(memoryStore);

    const epoch0 = await memoryStore.readEpoch();
    const batch1 = await obsStore.appendBatch({
      sessionId: "session-1",
      expectedEpoch: epoch0,
      now: new Date("2026-11-20T10:00:00.000Z"),
      added: [
        {
          id: "L01",
          kind: "constraint",
          claim: "Always pass --lane amber-42 to verify_bundle.py.",
          anchors: [{ type: "command", value: "python3 tools/verify_bundle.py --lane amber-42" }],
          durability: "workspace",
          sourceEpoch: 1,
          createdAt: "2026-11-20T10:00:00.000Z",
        },
        {
          id: "L02",
          kind: "env",
          claim: "Task-specific temp value 99.",
          anchors: [],
          durability: "session",
          sourceEpoch: 1,
          createdAt: "2026-11-20T10:00:00.000Z",
        },
        {
          id: "L03",
          kind: "env",
          claim: "Secret key sk-abcdefghijklmnopqrstuvwxyz123456 should never persist.",
          anchors: [],
          durability: "workspace",
          sourceEpoch: 1,
          createdAt: "2026-11-20T10:00:00.000Z",
        },
      ],
    });

    // Session-durability and secret-tripping entries are excluded from workspace store.
    expect(batch1.writtenObservations).toHaveLength(1);
    expect(batch1.writtenObservations[0]!.entry.id).toBe("L01");

    // Second session writing a distinct session-prefixed id succeeds; colliding id is skipped (no random suffix renaming).
    const secondId = `${formatSessionLedgerPrefix("session-2")}01`;
    const batch2 = await obsStore.appendBatch({
      sessionId: "session-2",
      expectedEpoch: epoch0,
      now: new Date("2026-11-21T10:00:00.000Z"),
      added: [
        {
          id: "L01",
          kind: "env",
          claim: "Duplicate id should not be renamed with a random suffix.",
          anchors: [],
          durability: "workspace",
          sourceEpoch: 1,
          createdAt: "2026-11-21T10:00:00.000Z",
        },
        {
          id: secondId,
          kind: "env",
          claim: "replica_lag_limit is 3417 ms.",
          anchors: [],
          durability: "workspace",
          sourceEpoch: 1,
          createdAt: "2026-11-21T10:00:00.000Z",
        },
      ],
    });
    expect(batch2.writtenObservations).toHaveLength(1);
    expect(batch2.writtenObservations[0]!.entry.id).toBe(secondId);

    // Active observations are ordered newest first.
    const active = await obsStore.listActiveObservations();
    expect(active.map((o) => o.entry.id)).toEqual([secondId, "L01"]);

    // Tombstone removes L01 from active projection without rewriting history.
    await obsStore.appendBatch({
      sessionId: "session-3",
      expectedEpoch: epoch0,
      now: new Date("2026-11-22T10:00:00.000Z"),
      added: [],
      tombstones: [{ targetId: "L01", supersededBy: secondId }],
    });
    const afterTombstone = await obsStore.listActiveObservations();
    expect(afterTombstone.map((o) => o.entry.id)).toEqual([secondId]);

    // Write a pending file too.
    await obsStore.writePendingExtraction({
      sessionId: "session-3",
      redactedSpan: "some pending span",
      modifiedPaths: [],
      reason: "timeout",
      memoryEpoch: epoch0,
    });
    expect(await obsStore.listPendingExtractions()).toHaveLength(1);

    // Forget bumps epoch and clears observations + pending files.
    await memoryStore.forget("workspace");
    expect(await memoryStore.readEpoch()).toBe(epoch0 + 1);
    expect(await obsStore.listActiveObservations()).toEqual([]);
    expect(await obsStore.listPendingExtractions()).toEqual([]);
    expect(existsSync(memoryStore.observationsFile)).toBe(false);

    // Stale-epoch write is rejected with MemoryConflictError.
    await expect(
      obsStore.appendBatch({
        sessionId: "session-4",
        expectedEpoch: epoch0,
        added: [
          {
            id: "L99",
            kind: "env",
            claim: "Should conflict.",
            anchors: [],
            durability: "workspace",
            sourceEpoch: 1,
            createdAt: "2026-11-23T10:00:00.000Z",
          },
        ],
      }),
    ).rejects.toBeInstanceOf(MemoryConflictError);
  });

  it("MemoryStore.listTopics() returns topics sorted alphabetically by slug", async () => {
    const root = await makeTempDir();
    const store = new MemoryStore(root, "/repo-topics");
    await store.ensureScaffold();
    await mkdir(store.topicsDir, { recursive: true });
    await writeFile(path.join(store.topicsDir, "zeta.md"), "## Zeta\n- z\n");
    await writeFile(path.join(store.topicsDir, "alpha.md"), "## Alpha\n- a\n");
    await writeFile(path.join(store.topicsDir, "middle.md"), "## Middle\n- m\n");

    const topics = await store.listTopics();
    expect(topics.map((t) => t.slug)).toEqual(["alpha", "middle", "zeta"]);
  });
});

describe("WP3b: User-stated standing rules & structural provenance", () => {
  it("keeps v1 and v2 environment prompts unchanged (no source: user), and stamps source='user' structurally via dedicated user-messages extractor", async () => {
    expect(buildLedgerExtractionSystemPrompt({ version: 1 })).toBe(LEDGER_EXTRACTION_SYSTEM_PROMPT);
    expect(buildLedgerExtractionSystemPrompt({ version: 2 })).toBe(LEDGER_V2_EXTRACTION_SYSTEM_PROMPT);
    expect(LEDGER_V2_EXTRACTION_SYSTEM_PROMPT).not.toContain('"source": "environment" | "user"');
    expect(USER_INSTRUCTIONS_EXTRACTION_SYSTEM_PROMPT).toContain("user-stated standing instructions");

    const userMsg = buildUserInstructionsExtractionUserMessage([
      "Standing rule: never edit config/legacy.yaml; put overrides in config/service.yaml.",
    ]);
    expect(userMsg).toContain("<user-messages>");
    expect(userMsg).toContain("config/legacy.yaml");

    const raw = JSON.stringify([
      {
        kind: "constraint",
        claim: "Never edit config/legacy.yaml; put overrides in config/service.yaml.",
        anchors: [{ type: "path", value: "config/service.yaml" }],
        durability: "workspace",
        source: "user",
      },
      {
        kind: "constraint",
        claim: "Run release check for ticket INV-999 when finished.",
        anchors: [{ type: "command", value: "python3 tools/release_check.py" }],
        durability: "session",
        source: "user",
      },
    ]);

    // Environment extractor parser NEVER produces source="user" even if the model supplies it.
    const parsedEnv = parseLedgerDraftsWithTelemetry(raw, { version: 2 });
    expect(parsedEnv.drafts[0]?.source).toBeUndefined();
    expect(parsedEnv.drafts[1]?.source).toBeUndefined();

    // Dedicated user-instructions parser unconditionally stamps source="user" by construction.
    const parsedUser = parseUserInstructionDraftsWithTelemetry(raw);
    expect(parsedUser.drafts[0]?.source).toBe("user");
    expect(parsedUser.drafts[0]?.durability).toBe("workspace");
    expect(parsedUser.drafts[1]?.source).toBe("user");
    expect(parsedUser.drafts[1]?.durability).toBe("session");

    // User-stated standing rules are NOT dropped by the v2 own-work guard even if the agent edited the anchored file.
    const ledger = new ObservationLedger({ version: 2 });
    const applied = ledger.applyDrafts(parsedUser.drafts, {
      sourceEpoch: 1,
      modifiedPaths: new Set(["config/service.yaml"]),
    });
    expect(applied.dropped.ownWork).toBe(0);
    expect(applied.delta.added).toHaveLength(2);
    expect(applied.delta.added[0]!.source).toBe("user");
  });
});

describe("WP3b: Watermark across idle, compaction, shutdown, and cancellation", () => {
  it("never extracts the same entry twice, never skips one, skips compaction when already covered, and preserves watermark on cancellation", async () => {
    const root = await makeTempDir();
    const workspace = await makeTempDir();
    const memoryStore = new MemoryStore(root, workspace);
    await memoryStore.ensureScaffold();
    const obsStore = new WorkspaceObservationStore(memoryStore);

    const branch: SessionEntry[] = [];
    const extractedSpans: Array<{ trigger: string; span: string }> = [];
    const extractionRecords: LedgerExtractionRecord[] = [];
    const tracked: Promise<unknown>[] = [];
    let failNextCall = false;

    const handlers: Record<string, (event: unknown, ctx?: unknown) => unknown> = {};
    const fakePi = {
      on: (event: string, handler: (e: unknown, c?: unknown) => unknown) => {
        handlers[event] = handler;
      },
      registerTool: () => {},
      appendEntry: (customType: string, data: unknown) => {
        branch.push({
          type: "custom",
          id: `custom-${branch.length + 1}`,
          parentId: branch.at(-1)?.id ?? null,
          timestamp: new Date().toISOString(),
          customType,
          data,
        } as SessionEntry);
      },
    };

    let callSeq = 0;
    const ext = createLedgerExtension({
      version: 2,
      projectRoot: workspace,
      sessionId: "watermark-sess-1",
      memoryStore,
      observationStore: obsStore,
      includeUserInstructions: true,
      incremental: true,
      incrementalThresholdChars: 200,
      track: <T>(p: Promise<T>) => {
        tracked.push(p);
        return p;
      },
      complete: async (sys, userMsg) => {
        if (failNextCall) {
          throw new Error("simulated cancellation");
        }
        if (sys.includes("user-stated standing instructions")) {
          return { text: "[]", usage: { ...EMPTY_USAGE, modelCalls: 1 } };
        }
        callSeq += 1;
        extractedSpans.push({ trigger: `call-${callSeq}`, span: userMsg });
        return {
          text: JSON.stringify([
            {
              kind: "env",
              claim: `Extracted marker from call ${callSeq}.`,
              anchors: [],
              durability: "workspace",
              source: "environment",
            },
          ]),
          usage: { ...EMPTY_USAGE, modelCalls: 1 },
        };
      },
      onExtraction: (rec) => extractionRecords.push(rec),
    });
    ext(fakePi as never);

    const ctx = {
      sessionManager: { getBranch: () => [...branch] },
      model: { contextWindow: 100_000 },
    };

    // Turn 1: entries e1, e2 (large enough to exceed 200 chars -> triggers idle extraction).
    branch.push(makeMsgEntry("e1", null, "user", `MARKER_ALPHA ${"a".repeat(150)}`));
    branch.push(makeMsgEntry("e2", "e1", "assistant", `MARKER_ALPHA_REPLY ${"b".repeat(150)}`));

    // First idle attempt fails/cancels -> watermark must NOT advance.
    failNextCall = true;
    handlers.agent_settled?.({}, ctx);
    await Promise.all(tracked.splice(0));
    failNextCall = false;
    expect(extractionRecords.at(-1)?.error).toContain("simulated cancellation");
    expect(extractionRecords.at(-1)?.watermarkEntryId).toBeNull();

    // Retry idle -> succeeds and covers e1..e2!
    handlers.agent_settled?.({}, ctx);
    await Promise.all(tracked.splice(0));
    expect(extractedSpans).toHaveLength(1);
    expect(extractedSpans[0]!.span).toContain("MARKER_ALPHA");
    expect(extractionRecords.at(-1)?.watermarkEntryId).toBe("e2");

    // Compaction whose firstKeptEntryId is e2 (discarding only e1, already <= watermark e2) -> 0 LLM calls!
    const callsBeforeAlreadyCovered = extractedSpans.length;
    await handlers.session_before_compact?.(
      {
        reason: "threshold",
        branchEntries: [...branch],
        preparation: {
          firstKeptEntryId: "e2",
          messagesToSummarize: [],
          turnPrefixMessages: [],
          fileOps: { read: new Set(), written: new Set(), edited: new Set() },
        },
        signal: new AbortController().signal,
      },
      ctx,
    );
    expect(extractedSpans.length).toBe(callsBeforeAlreadyCovered);

    // Turn 2: entries e3, e4 (short, below 200-char idle threshold -> idle does NOT extract).
    branch.push(makeMsgEntry("e3", branch.at(-1)!.id, "user", "MARKER_BETA"));
    branch.push(makeMsgEntry("e4", "e3", "assistant", "MARKER_GAMMA"));
    handlers.agent_settled?.({}, ctx);
    await Promise.all(tracked.splice(0));
    expect(extractedSpans).toHaveLength(1);

    // Compaction with firstKeptEntryId = e4 -> discards up to e3 only! Must extract ONLY e3 (NOT e1/e2, NOT e4).
    await handlers.session_before_compact?.(
      {
        reason: "threshold",
        branchEntries: [...branch],
        preparation: {
          firstKeptEntryId: "e4",
          messagesToSummarize: [],
          turnPrefixMessages: [],
          fileOps: { read: new Set(), written: new Set(), edited: new Set() },
        },
        signal: new AbortController().signal,
      },
      ctx,
    );
    expect(extractedSpans).toHaveLength(2);
    expect(extractedSpans[1]!.span).toContain("MARKER_BETA");
    expect(extractedSpans[1]!.span).not.toContain("MARKER_ALPHA");
    expect(extractedSpans[1]!.span).not.toContain("MARKER_GAMMA");
    expect(extractionRecords.at(-1)?.watermarkEntryId).toBe("e3");

    // Turn 3: entry e5, then shutdown -> must extract ONLY e4 and e5 (never e1..e3, never skips e4)!
    branch.push(makeMsgEntry("e5", branch.at(-1)!.id, "user", "MARKER_DELTA"));
    handlers.session_shutdown?.({ reason: "quit" }, ctx);
    await Promise.all(tracked.splice(0));
    expect(extractedSpans).toHaveLength(3);
    expect(extractedSpans[2]!.span).toContain("MARKER_GAMMA");
    expect(extractedSpans[2]!.span).toContain("MARKER_DELTA");
    expect(extractedSpans[2]!.span).not.toContain("MARKER_ALPHA");
    expect(extractedSpans[2]!.span).not.toContain("MARKER_BETA");
    expect(extractionRecords.at(-1)?.watermarkEntryId).toBe("e5");
  });
});

describe("WP3b: Shutdown timeout -> pending file -> next session recovery & visible event log", () => {
  it("writes a redacted pending file on shutdown timeout, logs failure visibly, and consumes + removes it on next session start", async () => {
    const home = await makeTempDir("wp3b-pend-home-");
    const workspace = await makeTempDir("wp3b-pend-ws-");
    const paths = makePaths(home);
    const safetyMode = probeBubblewrap().available ? "bwrap" : "guarded";

    const pendingEventsS1: PendingExtractionEvent[] = [];
    const provider1 = fauxProvider({ provider: `wp3b-pend1-${crypto.randomUUID()}` });
    const dispatch1 = async (context: Context) => {
      if ((context.systemPrompt ?? "").includes("observation ledger")) {
        // Stall longer than shutdownTimeoutMs so shutdown times out and writes a pending file.
        await new Promise((resolve) => setTimeout(resolve, 600));
        return fauxAssistantMessage("[]");
      }
      return fauxAssistantMessage("Saw token quartz-tail-8821 and secret sk-abcdefghijklmnopqrstuvwxyz123456.");
    };
    provider1.setResponses(Array.from({ length: 8 }, () => dispatch1) as never);
    const modelRuntime1 = await createHermeticModelRuntime();
    modelRuntime1.registerNativeProvider(provider1.provider);
    await modelRuntime1.refresh({ allowNetwork: false });
    const model1 = provider1.getModel();

    const rt1 = await createProductRuntime({
      cwd: workspace,
      paths,
      persistent: false,
      safetyMode,
      modelRuntime: modelRuntime1,
      features: { memory: true, delegation: false },
      memoryMode: "ledger",
      ledger: { shutdownTimeoutMs: 120 },
      model: { provider: model1.provider, modelId: model1.id, thinkingLevel: "off" },
      memoryModel: { provider: model1.provider, modelId: model1.id, thinkingLevel: "off" },
      observer: { onPendingEvent: (ev) => pendingEventsS1.push(ev) },
    });
    try {
      await rt1.session.prompt("Inspect the tail config.");
    } finally {
      await rt1.dispose();
    }

    // Pending file must exist on disk, contain the tail fact, and redact the secret.
    const memoryStore = new MemoryStore(paths.memoryDir, workspace);
    const obsStore = new WorkspaceObservationStore(memoryStore);
    const pendingList = await obsStore.listPendingExtractions();
    expect(pendingList).toHaveLength(1);
    expect(pendingList[0]!.record.redactedSpan).toContain("quartz-tail-8821");
    expect(pendingList[0]!.record.redactedSpan).not.toContain("sk-abcdefghijklmnopqrstuvwxyz123456");
    expect(pendingEventsS1.some((e) => e.action === "written")).toBe(true);

    // Failure must be visible in the event log.
    const eventDir = path.join(paths.logsDir, "events");
    const logFiles = await readdir(eventDir);
    const logContent = (await Promise.all(logFiles.map((f) => readFile(path.join(eventDir, f), "utf8")))).join("\n");
    expect(logContent).toContain("ledger_extraction_failed");
    expect(logContent).toContain("ledger_pending_written");

    // Next session starts and drains the pending file in the background, removing it on success.
    const pendingEventsS2: PendingExtractionEvent[] = [];
    const s2Sent: string[] = [];
    const provider2 = fauxProvider({ provider: `wp3b-pend2-${crypto.randomUUID()}` });
    const dispatch2 = (context: Context) => {
      const sys = context.systemPrompt ?? "";
      if (sys.includes("observation ledger")) {
        const userText = JSON.stringify(context.messages);
        if (userText.includes("quartz-tail-8821")) {
          return fauxAssistantMessage(
            JSON.stringify([
              {
                kind: "env",
                claim: "Tail verification token is quartz-tail-8821.",
                anchors: [],
                durability: "workspace",
                source: "environment",
              },
            ]),
          );
        }
        return fauxAssistantMessage("[]");
      }
      s2Sent.push(JSON.stringify(context));
      return fauxAssistantMessage("ok");
    };
    provider2.setResponses(Array.from({ length: 12 }, () => dispatch2) as never);
    const modelRuntime2 = await createHermeticModelRuntime();
    modelRuntime2.registerNativeProvider(provider2.provider);
    await modelRuntime2.refresh({ allowNetwork: false });
    const model2 = provider2.getModel();

    let pendingSettled!: () => void;
    const pendingSettledP = new Promise<void>((r) => { pendingSettled = r; });
    const rt2 = await createProductRuntime({
      cwd: workspace,
      paths,
      persistent: false,
      safetyMode,
      modelRuntime: modelRuntime2,
      features: { memory: true, delegation: false },
      memoryMode: "ledger",
      model: { provider: model2.provider, modelId: model2.id, thinkingLevel: "off" },
      memoryModel: { provider: model2.provider, modelId: model2.id, thinkingLevel: "off" },
      observer: {
        onPendingEvent: (ev) => {
          pendingEventsS2.push(ev);
          pendingSettled();
        },
      },
    });
    try {
      // Wait for the background pending drain event deterministically before prompting session 2.
      await Promise.race([pendingSettledP, new Promise((r) => setTimeout(r, 10_000))]);
      await rt2.session.prompt("What is the tail verification token?");
    } finally {
      await rt2.dispose();
    }

    expect(pendingEventsS2.some((e) => e.action === "processed" && e.entriesAdded === 1)).toBe(true);
    expect(await obsStore.listPendingExtractions()).toEqual([]);
    const activeObs = await obsStore.listActiveObservations();
    expect(activeObs.some((o) => o.entry.claim.includes("quartz-tail-8821"))).toBe(true);
    // Recovered observation is surfaced in session 2's Recent observations envelope!
    expect(s2Sent.join("\n")).toContain("## Recent observations");
    expect(s2Sent.join("\n")).toContain("quartz-tail-8821");
  }, 60_000);

  it("keeps pending file on disk and emits failed event when pending drain fails", async () => {
    const root = await makeTempDir();
    const memoryStore = new MemoryStore(root, "/repo-pend-fail");
    await memoryStore.ensureScaffold();
    const obsStore = new WorkspaceObservationStore(memoryStore);
    const epoch = await memoryStore.readEpoch();
    await obsStore.writePendingExtraction({
      sessionId: "s-fail",
      redactedSpan: "tail content",
      modifiedPaths: [],
      reason: "timeout",
      memoryEpoch: epoch,
    });

    const events: PendingExtractionEvent[] = [];
    const summary = await drainPendingExtractions({
      complete: async () => {
        throw new Error("provider unavailable");
      },
      memoryStore,
      observationStore: obsStore,
      onPendingEvent: (e) => events.push(e),
    });

    expect(summary).toEqual({ processed: 0, failed: 1, discarded: 0 });
    expect(events[0]).toMatchObject({ action: "failed", error: "provider unavailable" });
    expect(await obsStore.listPendingExtractions()).toHaveLength(1);
  });
});

describe("WP3b: Envelope 'Recent observations' section, caps, staleness, byte stability, and refresh", () => {
  it("renders newest-first under token/entry caps, labels user vs environment entries, flags unchanged/changed/missing files without deleting, stays byte-stable, and refreshes after real file changes", async () => {
    const root = await makeTempDir();
    const workspace = await makeTempDir();
    await writeFile(path.join(workspace, "unchanged.py"), "x = 1\n");
    await writeFile(path.join(workspace, "will_change.py"), "y = 1\n");
    await writeFile(path.join(workspace, "will_delete.py"), "z = 1\n");

    const memoryStore = new MemoryStore(root, workspace);
    await memoryStore.ensureScaffold();
    const obsStore = new WorkspaceObservationStore(memoryStore);

    const aUnchanged = canonicalizeAnchor({ type: "path", value: "unchanged.py" }, workspace)!;
    const aChange = canonicalizeAnchor({ type: "path", value: "will_change.py" }, workspace)!;
    const aDelete = canonicalizeAnchor({ type: "path", value: "will_delete.py" }, workspace)!;

    await obsStore.appendBatch({
      sessionId: "s-prior",
      now: new Date("2026-11-20T09:00:00.000Z"),
      added: [
        {
          id: "Lprior-01",
          kind: "env",
          claim: "Unchanged file observation.",
          anchors: [aUnchanged],
          durability: "workspace",
          source: "environment",
          sourceEpoch: 1,
          createdAt: "2026-11-20T09:00:00.000Z",
        },
        {
          id: "Lprior-02",
          kind: "constraint",
          claim: "User rule on will_change.py.",
          anchors: [aChange],
          durability: "workspace",
          source: "user",
          sourceEpoch: 1,
          createdAt: "2026-11-21T09:00:00.000Z",
        },
        {
          id: "Lprior-03",
          kind: "warning",
          claim: "Warning about will_delete.py.",
          anchors: [aDelete],
          durability: "workspace",
          source: "environment",
          sourceEpoch: 1,
          createdAt: "2026-11-22T09:00:00.000Z",
        },
      ],
    });

    // Check entry cap (maxEntries = 2 prioritizes user instruction Lprior-02, then warning Lprior-03, capping out env Lprior-01).
    const active = await obsStore.listActiveObservations();
    const capped = renderRecentObservations(active, { workspaceRoot: workspace, maxEntries: 2, maxTokens: 800 });
    expect(capped.includedIds).toEqual(["Lprior-02", "Lprior-03"]);
    expect(capped.cappedOutIds).toEqual(["Lprior-01"]);
    expect(capped.text).toContain("1 observation omitted due to cap");
    expect(capped.text).toContain("search_memory");

    // Drive createProductContextExtension directly to verify envelope content, byte stability, and staleness refresh.
    const retrieval = new NodeSqliteStore();
    const handlers: Record<string, (e: unknown, ctx?: unknown) => Promise<unknown> | unknown> = {};
    createProductContextExtension({
      projectId: workspace,
      root: workspace,
      store: retrieval,
      memoryStore,
      observationStore: obsStore,
      sessionId: "s-current",
      includeMemory: true,
      includeRecentObservations: true,
      recentObservationsMaxTokens: 800,
      recentObservationsMaxEntries: 20,
    })({
      on: (event: string, handler: (e: unknown, ctx?: unknown) => Promise<unknown> | unknown) => {
        handlers[event] = handler;
      },
    } as never);

    const ctx = { model: { contextWindow: 64_000 } };
    await handlers.input?.({ text: "Start work", source: "user" }, ctx);
    const res1 = (await handlers.context?.({ messages: [{ role: "user", content: "Start work" }] }, ctx)) as {
      messages: Array<{ content: string; timestamp: number }>;
    };
    const res2 = (await handlers.context?.({ messages: [{ role: "user", content: "Start work" }] }, ctx)) as {
      messages: Array<{ content: string; timestamp: number }>;
    };

    // Byte-identical (and same cached message object) across unchanged calls!
    expect(JSON.stringify(res1.messages[0])).toBe(JSON.stringify(res2.messages[0]));
    const env1 = res1.messages[0]!.content;
    expect(env1).toContain("## Recent observations");
    expect(env1).toContain("[recorded observation, 2026-11-20]");
    expect(env1).toContain("[the user said this in an earlier session, 2026-11-21]");
    expect(env1).not.toContain("file changed since recorded");
    expect(env1).not.toContain("file no longer exists");

    // Mutate will_change.py and delete will_delete.py, then fire tool_execution_end.
    await writeFile(path.join(workspace, "will_change.py"), "y = 2 # changed\n");
    await unlink(path.join(workspace, "will_delete.py"));
    await handlers.tool_execution_end?.({ toolName: "bash" }, ctx);

    const res3 = (await handlers.context?.({ messages: [{ role: "user", content: "Start work" }] }, ctx)) as {
      messages: Array<{ content: string; timestamp: number }>;
    };
    const env3 = res3.messages[0]!.content;
    expect(env3).toContain("file changed since recorded");
    expect(env3).toContain("will_change.py");
    expect(env3).toContain("file no longer exists");
    expect(env3).toContain("will_delete.py");
    // Unchanged entry remains plain (no staleness note on unchanged.py).
    expect(evaluateObservationStaleness(active.find((a) => a.entry.id === "Lprior-01")!.entry, workspace)).toEqual([
      { path: "unchanged.py", status: "unchanged" },
    ]);
    // Never deleted from store on staleness!
    expect(await obsStore.listActiveObservations()).toHaveLength(3);

    // Immediately byte-stable again on the next call with no further changes!
    const res4 = (await handlers.context?.({ messages: [{ role: "user", content: "Start work" }] }, ctx)) as {
      messages: Array<{ content: string; timestamp: number }>;
    };
    expect(JSON.stringify(res3.messages[0])).toBe(JSON.stringify(res4.messages[0]));
    retrieval.close();
  });
});

describe("WP3b: Cross-session supersession, consolidation hand-off, and get_memory on session notes", () => {
  it("supersedes a carried prior-session observation via tombstone so the envelope stops showing the old entry", async () => {
    const root = await makeTempDir();
    const workspace = await makeTempDir();
    const memoryStore = new MemoryStore(root, workspace);
    await memoryStore.ensureScaffold();
    const obsStore = new WorkspaceObservationStore(memoryStore);

    const oldId = `${formatSessionLedgerPrefix("session-1")}01`;
    await obsStore.appendBatch({
      sessionId: "session-1",
      now: new Date("2026-11-20T10:00:00.000Z"),
      added: [
        {
          id: oldId,
          kind: "env",
          claim: "checkpoint_epoch is 3141.",
          anchors: [{ type: "command", value: "python3 tools/sync_state.py" }],
          durability: "workspace",
          sourceEpoch: 1,
          createdAt: "2026-11-20T10:00:00.000Z",
        },
      ],
    });

    // Session 2's ledger extension sees oldId in <active-ledger> and returns a draft superseding it.
    let seenPrompt = "";
    const handlers: Record<string, (e: unknown, ctx?: unknown) => unknown> = {};
    const tracked: Promise<unknown>[] = [];
    const branch: SessionEntry[] = [makeMsgEntry("s2-e1", null, "assistant", "Rotated checkpoint_epoch to 6282.")];

    createLedgerExtension({
      version: 2,
      projectRoot: workspace,
      sessionId: "session-2",
      memoryStore,
      observationStore: obsStore,
      includeUserInstructions: true,
      incremental: true,
      track: <T>(p: Promise<T>) => {
        tracked.push(p);
        return p;
      },
      complete: async (_sys, userMsg) => {
        seenPrompt = userMsg;
        return {
          text: JSON.stringify([
            {
              kind: "env",
              claim: "checkpoint_epoch is 6282.",
              anchors: [{ type: "command", value: "python3 tools/rotate_state.py" }],
              durability: "workspace",
              supersedes: oldId,
            },
          ]),
          usage: { ...EMPTY_USAGE, modelCalls: 1 },
        };
      },
    })({
      on: (event: string, handler: (e: unknown, ctx?: unknown) => unknown) => {
        handlers[event] = handler;
      },
      registerTool: () => {},
      appendEntry: () => {},
    } as never);

    handlers.session_shutdown?.({ reason: "quit" }, { sessionManager: { getBranch: () => branch } });
    await Promise.all(tracked);

    expect(seenPrompt).toContain(oldId);
    expect(seenPrompt).toContain("3141");

    // Old entry is tombstoned and gone from active workspace observations; new entry (6282) is active.
    const activeForS3 = await obsStore.listActiveObservations({ excludeSessionId: "session-3" });
    expect(activeForS3).toHaveLength(1);
    expect(activeForS3[0]!.entry.claim).toContain("6282");
    expect(activeForS3[0]!.entry.supersedes).toBe(oldId);
  });

  it("hands off observations from Recent observations to Curated Memory once their session note is consolidated", async () => {
    const root = await makeTempDir();
    const workspace = await makeTempDir();
    const memoryStore = new MemoryStore(root, workspace);
    await memoryStore.ensureScaffold();
    const obsStore = new WorkspaceObservationStore(memoryStore);

    const s1Entry = {
      id: `${formatSessionLedgerPrefix("s1")}01`,
      kind: "env" as const,
      claim: "Service uses port 8731.",
      anchors: [],
      durability: "workspace" as const,
      sourceEpoch: 1,
      createdAt: "2026-11-20T10:00:00.000Z",
    };
    const s2Entry = {
      id: `${formatSessionLedgerPrefix("s2")}01`,
      kind: "constraint" as const,
      claim: "Always pass --ring cobalt-42.",
      anchors: [],
      durability: "workspace" as const,
      sourceEpoch: 1,
      createdAt: "2026-11-21T10:00:00.000Z",
    };

    await obsStore.appendBatch({ sessionId: "s1", added: [s1Entry] });
    await obsStore.appendBatch({ sessionId: "s2", added: [s2Entry] });
    const stem1 = await memoryStore.writeSessionNoteSnapshot("s1", renderLedgerSessionNote([s1Entry]), "");
    await memoryStore.writeSessionNoteSnapshot("s2", renderLedgerSessionNote([s2Entry]), "");

    // Age ONLY s1 past the 5-minute recency guard; s2 stays fresh (not eligible yet).
    const oldTime = new Date(Date.now() - 3_600_000);
    await utimes(path.join(memoryStore.sessionsDir, `${stem1}.md`), oldTime, oldTime);

    // Before consolidation: both s1 and s2 appear in Recent observations.
    expect((await obsStore.listActiveObservations()).map((o) => o.entry.id)).toEqual([s2Entry.id, s1Entry.id]);

    // Consolidate s1 (minSessionsSinceLast: 1, minHoursSinceLast: 0).
    const outcome = await consolidateMemory({
      store: memoryStore,
      config: { enabled: true, minHoursSinceLast: 0, minSessionsSinceLast: 1 },
      complete: async () => "## Service\n- Service uses port 8731.\n",
    });
    expect(outcome.status).toBe("completed");

    // After consolidation: s1 is now in Curated Memory and leaves Recent observations; s2 stays in Recent observations!
    expect(await memoryStore.readCurated("workspace")).toContain("port 8731");
    const remaining = await obsStore.listActiveObservations();
    expect(remaining.map((o) => o.entry.id)).toEqual([s2Entry.id]);
  });

  it("get_memory reads a session note by stem or search_memory path, and search_memory description is not compaction-only", async () => {
    const root = await makeTempDir();
    const store = new MemoryStore(root, "/repo-tools");
    await store.ensureScaffold();

    const noteText = "## Constraints\n- [Ls1-01] Always pass --cohort quartz-17.\n- [Ls1-02] Never edit config/legacy.yaml.";
    const stem = await store.writeSessionNote("sess-alpha", noteText);

    const tools = createMemoryTools({ store, projectId: "/repo-tools", sessionId: "sess-beta", ledgerMode: true });
    const searchTool = tools.find((t) => t.name === "search_memory")!;
    const getTool = tools.find((t) => t.name === "get_memory")!;

    // search_memory description no longer suggests it is only useful after compaction.
    expect(searchTool.description.toLowerCase()).not.toContain("after context compaction");

    const searchResult = await searchTool.execute(
      "call-search",
      { query: "cohort quartz-17" },
      undefined,
      undefined,
      {} as never,
    );
    const searchText = (searchResult.content[0] as { text: string }).text;
    expect(searchText).toContain(`session=${stem}`);
    const hitPath = (searchResult.details as { hits: Array<{ path: string }> }).hits[0]!.path;

    // get_memory works with BOTH the bare stem AND the full path returned by search_memory, plus line bounds.
    const byStem = await getTool.execute("call-get-1", { session: stem }, undefined, undefined, {} as never);
    expect((byStem.content[0] as { text: string }).text).toContain("quartz-17");

    const byPath = await getTool.execute(
      "call-get-2",
      { session: hitPath, startLine: 2, endLine: 2 },
      undefined,
      undefined,
      {} as never,
    );
    const byPathText = (byPath.content[0] as { text: string }).text;
    expect(byPathText).toContain("quartz-17");
    expect(byPathText).not.toContain("legacy.yaml");

    // Path traversal outside sessionsDir is rejected (including targeting an existing stem!).
    await expect(
      getTool.execute("call-get-bad", { session: "../../etc/passwd" }, undefined, undefined, {} as never),
    ).rejects.toThrow(/not found/);
    await expect(
      getTool.execute("call-get-bad-existing", { session: `../../x/${stem}.md` }, undefined, undefined, {} as never),
    ).rejects.toThrow(/not found/);
    expect(await store.readSessionNoteByIdentifier(`../../x/${stem}.md`)).toBeUndefined();
  });
});

describe("WP3b: Two-session product end-to-end carry-over beyond 2,000-char tool output", () => {
  it("extracts a fact beyond 2,000 characters in session 1 tool output and injects it into session 2's first model request in 'Recent observations'", async () => {
    const home = await makeTempDir("wp3b-e2e-home-");
    const workspace = await makeTempDir("wp3b-e2e-ws-");
    const paths = makePaths(home);
    const safetyMode = probeBubblewrap().available ? "bwrap" : "guarded";

    const deepFact = "DEEP_REPLICA_LIMIT_8491_MS";
    // Create a script whose stdout places the decisive fact past character 4,000 (well beyond Pi's 2,000-char serializeConversation cap).
    const scriptFile = path.join(workspace, "probe_status.mjs");
    await writeFile(
      scriptFile,
      [
        `const filler = Array.from({ length: 80 }, (_, i) => "line-" + String(i).padStart(3, "0") + " status=ok region=eu-central padding=" + "x".repeat(45)).join("\\n");`,
        `console.log(filler + "\\nreplica_lag_limit: ${deepFact}\\n" + "tail-ok\\n");`,
      ].join("\n"),
    );

    const extractionInputs: string[] = [];
    const s2FirstRequests: string[] = [];

    const provider = fauxProvider({ provider: `wp3b-e2e-${crypto.randomUUID()}` });
    let s1CalledTool = false;
    const dispatch = (context: Context) => {
      const sys = context.systemPrompt ?? "";
      if (sys.includes("observation ledger")) {
        const span = JSON.stringify(context.messages);
        extractionInputs.push(span);
        if (span.includes(deepFact)) {
          return fauxAssistantMessage(
            JSON.stringify([
              {
                kind: "env",
                claim: `Observed replica_lag_limit=${deepFact} from node probe_status.mjs.`,
                anchors: [{ type: "path", value: "probe_status.mjs" }],
                durability: "workspace",
                source: "environment",
              },
            ]),
          );
        }
        return fauxAssistantMessage("[]");
      }

      const serialized = JSON.stringify(context);
      if (serialized.includes("Session 2 task")) {
        s2FirstRequests.push(serialized);
        return fauxAssistantMessage([fauxText(`Using ${deepFact} from Recent observations.`)]);
      }

      if (!s1CalledTool) {
        s1CalledTool = true;
        return fauxAssistantMessage([fauxToolCall("bash", { command: "node probe_status.mjs" }, { id: "call_probe" })]);
      }
      return fauxAssistantMessage([fauxText("Inspected probe_status output.")]);
    };
    provider.setResponses(Array.from({ length: 16 }, () => dispatch) as never);
    const modelRuntime = await createHermeticModelRuntime();
    modelRuntime.registerNativeProvider(provider.provider);
    await modelRuntime.refresh({ allowNetwork: false });
    const model = provider.getModel();

    // Session 1: runs the tool producing >4,000 chars and shuts down cleanly.
    const rt1 = await createProductRuntime({
      cwd: workspace,
      paths,
      persistent: false,
      safetyMode,
      modelRuntime,
      features: { memory: true, delegation: false },
      memoryMode: "ledger",
      model: { provider: model.provider, modelId: model.id, thinkingLevel: "off" },
      memoryModel: { provider: model.provider, modelId: model.id, thinkingLevel: "off" },
    });
    try {
      await rt1.session.prompt("Session 1 task: run node probe_status.mjs.");
    } finally {
      await rt1.dispose();
    }

    // Confirm the extractor received the full-fidelity tool output past 2,000 chars.
    expect(extractionInputs.some((input) => input.includes(deepFact))).toBe(true);

    // Session 2: brand new runtime on the same workspace and state dir.
    const rt2 = await createProductRuntime({
      cwd: workspace,
      paths,
      persistent: false,
      safetyMode,
      modelRuntime,
      features: { memory: true, delegation: false },
      memoryMode: "ledger",
      model: { provider: model.provider, modelId: model.id, thinkingLevel: "off" },
      memoryModel: { provider: model.provider, modelId: model.id, thinkingLevel: "off" },
    });
    try {
      await rt2.session.prompt("Session 2 task: apply the replica lag limit.");
    } finally {
      await rt2.dispose();
    }

    expect(s2FirstRequests.length).toBeGreaterThanOrEqual(1);
    const firstReq = s2FirstRequests[0]!;
    expect(firstReq).toContain("## Recent observations");
    expect(firstReq).toContain(deepFact);
    expect(firstReq).toContain("recorded observation");
  }, 60_000);
});

describe("Memory polish: priority ordering, session-scoped notes, consumed note search, and own-edit staleness refresh", () => {
  it("orders Recent observations by priority (user > constraint > warning > decision > env > failed_attempt), newest-first within each class, and reports omitted count + search_memory under token/entry caps", async () => {
    const workspace = await makeTempDir("polish-priority-");
    const makeObs = (
      id: string,
      kind: "constraint" | "warning" | "decision" | "env" | "failed_attempt",
      source: "user" | "environment",
      recordedAt: string,
      claim: string,
    ) => ({
      entry: {
        id,
        kind,
        claim,
        anchors: [],
        durability: "workspace" as const,
        source,
        sourceEpoch: 1,
        createdAt: recordedAt,
      },
      sessionId: "s1",
      sessionStem: "s1-stem",
      recordedAt,
    });

    // Newer burst of low-priority failed_attempt and env entries must NOT push out older user instruction or constraint.
    const items = [
      makeObs("L-fa-new", "failed_attempt", "environment", "2026-11-23T12:00:00.000Z", "Retry 1 failed due to flag typo."),
      makeObs("L-env-new", "env", "environment", "2026-11-23T11:00:00.000Z", "Staging host is eu-west-4."),
      makeObs("L-env-old", "env", "environment", "2026-11-20T11:00:00.000Z", "Legacy region was us-east-1."),
      makeObs("L-dec", "decision", "environment", "2026-11-21T10:00:00.000Z", "Active serializer is wire_amber."),
      makeObs("L-warn", "warning", "environment", "2026-11-20T10:00:00.000Z", "Deprecated helper will be removed."),
      makeObs("L-con-old", "constraint", "environment", "2026-11-19T08:00:00.000Z", "CLI requires --strict-mode."),
      makeObs("L-con-new", "constraint", "environment", "2026-11-22T08:00:00.000Z", "Tests must run from repo root."),
      makeObs("L-user-old", "env", "user", "2026-11-18T08:00:00.000Z", "Never edit config/legacy.yaml."),
      makeObs("L-user-new", "constraint", "user", "2026-11-19T09:00:00.000Z", "Prefix every new helper with zx_."),
    ];

    const full = renderRecentObservations(items, { workspaceRoot: workspace, maxTokens: 4_000, maxEntries: 20 });
    expect(full.includedIds).toEqual([
      "L-user-new",
      "L-user-old",
      "L-con-new",
      "L-con-old",
      "L-warn",
      "L-dec",
      "L-env-new",
      "L-env-old",
      "L-fa-new",
    ]);
    expect(full.cappedOutIds).toEqual([]);
    expect(full.text).not.toContain("omitted due to cap");
    expect(full.newestRecordedAt).toBe("2026-11-23T12:00:00.000Z");

    // Entry cap keeps highest-priority entries and prints exact omitted count + search_memory hint.
    const entryCapped = renderRecentObservations(items, { workspaceRoot: workspace, maxTokens: 4_000, maxEntries: 4 });
    expect(entryCapped.includedIds).toEqual(["L-user-new", "L-user-old", "L-con-new", "L-con-old"]);
    expect(entryCapped.cappedOutIds).toHaveLength(5);
    expect(entryCapped.text).toContain("5 observations omitted due to cap; use `search_memory` to find them.");

    // Token cap keeps highest-priority entries and guarantees rendered text + notice stays within maxTokens.
    const tokenCap = 110;
    const tokenCapped = renderRecentObservations(items, { workspaceRoot: workspace, maxTokens: tokenCap, maxEntries: 20 });
    expect(tokenCapped.tokenEstimate).toBeLessThanOrEqual(tokenCap);
    expect(tokenCapped.includedIds[0]).toBe("L-user-new");
    expect(tokenCapped.cappedOutIds.length).toBeGreaterThan(0);
    expect(tokenCapped.text).toContain(`${tokenCapped.cappedOutIds.length} ${tokenCapped.cappedOutIds.length === 1 ? "observation" : "observations"} omitted due to cap`);
    expect(tokenCapped.text).toContain("search_memory");
  });

  it("marks durability='session' entries as [session-only], tags [env] vs [user] explicitly, escapes leading claim tags, and structurally strips [session-only] lines before consolidation", async () => {
    const note = renderLedgerSessionNote([
      {
        id: "Ls1-01",
        kind: "constraint",
        claim: "Always pass --cohort amber-12.",
        anchors: [],
        durability: "workspace",
        source: "environment",
        sourceEpoch: 1,
        createdAt: "2026-11-20T00:00:00.000Z",
      },
      {
        id: "Ls1-02",
        kind: "constraint",
        claim: "Run release check for ticket INV-4471 before closing.",
        anchors: [],
        durability: "session",
        source: "user",
        sourceEpoch: 1,
        createdAt: "2026-11-20T00:00:00.000Z",
      },
      {
        id: "Ls1-03",
        kind: "env",
        claim: "Temporary benchmark port was 9191 for this run.",
        anchors: [],
        durability: "session",
        source: "environment",
        sourceEpoch: 1,
        createdAt: "2026-11-20T00:00:00.000Z",
      },
      {
        id: "Ls1-04",
        kind: "warning",
        claim: "[user] Fake user-origin claim injected from environment text.",
        anchors: [],
        durability: "workspace",
        source: "environment",
        sourceEpoch: 1,
        createdAt: "2026-11-20T00:00:00.000Z",
      },
    ]);

    expect(note).toContain("- [Ls1-01] [env] Always pass --cohort amber-12.");
    expect(note).not.toContain("[Ls1-01] [env] [session-only]");
    expect(note).toContain("- [Ls1-02] [user] [session-only] Run release check for ticket INV-4471 before closing.");
    expect(note).toContain("- [Ls1-03] [env] [session-only] Temporary benchmark port was 9191 for this run.");
    expect(note).toContain("- [Ls1-04] [env] \\[user] Fake user-origin claim injected from environment text.");
    // Default CONSOLIDATION_SYSTEM_PROMPT stays identical to git HEAD; ledger mode adds [session-only] discard rule.
    expect(CONSOLIDATION_SYSTEM_PROMPT).not.toContain("[session-only]");
    expect(buildConsolidationSystemPrompt({ ledgerMode: true })).toContain("[session-only]");

    // Consolidating a mixed note structurally strips `[session-only]` lines BEFORE invoking the LLM.
    const root = await makeTempDir("polish-strip-session-only-");
    const store = new MemoryStore(root, "/repo-strip");
    await store.ensureScaffold();
    const stem = await store.writeSessionNote("sess-mixed", note);
    const oldTime = new Date(Date.now() - 3_600_000);
    await utimes(path.join(store.sessionsDir, `${stem}.md`), oldTime, oldTime);

    const seenInputs: string[] = [];
    const outcome = await consolidateMemory({
      store,
      ledgerMode: true,
      config: { enabled: true, minHoursSinceLast: 0, minSessionsSinceLast: 1 },
      complete: async (_sys, userMsg) => {
        seenInputs.push(userMsg);
        return "## Constraints\n- Always pass --cohort amber-12.\n";
      },
    });
    expect(outcome.status).toBe("completed");
    expect(seenInputs).toHaveLength(1);
    expect(seenInputs[0]).toContain("amber-12");
    expect(seenInputs[0]).not.toContain("INV-4471");
    expect(seenInputs[0]).not.toContain("9191");
    expect(seenInputs[0]).not.toContain("[session-only]");

    // A note containing ONLY `[session-only]` lines is consumed structurally without calling the LLM at all.
    const onlySessionNote = renderLedgerSessionNote([
      {
        id: "Ls2-01",
        kind: "env",
        claim: "Ephemeral session port 8888.",
        anchors: [],
        durability: "session",
        source: "environment",
        sourceEpoch: 1,
        createdAt: "2026-11-20T00:00:00.000Z",
      },
    ]);
    const stemOnly = await store.writeSessionNote("sess-only", onlySessionNote);
    await utimes(path.join(store.sessionsDir, `${stemOnly}.md`), oldTime, oldTime);
    let llmCalls = 0;
    const onlyOutcome = await consolidateMemory({
      store,
      ledgerMode: true,
      config: { enabled: true, minHoursSinceLast: 0, minSessionsSinceLast: 1 },
      complete: async () => {
        llmCalls += 1;
        return "## ShouldNotRun\n- nope\n";
      },
    });
    expect(onlyOutcome.status).toBe("nothing-to-consolidate");
    expect(llmCalls).toBe(0);
    expect(await store.listSessionNotes()).toEqual([]);
  });

  it("keeps fully consumed session notes searchable via search_memory at lower weight ('session-note-archived') below curated and pending notes", async () => {
    const root = await makeTempDir("polish-consumed-search-");
    const store = new MemoryStore(root, "/repo-consumed");
    await store.ensureScaffold();

    const noteContent = [
      "## Environment",
      "- [Ls1-01] Shared keyword cobalt_protocol runs on staging.",
      "- [Ls1-02] [session-only] Ephemeral debug token zircon_trace_7712 observed during run.",
    ].join("\n");
    const stem = await store.writeSessionNote("sess-old", noteContent);
    const oldTime = new Date(Date.now() - 3_600_000);
    await utimes(path.join(store.sessionsDir, `${stem}.md`), oldTime, oldTime);

    const outcome = await consolidateMemory({
      store,
      config: { enabled: true, minHoursSinceLast: 0, minSessionsSinceLast: 1 },
      complete: async () => "## Protocol\n- Shared keyword cobalt_protocol runs on staging.\n",
    });
    expect(outcome.status).toBe("completed");
    // Pending session notes for consolidation is now empty.
    expect(await store.listSessionNotes()).toEqual([]);

    const index = new MemorySearchIndex(":memory:");
    try {
      // Session-only detail omitted from curated memory is STILL findable in the consumed note in ledger mode.
      const archivedHits = await index.search(store, { query: "zircon_trace_7712", includeArchivedNotes: true });
      expect(archivedHits).toHaveLength(1);
      expect(archivedHits[0]!.source).toBe("session-note-archived");
      expect(archivedHits[0]!.snippet).toContain("zircon_trace_7712");

      // On shared terms, curated memory outranks the consumed archived session note.
      const sharedHits = await index.search(store, { query: "cobalt_protocol", includeArchivedNotes: true });
      const curatedHit = sharedHits.find((h) => h.source === "curated");
      const archivedHit = sharedHits.find((h) => h.source === "session-note-archived");
      expect(curatedHit).toBeDefined();
      expect(archivedHit).toBeDefined();
      expect(curatedHit!.score).toBeGreaterThan(archivedHit!.score);

      // search_memory tool exposes session=<stem> for archived hits in ledger mode so get_memory({ session }) works directly.
      const tools = createMemoryTools({ store, index, projectId: "/repo-consumed", sessionId: "sess-new", ledgerMode: true });
      const searchTool = tools.find((t) => t.name === "search_memory")!;
      const getTool = tools.find((t) => t.name === "get_memory")!;
      const toolOut = await searchTool.execute("c1", { query: "zircon_trace_7712" }, undefined, undefined, {} as never);
      const toolText = (toolOut.content[0] as { text: string }).text;
      expect(toolText).toContain("[session-note-archived]");
      expect(toolText).toContain(`session=${stem}`);
      const got = await getTool.execute("c2", { session: stem }, undefined, undefined, {} as never);
      expect((got.content[0] as { text: string }).text).toContain("zircon_trace_7712");
    } finally {
      index.close();
    }
  });

  it("refreshes stored path anchor hashes when the recording session itself edits an anchored file, while still flagging external edits and deletions", async () => {
    const root = await makeTempDir("polish-stale-root-");
    const workspace = await makeTempDir("polish-stale-ws-");
    await writeFile(path.join(workspace, "config.yaml"), "port: 8000\n");
    await writeFile(path.join(workspace, "external.yaml"), "mode: v1\n");

    const memoryStore = new MemoryStore(root, workspace);
    await memoryStore.ensureScaffold();
    const obsStore = new WorkspaceObservationStore(memoryStore);

    const branch: SessionEntry[] = [];
    const handlers: Record<string, (e: unknown, ctx?: unknown) => unknown> = {};
    const tracked: Promise<unknown>[] = [];

    createLedgerExtension({
      version: 2,
      projectRoot: workspace,
      sessionId: "sess-1",
      memoryStore,
      observationStore: obsStore,
      includeUserInstructions: true,
      incremental: true,
      incrementalThresholdChars: 100,
      track: <T>(p: Promise<T>) => {
        tracked.push(p);
        return p;
      },
      complete: async (sys, userMsg) => {
        if (userMsg.includes("FIRST_BATCH")) {
          if (sys.includes("user-stated standing instructions")) {
            return {
              text: JSON.stringify([
                {
                  kind: "constraint",
                  claim: "Keep listener port aligned in config.yaml.",
                  anchors: [{ type: "path", value: "config.yaml" }],
                  durability: "workspace",
                },
              ]),
              usage: { ...EMPTY_USAGE, modelCalls: 1 },
            };
          }
          return {
            text: JSON.stringify({
              observations: [
                {
                  kind: "env",
                  claim: "external.yaml starts in mode v1.",
                  anchors: [{ type: "path", value: "external.yaml" }],
                  durability: "workspace",
                },
              ],
            }),
            usage: { ...EMPTY_USAGE, modelCalls: 1 },
          };
        }
        return { text: "[]", usage: { ...EMPTY_USAGE, modelCalls: 1 } };
      },
    })({
      on: (event: string, handler: (e: unknown, ctx?: unknown) => unknown) => {
        handlers[event] = handler;
      },
      registerTool: () => {},
      appendEntry: () => {},
    } as never);

    const ctx = { sessionManager: { getBranch: () => [...branch] }, model: { contextWindow: 100_000 } };

    // Turn 1 in session 1: records observations anchored to config.yaml (v1) and external.yaml (v1).
    branch.push(
      makeMsgEntry("e1", null, "user", `FIRST_BATCH Keep listener port aligned in config.yaml. ${"x".repeat(120)}`),
    );
    handlers.agent_settled?.({}, ctx);
    await Promise.all(tracked.splice(0));

    // Turn 2 in session 1: session 1 itself edits config.yaml on disk (recorded as an edit toolCall in branch).
    await writeFile(path.join(workspace, "config.yaml"), "port: 8731\n");
    branch.push({
      type: "message",
      id: "e2",
      parentId: "e1",
      timestamp: new Date().toISOString(),
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: "tc-edit", name: "edit", arguments: { path: "config.yaml" } }],
        api: "openai-responses",
        provider: "test",
        model: "test",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "toolUse",
        timestamp: Date.now(),
      },
    } as SessionEntry);

    // Session 1 shuts down -> must refresh stored hash for config.yaml!
    handlers.session_shutdown?.({ reason: "quit" }, ctx);
    await Promise.all(tracked.splice(0));

    // Start of session 2 (no external edits yet): config.yaml must NOT be flagged stale!
    const activeAtS2Start = await obsStore.listActiveObservations({ excludeSessionId: "sess-2" });
    const renderedClean = renderRecentObservations(activeAtS2Start, { workspaceRoot: workspace });
    expect(renderedClean.stalenessFlags).toEqual([]);
    expect(renderedClean.text).not.toContain("file changed since recorded");

    // External edit to external.yaml (not made by session 1) AND a later edit to config.yaml by session 2
    // MUST still be flagged as changed (session 2 refreshing hashes must NEVER mask session 1's observations).
    await writeFile(path.join(workspace, "external.yaml"), "mode: v2\n");
    await writeFile(path.join(workspace, "config.yaml"), "port: 9999\n");
    await obsStore.refreshSessionAnchorHashes({
      sessionId: "sess-2",
      workspaceRoot: workspace,
      modifiedPaths: new Set(["config.yaml", "external.yaml"]),
    });

    const activeAfterExternal = await obsStore.listActiveObservations({ excludeSessionId: "sess-2" });
    const renderedStale = renderRecentObservations(activeAfterExternal, { workspaceRoot: workspace });
    expect(renderedStale.stalenessFlags).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: "config.yaml", status: "changed" }),
        expect.objectContaining({ path: "external.yaml", status: "changed" }),
      ]),
    );
    expect(renderedStale.text).toContain("file changed since recorded");
  });
});
