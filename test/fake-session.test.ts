import { existsSync } from "node:fs";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { createFakeSession } from "../src/testing/fake-session.js";
import { createHermeticModelRuntime } from "./helpers/hermetic-model-runtime.js";

describe("fake provider harness", () => {
  it("runs a deterministic SDK prompt without network access", async () => {
    const harness = await createFakeSession([fauxAssistantMessage("scripted response")]);
    try {
      await harness.session.prompt("hello");
      expect(harness.provider.state.callCount).toBe(1);
      const last = harness.session.messages.at(-1);
      expect(last?.role).toBe("assistant");
      expect(last && "content" in last ? last.content : undefined).toEqual([
        { type: "text", text: "scripted response" },
      ]);
    } finally {
      harness.dispose();
    }
  });

  it("isolates ModelRuntime from ~/.pi/agent and cleans up its temp directory on dispose", async () => {
    const harness = await createFakeSession([fauxAssistantMessage("isolated")]);
    const dir = harness.runtimeDir;
    expect(dir).toBeTruthy();
    expect(existsSync(dir!)).toBe(true);

    try {
      expect(await harness.session.modelRuntime.listCredentials()).toEqual([]);
      expect(harness.session.modelRuntime.hasConfiguredAuth("openai-codex")).toBe(false);
      expect(harness.session.modelRuntime.hasConfiguredAuth("openai")).toBe(false);
    } finally {
      harness.dispose();
    }

    expect(existsSync(dir!)).toBe(false);
  });

  it("accepts an injected ModelRuntime without creating a temp directory", async () => {
    const injectedRuntime = await createHermeticModelRuntime();
    const harness = await createFakeSession([fauxAssistantMessage("injected")], {
      modelRuntime: injectedRuntime,
    });
    expect(harness.runtimeDir).toBeUndefined();
    try {
      expect(harness.session.modelRuntime).toBe(injectedRuntime);
      await harness.session.prompt("ping");
      expect(harness.provider.state.callCount).toBe(1);
    } finally {
      harness.dispose();
    }
  });
});
