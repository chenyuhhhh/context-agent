import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export interface ExecutionLeaseOwner {
  projectId: string;
  token: string;
  pid: number;
  hostname: string;
  acquiredAt: string;
  heartbeatAt: string;
}

export interface ExecutionLeaseOptions {
  directory: string;
  heartbeatMs?: number;
  staleAfterMs?: number;
  now?: () => Date;
  processAlive?: (pid: number) => boolean;
}

export class ExecutionLeaseUnavailableError extends Error {
  constructor(readonly owner?: ExecutionLeaseOwner) {
    super(owner ? `Project mutation lease is held by pid ${owner.pid}` : "Project mutation lease is unavailable");
  }
}

function defaultProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export class ExecutionLease {
  readonly #projectId: string;
  readonly #options: Required<Omit<ExecutionLeaseOptions, "directory">> & { directory: string };
  readonly #leaseDirectory: string;
  readonly #ownerFile: string;
  #owner?: ExecutionLeaseOwner;
  #heartbeat?: NodeJS.Timeout;

  constructor(projectId: string, options: ExecutionLeaseOptions) {
    if (!projectId.trim()) throw new Error("Project Identity is required for an Execution Lease");
    this.#projectId = projectId;
    this.#options = {
      directory: options.directory,
      heartbeatMs: options.heartbeatMs ?? 2_000,
      staleAfterMs: options.staleAfterMs ?? 10_000,
      now: options.now ?? (() => new Date()),
      processAlive: options.processAlive ?? defaultProcessAlive,
    };
    const key = createHash("sha256").update(projectId).digest("hex");
    this.#leaseDirectory = path.join(options.directory, key);
    this.#ownerFile = path.join(this.#leaseDirectory, "owner.json");
  }

  get owner(): ExecutionLeaseOwner | undefined {
    return this.#owner && { ...this.#owner };
  }

  async acquire(): Promise<void> {
    await mkdir(this.#options.directory, { recursive: true, mode: 0o700 });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        await mkdir(this.#leaseDirectory, { mode: 0o700 });
        const now = this.#options.now().toISOString();
        this.#owner = {
          projectId: this.#projectId,
          token: randomUUID(),
          pid: process.pid,
          hostname: os.hostname(),
          acquiredAt: now,
          heartbeatAt: now,
        };
        await this.#writeOwner();
        this.#heartbeat = setInterval(() => void this.#beat(), this.#options.heartbeatMs);
        this.#heartbeat.unref?.();
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        const existing = await this.#readOwner();
        if (!(await this.#reclaimIfStale(existing))) throw new ExecutionLeaseUnavailableError(existing);
      }
    }
    throw new ExecutionLeaseUnavailableError(await this.#readOwner());
  }

  async release(): Promise<void> {
    if (this.#heartbeat) clearInterval(this.#heartbeat);
    this.#heartbeat = undefined;
    const current = await this.#readOwner();
    if (this.#owner && current?.token === this.#owner.token) await rm(this.#leaseDirectory, { recursive: true, force: true });
    this.#owner = undefined;
  }

  async #beat(): Promise<void> {
    if (!this.#owner) return;
    const current = await this.#readOwner();
    if (current?.token !== this.#owner.token) {
      if (this.#heartbeat) clearInterval(this.#heartbeat);
      this.#heartbeat = undefined;
      this.#owner = undefined;
      return;
    }
    this.#owner.heartbeatAt = this.#options.now().toISOString();
    await this.#writeOwner().catch(() => {});
  }

  async #writeOwner(): Promise<void> {
    if (!this.#owner) return;
    const temporary = `${this.#ownerFile}.${this.#owner.token}.tmp`;
    await writeFile(temporary, JSON.stringify(this.#owner), { mode: 0o600 });
    await rename(temporary, this.#ownerFile);
  }

  async #readOwner(): Promise<ExecutionLeaseOwner | undefined> {
    try {
      return JSON.parse(await readFile(this.#ownerFile, "utf8")) as ExecutionLeaseOwner;
    } catch {
      return undefined;
    }
  }

  async #reclaimIfStale(existing?: ExecutionLeaseOwner): Promise<boolean> {
    if (!existing) return false;
    const stale = this.#options.now().getTime() - Date.parse(existing.heartbeatAt) > this.#options.staleAfterMs;
    const localOwnerUnavailable = existing.hostname === os.hostname() && !this.#options.processAlive(existing.pid);
    if (!stale || !localOwnerUnavailable) return false;
    const tombstone = `${this.#leaseDirectory}.stale-${randomUUID()}`;
    try {
      await rename(this.#leaseDirectory, tombstone);
      await rm(tombstone, { recursive: true, force: true });
      return true;
    } catch {
      return false;
    }
  }
}
