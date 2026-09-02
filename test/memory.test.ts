import { mkdir, mkdtemp, open, readFile, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { gatherContext } from "../src/context-engine/gather.js";
import { ContextPacketBuilder, createContextCandidate } from "../src/context-engine/context-packet.js";
import { SessionArchiveIndex } from "../src/memory/archive-index.js";
import { KnowledgeIndex } from "../src/memory/knowledge-index.js";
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
    expect(store.searchArchive("p", "packet rebuilt")).toHaveLength(1);
    store.close();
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

    const compact = () => handlers.session_before_compact?.({
      preparation: { messagesToSummarize: [message("work")], turnPrefixMessages: [] }, signal: undefined,
    });

    await compact();
    expect(calls).toBe(0);

    handlers.input?.({ text: "go" });
    await compact();
    expect(calls).toBe(1);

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
    const runner = { complete: async () => { throw new Error("Memory model call timed out after 60000ms"); } };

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
        projectId, taskId: "task-1", role: "orchestrator", query, candidates,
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
