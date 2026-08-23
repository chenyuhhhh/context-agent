import { appendFile, mkdir, readdir, rm, stat } from "node:fs/promises";
import path from "node:path";

export type ProductEventCategory = "task" | "packet" | "run" | "tool" | "shadow" | "memory" | "policy" | "lifecycle";

export interface ProductEvent {
  id: string;
  at: string;
  category: ProductEventCategory;
  type: string;
  projectId?: string;
  sessionId?: string;
  taskId?: string;
  runId?: string;
  role?: string;
  status?: string;
  durationMs?: number;
  usage?: Record<string, number>;
  data?: Record<string, unknown>;
}

export interface EventLogOptions {
  directory: string;
  debug?: boolean;
  retentionDays?: number;
  now?: () => Date;
}

const BODY_KEYS = /^(content|body|text|prompt|context|packet|messages?|thinking|toolOutput|raw)$/i;

function sanitize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sanitize);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, BODY_KEYS.test(key) ? "[omitted]" : sanitize(item)]));
}

/** Local JSONL audit log. Normal mode strips likely正文 fields; debug logs are isolated and expirable. */
export class EventLog {
  readonly #directory: string;
  readonly #debug: boolean;
  readonly #retentionDays: number;
  readonly #now: () => Date;

  constructor(options: EventLogOptions) {
    this.#directory = options.directory;
    this.#debug = options.debug ?? false;
    this.#retentionDays = options.retentionDays ?? 7;
    this.#now = options.now ?? (() => new Date());
  }

  get debug(): boolean { return this.#debug; }

  async append(input: Omit<ProductEvent, "id" | "at"> & Partial<Pick<ProductEvent, "id" | "at">>): Promise<ProductEvent> {
    const now = this.#now();
    const event: ProductEvent = {
      ...input,
      id: input.id ?? crypto.randomUUID(),
      at: input.at ?? now.toISOString(),
      data: input.data ? (this.#debug ? structuredClone(input.data) : sanitize(input.data) as Record<string, unknown>) : undefined,
    };
    const target = path.join(this.#directory, this.#debug ? "debug" : "events", `${event.at.slice(0, 10)}.jsonl`);
    await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    await appendFile(target, `${JSON.stringify(event)}\n`, { encoding: "utf8", mode: 0o600 });
    return event;
  }

  async purgeDebug(): Promise<void> {
    await rm(path.join(this.#directory, "debug"), { recursive: true, force: true });
  }

  async enforceRetention(): Promise<number> {
    const directory = path.join(this.#directory, "debug");
    let names: string[];
    try { names = await readdir(directory); } catch { return 0; }
    const cutoff = this.#now().getTime() - this.#retentionDays * 86_400_000;
    let removed = 0;
    await Promise.all(names.map(async (name) => {
      const file = path.join(directory, name);
      if ((await stat(file)).mtimeMs < cutoff) { await rm(file, { recursive: true, force: true }); removed += 1; }
    }));
    return removed;
  }
}
