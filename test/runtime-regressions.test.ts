import { execFile } from "node:child_process";
import { getEventListeners } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createLocalRunMeasurement } from "../src/agent-runtime/local-measurement.js";
import { ModelBindingRegistry } from "../src/agent-runtime/model-bindings.js";
import { EMPTY_USAGE } from "../src/agent-runtime/results.js";
import { RunManager, type ManagedRunSession } from "../src/agent-runtime/run-manager.js";
import { setProviderApiKey } from "../src/app-shell/auth.js";
import { createProjectTrustExtension } from "../src/app-shell/project-trust.js";
import { TrustStore } from "../src/app-shell/trust.js";
import { resolveProductPaths } from "../src/app-shell/paths.js";
import { importPiConfiguration } from "../src/app-shell/pi-config-import.js";
import { MemorySearchIndex } from "../src/memory/memory-index.js";
import { MemoryStore } from "../src/memory/memory-store.js";
import { NodeSqliteStore } from "../src/memory/sqlite.js";

let root: string;
beforeEach(async () => { root = await mkdtemp(path.join(tmpdir(), "context-regression-")); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

const request = { role: "research" as const, task: "inspect", taskId: "task", projectId: "workspace" };

it("releases the active run and cancellation listener when the initial snapshot rejects", async () => {
  const { signal } = new AbortController();
  const states: string[] = [];
  const manager = new RunManager({
    bindings: new ModelBindingRegistry(),
    createSession: async () => { throw new Error("unexpected session"); },
    measurement: { begin: async () => { throw new Error("snapshot failed"); }, changedFiles: () => [] },
  });
  manager.subscribe(({ state }) => states.push(state));
  await expect(manager.run({ ...request, signal })).rejects.toThrow("snapshot failed");
  expect(manager.activeRunIds()).toEqual([]);
  expect(getEventListeners(signal, "abort")).toHaveLength(0);
  expect(states).toEqual(["starting", "settled"]);
});

it("detects a same-size rewrite with restored mtime", async () => {
  const target = path.join(root, "sample.txt");
  const time = 1730000000;
  await writeFile(target, "X");
  await utimes(target, time, time);
  const measure = createLocalRunMeasurement(root);
  const snapshot = await measure.begin("run", request);
  await new Promise(resolve => setTimeout(resolve, 15));
  await writeFile(target, "Y");
  await utimes(target, time, time);
  expect(await measure.changedFiles(snapshot, "run", request)).toEqual([{ path: "sample.txt", change: "modified" }]);
});

it("preserves simultaneous provider updates", async () => {
  const file = path.join(root, "auth.json");
  const providers = Array.from({ length: 8 }, (_, i) => "provider-" + i);
  await Promise.all(providers.map(provider => setProviderApiKey(file, provider, "synthetic")));
  expect(Object.keys(JSON.parse(await readFile(file, "utf8"))).sort()).toEqual(providers);
});

it("keeps archive scope isolated when two connections alternate queries", async () => {
  const store = new MemoryStore(root, "project");
  await store.ensureScaffold();
  const stem = await store.writeSessionNote("case1", "## Earlier\npriorword");
  const raw = await readFile(path.join(store.sessionsDir, stem + ".md"), "utf8");
  await store.markConsumed(stem, raw.length);
  const pending = new MemorySearchIndex(store.searchIndexFile);
  const archive = new MemorySearchIndex(store.searchIndexFile);
  try {
    const lookup = (index: MemorySearchIndex, includeArchivedNotes: boolean) =>
      index.search(store, { query: "priorword", includeArchivedNotes });
    for (let i = 0; i < 3; i++) {
      expect(await lookup(pending, false)).toHaveLength(0);
      expect(await lookup(archive, true)).toHaveLength(1);
    }
    const results = await Promise.all([lookup(pending, false), lookup(archive, true)]);
    expect(results.map(hits => hits.length)).toEqual([0, 1]);
  } finally {
    pending.close();
    archive.close();
  }
});

const bindings = new ModelBindingRegistry([
  { role: "research", provider: "local", modelId: "test", thinkingLevel: "off" },
]);

function sessionStub(): ManagedRunSession {
  return {
    prompt: vi.fn(async () => {}),
    dispose: vi.fn(),
    abort: vi.fn(async () => {}),
    usage: () => ({ ...EMPTY_USAGE, modelCalls: 1 }),
    activity: () => ({ calls: new Map([["read1", { toolName: "read" }]]) }),
  };
}

it("disposes a session created after cancellation without starting its prompt", async () => {
  const controller = new AbortController();
  const session = sessionStub();
  const manager = new RunManager({
    bindings,
    createSession: async () => {
      controller.abort();
      return session;
    },
  });
  const result = await manager.run({ ...request, signal: controller.signal });
  expect(result).toMatchObject({ status: "terminated", reason: "user_cancelled" });
  expect(session.prompt).not.toHaveBeenCalled();
  expect(session.dispose).toHaveBeenCalledOnce();
  expect(manager.activeRunIds()).toEqual([]);
});

it("rejects a duplicate active id and keeps the original run cancellable", async () => {
  const session = sessionStub();
  const manager = new RunManager({ bindings, createSession: async () => session });
  const first = manager.run({ ...request, runId: "same" });
  const duplicate = manager.run({ ...request, runId: "same" });
  expect(manager.activeRunIds()).toEqual(["same"]);
  await manager.cancel("same");
  await expect(duplicate).rejects.toThrow(/already active/);
  expect(await first).toMatchObject({ status: "terminated" });
  expect(manager.activeRunIds()).toEqual([]);
});

it("cancels once even if observers and the session abort handler throw", async () => {
  const controller = new AbortController();
  const session = sessionStub();
  session.abort = vi.fn(() => { throw new Error("detached"); });
  const manager = new RunManager({ bindings, createSession: async () => session });
  const states: string[] = [];
  manager.subscribe(() => { throw new Error("UI closed"); });
  manager.subscribe(async () => { throw new Error("logger closed"); });
  manager.subscribe(({ state, runId }) => {
    states.push(state);
    if (state === "running") controller.abort();
    if (state === "cancelling") void manager.cancel(runId, "timed_out");
  });
  const result = await manager.run({ ...request, signal: controller.signal });
  expect(result).toMatchObject({ status: "terminated", reason: "user_cancelled" });
  expect(states).toEqual(["starting", "running", "cancelling", "settled"]);
  expect(session.prompt).not.toHaveBeenCalled();
  expect(session.abort).toHaveBeenCalledOnce();
  expect(session.dispose).toHaveBeenCalledOnce();
  expect(manager.activeRunIds()).toEqual([]);
});

it.each(["dispose", "measurement"])("never replays a completed prompt if %s fails", async step => {
  const session = sessionStub();
  const fail = () => { throw new Error("cleanup failed"); };
  if (step === "dispose") session.dispose = vi.fn(fail);
  const manager = new RunManager({
    bindings,
    createSession: async () => session,
    measurement: { begin: () => ({}), changedFiles: fail },
  });
  const result = await manager.run({ ...request, maxAttempts: 3 });
  expect(result).toMatchObject({ status: "terminated", reason: "infrastructure_error", usage: { modelCalls: 1 } });
  expect(session.prompt).toHaveBeenCalledOnce();
  expect(session.dispose).toHaveBeenCalledOnce();
  expect(manager.activeRunIds()).toEqual([]);
});

it("does not expose secrets or partially import credentials when the destination models file is corrupt", async () => {
  const paths = resolveProductPaths({ HOME: root });
  await mkdir(paths.dataDir, { recursive: true });
  await mkdir(paths.configDir, { recursive: true });
  await writeFile(path.join(root, "auth.json"), JSON.stringify({ test: { type: "api_key", key: "synthetic" } }));
  await writeFile(path.join(root, "models.json"), JSON.stringify({ providers: { test: {} } }));
  await writeFile(paths.modelsFile, '{"sensitive":bad-private-value}');
  await expect(importPiConfiguration({ providers: ["test"], paths, sourceDirectory: root }))
    .rejects.toThrow(/invalid JSON$/);
  await expect(stat(paths.authFile)).rejects.toMatchObject({ code: "ENOENT" });
  await writeFile(paths.authFile, '["private-value"]');
  await expect(setProviderApiKey(paths.authFile, "test", "fake")).rejects.toThrow(/expected a JSON object$/);
  expect(await readFile(paths.authFile, "utf8")).toBe('["private-value"]');
  expect(await readdir(paths.dataDir)).not.toContain("auth.json.lock");
});

it("preserves a union of credentials written by independent Node processes", async () => {
  const file = path.join(root, "auth.json");
  const url = pathToFileURL(path.resolve("dist/app-shell/auth.js")).href;
  const script = 'import { setProviderApiKey } from ' + JSON.stringify(url) +
    '; await setProviderApiKey(process.argv[1], process.argv[2], "synthetic");';
  const providers = Array.from({ length: 8 }, (_, i) => "provider-" + i);
  await Promise.all(providers.map(provider => promisify(execFile)(process.execPath,
    ["--input-type=module", "-e", script, file, provider],
    { timeout: 20_000, env: { HOME: root, PI_OFFLINE: "1" } },
  )));
  expect(Object.keys(JSON.parse(await readFile(file, "utf8"))).sort()).toEqual(providers);
  expect((await stat(file)).mode & 0o777).toBe(0o600);
  expect(await readdir(root)).toEqual(["auth.json"]);
}, 30_000);

it.runIf(process.platform === "linux")("closes SQLite handles even if schema setup fails", async () => {
  const file = path.join(root, "corrupt.db");
  await writeFile(file, "invalid sqlite file".repeat(64));
  const count = async () => (await readdir("/proc/self/fd")).length;
  const before = await count();
  for (let iteration = 0; iteration < 20; iteration++) {
    expect(() => new NodeSqliteStore(file)).toThrow();
    expect(() => new MemorySearchIndex(file)).toThrow();
  }
  expect(await count()).toBeLessThanOrEqual(before + 1);
});

it("measures changes under a symlinked workspace root without following child symlinks out of it", async () => {
  const workspace = path.join(root, "real");
  const alias = path.join(root, "alias");
  await mkdir(workspace);
  await symlink(workspace, alias, "dir");
  await symlink(root, path.join(workspace, "outside"), "dir");
  const measure = createLocalRunMeasurement(alias);
  const snapshot = await measure.begin("run", request);
  await writeFile(path.join(workspace, "main.ts"), "export {}");
  await writeFile(path.join(root, "external.txt"), "external");
  expect(await measure.changedFiles(snapshot, "run", request)).toEqual([{ path: "main.ts", change: "added" }]);
});

it("consumes trust commands even when the UI is detached and ignores extension prompts", async () => {
  const store = new TrustStore(path.join(root, "trust.json"));
  const changed = vi.fn();
  const record = vi.fn(async () => {});
  const on = vi.fn();
  await createProjectTrustExtension({ projectId: root, store, onChanged: changed, record })({ on } as never);
  const handle = on.mock.calls[0]![1];
  const notify = vi.fn();
  const send = (action: string, source = "interactive") =>
    handle({ text: "/trust " + action, source }, { ui: { notify } });
  expect(await send("status")).toEqual({ action: "handled" });
  expect(notify.mock.calls[0]![0]).not.toContain("/trust project");
  await writeFile(path.join(root, "AGENTS.md"), "Use the project conventions.");
  await send("project", "extension");
  expect(await store.isTrusted(root)).toBe(false);
  notify.mockImplementation(() => { throw new Error("UI detached"); });
  expect(await send("project")).toEqual({ action: "handled" });
  expect(await store.isTrusted(root)).toBe(true);
  await rm(path.join(root, "AGENTS.md"));
  expect(await send("revoke")).toEqual({ action: "handled" });
  expect(await store.isTrusted(root)).toBe(false);
  expect(changed).toHaveBeenCalledTimes(2);
});
