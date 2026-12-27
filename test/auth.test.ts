import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { listProviderAuth, removeProviderAuth, setProviderApiKey } from "../src/app-shell/auth.js";
import { resolveProductPaths } from "../src/app-shell/paths.js";
import { createHermeticModelRuntime } from "./helpers/hermetic-model-runtime.js";
import { main, parseArgs } from "../src/cli.js";

const dirs: string[] = [];
const savedEnv = new Map<string, string | undefined>();

function setEnv(name: string, value: string | undefined): void {
  if (!savedEnv.has(name)) savedEnv.set(name, process.env[name]);
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

afterEach(async () => {
  for (const [name, value] of savedEnv.entries()) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  savedEnv.clear();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makePaths() {
  const root = await mkdtemp(path.join(os.tmpdir(), "context-agent-auth-"));
  dirs.push(root);
  return {
    root,
    paths: resolveProductPaths(
      {
        HOME: root,
        XDG_CONFIG_HOME: path.join(root, "config"),
        XDG_DATA_HOME: path.join(root, "data"),
        XDG_CACHE_HOME: path.join(root, "cache"),
      },
      "linux",
    ),
  };
}

describe("Standalone provider auth", () => {
  it("stores, lists, and removes API keys with 0600 permissions without leaking secrets", async () => {
    const { paths } = await makePaths();
    const fakeKey = ["test", "secret", "value", "12345"].join("-");

    await setProviderApiKey(paths.authFile, "openrouter", fakeKey);
    const info = await stat(paths.authFile);
    expect(info.mode & 0o777).toBe(0o600);

    const raw = JSON.parse(await readFile(paths.authFile, "utf8")) as Record<string, unknown>;
    expect(raw.openrouter).toEqual({ type: "api_key", key: fakeKey });

    setEnv("OPENAI_API_KEY", ["env", "dummy", "key"].join("-"));
    const status = await listProviderAuth(paths);
    expect(status.stored).toEqual([{ provider: "openrouter", type: "api_key" }]);
    expect(status.environment).toContain("openai");
    expect(JSON.stringify(status)).not.toContain(fakeKey);

    expect(await removeProviderAuth(paths.authFile, "openrouter")).toBe(true);
    expect(await removeProviderAuth(paths.authFile, "openrouter")).toBe(false);
    const after = await listProviderAuth(paths);
    expect(after.stored).toEqual([]);
  });

  it("agrees with the full Pi registry on environment, stored and file-based providers", async () => {
    const { root, paths } = await makePaths();
    const adc = path.join(root, "dummy.json");
    await writeFile(adc, "{}");
    for (const [name, value] of Object.entries({
      ANTHROPIC_API_KEY: "fake-key", OPENAI_API_KEY: "fake-key", AWS_PROFILE: "synthetic",
      GOOGLE_APPLICATION_CREDENTIALS: adc, GOOGLE_CLOUD_LOCATION: "example", GOOGLE_CLOUD_PROJECT: "example",
    })) setEnv(name, value);
    await setProviderApiKey(paths.authFile, "openai", "stored-value");
    const builtin = await listProviderAuth(paths);
    expect(builtin.environment).toEqual(expect.arrayContaining(["anthropic", "amazon-bedrock", "google-vertex"]));
    expect(builtin.environment).not.toContain("openai");
    const registry = await createHermeticModelRuntime({
      modelsPath: paths.modelsFile, modelsStorePath: paths.modelsStoreFile, authPath: paths.authFile,
    });
    expect(builtin).toEqual(await listProviderAuth(paths, registry));
    await mkdir(paths.configDir, { recursive: true });
    await writeFile(paths.modelsFile, JSON.stringify({ providers: {
      local: { api: "openai-completions", baseUrl: "http://127.0.0.1:1/v1", apiKey: "$FAKE_API_KEY", models: [{ id: "mock" }] },
    } }));
    expect((await listProviderAuth(paths)).environment).not.toContain("local");
    setEnv("FAKE_API_KEY", "synthetic");
    expect((await listProviderAuth(paths)).environment).toContain("local");
  });

  it("rejects invalid provider names and empty or multiline API keys", async () => {
    const { paths } = await makePaths();
    await expect(setProviderApiKey(paths.authFile, "../bad", "abc")).rejects.toThrow(/Invalid provider/);
    await expect(setProviderApiKey(paths.authFile, "openai", "   ")).rejects.toThrow(/non-empty/);
    await expect(setProviderApiKey(paths.authFile, "openai", "line1\nline2")).rejects.toThrow(/single-line/);
  });

  it("parses and executes CLI auth subcommands via --key-env", async () => {
    expect(parseArgs(["auth", "list"])).toMatchObject({ auth: { action: "list" } });
    expect(parseArgs(["auth", "status"])).toMatchObject({ auth: { action: "list" } });
    expect(parseArgs(["auth", "set", "deepseek", "--key-env", "MY_DS_KEY"])).toMatchObject({
      auth: { action: "set", provider: "deepseek", keyEnv: "MY_DS_KEY" },
    });
    expect(parseArgs(["auth", "remove", "deepseek"])).toMatchObject({
      auth: { action: "remove", provider: "deepseek" },
    });
    expect(parseArgs(["auth", "--help"])).toBe("help");
    expect(() => parseArgs(["auth", "set"])).toThrow(/auth set requires/);
    expect(() => parseArgs(["auth", "bogus"])).toThrow(/Unknown auth command/);

    const { root } = await makePaths();
    setEnv("XDG_CONFIG_HOME", path.join(root, "config"));
    setEnv("XDG_DATA_HOME", path.join(root, "data"));
    setEnv("XDG_CACHE_HOME", path.join(root, "cache"));
    const envVarName = "CA_TEST_DS_KEY";
    const keyVal = ["ds", "test", "key", "999"].join("-");
    setEnv(envVarName, keyVal);

    let out = "";
    const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
      out += String(chunk);
      return true;
    });
    try {
      await main(["auth", "set", "deepseek", "--key-env", envVarName]);
      expect(out).toContain("Saved API key for deepseek");
      expect(out).not.toContain(keyVal);

      out = "";
      await main(["auth", "list"]);
      expect(out).toContain("deepseek (api_key)");
      expect(out).not.toContain(keyVal);

      out = "";
      await main(["auth", "remove", "deepseek"]);
      expect(out).toContain("Removed stored credentials for deepseek");
    } finally {
      spy.mockRestore();
    }
  });
});
