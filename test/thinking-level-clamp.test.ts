import type { Api, Model } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { clampThinkingLevelDown } from "../src/memory/memory-runner.js";

function model(reasoning: boolean, thinkingLevelMap?: Record<string, string | null>): Model<Api> {
  return { reasoning, thinkingLevelMap } as unknown as Model<Api>;
}

describe("clampThinkingLevelDown", () => {
  it("keeps a level the model supports", () => {
    expect(clampThinkingLevelDown(model(true), "medium")).toBe("medium");
    expect(clampThinkingLevelDown(model(true), "low")).toBe("low");
  });

  it("goes down, never up, when a lower level exists", () => {
    // No `medium`: the SDK's own clamp would pick `high`.
    expect(clampThinkingLevelDown(model(true, { medium: null }), "medium")).toBe("low");
    // Neither `low` nor `medium`, but `minimal` and `off` exist.
    const offMinimalHigh = model(true, { low: null, medium: null });
    expect(clampThinkingLevelDown(offMinimalHigh, "medium")).toBe("minimal");
    expect(clampThinkingLevelDown(offMinimalHigh, "low")).toBe("minimal");
    // Only `off` below.
    const offHigh = model(true, { minimal: null, low: null, medium: null });
    expect(clampThinkingLevelDown(offHigh, "medium")).toBe("off");
    expect(clampThinkingLevelDown(offHigh, "low")).toBe("off");
  });

  it("uses the lowest level above only when nothing below is supported", () => {
    const highOnly = model(true, { off: null, minimal: null, low: null, medium: null });
    expect(clampThinkingLevelDown(highOnly, "medium")).toBe("high");
    expect(clampThinkingLevelDown(highOnly, "low")).toBe("high");
  });

  it("resolves to off on a model without reasoning", () => {
    expect(clampThinkingLevelDown(model(false), "medium")).toBe("off");
  });
});
