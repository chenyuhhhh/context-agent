import { mkdir, mkdtemp, open, readFile, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { createRecallOutputTool } from "../src/context-engine/compaction/output-recall.js";
import { gatherContext } from "../src/context-engine/gather.js";
import { ContextPacketBuilder, createContextCandidate } from "../src/context-engine/context-packet.js";
import { SessionArchiveIndex } from "../src/memory/archive-index.js";
import { WorkingNoteManager } from "../src/memory/working-notes.js";
import { MemoryStore } from "../src/memory/memory-store.js";
import { DEFAULT_FLUSH_CONFIG, processFlushResponse, shouldFlush } from "../src/memory/flush.js";
import { DEFAULT_CONSOLIDATION_CONFIG, MAX_CONSOLIDATION_INPUT_CHARS, MAX_CONSOLIDATION_OUTPUT_CHARS, buildConsolidationMessage, consolidateMemory, evaluateGates } from "../src/memory/consolidate.js";
import { ConsolidationLock } from "../src/memory/memory-lock.js";
import { TrustStore } from "../src/app-shell/trust.js";
import { MemoryRunnerCancelledError } from "../src/memory/memory-runner.js";
import { createFlushExtension, type FlushEvent } from "../src/memory/flush-extension.js";
import { MemoryConflictError, contentHash } from "../src/memory/memory-store.js";
import { redactSecrets } from "../src/memory/redaction.js";
import { createMemoryTools } from "../src/memory/memory-tools.js";
import { EMPTY_USAGE } from "../src/agent-runtime/results.js";
import { NodeSqliteStore } from "../src/memory/sqlite.js";

const directories: string[] = [];
afterEach(async () => Promise.all(directories.splice(0).map((item) => rm(item, { recursive: true, force: true }))));

async function temporary(): Promise<string> {
  const directory = await mkdtemp(path.join(os.tmpdir(), "context-agent-memory-"));
  directories.push(directory); return directory;
}

const sourceRef = { kind: "file" as const, source: "README.md" };

describe("Working Notes", () => {
  it("accepts drafts only through the orchestrator and archives them when the task settles", () => {
    const store = new NodeSqliteStore();
    const entries: Array<{ type: string; data: unknown }> = [];
    const session = { appendCustomEntry(type: string, data?: unknown) { entries.push({ type, data }); return `entry-${entries.length}`; } };
    const notes = new WorkingNoteManager(session, new SessionArchiveIndex(store));
    const input = { projectId: "p", sessionId: "s", taskId: "t", draft: { kind: "observation" as const, content: "The packet is rebuilt", sourceRefs: [sourceRef] } };
    expect(() => notes.accept({ ...input, actor: "research" })).toThrow(/Orchestrator/);
    const note = notes.accept({ ...input, actor: "orchestrator" });
    expect(entries[0].type).toContain("working-note");
    expect(notes.list("t")).toHaveLength(1);
    expect(notes.settle("t")).toEqual([note]);
    expect(notes.list("t")).toHaveLength(0);
    expect(store.listArchiveArtifacts("p")).toHaveLength(1);
    store.close();
  });

  it("migrates legacy packet_audits tables with extra NOT NULL columns while preserving rows", async () => {
    const dir = await temporary();
    const dbFile = path.join(dir, "legacy.db");
    const legacy = new DatabaseSync(dbFile);
    legacy.exec(`
      CREATE TABLE packet_audits (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        role TEXT NOT NULL,
        created_at TEXT NOT NULL,
        token_estimate INTEGER NOT NULL,
        token_budget INTEGER NOT NULL,
        selected_count INTEGER NOT NULL,
        excluded_count INTEGER NOT NULL,
        source_stats_json TEXT NOT NULL,
        score_breakdown_json TEXT NOT NULL
      ) STRICT;
      INSERT INTO packet_audits VALUES (
        'old-1', 'p1', 't1', 'orchestrator', '2026-01-01T00:00:00.000Z',
        100, 1000, 2, 0, '{"memory":1}', '{}'
      );
    `);
    legacy.close();

    const store = new NodeSqliteStore(dbFile);
    try {
      expect(() =>
        store.savePacketAudit({
          id: "new-2",
          projectId: "p1",
          taskId: "t2",
          role: "orchestrator",
          createdAt: "2026-12-26T00:00:00.000Z",
          tokenEstimate: 120,
          tokenBudget: 1000,
          selectedCount: 3,
          excludedCount: 0,
          sourceStats: { memory: 1 },
        }),
      ).not.toThrow();
    } finally {
      store.close();
    }

    const verify = new DatabaseSync(dbFile, { readOnly: true });
    try {
      const ids = verify.prepare("SELECT id FROM packet_audits ORDER BY id").all() as Array<{ id: string }>;
      expect(ids.map((row) => row.id)).toEqual(["new-2", "old-1"]);
    } finally {
      verify.close();
    }
  });
});

describe("Markdown-backed memory", () => {
  it("keeps scopes separate and treats untouched scaffold as empty", async () => {
    const root = await temporary();
    const store = new MemoryStore(root, "/p1");
    await store.ensureScaffold();
    expect(await store.readCurated("workspace")).toBe("");
    expect(await store.readCurated("global")).toBe("");

    await store.appendMemory("workspace", "## Build\n- packets use SQLite retrieval");
    await store.appendMemory("global", "## Preferences\n- prefer concise summaries");
    expect(await store.readCurated("workspace")).toContain("SQLite retrieval");
    expect(await store.readCurated("global")).toContain("concise summaries");

    const other = new MemoryStore(root, "/p2");
    await other.ensureScaffold();
    expect(await other.readCurated("workspace")).toBe("");
    expect(await other.readCurated("global")).toContain("concise summaries");
  });

  it("rejects flush output that is unusable and stores what is not", () => {
    expect(processFlushResponse("NO_REPLY", DEFAULT_FLUSH_CONFIG).status).toBe("nothing-to-store");
    expect(processFlushResponse("   ", DEFAULT_FLUSH_CONFIG).status).toBe("nothing-to-store");
    expect(processFlushResponse("just prose, no headers", DEFAULT_FLUSH_CONFIG).status).toBe("rejected");
    const accepted = processFlushResponse("## Decisions\n- chose FTS5", DEFAULT_FLUSH_CONFIG);
    expect(accepted).toMatchObject({ status: "accepted", truncated: false });

    const long = `## Decisions\n${"x".repeat(DEFAULT_FLUSH_CONFIG.maxFlushWriteChars)}`;
    const truncated = processFlushResponse(long, DEFAULT_FLUSH_CONFIG);
    expect(truncated).toMatchObject({ status: "accepted", truncated: true });
    if (truncated.status === "accepted") {
      expect([...truncated.content]).toHaveLength(DEFAULT_FLUSH_CONFIG.maxFlushWriteChars);
    }
  });

  it("defaults compactionTimeoutMs to 30_000ms to bound sequential flush + ledger compaction latency", () => {
    expect(DEFAULT_FLUSH_CONFIG.compactionTimeoutMs).toBe(30_000);
  });

  it("flushes early once context nears Pi's compaction threshold", () => {
    const base = { contextWindow: 100_000, reserveTokens: 16_000, config: DEFAULT_FLUSH_CONFIG };
    // Pi compacts above 84_000; flush should start 4_000 earlier.
    expect(shouldFlush({ ...base, contextTokens: 79_000 })).toBe(false);
    expect(shouldFlush({ ...base, contextTokens: 80_000 })).toBe(true);
    expect(shouldFlush({ ...base, contextTokens: 90_000 })).toBe(true);
    expect(shouldFlush({ ...base, contextTokens: 90_000, config: { ...DEFAULT_FLUSH_CONFIG, enabled: false } })).toBe(false);
  });

  it("consolidates session notes into curated memory and removes only what it read", async () => {
    const root = await temporary();
    const store = new MemoryStore(root, "/project");
    await store.ensureScaffold();
    const old = Date.now() - 3_600_000;
    for (const index of [1, 2, 3, 4, 5]) {
      const stem = await store.writeSessionNote(`session-${index}`, `## Technical context\n- note ${index}`);
      await utimes(path.join(store.sessionsDir, `${stem}.md`), new Date(old), new Date(old));
    }

    const seen: string[] = [];
    const outcome = await consolidateMemory({
      store,
      complete: async (_system, user) => { seen.push(user); return "## Technical context\n- consolidated"; },
    });
    expect(outcome.status).toBe("completed");
    expect(await store.readCurated("workspace")).toContain("consolidated");
    expect(await store.listSessionNotes()).toHaveLength(0);
    expect(seen[0]).toContain("note 1");
  });

  it("skips consolidation until the session and time gates pass", async () => {
    const root = await temporary();
    const store = new MemoryStore(root, "/project");
    await store.ensureScaffold();
    const old = Date.now() - 3_600_000;
    for (const index of [1, 2]) {
      const stem = await store.writeSessionNote(`session-${index}`, `## Notes\n- ${index}`);
      await utimes(path.join(store.sessionsDir, `${stem}.md`), new Date(old), new Date(old));
    }
    const tooFew = await consolidateMemory({ store, complete: async () => "## X\n- y" });
    expect(tooFew).toMatchObject({ status: "skipped" });

    const notes = await store.listSessionNotes();
    expect(evaluateGates({ config: DEFAULT_CONSOLIDATION_CONFIG, notes, lastRunMs: Date.now() }).proceed).toBe(false);
  });

  it("leaves memory untouched when consolidation finds nothing worth keeping", async () => {
    const root = await temporary();
    const store = new MemoryStore(root, "/project");
    await store.ensureScaffold();
    await store.appendMemory("workspace", "## Existing\n- keep me");
    const old = Date.now() - 3_600_000;
    for (const index of [1, 2, 3, 4, 5]) {
      const stem = await store.writeSessionNote(`session-${index}`, `## Notes\n- ${index}`);
      await utimes(path.join(store.sessionsDir, `${stem}.md`), new Date(old), new Date(old));
    }
    const outcome = await consolidateMemory({ store, complete: async () => "NO_REPLY" });
    expect(outcome.status).toBe("nothing-to-consolidate");
    expect(await store.readCurated("workspace")).toContain("keep me");
    // The declined region is consumed, so it is not resubmitted, but the files stay on disk and
    // anything appended later becomes pending again.
    expect(await store.listSessionNotes()).toHaveLength(0);
    expect(await store.readSessionNote("session-1")).toContain("Notes");
  });
});

describe("Flush extension", () => {
  interface Handlers { [key: string]: (event: unknown, ctx?: unknown) => unknown }

  function fakePi(handlers: Handlers) {
    return { on: (event: string, handler: (e: unknown, c?: unknown) => unknown) => { handlers[event] = handler; } };
  }

  const message = (text: string) => ({ role: "assistant", content: [{ type: "text", text }], timestamp: 0 });

  it("flushes the messages compaction is about to discard", async () => {
    const root = await temporary();
    const store = new MemoryStore(root, "/project");
    await store.ensureScaffold();
    const seen: string[] = [];
    const runner = { complete: async (_system: string, user: string) => { seen.push(user); return { text: "## Decisions\n- picked FTS5", usage: EMPTY_USAGE }; } };

    const handlers: Handlers = {};
    createFlushExtension({ store, runner: runner as never, sessionId: "s1" })(fakePi(handlers) as never);

    handlers.input?.({ text: "do the thing" });
    await handlers.session_before_compact?.({
      preparation: { messagesToSummarize: [message("discarded work")], turnPrefixMessages: [] },
      signal: undefined,
    });

    expect(seen[0]).toContain("discarded work");
    expect(seen[0]).toContain("<conversation>");
    const notes = await store.listSessionNotes();
    expect(notes).toHaveLength(1);
    expect(notes[0].content).toContain("picked FTS5");
  });

  it("does not call the model when nothing happened since the last flush", async () => {
    const root = await temporary();
    const store = new MemoryStore(root, "/project");
    await store.ensureScaffold();
    let calls = 0;
    const runner = { complete: async () => { calls += 1; return { text: "## Notes\n- something", usage: EMPTY_USAGE }; } };

    const handlers: Handlers = {};
    createFlushExtension({ store, runner: runner as never, sessionId: "s1" })(fakePi(handlers) as never);

    // Empty compaction span produces zero calls.
    await handlers.session_before_compact?.({
      preparation: { messagesToSummarize: [], turnPrefixMessages: [] }, signal: undefined,
    });
    expect(calls).toBe(0);

    const compact = () => handlers.session_before_compact?.({
      preparation: { messagesToSummarize: [message("work")], turnPrefixMessages: [] }, signal: undefined,
    });

    // Unflushed history in messagesToSummarize (e.g. resumed session) is flushed once...
    await compact();
    expect(calls).toBe(1);

    // ...and repeating compaction with the same already-flushed messages does not re-call the model.
    await compact();
    expect(calls).toBe(1);
  });

  it("does not retry or restore a flush that crossed forget", async () => {
    const root = await temporary();
    const store = new MemoryStore(root, "/project");
    await store.ensureScaffold();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let calls = 0;
    const runner = { complete: async () => {
      calls += 1;
      await gate;
      return { text: "## Old\n- must stay forgotten", usage: EMPTY_USAGE };
    } };
    const handlers: Handlers = {};
    createFlushExtension({ store, runner: runner as never, sessionId: "s1" })(fakePi(handlers) as never);
    handlers.input?.({ text: "old conversation" });
    const compact = () => handlers.session_before_compact?.({
      preparation: { messagesToSummarize: [message("old conversation")], turnPrefixMessages: [] }, signal: undefined,
    });

    const inFlight = compact();
    await new Promise((resolve) => setImmediate(resolve));
    await store.forget("workspace");
    release();
    await inFlight;

    expect(await store.listSessionNotes()).toHaveLength(0);
    await compact();
    expect(calls).toBe(1);
  });

  it("stores nothing when the model declines to persist", async () => {
    const root = await temporary();
    const store = new MemoryStore(root, "/project");
    await store.ensureScaffold();
    const runner = { complete: async () => ({ text: "NO_REPLY", usage: EMPTY_USAGE }) };

    const handlers: Handlers = {};
    const events: string[] = [];
    createFlushExtension({ store, runner: runner as never, sessionId: "s1", onFlush: (e) => events.push(e.status) })(fakePi(handlers) as never);

    handlers.input?.({ text: "go" });
    await handlers.session_before_compact?.({
      preparation: { messagesToSummarize: [message("routine work")], turnPrefixMessages: [] }, signal: undefined,
    });

    expect(events).toEqual(["nothing-to-store"]);
    expect(await store.listSessionNotes()).toHaveLength(0);
  });
});

describe("Concurrency and durability", () => {
  it("detects a concurrent edit instead of overwriting it", async () => {
    const root = await temporary();
    const store = new MemoryStore(root, "/project");
    await store.ensureScaffold();
    await store.writeMemory("workspace", "## A\n- original");

    const baseHash = await store.memoryHash("workspace");
    // Someone edits the file while a consolidation is in flight.
    await store.writeMemory("workspace", "## A\n- edited by the user");

    await expect(store.writeMemory("workspace", "## A\n- from the model", baseHash))
      .rejects.toBeInstanceOf(MemoryConflictError);
    expect(await store.readCurated("workspace")).toContain("edited by the user");
  });

  it("keeps a user edit made while consolidation is running", async () => {
    const root = await temporary();
    const store = new MemoryStore(root, "/project");
    await store.ensureScaffold();
    await store.writeMemory("workspace", "## Existing\n- keep me");
    const old = Date.now() - 3_600_000;
    for (const index of [1, 2, 3, 4, 5]) {
      const stem = await store.writeSessionNote(`session-${index}`, `## Notes\n- ${index}`);
      await utimes(path.join(store.sessionsDir, `${stem}.md`), new Date(old), new Date(old));
    }

    const outcome = await consolidateMemory({
      store,
      complete: async () => {
        await store.appendMemory("workspace", "## Existing\n- edited mid-flight");
        return "## Consolidated\n- model output";
      },
    });

    // The edit goes to the append log, which consolidation never replaces, so both survive.
    expect(outcome.status).toBe("completed");
    const curated = await store.readCurated("workspace");
    expect(curated).toContain("edited mid-flight");
    expect(curated).toContain("model output");
  });

  it("does not re-pay for notes the model already declined", async () => {
    const root = await temporary();
    const store = new MemoryStore(root, "/project");
    await store.ensureScaffold();
    const old = Date.now() - 3_600_000;
    for (const index of [1, 2, 3, 4, 5]) {
      const stem = await store.writeSessionNote(`session-${index}`, `## Notes\n- ${index}`);
      await utimes(path.join(store.sessionsDir, `${stem}.md`), new Date(old), new Date(old));
    }

    let calls = 0;
    const run = () => consolidateMemory({
      store,
      config: { enabled: true, minHoursSinceLast: 0, minSessionsSinceLast: 5 },
      complete: async () => { calls += 1; return "NO_REPLY"; },
    });

    expect((await run()).status).toBe("nothing-to-consolidate");
    expect(calls).toBe(1);
    expect((await run()).status).toBe("skipped");
    expect(calls).toBe(1);
  });
});

describe("Secret redaction", () => {
  it("removes common credential shapes", () => {
    const cases: Array<[string, string]> = [
      ["openai_key", "use sk-abcdefghijklmnopqrstuvwx for the call"],
      ["github_token", "token ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ012345"],
      ["aws_access_key", "AKIAIOSFODNN7EXAMPLE is the key"],
      ["jwt", "bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U"],
      ["secret_assignment", "OPENAI_API_KEY=super-secret-value"],
      ["url_credentials", "postgres://admin:hunter2@db.example.com/app"],
      ["private_key", "-----BEGIN RSA PRIVATE KEY-----\nMIIBOgIBAAJBAK\n-----END RSA PRIVATE KEY-----"],
    ];
    for (const [rule, input] of cases) {
      const result = redactSecrets(input);
      expect(result.matched).toContain(rule);
      expect(result.content).toContain("[redacted]");
    }
    expect(redactSecrets("postgres://admin:hunter2@db.example.com/app").content).not.toContain("hunter2");
    expect(redactSecrets("OPENAI_API_KEY=super-secret-value").content).not.toContain("super-secret-value");
  });

  it("leaves ordinary technical prose untouched", () => {
    const text = "Run npm run verify; the qemu tests fail under WSL2 because KVM is unavailable.";
    expect(redactSecrets(text)).toEqual({ content: text, matched: [] });
  });

  it("M3: does not false-positive on token-count/tokenizer config while catching real secret assignments", () => {
    for (const benign of [
      "keepRecentTokens: 20000",
      "max_tokens=4096",
      "tokenizer: unicode61",
      "compaction settings: keepRecentTokens: 20000, max_tokens=4096, tokenizer: unicode61",
    ]) {
      expect(redactSecrets(benign), benign).toEqual({ content: benign, matched: [] });
    }

    for (const secret of [
      "token=abc123secretvalue",
      "auth_token: \"my-real-token-99\"",
      "accessToken='tok_live_xyz'",
      "SECRET_TOKEN=leaked-value",
      "OPENAI_API_KEY=super-secret-value",
      "api_key: \"key_12345\"",
      "password: \"hunter2\"",
      "db_passwd=s3cr3t!",
      "private_key=abc123",
      "credential=my-cred-val",
    ]) {
      const res = redactSecrets(secret);
      expect(res.matched, secret).toContain("secret_assignment");
      expect(res.content, secret).toContain("[redacted]");
    }
  });

  it("keeps secrets out of stored memory even when the model echoes one", async () => {
    const root = await temporary();
    const store = new MemoryStore(root, "/project");
    await store.ensureScaffold();
    const seen: string[] = [];
    const runner = {
      complete: async (_system: string, user: string) => {
        seen.push(user);
        return { text: "## Technical context\n- The key is sk-abcdefghijklmnopqrstuvwx", usage: EMPTY_USAGE };
      },
    };

    const handlers: Record<string, (event: unknown, ctx?: unknown) => unknown> = {};
    const events: FlushEvent[] = [];
    createFlushExtension({ store, runner: runner as never, sessionId: "s1", onFlush: (e) => events.push(e) })(
      { on: (event: string, handler: (e: unknown, c?: unknown) => unknown) => { handlers[event] = handler; } } as never,
    );

    handlers.input?.({ text: "here is my key sk-abcdefghijklmnopqrstuvwx" });
    await handlers.session_before_compact?.({
      preparation: {
        messagesToSummarize: [{ role: "user", content: "key sk-abcdefghijklmnopqrstuvwx", timestamp: 0 }],
        turnPrefixMessages: [],
      },
      signal: undefined,
    });

    expect(seen[0]).not.toContain("sk-abcdefghijklmnopqrstuvwx");
    const notes = await store.listSessionNotes();
    expect(notes[0]?.content ?? "").not.toContain("sk-abcdefghijklmnopqrstuvwx");
    expect(events[0]?.redacted).toContain("openai_key");
  });
});

describe("Flush lifecycle", () => {
  interface Handlers { [key: string]: (event: unknown, ctx?: unknown) => unknown }
  const fakePi = (handlers: Handlers) =>
    ({ on: (event: string, handler: (e: unknown, c?: unknown) => unknown) => { handlers[event] = handler; } }) as never;
  const assistant = (text: string) => ({ role: "assistant", content: [{ type: "text", text }], timestamp: 0 });

  it("does not discard messages that arrive while a flush is running", async () => {
    const root = await temporary();
    const store = new MemoryStore(root, "/project");
    await store.ensureScaffold();

    // Resolves once the first flush has actually reached the model, so the test never races it.
    let firstCallStarted: () => void;
    const reachedModel = new Promise<void>((resolve) => { firstCallStarted = resolve; });
    let release: (() => void) | undefined;
    const seen: string[] = [];
    const runner = {
      complete: async (_system: string, user: string) => {
        seen.push(user);
        if (seen.length === 1) {
          firstCallStarted();
          await new Promise<void>((resolve) => { release = resolve; });
        }
        return { text: `## Notes\n- flush ${seen.length}`, usage: EMPTY_USAGE };
      },
    };

    const handlers: Handlers = {};
    const pending: Array<Promise<unknown>> = [];
    createFlushExtension({
      store, runner: runner as never, sessionId: "s1",
      track: (promise) => { pending.push(promise); return promise; },
    })(fakePi(handlers));

    handlers.input?.({ text: "first request" });
    const first = handlers.session_before_compact?.({
      preparation: { messagesToSummarize: [assistant("first work")], turnPrefixMessages: [] }, signal: undefined,
    }) as Promise<unknown>;

    // A new turn lands while the first flush is still awaiting the model, then the session exits.
    await reachedModel;
    handlers.turn_end?.({ message: assistant("second work, must not be lost"), toolResults: [] });
    handlers.session_shutdown?.({});

    // The shutdown flush must queue behind the running one rather than being dropped.
    release?.();
    await Promise.all([first, ...pending]);

    expect(seen).toHaveLength(2);
    expect(seen[1]).toContain("must not be lost");
  });

  it("recovers what it already flushed after a restart", async () => {
    const root = await temporary();
    const store = new MemoryStore(root, "/project");
    await store.ensureScaffold();
    // A previous process already flushed this session.
    await store.writeSessionNote("s1", "## Technical context\n- The collector listens on port 4317");

    const prompts: string[] = [];
    const runner = {
      complete: async (system: string) => { prompts.push(system); return { text: "## Notes\n- something new", usage: EMPTY_USAGE }; },
    };

    const handlers: Handlers = {};
    createFlushExtension({ store, runner: runner as never, sessionId: "s1" })(fakePi(handlers));

    handlers.input?.({ text: "continue" });
    await handlers.session_before_compact?.({
      preparation: { messagesToSummarize: [assistant("more work")], turnPrefixMessages: [] }, signal: undefined,
    });

    // The delta prompt must carry the earlier note so the model does not re-extract it.
    expect(prompts[0]).toContain("incremental update");
    expect(prompts[0]).toContain("port 4317");
  });

  it("flushes on shutdown when the session never reached compaction", async () => {
    const root = await temporary();
    const store = new MemoryStore(root, "/project");
    await store.ensureScaffold();
    const triggers: string[] = [];
    const runner = { complete: async () => ({ text: "## Notes\n- captured at exit", usage: EMPTY_USAGE }) };

    const handlers: Handlers = {};
    const pending: Array<Promise<unknown>> = [];
    createFlushExtension({
      store, runner: runner as never, sessionId: "s1",
      onFlush: (event) => triggers.push(event.trigger),
      track: (promise) => { pending.push(promise); return promise; },
    })(fakePi(handlers));

    handlers.input?.({ text: "do something" });
    handlers.turn_end?.({ message: assistant("did something"), toolResults: [] });
    handlers.session_shutdown?.({});
    await Promise.all(pending);

    expect(triggers).toEqual(["shutdown"]);
    expect((await store.listSessionNotes())[0]?.content).toContain("captured at exit");
  });

  it("flushes early once context approaches the compaction threshold", async () => {
    const root = await temporary();
    const store = new MemoryStore(root, "/project");
    await store.ensureScaffold();
    const triggers: string[] = [];
    const runner = { complete: async () => ({ text: "## Notes\n- early", usage: EMPTY_USAGE }) };

    const handlers: Handlers = {};
    const pending: Array<Promise<unknown>> = [];
    createFlushExtension({
      store, runner: runner as never, sessionId: "s1", reserveTokens: 16_000,
      onFlush: (event) => triggers.push(event.trigger),
      track: (promise) => { pending.push(promise); return promise; },
    })(fakePi(handlers));

    handlers.input?.({ text: "work" });
    const ctx = { getContextUsage: () => ({ tokens: 81_000, contextWindow: 100_000, percent: 81 }) };
    handlers.turn_end?.({ message: assistant("more work"), toolResults: [] }, ctx);
    await Promise.all(pending);

    expect(triggers).toEqual(["threshold"]);
  });

  it("treats a timed-out flush as a failure rather than storing partial output", async () => {
    const root = await temporary();
    const store = new MemoryStore(root, "/project");
    await store.ensureScaffold();
    const statuses: string[] = [];
    const runner = { complete: async () => { throw new Error("Memory model call timed out after 30000ms"); } };

    const handlers: Handlers = {};
    createFlushExtension({ store, runner: runner as never, sessionId: "s1", onFlush: (e) => statuses.push(e.status) })(
      fakePi(handlers),
    );

    handlers.input?.({ text: "work" });
    await handlers.session_before_compact?.({
      preparation: { messagesToSummarize: [assistant("work")], turnPrefixMessages: [] }, signal: undefined,
    });

    expect(statuses[0]).toContain("failed:");
    expect(await store.listSessionNotes()).toHaveLength(0);
  });
});

describe("Cross-session recall", () => {
  interface Handlers { [key: string]: (event: unknown, ctx?: unknown) => unknown }
  const fakePi = (handlers: Handlers) =>
    ({ on: (event: string, handler: (e: unknown, c?: unknown) => unknown) => { handlers[event] = handler; } }) as never;
  const assistant = (text: string) => ({ role: "assistant", content: [{ type: "text", text }], timestamp: 0 });

  /** Drives the real chain: session 1 flush -> consolidation -> session 2 Context Packet. */
  async function recallAcrossSessions(projectId: string, root: string, query: string) {
    const store = new MemoryStore(root, projectId);
    await store.ensureScaffold();

    const handlers: Handlers = {};
    const pending: Array<Promise<unknown>> = [];
    createFlushExtension({
      store,
      runner: { complete: async () => ({ text: "## Technical context\n- The collector listens on port 4317", usage: EMPTY_USAGE }) } as never,
      sessionId: "session-1",
      track: (promise) => { pending.push(promise); return promise; },
    })(fakePi(handlers));

    handlers.input?.({ text: "which port?" });
    handlers.turn_end?.({ message: assistant("checked the config"), toolResults: [] });
    handlers.session_shutdown?.({});
    await Promise.all(pending);

    // Age the note past the recency guard, then consolidate it into curated memory.
    const old = Date.now() - 3_600_000;
    for (const note of await store.listSessionNotes()) {
      await utimes(path.join(store.sessionsDir, `${note.stem}.md`), new Date(old), new Date(old));
    }
    await consolidateMemory({
      store,
      config: { enabled: true, minHoursSinceLast: 0, minSessionsSinceLast: 1 },
      complete: async (_system, user) => `## Collector\n${user.includes("4317") ? "- Listens on port 4317" : "- unknown"}`,
    });

    // Session 2: build a packet the way the extension does.
    const sqlite = new NodeSqliteStore();
    try {
      const candidates = [
        createContextCandidate({ id: "task:user", sourceType: "current-user", sourceLocation: "current user request",
          content: query, projectId, taskId: "task-1", section: "Task" }),
      ];
      const document = await store.readCuratedDocument("workspace");
      if (document) {
        candidates.push(createContextCandidate({
          id: "memory:workspace", sourceType: "memory", sourceLocation: store.memoryFile("workspace"),
          content: document.content, projectId, section: "Curated Memory", collectedAt: document.modifiedAt,
        }));
      }
      const packet = new ContextPacketBuilder().build({
        projectId, taskId: "task-1", role: "orchestrator", candidates,
        budget: { contextWindow: 128_000 },
      });
      return packet.rendered;
    } finally {
      sqlite.close();
    }
  }

  it("carries a fact flushed in one session into the next session's packet", async () => {
    const root = await temporary();
    const rendered = await recallAcrossSessions("/project-a", root, "which port does the collector use?");
    expect(rendered).toContain("port 4317");
    expect(rendered).toContain("## Curated Memory");
    // Memory is attributed data and must never gain instruction authority.
    expect(rendered).toMatch(/id="memory:workspace"[^>]*instruction-authority="false"/);
    // The packet must say memory is unverified, not leave the reader to infer it.
    expect(rendered).toContain("not verification of the current project state");
    expect(rendered).toContain("Prefer current code");
  });

  it("does not leak memory into a different project", async () => {
    const root = await temporary();
    await recallAcrossSessions("/project-a", root, "which port?");
    const other = new MemoryStore(root, "/project-b");
    await other.ensureScaffold();
    expect(await other.readCurated("workspace")).toBe("");
  });
});

describe("Consolidation safety", () => {
  async function agedNotes(store: MemoryStore, notes: Array<[string, string]>) {
    const old = Date.now() - 3_600_000;
    for (const [session, content] of notes) {
      const stem = await store.writeSessionNote(session, content);
      await utimes(path.join(store.sessionsDir, `${stem}.md`), new Date(old), new Date(old));
    }
  }

  it("keeps secrets out of the consolidation model call and out of storage", async () => {
    const root = await temporary();
    const store = new MemoryStore(root, "/project");
    await store.ensureScaffold();
    // A hand-edited memory document and an older note, both carrying credentials.
    await store.writeMemory("workspace", "## Deploy\n- token ghp_AAAABBBBCCCCDDDDEEEEFFFFGGGGHHHH");
    await agedNotes(store, [["s1", "## Config\n- DATABASE_PASSWORD=hunter2"]]);

    const seen: string[] = [];
    const outcome = await consolidateMemory({
      store,
      config: { enabled: true, minHoursSinceLast: 0, minSessionsSinceLast: 1 },
      complete: async (_system, user) => {
        seen.push(user);
        // The model reconstructs a credential of its own.
        return "## Deploy\n- the key is sk-abcdefghijklmnopqrstuvwx";
      },
    });

    expect(outcome.status).toBe("completed");
    expect(seen[0]).not.toContain("ghp_AAAABBBBCCCCDDDDEEEEFFFFGGGGHHHH");
    expect(seen[0]).not.toContain("hunter2");
    const stored = await store.readCurated("workspace");
    expect(stored).not.toContain("sk-abcdefghijklmnopqrstuvwx");
    expect(stored).toContain("[redacted]");
  });

  it("preserves the unread tail of an oversized session note", async () => {
    const root = await temporary();
    const store = new MemoryStore(root, "/project");
    await store.ensureScaffold();
    // Larger than MAX_CONSOLIDATION_INPUT_CHARS so the note cannot be sent whole.
    const head = `## Early\n${"a".repeat(40_000)}`;
    const tail = `## Late\n- the distinctive trailing fact`;
    await agedNotes(store, [["s1", `${head}\n\n${tail}`]]);

    let received = "";
    const outcome = await consolidateMemory({
      store,
      config: { enabled: true, minHoursSinceLast: 0, minSessionsSinceLast: 1 },
      complete: async (_system, user) => { received = user; return "## Merged\n- from the head"; },
    });

    expect(outcome.status).toBe("completed");
    // The model never saw the tail, so it must still be on disk.
    expect(received).not.toContain("distinctive trailing fact");
    const remaining = await store.listSessionNotes();
    expect(remaining).toHaveLength(1);
    expect(remaining[0].content).toContain("distinctive trailing fact");
  });

  it("reconsiders a declined note once new content is appended", async () => {
    const root = await temporary();
    const store = new MemoryStore(root, "/project");
    await store.ensureScaffold();
    await agedNotes(store, [["s1", "## Notes\n- routine"]]);

    const declined = await consolidateMemory({
      store,
      config: { enabled: true, minHoursSinceLast: 0, minSessionsSinceLast: 1 },
      complete: async () => "NO_REPLY",
    });
    expect(declined.status).toBe("nothing-to-consolidate");

    // Same session, new knowledge appended to the same note file.
    await store.writeSessionNote("s1", "## Notes\n- a genuinely new decision");
    const stem = store.sessionStem("s1");
    const old = Date.now() - 3_600_000;
    await utimes(path.join(store.sessionsDir, `${stem}.md`), new Date(old), new Date(old));

    let sawNew = false;
    const second = await consolidateMemory({
      store,
      config: { enabled: true, minHoursSinceLast: 0, minSessionsSinceLast: 1 },
      complete: async (_system, user) => { sawNew = user.includes("genuinely new decision"); return "## Merged\n- kept"; },
    });

    expect(second.status).toBe("completed");
    expect(sawNew).toBe(true);
  });

  it("reports usage for consolidation rather than dropping it", async () => {
    const root = await temporary();
    const store = new MemoryStore(root, "/project");
    await store.ensureScaffold();
    await agedNotes(store, [["s1", "## Notes\n- something"]]);

    const outcome = await consolidateMemory({
      store,
      config: { enabled: true, minHoursSinceLast: 0, minSessionsSinceLast: 1 },
      complete: async () => ({ text: "## Merged\n- kept", usage: { ...EMPTY_USAGE, modelCalls: 1, cost: 0.002 } }),
    });

    expect(outcome).toMatchObject({ status: "completed", usage: { modelCalls: 1, cost: 0.002 } });
  });
});

describe("Cross-process safety", () => {
  it("serializes concurrent appends from independent stores", async () => {
    const root = await temporary();
    const first = new MemoryStore(root, "/project");
    await first.ensureScaffold();
    // Separate instances stand in for separate processes sharing one memory directory.
    const writers = Array.from({ length: 6 }, () => new MemoryStore(root, "/project"));

    await Promise.all(writers.map((store, index) => store.appendMemory("workspace", `## W${index}\n- entry ${index}`)));

    // No append may be lost to a read-modify-write race.
    const content = await first.readCurated("workspace");
    for (let index = 0; index < writers.length; index += 1) {
      expect(content).toContain(`entry ${index}`);
    }
  });

  it("keeps every concurrent append to a session note", async () => {
    const root = await temporary();
    const store = new MemoryStore(root, "/project");
    await store.ensureScaffold();

    // Notes are appended to, not rewritten, so simultaneous writers cannot overwrite each other.
    await Promise.all(Array.from({ length: 8 }, (_, index) =>
      store.writeSessionNote("s1", `## Notes\n- entry ${index}`)));

    const notes = await store.listSessionNotes();
    expect(notes).toHaveLength(1);
    for (let index = 0; index < 8; index += 1) {
      expect(notes[0].content).toContain(`entry ${index}`);
    }
  });

  it("keeps a session note's identity stable across a date change", async () => {
    const root = await temporary();
    const store = new MemoryStore(root, "/project");
    await store.ensureScaffold();
    await store.writeSessionNote("session-abc", "## Technical context\n- port 4317");

    // A resumed session must find its own note regardless of the current date.
    expect(await store.readSessionNote("session-abc")).toContain("port 4317");
    expect(store.sessionStem("session-abc")).not.toMatch(/^\d{4}-\d{2}-\d{2}/);
    expect(await store.listSessionNotes()).toHaveLength(1);
  });

  it("refuses to store a credential through the remember tool", async () => {
    const root = await temporary();
    const store = new MemoryStore(root, "/project");
    await store.ensureScaffold();
    const tools = createMemoryTools({ store, projectId: "/project", sessionId: "s1" });
    const remember = tools.find((tool) => tool.name === "remember")!;

    await expect(remember.execute("call", { content: "the deploy key is ghp_AAAABBBBCCCCDDDDEEEEFFFFGGGGHHHH", scope: "workspace" }, undefined, undefined, {} as never))
      .rejects.toThrow(/Refusing to store credentials/);
    expect(await store.readCurated("workspace")).toBe("");

    await remember.execute("call", { content: "deploys need a token from the vault", scope: "workspace" }, undefined, undefined, {} as never);
    expect(await store.readCurated("workspace")).toContain("from the vault");
  });
});

describe("Consolidation commit safety", () => {
  async function agedNote(store: MemoryStore, session: string, content: string): Promise<string> {
    const stem = await store.writeSessionNote(session, content);
    const old = Date.now() - 3_600_000;
    await utimes(path.join(store.sessionsDir, `${stem}.md`), new Date(old), new Date(old));
    return stem;
  }

  const oneNote = { enabled: true, minHoursSinceLast: 0, minSessionsSinceLast: 1 };

  it("consumes only what the model read when a note is appended to mid-run", async () => {
    const root = await temporary();
    const store = new MemoryStore(root, "/project");
    await store.ensureScaffold();
    await agedNote(store, "s1", "## Notes\n- original fact");

    const outcome = await consolidateMemory({
      store,
      config: oneNote,
      complete: async () => {
        // The session continues while consolidation is waiting on the model.
        await store.writeSessionNote("s1", "## Notes\n- appended mid-flight");
        return "## Merged\n- merged";
      },
    });

    // The prefix the model read is unchanged, so the merge stands and the late append stays pending.
    expect(outcome.status).toBe("completed");
    const notes = await store.listSessionNotes();
    expect(notes).toHaveLength(1);
    expect(notes[0].content).toContain("appended mid-flight");
    expect(notes[0].content).not.toContain("original fact");
  });

  it("leaves a partial note's unread tail and later appends pending", async () => {
    const root = await temporary();
    const store = new MemoryStore(root, "/project");
    await store.ensureScaffold();
    await agedNote(store, "s1", `## Early\n${"a".repeat(40_000)}\n\n## Late\n- trailing fact`);

    const outcome = await consolidateMemory({
      store,
      config: oneNote,
      complete: async () => {
        await store.writeSessionNote("s1", "## Notes\n- appended mid-flight");
        return "## Merged\n- merged";
      },
    });

    // Nothing is rewritten: the unread tail and the late append are both still pending.
    expect(outcome.status).toBe("completed");
    const notes = await store.listSessionNotes();
    expect(notes[0].content).toContain("appended mid-flight");
    expect(notes[0].content).toContain("trailing fact");
  });

  it("records progress when a partial note is declined", async () => {
    const root = await temporary();
    const store = new MemoryStore(root, "/project");
    await store.ensureScaffold();
    await agedNote(store, "s1", `## Early\n${"a".repeat(40_000)}\n\n## Late\n- trailing fact`);

    const outcome = await consolidateMemory({ store, config: oneNote, complete: async () => "NO_REPLY" });
    expect(outcome.status).toBe("nothing-to-consolidate");

    // The head was read and paid for, so the note must now hold only what is left.
    const notes = await store.listSessionNotes();
    expect(notes).toHaveLength(1);
    expect(notes[0].content).toContain("trailing fact");
    expect(notes[0].content.length).toBeLessThan(40_000);
  });

  it("refuses a consolidation response that is not a structured document", async () => {
    const root = await temporary();
    const store = new MemoryStore(root, "/project");
    await store.ensureScaffold();
    await store.writeMemory("workspace", "## Existing\n- keep me");
    await agedNote(store, "s1", "## Notes\n- something");

    const outcome = await consolidateMemory({
      store, config: oneNote,
      complete: async () => "I'm sorry, I cannot help with that request.",
    });

    expect(outcome).toMatchObject({ status: "failed" });
    expect(await store.readCurated("workspace")).toContain("keep me");
    expect(await store.listSessionNotes()).toHaveLength(1);
  });

  it("keeps the assembled message within the input budget", () => {
    const cases: Array<[string, number]> = [
      ["y".repeat(20_000), 40_000],
      ["", 100_000],
      ["y".repeat(31_000), 5_000],
      ["émoji 🧠 ".repeat(2_000), 50_000],
    ];
    for (const [existing, body] of cases) {
      const message = buildConsolidationMessage(
        [{ stem: "s".repeat(24), content: "x".repeat(body), mtimeMs: 0, hash: "h", consumedThrough: 0 }],
        existing,
      );
      expect(message?.content.length ?? 0).toBeLessThanOrEqual(MAX_CONSOLIDATION_INPUT_CHARS);
    }

    // Many notes, none individually oversized.
    const many = Array.from({ length: 40 }, (_, index) => ({
      stem: `note-${index}`, content: "z".repeat(2_000), mtimeMs: index, hash: `h${index}`, consumedThrough: 0,
    }));
    expect(buildConsolidationMessage(many, "w".repeat(5_000))!.content.length)
      .toBeLessThanOrEqual(MAX_CONSOLIDATION_INPUT_CHARS);
  });
});

describe("Consolidation lock", () => {
  it("keeps a second process from starting the same consolidation", async () => {
    const root = await temporary();
    const lock = new ConsolidationLock(path.join(root, ".consolidation-lock"));

    const held = await lock.acquire();
    expect(held).toBeDefined();
    // A live holder's fresh lock stops another caller from paying for the same model call.
    expect(await new ConsolidationLock(lock.file).acquire()).toBeUndefined();
  });

  it("takes over a lock left by a process that is gone", async () => {
    const root = await temporary();
    const file = path.join(root, ".consolidation-lock");
    await writeFile(file, "999999");
    expect(await new ConsolidationLock(file).acquire()).toBeDefined();
  });

  it("takes over a lock that has gone stale even if its owner still runs", async () => {
    const root = await temporary();
    const file = path.join(root, ".consolidation-lock");
    await writeFile(file, `${process.pid}`);
    const old = new Date(Date.now() - 60_000);
    await utimes(file, old, old);
    // Consolidation is idempotent, so an abandoned run must not block the next one forever.
    expect(await new ConsolidationLock(file).acquire({ staleMs: 1_000 })).toBeDefined();
  });

  it("restores the previous timestamp when a run writes nothing", async () => {
    const root = await temporary();
    const file = path.join(root, ".consolidation-lock");
    await writeFile(file, "999999");
    const old = new Date(Date.now() - 120_000);
    await utimes(file, old, old);

    const lock = new ConsolidationLock(file);
    const hold = await lock.acquire();
    expect(hold).toBeDefined();
    await lock.rollback(hold!);

    // The gate reads this timestamp, so a failed run must not look like a successful one.
    const after = await lock.lastConsolidatedAt();
    expect(Math.abs((after ?? 0) - old.getTime())).toBeLessThan(2_000);
  });

  it("removes the lock when a run had nothing to restore", async () => {
    const root = await temporary();
    const lock = new ConsolidationLock(path.join(root, ".consolidation-lock"));
    const hold = await lock.acquire();
    await lock.rollback(hold!);
    expect(await lock.lastConsolidatedAt()).toBeUndefined();
  });

  it("initializes scaffold without clobbering memory another process just wrote", async () => {
    const root = await temporary();
    const first = new MemoryStore(root, "/project");
    const second = new MemoryStore(root, "/project");
    await Promise.all([first.ensureScaffold(), second.ensureScaffold()]);
    await first.writeMemory("workspace", "## Real\n- written by the winner");

    // A late scaffold pass must not overwrite real content.
    await second.ensureScaffold();
    expect(await first.readCurated("workspace")).toContain("written by the winner");
  });
});

describe("Memory cancellation", () => {
  it("does not record a verdict when consolidation is cancelled", async () => {
    const root = await temporary();
    const store = new MemoryStore(root, "/project");
    await store.ensureScaffold();
    const stem = await store.writeSessionNote("s1", "## Notes\n- important fact");
    const old = Date.now() - 3_600_000;
    await utimes(path.join(store.sessionsDir, `${stem}.md`), new Date(old), new Date(old));

    const outcome = await consolidateMemory({
      store,
      config: { enabled: true, minHoursSinceLast: 0, minSessionsSinceLast: 1 },
      complete: async () => { throw new MemoryRunnerCancelledError("cancelled", { ...EMPTY_USAGE }); },
    });

    // A cancelled call read nothing and judged nothing: the note must stay eligible.
    expect(outcome.status).toBe("cancelled");
    expect((await store.readState()).declinedStems ?? {}).toEqual({});
    const notes = await store.listSessionNotes();
    expect(notes).toHaveLength(1);
    expect(notes[0].content).toContain("important fact");
  });

  it("does not consume messages when a flush is cancelled", async () => {
    const root = await temporary();
    const store = new MemoryStore(root, "/project");
    await store.ensureScaffold();
    const statuses: string[] = [];
    const runner = { complete: async () => { throw new MemoryRunnerCancelledError("cancelled", { ...EMPTY_USAGE }); } };

    const handlers: Record<string, (event: unknown, ctx?: unknown) => unknown> = {};
    createFlushExtension({ store, runner: runner as never, sessionId: "s1", onFlush: (e) => statuses.push(e.status) })(
      { on: (event: string, handler: (e: unknown, c?: unknown) => unknown) => { handlers[event] = handler; } } as never,
    );

    handlers.input?.({ text: "work" });
    await handlers.session_before_compact?.({
      preparation: { messagesToSummarize: [{ role: "assistant", content: [{ type: "text", text: "work" }], timestamp: 0 }], turnPrefixMessages: [] },
      signal: undefined,
    });

    expect(statuses[0]).toMatch(/^cancelled:/);
    expect(await store.listSessionNotes()).toHaveLength(0);
  });
});

describe("Concurrent trust updates", () => {
  it("does not restore a revoked project when another grant lands at the same time", async () => {
    const root = await temporary();
    const file = path.join(root, "trust.json");
    await new TrustStore(file).setTrusted("/project-x", true);

    // Two runtimes act at once. With per-project markers neither can carry a stale view of the
    // other's project, so a grant cannot resurrect a revocation.
    const first = new TrustStore(file);
    const second = new TrustStore(file);
    await Promise.all([first.isTrusted("/project-x"), second.isTrusted("/project-x")]);
    await Promise.all([first.setTrusted("/project-x", false), second.setTrusted("/project-y", true)]);

    expect(await first.isTrusted("/project-x")).toBe(false);
    expect(await first.isTrusted("/project-y")).toBe(true);
    expect(await first.list()).toEqual(["/project-y"]);
  });

  it("survives an append made through a file handle opened before the commit", async () => {
    const root = await temporary();
    const store = new MemoryStore(root, "/project");
    await store.ensureScaffold();
    const stem = await store.writeSessionNote("s1", "## Notes\n- base");
    const pending = (await store.listSessionNotes())[0]!;

    // A writer that already holds the file open cannot be excluded by any path-level trick, which is
    // why consumption is recorded rather than enacted on the file.
    const handle = await open(path.join(store.sessionsDir, `${stem}.md`), "a");
    const commit = store.commitConsolidation({
      now: Date.now(),
      expectedNoteHashes: { [stem]: pending.hash },
      consumedFrom: { [stem]: pending.consumedThrough },
      consumedTo: { [stem]: pending.consumedThrough + pending.content.length },
      recordConsolidation: true,
    });
    await handle.write("\n\n## Notes\n- written through an open handle\n");
    await handle.close();
    expect(await commit).toBe("committed");

    const notes = await store.listSessionNotes();
    expect(JSON.stringify(notes.map((note) => note.content))).toContain("written through an open handle");
  });

  it("reflects a decision made by another instance without caching it away", async () => {
    const root = await temporary();
    const file = path.join(root, "trust.json");
    const runtime = new TrustStore(file);
    expect(await runtime.isTrusted("/project")).toBe(false);

    // Trust gates whether repository text may instruct the agent, so a stale cache would keep
    // applying a decision the user has already changed.
    await new TrustStore(file).setTrusted("/project", true);
    expect(await runtime.isTrusted("/project")).toBe(true);
    await new TrustStore(file).setTrusted("/project", false);
    expect(await runtime.isTrusted("/project")).toBe(false);
  });
});

describe("Consolidation output limits", () => {
  it("refuses an over-long response rather than committing it truncated", async () => {
    const root = await temporary();
    const store = new MemoryStore(root, "/project");
    await store.ensureScaffold();
    await store.writeMemory("workspace", "## Keep\n- existing knowledge");
    const stem = await store.writeSessionNote("s1", "## Notes\n- a fact");
    const old = Date.now() - 3_600_000;
    await utimes(path.join(store.sessionsDir, `${stem}.md`), new Date(old), new Date(old));

    const outcome = await consolidateMemory({
      store,
      config: { enabled: true, minHoursSinceLast: 0, minSessionsSinceLast: 1 },
      complete: async () => `## Section\n${"z".repeat(MAX_CONSOLIDATION_OUTPUT_CHARS + 1_000)}`,
    });

    // Truncating would drop the tail and leave the document ending mid-thought, with the notes that
    // produced it already deleted.
    expect(outcome).toMatchObject({ status: "failed" });
    expect(await store.readCurated("workspace")).toContain("existing knowledge");
    expect(await store.listSessionNotes()).toHaveLength(1);
  });
});

describe("Consolidation commit atomicity", () => {
  async function seeded() {
    const root = await temporary();
    const store = new MemoryStore(root, "/project");
    await store.ensureScaffold();
    await store.writeMemory("workspace", "## Base\n- original knowledge");
    const stem = await store.writeSessionNote("s1", "## Notes\n- a fact");
    const pending = (await store.listSessionNotes())[0]!;
    const snapshot = await store.consolidatedSnapshot();
    const appends = await store.readPendingAppends();
    return {
      store,
      stem,
      baseHash: snapshot.hash,
      baseRevision: snapshot.revision,
      appendedLength: appends.from + appends.content.length,
      appendFrom: appends.from,
      appendHash: contentHash(appends.content),
      noteHash: pending.hash,
      noteFrom: pending.consumedThrough,
      noteTo: pending.consumedThrough + pending.content.length,
    };
  }

  it("keeps a note appended to during the model call, consuming only what was read", async () => {
    const { store, stem, baseHash, baseRevision, noteHash, noteFrom, noteTo } = await seeded();
    // The session keeps working while consolidation waits on the model.
    await store.writeSessionNote("s1", "## Notes\n- appended during the model call");

    const result = await store.commitConsolidation({
      now: Date.now(),
      memory: { content: "## Merged\n- model output", expectedHash: baseHash, expectedRevision: baseRevision },
      expectedNoteHashes: { [stem]: noteHash },
      consumedFrom: { [stem]: noteFrom },
      consumedTo: { [stem]: noteTo },
      recordConsolidation: true,
    });

    // The read prefix is unchanged, so the merge stands; the later append simply stays pending.
    expect(result).toBe("committed");
    const notes = await store.listSessionNotes();
    expect(notes).toHaveLength(1);
    expect(notes[0].content).toContain("appended during the model call");
    expect(notes[0].content).not.toContain("a fact");
  });

  it("keeps memory appended during the model call alongside the merged document", async () => {
    const { store, stem, baseHash, baseRevision, appendedLength, appendFrom, appendHash,
      noteHash, noteFrom, noteTo } = await seeded();
    await store.appendMemory("workspace", "## Explicit\n- remembered by the user");

    const result = await store.commitConsolidation({
      now: Date.now(),
      memory: { content: "## Merged\n- model output", expectedHash: baseHash, expectedRevision: baseRevision },
      foldedAppendsFrom: appendFrom,
      foldedAppendsThrough: appendedLength,
      foldedAppendsHash: appendHash,
      expectedNoteHashes: { [stem]: noteHash },
      consumedFrom: { [stem]: noteFrom },
      consumedTo: { [stem]: noteTo },
      recordConsolidation: true,
    });

    // Consolidation replaces only the document it owns, so an append it never saw is not discarded.
    expect(result).toBe("committed");
    const curated = await store.readCurated("workspace");
    expect(curated).toContain("remembered by the user");
    expect(curated).toContain("model output");
  });

  it("keeps content that races the commit itself", async () => {
    const { store, stem, baseHash, baseRevision, appendedLength, appendFrom, appendHash,
      noteHash, noteFrom, noteTo } = await seeded();

    const commit = store.commitConsolidation({
      now: Date.now(),
      memory: { content: "## Merged\n- model output", expectedHash: baseHash, expectedRevision: baseRevision },
      foldedAppendsFrom: appendFrom,
      foldedAppendsThrough: appendedLength,
      foldedAppendsHash: appendHash,
      expectedNoteHashes: { [stem]: noteHash },
      consumedFrom: { [stem]: noteFrom },
      consumedTo: { [stem]: noteTo },
      recordConsolidation: true,
    });
    // Land an append while the commit is mid-flight rather than before it starts.
    await new Promise((resolve) => setImmediate(resolve));
    await store.appendMemory("workspace", "## Explicit\n- racing append");
    await commit;

    // Appends go to a file consolidation never replaces, so the race cannot cost anything.
    expect(await store.readCurated("workspace")).toContain("racing append");
    expect(await store.readSessionNote("s1")).toContain("a fact");
  });

  it("never removes a note file, so a crash cannot strand its content", async () => {
    const { store, stem, noteHash, noteFrom, noteTo } = await seeded();

    const result = await store.commitConsolidation({
      now: Date.now(),
      expectedNoteHashes: { [stem]: noteHash },
      consumedFrom: { [stem]: noteFrom },
      consumedTo: { [stem]: noteTo },
      recordConsolidation: true,
    });

    expect(result).toBe("committed");
    // The file stays; only how much of it has been folded in is recorded.
    expect(await store.readSessionNote("s1")).toContain("a fact");
    expect(await store.listSessionNotes()).toHaveLength(0);

    // Anything appended afterwards becomes pending again without rewriting the file.
    await store.writeSessionNote("s1", "## Notes\n- later discovery");
    const pending = await store.listSessionNotes();
    expect(pending).toHaveLength(1);
    expect(pending[0].content).toContain("later discovery");
    expect(pending[0].content).not.toContain("a fact");
  });

  it("commits normally when nothing changed underneath", async () => {
    const { store, stem, baseHash, baseRevision, appendedLength, appendFrom, appendHash,
      noteHash, noteFrom, noteTo } = await seeded();

    const result = await store.commitConsolidation({
      now: Date.now(),
      memory: { content: "## Merged\n- model output", expectedHash: baseHash, expectedRevision: baseRevision },
      foldedAppendsFrom: appendFrom,
      foldedAppendsThrough: appendedLength,
      foldedAppendsHash: appendHash,
      expectedNoteHashes: { [stem]: noteHash },
      consumedFrom: { [stem]: noteFrom },
      consumedTo: { [stem]: noteTo },
      recordConsolidation: true,
    });

    expect(result).toBe("committed");
    expect(await store.readCurated("workspace")).toBe("## Merged\n- model output");
    expect(await store.listSessionNotes()).toHaveLength(0);
  });
});

describe("Curated memory write separation", () => {
  it("keeps an append that lands after consolidation read the document", async () => {
    const root = await temporary();
    const store = new MemoryStore(root, "/project");
    await store.ensureScaffold();
    await store.appendMemory("workspace", "## Base\n- original");

    // What consolidation captures before its model call.
    const snapshot = await store.consolidatedSnapshot();
    const expectedHash = snapshot.hash;
    const pendingAppends = await store.readPendingAppends();
    const foldedAppendsThrough = pendingAppends.from + pendingAppends.content.length;

    // The user records something explicitly while the model is running.
    await store.appendMemory("workspace", "## Explicit\n- remembered by the user");

    const result = await store.commitConsolidation({
      now: Date.now(),
      memory: { content: "## Merged\n- model output", expectedHash, expectedRevision: snapshot.revision },
      foldedAppendsFrom: pendingAppends.from,
      foldedAppendsThrough,
      foldedAppendsHash: contentHash(pendingAppends.content),
      expectedNoteHashes: {},
      recordConsolidation: true,
    });

    // Appends and consolidation write different files, so neither can overwrite the other.
    expect(result).toBe("committed");
    const curated = await store.readCurated("workspace");
    expect(curated).toContain("remembered by the user");
    expect(curated).toContain("model output");
    // The append consolidation did summarize is not shown twice.
    expect(curated).not.toContain("original");
  });

  it("conflicts when the consolidated document moved underneath", async () => {
    const root = await temporary();
    const store = new MemoryStore(root, "/project");
    await store.ensureScaffold();
    const staleSnapshot = await store.consolidatedSnapshot();
    const stale = staleSnapshot.hash;

    await store.commitConsolidation({
      now: Date.now(),
      memory: { content: "## First\n- one", expectedHash: stale, expectedRevision: staleSnapshot.revision },
      expectedNoteHashes: {},
      recordConsolidation: true,
    });

    // A second commit built on the pre-first-run view must not clobber the newer document.
    const result = await store.commitConsolidation({
      now: Date.now(),
      memory: { content: "## Second\n- two", expectedHash: stale, expectedRevision: staleSnapshot.revision },
      expectedNoteHashes: {},
      recordConsolidation: true,
    });
    expect(result).toBe("conflict");
    expect(await store.readCurated("workspace")).toContain("one");
  });
});

describe("Consumption offsets", () => {
  it("does not advance twice when the same work is committed again", async () => {
    const root = await temporary();
    const store = new MemoryStore(root, "/project");
    await store.ensureScaffold();
    const stem = await store.writeSessionNote("s1", "AAAA\nBBBB\nCCCC");
    const pending = (await store.listSessionNotes())[0]!;
    const from = pending.consumedThrough;
    const to = from + 5;
    const commit = () => store.commitConsolidation({
      now: Date.now(),
      expectedNoteHashes: { [stem]: contentHash(pending.content.slice(0, 5)) },
      consumedFrom: { [stem]: from },
      consumedTo: { [stem]: to },
      recordConsolidation: true,
    });

    // The advisory lock permits a duplicate run, so committing the same work twice must be a no-op
    // rather than skipping content no model ever read.
    expect(await commit()).toBe("committed");
    expect(await commit()).toBe("committed");
    expect(await store.readConsumed(stem)).toBe(to);
    expect((await store.listSessionNotes())[0]!.content).toContain("BBBB");
  });

  it("reports a pending region whose hash matches its own offsets", async () => {
    const root = await temporary();
    const store = new MemoryStore(root, "/project");
    await store.ensureScaffold();
    const stem = await store.writeSessionNote("s1", "## First\n- consumed");
    const first = (await store.listSessionNotes())[0]!;
    await store.commitConsolidation({
      now: Date.now(),
      expectedNoteHashes: { [stem]: first.hash },
      consumedFrom: { [stem]: first.consumedThrough },
      consumedTo: { [stem]: first.consumedThrough + first.content.length },
      recordConsolidation: true,
    });

    await store.writeSessionNote("s1", "## Second\n- new");
    const next = (await store.listSessionNotes())[0]!;
    // The separator between records must not make the reported region disagree with its hash, which
    // would make every later pass conflict permanently.
    expect(next.content.startsWith("\n")).toBe(false);
    expect(contentHash(next.content)).toBe(next.hash);

    const result = await store.commitConsolidation({
      now: Date.now(),
      expectedNoteHashes: { [stem]: next.hash },
      consumedFrom: { [stem]: next.consumedThrough },
      consumedTo: { [stem]: next.consumedThrough + next.content.length },
      recordConsolidation: true,
    });
    expect(result).toBe("committed");
  });

  it("clears a legacy declined verdict when the note gains new content", async () => {
    const root = await temporary();
    const store = new MemoryStore(root, "/project");
    await store.ensureScaffold();
    await mkdir(store.workspaceDir, { recursive: true });
    const stem = store.sessionStem("s1");
    // An install that predates per-note markers.
    await writeFile(store.statePath, JSON.stringify({ declinedStems: { [stem]: 123 } }));

    await store.writeSessionNote("s1", "## Notes\n- brand new content");
    expect(await store.readDeclined()).not.toContain(stem);
  });
});

describe("Append log consumption", () => {
  it("folds in only the part of the append log the model actually read", async () => {
    const root = await temporary();
    const store = new MemoryStore(root, "/project");
    await store.ensureScaffold();
    // Far past the input budget, so the tail cannot reach the model.
    await store.appendMemory("workspace", `## Bulk\n${"x".repeat(60_000)}\n## Tail\n- must survive`);
    const stem = await store.writeSessionNote("s1", "## Notes\n- a fact");
    const old = Date.now() - 3_600_000;
    await utimes(path.join(store.sessionsDir, `${stem}.md`), new Date(old), new Date(old));

    let sent = "";
    const outcome = await consolidateMemory({
      store,
      config: { enabled: true, minHoursSinceLast: 0, minSessionsSinceLast: 1 },
      complete: async (_system, user) => { sent = user; return "## Merged\n- output"; },
    });

    expect(outcome.status).toBe("completed");
    expect(sent).not.toContain("must survive");
    // Treating the whole log as folded in would discard content no model ever saw.
    expect(await store.readConsumed("__appends__")).toBeLessThan(await store.appendedLength());
    expect(await store.readCurated("workspace")).toContain("must survive");
  });

  it("still consolidates notes when the append backlog is large", async () => {
    const root = await temporary();
    const store = new MemoryStore(root, "/project");
    await store.ensureScaffold();
    await store.appendMemory("workspace", `## Bulk\n${"x".repeat(60_000)}`);
    const stem = await store.writeSessionNote("s1", "## Notes\n- a fact");
    const old = Date.now() - 3_600_000;
    await utimes(path.join(store.sessionsDir, `${stem}.md`), new Date(old), new Date(old));

    const outcome = await consolidateMemory({
      store,
      config: { enabled: true, minHoursSinceLast: 0, minSessionsSinceLast: 1 },
      complete: async () => "## Merged\n- output",
    });

    // A large backlog must not crowd out the notes the pass exists to consume.
    expect(outcome.status).toBe("completed");
    expect(await store.readConsumed(stem)).toBeGreaterThan(0);
  });
});

describe("Consolidation generations", () => {
  it("lets only one of two duplicate runs publish", async () => {
    const root = await temporary();
    const store = new MemoryStore(root, "/project");
    await store.ensureScaffold();
    const snapshot = await store.consolidatedSnapshot();
    const expectedHash = snapshot.hash;

    // The advisory lock permits duplicates, so the commit itself must decide the winner. Both runs
    // are held at the point where they claim a revision, so the race is exercised rather than
    // depending on how the two calls happen to interleave.
    const commit = (content: string) => store.commitConsolidation({
      now: Date.now(), memory: { content, expectedHash, expectedRevision: snapshot.revision },
      expectedNoteHashes: {}, recordConsolidation: true,
    });
    const [first, second] = await Promise.all([commit("## A\n- from A"), commit("## B\n- from B")]);

    // Exactly one publishes; the other must not also replace the document.
    expect([first, second].filter((result) => result === "committed")).toHaveLength(1);
    expect([first, second].filter((result) => result === "conflict")).toHaveLength(1);
    const published = await store.readConsolidated();
    const both = published.includes("from A") && published.includes("from B");
    expect(both).toBe(false);

    // And a later consolidation built on whatever won must still be able to publish.
    const next = await store.consolidatedSnapshot();
    expect(await store.commitConsolidation({
      now: Date.now(),
      memory: { content: "## C\n- next", expectedHash: next.hash, expectedRevision: next.revision },
      expectedNoteHashes: {}, recordConsolidation: true,
    })).toBe("committed");
  });
});

describe("Forgetting memory", () => {
  it("removes everything the content could come back from", async () => {
    const root = await temporary();
    const store = new MemoryStore(root, "/project");
    await store.ensureScaffold();
    await store.appendMemory("workspace", "## Folded\n- old knowledge");
    await store.writeSessionNote("s1", "## Notes\n- pending too");
    const snapshot = await store.consolidatedSnapshot();
    const appends = await store.readPendingAppends();
    await store.commitConsolidation({
      now: Date.now(),
      memory: { content: "## Folded\n- old knowledge", expectedHash: snapshot.hash,
        expectedRevision: snapshot.revision },
      foldedAppendsFrom: appends.from,
      foldedAppendsThrough: appends.from + appends.content.length,
      foldedAppendsHash: contentHash(appends.content),
      expectedNoteHashes: {},
      recordConsolidation: true,
    });

    await store.forget("workspace");

    // Consolidated knowledge, pending notes, and the offsets that would hide new writes must all go.
    expect(await store.readCurated("workspace")).toBe("");
    expect(await store.listSessionNotes()).toHaveLength(0);
    await store.appendMemory("workspace", "## New\n- written after forgetting");
    expect(await store.readCurated("workspace")).toContain("written after forgetting");
  });

  it("rejects flush output derived before forget", async () => {
    const root = await temporary();
    const store = new MemoryStore(root, "/project");
    await store.ensureScaffold();
    const oldEpoch = await store.readEpoch();

    await store.forget("workspace");

    await expect(store.writeSessionNote("old-session", "## Old\n- must not return", oldEpoch))
      .rejects.toBeInstanceOf(MemoryConflictError);
    expect(await store.listSessionNotes()).toHaveLength(0);
    await store.writeSessionNote("new-session", "## New\n- after forget", await store.readEpoch());
    expect((await store.listSessionNotes())[0]!.content).toContain("after forget");
  });
});

describe("Consumption offset validity", () => {
  it("resets when the file it was measured against is replaced", async () => {
    const root = await temporary();
    const store = new MemoryStore(root, "/project");
    await store.ensureScaffold();
    const stem = await store.writeSessionNote("s1", "## First\n- consumed content");
    const pending = (await store.listSessionNotes())[0]!;
    await store.markConsumed(stem, pending.consumedThrough + pending.content.length);
    expect(await store.readConsumed(stem)).toBeGreaterThan(0);

    // A user replaces the note; the old offset would otherwise slice into unrelated content.
    await writeFile(path.join(store.sessionsDir, `${stem}.md`), "## Fresh\n- brand new\n");
    expect(await store.readConsumed(stem)).toBe(0);
    expect((await store.listSessionNotes())[0]!.content).toContain("brand new");
  });

  it("dates curated memory by whichever of its files is newer", async () => {
    const root = await temporary();
    const store = new MemoryStore(root, "/project");
    await store.ensureScaffold();
    await store.appendMemory("workspace", "## Base\n- appended");
    const old = new Date(Date.now() - 7 * 86_400_000);
    await utimes(store.memoryFile("workspace"), old, old);

    const snapshot = await store.consolidatedSnapshot();
    await store.commitConsolidation({
      now: Date.now(),
      memory: { content: "## Merged\n- consolidated just now", expectedHash: snapshot.hash,
        expectedRevision: snapshot.revision },
      expectedNoteHashes: {},
      recordConsolidation: true,
    });

    // Scoring by the append log alone would make a freshly consolidated document look a week old.
    const document = await store.readCuratedDocument("workspace");
    expect(Date.now() - Date.parse(document!.modifiedAt)).toBeLessThan(60_000);
  });
});

describe("Generation recovery and fencing", () => {
  it("is not wedged by a generation left behind by a crash", async () => {
    const root = await temporary();
    const store = new MemoryStore(root, "/project");
    await store.ensureScaffold();
    await mkdir(store.generationsDir, { recursive: true });
    // A run that claimed a revision and died before publishing.
    await writeFile(path.join(store.generationsDir, "000000001.json"), "");

    const snapshot = await store.consolidatedSnapshot();
    const result = await store.commitConsolidation({
      now: Date.now(),
      memory: { content: "## A\n- recovered", expectedHash: snapshot.hash,
        expectedRevision: snapshot.revision },
      expectedNoteHashes: {},
      recordConsolidation: true,
    });

    expect(result).toBe("committed");
    expect(await store.readConsolidated()).toContain("recovered");
  });

  it("preserves a manual edit that lands after journal publication without wedging the head", async () => {
    const root = await temporary();
    const store = new MemoryStore(root, "/project");
    await store.ensureScaffold();
    const snapshot = await store.consolidatedSnapshot();
    const originalRead = store.readConsolidated.bind(store);
    let reads = 0;
    store.readConsolidated = async () => {
      reads += 1;
      if (reads === 2) await writeFile(store.consolidatedFile, "## Manual\n- keep this\n");
      return originalRead();
    };

    const result = await store.commitConsolidation({
      now: Date.now(), epoch: snapshot.epoch,
      memory: { content: "## Model\n- stale", expectedHash: snapshot.hash,
        expectedRevision: snapshot.revision },
      expectedNoteHashes: {}, recordConsolidation: true,
    });
    store.readConsolidated = originalRead;

    expect(result).toBe("conflict");
    expect(await store.readConsolidated()).toContain("keep this");
    const next = await store.consolidatedSnapshot();
    expect(await store.commitConsolidation({
      now: Date.now(), epoch: next.epoch,
      memory: { content: "## Next\n- succeeds", expectedHash: next.hash,
        expectedRevision: next.revision },
      expectedNoteHashes: {}, recordConsolidation: true,
    })).toBe("committed");
  });

  it("can publish again after a run produced identical text", async () => {
    const root = await temporary();
    const store = new MemoryStore(root, "/project");
    await store.ensureScaffold();
    const publish = async (content: string) => {
      const snapshot = await store.consolidatedSnapshot();
      return store.commitConsolidation({
        now: Date.now(),
        memory: { content, expectedHash: snapshot.hash, expectedRevision: snapshot.revision },
        expectedNoteHashes: {},
        recordConsolidation: true,
      });
    };

    expect(await publish("## A\n- a")).toBe("committed");
    // Keying a generation on the predecessor's content would wedge here, with no crash involved.
    expect(await publish("## A\n- a")).toBe("committed");
    expect(await publish("## B\n- b")).toBe("committed");
    expect(await store.readConsolidated()).toContain("- b");
  });

  it("finishes a commit interrupted after its revision was claimed", async () => {
    const root = await temporary();
    const store = new MemoryStore(root, "/project");
    await store.ensureScaffold();
    const stem = await store.writeSessionNote("s1", "## Notes\n- a fact");
    const pending = (await store.listSessionNotes())[0]!;
    await mkdir(store.generationsDir, { recursive: true });
    // What a process publishes atomically just before dying.
    const snapshot = await store.consolidatedSnapshot();
    const to = pending.consumedThrough + pending.content.length;
    await writeFile(path.join(store.generationsDir, "000000001.json"), `${JSON.stringify({
      version: 1,
      revision: 1,
      parentRevision: 0,
      epoch: snapshot.epoch,
      baseHash: snapshot.hash,
      content: "## Recovered\n- from the record",
      consumedTo: { [stem]: to },
      consumedPrefixHashes: { [stem]: contentHash(`${pending.prefix ?? ""}${pending.content}`) },
      declineStems: [],
      recordConsolidation: true,
      now: Date.now(),
    })}\n`);

    expect(await store.recoverGenerations()).toBe(1);
    expect(await store.readConsolidated()).toContain("from the record");
    // The consumption the interrupted commit had earned is applied too, not just the document.
    expect(await store.listSessionNotes()).toHaveLength(0);
  });

  it("refuses to publish work that predates a forget", async () => {
    const root = await temporary();
    const store = new MemoryStore(root, "/project");
    await store.ensureScaffold();
    await store.appendMemory("workspace", "## Old\n- old knowledge");
    const snapshot = await store.consolidatedSnapshot();

    // Forget commits in the shared coordination transaction before this stale model result arrives.
    await store.forget("workspace");
    const result = await store.commitConsolidation({
      now: Date.now(),
      epoch: snapshot.epoch,
      memory: { content: "## Old\n- old knowledge", expectedHash: snapshot.hash,
        expectedRevision: snapshot.revision },
      expectedNoteHashes: {},
      recordConsolidation: true,
    });

    expect(result).toBe("conflict");
    expect(await store.readCurated("workspace")).toBe("");
  });
});

describe("Append range identity", () => {
  it("does not consume an append log that was replaced during the model call", async () => {
    const root = await temporary();
    const store = new MemoryStore(root, "/project");
    await store.ensureScaffold();
    await store.appendMemory("workspace", "x".repeat(2_000));
    const pending = await store.readPendingAppends();
    const read = pending.content.slice(0, 500);

    // The user rewrites the file while the model is running.
    await writeFile(store.memoryFile("workspace"), `## New manual edit\n- ${"y".repeat(3_000)}\n`);

    const snapshot = await store.consolidatedSnapshot();
    const result = await store.commitConsolidation({
      now: Date.now(),
      memory: { content: "## Merged\n- out", expectedHash: snapshot.hash,
        expectedRevision: snapshot.revision },
      foldedAppendsFrom: pending.from,
      foldedAppendsThrough: pending.from + 500,
      foldedAppendsHash: contentHash(read),
      expectedNoteHashes: {},
      recordConsolidation: true,
    });

    expect(result).toBe("conflict");
    // The offset must not be applied to text the model never read.
    expect(await store.readConsumed("__appends__")).toBe(0);
    expect(await store.readCurated("workspace")).toContain("New manual edit");
  });

  it("keeps a replacement visible when it lands after range validation", async () => {
    const root = await temporary();
    const store = new MemoryStore(root, "/project");
    await store.ensureScaffold();
    await store.appendMemory("workspace", "x".repeat(2_000));
    const pending = await store.readPendingAppends();
    const snapshot = await store.consolidatedSnapshot();
    const originalRead = store.readMemory.bind(store);
    let replacement: Promise<void> | undefined;
    store.readMemory = async (scope) => {
      const value = await originalRead(scope);
      if (scope === "workspace" && !replacement) {
        replacement = writeFile(store.memoryFile("workspace"), `## New after validation\n${"z".repeat(2_000)}\n`);
      }
      return value;
    };

    const result = await store.commitConsolidation({
      now: Date.now(), epoch: snapshot.epoch,
      memory: { content: "## Merged\n- old", expectedHash: snapshot.hash,
        expectedRevision: snapshot.revision },
      foldedAppendsFrom: pending.from,
      foldedAppendsThrough: pending.from + 500,
      foldedAppendsHash: contentHash(pending.content.slice(0, 500)),
      expectedNoteHashes: {}, recordConsolidation: true,
    });
    await replacement;
    store.readMemory = originalRead;

    expect(result).toBe("committed");
    // The marker stores the old expected prefix. It therefore invalidates against the replacement
    // rather than authenticating and hiding text that the model never observed.
    expect(await store.readConsumed("__appends__")).toBe(0);
    expect(await store.readCurated("workspace")).toContain("New after validation");
  });

  it("resets an unverifiable legacy offset once its file changes", async () => {
    const root = await temporary();
    const store = new MemoryStore(root, "/project");
    await store.ensureScaffold();
    const stem = await store.writeSessionNote("s1", "## First\n- content here for offsets");
    await mkdir(store.consumedDir, { recursive: true });
    // A marker from before offsets carried an identity.
    await writeFile(path.join(store.consumedDir, `${stem}.json`), JSON.stringify({ stem, through: 10 }));

    // An unverifiable marker is never adopted, even if replacement happened before first read.
    expect(await store.readConsumed(stem)).toBe(0);
    await writeFile(path.join(store.sessionsDir, `${stem}.md`), "## Totally different now\n");
    expect(await store.readConsumed(stem)).toBe(0);
  });
});

describe("Invariant 8: Secret redaction table (>= 40 cases)", () => {
  const mustRedactCases: Array<{ label: string; input: string; secretFragment: string }> = [
    // Core cases required by Invariant 8
    { label: "api_token=", input: "api_token=tok_live_9876543210", secretFragment: "tok_live_9876543210" },
    { label: "TOKENS=abc123", input: "TOKENS=abc123", secretFragment: "abc123" },
    { label: "API_TOKENS=", input: "API_TOKENS=xyz987654", secretFragment: "xyz987654" },
    { label: "apitoken=", input: "apitoken=secretval123", secretFragment: "secretval123" },
    { label: "authtoken=", input: "authtoken=authval999", secretFragment: "authval999" },
    { label: "accesstoken=", input: "accesstoken=accval888", secretFragment: "accval888" },
    { label: "token1=", input: "token1=numberedtok777", secretFragment: "numberedtok777" },
    { label: "auth-token:", input: "auth-token: dashedtok555", secretFragment: "dashedtok555" },
    { label: 'token = "..."', input: 'token = "quoted_secret_val_42"', secretFragment: "quoted_secret_val_42" },
    { label: 'JSON "token": "..."', input: '{"token": "json_tok_val_111"}', secretFragment: "json_tok_val_111" },
    { label: 'JSON "api_key": "..."', input: '{"api_key": "json_key_val_222"}', secretFragment: "json_key_val_222" },
    { label: 'JSON "password": "..."', input: '{"password": "json_pw_val_333"}', secretFragment: "json_pw_val_333" },
    { label: "numeric secret under cache_token=", input: "cache_token=847291038472", secretFragment: "847291038472" },
    // Additional secret assignment & credential forms
    { label: "refresh_token=", input: "refresh_token=ref_abc123def456", secretFragment: "ref_abc123def456" },
    { label: "session_token:", input: "session_token: sess_tok_918273", secretFragment: "sess_tok_918273" },
    { label: "CSRF_TOKEN=", input: "CSRF_TOKEN=998877665544", secretFragment: "998877665544" },
    { label: "client_secret=", input: "client_secret=cs_prod_secret99", secretFragment: "cs_prod_secret99" },
    { label: 'JSON "access_token"', input: '{"access_token":"at_9988776655"}', secretFragment: "at_9988776655" },
    { label: "bearer header", input: "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig", secretFragment: "eyJhbGciOiJIUzI1NiJ9" },
    { label: "OpenAI sk- key", input: "key is sk-abcdefghijklmnopqrstuvwxyz123456", secretFragment: "sk-abcdefghijklmnopqrstuvwxyz123456" },
    { label: "GitHub ghp_ token", input: "ghp_1234567890abcdefghijklmnopqrstuvwxyz", secretFragment: "ghp_1234567890abcdefghijklmnopqrstuvwxyz" },
    { label: "AWS access key", input: "AKIAIOSFODNN7EXAMPLE", secretFragment: "AKIAIOSFODNN7EXAMPLE" },
    { label: "URL credentials", input: "postgres://admin:supersecretpw@db.internal:5432/app", secretFragment: "supersecretpw" },
    { label: "PEM private key", input: "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQE\n-----END PRIVATE KEY-----", secretFragment: "MIIEvQIBADANBgkqhkiG9w0BAQE" },
    { label: "db_passwd=", input: "db_passwd=hunter2_prod", secretFragment: "hunter2_prod" },
    { label: "signing_key:", input: "signing_key: sign_secret_8811", secretFragment: "sign_secret_8811" },
    { label: "webhook_secret=", input: "webhook_secret=whsec_99223344", secretFragment: "whsec_99223344" },
    { label: "single-quoted token", input: "token='single_quoted_sec99'", secretFragment: "single_quoted_sec99" },
    // Finding 15: Authorization and Proxy-Authorization in any quoting, JSON strings, tool-call arguments
    {
      label: 'JSON "Authorization": "Bearer ..."',
      input: '{"Authorization": "Bearer supersecrettoken123456"}',
      secretFragment: "supersecrettoken123456",
    },
    {
      label: 'tool-arg authorization="Bearer ..."',
      input: 'authorization="Bearer supersecrettoken123456"',
      secretFragment: "supersecrettoken123456",
    },
    {
      label: "single-quoted Authorization",
      input: "Authorization='Basic dXNlcjpwYXNzMTIz'",
      secretFragment: "dXNlcjpwYXNzMTIz",
    },
    {
      label: "Proxy-Authorization header plain",
      input: "Proxy-Authorization: Basic cHJveHl1c2VyOnByb3h5cGFzcw==",
      secretFragment: "cHJveHl1c2VyOnByb3h5cGFzcw==",
    },
    {
      label: 'JSON "Proxy-Authorization": "Bearer ..."',
      input: '{"Proxy-Authorization": "Bearer proxytok_88776655"}',
      secretFragment: "proxytok_88776655",
    },
    {
      label: "escaped JSON string Authorization inside tool args",
      input: 'headers="{\\"Authorization\\": \\"Bearer escaped_bearer_tok_42\\"}"',
      secretFragment: "escaped_bearer_tok_42",
    },
    {
      label: "escaped JSON string Proxy-Authorization",
      input: 'payload="{\\"Proxy-Authorization\\":\\"Token proxy_esc_9988\\"}"',
      secretFragment: "proxy_esc_9988",
    },
    {
      label: "JSON raw Authorization value without scheme",
      input: '{"Authorization": "raw_auth_header_secret_77"}',
      secretFragment: "raw_auth_header_secret_77",
    },
    // Finding 15: nested JSON objects and arrays under secret-like keys
    {
      label: 'nested object under password=',
      input: 'password={"value":"my_super_secret"}',
      secretFragment: "my_super_secret",
    },
    {
      label: 'nested array under secret=',
      input: 'secret=["my_secret_1","my_secret_2"]',
      secretFragment: "my_secret_1",
    },
    {
      label: 'nested array second element under secret=',
      input: 'secret=["my_secret_1","my_secret_2"]',
      secretFragment: "my_secret_2",
    },
    {
      label: "deeply nested JSON object under credentials",
      input: '{"credentials": {"nested": {"inner": "deep_cred_val_99"}, "arr": ["arr_sec_1"]}}',
      secretFragment: "deep_cred_val_99",
    },
    {
      label: "nested object inside array under api_key",
      input: 'api_key=[{"primary": "nested_key_abc123"}]',
      secretFragment: "nested_key_abc123",
    },
    // Finding 15: escaped quotes inside quoted values
    {
      label: 'escaped double quotes in password="..."',
      input: 'password="part1\\"part2_leaked"',
      secretFragment: "part2_leaked",
    },
    {
      label: "escaped single quotes in secret='...'",
      input: "secret='first\\'second_leaked_val'",
      secretFragment: "second_leaked_val",
    },
    {
      label: "escaped backslash before quote inside JSON token",
      input: '{"token": "before\\\\\\"after_escaped_quote_99"}',
      secretFragment: "after_escaped_quote_99",
    },
    // Finding 15: provider token prefixes & fixed Google/Anthropic rules
    {
      label: "Anthropic sk-ant- key",
      input: "key is sk-ant-api03-abcdefghijklmnopqrstuvwxyz123456",
      secretFragment: "sk-ant-api03-abcdefghijklmnopqrstuvwxyz123456",
    },
    {
      label: "GitHub fine-grained github_pat_",
      input: "github_pat_11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz0123456789",
      secretFragment: "github_pat_11ABCDEFG0123456789",
    },
    {
      label: "Stripe live secret key sk_live_",
      // Joined at run time: GitHub's push protection takes the full string for a real key.
      input: ["sk", "live", "51AbCdEfGhIjKlMnOpQrStUvWxYz012345"].join("_"),
      secretFragment: "51AbCdEfGhIjKlMnOpQrStUvWxYz012345",
    },
    {
      label: "Stripe restricted key rk_live_",
      // Joined at run time: GitHub's push protection takes the full string for a real key.
      input: ["rk", "live", "51AbCdEfGhIjKlMnOpQrStUvWxYz012345"].join("_"),
      secretFragment: "51AbCdEfGhIjKlMnOpQrStUvWxYz012345",
    },
    {
      label: "Google API key ending in hyphen",
      input: "AIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz012345-",
      secretFragment: "AIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz012345-",
    },
    {
      label: "GitLab glpat- token",
      input: "glpat-AbCdEfGhIjKlMnOpQrSt",
      secretFragment: "glpat-AbCdEfGhIjKlMnOpQrSt",
    },
    {
      label: "npm_ token",
      input: "npm_1234567890abcdefghijklmnop",
      secretFragment: "npm_1234567890abcdefghijklmnop",
    },
    {
      label: "HuggingFace hf_ token",
      input: "hf_AbCdEfGhIjKlMnOpQrStUvWxYz1234",
      secretFragment: "hf_AbCdEfGhIjKlMnOpQrStUvWxYz1234",
    },
    {
      label: "URL HTTPS token without colon",
      input: "https://ghp_tok123@github.com/org/private-repo.git",
      secretFragment: "ghp_tok123",
    },
    {
      label: "URL credentials with colon in password",
      input: "postgres://u:a:b:secretpw@db.internal:5432/app",
      secretFragment: "a:b:secretpw",
    },
    {
      label: "dot-separated api.key=",
      input: "api.key=dot_sep_secret_value_99",
      secretFragment: "dot_sep_secret_value_99",
    },
    {
      label: "space-separated CLI --password flag",
      input: "mysql -u root --password supersecret999 appdb",
      secretFragment: "supersecret999",
    },
    {
      label: "space-separated CLI --token quoted flag",
      input: 'curl --token "cli_tok_secret_77" https://api.example.com',
      secretFragment: "cli_tok_secret_77",
    },
    {
      label: "space-separated CLI --api-key flag",
      input: "tool --api-key cli_apikey_8899 --verbose",
      secretFragment: "cli_apikey_8899",
    },
    // Finding 15: PGP and SSH2 private key blocks, including truncated ones
    {
      label: "PGP private key block (complete)",
      input:
        "-----BEGIN PGP PRIVATE KEY BLOCK-----\nVersion: GnuPG v2\n\nlQOYBFSecretPgpBody1234567890==\n=abcd\n-----END PGP PRIVATE KEY BLOCK-----",
      secretFragment: "lQOYBFSecretPgpBody1234567890",
    },
    {
      label: "PGP private key block (truncated without END)",
      input:
        "-----BEGIN PGP PRIVATE KEY BLOCK-----\nVersion: GnuPG v2\n\nlQOYBFTruncatedPgpBody99887766",
      secretFragment: "lQOYBFTruncatedPgpBody99887766",
    },
    {
      label: "SSH2 encrypted private key (5-dash complete)",
      input:
        "-----BEGIN SSH2 ENCRYPTED PRIVATE KEY-----\nSubject: deploy\nP2/56wAAASecretSsh2Body554433\n-----END SSH2 ENCRYPTED PRIVATE KEY-----",
      secretFragment: "SecretSsh2Body554433",
    },
    {
      label: "SSH2 encrypted private key (4-dash RFC 4716 truncated)",
      input:
        "---- BEGIN SSH2 ENCRYPTED PRIVATE KEY ----\nSubject: deploy\nComment: \"2048-bit rsa\"\nP2/56wAAATruncatedSsh2Body112233",
      secretFragment: "TruncatedSsh2Body112233",
    },
    {
      label: "RSA PEM private key (truncated without END)",
      input:
        "-----BEGIN RSA PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwTruncatedPemBody",
      secretFragment: "TruncatedPemBody",
    },
    // Review 4 Finding 15 neighbours: unclosed quotes, unbalanced JSON, multiline quotes, @ in URL password, curl -u, mysql -p, Cookie
    {
      label: "unclosed double-quoted password with spaces",
      input: 'password="super secret password with spaces',
      secretFragment: "password with spaces",
    },
    {
      label: "unclosed single-quoted secret with spaces",
      input: "secret='unclosed single secret value here",
      secretFragment: "secret value here",
    },
    {
      label: "unclosed escaped-quoted Authorization header",
      input: 'headers="{\\"Authorization\\": \\"Bearer unclosed_escaped_tok_99',
      secretFragment: "unclosed_escaped_tok_99",
    },
    {
      label: "unbalanced truncated JSON object under password",
      input: 'password={"nested":"super_secret_leaked_123"',
      secretFragment: "super_secret_leaked_123",
    },
    {
      label: "unbalanced truncated JSON array under secret",
      input: 'secret=["first_val","second_unbalanced_leaked_456',
      secretFragment: "second_unbalanced_leaked_456",
    },
    {
      label: "multiline double-quoted secret",
      input: 'secret="line1\nline2_leaked_secret"',
      secretFragment: "line2_leaked_secret",
    },
    {
      label: "multiline single-quoted password",
      input: "password='first_line\nsecond_line_pw_777'",
      secretFragment: "second_line_pw_777",
    },
    {
      label: "URL password containing @ and colons",
      input: "postgres://admin:p@ss:word:123@db.internal:5432/app",
      secretFragment: "ss:word:123@",
    },
    {
      label: "URL password containing multiple @ symbols",
      input: "redis://user:a@b@c@cache.internal:6379/0",
      secretFragment: "b@c@",
    },
    {
      label: "curl -u user:pass",
      input: "curl -u admin:curl_super_pass_42 https://api.example.com/v1",
      secretFragment: "curl_super_pass_42",
    },
    {
      label: "curl --user quoted user:pass",
      input: 'curl --user "admin:quoted curl pass 99" https://api.example.com/v1',
      secretFragment: "quoted curl pass 99",
    },
    {
      label: "curl --user=user:pass",
      input: "curl --user=admin:eq_curl_pass_77 https://api.example.com/v1",
      secretFragment: "eq_curl_pass_77",
    },
    {
      label: "mysql -pPass attached password",
      input: "mysql -u root -pMysqlSecretPass99 appdb",
      secretFragment: "MysqlSecretPass99",
    },
    {
      label: "mysqldump -p quoted password",
      input: 'mysqldump -h 127.0.0.1 -u admin -p"Dump Pass 88" prod',
      secretFragment: "Dump Pass 88",
    },
    {
      label: "Cookie header plain",
      input: "Cookie: session_id=cook_secret_abc123; theme=dark",
      secretFragment: "cook_secret_abc123",
    },
    {
      label: "Set-Cookie header plain",
      input: "Set-Cookie: auth_sid=setcook_secret_9876; HttpOnly; Secure",
      secretFragment: "setcook_secret_9876",
    },
    {
      label: "curl -H Cookie header",
      input: "curl -H 'Cookie: session_id=header_cookie_555' https://api.example.com",
      secretFragment: "header_cookie_555",
    },
    {
      label: "JSON Cookie header",
      input: '{"Cookie": "session_id=json_cookie_444"}',
      secretFragment: "json_cookie_444",
    },
    // Review 5 Finding 16 neighbours: unclosed CLI flag quotes, attached curl -u, curl --cookie / cookie=,
    // multiline unbalanced JSON with key on line 1, multiline quoted secret with blank line, URL password with comma.
    {
      label: "unclosed double-quoted CLI --password flag",
      input: 'tool --password "unclosed super secret with spaces',
      secretFragment: "super secret with spaces",
    },
    {
      label: "unclosed single-quoted CLI --token flag",
      input: "tool --token 'unclosed single cli tok 991",
      secretFragment: "cli tok 991",
    },
    {
      label: "curl attached -uuser:pass without space",
      input: "curl -uadmin:supersecretpass99 https://api.example.com/v1",
      secretFragment: "supersecretpass99",
    },
    {
      label: "curl attached -u quoted user:pass",
      input: 'curl -u"admin:attached quoted pass 42" https://api.example.com/v1',
      secretFragment: "attached quoted pass 42",
    },
    {
      label: "curl --cookie double-quoted",
      input: 'curl --cookie "session_id=curl_cookie_secret_771" https://api.example.com',
      secretFragment: "curl_cookie_secret_771",
    },
    {
      label: "curl --cookie unclosed quote",
      input: 'curl --cookie "session_id=curl_unclosed_cookie_882',
      secretFragment: "curl_unclosed_cookie_882",
    },
    {
      label: "curl --cookie= assignment form",
      input: "curl --cookie=session_id=curl_eq_cookie_331 https://api.example.com",
      secretFragment: "curl_eq_cookie_331",
    },
    {
      label: "curl -b inline cookie pair",
      input: 'curl -b "session_id=curl_dashb_cookie_554" https://api.example.com',
      secretFragment: "curl_dashb_cookie_554",
    },
    {
      label: "cookie= key-value assignment",
      input: 'cookie="session_id=assign_cookie_663; theme=dark"',
      secretFragment: "assign_cookie_663",
    },
    {
      label: "multiline unbalanced JSON with key on line 1",
      input: 'password={"nested":\n  "value": "MULTILINE_UNBALANCED_LEAK_919"',
      secretFragment: "MULTILINE_UNBALANCED_LEAK_919",
    },
    {
      label: "multiline quoted secret containing blank line",
      input: 'secret="line1\n\nline3_blank_quote_leak_525"',
      secretFragment: "line3_blank_quote_leak_525",
    },
    {
      label: "URL password containing comma",
      input: "postgres://admin:p,ass_secret_comma_747@db.internal:5432/app",
      secretFragment: "p,ass_secret_comma_747",
    },
    // Review 6a H4: empty-username URLs, secret key with `<auth-scheme> <token>`, `--flag=value`, comma-bearing unquoted values
    {
      label: "empty-username redis URL credentials",
      input: "REDIS_URL=redis://:MyRedisSecret99@cache.internal:6379/0",
      secretFragment: "MyRedisSecret99",
    },
    {
      label: "empty-username postgres URL credentials",
      input: "postgres://:PgEmptyUserPass42@db.internal:5432/app",
      secretFragment: "PgEmptyUserPass42",
    },
    {
      label: "empty-username amqps URL credentials with comma",
      input: "amqps://:AmqpSecret,Pass@broker.internal:5671/vhost",
      secretFragment: "AmqpSecret,Pass",
    },
    {
      label: "empty-username mongodb URL credentials with @ and :",
      input: "mongodb://:p@ss:word99@mongo.internal:27017/db",
      secretFragment: "p@ss:word99",
    },
    {
      label: "secret-named key with Bearer auth scheme",
      input: "access_token: Bearer OpaqueBearerSecret88",
      secretFragment: "OpaqueBearerSecret88",
    },
    {
      label: "secret-named key with Basic auth scheme",
      input: "api_key: Basic dXNlcjpwYXNzOTk=",
      secretFragment: "dXNlcjpwYXNzOTk=",
    },
    {
      label: "secret-named key with Token auth scheme and equals",
      input: "auth_token=Token secret_tok_555",
      secretFragment: "secret_tok_555",
    },
    {
      label: "secret-named key with Bearer auth scheme and comma in token",
      input: "access_token: Bearer tokPart1,tokPart2Secret",
      secretFragment: "tokPart2Secret",
    },
    {
      label: "CLI --password=value with comma",
      input: "cli --password=firstFlag,flagTailSecret66 --verbose",
      secretFragment: "flagTailSecret66",
    },
    {
      label: "CLI --token=value",
      input: "cli --token=cli_eq_token_4433 --json",
      secretFragment: "cli_eq_token_4433",
    },
    {
      label: "CLI --api-key=value with comma",
      input: "cli --api-key=partA,partB_secret_99 --dry-run",
      secretFragment: "partB_secret_99",
    },
    {
      label: "CLI --client-secret=quoted value",
      input: 'cli --client-secret="quoted eq secret 77" run',
      secretFragment: "quoted eq secret 77",
    },
    {
      label: "CLI --password=value starting with dash",
      input: "cli --password=-dashStartSecret88 --verbose",
      secretFragment: "-dashStartSecret88",
    },
    {
      label: "unquoted DATABASE_PASSWORD with comma",
      input: "DATABASE_PASSWORD=firstHalf,secondHalfSecret77",
      secretFragment: "secondHalfSecret77",
    },
    {
      label: "unquoted API_KEY with comma",
      input: "API_KEY=alphaPart,betaSecret44",
      secretFragment: "betaSecret44",
    },
    {
      label: "unquoted SECRET_KEY with multiple commas",
      input: "SECRET_KEY=a,b,c_secret_88",
      secretFragment: "c_secret_88",
    },
  ];

  const mustNotRedactCases: Array<{ label: string; input: string }> = [
    // Core cases required by Invariant 8
    { label: "keepRecentTokens: 20000", input: "keepRecentTokens: 20000" },
    { label: "max_tokens=4096", input: "max_tokens=4096" },
    { label: "tokenizer: unicode61", input: "tokenizer: unicode61" },
    { label: "maxTokens: 1500", input: "maxTokens: 1500" },
    { label: "token_limit=4096", input: "token_limit=4096" },
    { label: "input_tokens: 123", input: "input_tokens: 123" },
    // Additional benign token metrics / configuration / prose
    { label: "output_tokens: 456", input: "output_tokens: 456" },
    { label: "total_tokens=9876", input: "total_tokens=9876" },
    { label: "cache_read_tokens: 3200", input: "cache_read_tokens: 3200" },
    { label: "cache_write_tokens: 128", input: "cache_write_tokens: 128" },
    { label: "reserveTokens: 16000", input: "reserveTokens: 16000" },
    { label: "token_budget=800", input: "token_budget=800" },
    { label: "token_count: 42", input: "token_count: 42" },
    { label: "token_estimate=512", input: "token_estimate=512" },
    { label: "min_tokens=100", input: "min_tokens=100" },
    { label: "prompt_tokens: 2048", input: "prompt_tokens: 2048" },
    { label: "completion_tokens: 512", input: "completion_tokens: 512" },
    { label: "cached_tokens=1024", input: "cached_tokens=1024" },
    { label: "JSON max_tokens", input: '{"max_tokens": 4096, "input_tokens": 123}' },
    { label: "compact JSON max_tokens", input: '{"max_tokens":4096,"input_tokens":123}' },
    { label: "tokenization='bpe'", input: "tokenization=bpe" },
    { label: "SSH git URL without password", input: "ssh://git@github.com/org/repo.git" },
    { label: "CLI benign flags", input: "python3 tools/verify.py --strict-schema --max-tokens 4096" },
    { label: "CLI flag --password followed by another flag", input: "tool --password --help" },
    { label: "mysql interactive -p with space (database name)", input: "mysql -u root -p appdb" },
    { label: "mkdir -p path", input: "mkdir -p dist/out/nested" },
    { label: "docker -p port mapping", input: "docker run -p 8080:80 nginx" },
    { label: "benign prose Cookie: required", input: "Cookie: required for session affinity" },
    { label: "curl --cookie jar filename without equals", input: "curl --cookie cookies.txt https://example.com" },
    { label: "git checkout -b branch name", input: "git checkout -b feature/my-branch" },
    { label: "URL without credentials plus email later", input: "https://example.com:8080/docs contact alice@example.com" },
    // Review 6a H4 nearby non-secrets
    { label: "normal redis URL with port", input: "redis://cache.internal:6379/0" },
    { label: "normal http URL with port", input: "http://localhost:8080/api/v1" },
    { label: "normal postgres URL with port", input: "postgres://db.internal:5432/app" },
    { label: "benign CLI --timeout=30", input: "cli --timeout=30 --retries=3" },
    { label: "benign CLI --max-tokens=4096", input: "cli --max-tokens=4096 --output=json" },
    { label: "benign comma-separated key=value colors=red,green", input: "colors=red,green" },
    { label: "benign comma-separated tags", input: "tags=alpha,beta,gamma" },
    { label: "Bearer word in prose", input: "Use a Bearer token in the Authorization header when calling the API." },
    { label: "Bearer vs Basic in prose", input: "The Bearer scheme is preferred over Basic authentication." },
  ];

  it(`verifies >= 70 redaction cases (${mustRedactCases.length} must-redact, ${mustNotRedactCases.length} must-not-redact)`, () => {
    expect(mustRedactCases.length + mustNotRedactCases.length).toBeGreaterThanOrEqual(70);

    for (const tc of mustRedactCases) {
      const res = redactSecrets(tc.input);
      expect(res.matched.length, `expected redaction for [${tc.label}]: ${tc.input}`).toBeGreaterThan(0);
      expect(res.content, `secret leaked for [${tc.label}]`).not.toContain(tc.secretFragment);
      expect(res.content, `expected [redacted] marker for [${tc.label}]`).toContain("[redacted]");
      // Redaction must be idempotent (never double-brackets or corrupts [redacted] on a second pass).
      const twice = redactSecrets(res.content);
      expect(twice.content, `non-idempotent redaction for [${tc.label}]`).toBe(res.content);
      expect(twice.matched, `second pass unexpectedly matched for [${tc.label}]`).toEqual([]);
    }

    // Scheme word may remain while token is redacted in `<secret-key>: Bearer <token>`.
    expect(redactSecrets("access_token: Bearer OpaqueBearerSecret88").content).toBe("access_token: Bearer [redacted]");
    expect(redactSecrets("api_key: Basic dXNlcjpwYXNzOTk=").content).toBe("api_key: Basic [redacted]");

    // Also verify anthropic_key is NOT shadowed by openai_key.
    const anthRes = redactSecrets("sk-ant-api03-abcdefghijklmnopqrstuvwxyz123456");
    expect(anthRes.matched).toContain("anthropic_key");

    for (const tc of mustNotRedactCases) {
      const res = redactSecrets(tc.input);
      expect(res.matched, `false positive redaction for [${tc.label}]: ${tc.input}`).toEqual([]);
      expect(res.content, `benign text altered for [${tc.label}]`).toBe(tc.input);
    }
  });

  it("H4 regression (Review 6a Repro 6): redacts all four credential shapes through recall_output preview and query oracle", async () => {
    const redisSecret = "MyRedisSecret99";
    const bearerSecret = "OpaqueBearerSecret88";
    const envTailSecret = "secondHalfSecret77";
    const flagTailSecret = "flagTailSecret66";

    const rawOutput = [
      `REDIS_URL=redis://:${redisSecret}@cache.internal:6379/0`,
      `access_token: Bearer ${bearerSecret}`,
      `DATABASE_PASSWORD=firstHalf,${envTailSecret}`,
      `cli --password=firstFlag,${flagTailSecret} --verbose`,
      "SAFE_URL=http://localhost:8080/health",
      "cli --timeout=30 colors=red,green",
      ...Array.from({ length: 45 }, (_, i) => `padding_row_${i}=ok_filler_content_1234567890`),
    ].join("\n");

    const branch: SessionEntry[] = [
      {
        type: "message",
        id: "e1",
        parentId: null,
        timestamp: "2026-01-01T00:00:00Z",
        message: fauxAssistantMessage([fauxToolCall("bash", { command: "env" }, { id: "tc-1" })]),
      } as SessionEntry,
      {
        type: "message",
        id: "e2",
        parentId: "e1",
        timestamp: "2026-01-01T00:00:01Z",
        message: {
          role: "toolResult",
          toolCallId: "tc-1",
          toolName: "bash",
          content: [{ type: "text", text: rawOutput }],
          isError: false,
          timestamp: 1,
        },
      } as SessionEntry,
    ];

    const tool = createRecallOutputTool();
    const ctx = { sessionManager: { getBranch: () => branch } } as never;

    const preview = await tool.execute("c1", { id: "O01" }, undefined, undefined, ctx);
    const previewText = preview.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");

    expect(previewText).not.toContain(redisSecret);
    expect(previewText).not.toContain(bearerSecret);
    expect(previewText).not.toContain(envTailSecret);
    expect(previewText).not.toContain(flagTailSecret);
    expect(previewText).toContain("redis://[redacted]@cache.internal:6379/0");
    expect(previewText).toContain("access_token: Bearer [redacted]");
    expect(previewText).toContain("SAFE_URL=http://localhost:8080/health");
    expect(previewText).toContain("cli --timeout=30 colors=red,green");

    for (const secret of [redisSecret, bearerSecret, envTailSecret, flagTailSecret]) {
      const probe = await tool.execute(`q-${secret}`, { id: "O01", query: secret }, undefined, undefined, ctx);
      expect((probe.details as { matches: number }).matches, `query oracle matched ${secret}`).toBe(0);
    }
  });
});
