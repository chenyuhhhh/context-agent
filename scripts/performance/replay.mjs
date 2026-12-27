import { fauxProvider, fauxAssistantMessage as msg, fauxToolCall as tool } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { createProductRuntime } from "./dist/app-shell/runtime.js";
import { resolveProductPaths } from "./dist/app-shell/paths.js";
import { MemoryStore } from "./dist/memory/memory-store.js";
import fs from "node:fs";
import assert from "node:assert/strict";

// The replay is run only inside the disposable Git fixtures created by measure.py.
const cwd = process.cwd(),
  paths = resolveProductPaths(),
  bench = "bwrap",
  t0 = performance.now();
const store = new MemoryStore(paths.memoryDir, cwd);
await store.ensureScaffold();
fs.mkdirSync(store.sessionsDir, { recursive: true });
for (let j = 0; j < 100; j++)
  fs.writeFileSync(
    store.sessionsDir + "/s" + j + ".md",
    "# Prior session " + j + "\n- check reference archiveid" + j + " in the release notes.\n",
  );
const seed = performance.now() - t0;
const prov = fauxProvider({ provider: "offline-replay" });
const modelRuntime = await ModelRuntime.create({
  authPath: paths.authFile,
  modelsPath: paths.modelsFile,
  modelsStorePath: paths.modelsStoreFile,
  allowModelNetwork: false,
});
modelRuntime.registerNativeProvider(prov.provider);
// Both offline refreshes were part of the frozen baseline.
await modelRuntime.refresh({ allowNetwork: false });
await modelRuntime.refresh({ allowNetwork: false });
const binding = { provider: prov.getModel().provider, modelId: prov.getModel().id, thinkingLevel: "off" };
const runtime = await createProductRuntime({
  cwd,
  paths,
  modelRuntime,
  model: binding,
  memoryModel: binding,
  safetyMode: bench,
  persistent: true,
});
const load = performance.now(),
  tools = [],
  turns = [],
  starts = new Map();
runtime.session.subscribe((e) => {
  if (e.type === "tool_execution_start") starts.set(e.toolCallId, performance.now());
  if (e.type === "tool_execution_end")
    tools.push({
      name: e.toolName,
      ms: performance.now() - starts.get(e.toolCallId),
      error: e.isError,
      body: e.result.content.map((x) => x.text).join(""),
    });
});
const cases = [
  [
    "Locate the runtime entry point.",
    [
      ["grep", { pattern: "export async function createProductRuntime", path: "src" }, "runtime.ts"],
      ["read", { path: "src/cli.ts", limit: 15 }, "InteractiveMode"],
    ],
  ],
  [
    "Check a prior release note and the memory search implementation.",
    [
      ["search_memory", { query: "archiveid73" }, "archiveid73"],
      ["read", { path: "src/memory/memory-index.ts", limit: 15 }, "MemoryChunk"],
    ],
  ],
  [
    "Write and verify the result.",
    [
      ["write", { path: "result.txt", content: "verified\n" }, "result.txt"],
      ["bash", { command: "cat result.txt" }, "verified"],
    ],
  ],
];
const answers = cases.flatMap(([q, actions]) => [...actions.map(([n, a]) => msg(tool(n, a))), msg("done")]);
prov.setResponses([...answers, ...Array.from({ length: 20 }, () => msg("NO_REPLY"))]);
try {
  for (const [q, actions] of cases) {
    const a = performance.now();
    await runtime.session.prompt(q);
    await runtime.session.waitForIdle();
    turns.push(performance.now() - a);
    const actual = tools.slice(-actions.length);
    assert.equal(actual.length, actions.length);
    for (const [j, [name, _, match]] of actions.entries()) {
      assert.equal(actual[j].name, name);
      assert(!actual[j].error && actual[j].body.includes(match), JSON.stringify(actual[j]));
    }
  }
  assert.equal(tools.length, 6);
  assert.equal(fs.readFileSync("result.txt", "utf8"), "verified\n");
} finally {
  await runtime.dispose();
}
console.log(
  JSON.stringify({
    bench,
    seed,
    init: load - t0 - seed,
    turns,
    tools: tools.map(({ body, ...t }) => ({ ...t, chars: body.length })),
    run: performance.now() - load,
    peakKiB: process.resourceUsage().maxRSS,
  }),
);
