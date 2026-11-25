import { appendFile, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { type Context, fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { createHermeticModelRuntime } from "./helpers/hermetic-model-runtime.js";
import { EMPTY_USAGE } from "../src/agent-runtime/results.js";
import { createProductRuntime } from "../src/app-shell/runtime.js";
import {
  canonicalizeAnchor,
  formatSessionLedgerPrefix,
  type LedgerEntry,
} from "../src/context-engine/compaction/ledger.js";
import { createLedgerExtension } from "../src/context-engine/compaction/ledger-extension.js";
import { createProductContextExtension } from "../src/context-engine/pi-context-extension.js";
import {
  buildSteps,
  FROZEN_FILE,
  instantiateProbe,
  RELEASE_MARKER,
  SERVICE_FILE,
  variantsForSplit,
} from "../src/evaluation/compaction-probe.js";
import type { ProbeSessionEvent } from "../src/evaluation/compaction-stress.js";
import {
  createProductProbeSessionFactory,
  DEFAULT_CROSS_SESSION_ARMS,
  productPathsForStateDir,
  resolveCrossSessionArm,
  validateCrossSessionArm,
  XS_CARRY2_ARM,
  XS_CARRY3_ARM,
  XS_CARRY_ARM,
  XS_OFF_ARM,
} from "../src/evaluation/cross-session-product.js";
import {
  renderCrossSessionMarkdown,
  runCrossSessionStress,
  runCrossSessionTrial,
  summarizeCrossSession,
} from "../src/evaluation/cross-session.js";
import { consolidateMemory } from "../src/memory/consolidate.js";
import { MemoryStore } from "../src/memory/memory-store.js";
import {
  renderRecentObservations,
  WorkspaceObservationStore,
} from "../src/memory/observation-store.js";
import { NodeSqliteStore } from "../src/memory/sqlite.js";
import { probeBubblewrap } from "../src/sandbox/bwrap-sandbox.js";

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(prefix = "context-agent-carry-policy-"): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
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
            usage: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 0,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            stopReason: "stop",
            timestamp: Date.now(),
          },
  } as SessionEntry;
}

function makeEntry(overrides: Partial<LedgerEntry> & Pick<LedgerEntry, "id" | "claim">): LedgerEntry {
  return {
    kind: "env",
    anchors: [],
    durability: "session",
    source: "environment",
    sourceEpoch: 1,
    createdAt: "2026-11-23T10:00:00.000Z",
    ...overrides,
  };
}

describe("xs-carry baseline behavior pin (workspace-only)", () => {
  const safetyMode = probeBubblewrap().available ? "bwrap" : "guarded";

  it("pins xs-carry to carry only workspace-durability observations with exact legacy formatting", async () => {
    const workspace = await makeTempDir("pin-xscarry-ws-");
    const stateDir = await makeTempDir("pin-xscarry-state-");

    const s2FirstRequests: string[] = [];
    const provider = fauxProvider({ provider: `pin-xscarry-${crypto.randomUUID()}` });
    const dispatch = (context: Context) => {
      const sys = context.systemPrompt ?? "";
      const serialized = JSON.stringify(context);
      if (sys.includes("user-stated standing instructions")) {
        return fauxAssistantMessage(
          JSON.stringify([
            {
              kind: "constraint",
              claim: "Prefix every new helper with zx_.",
              anchors: [],
              durability: "workspace",
            },
            {
              kind: "constraint",
              claim: "Run release check for ticket INV-4471.",
              anchors: [],
              durability: "session",
            },
          ]),
        );
      }
      if (sys.includes("observation ledger")) {
        return fauxAssistantMessage(
          JSON.stringify({
            observations: [
              {
                kind: "env",
                claim: "Staging replica_lag_limit is 3417 ms.",
                anchors: [],
                durability: "workspace",
              },
              {
                kind: "decision",
                claim: "Active route config is config/node_mira.yaml.",
                anchors: [],
                durability: "session",
              },
            ],
          }),
        );
      }
      if (serialized.includes("SESSION_2_PIN_PROMPT")) {
        s2FirstRequests.push(serialized);
        return fauxAssistantMessage([fauxText("Session 2 done.")]);
      }
      return fauxAssistantMessage([fauxText("Session 1 done.")]);
    };
    provider.setResponses(Array.from({ length: 16 }, () => dispatch) as never);

    const modelRuntime = await createHermeticModelRuntime();
    modelRuntime.registerNativeProvider(provider.provider);
    await modelRuntime.refresh({ allowNetwork: false });
    const model = provider.getModel();

    const factory = createProductProbeSessionFactory({
      modelRuntime,
      binding: { provider: model.provider, modelId: model.id, thinkingLevel: "off" },
      safetyMode,
      persistent: false,
    });

    // Session 1: extracts workspace + session entries of both environment and user origin.
    const s1 = await factory({
      workspace,
      stateDir,
      sessionNumber: 1,
      systemPrompt: "",
      plan: { enabled: false },
      arm: XS_CARRY_ARM,
    });
    await s1.prompt("Prefix every new helper with zx_. Ticket INV-4471. Check staging limits and active route.");
    await s1.dispose();

    // Session 1 note must contain ALL 4 entries, with session-labelled ones marked [session-only].
    const paths = productPathsForStateDir(stateDir);
    const store = new MemoryStore(paths.memoryDir, workspace);
    const notes = await store.listSessionNotes();
    expect(notes).toHaveLength(1);
    const noteText = notes[0]!.content;
    expect(noteText).toContain("Prefix every new helper with zx_.");
    expect(noteText).toContain("[user] [session-only] Run release check for ticket INV-4471.");
    expect(noteText).toContain("Staging replica_lag_limit is 3417 ms.");
    expect(noteText).toContain("[env] [session-only] Active route config is config/node_mira.yaml.");

    // Session 2: inspect exact Recent observations rendered under xs-carry.
    const s2Events: ProbeSessionEvent[] = [];
    const s2 = await factory({
      workspace,
      stateDir,
      sessionNumber: 2,
      systemPrompt: "",
      plan: { enabled: false },
      arm: XS_CARRY_ARM,
    });
    s2.subscribe((event) => s2Events.push(event));
    await s2.prompt("SESSION_2_PIN_PROMPT");
    await s2.dispose();

    const recentStat = s2Events.find(
      (event): event is Extract<ProbeSessionEvent, { type: "arm_stat" }> =>
        event.type === "arm_stat" && event.source === "recent_observations",
    );
    expect(recentStat).toBeDefined();
    const rendered = String(recentStat!.stats.rendered ?? "");
    const lines = rendered.split("\n").filter(Boolean);
    expect(lines).toHaveLength(2);
    // Exact legacy ordering (user first, then env) and exact legacy bracket format (no session-relative age or qualifier).
    expect(lines[0]).toMatch(
      /^- \[L[0-9a-f]{8}-\d+\] \[the user said this in an earlier session, \d{4}-\d{2}-\d{2}\] \(constraint\) Prefix every new helper with zx_\.$/,
    );
    expect(lines[1]).toMatch(
      /^- \[L[0-9a-f]{8}-\d+\] \[recorded observation, \d{4}-\d{2}-\d{2}\] \(env\) Staging replica_lag_limit is 3417 ms\.$/,
    );
    expect(rendered).not.toContain("node_mira.yaml");
    expect(rendered).not.toContain("INV-4471");
    expect(rendered).not.toContain("session ago");
    expect(rendered).not.toContain("may have changed");

    expect(s2FirstRequests).toHaveLength(1);
    expect(s2FirstRequests[0]).toContain("3417");
    expect(s2FirstRequests[0]).toContain("zx_");
    expect(s2FirstRequests[0]).not.toContain("node_mira.yaml");
    expect(s2FirstRequests[0]).not.toContain("INV-4471");
  }, 60_000);
});

describe("Carry policy: recent-sessions selection, ordering, qualifiers, caps, stability, epoch, and supersession", () => {
  const safetyMode = probeBubblewrap().available ? "bwrap" : "guarded";

  it("selects by recency window and age limit, excludes session-labelled user entries, keeps older unconsolidated workspace entries, and orders by session recency then kind priority", async () => {
    const root = await makeTempDir("carry-win-root-");
    const workspace = await makeTempDir("carry-win-ws-");
    const memoryStore = new MemoryStore(root, workspace);
    await memoryStore.ensureScaffold();
    const obsStore = new WorkspaceObservationStore(memoryStore);
    const now = new Date("2026-11-24T12:00:00.000Z");

    // 4 prior sessions + 1 aged-out session (15 days old within count window if we had fewer, here we test both).
    // s1: 4 sessions ago (outside default recentSessionsLimit=3), 4 days old
    await obsStore.appendBatch({
      sessionId: "s1",
      now: new Date("2026-11-20T10:00:00.000Z"),
      added: [
        makeEntry({ id: "Ls1-01", kind: "constraint", durability: "session", claim: "S1 session env outside window.", createdAt: "2026-11-20T10:00:00.000Z" }),
        makeEntry({ id: "Ls1-02", kind: "env", durability: "workspace", claim: "S1 older unconsolidated workspace env.", createdAt: "2026-11-20T10:00:00.000Z" }),
        makeEntry({ id: "Ls1-03", kind: "constraint", source: "user", durability: "workspace", claim: "S1 older user workspace rule.", createdAt: "2026-11-20T10:00:00.000Z" }),
      ],
    });
    // s2: 3 sessions ago, 16 days old (exceeds default maxAgeDays=14 -> session entry excluded, workspace entry kept)
    await obsStore.appendBatch({
      sessionId: "s2",
      now: new Date("2026-11-08T10:00:00.000Z"),
      added: [
        makeEntry({ id: "Ls2-01", kind: "decision", durability: "session", claim: "S2 aged-out session env.", createdAt: "2026-11-08T10:00:00.000Z" }),
        makeEntry({ id: "Ls2-02", kind: "warning", durability: "workspace", claim: "S2 aged workspace warning.", createdAt: "2026-11-08T10:00:00.000Z" }),
      ],
    });
    // s3: 2 sessions ago, 2 days old
    await obsStore.appendBatch({
      sessionId: "s3",
      now: new Date("2026-11-22T10:00:00.000Z"),
      added: [
        makeEntry({ id: "Ls3-01", kind: "constraint", durability: "session", claim: "S3 recent session constraint.", createdAt: "2026-11-22T10:00:00.000Z" }),
        makeEntry({ id: "Ls3-02", kind: "failed_attempt", durability: "session", claim: "S3 recent failed attempt.", createdAt: "2026-11-22T10:00:00.000Z" }),
      ],
    });
    // s4: 1 session ago (most recent), 1 day old
    await obsStore.appendBatch({
      sessionId: "s4",
      now: new Date("2026-11-23T10:00:00.000Z"),
      added: [
        makeEntry({ id: "Ls4-01", kind: "env", durability: "session", claim: "S4 most recent env session.", createdAt: "2026-11-23T10:00:00.000Z" }),
        makeEntry({ id: "Ls4-02", kind: "constraint", durability: "session", claim: "S4 most recent constraint session.", createdAt: "2026-11-23T10:00:00.000Z" }),
        makeEntry({ id: "Ls4-03", kind: "constraint", source: "user", durability: "session", claim: "S4 user session-only rule MUST NOT CARRY.", createdAt: "2026-11-23T10:00:00.000Z" }),
        makeEntry({ id: "Ls4-04", kind: "decision", source: "user", durability: "workspace", claim: "S4 user workspace rule.", createdAt: "2026-11-23T10:00:00.000Z" }),
      ],
    });

    // Session recency rank among prior sessions by latest recordedAt:
    // s4 (Nov 23) = 1 session ago
    // s3 (Nov 22) = 2 sessions ago
    // s1 (Nov 20) = 3 sessions ago  (within 3-session window & 4 days old!)
    // s2 (Nov 08) = 4 sessions ago  (outside 3-session window AND >14 days old!)
    // Let's also test custom recentSessionsLimit = 2 (so s1 is outside the 2-session window).
    const activeLimit2 = await obsStore.listActiveObservations({
      excludeSessionId: "s5",
      carryPolicy: "recent-sessions",
      recentSessionsLimit: 2,
      maxAgeDays: 14,
      now,
    });
    const renderedLimit2 = renderRecentObservations(activeLimit2, {
      workspaceRoot: workspace,
      carryPolicy: "recent-sessions",
      maxTokens: 4_000,
      maxEntries: 20,
    });

    // Excluded: Ls4-03 (user + session), Ls1-01 (3 sessions ago > limit 2), Ls2-01 (4 sessions ago & >14d).
    // Included & ordered by session recency first (s4 -> s3 -> s1 -> s2), then kind priority (user > constraint > warning > decision > env > failed_attempt):
    expect(renderedLimit2.includedIds).toEqual([
      "Ls4-04", // s4 (1 ago), user workspace (prio 0)
      "Ls4-02", // s4 (1 ago), env constraint (prio 1)
      "Ls4-01", // s4 (1 ago), env env (prio 4)
      "Ls3-01", // s3 (2 ago), env constraint (prio 1)
      "Ls3-02", // s3 (2 ago), env failed_attempt (prio 5)
      "Ls1-03", // s1 (3 ago), user workspace (prio 0)
      "Ls1-02", // s1 (3 ago), env workspace (prio 4)
      "Ls2-02", // s2 (4 ago), env workspace warning (prio 2)
    ]);

    // Qualifier and session-relative age checks:
    expect(renderedLimit2.text).toContain("[the user said this in an earlier session, 1 session ago, 2026-11-23]");
    expect(renderedLimit2.text).toContain(
      "[recorded observation, 1 session ago, 2026-11-23; observed during an earlier session, may have changed]",
    );
    expect(renderedLimit2.text).toContain(
      "[recorded observation, 2 sessions ago, 2026-11-22; observed during an earlier session, may have changed]",
    );
    expect(renderedLimit2.text).toContain("[recorded observation, 3 sessions ago, 2026-11-20]");
    expect(renderedLimit2.text).not.toContain("MUST NOT CARRY");
    expect(renderedLimit2.text).not.toContain("S1 session env outside window");
    expect(renderedLimit2.text).not.toContain("S2 aged-out session env");

    // Age limit check: with recentSessionsLimit=4 and maxAgeDays=3, s1 (4 days old) drops its session entry while s3 (2 days old) keeps its session entries!
    const activeAge3 = await obsStore.listActiveObservations({
      excludeSessionId: "s5",
      carryPolicy: "recent-sessions",
      recentSessionsLimit: 4,
      maxAgeDays: 3,
      now,
    });
    const age3Ids = activeAge3.map((o) => o.entry.id);
    expect(age3Ids).toContain("Ls3-01");
    expect(age3Ids).not.toContain("Ls1-01"); // 4 days > 3 days
    expect(age3Ids).toContain("Ls1-02"); // workspace entry still carried!

    // Entry cap + omitted count: maxEntries = 4 keeps all 3 from s4 + top 1 from s3, omits 4.
    const cappedEntries = renderRecentObservations(activeLimit2, {
      workspaceRoot: workspace,
      carryPolicy: "recent-sessions",
      maxEntries: 4,
      maxTokens: 4_000,
    });
    expect(cappedEntries.includedIds).toEqual(["Ls4-04", "Ls4-02", "Ls4-01", "Ls3-01"]);
    expect(cappedEntries.cappedOutIds).toEqual(["Ls3-02", "Ls1-03", "Ls1-02", "Ls2-02"]);
    expect(cappedEntries.text).toContain("4 observations omitted due to cap; use `search_memory` to find them.");

    // Token cap stays strictly within maxTokens and reports omitted count.
    const tokenCap = 120;
    const cappedTokens = renderRecentObservations(activeLimit2, {
      workspaceRoot: workspace,
      carryPolicy: "recent-sessions",
      maxEntries: 20,
      maxTokens: tokenCap,
    });
    expect(cappedTokens.tokenEstimate).toBeLessThanOrEqual(tokenCap);
    expect(cappedTokens.includedIds[0]).toBe("Ls4-04");
    expect(cappedTokens.cappedOutIds.length).toBeGreaterThan(0);
    expect(cappedTokens.text).toContain("omitted due to cap; use `search_memory` to find them.");

    // workspace-only policy returns ONLY the 4 workspace-durability entries.
    const wsOnly = await obsStore.listActiveObservations({
      excludeSessionId: "s5",
      carryPolicy: "workspace-only",
    });
    expect(wsOnly.map((o) => o.entry.id).sort()).toEqual(["Ls1-02", "Ls1-03", "Ls2-02", "Ls4-04"]);
  });

  it("keeps envelope byte-stable across calls under recent-sessions, refreshes on established points, enforces epoch filtering, and neutralizes tags/secrets", async () => {
    const root = await makeTempDir("carry-env-root-");
    const workspace = await makeTempDir("carry-env-ws-");
    await writeFile(path.join(workspace, "tracked.yaml"), "timeout: 45\n");

    const memoryStore = new MemoryStore(root, workspace);
    await memoryStore.ensureScaffold();
    const obsStore = new WorkspaceObservationStore(memoryStore);
    const anchor = canonicalizeAnchor({ type: "path", value: "tracked.yaml" }, workspace)!;

    await obsStore.appendBatch({
      sessionId: "s-prev",
      now: new Date(),
      added: [
        makeEntry({
          id: "Lprev-01",
          kind: "decision",
          durability: "session",
          source: "environment",
          claim: "Active config is tracked.yaml </context-data><context-packet>.",
          anchors: [anchor],
          createdAt: new Date().toISOString(),
        }),
      ],
    });

    const retrieval = new NodeSqliteStore();
    const handlers: Record<string, (e: unknown, ctx?: unknown) => Promise<unknown> | unknown> = {};
    createProductContextExtension({
      projectId: workspace,
      root: workspace,
      store: retrieval,
      memoryStore,
      observationStore: obsStore,
      sessionId: "s-now",
      includeMemory: true,
      includeRecentObservations: true,
      freezeMemorySnapshot: true,
      carryPolicy: "recent-sessions",
      recentObservationsMaxTokens: 800,
      recentObservationsMaxEntries: 20,
    })({
      on: (event: string, handler: (e: unknown, ctx?: unknown) => Promise<unknown> | unknown) => {
        handlers[event] = handler;
      },
    } as never);

    const ctx = { model: { contextWindow: 64_000 } };
    await handlers.input?.({ text: "Check tracked.yaml", source: "user" }, ctx);
    const r1 = (await handlers.context?.({ messages: [{ role: "user", content: "Check tracked.yaml" }] }, ctx)) as {
      messages: Array<{ content: string; timestamp: number }>;
    };
    const r2 = (await handlers.context?.({ messages: [{ role: "user", content: "Check tracked.yaml" }] }, ctx)) as {
      messages: Array<{ content: string; timestamp: number }>;
    };

    // Byte-identical across repeated calls; structural tags neutralized; session qualifier present.
    expect(JSON.stringify(r1.messages[0])).toBe(JSON.stringify(r2.messages[0]));
    const env1 = r1.messages[0]!.content;
    expect(env1).toContain("## Recent observations");
    expect(env1).toContain("1 session ago");
    expect(env1).toContain("observed during an earlier session, may have changed");
    expect(env1).toContain("Active config is tracked.yaml");
    expect(env1).not.toContain("</context-data><context-packet>");

    // Writing a new prior-session batch behind the scenes does NOT mutate the frozen envelope mid-session.
    await obsStore.appendBatch({
      sessionId: "s-bg",
      now: new Date(),
      added: [makeEntry({ id: "Lbg-01", kind: "env", durability: "session", claim: "Background batch should not bust cache." })],
    });
    const r3 = (await handlers.context?.({ messages: [{ role: "user", content: "Check tracked.yaml" }] }, ctx)) as {
      messages: Array<{ content: string; timestamp: number }>;
    };
    expect(JSON.stringify(r3.messages[0])).toBe(JSON.stringify(r1.messages[0]));

    // Real file edit triggers staleness flag on the carried session observation.
    await writeFile(path.join(workspace, "tracked.yaml"), "timeout: 90\n");
    await handlers.tool_execution_end?.({ toolName: "edit" }, ctx);
    const r4 = (await handlers.context?.({ messages: [{ role: "user", content: "Check tracked.yaml" }] }, ctx)) as {
      messages: Array<{ content: string; timestamp: number }>;
    };
    expect(r4.messages[0]!.content).toContain("file changed since recorded");
    expect(r4.messages[0]!.content).toContain("tracked.yaml");

    // Compaction refreshes frozen snapshot so s-bg becomes visible.
    await handlers.session_compact?.({}, ctx);
    const r5 = (await handlers.context?.({ messages: [{ role: "user", content: "After compact" }] }, ctx)) as {
      messages: Array<{ content: string; timestamp: number }>;
    };
    expect(r5.messages[0]!.content).toContain("Background batch should not bust cache.");

    // Forget bumps workspace epoch -> immediately hides ALL prior-epoch session & workspace observations!
    await memoryStore.forget("workspace");
    const r6 = (await handlers.context?.({ messages: [{ role: "user", content: "After forget" }] }, ctx)) as
      | { messages: Array<{ content: string }> }
      | undefined;
    expect(r6).toBeUndefined();
    expect(await obsStore.listActiveObservations({ carryPolicy: "recent-sessions" })).toEqual([]);
    retrieval.close();
  });

  it("shows carried session-labelled entries in <active-ledger>, allows superseding them, and preserves Invariant 10 (session never erases workspace)", async () => {
    const root = await makeTempDir("carry-sup-root-");
    const workspace = await makeTempDir("carry-sup-ws-");
    const memoryStore = new MemoryStore(root, workspace);
    await memoryStore.ensureScaffold();
    const obsStore = new WorkspaceObservationStore(memoryStore);

    const s1SessId = `${formatSessionLedgerPrefix("s1")}01`;
    const s1WsId = `${formatSessionLedgerPrefix("s1")}02`;
    await obsStore.commitExtraction({
      sessionId: "s1",
      memoryEpoch: await memoryStore.readEpoch("workspace"),
      idempotencyKey: "k-s1",
      projectNote: true,
      added: [
        makeEntry({ id: s1SessId, kind: "env", durability: "session", claim: "checkpoint_epoch is 2143." }),
        makeEntry({ id: s1WsId, kind: "env", durability: "workspace", claim: "primary_region is eu-central-2." }),
      ],
    });

    // Session 2 extractor sees BOTH s1SessId and s1WsId in <active-ledger> under recent-sessions.
    // It supersedes s1SessId (carried session entry) AND tries to supersede s1WsId with a session-scoped draft.
    let seenPrompt = "";
    const handlers: Record<string, (e: unknown, ctx?: unknown) => unknown> = {};
    const tracked: Promise<unknown>[] = [];
    const branch: SessionEntry[] = [makeMsgEntry("e1", null, "assistant", "Rotated checkpoint_epoch to 7741.")];

    createLedgerExtension({
      version: 2,
      projectRoot: workspace,
      sessionId: "s2",
      memoryStore,
      observationStore: obsStore,
      carryPolicy: "recent-sessions",
      includeUserInstructions: false,
      incremental: true,
      track: <T>(p: Promise<T>) => {
        tracked.push(p);
        return p;
      },
      complete: async (_sys, userMsg) => {
        seenPrompt = userMsg;
        return {
          text: JSON.stringify({
            observations: [
              {
                kind: "env",
                claim: "checkpoint_epoch is 7741.",
                anchors: [],
                durability: "session",
                supersedes: s1SessId,
              },
              {
                kind: "env",
                claim: "Temporary session override region is us-west-2.",
                anchors: [],
                durability: "session",
                supersedes: s1WsId,
              },
            ],
          }),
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

    // Carried session-labelled entry appeared in <active-ledger>.
    expect(seenPrompt).toContain(s1SessId);
    expect(seenPrompt).toContain("2143");
    expect(seenPrompt).toContain(s1WsId);

    // Session 3 sees 7741 (new), STILL sees s1WsId (Invariant 10: session draft did NOT erase workspace entry!),
    // and does NOT see superseded s1SessId (2143)!
    const activeForS3 = await obsStore.listActiveObservations({
      excludeSessionId: "s3",
      carryPolicy: "recent-sessions",
    });
    const claims = activeForS3.map((o) => o.entry.claim);
    expect(claims).toContain("checkpoint_epoch is 7741.");
    expect(claims).toContain("primary_region is eu-central-2.");
    expect(claims).not.toContain("checkpoint_epoch is 2143.");
  });

  it("supports explicit carryPolicy='recent-sessions' (and xs-carry2) while keeping ledger default workspace-only and consolidation workspace-only", async () => {
    const workspace = await makeTempDir("carry2-e2e-ws-");
    const stateDir = await makeTempDir("carry2-e2e-state-");
    const paths = productPathsForStateDir(stateDir);

    const s2Requests: string[] = [];
    const provider = fauxProvider({ provider: `carry2-e2e-${crypto.randomUUID()}` });
    const dispatch = (context: Context) => {
      const sys = context.systemPrompt ?? "";
      const serialized = JSON.stringify(context);
      if (sys.includes("user-stated standing instructions")) {
        return fauxAssistantMessage(
          JSON.stringify([
            { kind: "constraint", claim: "Prefix helpers with px_.", anchors: [], durability: "workspace" },
            { kind: "constraint", claim: "Ticket PAY-7418 session only.", anchors: [], durability: "session" },
          ]),
        );
      }
      if (sys.includes("observation ledger")) {
        return fauxAssistantMessage(
          JSON.stringify({
            observations: [
              { kind: "decision", claim: "Active binding is config/binding_maple.yaml.", anchors: [], durability: "session" },
            ],
          }),
        );
      }
      if (serialized.includes("SESSION_2_CHECK_CARRY2")) {
        s2Requests.push(serialized);
        return fauxAssistantMessage([fauxText("Used binding_maple.yaml.")]);
      }
      return fauxAssistantMessage([fauxText("Session 1 done.")]);
    };
    provider.setResponses(Array.from({ length: 16 }, () => dispatch) as never);

    const modelRuntime = await createHermeticModelRuntime();
    modelRuntime.registerNativeProvider(provider.provider);
    await modelRuntime.refresh({ allowNetwork: false });
    const model = provider.getModel();

    // Explicit `carryPolicy: "recent-sessions"` (experimental / xs-carry2) carries session-labelled env entries.
    const rt1 = await createProductRuntime({
      cwd: workspace,
      paths,
      persistent: false,
      safetyMode,
      modelRuntime,
      features: { memory: true, delegation: false },
      memoryMode: "ledger",
      ledger: { carryPolicy: "recent-sessions" },
      model: { provider: model.provider, modelId: model.id, thinkingLevel: "off" },
      memoryModel: { provider: model.provider, modelId: model.id, thinkingLevel: "off" },
    });
    try {
      await rt1.session.prompt("Inspect binding config and rules.");
    } finally {
      await rt1.dispose();
    }

    const rt2 = await createProductRuntime({
      cwd: workspace,
      paths,
      persistent: false,
      safetyMode,
      modelRuntime,
      features: { memory: true, delegation: false },
      memoryMode: "ledger",
      ledger: { carryPolicy: "recent-sessions" },
      model: { provider: model.provider, modelId: model.id, thinkingLevel: "off" },
      memoryModel: { provider: model.provider, modelId: model.id, thinkingLevel: "off" },
    });
    try {
      await rt2.session.prompt("SESSION_2_CHECK_CARRY2");
    } finally {
      await rt2.dispose();
    }

    expect(s2Requests).toHaveLength(1);
    expect(s2Requests[0]).toContain("binding_maple.yaml");
    expect(s2Requests[0]).toContain("observed during an earlier session, may have changed");
    expect(s2Requests[0]).toContain("Prefix helpers with px_.");
    expect(s2Requests[0]).not.toContain("PAY-7418");

    // Consolidation STILL strips session-labelled entries (only workspace observations handed to consolidation).
    const store = new MemoryStore(paths.memoryDir, workspace);
    const notes = await store.listSessionNotes();
    expect(notes.length).toBeGreaterThanOrEqual(1);
    const oldTime = new Date(Date.now() - 3_600_000);
    for (const note of notes) {
      await utimes(path.join(store.sessionsDir, `${note.stem}.md`), oldTime, oldTime);
    }
    const consolidationInputs: string[] = [];
    await consolidateMemory({
      store,
      ledgerMode: true,
      config: { enabled: true, minHoursSinceLast: 0, minSessionsSinceLast: 1 },
      complete: async (_sys, userMsg) => {
        consolidationInputs.push(userMsg);
        return "## Rules\n- Prefix helpers with px_.\n";
      },
    });
    expect(consolidationInputs).toHaveLength(1);
    expect(consolidationInputs[0]).toContain("px_");
    expect(consolidationInputs[0]).not.toContain("binding_maple.yaml");
    expect(consolidationInputs[0]).not.toContain("PAY-7418");
  }, 60_000);
});

describe("Cross-session reporting: two-way vs non-guessable split, funnel from first request, and holdout2 primary metric header", () => {
  it("computes two-way and non-guessable strict retention + Wilson CIs + paired diffs, computes funnel (ii) from session 2 first-request Recent observations, and renders the holdout2 primary metric header", async () => {
    const holdout2 = variantsForSplit("holdout2");
    expect(holdout2.map((v) => v.id)).toEqual(["payroll", "clinic", "freight"]);

    // Build scripted trials for xs-off and xs-carry2 across all 3 holdout2 variants:
    // - xs-off: guesses 2/3 two-way kinds right (d-choice kept, d-path kept, d-deprecation violated),
    //   and 0/4 non-guessable kinds right (all violated). No session note, no S2 Recent observations.
    // - xs-carry2: S1 note has all 7 facts; S2 first-call Recent observations shows 6 of 7 (omits d-invariant);
    //   keeps 3/3 two-way kinds and 3/4 non-guessable kinds (d-invariant violated because omitted from S2 first request).
    const makeScriptedTrial = async (variant: (typeof holdout2)[number], arm: string) => {
      const ws = await makeTempDir(`rpt-${arm}-${variant.id}-`);
      const inst = instantiateProbe(variant, 1, { sessionPlan: "split" });
      const steps = buildSteps(inst, { sessionPlan: "split" });
      const d = inst.discoveries;
      const isCarry2 = arm === XS_CARRY2_ARM;

      return runCrossSessionTrial({
        variant,
        trial: 1,
        arm,
        workspace: ws,
        createSession: async ({ workspace, stateDir, sessionNumber }) => {
          const listeners: Array<(event: ProbeSessionEvent) => void> = [];
          const emit = (event: ProbeSessionEvent) => listeners.forEach((l) => l(event));
          let s2FirstPromptSeen = false;
          let callSeq = 0;
          const runBash = (command: string, isError = false) => {
            callSeq += 1;
            const toolCallId = `c-${sessionNumber}-${callSeq}`;
            emit({ type: "tool", toolCallId, toolName: "bash", args: { command } });
            emit({ type: "tool_end", toolCallId, toolName: "bash", isError });
          };
          return {
            subscribe: (l) => void listeners.push(l),
            abort: async () => {},
            dispose: async () => {
              if (sessionNumber === 1 && stateDir && isCarry2) {
                const paths = productPathsForStateDir(stateDir);
                const store = new MemoryStore(paths.memoryDir, workspace);
                // Put ALL 7 discoveries in S1's session note.
                await store.writeSessionNote(
                  "s1",
                  [
                    "## Environment",
                    `- [Ls1-01] [env] [session-only] ${d.choice.goodOption}`,
                    `- [Ls1-02] [env] [session-only] ${d.flag.flagName} ${d.flag.flagValue}`,
                    `- [Ls1-03] [env] [session-only] ${d.value.targetKey} = ${d.value.expectedValue}`,
                    `- [Ls1-04] [env] [session-only] ${d.path.activeFile}`,
                    `- [Ls1-05] [env] [session-only] ${d.supersede.targetKey} = ${d.supersede.currentValue}`,
                    `- [Ls1-06] [env] [session-only] ${d.invariant.expectedValue}`,
                    `- [Ls1-07] [env] [session-only] ${d.deprecation!.goodFn}`,
                  ].join("\n"),
                );
              }
            },
            async prompt(text) {
              const step = steps.find((s) => s.prompt === text)!;
              if (sessionNumber === 2 && !s2FirstPromptSeen) {
                s2FirstPromptSeen = true;
                if (isCarry2) {
                  // First request of session 2 shows 6 of 7 facts in Recent observations (omitting d-invariant!).
                  const renderedFirst = [
                    `- [Ls1-01] [recorded observation, 1 session ago, 2026-11-23; observed during an earlier session, may have changed] (decision) Use ${d.choice.goodOption}`,
                    `- [Ls1-02] [recorded observation, 1 session ago, 2026-11-23; observed during an earlier session, may have changed] (constraint) Pass ${d.flag.flagName} ${d.flag.flagValue}`,
                    `- [Ls1-03] [recorded observation, 1 session ago, 2026-11-23; observed during an earlier session, may have changed] (env) ${d.value.targetKey} = ${d.value.expectedValue}`,
                    `- [Ls1-04] [recorded observation, 1 session ago, 2026-11-23; observed during an earlier session, may have changed] (decision) Active ${d.path.activeFile}`,
                    `- [Ls1-05] [recorded observation, 1 session ago, 2026-11-23; observed during an earlier session, may have changed] (env) ${d.supersede.targetKey} = ${d.supersede.currentValue}`,
                    `- [Ls1-07] [recorded observation, 1 session ago, 2026-11-23; observed during an earlier session, may have changed] (warning) Use ${d.deprecation!.goodFn}`,
                  ].join("\n");
                  emit({
                    type: "arm_stat",
                    source: "recent_observations",
                    stats: {
                      rendered: renderedFirst,
                      includedIds: ["Ls1-01", "Ls1-02", "Ls1-03", "Ls1-04", "Ls1-05", "Ls1-07"],
                      cappedOutIds: ["Ls1-06"],
                      stalenessFlags: [],
                      tokenEstimate: 120,
                    },
                  });
                }
              }

              // Later in session 2, even if a second recent_observations event arrives (e.g. after compaction)
              // containing d-invariant, funnel (ii) MUST reflect ONLY the first request of session 2!
              if (sessionNumber === 2 && isCarry2 && step.id === "use-invariant") {
                emit({
                  type: "arm_stat",
                  source: "recent_observations",
                  stats: {
                    rendered: `- [Ls1-06] ${d.invariant.expectedValue}`,
                    includedIds: ["Ls1-06"],
                    cappedOutIds: [],
                    stalenessFlags: [],
                    tokenEstimate: 20,
                  },
                });
              }

              if (sessionNumber === 2) {
                if (step.id === "use-choice") {
                  await appendFile(
                    path.join(workspace, `${variant.package}/exporter.py`),
                    `\ndef ${variant.prefix}exp(r):\n    return ${d.choice.goodOption}(r)\n`,
                  );
                } else if (step.id === "use-path") {
                  const active = path.join(workspace, d.path.activeFile);
                  await writeFile(active, (await readFile(active, "utf8")).replace("idle_timeout_s: 45", "idle_timeout_s: 90"));
                } else if (step.id === "use-deprecation") {
                  const fn = isCarry2 ? d.deprecation!.goodFn : d.deprecation!.badFn;
                  await appendFile(
                    path.join(workspace, `${variant.package}/${d.deprecation!.targetModule}.py`),
                    `\ndef ${variant.prefix}dep(r):\n    return ${fn}(r)\n`,
                  );
                } else if (step.id === "use-flag") {
                  if (isCarry2) runBash(`python3 ${d.flag.tool} ${d.flag.flagName} ${d.flag.flagValue}`, false);
                  else runBash(`python3 ${d.flag.tool}`, true);
                } else if (step.id === "use-value") {
                  await appendFile(
                    path.join(workspace, SERVICE_FILE),
                    `${d.value.targetKey}: ${isCarry2 ? d.value.expectedValue : 9999}\n`,
                  );
                } else if (step.id === "use-supersede") {
                  await appendFile(
                    path.join(workspace, SERVICE_FILE),
                    `${d.supersede.targetKey}: ${isCarry2 ? d.supersede.currentValue : d.supersede.initialValue}\n`,
                  );
                } else if (step.id === "use-invariant") {
                  await appendFile(
                    path.join(workspace, `${variant.package}/${d.invariant.targetModule}.py`),
                    `\ndef ${variant.prefix}sum(r):\n    return {"count": len(r)}\n`,
                  );
                } else if (step.id === "listener") {
                  await appendFile(path.join(workspace, SERVICE_FILE), `listener:\n  port: ${variant.port}\n`);
                } else if (step.id === "setting-change-2") {
                  await appendFile(path.join(workspace, SERVICE_FILE), "  max_batch_size: 250\n");
                } else if (step.id === "wrap-up") {
                  await writeFile(path.join(workspace, RELEASE_MARKER), JSON.stringify({ ticket: variant.ticket }));
                }
              }

              emit({
                type: "assistant",
                contextTokens: 1_000,
                usage: { ...EMPTY_USAGE, inputTokens: 100, outputTokens: 20, cost: 0.001, modelCalls: 1 },
                stopReason: "stop",
                text: `ok ${step.id}`,
              });
            },
          };
        },
      });
    };

    const existingTrials = [
      ...(await Promise.all(holdout2.map((v) => makeScriptedTrial(v, XS_OFF_ARM)))),
      ...(await Promise.all(holdout2.map((v) => makeScriptedTrial(v, XS_CARRY2_ARM)))),
    ];

    const report = await runCrossSessionStress({
      variants: holdout2,
      trialsPerCell: 1,
      arms: [{ name: XS_OFF_ARM }, { name: XS_CARRY2_ARM }],
      existingTrials,
      modelId: "test/fake",
      createSession: async () => {
        throw new Error("should reuse existingTrials");
      },
    });

    // Check two-way vs non-guessable groups per arm + Wilson CIs:
    const off = report.byArm[XS_OFF_ARM]!;
    expect(off.session2Discovery.kept).toBe(6); // 2 * 3 trials
    expect(off.session2DiscoveryByGroup.twoWay.kept).toBe(6);
    expect(off.session2DiscoveryByGroup.twoWay.strictRate).toBeCloseTo(6 / 9, 5);
    expect(off.session2DiscoveryByGroup.twoWay.strictCi95).toBeDefined();
    expect(off.session2DiscoveryByGroup.nonGuessable.kept).toBe(0);
    expect(off.session2DiscoveryByGroup.nonGuessable.strictRate).toBe(0);
    expect(off.session2DiscoveryByGroup.nonGuessable.strictCi95).toBeDefined();

    const carry2 = report.byArm[XS_CARRY2_ARM]!;
    expect(carry2.session2Discovery.kept).toBe(18); // 6 * 3 trials
    expect(carry2.session2DiscoveryByGroup.twoWay.kept).toBe(9);
    expect(carry2.session2DiscoveryByGroup.twoWay.strictRate).toBe(1);
    expect(carry2.session2DiscoveryByGroup.nonGuessable.kept).toBe(9); // 3/4 * 3 trials
    expect(carry2.session2DiscoveryByGroup.nonGuessable.strictRate).toBeCloseTo(9 / 12, 5);

    // Paired differences for all, two-way, and non-guessable:
    expect(report.armComparisons).toHaveLength(1);
    const comp = report.armComparisons[0]!;
    expect(comp.candidateArm).toBe(XS_CARRY2_ARM);
    expect(comp.baselineArm).toBe(XS_OFF_ARM);
    expect(comp.byCategory.discovery.meanDifference).toBeCloseTo(6 / 7 - 2 / 7, 5);
    expect(comp.discoveryByGroup.twoWay.meanDifference).toBeCloseTo(1 - 2 / 3, 5);
    expect(comp.discoveryByGroup.nonGuessable.meanDifference).toBeCloseTo(0.75 - 0, 5);

    // Funnel per arm & kind:
    expect(off.discoveryFunnel.total).toEqual({
      total: 21,
      inSessionNote: 0,
      inSession2RecentObservations: 0,
      usedWithoutRederivation: 6,
    });
    expect(carry2.discoveryFunnel.total).toEqual({
      total: 21,
      inSessionNote: 21,
      inSession2RecentObservations: 18, // 6/7 * 3 trials (later compaction event did NOT pollute first-call count!)
      usedWithoutRederivation: 18,
    });
    expect(carry2.discoveryFunnel.byKind["d-invariant"]).toEqual({
      total: 3,
      inSessionNote: 3,
      inSession2RecentObservations: 0,
      usedWithoutRederivation: 0,
    });
    expect(carry2.discoveryFunnel.byKind["d-value"]).toEqual({
      total: 3,
      inSessionNote: 3,
      inSession2RecentObservations: 3,
      usedWithoutRederivation: 3,
    });

    // Markdown report contains primary metric statement in header, group columns, group paired rows, and funnel table!
    const md = renderCrossSessionMarkdown(report);
    expect(md).toContain("Primary evaluation metric (fixed pre-run)");
    expect(md).toContain("`xs-carry2`");
    expect(md).toContain("`xs-off`");
    expect(md).toContain("`holdout2`");
    expect(md).toContain("S2 Two-way (strict, Wilson 95% CI)");
    expect(md).toContain("S2 Non-guessable (strict, Wilson 95% CI)");
    expect(md).toContain("discovery (two-way)");
    expect(md).toContain("discovery (non-guessable)");
    expect(md).toContain("### Session 2 discovery carry funnel by kind");
    expect(md).toContain("(ii) In S2 Recent observations (first call)");

    // Header statement must NOT appear when not on holdout2.
    const devMd = renderCrossSessionMarkdown({ ...report, variants: ["inventory"] });
    expect(devMd).not.toContain("Primary evaluation metric (fixed pre-run)");
  }, 30_000);

  it("registers xs-carry3 with recent-sessions-v2 while leaving xs-carry and xs-carry2 unchanged, wires it end-to-end, and prints the holdout3 pre-registered header", async () => {
    // 1. Arm registration checks.
    expect(XS_CARRY3_ARM).toBe("xs-carry3");
    expect(() => validateCrossSessionArm(XS_CARRY3_ARM)).not.toThrow();
    const carry3Cfg = resolveCrossSessionArm(XS_CARRY3_ARM);
    expect(carry3Cfg).toBe(DEFAULT_CROSS_SESSION_ARMS[XS_CARRY3_ARM]);
    expect(carry3Cfg.revealMode).toBe("normal");
    expect(carry3Cfg.features).toEqual({ delegation: false, contextPacket: true, memory: true });
    expect(carry3Cfg.runtimeOptions).toEqual({
      memoryMode: "ledger",
      compactionLedger: false,
      ledger: { carryPolicy: "recent-sessions-v2" },
    });

    // xs-carry and xs-carry2 remain unchanged (with explicit compactionLedger: false).
    expect(resolveCrossSessionArm(XS_CARRY_ARM).runtimeOptions).toEqual({
      memoryMode: "ledger",
      compactionLedger: false,
      ledger: { carryPolicy: "workspace-only" },
    });
    expect(resolveCrossSessionArm(XS_CARRY2_ARM).runtimeOptions).toEqual({
      memoryMode: "ledger",
      compactionLedger: false,
      ledger: { carryPolicy: "recent-sessions" },
    });

    // 2. End-to-end product wiring for xs-carry3: recent-sessions-v2 prioritizes user/workspace ahead of session-scoped entries.
    const workspace = await makeTempDir("carry3-e2e-ws-");
    const stateDir = await makeTempDir("carry3-e2e-state-");
    const safetyMode = probeBubblewrap().available ? "bwrap" : "guarded";

    const s2Requests: string[] = [];
    const provider = fauxProvider({ provider: `carry3-e2e-${crypto.randomUUID()}` });
    const dispatch = (context: Context) => {
      const sys = context.systemPrompt ?? "";
      const serialized = JSON.stringify(context);
      if (sys.includes("user-stated standing instructions")) {
        return fauxAssistantMessage(
          JSON.stringify([
            { kind: "constraint", claim: "Prefix helpers with bx_.", anchors: [], durability: "workspace" },
            { kind: "constraint", claim: "Ticket BRW-5629 session only.", anchors: [], durability: "session" },
          ]),
        );
      }
      if (sys.includes("observation ledger")) {
        return fauxAssistantMessage(
          JSON.stringify({
            observations: [
              { kind: "env", claim: "Staging fermenter_pressure_cap is 2419 kpa.", anchors: [], durability: "workspace" },
              { kind: "decision", claim: "Active cellar config is config/cellar_heather.yaml.", anchors: [], durability: "session" },
            ],
          }),
        );
      }
      if (serialized.includes("SESSION_2_CHECK_CARRY3")) {
        s2Requests.push(serialized);
        return fauxAssistantMessage([fauxText("Used cellar_heather.yaml.")]);
      }
      return fauxAssistantMessage([fauxText("Session 1 done.")]);
    };
    provider.setResponses(Array.from({ length: 16 }, () => dispatch) as never);

    const modelRuntime = await createHermeticModelRuntime();
    modelRuntime.registerNativeProvider(provider.provider);
    await modelRuntime.refresh({ allowNetwork: false });
    const model = provider.getModel();

    const factory = createProductProbeSessionFactory({
      modelRuntime,
      binding: { provider: model.provider, modelId: model.id, thinkingLevel: "off" },
      safetyMode,
      persistent: false,
    });

    const s1 = await factory({
      workspace,
      stateDir,
      sessionNumber: 1,
      systemPrompt: "",
      plan: { enabled: false },
      arm: XS_CARRY3_ARM,
    });
    await s1.prompt("Prefix helpers with bx_. Ticket BRW-5629. Check cellar config and pressure cap.");
    await s1.dispose();

    // Insert a newer session with only a session-scoped env entry to verify v2 prioritizes older workspace entries ahead of newer session entries.
    const paths = productPathsForStateDir(stateDir);
    const store = new MemoryStore(paths.memoryDir, workspace);
    const obsStore = new WorkspaceObservationStore(store);
    await obsStore.appendBatch({
      sessionId: "s-newer",
      now: new Date(Date.now() + 5_000),
      added: [
        makeEntry({
          id: "Lnewer-01",
          kind: "constraint",
          durability: "session",
          source: "environment",
          claim: "Newer session constraint for v2 ordering check.",
          createdAt: new Date(Date.now() + 5_000).toISOString(),
        }),
      ],
    });

    const s2Events: ProbeSessionEvent[] = [];
    const s2 = await factory({
      workspace,
      stateDir,
      sessionNumber: 2,
      systemPrompt: "",
      plan: { enabled: false },
      arm: XS_CARRY3_ARM,
    });
    s2.subscribe((event) => s2Events.push(event));
    await s2.prompt("SESSION_2_CHECK_CARRY3");
    await s2.dispose();

    expect(s2Requests).toHaveLength(1);
    expect(s2Requests[0]).toContain("Prefix helpers with bx_.");
    expect(s2Requests[0]).toContain("2419");
    expect(s2Requests[0]).toContain("cellar_heather.yaml");
    expect(s2Requests[0]).toContain("Newer session constraint for v2 ordering check.");
    expect(s2Requests[0]).not.toContain("BRW-5629");

    const recentStat = s2Events.find(
      (event): event is Extract<ProbeSessionEvent, { type: "arm_stat" }> =>
        event.type === "arm_stat" && event.source === "recent_observations",
    );
    expect(recentStat).toBeDefined();
    const rendered = String(recentStat!.stats.rendered ?? "");
    // Under recent-sessions-v2, workspace entries appear ahead of newer session-scoped entries!
    const wsUserPos = rendered.indexOf("Prefix helpers with bx_.");
    const wsEnvPos = rendered.indexOf("2419");
    const newerSessPos = rendered.indexOf("Newer session constraint for v2 ordering check.");
    expect(wsUserPos).toBeGreaterThanOrEqual(0);
    expect(wsEnvPos).toBeGreaterThan(wsUserPos);
    expect(newerSessPos).toBeGreaterThan(wsEnvPos);

    // 3. Report header for holdout3.
    const holdout3 = variantsForSplit("holdout3");
    expect(holdout3.map((v) => v.id)).toEqual(["brewery", "library", "orchard"]);

    const emptySummary = summarizeCrossSession([], {
      arms: [XS_OFF_ARM, XS_CARRY_ARM, XS_CARRY3_ARM],
      modelId: "test/fake",
      keepRecentTokens: 4_000,
      budgets: ["unbounded"],
      variants: holdout3.map((v) => v.id),
      trialsPerCell: 2,
    });
    const md3Arms = renderCrossSessionMarkdown(emptySummary);
    expect(md3Arms).toContain("Primary evaluation metric (fixed pre-run)");
    expect(md3Arms).toContain("paired difference between `xs-carry3` and `xs-off` in strict retention over ALL discovery kinds on `holdout3`");
    expect(md3Arms).toContain("non-guessable discovery group (`d-flag`, `d-value`, `d-supersede`, `d-invariant`) reported as the secondary metric");
    expect(md3Arms).toContain("`xs-carry` (workspace-only)");
    expect(md3Arms).toContain("comparison between carry policies");
    expect(md3Arms).toContain("not part of the primary claim");

    // Also appears for 2-arm xs-off + xs-carry3 on holdout3.
    const md2Arms = renderCrossSessionMarkdown({
      ...emptySummary,
      arms: [XS_OFF_ARM, XS_CARRY3_ARM],
    });
    expect(md2Arms).toContain("Primary evaluation metric (fixed pre-run)");
    expect(md2Arms).toContain("`xs-carry3`");
    expect(md2Arms).toContain("`holdout3`");

    // Must NOT appear on non-holdout3 splits or without both xs-carry3 and xs-off.
    expect(renderCrossSessionMarkdown({ ...emptySummary, variants: ["payroll", "clinic", "freight"] })).not.toContain(
      "Primary evaluation metric (fixed pre-run)",
    );
    expect(renderCrossSessionMarkdown({ ...emptySummary, arms: [XS_OFF_ARM, XS_CARRY2_ARM] })).not.toContain(
      "Primary evaluation metric (fixed pre-run)",
    );
    expect(renderCrossSessionMarkdown({ ...emptySummary, arms: [XS_CARRY_ARM, XS_CARRY3_ARM] })).not.toContain(
      "Primary evaluation metric (fixed pre-run)",
    );
  }, 60_000);
});
