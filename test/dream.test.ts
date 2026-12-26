import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { consolidateMemory } from "../src/memory/consolidate.js";
import { dreamMemory, type DreamOutcome } from "../src/memory/dream.js";
import { MemoryStore } from "../src/memory/memory-store.js";
import { createMemoryTools } from "../src/memory/memory-tools.js";
import { TranscriptStore } from "../src/memory/transcripts.js";
import { repairLinks } from "../src/memory/wiki.js";

const directories: string[] = [];
afterEach(async () => Promise.all(directories.splice(0).map((item) => rm(item, { recursive: true, force: true }))));

const CWD = "/work/project";
const HOUR = 3_600_000;

type Line = [role: "user" | "assistant" | "tool", text: string, tool?: string];

async function setup() {
  const root = await mkdtemp(path.join(tmpdir(), "dream-"));
  directories.push(root);
  const sessionsDir = path.join(root, "sessions");
  await mkdir(sessionsDir, { recursive: true });
  const store = new MemoryStore(path.join(root, "memory"), CWD);
  const transcripts = new TranscriptStore({
    sessionsDir, cwd: CWD, excludeSessionId: "live-session",
    forgottenThroughMs: async () => (await store.readEpochInfo("workspace")).lastForgetMs,
  });
  const log = async (id: string, lines: Line[], cwd = CWD, at = Date.now() - HOUR) => {
    const rows = [
      { type: "session", version: 3, id, timestamp: new Date(at).toISOString(), cwd },
      ...lines.map(([role, text, tool], index) => ({
        type: "message", id: `${id}-e${index}`, parentId: null, timestamp: new Date(at + index).toISOString(),
        message: role === "tool"
          ? { role: "toolResult", toolName: tool ?? "bash", content: [{ type: "text", text }] }
          : { role, content: [{ type: "text", text }] },
      })),
    ];
    await writeFile(path.join(sessionsDir, `${id}.jsonl`), `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
  };
  /** Publish pages through a real consolidation. */
  const seed = async (markdown: string) => {
    await store.writeSessionNote("seed", `## Seed\n- ${markdown.length}`);
    const past = new Date(Date.now() - 48 * HOUR);
    await utimes(store.consolidationLockPath, past, past).catch(() => {});
    const outcome = await consolidateMemory({
      store, now: Date.now() + HOUR, config: { enabled: true, minHoursSinceLast: 0, minSessionsSinceLast: 1 },
      complete: async () => markdown,
    });
    expect(outcome.status).toBe("completed");
  };
  const pages = async () => Object.fromEntries((await store.listTopics()).map((topic) => [topic.slug, topic.content]));
  const dream = (replies: Array<object | string>, extra: Partial<Parameters<typeof dreamMemory>[0]> = {}) => {
    const seen: string[] = [];
    const outcome: Promise<DreamOutcome> = dreamMemory({
      store, transcripts, force: true, ...extra,
      complete: async (_system, user) => {
        seen.push(user);
        const reply = replies[Math.min(seen.length, replies.length) - 1]!;
        return typeof reply === "string" ? reply : JSON.stringify(reply);
      },
    });
    return { outcome, seen };
  };
  return { root, sessionsDir, store, transcripts, log, seed, pages, dream };
}

const AUTH = "## Overview\nBase.\n\n## Auth\n<!-- topic: auth -->\n- uses jwt\n- idle limit is 731 seconds\n\n## Database\n<!-- topic: db -->\n- postgres\n- pool size 17";

describe("consolidation keeps topic pages", () => {
  const again = async (store: MemoryStore, reply: string, maxInputChars?: number) => {
    await store.writeSessionNote("next", "## Lint\n- run lint first");
    const past = new Date(Date.now() - 48 * HOUR);
    await utimes(store.consolidationLockPath, past, past);
    let input = "";
    const outcome = await consolidateMemory({
      store, now: Date.now() + 72 * HOUR, maxInputChars,
      config: { enabled: true, minHoursSinceLast: 0, minSessionsSinceLast: 1 },
      complete: async (_system, user) => { input = user; return reply; },
    });
    return { outcome, input };
  };

  it("keeps pages the model did not mention and lists them in the index", async () => {
    const { store, seed, pages } = await setup();
    await seed(AUTH);
    const { input } = await again(store, "## Overview\nBase.\n\n## Lint\n- run lint first");
    expect(input).toContain("731 seconds");
    expect(await pages()).toMatchObject({ auth: expect.stringContaining("731"), db: expect.stringContaining("17") });
    const index = await store.readConsolidated();
    expect(index).toContain("topics/auth.md");
    expect(index).toContain("run lint first");
    expect(index.match(/## Topic Index/g)).toHaveLength(1);
  });

  it("replaces and deletes a shown page only when told to", async () => {
    const { store, seed, pages } = await setup();
    await seed(AUTH);
    const { outcome } = await again(store, "## Overview\nBase.\n\n## Auth\n- uses paseto\n\n<!-- delete-topic: db -->");
    expect(outcome).toMatchObject({ status: "completed", topicsDeleted: ["db"] });
    expect(await pages()).toEqual({ auth: expect.stringContaining("paseto") });
    expect(await store.readConsolidated()).not.toContain("paseto\n");
  });

  it("never overwrites or deletes a page that did not fit in the prompt", async () => {
    const { store, seed, pages } = await setup();
    await seed(`## Overview\nBase.\n\n## Big\n<!-- topic: big -->\n- first fact\n${"- filler line for size\n".repeat(200)}- last fact 4242`);
    const { input } = await again(store, "## Big\n<!-- topic: big -->\n- new fact\n\n<!-- delete-topic: big -->", 4_000);
    expect(input).not.toContain("4242");
    const page = (await pages()).big!;
    expect(page).toContain("4242");
    expect(page).toContain("new fact");
  });

  it("refuses to commit over a page edited by hand during the model call", async () => {
    const { store, seed } = await setup();
    await seed(AUTH);
    await store.writeSessionNote("next", "## Lint\n- x");
    const past = new Date(Date.now() - 48 * HOUR);
    await utimes(store.consolidationLockPath, past, past);
    const outcome = await consolidateMemory({
      store, now: Date.now() + 72 * HOUR, config: { enabled: true, minHoursSinceLast: 0, minSessionsSinceLast: 1 },
      complete: async () => {
        await writeFile(path.join(store.topicsDir, "auth.md"), "## Auth\n- edited by the user\n");
        return "## Lint\n- x";
      },
    });
    expect(outcome.status).toBe("conflict");
    expect((await store.readTopic("auth"))!.content).toContain("edited by the user");
  });
});

describe("transcripts", () => {
  it("searches only this project's earlier sessions, redacted, and honours forget", async () => {
    const { store, transcripts, log } = await setup();
    await log("session-one", [["tool", "port is 8731 key ghp_AAAABBBBCCCCDDDDEEEEFFFFGGGGHHHH"]]);
    await log("other-proj", [["tool", "port is 9999"]], "/work/other");
    await log("live-session", [["tool", "port is 1111"]]);
    const hits = await transcripts.search("port");
    expect(hits.map((hit) => hit.sessionId)).toEqual(["session-one"]);
    expect(hits[0]!.snippet).toContain("8731");
    expect(hits[0]!.snippet).not.toContain("ghp_AAAA");
    expect((await transcripts.read("session-o", "session-one-e0"))?.entries).toHaveLength(1);

    await store.forget("workspace");
    expect(await transcripts.search("port")).toEqual([]);
    expect(await transcripts.read("session-one", "session-one-e0")).toBeUndefined();
  });

  it("exposes the tools, a note the model writes itself, and page backlinks", async () => {
    const { store, transcripts, log, seed } = await setup();
    await log("session-one", [["tool", "deploy needs --cohort amber"]]);
    await seed("## Auth\n<!-- topic: auth -->\n- see [[db]]\n\n## Database\n<!-- topic: db -->\n- postgres");
    const tools = Object.fromEntries(
      createMemoryTools({ store, transcripts, projectId: CWD, sessionId: "s9" }).map((tool) => [tool.name, tool]),
    );
    const run = async (name: string, params: object) =>
      ((await (tools[name]! as { execute: Function }).execute("id", params)) as { content: [{ text: string }] }).content[0].text;
    expect(await run("search_transcripts", { query: "cohort" })).toContain("entry=session-one-e0");
    expect(await run("read_transcript", { session: "session-one", entry: "session-one-e0" })).toContain("--cohort amber");
    expect(await run("get_memory", { topic: "db" })).toContain("Linked from: [[auth]]");
    await run("take_note", { content: "- retry deploys once" });
    expect(await store.readSessionNote("s9")).toContain("retry deploys once");
    await expect(run("take_note", { content: "ghp_AAAABBBBCCCCDDDDEEEEFFFFGGGGHHHH" })).rejects.toThrow(/credentials/);
    const readOnly = createMemoryTools({ store, transcripts, projectId: CWD, sessionId: "r", readOnly: true });
    expect(readOnly.map((tool) => tool.name)).toEqual([
      "search_memory", "get_memory", "search_transcripts", "read_transcript",
    ]);
    const withoutTranscripts = createMemoryTools({ store, projectId: CWD, sessionId: "research", readOnly: true });
    expect(withoutTranscripts.map((tool) => tool.name)).toEqual(["search_memory", "get_memory"]);
  });
});

describe("dreaming", () => {
  it("corrects a wrong note by looking it up in the log", async () => {
    const { store, log, seed, pages, dream } = await setup();
    await seed(AUTH);
    await log("session-one", [
      ["assistant", "The idle limit is 731 seconds."],
      ["tool", "config: idle_limit = 900 seconds"],
    ]);
    const { outcome, seen } = dream([
      { search: ["idle limit"] },
      { edits: [{ op: "write", slug: "auth", title: "Auth", body: "- uses jwt\n- idle limit is 900 seconds, see [[database]]",
        evidence: [{ session: "session-one", entry: "session-one-e1", quote: "idle_limit = 900 seconds" }] }] },
    ]);
    expect(await outcome).toMatchObject({ status: "completed", applied: ["write auth"], rejected: [], rounds: 2 });
    expect(seen[1]).toContain("=== Search: idle limit ===");
    const after = await pages();
    expect(after.auth).toContain("900 seconds");
    expect(after.auth).not.toContain("731");
    expect(after.auth).toContain("_Sources: session-one/session-one-e1 (checked ");
    expect(after.db).toContain("17");
    expect(await store.readConsolidated()).toContain("topics/db.md");
  });

  it("still allows one correction when the last round's edit is rejected, and no more than one", async () => {
    const { log, seed, pages, dream } = await setup();
    await seed(AUTH);
    await log("session-one", [["tool", "config: idle_limit = 900 seconds"]]);
    const edit = (quote: string) => ({ edits: [{ op: "write", slug: "auth", title: "Auth", body: "- uses jwt\n- idle limit is 900 seconds",
      evidence: [{ session: "session-one", entry: "session-one-e0", quote }] }] });
    const lookups = Array.from({ length: 5 }, () => ({ search: ["idle limit"] }));

    const stubborn = dream([...lookups, edit("idle limit 900"), edit("limit 900"), edit("idle_limit = 900 seconds")]);
    expect(await stubborn.outcome).toMatchObject({ applied: [], rounds: 7 });
    expect(stubborn.seen).toHaveLength(7);

    const { outcome, seen } = dream([...lookups, edit("idle limit 900"), edit("idle_limit = 900 seconds")]);
    expect(await outcome).toMatchObject({ status: "completed", applied: ["write auth"], rejected: [], rounds: 7 });
    expect(seen[6]).toContain("=== Rejected edits ===");
    expect(seen[6]).toContain("This is the last round.");
    expect((await pages()).auth).toContain("900 seconds");
  });

  it.each([
    ["the model's own claim", { session: "session-one", entry: "session-one-e0", quote: "idle limit is 731 seconds" }, "- ttl 731", /not proof/],
    ["a memory lookup", { session: "session-one", entry: "session-one-e2", quote: "memory says limit is 555" }, "- ttl 555", /not proof/],
    ["a quote that is not there", { session: "session-one", entry: "session-one-e1", quote: "idle_limit = 901 seconds" }, "- ttl 901", /quote is not in/],
    ["an unknown entry", { session: "session-one", entry: "nope", quote: "idle_limit = 900" }, "- ttl 900", /does not exist/],
    ["an invented value", { session: "session-one", entry: "session-one-e1", quote: "idle_limit = 900 seconds" }, "- ttl 900, pool `max_90`", /not supported/],
    ["a truncated number", { session: "session-one", entry: "session-one-e1", quote: "idle_limit = 900 seconds" }, "- ttl 90", /not supported/],
  ])("rejects an edit resting on %s", async (_name, evidence, body, reason) => {
    const { store, log, pages, seed, dream } = await setup();
    await seed("## Auth\n<!-- topic: auth -->\n- uses jwt");
    await log("session-one", [
      ["assistant", "idle limit is 731 seconds"], ["tool", "idle_limit = 900 seconds"],
      ["tool", "memory says limit is 555", "get_memory"],
    ]);
    const before = await store.readConsolidated();
    const { outcome, seen } = dream([{ edits: [{ op: "write", slug: "auth", title: "Auth", body, evidence: [evidence] }] }]);
    const result = await outcome;
    expect(result).toMatchObject({ status: "unchanged", applied: [], rejected: [{ reason: expect.stringMatching(reason) }] });
    expect(seen[1]).toContain("=== Rejected edits ===");
    expect(await store.readConsolidated()).toBe(before);
    expect((await pages()).auth).toContain("jwt");
  });

  it("dates a fact only with the day of a quoted entry, and never lets a day vouch for another number", async () => {
    const { log, pages, dream } = await setup();
    const at = Date.parse("2026-12-20T10:00:00Z");
    await log("session-early", [["tool", "make test passes with TIDE=1"]], CWD, at);
    await log("session-later", [["tool", "make test passes without TIDE"]], CWD, at + 72 * HOUR);
    const early = { session: "session-early", entry: "session-early-e0", quote: "make test passes with TIDE=1" };
    const later = { session: "session-later", entry: "session-later-e0", quote: "make test passes without TIDE" };
    const write = (body: string, evidence: object[]) => ({ edits: [{ op: "write", slug: "tests", title: "Tests", body, evidence }] });
    const reject = async (body: string, evidence: object[], reason: string) =>
      expect(await dream([write(body, evidence)]).outcome).toMatchObject({ applied: [], rejected: [{ reason: expect.stringContaining(reason) }] });

    await reject("- needs `TIDE=1` (seen 2026-12-23)", [early], "2026-12-23");
    await reject("- needs `TIDE=1` (seen 2026-12-20), at most 20 retries", [early], "cited entries: 20");

    const first = dream([write("- needs `TIDE=1` (seen 2026-12-20)", [early])]);
    expect(await first.outcome).toMatchObject({ applied: ["write tests"], rejected: [] });
    expect(first.seen[0]).toContain("-- 2026-12-20 --");
    expect(first.seen[0]).toContain("-- 2026-12-23 --");

    // The page now holds a day and a dated footer; neither supports a loose number or another day.
    const checked = new Date().toISOString().slice(0, 10);
    expect((await pages()).tests).toContain(`(checked ${checked})`);
    await reject("- needs `TIDE=1` (seen 2026-12-20), at most 20 retries", [later], "cited entries: 20");
    await reject(`- needs \`TIDE=1\` (seen ${checked})`, [later], checked);

    const body = "- no longer needs `TIDE=1` (2026-12-23; needed on 2026-12-20)";
    expect(await dream([write(body, [later])]).outcome).toMatchObject({ applied: ["write tests"], rejected: [] });
    expect((await pages()).tests).toContain(body);
  });

  it("shows the day of each entry it looks up", async () => {
    const { log, dream } = await setup();
    await log("session-early", [["tool", "make test passes with TIDE=1"]], CWD, Date.parse("2026-12-20T10:00:00Z"));
    const { outcome, seen } = dream([
      { search: ["TIDE"], read: [{ session: "session-early", entry: "session-early-e0" }] },
      { edits: [] },
    ]);
    await outcome;
    expect(seen[1]).toContain("entry=session-early-e0 2026-12-20 [tool]");
    expect(seen[1]).toContain("=== Entry session-early/session-early-e0 ===\n2026-12-20 [tool]");
  });

  it("merges pages without evidence but not with new facts, and repoints links to the merged page", async () => {
    const { log, seed, pages, dream } = await setup();
    await seed(`${AUTH}\n\n## Login\n<!-- topic: login -->\n- login issues a token`);
    await log("session-one", [["user", "please tidy up"]]);
    const merge = (body: string) => ({ edits: [{ op: "write", slug: "auth", title: "Auth", body, mergedFrom: ["auth", "login"] }] });
    expect(await dream([merge("- jwt with ttl 12")]).outcome).toMatchObject({ status: "unchanged" });
    expect(await dream([merge("- login issues a jwt with ttl 731 seconds")]).outcome).toMatchObject({ status: "completed" });
    const after = await pages();
    expect(Object.keys(after).sort()).toEqual(["auth", "db"]);
    expect(after.auth).not.toContain("checked");
  });

  it("gates on new sessions, remembers what it reviewed, and forgets that on forget", async () => {
    const { store, log, dream } = await setup();
    expect(await dream([{ edits: [] }], { force: false }).outcome).toMatchObject({ status: "skipped", reason: "no session logs" });
    for (const id of ["session-a", "session-b"]) await log(id, [["user", "hello there"]]);
    expect(await dream([{ edits: [] }], { force: false }).outcome).toMatchObject({ status: "skipped", reason: "new sessions 2/3" });
    await log("session-c", [["user", "hello there"]]);
    expect(await dream([{ edits: [] }], { force: false }).outcome).toMatchObject({ status: "unchanged", sessionsReviewed: 3 });
    expect(await dream([{ edits: [] }], { force: false }).outcome).toMatchObject({ status: "skipped", reason: "new sessions 0/3" });
    expect(await readFile(store.dreamStateFile, "utf8")).toContain("session-a");
    await store.forget("workspace");
    await expect(readFile(store.dreamStateFile, "utf8")).rejects.toThrow();
  });

  it("writes nothing in preview, on a forget mid-pass, or without a usable reply", async () => {
    const { store, log, seed, pages, dream } = await setup();
    await seed(AUTH);
    await log("session-one", [["tool", "idle_limit = 900 seconds"]]);
    const edits = { edits: [{ op: "write", slug: "ttl", title: "TTL", body: "- 900 seconds",
      evidence: [{ session: "session-one", entry: "session-one-e0", quote: "idle_limit = 900 seconds" }] }] };
    expect(await dream([edits], { preview: true }).outcome).toMatchObject({ status: "completed", applied: ["write ttl"] });
    expect(await pages()).not.toHaveProperty("ttl");
    expect(await dream(["no json here"]).outcome).toMatchObject({ status: "failed", reason: expect.stringContaining("6 rounds") });
    const outcome = await dreamMemory({
      store, force: true,
      transcripts: new TranscriptStore({ sessionsDir: path.join(path.dirname(store.globalDir), "sessions"), cwd: CWD }),
      complete: async () => { await store.forget("workspace"); return JSON.stringify(edits); },
    });
    expect(outcome.status).toBe("conflict");
    expect(await pages()).toEqual({});
  });

  it("repoints near-miss links and drops dead ones", () => {
    const { pages, repairs } = repairLinks({
      "buyer-form-escrow-agreement": "x", index: "[[escrow-agreement]] [[missing|gone]] [[index]]",
    });
    expect(pages.index).toBe("[[buyer-form-escrow-agreement]] gone [[index]]");
    expect(repairs).toHaveLength(2);
  });
});
