import { describe, expect, it, vi } from "vitest";
import { main, parseArgs } from "../src/cli.js";

describe("parseArgs", () => {
  it("parses print and session options", () => {
    expect(parseArgs(["--continue", "--no-session", "--print", "hello"])).toEqual({
      continueRecent: true,
      persistent: false,
      message: "hello",
    });
  });

  it("parses explicit model selection, sandbox flags, and Pi provider import", () => {
    expect(
      parseArgs(["--provider", "openai-codex", "--model", "gpt-5.6-sol", "--thinking", "high", "hello"]),
    ).toMatchObject({
      model: { provider: "openai-codex", modelId: "gpt-5.6-sol", thinkingLevel: "high" },
      message: "hello",
    });
    expect(parseArgs(["--import-pi-provider", "openai-codex"])).toMatchObject({
      importPiProviders: ["openai-codex"],
    });
    expect(() => parseArgs(["--provider", "openai-codex"])).toThrow(/supplied together/);
    expect(parseArgs(["--eval-variant", "full", "--eval-seed", "42", "--external-isolated", "--mode", "json"])).toMatchObject({
      evaluation: { variant: "full", seed: 42 },
      safetyMode: "external-isolated",
      outputMode: "json",
    });
    expect(parseArgs(["--sandbox", "--sandbox-network", "--print", "task"])).toMatchObject({
      safetyMode: "bwrap",
      sandbox: { networkEnabled: true },
    });
    expect(parseArgs(["--no-sandbox", "--print", "task"])).toMatchObject({
      safetyMode: "guarded",
    });
    expect(parseArgs(["--memory-mode", "ledger", "--print", "task"])).toMatchObject({
      memoryMode: "ledger",
    });
    expect(parseArgs(["--memory-mode", "legacy-flush", "--print", "task"])).toMatchObject({
      memoryMode: "legacy-flush",
    });
    expect(parseArgs(["--compaction-ledger", "--print", "task"])).toMatchObject({
      compactionLedger: true,
    });
    expect(parseArgs(["--no-compaction-ledger", "--print", "task"])).toMatchObject({
      compactionLedger: false,
    });
    expect(parseArgs(["--no-compaction-ledger", "--compaction-ledger", "--print", "task"])).toMatchObject({
      compactionLedger: true,
    });
    expect(parseArgs(["--no-user-rules", "--print", "task"])).toMatchObject({ userRules: false });
    expect(parseArgs(["--collect-user-rules", "--print", "task"])).toMatchObject({ collectUserRules: true });
    const defaultParsed = parseArgs(["--print", "task"]);
    expect(typeof defaultParsed === "object" && defaultParsed.compactionLedger).toBeUndefined();
    expect(() => parseArgs(["--memory-mode", "invalid"])).toThrow(/--memory-mode/);
  });

  it("accepts standalone thinking and preserves it regardless of model flag order", () => {
    expect(parseArgs(["--thinking", "low"])).toEqual({
      continueRecent: false, persistent: true, thinkingLevel: "low",
    });
    expect(parseArgs(["--thinking", "off", "--model", "planner", "--provider", "local"])).toMatchObject({
      model: { provider: "local", modelId: "planner", thinkingLevel: "off" },
    });
    expect(() => parseArgs(["--thinking", "invalid"])).toThrow("--thinking requires off|minimal|low|medium|high|xhigh|max");
    expect(() => parseArgs(["--thinking", "high", "--model", "planner"])).toThrow(
      "--provider and --model must be supplied together",
    );
  });

  it("combines role specs and the delegation limit", () => {
    expect(parseArgs([
      "--executor-model", "ollama/llama3:8b:minimal",
      "--max-delegations", "100",
      "--research-model", "openrouter/anthropic/claude-haiku-4-5:off",
    ])).toMatchObject({
      orchestrator: {
        executor: { provider: "ollama", modelId: "llama3:8b", thinkingLevel: "minimal" },
        research: { provider: "openrouter", modelId: "anthropic/claude-haiku-4-5", thinkingLevel: "off" },
        maxDelegationsPerTask: 100,
      },
    });
    expect(parseArgs(["--max-delegations", "1"])).toMatchObject({ orchestrator: { maxDelegationsPerTask: 1 } });
  });

  it.each(["--executor-model", "--research-model"])("rejects malformed %s specs", (flag) => {
    expect(() => parseArgs([flag])).toThrow(`${flag} requires <provider>/<modelId>[:thinking]`);
    expect(() => parseArgs([flag, "p/"])).toThrow(`${flag} requires <provider>/<modelId>[:thinking]`);
    expect(() => parseArgs([flag, "p/m:bad"])).toThrow(`${flag} thinking level requires off|minimal|low|medium|high|xhigh|max`);
  });

  it.each(["0", "-1", "101", "1.5", "many", "9007199254740992", undefined])("rejects delegation limit %s", (value) => {
    expect(() => parseArgs(value ? ["--max-delegations", value] : ["--max-delegations"])).toThrow(
      "--max-delegations requires an integer from 1 to 100",
    );
  });

  it("parses --memory-model <provider>/<modelId>[:thinking] and rejects malformed specs", () => {
    const defaulted = parseArgs(["--memory-model", "openai-codex/gpt-5.6-luna", "--print", "hi"]);
    expect(defaulted).toMatchObject({
      memoryModel: { provider: "openai-codex", modelId: "gpt-5.6-luna" },
    });
    expect(typeof defaulted === "object" && defaulted.memoryModel?.thinkingLevel).toBeUndefined();
    expect(parseArgs(["--memory-model", "openai-codex/gpt-5.6-luna:low", "--print", "hi"])).toMatchObject({
      memoryModel: { provider: "openai-codex", modelId: "gpt-5.6-luna", thinkingLevel: "low" },
    });
    expect(parseArgs(["--memory-model", "anthropic/claude-haiku-4-5:medium", "--print", "hi"])).toMatchObject({
      memoryModel: { provider: "anthropic", modelId: "claude-haiku-4-5", thinkingLevel: "medium" },
    });
    expect(parseArgs(["--memory-model", "openrouter/anthropic/claude-haiku-4-5:off", "--print", "hi"])).toMatchObject({
      memoryModel: { provider: "openrouter", modelId: "anthropic/claude-haiku-4-5", thinkingLevel: "off" },
    });
    expect(parseArgs(["--memory-model", "ollama/llama3:8b:minimal", "--print", "hi"])).toMatchObject({
      memoryModel: { provider: "ollama", modelId: "llama3:8b", thinkingLevel: "minimal" },
    });

    expect(() => parseArgs(["--memory-model"])).toThrow(/--memory-model/);
    expect(() => parseArgs(["--memory-model", "noslash"])).toThrow(/--memory-model/);
    expect(() => parseArgs(["--memory-model", "/modelOnly"])).toThrow(/--memory-model/);
    expect(() => parseArgs(["--memory-model", "providerOnly/"])).toThrow(/--memory-model/);
    expect(() => parseArgs(["--memory-model", "provider/:low"])).toThrow(/--memory-model/);
    expect(() => parseArgs(["--memory-model", "anthropic/claude-haiku-4-5:bogus"])).toThrow(/--memory-model thinking level/);
  });

  it("documents --memory-model and default-on compaction ledger flags in --help output", async () => {
    let helpText = "";
    const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
      helpText += String(chunk);
      return true;
    });
    try {
      await main(["--help"]);
    } finally {
      spy.mockRestore();
    }
    expect(helpText).toContain("--executor-model");
    expect(helpText).toContain("--research-model");
    expect(helpText).toContain("--max-delegations");
    expect(helpText).toContain("config.json");
    expect(helpText).toContain("--memory-model");
    expect(helpText).toContain("<provider>/<modelId>[:thinking]");
    expect(helpText).toContain("--no-compaction-ledger");
    expect(helpText).toContain("--no-user-rules");
    expect(helpText).toContain("--collect-user-rules");
    expect(helpText).toContain("--compaction-ledger");
    expect(helpText).toContain("default: on");
    expect(helpText).not.toContain("default: off");
  });

  it("rejects unknown options", () => {
    expect(() => parseArgs(["--wat"])).toThrow("Unknown option");
  });
});
