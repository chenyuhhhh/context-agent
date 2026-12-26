import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fauxProvider } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RoleModelController } from "../src/agent-runtime/role-models.js";
import {
  formatModelSpec,
  loadProductConfig,
  parseModelSpec,
  saveProductConfig,
  type ModelSpec,
  type ProductConfig,
} from "../src/app-shell/config.js";
import { OPENAI_CODEX_MODELS } from "../src/evaluation/config.js";
import { createHermeticModelRuntime } from "./helpers/hermetic-model-runtime.js";

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "role-models-"));
  tempDirs.push(dir);
  return dir;
}

describe("model specs", () => {
  it.each([
    ["openrouter/anthropic/claude-haiku-4-5:off", "openrouter", "anthropic/claude-haiku-4-5", "off"],
    ["ollama/llama3:8b:minimal", "ollama", "llama3:8b", "minimal"],
    ["local/main", "local", "main", undefined],
  ])("round-trips %s", (text, provider, modelId, thinkingLevel) => {
    const spec = parseModelSpec(`  ${text}  `);
    expect(spec).toEqual({ provider, modelId, thinkingLevel });
    expect(formatModelSpec(spec)).toBe(text);
  });

  it.each([undefined, "", "model", "/model", "p/ ", "p/ :low"])("rejects malformed spec %s", (spec) => {
    expect(() => parseModelSpec(spec, "--memory-model")).toThrow(
      "--memory-model requires <provider>/<modelId>[:thinking]",
    );
  });

  it.each(["p/m:", "p/m:bogus", "ollama/llama3:8b"])("rejects invalid thinking suffix in %s", (spec) => {
    expect(() => parseModelSpec(spec, "--executor-model")).toThrow(
      "--executor-model thinking level requires off|minimal|low|medium|high|xhigh|max",
    );
  });
});

describe("persisted product config", () => {
  it("treats a missing file as an empty config without warnings", async () => {
    const file = path.join(await makeTempDir(), "config.json");
    expect(await loadProductConfig(file)).toEqual({ config: {}, file, exists: false, warnings: [] });
  });

  it("accepts string and object specs and preserves tags without an explicit thinking level", async () => {
    const file = path.join(await makeTempDir(), "config.json");
    await writeFile(file, JSON.stringify({
      orchestrator: {
        planner: "openrouter/anthropic/claude-haiku-4-5:off",
        executor: { provider: " ollama ", modelId: "llama3:8b" },
        research: { provider: "local", modelId: "fast", thinkingLevel: "max" },
        memory: "local/small",
      },
    }));
    const { config, warnings } = await loadProductConfig(file);
    expect(warnings).toEqual([]);
    expect(config.orchestrator).toEqual({
      planner: { provider: "openrouter", modelId: "anthropic/claude-haiku-4-5", thinkingLevel: "off" },
      executor: { provider: "ollama", modelId: "llama3:8b" },
      research: { provider: "local", modelId: "fast", thinkingLevel: "max" },
      memory: { provider: "local", modelId: "small" },
    });
  });

  it("warns separately for invalid fields while keeping valid siblings", async () => {
    const file = path.join(await makeTempDir(), "config.json");
    await writeFile(file, JSON.stringify({
      orchestrator: {
        planner: "local/main",
        executor: "local/model:no",
        research: { provider: " ", modelId: "fast" },
        memory: { provider: "local", modelId: "small", thinkingLevel: 42 },
        maxDelegationsPerTask: 8,
      },
    }));
    const { config, warnings } = await loadProductConfig(file);
    expect(config.orchestrator).toEqual({ planner: { provider: "local", modelId: "main" }, maxDelegationsPerTask: 8 });
    expect(warnings).toHaveLength(3);
    for (const field of ["executor", "research", "memory"]) {
      expect(warnings.join("\n")).toContain(`orchestrator.${field}`);
    }
  });

  it.each([
    ["{", /invalid JSON/i],
    ["[]", /root/],
    ["null", /root/],
    ['{"orchestrator":false}', /orchestrator/],
  ] as const)("ignores malformed config %s", async (input, warning) => {
    const file = path.join(await makeTempDir(), "config.json");
    await writeFile(file, input);
    const loaded = await loadProductConfig(file);
    expect(loaded).toMatchObject({ config: {}, file, exists: true });
    expect(loaded.warnings[0]).toMatch(warning);
  });

  it.each([1, 100, 0, 101, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "8", null])(
    "validates maxDelegationsPerTask = %s",
    async (limit) => {
      const file = path.join(await makeTempDir(), "config.json");
      await writeFile(file, JSON.stringify({ orchestrator: { maxDelegationsPerTask: limit } }));
      const { config, warnings } = await loadProductConfig(file);
      if (limit === 1 || limit === 100) {
        expect(config.orchestrator?.maxDelegationsPerTask).toBe(limit);
        expect(warnings).toEqual([]);
      } else {
        expect(config.orchestrator?.maxDelegationsPerTask).toBeUndefined();
        expect(warnings[0]).toContain("orchestrator.maxDelegationsPerTask");
      }
    },
  );

  it("atomically replaces a private config and round-trips it without temporary files", async () => {
    const dir = path.join(await makeTempDir(), "nested", "config");
    const file = path.join(dir, "config.json");
    const config: ProductConfig = {
      orchestrator: { executor: { provider: "ollama", modelId: "llama3:8b" }, maxDelegationsPerTask: 5 },
    };
    await saveProductConfig(file, {});
    const previous = await stat(file);
    await saveProductConfig(file, config);
    expect(await loadProductConfig(file)).toEqual({ config, file, exists: true, warnings: [] });
    expect(await readdir(dir)).toEqual(["config.json"]);
    if (process.platform !== "win32") {
      const current = await stat(file);
      expect(current.ino).not.toBe(previous.ino);
      expect(current.mode & 0o777).toBe(0o600);
      expect((await stat(dir)).mode & 0o777).toBe(0o700);
    }
  });

  it("removes the temporary file if rename fails", async () => {
    const dir = await makeTempDir();
    const file = path.join(dir, "config.json");
    await mkdir(file);
    await expect(saveProductConfig(file, {})).rejects.toThrow();
    expect(await readdir(dir)).toEqual(["config.json"]);
    expect((await stat(file)).isDirectory()).toBe(true);
  });
});

async function makeModels() {
  const modelRuntime = await createHermeticModelRuntime();
  const first = fauxProvider({ provider: `main-${crypto.randomUUID()}` });
  const second = fauxProvider({ provider: `alternate-${crypto.randomUUID()}` });
  modelRuntime.registerNativeProvider(first.provider);
  modelRuntime.registerNativeProvider(second.provider);
  await modelRuntime.refresh({ allowNetwork: false });
  return { modelRuntime, main: first.getModel(), alternate: second.getModel() };
}

function spec(model: { provider: string; id: string }): ModelSpec {
  return { provider: model.provider, modelId: model.id };
}

const missing = { provider: "missing", modelId: "unregistered" };

describe("RoleModelController", () => {
  it("pins all evaluation bindings without consulting explicit, configured or main choices", async () => {
    const { modelRuntime, main, alternate } = await makeModels();
    const evaluationModels = {
      ...OPENAI_CODEX_MODELS,
      orchestrator: { ...spec(main), thinkingLevel: "max" as const },
      execution: { ...missing, thinkingLevel: "off" as const },
      research: { ...spec(alternate), thinkingLevel: "high" as const },
    };
    const unexpected = (): never => { throw new Error("unexpected product lookup"); };
    const controller = new RoleModelController({
      modelRuntime,
      evaluationModels,
      get explicit() { return unexpected(); },
      get configured() { return unexpected(); },
      getMainModel: unexpected,
      getMainThinkingLevel: unexpected,
    });
    const { resolved } = await controller.sync();
    expect(resolved.execution).toMatchObject({ ...evaluationModels.execution, source: "evaluation", usable: false });
    expect(resolved.research).toMatchObject({ ...evaluationModels.research, source: "evaluation", usable: true });
    await controller.sync();
    for (const role of ["orchestrator", "execution", "research"] as const) {
      expect(controller.registry.require(role)).toMatchObject(evaluationModels[role]);
    }
    expect(controller.registry.auditLog()).toHaveLength(3);
  });

  it("keeps explicit choices pinned and reports missing registration and credentials", async () => {
    const { modelRuntime, main } = await makeModels();
    const unauthenticated = spec(modelRuntime.getModels("openai")[0]!);
    const controller = new RoleModelController({
      modelRuntime,
      explicit: { execution: missing, research: unauthenticated },
      configured: { execution: spec(main), research: spec(main) },
      getMainModel: () => main,
    });
    const { resolved, warnings } = await controller.sync();
    expect(resolved.execution).toMatchObject({ ...missing, source: "explicit", usable: false });
    expect(resolved.research).toMatchObject({ ...unauthenticated, source: "explicit", usable: false });
    expect(resolved.execution.warning).toMatch(/not registered/);
    expect(resolved.research.warning).toMatch(/credentials for openai/);
    expect(warnings).toEqual([resolved.execution.warning, resolved.research.warning]);
    expect(controller.registry.require("execution")).toMatchObject(missing);
    expect(controller.registry.require("research")).toMatchObject(unauthenticated);
  });

  it("falls back to main for invalid config and restores a configured model when credentials appear", async () => {
    const { modelRuntime, main } = await makeModels();
    const configured = { ...spec(modelRuntime.getModels("openai")[0]!), thinkingLevel: "xhigh" as const };
    const controller = new RoleModelController({
      modelRuntime,
      configured: { execution: configured, research: missing },
      getMainModel: () => main,
    });
    const first = await controller.sync();
    expect(first.warnings).toHaveLength(2);
    for (const role of ["execution", "research"] as const) {
      expect(first.resolved[role]).toMatchObject({ ...spec(main), source: "main", usable: true });
      expect(first.resolved[role].warning).toContain("Falling back");
    }
    expect(first.resolved.execution.thinkingLevel).toBe("medium");

    await modelRuntime.setRuntimeApiKey(configured.provider, crypto.randomUUID());
    const next = await controller.sync();
    expect(next.resolved.execution).toMatchObject({ ...configured, source: "config", usable: true });
    expect(next.warnings).toEqual([next.resolved.research.warning]);
    expect(controller.registry.require("execution")).toMatchObject(configured);
  });

  it("keeps unusable config without a main model and checks unconfigured defaults offline", async () => {
    const modelRuntime = await createHermeticModelRuntime();
    const controller = new RoleModelController({
      modelRuntime,
      configured: { research: missing },
      getMainModel: () => undefined,
    });
    const { resolved, warnings } = await controller.sync();
    expect(resolved.research).toMatchObject({ ...missing, source: "config", usable: false });
    expect(resolved.execution).toMatchObject({ ...OPENAI_CODEX_MODELS.execution, source: "default", usable: false });
    expect(warnings).toHaveLength(2);
  });

  it("follows a non-Codex main model at role-specific levels even when credentials are missing (ADR-0026)", async () => {
    const { modelRuntime, main } = await makeModels();
    const checkAuth = vi.spyOn(modelRuntime, "checkAuth");
    const controller = new RoleModelController({ modelRuntime, getMainModel: () => main });
    const { resolved, warnings } = await controller.sync();
    expect(warnings).toEqual([]);
    expect(resolved.execution).toMatchObject({ ...spec(main), source: "main", thinkingLevel: "medium", usable: true });
    expect(resolved.research).toMatchObject({ ...spec(main), source: "main", thinkingLevel: "low", usable: true });
    expect(controller.registry.require("orchestrator")).toMatchObject({ ...spec(main), thinkingLevel: "high" });

    checkAuth.mockResolvedValue(undefined);
    const next = await controller.sync();
    expect(next.resolved.execution).toMatchObject({ ...spec(main), source: "main", usable: false });
    expect(next.resolved.research).toMatchObject({ ...spec(main), source: "main", usable: false });
    expect(checkAuth).not.toHaveBeenCalledWith("openai-codex");
    expect(controller.registry.auditLog()).toHaveLength(3);
  });

  it("updates only changed bindings on main switches and keeps explicit roles pinned", async () => {
    const { modelRuntime, main, alternate } = await makeModels();
    let active = main;
    const pinned = { ...spec(main), thinkingLevel: "off" as const };
    const controller = new RoleModelController({
      modelRuntime,
      explicit: { execution: pinned },
      getMainModel: () => active,
      getMainThinkingLevel: () => "max",
    });
    expect(controller.snapshot()).toBeUndefined();
    const first = await controller.sync();
    await controller.sync();
    expect(controller.registry.auditLog()).toHaveLength(3);
    active = alternate;
    const next = await controller.sync();
    expect(first.resolved.research).toMatchObject(spec(main));
    expect(next.resolved.research).toMatchObject({ ...spec(alternate), source: "main" });
    expect(next.resolved.execution).toMatchObject({ ...pinned, source: "explicit", usable: true });
    expect(controller.snapshot()).toEqual(next.resolved);
    expect(controller.registry.require("orchestrator")).toMatchObject({ ...spec(alternate), thinkingLevel: "max" });
    expect(controller.registry.require("execution").revision).toBe(1);
    expect(controller.registry.require("research").revision).toBe(2);
    await controller.sync();
    expect(controller.registry.auditLog()).toHaveLength(5);
  });
});
