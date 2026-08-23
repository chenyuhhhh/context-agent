import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseArgs } from "../src/cli.js";
import {
  DockerIsolatedBackend,
  DockerUnavailableError,
  type DockerCommandOptions,
  type DockerCommandResult,
  type DockerCommandRunner,
} from "../src/sandbox/docker-backend.js";
import { createIsolatedToolDefinitions } from "../src/sandbox/isolated-tools.js";

class FakeDocker implements DockerCommandRunner {
  readonly calls: Array<{ args: readonly string[]; options?: DockerCommandOptions }> = [];
  imageInstalled = true;
  daemonAvailable = true;

  async run(args: readonly string[], options?: DockerCommandOptions): Promise<DockerCommandResult> {
    this.calls.push({ args, options });
    if (args[0] === "version") return result(this.daemonAvailable ? 0 : 1, "", "daemon unavailable");
    if (args[0] === "image") return result(this.imageInstalled ? 0 : 1, "", "missing");
    if (args[0] === "run") return result(0, "container-id\n");
    if (args[0] === "stop" || args[0] === "kill") return result(0, "");
    if (args[0] === "exec") {
      const script = args[args.indexOf("-e") + 1] ?? "";
      if (script.includes("readdirSync")) return result(0, '["src","README.md"]');
      if (script.includes("statSync")) return result(0, "directory");
      if (script.includes("existsSync")) return result(0, "");
      if (script.includes("readFileSync")) return result(0, "inside container");
      return result(0, "");
    }
    return result(1, "", "unexpected command");
  }
}

function result(exitCode: number, stdout: string, stderr = ""): DockerCommandResult {
  return { exitCode, stdout: Buffer.from(stdout), stderr: Buffer.from(stderr) };
}

describe("Docker isolated backend", () => {
  it("starts a hardened networkless container without passing host credentials", async () => {
    const runner = new FakeDocker();
    const root = path.resolve("/tmp/context project");
    const backend = new DockerIsolatedBackend({ projectRoot: root, runner, containerName: "ca-test", uid: 1000, gid: 1000 });
    await backend.start();
    const start = runner.calls.find((call) => call.args[0] === "run")!.args;
    expect(start).toContain("none");
    expect(start).toContain("type=bind,source=/tmp/context project,target=/workspace");
    expect(start).toContain("no-new-privileges");
    expect(start.some((arg) => arg.includes("@sha256:"))).toBe(true);
    expect(start).not.toContain(process.env.HOME ?? "definitely-not-present");
    expect(backend.containerPath(path.join(root, "src", "a.ts"))).toBe("/workspace/src/a.ts");
    expect(() => backend.containerPath("/etc/passwd")).toThrow(/outside/);
    await backend.stop();
    expect(runner.calls.some((call) => call.args[0] === "stop")).toBe(true);
  });

  it("fails closed when Docker, a digest pin, or the pinned image is unavailable", async () => {
    expect(() => new DockerIsolatedBackend({ projectRoot: ".", image: "node:latest" })).toThrow(/pinned by digest/);
    const noDaemon = new FakeDocker(); noDaemon.daemonAvailable = false;
    await expect(new DockerIsolatedBackend({ projectRoot: ".", runner: noDaemon }).start()).rejects.toBeInstanceOf(DockerUnavailableError);
    expect(noDaemon.calls.some((call) => call.args[0] === "run")).toBe(false);

    const noImage = new FakeDocker(); noImage.imageInstalled = false;
    await expect(new DockerIsolatedBackend({ projectRoot: ".", runner: noImage }).start()).rejects.toThrow(/pull it explicitly/);
    expect(noImage.calls.some((call) => call.args[0] === "run")).toBe(false);
  });

  it("routes read-only Pi tools through docker exec and preserves role policy", async () => {
    const runner = new FakeDocker();
    const root = path.resolve("/tmp/project");
    const backend = new DockerIsolatedBackend({ projectRoot: root, runner, containerName: "ca-tools" });
    await backend.start();
    const tools = createIsolatedToolDefinitions({ role: "research", projectRoot: root }, backend);
    expect(tools.map((tool) => tool.name)).toEqual(["read", "grep", "find", "ls"]);
    const ls = tools.find((tool) => tool.name === "ls")!;
    const response = await ls.execute("call", { path: "." }, undefined, undefined, {} as never);
    expect(JSON.stringify(response)).toContain("README.md");
    const exec = runner.calls.find((call) => call.args[0] === "exec")!.args;
    expect(exec).toContain("ca-tools");
    expect(exec).toContain("/workspace");
    await backend.stop();
  });
});

describe("isolated CLI options", () => {
  it("requires explicit flags for isolation network and image", () => {
    const image = `custom@sha256:${"a".repeat(64)}`;
    expect(parseArgs(["--isolated", "--sandbox-network", "--sandbox-image", image, "hello"])).toMatchObject({
      safetyMode: "isolated",
      sandbox: { networkEnabled: true, image },
      message: "hello",
    });
  });
});
