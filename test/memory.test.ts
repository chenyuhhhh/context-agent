import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { gatherContext } from "../src/context-engine/gather.js";
import { SessionArchiveIndex } from "../src/memory/archive-index.js";
import { KnowledgeIndex } from "../src/memory/knowledge-index.js";
import { MemoryService, WorkingNoteManager } from "../src/memory/memory-service.js";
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

describe("Long-term memory lifecycle", () => {
  it("applies promotion policy, namespace isolation, and explicit confirmation", () => {
    const store = new NodeSqliteStore();
    const memory = new MemoryService(store);
    const fact = memory.capture({ projectId: "p1", sessionId: "s", taskId: "t", verifiedProjectEvidence: true,
      draft: { kind: "project-fact", statement: "Packets use SQLite retrieval", sourceRefs: [sourceRef] } });
    expect(fact.memory?.status).toBe("valid");
    expect(memory.recall("p1", "SQLite retrieval")).toHaveLength(1);
    expect(memory.recall("p2", "SQLite retrieval")).toHaveLength(0);

    const preference = memory.capture({ projectId: "p1", sessionId: "s", taskId: "t", requestedNamespace: "global", headless: true,
      draft: { kind: "user-preference", statement: "Prefer concise summaries", sourceRefs: [{ kind: "other", source: "user:s" }] } });
    expect(preference.memory).toBeUndefined();
    expect(memory.pending("p1")).toHaveLength(1);
    expect(() => memory.promote(preference.candidate.id)).toThrow(/confirmation/);
    memory.promote(preference.candidate.id, true);
    expect(memory.recall("another-project", "concise summaries")).toHaveLength(1);
    expect(() => memory.capture({ projectId: "p1", sessionId: "s", taskId: "t", requestedNamespace: "global",
      draft: { kind: "decision", statement: "Use FTS", sourceRefs: [sourceRef] } })).toThrow(/Global memory/);
    store.close();
  });

  it("marks source-dependent facts stale and links corrections by supersession", async () => {
    const root = await temporary();
    await writeFile(path.join(root, "README.md"), "original memory source\n");
    const store = new NodeSqliteStore();
    const index = new KnowledgeIndex({ root, projectId: "p", store });
    await index.update();
    const document = store.getKnowledgeDocument("p", "README.md")!;
    const service = new MemoryService(store);
    const captured = service.capture({ projectId: "p", sessionId: "s", taskId: "t", verifiedProjectEvidence: true,
      sourceFingerprints: { "README.md": document.fingerprint },
      draft: { kind: "project-fact", statement: "The source is original", sourceRefs: [sourceRef] } });
    await writeFile(path.join(root, "README.md"), "changed memory source\n");
    await index.update();
    expect(service.recall("p", "source original")).toHaveLength(0);
    expect(store.getMemory(captured.memory!.id)?.status).toBe("stale");

    const current = store.getKnowledgeDocument("p", "README.md")!;
    const fresh = service.capture({ projectId: "p", sessionId: "s", taskId: "t2", verifiedProjectEvidence: true,
      sourceFingerprints: { "README.md": current.fingerprint },
      draft: { kind: "project-fact", statement: "The source has changed", sourceRefs: [sourceRef] } }).memory!;
    const corrected = service.correct(fresh.id, "The source is current", [{ ...sourceRef, fingerprint: current.fingerprint }]);
    expect(store.getMemory(fresh.id)?.supersededBy).toBe(corrected.id);
    expect(service.recall("p", "source current").map((hit) => hit.id)).toEqual([corrected.id]);
    store.close();
  });

  it("gathers only valid scoped memory into Validated Memories", () => {
    const store = new NodeSqliteStore();
    new MemoryService(store).capture({ projectId: "p", sessionId: "s", taskId: "t", explicitRemember: true,
      draft: { kind: "constraint", statement: "Validation must remain deterministic", sourceRefs: [sourceRef] } });
    const gathered = gatherContext({ projectId: "p", taskId: "next", query: "deterministic validation", current: [], store });
    expect(gathered).toEqual(expect.arrayContaining([expect.objectContaining({ sourceType: "memory", section: "Validated Memories", instructionAuthority: false })]));
    store.close();
  });
});
