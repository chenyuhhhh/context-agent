import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DockerIsolatedBackend } from "../dist/sandbox/docker-backend.js";
import { createIsolatedToolDefinitions } from "../dist/sandbox/isolated-tools.js";

const root = await mkdtemp(path.join(os.tmpdir(), "context-agent-isolated-smoke-"));
const backend = new DockerIsolatedBackend({ projectRoot: root });
try {
  await writeFile(path.join(root, "input.txt"), "host-to-container\n");
  await backend.start();
  const tools = createIsolatedToolDefinitions({ role: "execution", projectRoot: root }, backend);
  const call = async (name, params) => tools.find((tool) => tool.name === name).execute(name, params, undefined, undefined, {});
  const text = (result) => result.content.map((item) => item.type === "text" ? item.text : "").join("");
  if (text(await call("read", { path: "input.txt" })) !== "host-to-container\n") throw new Error("isolated read failed");
  await call("write", { path: "output.txt", content: "container-to-host\n" });
  if (!text(await call("find", { pattern: "*.txt" })).includes("input.txt")) throw new Error("isolated find failed");
  if (!text(await call("grep", { pattern: "host-to-container" })).includes("input.txt:1")) throw new Error("isolated grep failed");
  if (text(await call("bash", { command: "pwd" })).trim() !== "/workspace") throw new Error("isolated bash failed");
  const network = await backend.exec(["node", "-e", "require('dns').resolve('example.com',e=>process.exit(e?0:1))"]);
  if (network.exitCode !== 0) throw new Error("network was unexpectedly available");
  process.stdout.write(`Isolated Docker smoke passed on ${process.platform}.\n`);
} finally {
  await backend.stop(true);
  await rm(root, { recursive: true, force: true });
}
