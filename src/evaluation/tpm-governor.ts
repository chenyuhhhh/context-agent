import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Evaluation-only token-per-minute governor, installed as `globalThis.fetch` for one provider host.
 *
 * It sits below both product snapshots of an A/B, so neither arm's code changes. Product memory
 * calls deliberately never retry a 429; without this layer a throttled flush silently removes the
 * treatment under test while the trial still reports `completed`.
 *
 * Kept free of runtime relative imports so `scripts/paired-ab.mjs` can load it via type stripping.
 */
export type CallClass = "main" | "memory";

export interface CallStats {
  requests: number;
  /** Time spent held back or backing off, which counts against the caller's own deadline. */
  waitMs: number;
  rateLimitRetries: number;
  /** Requests whose rate-limit error was handed back to the caller after the last retry. */
  exhausted: number;
}

export type GovernorStats = Record<CallClass, CallStats>;

export interface TpmGovernorOptions {
  limitTpm: number;
  /** Share of the limit main-session requests may fill; the rest is headroom for memory calls. */
  mainShare?: number;
  memoryShare?: number;
  maxRetries?: number;
  shouldGovern: (url: string) => boolean;
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal | null) => Promise<void>;
  random?: () => number;
  onRateLimit?: (info: { scope?: string; callClass: CallClass; attempt: number; waitMs: number }) => void;
}

const WINDOW_MS = 60_000;
const MAX_PEEK_BYTES = 256 * 1024;
const EXHAUSTED_QUOTA_RE = /insufficient_quota|exceeded your current quota|billing|credit balance|out of budget/i;
const RATE_LIMIT_RE = /rate[\s_-]?limit|too many requests|tokens per min|requests per min/i;
const PREAMBLE_EVENTS = new Set(["response.created", "response.in_progress", "response.queued"]);

/** A throttle that clears on its own, as opposed to an account that has run out of quota. */
export function isTemporaryRateLimit(text: string): boolean {
  return RATE_LIMIT_RE.test(text) && !EXHAUSTED_QUOTA_RE.test(text);
}

export function isQuotaExhausted(text: string): boolean {
  return EXHAUSTED_QUOTA_RE.test(text);
}

export function parseRetryAfterMs(text: string, headers?: Headers): number | undefined {
  const ms = Number.parseFloat(headers?.get("retry-after-ms") ?? "");
  if (Number.isFinite(ms)) return Math.max(0, ms);
  const seconds = Number.parseFloat(headers?.get("retry-after") ?? "");
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const match = /try again in\s+(?:(\d+)m(?!s))?\s*(?:([\d.]+)(ms|s))?/i.exec(text);
  if (!match || (!match[1] && !match[2])) return undefined;
  const minutes = match[1] ? Number(match[1]) * 60_000 : 0;
  const rest = match[2] ? Number.parseFloat(match[2]) * (match[3]!.toLowerCase() === "ms" ? 1 : 1000) : 0;
  return Math.ceil(minutes + rest);
}

function defaultSleep(ms: number, signal?: AbortSignal | null): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function emptyStats(): GovernorStats {
  const zero = (): CallStats => ({ requests: 0, waitMs: 0, rateLimitRetries: 0, exhausted: 0 });
  return { main: zero(), memory: zero() };
}

/** Error text carried by one parsed SSE payload, across the shapes the Responses API uses. */
function errorTextOf(payload: Record<string, unknown>): string | undefined {
  const response = payload.response as { error?: unknown } | undefined;
  const error = payload.error ?? (payload.type === "response.failed" ? response?.error : undefined);
  if (error) return JSON.stringify(error);
  return payload.type === "error" ? JSON.stringify(payload) : undefined;
}

/**
 * OpenAI can answer 200 and report the rate limit as the first real stream event. Read past the
 * preamble only: once output has started the stream is handed over untouched and never replayed.
 */
async function peekStream(response: Response): Promise<{ error?: string; response: Response }> {
  const reader = response.body!.getReader();
  const chunks: Uint8Array[] = [];
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  let ended = false;
  let error: string | undefined;
  let decided = false;
  while (!decided && bytes < MAX_PEEK_BYTES) {
    const { done, value } = await reader.read();
    if (done) {
      ended = true;
      break;
    }
    chunks.push(value);
    bytes += value.byteLength;
    text += decoder.decode(value, { stream: true });
    const blocks = text.split(/\r?\n\r?\n/);
    text = blocks.pop() ?? "";
    for (const block of blocks) {
      const data = block
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trimStart())
        .join("\n");
      if (!data) continue;
      let payload: Record<string, unknown> | undefined;
      try {
        payload = JSON.parse(data) as Record<string, unknown>;
      } catch {
        // Not JSON (e.g. "[DONE]"): leave interpretation to the SDK.
      }
      error = payload ? errorTextOf(payload) : undefined;
      if (error === undefined && payload && PREAMBLE_EVENTS.has(String(payload.type))) continue;
      decided = true;
      break;
    }
  }
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      if (ended) controller.close();
    },
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    cancel: (reason) => reader.cancel(reason),
  });
  return {
    ...(error !== undefined ? { error } : {}),
    response: new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers }),
  };
}

export class TpmGovernor {
  readonly #options: TpmGovernorOptions;
  readonly #scope = new AsyncLocalStorage<string>();
  readonly #stats = new Map<string, GovernorStats>();
  readonly #baseFetch: typeof globalThis.fetch;
  readonly #now: () => number;
  readonly #sleep: NonNullable<TpmGovernorOptions["sleep"]>;
  #window: Array<{ at: number; tokens: number }> = [];
  #pausedUntil = 0;
  /** Starts conservative; recalibrated from the "Requested N" figure in rate-limit errors. */
  #charsPerToken = 3;

  constructor(options: TpmGovernorOptions) {
    if (!(options.limitTpm > 0)) throw new Error("limitTpm must be positive");
    this.#options = options;
    this.#baseFetch = options.fetch ?? globalThis.fetch;
    this.#now = options.now ?? Date.now;
    this.#sleep = options.sleep ?? defaultSleep;
  }

  /** Attribute every request started inside `run` to `scope`. */
  withScope<T>(scope: string, run: () => Promise<T>): Promise<T> {
    this.#stats.set(scope, emptyStats());
    return this.#scope.run(scope, run);
  }

  statsFor(scope: string): GovernorStats {
    return structuredClone(this.#stats.get(scope) ?? emptyStats());
  }

  readonly fetch: typeof globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (!this.#options.shouldGovern(url) || typeof init?.body !== "string") return this.#baseFetch(input, init);

    const body = init.body;
    const callClass = this.#classify(body);
    const scope = this.#scope.getStore();
    const stats = (scope !== undefined ? this.#stats.get(scope) : undefined)?.[callClass];
    const maxRetries = this.#options.maxRetries ?? 6;
    if (stats) stats.requests += 1;

    for (let attempt = 0; ; attempt += 1) {
      await this.#admit(body.length, callClass, init.signal, stats);
      let response = await this.#baseFetch(input, init);
      let errorText: string | undefined;
      if (response.status === 429) {
        errorText = `rate_limit ${await response.clone().text()}`;
      } else if (response.ok && response.body && response.headers.get("content-type")?.includes("text/event-stream")) {
        const peeked = await peekStream(response);
        response = peeked.response;
        errorText = peeked.error;
      }
      if (errorText === undefined || !isTemporaryRateLimit(errorText)) return response;
      this.#calibrate(errorText, body.length);
      if (attempt >= maxRetries) {
        if (stats) stats.exhausted += 1;
        return response;
      }
      await response.body?.cancel().catch(() => undefined);

      // Memory calls run under a short product deadline, so they back off more gently.
      const backoff = Math.min(15_000, (callClass === "memory" ? 250 : 1_000) * 2 ** attempt);
      const base = Math.max(parseRetryAfterMs(errorText, response.headers) ?? 0, backoff);
      const waitMs = Math.ceil(base * (1 + 0.25 * (this.#options.random ?? Math.random)()));
      this.#pausedUntil = Math.max(this.#pausedUntil, this.#now() + (parseRetryAfterMs(errorText, response.headers) ?? 0));
      if (stats) stats.rateLimitRetries += 1;
      this.#options.onRateLimit?.({ ...(scope !== undefined ? { scope } : {}), callClass, attempt: attempt + 1, waitMs });
      await this.#wait(waitMs, init.signal, stats);
    }
  };

  /** Memory calls are tool-less single turns; the agent's own requests always carry tools. */
  #classify(body: string): CallClass {
    try {
      const tools = (JSON.parse(body) as { tools?: unknown }).tools;
      return Array.isArray(tools) && tools.length > 0 ? "main" : "memory";
    } catch {
      return "main";
    }
  }

  async #admit(chars: number, callClass: CallClass, signal?: AbortSignal | null, stats?: CallStats): Promise<void> {
    const share = callClass === "memory" ? (this.#options.memoryShare ?? 0.9) : (this.#options.mainShare ?? 0.7);
    const cap = this.#options.limitTpm * share;
    for (;;) {
      signal?.throwIfAborted();
      const now = this.#now();
      this.#window = this.#window.filter((entry) => entry.at > now - WINDOW_MS);
      const tokens = Math.ceil(chars / this.#charsPerToken);
      let used = this.#window.reduce((sum, entry) => sum + entry.tokens, 0);
      let waitMs = Math.max(0, this.#pausedUntil - now);
      // An oversized request still goes out once the window is empty rather than waiting forever.
      if (waitMs === 0 && (used + tokens <= cap || this.#window.length === 0)) {
        this.#window.push({ at: now, tokens });
        return;
      }
      if (waitMs === 0) {
        for (const entry of this.#window) {
          used -= entry.tokens;
          waitMs = entry.at + WINDOW_MS - now;
          if (used + tokens <= cap) break;
        }
      }
      await this.#wait(Math.max(1, waitMs), signal, stats);
    }
  }

  async #wait(ms: number, signal?: AbortSignal | null, stats?: CallStats): Promise<void> {
    const started = this.#now();
    try {
      await this.#sleep(ms, signal);
    } finally {
      if (stats) stats.waitMs += this.#now() - started;
    }
  }

  #calibrate(errorText: string, chars: number): void {
    const requested = Number(/Requested (\d+)/.exec(errorText)?.[1]);
    if (requested > 0) this.#charsPerToken = Math.min(6, Math.max(1.5, chars / requested));
  }
}
