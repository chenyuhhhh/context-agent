import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { createFakeSession } from "../src/testing/fake-session.js";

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
});
