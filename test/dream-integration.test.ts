import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { afterEach, expect, it } from "vitest";
import { resolveProductPaths } from "../src/app-shell/paths.js";
import { createProductRuntime, type ProductMemoryMode } from "../src/app-shell/runtime.js";
import type { DreamOutcome } from "../src/memory/dream.js";
import { MemoryStore } from "../src/memory/memory-store.js";
import { createHermeticModelRuntime } from "./helpers/hermetic-model-runtime.js";

const directories: string[] = [];
afterEach(async () => Promise.all(directories.splice(0).map((item) => rm(item, { recursive: true, force: true }))));

it("carries a fresh note into the next session, then corrects it from the real session log", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "dream-home-"));
  const cwd = await mkdtemp(path.join(tmpdir(), "dream-ws-"));
  directories.push(home, cwd);
  const paths = resolveProductPaths({ HOME: home }, "linux");

  const main: string[] = [];
  const provider = fauxProvider({ provider: `dream-${crypto.randomUUID()}` });
  provider.setResponses(Array.from({ length: 20 }, () => (context: unknown) => {
    const request = JSON.stringify(context);
    if (request.includes("memory while it is idle")) {
      // Quote whatever the runtime itself logged, so this breaks if the log format drifts.
      const block = request.split("--- Session ").find((part) => part.includes("[user] The zebra limit is 900"))!;
      const session = /^\S+/.exec(block)![0];
      const entry = /\((\w+)\) \[user\] The zebra limit is 900/.exec(block)![1]!;
      return fauxAssistantMessage(JSON.stringify({ edits: [{
        op: "write", slug: "limits", title: "Limits", body: "- the zebra limit is 900",
        evidence: [{ session, entry, quote: "The zebra limit is 900" }],
      }] }));
    }
    // The flush gets it wrong, as a hurried note might.
    if (request.includes("memory assistant")) return fauxAssistantMessage("## Limits\n- zebra limit is 700");
    main.push(request);
    return fauxAssistantMessage("Understood.");
  }) as never);
  const modelRuntime = await createHermeticModelRuntime();
  modelRuntime.registerNativeProvider(provider.provider);
  await modelRuntime.refresh({ allowNetwork: false });
  const model = provider.getModel();

  const outcomes: DreamOutcome[] = [];
  const session = async (memoryMode: ProductMemoryMode | undefined, prompts: string[]) => {
    const runtime = await createProductRuntime({
      cwd, paths, modelRuntime, memoryMode, safetyMode: "guarded", compactionLedger: false,
      model: { provider: model.provider, modelId: model.id, thinkingLevel: "off" },
      memoryModel: { provider: model.provider, modelId: model.id, thinkingLevel: "off" },
      observer: { onDream: (outcome) => outcomes.push(outcome) },
    });
    await runtime.session.bindExtensions({});
    const tools = runtime.session.getAllTools().map((tool) => tool.name);
    for (const prompt of prompts) await runtime.session.prompt(prompt);
    await runtime.dispose();
    return tools;
  };

  await session("dream", ["The zebra limit is 900, please remember how the limits work here."]);
  const tools = await session("dream", ["What is next?"]);
  expect(tools).toEqual(expect.arrayContaining(["take_note", "search_transcripts", "read_transcript"]));
  expect(main.at(-1)).toContain("zebra limit is 700");
  expect(main.at(-1)).toContain("unverified leads");

  await session("dream", ["/memory dream"]);
  expect(outcomes.at(-1)).toMatchObject({ status: "completed", applied: ["write limits"], rejected: [] });
  expect((await new MemoryStore(paths.memoryDir, cwd).readTopic("limits"))?.content).toContain("limit is 900");

  const defaults = await session(undefined, ["And in the default mode?"]);
  expect(defaults).not.toContain("search_transcripts");
  expect(main.at(-1)).toContain("topics/limits.md");
  expect(main.at(-1)).not.toContain("unverified leads");
});
