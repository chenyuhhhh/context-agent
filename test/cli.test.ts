import { describe, expect, it } from "vitest";
import { parseArgs } from "../src/cli.js";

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
  });

  it("rejects unknown options", () => {
    expect(() => parseArgs(["--wat"])).toThrow("Unknown option");
  });
});
