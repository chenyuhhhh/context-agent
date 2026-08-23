import { spawn } from "node:child_process";
import path from "node:path";

export const DEFAULT_ISOLATED_IMAGE = "node:22.19.0-bookworm-slim@sha256:4a4884e8a44826194dff92ba316264f392056cbe243dcc9fd3551e71cea02b90";

export interface DockerCommandResult {
  exitCode: number | null;
  stdout: Buffer;
  stderr: Buffer;
}

export interface DockerCommandOptions {
  input?: string | Buffer;
  signal?: AbortSignal;
  timeoutMs?: number;
  onData?: (data: Buffer) => void;
}

export interface DockerCommandRunner {
  run(args: readonly string[], options?: DockerCommandOptions): Promise<DockerCommandResult>;
}

export class DockerUnavailableError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "DockerUnavailableError";
  }
}

export class DockerCliRunner implements DockerCommandRunner {
  readonly executable: string;

  constructor(executable = process.env.CONTEXT_AGENT_DOCKER_BINARY || "docker") {
    this.executable = executable;
  }

  run(args: readonly string[], options: DockerCommandOptions = {}): Promise<DockerCommandResult> {
    return new Promise((resolve, reject) => {
      if (options.signal?.aborted) return reject(new Error("Docker command aborted"));
      const child = spawn(this.executable, [...args], { stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"], windowsHide: true });
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      let timedOut = false;
      let timer: NodeJS.Timeout | undefined;
      const stop = (): void => { child.kill("SIGKILL"); };
      const abort = (): void => stop();
      options.signal?.addEventListener("abort", abort, { once: true });
      if (options.timeoutMs && options.timeoutMs > 0) {
        timer = setTimeout(() => { timedOut = true; stop(); }, options.timeoutMs);
        timer.unref?.();
      }
      child.stdout?.on("data", (chunk: Buffer) => { stdout.push(chunk); options.onData?.(chunk); });
      child.stderr?.on("data", (chunk: Buffer) => { stderr.push(chunk); options.onData?.(chunk); });
      child.on("error", (error) => { cleanup(); reject(error); });
      child.on("close", (exitCode) => {
        cleanup();
        if (options.signal?.aborted) return reject(new Error("Docker command aborted"));
        if (timedOut) return reject(new Error(`Docker command timed out after ${options.timeoutMs}ms`));
        resolve({ exitCode, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) });
      });
      if (options.input !== undefined) child.stdin?.end(options.input);
      function cleanup(): void {
        if (timer) clearTimeout(timer);
        options.signal?.removeEventListener("abort", abort);
      }
    });
  }
}

export interface DockerIsolatedBackendOptions {
  projectRoot: string;
  image?: string;
  networkEnabled?: boolean;
  runner?: DockerCommandRunner;
  containerName?: string;
  uid?: number;
  gid?: number;
}

export interface DockerSandboxStatus {
  mode: "isolated";
  state: "stopped" | "starting" | "running" | "failed";
  image: string;
  networkEnabled: boolean;
  containerName: string;
  failure?: string;
}

function outputError(operation: string, result: DockerCommandResult): Error {
  const detail = result.stderr.toString("utf8").trim() || result.stdout.toString("utf8").trim() || `exit ${result.exitCode}`;
  return new Error(`${operation} failed: ${detail}`);
}

/** A fresh, credential-free Docker container used only as a tool execution backend. */
export class DockerIsolatedBackend {
  readonly projectRoot: string;
  readonly image: string;
  readonly networkEnabled: boolean;
  readonly containerName: string;
  readonly #runner: DockerCommandRunner;
  readonly #uid?: number;
  readonly #gid?: number;
  #state: DockerSandboxStatus["state"] = "stopped";
  #failure?: string;
  #stopPromise?: Promise<void>;

  constructor(options: DockerIsolatedBackendOptions) {
    this.projectRoot = path.resolve(options.projectRoot);
    this.image = options.image ?? DEFAULT_ISOLATED_IMAGE;
    if (!/@sha256:[a-f0-9]{64}$/i.test(this.image)) {
      throw new DockerUnavailableError("Isolated images must be pinned by digest (IMAGE@sha256:<64 hex characters>)");
    }
    this.networkEnabled = options.networkEnabled ?? false;
    this.containerName = options.containerName ?? `context-agent-${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}`;
    this.#runner = options.runner ?? new DockerCliRunner();
    this.#uid = options.uid ?? process.getuid?.();
    this.#gid = options.gid ?? process.getgid?.();
  }

  status(): DockerSandboxStatus {
    return { mode: "isolated", state: this.#state, image: this.image, networkEnabled: this.networkEnabled,
      containerName: this.containerName, failure: this.#failure };
  }

  async start(): Promise<void> {
    if (this.#state === "running") return;
    if (this.#state === "starting") throw new Error("Docker backend is already starting");
    this.#state = "starting";
    try {
      const version = await this.#runner.run(["version", "--format", "{{.Server.Version}}"], { timeoutMs: 10_000 });
      if (version.exitCode !== 0) throw outputError("Docker daemon probe", version);
      const image = await this.#runner.run(["image", "inspect", this.image], { timeoutMs: 10_000 });
      if (image.exitCode !== 0) {
        throw new DockerUnavailableError(`Pinned sandbox image ${this.image} is not installed; pull it explicitly before using isolated mode`);
      }
      const args = ["run", "--detach", "--rm", "--name", this.containerName,
        "--network", this.networkEnabled ? "bridge" : "none", "--workdir", "/workspace",
        "--mount", `type=bind,source=${this.projectRoot},target=/workspace`,
        "--cap-drop=ALL", "--security-opt", "no-new-privileges", "--pids-limit", "512"];
      if (this.#uid !== undefined && this.#gid !== undefined) args.push("--user", `${this.#uid}:${this.#gid}`);
      args.push("--entrypoint", "node", this.image, "-e", "setInterval(() => {}, 0x7fffffff)");
      const started = await this.#runner.run(args, { timeoutMs: 30_000 });
      if (started.exitCode !== 0) throw outputError("Starting isolated container", started);
      this.#state = "running";
      this.#failure = undefined;
    } catch (error) {
      await this.#runner.run(["rm", "--force", this.containerName], { timeoutMs: 10_000 }).catch(() => undefined);
      this.#state = "failed";
      this.#failure = error instanceof Error ? error.message : String(error);
      if (error instanceof DockerUnavailableError) throw error;
      throw new DockerUnavailableError(`Isolated mode failed closed: ${this.#failure}`, { cause: error });
    }
  }

  containerPath(absoluteHostPath: string): string {
    const absolute = path.resolve(absoluteHostPath);
    const relative = path.relative(this.projectRoot, absolute);
    if (relative === "" ) return "/workspace";
    if (relative.startsWith("..") || path.isAbsolute(relative)) throw new Error("Path is outside the isolated workspace");
    return `/workspace/${relative.split(path.sep).join("/")}`;
  }

  async exec(command: readonly string[], options: DockerCommandOptions = {}): Promise<DockerCommandResult> {
    if (this.#state !== "running") throw new DockerUnavailableError("Isolated backend is not running; host fallback is forbidden");
    const args = ["exec", "--workdir", "/workspace"];
    if (options.input !== undefined) args.push("--interactive");
    args.push(this.containerName, ...command);
    const abort = (): void => { void this.stop(true); };
    options.signal?.addEventListener("abort", abort, { once: true });
    try {
      return await this.#runner.run(args, options);
    } finally {
      options.signal?.removeEventListener("abort", abort);
    }
  }

  async checkedExec(command: readonly string[], options: DockerCommandOptions = {}): Promise<Buffer> {
    const result = await this.exec(command, options);
    if (result.exitCode !== 0) throw outputError(`Container command ${command[0] ?? ""}`, result);
    return result.stdout;
  }

  async stop(force = false): Promise<void> {
    if (this.#stopPromise) return this.#stopPromise;
    if (this.#state === "stopped") return;
    this.#stopPromise = (async () => {
      const command = force ? "kill" : "stop";
      await this.#runner.run([command, ...(force ? [] : ["--time", "2"]), this.containerName], { timeoutMs: 10_000 }).catch(() => undefined);
      this.#state = "stopped";
    })();
    try { await this.#stopPromise; } finally { this.#stopPromise = undefined; }
  }
}
