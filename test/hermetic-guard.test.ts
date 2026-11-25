import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHermeticModelRuntime } from "./helpers/hermetic-model-runtime.js";
import { consumeBlockedNetworkAttempts, PROVIDER_CREDENTIAL_ENV_VARS } from "./setup-hermetic.js";

describe("hermetic test guards", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("blocks outbound fetch and WebSocket calls to non-loopback hosts and names the URL", () => {
    expect(() => globalThis.fetch("https://chatgpt.com/backend-api/codex/responses")).toThrow(
      /https:\/\/chatgpt\.com\/backend-api\/codex\/responses/,
    );
    expect(() => new globalThis.WebSocket("wss://chatgpt.com/backend-api/codex/responses")).toThrow(
      /wss:\/\/chatgpt\.com\/backend-api\/codex\/responses/,
    );
    expect(consumeBlockedNetworkAttempts()).toEqual([
      "fetch https://chatgpt.com/backend-api/codex/responses",
      "WebSocket wss://chatgpt.com/backend-api/codex/responses",
    ]);
  });

  it("permits loopback HTTP requests (127.0.0.1 and localhost)", async () => {
    const server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("loopback-ok");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    try {
      const { port } = server.address() as AddressInfo;
      const res1 = await globalThis.fetch(`http://127.0.0.1:${port}/ping`);
      expect(res1.status).toBe(200);
      expect(await res1.text()).toBe("loopback-ok");

      const res2 = await globalThis.fetch(`http://localhost:${port}/ping`);
      expect(res2.status).toBe(200);
      expect(await res2.text()).toBe("loopback-ok");
    } finally {
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    }
  });

  it("allows tests to stub globalThis.fetch themselves", async () => {
    const stub = vi.fn(async () => new Response("stubbed", { status: 200 }));
    vi.stubGlobal("fetch", stub);

    const response = await globalThis.fetch("https://api.example.com/v1/test");
    expect(await response.text()).toBe("stubbed");
    expect(stub).toHaveBeenCalledTimes(1);
  });

  it("strips provider credential env vars and isolates ModelRuntime from ~/.pi/agent", async () => {
    for (const envVar of PROVIDER_CREDENTIAL_ENV_VARS) {
      expect(process.env[envVar], `${envVar} should be unset`).toBeUndefined();
    }

    const modelRuntime = await createHermeticModelRuntime();
    expect(await modelRuntime.listCredentials()).toEqual([]);
    expect(modelRuntime.hasConfiguredAuth("openai-codex")).toBe(false);
    expect(modelRuntime.hasConfiguredAuth("openai")).toBe(false);
    expect(modelRuntime.hasConfiguredAuth("anthropic")).toBe(false);
  });
});
