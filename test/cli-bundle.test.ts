import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it } from "vitest";
import { resolveProductPaths } from "../src/app-shell/paths.js";
import { resolveSearchBinary } from "../src/tool-policy/search-binary.js";

const entry = path.resolve("dist/cli.js");
let root: string;
let workspace: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "context-cli-"));
  workspace = path.join(root, "work space");
  await mkdir(workspace);
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

function run(args: string[], vars: Record<string, string> = {}) {
  // The subprocess uses an isolated HOME with PI_OFFLINE=1, so forward host-discovered
  // rg/fd paths (including Pi's managed bin dir) when they are not on system PATH.
  const rg = resolveSearchBinary("rg", async () => null);
  const fd = resolveSearchBinary("fd", async () => null);
  return promisify(execFile)(process.execPath, [entry, ...args], {
    cwd: workspace,
    env: {
      HOME: root, PATH: process.env.PATH, PI_OFFLINE: "1", LANG: "C.UTF-8",
      ...(typeof rg === "string" ? { CONTEXT_AGENT_RG_BINARY: rg } : {}),
      ...(typeof fd === "string" ? { CONTEXT_AGENT_FD_BINARY: fd } : {}),
      CONTEXT_AGENT_EVAL_RETRY_MAX_RETRIES: "0", ...vars,
    },
    timeout: 25_000,
  });
}

it("reports print failure to shell scripts and locates Pi's bundled documentation", async () => {
  const error = await run(["--print", "offline", "--provider", "openai", "--model", "gpt-5.4", "--no-session"])
    .then(() => { throw new Error("Expected a failure exit status"); }, reason => reason);
  expect(error.code).toBe(1);
  expect(error.stderr).toContain("No API key found");
  const docs = (error.stderr as string).split("\n").find(line => line.endsWith("providers.md"));
  expect((await readFile(docs!.trim(), "utf8")).length).toBeGreaterThan(0);
}, 30_000);

it("runs a local streaming provider, authorizes real tools, saves the session and continues it", async () => {
  const paths = resolveProductPaths({ HOME: root });
  const requests: string[] = [];
  const key = "synthetic-loopback-only";
  const calls = [
    ["grep", { pattern: "marked-text", path: "." }],
    ["find", { pattern: "*.txt", path: "." }],
    ["read", { path: "file.txt" }],
    ["read", { path: "pixel.png" }],
    ["write", { path: "result.txt", content: "verified" }],
    ["bash", { command: "cat result.txt" }],
  ] as const;
  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== "Bearer " + key || req.url !== "/v1/chat/completions") {
      res.writeHead(403).end();
      return;
    }
    let body = "";
    for await (const part of req) body += part;
    requests.push(body);
    const call = calls[requests.length - 1];
    const delta = call ? {
      role: "assistant",
      tool_calls: [{
        index: 0, id: "call_" + requests.length, type: "function",
        function: { name: call[0], arguments: JSON.stringify(call[1]) },
      }],
    } : { role: "assistant", content: "verified response" };
    res.writeHead(200, { "content-type": "text/event-stream" });
    const chunk = {
      id: "chatcmpl-test", object: "chat.completion.chunk", created: 1, model: "offline",
      choices: [{ index: 0, delta, finish_reason: call ? "tool_calls" : "stop" }],
    };
    res.end("data: " + JSON.stringify(chunk) + "\n\ndata: [DONE]\n\n");
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No loopback port");
    await mkdir(paths.configDir, { recursive: true });
    await writeFile(path.join(workspace, "file.txt"), "marked-text");
    await writeFile(path.join(workspace, "pixel.png"), Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64",
    ));
    await writeFile(path.join(workspace, ".env"), "marked-text SECRET_SHOULD_BE_HIDDEN");
    await writeFile(paths.modelsFile, JSON.stringify({
      providers: {
        local: {
          api: "openai-completions", baseUrl: "http://127.0.0.1:" + address.port + "/v1",
          apiKey: "$LOCAL_TEST_KEY", authHeader: true, models: [{ id: "offline", input: ["text", "image"], contextWindow: 128000, maxTokens: 2048 }],
        },
      },
    }));
    const vars = { LOCAL_TEST_KEY: key };
    const list = await run(["auth", "list"], vars);
    expect(list.stdout).toContain("Environment providers: local");
    expect(list.stdout).not.toContain(key);
    const args = ["--provider", "local", "--model", "offline", "--thinking", "off", "--no-compaction-ledger", "--no-user-rules"];
    const first = await run([...args, "--mode", "json", "--print", "tool-check-123"], vars);
    const events = first.stdout.trim().split("\n").map(line => JSON.parse(line));
    const results = events.filter(event => event.type === "tool_execution_end");
    expect(results.map(event => event.toolName)).toEqual(calls.map(([name]) => name));
    expect(results.filter(event => event.isError)).toEqual([]);
    expect(results[3].result.content).toContainEqual(expect.objectContaining({ type: "image", mimeType: "image/png" }));
    expect(await readFile(path.join(workspace, "result.txt"), "utf8")).toBe("verified");
    expect(first.stdout).toContain("verified response");
    expect(first.stdout + first.stderr).not.toContain(key);
    expect(await readdir(paths.sessionsDir)).toHaveLength(1);
    const second = await run([...args, "--continue", "--print", "continue-check-456"], vars);
    expect(second.stdout.trim()).toBe("verified response");
    expect(requests.some(body => body.includes("tool-check-123") && body.includes("continue-check-456"))).toBe(true);
    expect(requests.join("")).not.toContain("SECRET_SHOULD_BE_HIDDEN");
    expect(await readdir(paths.sessionsDir)).toHaveLength(1);
    await expect(run([...args, "--no-session", "--mode", "json", "--print", "denied"],
      { LOCAL_TEST_KEY: "wrong-key" })).rejects.toMatchObject({ code: 1, stdout: expect.stringContaining("403") });
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}, 60_000);
