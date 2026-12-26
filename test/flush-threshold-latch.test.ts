import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EMPTY_USAGE } from "../src/agent-runtime/results.js";
import { DEFAULT_FLUSH_CONFIG } from "../src/memory/flush.js";
import { createFlushExtension, type FlushEvent } from "../src/memory/flush-extension.js";
import { MemoryRunnerCancelledError } from "../src/memory/memory-runner.js";
import { MemoryStore } from "../src/memory/memory-store.js";

const tempDirs: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "context-agent-flush-latch-"));
  tempDirs.push(dir);
  return dir;
}

interface Handlers {
  [key: string]: (event: unknown, ctx?: unknown) => unknown;
}

function fakePi(handlers: Handlers) {
  return {
    on: (event: string, handler: (event: unknown, ctx?: unknown) => unknown) => {
      handlers[event] = handler;
    },
  } as never;
}

function assistant(text: string) {
  return { role: "assistant", content: [{ type: "text", text }], timestamp: Date.now() };
}

function userMsg(text: string) {
  return { role: "user", content: text, timestamp: Date.now() };
}

// With contextWindow=100_000, reserveTokens=16_000, softThresholdTokens=4_000:
// compactionThreshold = 84_000, band starts at 80_000.
const BELOW_BAND_CTX = { getContextUsage: () => ({ tokens: 70_000, contextWindow: 100_000, percent: 70 }) };
const IN_BAND_CTX = { getContextUsage: () => ({ tokens: 81_000, contextWindow: 100_000, percent: 81 }) };

describe("createFlushExtension threshold latch", () => {
  it("fires exactly one threshold flush across N consecutive in-band turn_ends, then re-arms after session_compact", async () => {
    const root = await makeTempDir();
    const store = new MemoryStore(root, "/project");
    await store.ensureScaffold();

    const events: FlushEvent[] = [];
    const seenInputs: string[] = [];
    const pending: Array<Promise<unknown>> = [];
    const runner = {
      complete: async (_system: string, userMessage: string) => {
        seenInputs.push(userMessage);
        return { text: `## Notes\n- batch ${seenInputs.length}`, usage: { ...EMPTY_USAGE, modelCalls: 1 } };
      },
    };

    const handlers: Handlers = {};
    createFlushExtension({
      store,
      runner: runner as never,
      sessionId: "s-latch-1",
      reserveTokens: 16_000,
      config: { ...DEFAULT_FLUSH_CONFIG, idleTimeoutMs: undefined },
      onFlush: (e) => events.push(e),
      track: (p) => {
        pending.push(p);
        return p;
      },
    })(fakePi(handlers));

    // 5 consecutive turn_ends inside the threshold band -> only 1 threshold flush.
    for (let i = 1; i <= 5; i += 1) {
      handlers.input?.({ text: `turn ${i}` });
      handlers.turn_end?.({ message: assistant(`reply ${i}`), toolResults: [] }, IN_BAND_CTX);
    }
    await Promise.all(pending.splice(0));

    expect(events.map((e) => e.trigger)).toEqual(["threshold"]);
    expect(seenInputs).toHaveLength(1);

    // Completed compaction re-arms the latch.
    handlers.session_compact?.({ reason: "threshold", fromExtension: false, willRetry: false });

    // Next 3 in-band turn_ends -> exactly 1 more threshold flush.
    for (let i = 6; i <= 8; i += 1) {
      handlers.input?.({ text: `turn ${i}` });
      handlers.turn_end?.({ message: assistant(`reply ${i}`), toolResults: [] }, IN_BAND_CTX);
    }
    await Promise.all(pending.splice(0));

    expect(events.map((e) => e.trigger)).toEqual(["threshold", "threshold"]);
    expect(seenInputs).toHaveLength(2);
  });

  it("re-arms the threshold latch on session_start and session_tree", async () => {
    const root = await makeTempDir();
    const store = new MemoryStore(root, "/project");
    await store.ensureScaffold();

    const triggers: string[] = [];
    const pending: Array<Promise<unknown>> = [];
    const runner = {
      complete: async () => ({ text: "## Notes\n- item", usage: { ...EMPTY_USAGE, modelCalls: 1 } }),
    };

    const handlers: Handlers = {};
    createFlushExtension({
      store,
      runner: runner as never,
      sessionId: "s-rearm",
      reserveTokens: 16_000,
      config: { ...DEFAULT_FLUSH_CONFIG, idleTimeoutMs: undefined },
      onFlush: (e) => triggers.push(e.trigger),
      track: (p) => {
        pending.push(p);
        return p;
      },
    })(fakePi(handlers));

    handlers.input?.({ text: "a" });
    handlers.turn_end?.({ message: assistant("r1"), toolResults: [] }, IN_BAND_CTX);
    handlers.turn_end?.({ message: assistant("r2"), toolResults: [] }, IN_BAND_CTX);
    await Promise.all(pending.splice(0));
    expect(triggers).toEqual(["threshold"]);

    handlers.session_tree?.({ newLeafId: "leaf-2", oldLeafId: "leaf-1" });
    handlers.turn_end?.({ message: assistant("r3"), toolResults: [] }, IN_BAND_CTX);
    handlers.turn_end?.({ message: assistant("r4"), toolResults: [] }, IN_BAND_CTX);
    await Promise.all(pending.splice(0));
    expect(triggers).toEqual(["threshold", "threshold"]);

    handlers.session_start?.({ reason: "reload" });
    handlers.turn_end?.({ message: assistant("r5"), toolResults: [] }, IN_BAND_CTX);
    await Promise.all(pending.splice(0));
    expect(triggers).toEqual(["threshold", "threshold", "threshold"]);
  });

  it("does not flush or consume the latch when below the band, and fires once when entering the band", async () => {
    const root = await makeTempDir();
    const store = new MemoryStore(root, "/project");
    await store.ensureScaffold();

    const triggers: string[] = [];
    const pending: Array<Promise<unknown>> = [];
    const runner = {
      complete: async () => ({ text: "## Notes\n- entered band", usage: { ...EMPTY_USAGE, modelCalls: 1 } }),
    };

    const handlers: Handlers = {};
    createFlushExtension({
      store,
      runner: runner as never,
      sessionId: "s-below",
      reserveTokens: 16_000,
      config: { ...DEFAULT_FLUSH_CONFIG, idleTimeoutMs: undefined },
      onFlush: (e) => triggers.push(e.trigger),
      track: (p) => {
        pending.push(p);
        return p;
      },
    })(fakePi(handlers));

    // Three turns below the band -> zero threshold flushes, latch untouched.
    for (let i = 1; i <= 3; i += 1) {
      handlers.input?.({ text: `early ${i}` });
      handlers.turn_end?.({ message: assistant(`early reply ${i}`), toolResults: [] }, BELOW_BAND_CTX);
    }
    await Promise.all(pending.splice(0));
    expect(triggers).toEqual([]);

    // Now enter the band -> exactly one threshold flush.
    handlers.input?.({ text: "in band 1" });
    handlers.turn_end?.({ message: assistant("in band reply 1"), toolResults: [] }, IN_BAND_CTX);
    handlers.input?.({ text: "in band 2" });
    handlers.turn_end?.({ message: assistant("in band reply 2"), toolResults: [] }, IN_BAND_CTX);
    await Promise.all(pending.splice(0));

    expect(triggers).toEqual(["threshold"]);
  });

  it("does not lose messages when a threshold flush fails: compaction flush picks them up", async () => {
    const root = await makeTempDir();
    const store = new MemoryStore(root, "/project");
    await store.ensureScaffold();

    const events: FlushEvent[] = [];
    const seenInputs: string[] = [];
    const pending: Array<Promise<unknown>> = [];
    let call = 0;
    const runner = {
      complete: async (_system: string, userMessage: string) => {
        call += 1;
        seenInputs.push(userMessage);
        if (call === 1) {
          throw new Error("503 Service unavailable");
        }
        return { text: "## Notes\n- recovered SECRET_FACT_ALPHA and FACT_BETA", usage: { ...EMPTY_USAGE, modelCalls: 1 } };
      },
    };

    const handlers: Handlers = {};
    createFlushExtension({
      store,
      runner: runner as never,
      sessionId: "s-fail-compact",
      reserveTokens: 16_000,
      config: { ...DEFAULT_FLUSH_CONFIG, idleTimeoutMs: undefined },
      onFlush: (e) => events.push(e),
      track: (p) => {
        pending.push(p);
        return p;
      },
    })(fakePi(handlers));

    // Turn 1 triggers threshold flush which fails; Turn 2 is latched (no second threshold flush).
    handlers.input?.({ text: "discover SECRET_FACT_ALPHA" });
    handlers.turn_end?.({ message: assistant("found SECRET_FACT_ALPHA"), toolResults: [] }, IN_BAND_CTX);
    await Promise.all(pending.splice(0));

    handlers.input?.({ text: "discover FACT_BETA" });
    handlers.turn_end?.({ message: assistant("found FACT_BETA"), toolResults: [] }, IN_BAND_CTX);
    await Promise.all(pending.splice(0));

    expect(events).toHaveLength(1);
    expect(events[0]!.trigger).toBe("threshold");
    expect(events[0]!.status).toContain("failed:");

    // Compaction arrives: because the threshold flush failed, flushedRevision did not advance,
    // so the compaction flush runs and receives all discarded messages.
    await handlers.session_before_compact?.({
      preparation: {
        messagesToSummarize: [
          userMsg("discover SECRET_FACT_ALPHA"),
          assistant("found SECRET_FACT_ALPHA"),
          userMsg("discover FACT_BETA"),
          assistant("found FACT_BETA"),
        ],
        turnPrefixMessages: [],
      },
      signal: undefined,
    });

    expect(events.map((e) => e.trigger)).toEqual(["threshold", "compaction"]);
    expect(events[1]!.status).toBe("accepted");
    expect(seenInputs[1]).toContain("SECRET_FACT_ALPHA");
    expect(seenInputs[1]).toContain("FACT_BETA");
    const notes = await store.listSessionNotes();
    expect(notes).toHaveLength(1);
    expect(notes[0]!.content).toContain("SECRET_FACT_ALPHA");
  });

  it("does not lose messages when a threshold flush times out: shutdown flush picks up all unflushed turns", async () => {
    const root = await makeTempDir();
    const store = new MemoryStore(root, "/project");
    await store.ensureScaffold();

    const events: FlushEvent[] = [];
    const seenInputs: string[] = [];
    const pending: Array<Promise<unknown>> = [];
    let call = 0;
    const runner = {
      complete: async (_system: string, userMessage: string) => {
        call += 1;
        seenInputs.push(userMessage);
        if (call === 1) {
          throw new MemoryRunnerCancelledError("Memory flush timed out after 30000ms", { ...EMPTY_USAGE });
        }
        return { text: "## Notes\n- captured on shutdown", usage: { ...EMPTY_USAGE, modelCalls: 1 } };
      },
    };

    const handlers: Handlers = {};
    createFlushExtension({
      store,
      runner: runner as never,
      sessionId: "s-timeout-shutdown",
      reserveTokens: 16_000,
      config: { ...DEFAULT_FLUSH_CONFIG, idleTimeoutMs: undefined },
      onFlush: (e) => events.push(e),
      track: (p) => {
        pending.push(p);
        return p;
      },
    })(fakePi(handlers));

    handlers.input?.({ text: "first turn MARKER_ONE" });
    handlers.turn_end?.({ message: assistant("reply MARKER_ONE"), toolResults: [] }, IN_BAND_CTX);
    await Promise.all(pending.splice(0));

    handlers.input?.({ text: "second turn MARKER_TWO" });
    handlers.turn_end?.({ message: assistant("reply MARKER_TWO"), toolResults: [] }, IN_BAND_CTX);
    await Promise.all(pending.splice(0));

    expect(events).toHaveLength(1);
    expect(events[0]!.status).toContain("cancelled:");

    // Shutdown arrives without compaction -> shutdown flush must still receive BOTH turns!
    handlers.session_shutdown?.({});
    await Promise.all(pending.splice(0));

    expect(events.map((e) => e.trigger)).toEqual(["threshold", "shutdown"]);
    expect(events[1]!.status).toBe("accepted");
    expect(seenInputs[1]).toContain("MARKER_ONE");
    expect(seenInputs[1]).toContain("MARKER_TWO");
  });

  it("does not queue another threshold flush while the first threshold flush is still in flight", async () => {
    const root = await makeTempDir();
    const store = new MemoryStore(root, "/project");
    await store.ensureScaffold();

    let releaseFirst!: () => void;
    const firstBlocked = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const events: FlushEvent[] = [];
    const pending: Array<Promise<unknown>> = [];
    let calls = 0;

    const runner = {
      complete: async () => {
        calls += 1;
        if (calls === 1) await firstBlocked;
        return { text: "## Notes\n- ok", usage: { ...EMPTY_USAGE, modelCalls: 1 } };
      },
    };

    const handlers: Handlers = {};
    createFlushExtension({
      store,
      runner: runner as never,
      sessionId: "s-inflight",
      reserveTokens: 16_000,
      config: { ...DEFAULT_FLUSH_CONFIG, idleTimeoutMs: undefined },
      onFlush: (e) => events.push(e),
      track: (p) => {
        pending.push(p);
        return p;
      },
    })(fakePi(handlers));

    handlers.input?.({ text: "t1" });
    handlers.turn_end?.({ message: assistant("a1"), toolResults: [] }, IN_BAND_CTX);
    // First flush is still in flight; emit 3 more in-band turn_ends.
    handlers.input?.({ text: "t2" });
    handlers.turn_end?.({ message: assistant("a2"), toolResults: [] }, IN_BAND_CTX);
    handlers.input?.({ text: "t3" });
    handlers.turn_end?.({ message: assistant("a3"), toolResults: [] }, IN_BAND_CTX);

    releaseFirst();
    await Promise.all(pending.splice(0));

    expect(calls).toBe(1);
    expect(events.map((e) => e.trigger)).toEqual(["threshold"]);
  });

  it("keeps idle and shutdown triggers unaffected for messages arriving after the threshold latch", async () => {
    vi.useFakeTimers();
    const root = await makeTempDir();
    const store = new MemoryStore(root, "/project");
    await store.ensureScaffold();

    const triggers: string[] = [];
    const seenInputs: string[] = [];
    const pending: Array<Promise<unknown>> = [];
    const runner = {
      complete: async (_system: string, userMessage: string) => {
        seenInputs.push(userMessage);
        return { text: `## Notes\n- flush ${seenInputs.length}`, usage: { ...EMPTY_USAGE, modelCalls: 1 } };
      },
    };

    const handlers: Handlers = {};
    createFlushExtension({
      store,
      runner: runner as never,
      sessionId: "s-idle-shutdown",
      reserveTokens: 16_000,
      config: { ...DEFAULT_FLUSH_CONFIG, idleTimeoutMs: 500 },
      onFlush: (e) => triggers.push(e.trigger),
      track: (p) => {
        pending.push(p);
        return p;
      },
    })(fakePi(handlers));

    // Turn 1 triggers threshold flush.
    handlers.message_end?.({ message: userMsg("initial work") });
    handlers.turn_end?.({ message: assistant("initial reply"), toolResults: [] }, IN_BAND_CTX);
    await Promise.all(pending.splice(0));
    expect(triggers).toEqual(["threshold"]);

    // Turn 2 is latched (no threshold flush), so it arms the idle timer.
    handlers.message_end?.({ message: userMsg("post-threshold idle fact") });
    handlers.turn_end?.({ message: assistant("saved idle fact"), toolResults: [] }, IN_BAND_CTX);
    expect(triggers).toEqual(["threshold"]);

    await vi.advanceTimersByTimeAsync(600);
    await Promise.all(pending.splice(0));
    expect(triggers).toEqual(["threshold", "idle"]);
    expect(seenInputs[1]).toContain("post-threshold idle fact");

    // Turn 3 is also latched; shutdown still picks it up.
    handlers.message_end?.({ message: userMsg("final shutdown fact") });
    handlers.turn_end?.({ message: assistant("saved shutdown fact"), toolResults: [] }, IN_BAND_CTX);
    handlers.session_shutdown?.({});
    await Promise.all(pending.splice(0));

    expect(triggers).toEqual(["threshold", "idle", "shutdown"]);
    expect(seenInputs[2]).toContain("final shutdown fact");
  });

  it("M5 (i) regression (Review 6a Repro 10a): resumed session threshold flush does not cause compaction to skip pre-resume messagesToSummarize", async () => {
    const root = await makeTempDir();
    const store = new MemoryStore(root, "/project");
    await store.ensureScaffold();

    const seenInputs: string[] = [];
    const events: FlushEvent[] = [];
    const pending: Array<Promise<unknown>> = [];
    const handlers: Handlers = {};
    createFlushExtension({
      store,
      sessionId: "s-m5-resume",
      reserveTokens: 16_000,
      config: { ...DEFAULT_FLUSH_CONFIG, idleTimeoutMs: undefined },
      onFlush: (e) => events.push(e),
      track: (p) => {
        pending.push(p);
        return p;
      },
      runner: {
        complete: async (_s: string, u: string) => {
          seenInputs.push(u);
          return { text: `## Notes\n- batch ${seenInputs.length}`, usage: { ...EMPTY_USAGE, modelCalls: 1 } };
        },
      } as never,
    })(fakePi(handlers));

    // Resumed session: 1 post-resume turn hits threshold band and flushes cleanly.
    const resumedUser = userMsg("resumed turn 1");
    const resumedReply = assistant("reply 1");
    handlers.message_end?.({ message: resumedUser });
    handlers.message_end?.({ message: resumedReply });
    handlers.turn_end?.({ message: resumedReply, toolResults: [] }, IN_BAND_CTX);
    await Promise.all(pending.splice(0));
    expect(seenInputs).toHaveLength(1);
    expect(seenInputs[0]).toContain("resumed turn 1");

    // Compaction arrives immediately with pre-resume history + resumed turn 1.
    await handlers.session_before_compact?.({
      preparation: {
        messagesToSummarize: [
          { role: "user", content: "PRE_RESUME_IMPORTANT_WORK_NEVER_FLUSHED", timestamp: 1 },
          assistant("discovered critical architecture fact"),
          resumedUser,
          resumedReply,
        ],
        turnPrefixMessages: [],
      },
      signal: undefined,
    });

    expect(events.map((e) => e.trigger)).toEqual(["threshold", "compaction"]);
    expect(seenInputs).toHaveLength(2);
    expect(seenInputs[1]).toContain("PRE_RESUME_IMPORTANT_WORK_NEVER_FLUSHED");
    expect(seenInputs[1]).toContain("discovered critical architecture fact");
    // Already-flushed post-resume turn must NOT be re-flushed!
    expect(seenInputs[1]).not.toContain("resumed turn 1");
    expect(seenInputs[1]).not.toContain("reply 1");
  });

  it("M5 (ii) regression (Review 6a Repro 10b): failed threshold flush leaves content pending and arms the idle timer for recovery", async () => {
    vi.useFakeTimers();
    const root = await makeTempDir();
    const store = new MemoryStore(root, "/project");
    await store.ensureScaffold();

    const events: FlushEvent[] = [];
    const seenInputs: string[] = [];
    const pending: Array<Promise<unknown>> = [];
    const handlers: Handlers = {};
    let calls = 0;
    createFlushExtension({
      store,
      sessionId: "s-m5-idle-retry",
      reserveTokens: 16_000,
      config: { ...DEFAULT_FLUSH_CONFIG, idleTimeoutMs: 500 },
      onFlush: (e) => events.push(e),
      track: (p) => {
        pending.push(p);
        return p;
      },
      runner: {
        complete: async (_sys: string, userMsg: string) => {
          calls += 1;
          seenInputs.push(userMsg);
          if (calls === 1) throw new Error("503 Service unavailable");
          return { text: "## Notes\n- recovered on idle", usage: { ...EMPTY_USAGE, modelCalls: 1 } };
        },
      } as never,
    })(fakePi(handlers));

    handlers.message_end?.({ message: userMsg("turn that fails threshold flush") });
    handlers.turn_end?.({ message: assistant("important answer"), toolResults: [] }, IN_BAND_CTX);
    await Promise.all(pending.splice(0));
    expect(events).toHaveLength(1);
    expect(events[0]!.trigger).toBe("threshold");
    expect(events[0]!.status).toContain("failed:");

    // User pauses past idleTimeoutMs -> idle flush fires automatically and recovers Turn 1!
    await vi.advanceTimersByTimeAsync(1_000);
    await Promise.all(pending.splice(0));
    expect(calls).toBe(2);
    expect(events.map((e) => e.trigger)).toEqual(["threshold", "idle"]);
    expect(events[1]!.status).toBe("accepted");
    expect(seenInputs[1]).toContain("turn that fails threshold flush");
    expect(seenInputs[1]).toContain("important answer");
  });

  it("M5 (iii) kept-tail gap: messages Pi keeps during compaction remain pending for subsequent shutdown or idle flush", async () => {
    vi.useFakeTimers();
    const root = await makeTempDir();
    const store = new MemoryStore(root, "/project");
    await store.ensureScaffold();

    // Case A: shutdown immediately after compaction (no further turns) flushes ONLY the kept tail.
    const seenA: string[] = [];
    const triggersA: string[] = [];
    const pendingA: Array<Promise<unknown>> = [];
    const handlersA: Handlers = {};
    createFlushExtension({
      store,
      sessionId: "s-m5-tail-shutdown",
      reserveTokens: 16_000,
      config: { ...DEFAULT_FLUSH_CONFIG, idleTimeoutMs: undefined },
      onFlush: (e) => triggersA.push(e.trigger),
      track: (p) => {
        pendingA.push(p);
        return p;
      },
      runner: {
        complete: async (_s: string, u: string) => {
          seenA.push(u);
          return { text: `## Notes\n- batch ${seenA.length}`, usage: { ...EMPTY_USAGE, modelCalls: 1 } };
        },
      } as never,
    })(fakePi(handlersA));

    const u1 = { role: "user", content: [{ type: "text", text: "DISCARDED_TURN_1" }], timestamp: 1 };
    const a1 = assistant("DISCARDED_REPLY_1");
    const u2 = { role: "user", content: [{ type: "text", text: "KEPT_TAIL_TURN_2" }], timestamp: 2 };
    const a2 = assistant("KEPT_TAIL_REPLY_2");

    handlersA.input?.({ text: "DISCARDED_TURN_1" });
    handlersA.message_end?.({ message: u1 });
    handlersA.message_end?.({ message: a1 });
    handlersA.turn_end?.({ message: a1, toolResults: [] }, BELOW_BAND_CTX);

    handlersA.input?.({ text: "KEPT_TAIL_TURN_2" });
    handlersA.message_end?.({ message: u2 });
    handlersA.message_end?.({ message: a2 });
    handlersA.turn_end?.({ message: a2, toolResults: [] }, BELOW_BAND_CTX);

    // Compaction discards Turn 1 and keeps Turn 2.
    await handlersA.session_before_compact?.({
      preparation: {
        messagesToSummarize: [u1, a1],
        turnPrefixMessages: [],
      },
      signal: undefined,
    });
    handlersA.session_compact?.({ reason: "threshold", fromExtension: false, willRetry: false });

    // User exits immediately with no further turn.
    handlersA.session_shutdown?.({});
    await Promise.all(pendingA.splice(0));

    expect(triggersA).toEqual(["compaction", "shutdown"]);
    expect(seenA[0]).toContain("DISCARDED_TURN_1");
    expect(seenA[0]).not.toContain("KEPT_TAIL_TURN_2");
    expect(seenA[1]).toContain("KEPT_TAIL_TURN_2");
    expect(seenA[1]).toContain("KEPT_TAIL_REPLY_2");
    expect(seenA[1]).not.toContain("DISCARDED_TURN_1");

    // Case B: idle after compaction (no further turns) flushes ONLY the kept tail.
    const seenB: string[] = [];
    const triggersB: string[] = [];
    const pendingB: Array<Promise<unknown>> = [];
    const handlersB: Handlers = {};
    createFlushExtension({
      store,
      sessionId: "s-m5-tail-idle",
      reserveTokens: 16_000,
      config: { ...DEFAULT_FLUSH_CONFIG, idleTimeoutMs: 500 },
      onFlush: (e) => triggersB.push(e.trigger),
      track: (p) => {
        pendingB.push(p);
        return p;
      },
      runner: {
        complete: async (_s: string, u: string) => {
          seenB.push(u);
          return { text: `## Notes\n- batch ${seenB.length}`, usage: { ...EMPTY_USAGE, modelCalls: 1 } };
        },
      } as never,
    })(fakePi(handlersB));

    const oldUser = userMsg("OLD_TURN");
    const oldReply = assistant("OLD_REPLY");
    const keptUser = userMsg("KEPT_IDLE_TAIL");
    const keptReply = assistant("KEPT_IDLE_REPLY");
    handlersB.message_end?.({ message: oldUser });
    handlersB.message_end?.({ message: oldReply });
    handlersB.turn_end?.({ message: oldReply, toolResults: [] }, BELOW_BAND_CTX);
    handlersB.message_end?.({ message: keptUser });
    handlersB.message_end?.({ message: keptReply });
    handlersB.turn_end?.({ message: keptReply, toolResults: [] }, BELOW_BAND_CTX);

    await handlersB.session_before_compact?.({
      preparation: {
        messagesToSummarize: [oldUser, oldReply],
        turnPrefixMessages: [],
      },
      signal: undefined,
    });
    handlersB.session_compact?.({ reason: "threshold", fromExtension: false, willRetry: false });

    await vi.advanceTimersByTimeAsync(600);
    await Promise.all(pendingB.splice(0));

    expect(triggersB).toEqual(["compaction", "idle"]);
    expect(seenB[1]).toContain("KEPT_IDLE_TAIL");
    expect(seenB[1]).not.toContain("OLD_TURN");
  });

  it("M5 model_select re-arms the threshold latch and normal path flushes every message exactly once", async () => {
    const root = await makeTempDir();
    const store = new MemoryStore(root, "/project");
    await store.ensureScaffold();

    const seenInputs: string[] = [];
    const triggers: string[] = [];
    const pending: Array<Promise<unknown>> = [];
    const handlers: Handlers = {};
    createFlushExtension({
      store,
      sessionId: "s-m5-once",
      reserveTokens: 16_000,
      config: { ...DEFAULT_FLUSH_CONFIG, idleTimeoutMs: undefined },
      onFlush: (e) => triggers.push(e.trigger),
      track: (p) => {
        pending.push(p);
        return p;
      },
      runner: {
        complete: async (_s: string, u: string) => {
          seenInputs.push(u);
          return { text: `## Notes\n- batch ${seenInputs.length}`, usage: { ...EMPTY_USAGE, modelCalls: 1 } };
        },
      } as never,
    })(fakePi(handlers));

    // Turn 1: flushed via threshold (exact object refs via message_end).
    const u1 = { role: "user", content: [{ type: "text", text: "UNIQUE_T1" }], timestamp: 1 };
    const a1 = assistant("UNIQUE_A1");
    handlers.input?.({ text: "UNIQUE_T1" });
    handlers.message_end?.({ message: u1 });
    handlers.message_end?.({ message: a1 });
    handlers.turn_end?.({ message: a1, toolResults: [] }, IN_BAND_CTX);
    await Promise.all(pending.splice(0));

    // Turn 2: latched (no threshold flush yet); user text even repeats "UNIQUE_T1" to test distinct object identity!
    const u2 = { role: "user", content: [{ type: "text", text: "UNIQUE_T1" }], timestamp: 2 };
    const a2 = assistant("UNIQUE_A2");
    handlers.input?.({ text: "UNIQUE_T1" });
    handlers.message_end?.({ message: u2 });
    handlers.message_end?.({ message: a2 });
    handlers.turn_end?.({ message: a2, toolResults: [] }, IN_BAND_CTX);
    await Promise.all(pending.splice(0));

    // Turn 3: kept tail across compaction.
    const u3 = { role: "user", content: [{ type: "text", text: "UNIQUE_T3" }], timestamp: 3 };
    const a3 = assistant("UNIQUE_A3");
    handlers.input?.({ text: "UNIQUE_T3" });
    handlers.message_end?.({ message: u3 });
    handlers.message_end?.({ message: a3 });
    handlers.turn_end?.({ message: a3, toolResults: [] }, IN_BAND_CTX);
    await Promise.all(pending.splice(0));

    // Compaction includes Turn 1 (already flushed) + Turn 2 (unflushed), keeps Turn 3.
    await handlers.session_before_compact?.({
      preparation: {
        messagesToSummarize: [u1, a1, u2, a2],
        turnPrefixMessages: [],
      },
      signal: undefined,
    });

    // Model switch re-arms threshold latch -> Turn 4 triggers threshold flush (flushing Turn 3 + Turn 4).
    handlers.model_select?.({ model: { id: "new-model" }, previousModel: { id: "old-model" }, source: "set" });
    const u4 = { role: "user", content: [{ type: "text", text: "UNIQUE_T4" }], timestamp: 4 };
    const a4 = assistant("UNIQUE_A4");
    handlers.input?.({ text: "UNIQUE_T4" });
    handlers.message_end?.({ message: u4 });
    handlers.message_end?.({ message: a4 });
    handlers.turn_end?.({ message: a4, toolResults: [] }, IN_BAND_CTX);
    await Promise.all(pending.splice(0));

    // Shutdown with everything already flushed -> no extra flush!
    handlers.session_shutdown?.({});
    await Promise.all(pending.splice(0));

    expect(triggers).toEqual(["threshold", "compaction", "threshold"]);
    // Turn 1 flushed once (batch 1)
    expect(seenInputs[0]).toContain("UNIQUE_A1");
    expect(seenInputs[0]).not.toContain("UNIQUE_A2");
    // Turn 2 (including repeated user text!) flushed once (batch 2), Turn 1 NOT repeated
    expect(seenInputs[1]).toContain("UNIQUE_T1");
    expect(seenInputs[1]).toContain("UNIQUE_A2");
    expect(seenInputs[1]).not.toContain("UNIQUE_A1");
    // Turn 3 (kept tail) + Turn 4 flushed once (batch 3 after model_select re-arm)
    expect(seenInputs[2]).toContain("UNIQUE_T3");
    expect(seenInputs[2]).toContain("UNIQUE_A3");
    expect(seenInputs[2]).toContain("UNIQUE_T4");
    expect(seenInputs[2]).toContain("UNIQUE_A4");
    expect(seenInputs[2]).not.toContain("UNIQUE_A1");
    expect(seenInputs[2]).not.toContain("UNIQUE_A2");
  });
});
