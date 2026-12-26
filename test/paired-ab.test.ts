import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { writeFile } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { assessArm, type PairedArmResult, type PairedRunOptions, runPairedExperiment } from "../src/evaluation/paired-runner.js";
import { isQuotaExhausted, isTemporaryRateLimit, parseRetryAfterMs, TpmGovernor } from "../src/evaluation/tpm-governor.js";
import { MemoryRunner } from "../src/memory/memory-runner.js";
import { classifyProviderError } from "../src/memory/provider-errors.js";

const TPM =
  "Rate limit reached for gpt-6-luna in organization org-x on tokens per min (TPM): Limit 2000000, Used 1953218, Requested 1000. Please try again in 658ms. Visit https://platform.openai.com/account/rate-limits to learn more.";
const QUOTA = "You exceeded your current quota, please check your plan and billing details.";
const URL_ = "https://api.test/v1/responses";
const memoryBody = JSON.stringify({ input: "x".repeat(3000) });
const mainBody = JSON.stringify({ tools: [{ name: "bash" }], input: "x".repeat(3000) });

let dir: string;
beforeEach(async () => { dir = await mkdtemp(path.join(os.tmpdir(), "paired-ab-")); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

const sse = (...events: unknown[]): Response =>
  new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });
const created = { type: "response.created", response: {} };
const delta = { type: "response.output_text.delta", delta: "hi" };

function fakeGovernor(responses: Array<() => Response>, extra: { limitTpm?: number; maxRetries?: number } = {}) {
  let clock = 0;
  let calls = 0;
  const admittedAt: number[] = [];
  const governor = new TpmGovernor({
    limitTpm: 1_000_000,
    ...extra,
    shouldGovern: (url) => url.startsWith("https://api.test/"),
    fetch: async () => {
      admittedAt.push(clock);
      return responses[Math.min(calls++, responses.length - 1)]!();
    },
    now: () => clock,
    sleep: async (ms) => { clock += ms; },
    random: () => 0,
  });
  return { governor, admittedAt, calls: () => calls };
}

describe("TpmGovernor", () => {
  it("separates temporary throttles from exhausted quota and reads the retry hint", () => {
    expect(isTemporaryRateLimit(TPM)).toBe(true);
    expect(isTemporaryRateLimit(`429 rate limit: ${QUOTA}`)).toBe(false);
    expect(parseRetryAfterMs(TPM)).toBe(658);
    expect(parseRetryAfterMs("Please try again in 1.58s.")).toBe(1580);
    expect(parseRetryAfterMs("Please try again in 1m2s.")).toBe(62_000);
    expect(parseRetryAfterMs("slow down")).toBeUndefined();
    expect(parseRetryAfterMs(TPM, new Headers({ "retry-after": "3" }))).toBe(3000);
  });

  it.each([
    ["HTTP 429", () => new Response(JSON.stringify({ error: { message: TPM } }), { status: 429 })],
    ["in-stream error object", () => sse(created, { type: "error", error: { message: TPM } })],
    ["in-stream flat error", () => sse(created, { type: "error", code: "rate_limit_exceeded", message: TPM })],
    ["response.failed", () => sse(created, { type: "response.failed", response: { error: { message: TPM } } })],
  ])("retries %s and records the wait against the scope", async (_name, limited) => {
    const { governor, calls } = fakeGovernor([limited, () => sse(created, delta)]);
    const text = await governor.withScope("t", async () =>
      (await governor.fetch(URL_, { method: "POST", body: memoryBody })).text());
    expect(text).toContain('"delta":"hi"');
    expect(text).toContain("response.created");
    expect(calls()).toBe(2);
    expect(governor.statsFor("t").memory).toEqual({ requests: 1, waitMs: 658, rateLimitRetries: 1, exhausted: 0 });
  });

  it("does not retry exhausted quota or an error after output started", async () => {
    const quota = fakeGovernor([() => new Response(JSON.stringify({ error: { message: QUOTA } }), { status: 429 })]);
    expect((await quota.governor.fetch(URL_, { body: mainBody })).status).toBe(429);
    expect(quota.calls()).toBe(1);

    const late = fakeGovernor([() => sse(created, delta, { type: "error", error: { message: TPM } })]);
    expect(await (await late.governor.fetch(URL_, { body: mainBody })).text()).toContain("Rate limit reached");
    expect(late.calls()).toBe(1);
  });

  it("returns the last error once retries run out", async () => {
    const { governor, calls } = fakeGovernor([() => sse({ type: "error", error: { message: TPM } })], { maxRetries: 2 });
    await governor.withScope("t", async () => {
      expect(await (await governor.fetch(URL_, { body: mainBody })).text()).toContain("Rate limit reached");
    });
    expect(calls()).toBe(3);
    expect(governor.statsFor("t").main.exhausted).toBe(1);
  });

  it("holds main requests at their share while memory calls use the headroom", async () => {
    // Each body is about 1,000 tokens: main fits 3 in a 5,000 TPM window at 70%.
    const { governor, admittedAt } = fakeGovernor([() => sse(delta)], { limitTpm: 5_000 });
    for (const body of [mainBody, mainBody, mainBody, memoryBody, mainBody]) await governor.fetch(URL_, { body });
    expect(admittedAt).toEqual([0, 0, 0, 0, 60_000]);
  });

  it("stops waiting when the caller aborts, and leaves other hosts alone", async () => {
    const governor = new TpmGovernor({
      limitTpm: 1_000,
      shouldGovern: (url) => url.startsWith("https://api.test/"),
      fetch: async () => sse(delta),
    });
    await governor.fetch(URL_, { body: mainBody });
    await expect(governor.fetch(URL_, { body: mainBody, signal: AbortSignal.timeout(20) })).rejects.toThrow(/timeout/i);
    expect((await governor.fetch("https://other.test/", { body: mainBody })).ok).toBe(true);
  });

  it("recovers a product memory call that has no retry of its own, through the real SDK", async () => {
    let requests = 0;
    const server = createServer((req, res) => {
      req.resume().on("end", () => {
        requests += 1;
        res.writeHead(200, { "content-type": "text/event-stream" });
        const send = (event: unknown): void => void res.write(`data: ${JSON.stringify(event)}\n\n`);
        send(created);
        if (requests === 1) send({ type: "error", error: { code: "rate_limit_exceeded", message: TPM.replace("658ms", "5ms") } });
        else {
          const item = { type: "message", id: "m", role: "assistant", content: [{ type: "output_text", text: "saved", annotations: [] }] };
          send({ type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } });
          send({ type: "response.output_item.done", output_index: 0, item });
          send({ type: "response.completed", response: { id: "r", status: "completed", usage: { input_tokens: 5, output_tokens: 1, total_tokens: 6 } } });
        }
        res.end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    const modelsPath = path.join(dir, "models.json");
    await writeFile(modelsPath, JSON.stringify({ providers: { mock: { baseUrl, api: "openai-responses", apiKey: "test", models: [
      { id: "m", name: "m", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100_000, maxTokens: 1_000 },
    ] } } }));
    await writeFile(path.join(dir, "auth.json"), "{}");
    const modelRuntime = await ModelRuntime.create({
      authPath: path.join(dir, "auth.json"), modelsPath, modelsStorePath: path.join(dir, "store.json"),
    });
    const runner = new MemoryRunner({ modelRuntime, binding: { provider: "mock", modelId: "m" }, cwd: dir });
    const original = globalThis.fetch;
    try {
      // Without the governor this reproduces the message seen in the failed run.
      await expect(runner.complete("s", "u", undefined, 10_000)).rejects.toThrow(/^Memory model call failed: Rate limit reached/);
      requests = 0;
      const governor = new TpmGovernor({ limitTpm: 1_000_000, shouldGovern: (url) => url.startsWith(baseUrl) });
      globalThis.fetch = governor.fetch;
      await governor.withScope("t", async () => {
        expect((await runner.complete("s", "u", undefined, 10_000)).text).toBe("saved");
      });
      expect(governor.statsFor("t").memory).toMatchObject({ requests: 1, rateLimitRetries: 1, exhausted: 0 });
    } finally {
      globalThis.fetch = original;
      server.close();
    }
  });
});

function result(over: Partial<PairedArmResult["trial"]> = {}, memoryWaitMs = 0): PairedArmResult {
  const zero = { requests: 0, waitMs: 0, rateLimitRetries: 0, exhausted: 0 };
  return {
    trial: {
      id: "t", status: "completed", flushEvents: [{ session: 1, status: "accepted" }],
      usage: { cost: 0.09 }, compactionUsage: { cost: 0 }, memoryUsage: { cost: 0.01 }, ...over,
    },
    throttle: { main: zero, memory: { ...zero, waitMs: memoryWaitMs } },
  };
}
const flush = (status: string, session = 1) => ({ flushEvents: [{ session, status }] });
const rules = { classifyError: classifyProviderError, isQuotaExhausted };

describe("assessArm", () => {
  it.each([
    ["accepted flush", result(), "ok"],
    ["session-1 flush lost to throttling", result(flush(`failed:${TPM}`)), "infra"],
    ["session-2 flush lost to throttling", result(flush(`failed:${TPM}`, 2)), "ok"],
    ["flush timeout on its own", result(flush("failed:Memory flush timed out after 15000ms")), "ok"],
    ["flush timeout while throttled", result(flush("failed:Memory flush timed out after 15000ms"), 900), "infra"],
    ["trial stopped by throttling", result({ status: "error", errorMessage: TPM }), "infra"],
    ["trial stopped by quota", result({ status: "error", errorMessage: QUOTA }), "quota-exhausted"],
    ["trial failed by itself", result({ status: "error", errorMessage: "step produced no reply" }), "trial-error"],
    ["throttled consolidation", { ...result(), consolidation: { status: "failed", reason: TPM } }, "infra"],
  ])("%s -> %s", (_name, input, verdict) => {
    expect(assessArm(input as PairedArmResult, rules).verdict).toBe(verdict);
  });
});

describe("runPairedExperiment", () => {
  const run = (runArm: PairedRunOptions["runArm"], over: Partial<PairedRunOptions> = {}) =>
    runPairedExperiment({
      outDir: dir, arms: ["old", "new"], variants: ["a", "b"], runArm, ...rules, costCapUsd: 10, reservePairUsd: 0.2, ...over,
    });

  it("runs both arms of one variant together and only then moves on", async () => {
    const events: string[] = [];
    const summary = await run(async (arm, variant) => {
      events.push(`+${variant}:${arm}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
      events.push(`-${variant}`);
      return result();
    });
    expect(events).toEqual(["+a:old", "+a:new", "-a", "-a", "+b:old", "+b:new", "-b", "-b"]);
    expect(summary).toMatchObject({ accepted: ["a", "b"], failed: [], notRun: [] });
    expect(summary.spentUsd).toBeCloseTo(0.4);
  });

  it("reruns both arms when one is throttled and publishes only the clean pair", async () => {
    const calls: string[] = [];
    const summary = await run(async (arm, variant, attempt) => {
      calls.push(`${variant}:${arm}:${attempt}`);
      return variant === "a" && arm === "new" && attempt === 1 ? result(flush(`failed:${TPM}`)) : result({ id: `${attempt}` });
    }, { variants: ["a"] });
    expect(calls).toEqual(["a:old:1", "a:new:1", "a:old:2", "a:new:2"]);
    expect(summary.accepted).toEqual(["a"]);
    expect(summary.spentUsd).toBeCloseTo(0.4);
    for (const arm of ["old", "new"]) {
      expect(JSON.parse(await readFile(path.join(dir, "runs", arm, "trials", "a.json"), "utf8")).id).toBe("2");
    }
  });

  it("stops on exhausted quota, repeated throttling, or the cost cap", async () => {
    const quota = await run(async () => result({ status: "error", errorMessage: QUOTA }), { outDir: path.join(dir, "q") });
    expect(quota).toMatchObject({ stopped: "quota-exhausted", notRun: ["a", "b"] });
    const infra = await run(async () => result({ status: "error", errorMessage: TPM }), { outDir: path.join(dir, "i") });
    expect(infra).toMatchObject({ stopped: "infra", notRun: ["a", "b"] });
    expect(infra.spentUsd).toBeCloseTo(0.4);
    const capped = await run(async () => result(), { outDir: path.join(dir, "c"), costCapUsd: 0.3 });
    expect(capped).toMatchObject({ stopped: "cost-cap", accepted: ["a"], notRun: ["b"] });
  });

  it("keeps a genuine trial failure as an outcome without rerunning it", async () => {
    let calls = 0;
    const summary = await run(async () => { calls += 1; return result({ status: "error", errorMessage: "step produced no reply" }); }, { variants: ["a"] });
    expect(calls).toBe(2);
    expect(summary.failed).toEqual(["a"]);
    expect(existsSync(path.join(dir, "runs"))).toBe(false);
  });

  it("resumes finished pairs, charges interrupted attempts, and refuses changed settings", async () => {
    await run(async () => result(), { costCapUsd: 0.7, variants: ["a", "b"] });
    await rm(path.join(dir, "pairs", "b"), { recursive: true });
    await mkdir(path.join(dir, "pairs", "b", "attempt-1"), { recursive: true });
    const calls: string[] = [];
    const summary = await run(async (arm, variant, attempt) => { calls.push(`${variant}:${arm}:${attempt}`); return result(); }, { costCapUsd: 0.7 });
    expect(calls).toEqual(["b:old:2", "b:new:2"]);
    expect(summary.spentUsd).toBeCloseTo(0.6);
    await expect(run(async () => result(), { costCapUsd: 5 })).rejects.toThrow(/frozen plan/);
  });
});
