#!/usr/bin/env node
import type { ThinkingLevel } from "./agent-runtime/model-bindings.js";
import { listProviderAuth, removeProviderAuth, setProviderApiKey } from "./app-shell/auth.js";
import {
  MAX_ALLOWED_DELEGATIONS_PER_TASK,
  parseModelSpec,
  THINKING_LEVELS,
  type ModelSpec,
} from "./app-shell/config.js";
import { ensureProductDirectories } from "./app-shell/directories.js";
import { resolveProductPaths } from "./app-shell/paths.js";
import { importPiConfiguration } from "./app-shell/pi-config-import.js";
import type { CreateProductRuntimeOptions, ProductMemoryMode } from "./app-shell/runtime.js";
import type { EvaluationVariant } from "./evaluation/config.js";
import { parseProductEvaluationVariant } from "./evaluation/features.js";
import { EventLog } from "./observability/event-log.js";
import type { SafetyMode } from "./tool-policy/guarded-tools.js";

const VERSION = "0.2.0";
const HELP = `context-agent ${VERSION}

Usage:
  context-agent [options] [message]
  context-agent auth <list|set <provider> [--key-env VAR]|remove <provider>>

Auth:
  Standard provider environment variables (e.g. OPENAI_API_KEY, ANTHROPIC_API_KEY,
  OPENROUTER_API_KEY, GEMINI_API_KEY, DEEPSEEK_API_KEY) work directly with zero setup.
  Use "context-agent auth set <provider>" (reads --key-env, stdin, or hidden TTY prompt)
  to store a key in context-agent's own auth.json without installing or importing Pi.

Options:
  -p, --print <message>  Run a single prompt and exit
      --mode MODE        Print output format: text or json
  -c, --continue         Continue the most recent project session
      --no-session       Do not persist the session
      --debug            Save full debug events (retained seven days)
      --sandbox          Require Linux bubblewrap (bwrap) kernel mount/network sandbox (fail-closed)
      --sandbox-network  Allow child network access inside bwrap sandbox (explicit opt-in)
      --no-sandbox       Run with host guarded path/credential policy without kernel namespace isolation
      --external-isolated
                         Use an externally managed container boundary (benchmark adapters only)
      --provider NAME    Select the main model provider
      --model ID         Select the main model (requires --provider)
      --thinking LEVEL   Set main thinking level, with or without --provider and --model
      --executor-model SPEC
                         Select the execution model (<provider>/<modelId>[:thinking])
      --research-model SPEC
                         Select the research model (<provider>/<modelId>[:thinking])
      --max-delegations N
                         Set the per-task delegation limit (1..${MAX_ALLOWED_DELEGATIONS_PER_TASK})
      --memory-model SPEC
                         Select the memory model (<provider>/<modelId>[:thinking], omit :thinking for product defaults)
      --memory-mode MODE Cross-session memory mode: legacy-flush (default), ledger, or dream
                         (dream: search past sessions, take notes, and review memory in the background)
      --collect-user-rules
                         Also save standing rules found in your messages (default: only /memory rules add)
      --no-user-rules    Do not give saved rules to the agent, and collect none
      --no-compaction-ledger
                         Disable in-session compaction ledger v2 + recall_output (default: on)
      --compaction-ledger
                         Enable in-session compaction ledger, including during evaluation
      --import-pi-provider NAME
                         Explicitly import one provider from ~/.pi/agent and exit
      --eval-variant NAME
                         Run a product ablation variant (single-agent|delegation|full)
      --eval-seed N      Set the reproducible uint32 evaluation seed
      --purge-debug      Delete all saved debug events and exit
  -h, --help             Show this help
  -v, --version          Show the version

Model and delegation defaults can also be set under "orchestrator" in config.json.
`;

export type AuthCliCommand =
  | { action: "list" }
  | { action: "set"; provider: string; keyEnv?: string }
  | { action: "remove"; provider: string };

export interface CliOptions {
  message?: string;
  auth?: AuthCliCommand;
  continueRecent: boolean;
  persistent: boolean;
  debug?: boolean;
  purgeDebug?: boolean;
  safetyMode?: SafetyMode;
  sandbox?: { networkEnabled?: boolean };
  model?: Required<ModelSpec>;
  thinkingLevel?: ThinkingLevel;
  orchestrator?: CreateProductRuntimeOptions["orchestrator"];
  memoryModel?: ModelSpec;
  memoryMode?: ProductMemoryMode;
  userRules?: boolean;
  collectUserRules?: boolean;
  compactionLedger?: boolean;
  importPiProviders?: string[];
  evaluation?: { variant?: Exclude<EvaluationVariant, "pi-baseline">; seed?: number };
  outputMode?: "text" | "json";
}

export function parseArgs(args: string[]): CliOptions | "help" | "version" {
  const options: CliOptions = { continueRecent: false, persistent: true };
  if (args[0] === "auth") {
    const action = args[1];
    if (!action || action === "-h" || action === "--help") return "help";
    if (action === "list" || action === "status") {
      if (args.length > 2) throw new Error(`Unexpected argument for auth ${action}: ${args[2]}`);
      options.auth = { action: "list" };
      return options;
    }
    if (action === "remove") {
      const provider = args[2];
      if (!provider || provider.startsWith("-")) throw new Error("auth remove requires <provider>");
      if (args.length > 3) throw new Error(`Unexpected argument for auth remove: ${args[3]}`);
      options.auth = { action: "remove", provider };
      return options;
    }
    if (action === "set") {
      const provider = args[2];
      if (!provider || provider.startsWith("-")) throw new Error("auth set requires <provider> [--key-env VAR]");
      let keyEnv: string | undefined;
      for (let i = 3; i < args.length; i += 1) {
        if (args[i] === "--key-env") {
          keyEnv = args[i + 1];
          if (!keyEnv) throw new Error("--key-env requires an environment variable name");
          i += 1;
        } else {
          throw new Error(`Unknown auth set option: ${args[i]}`);
        }
      }
      options.auth = { action: "set", provider, ...(keyEnv ? { keyEnv } : {}) };
      return options;
    }
    throw new Error(`Unknown auth command: ${action} (expected list|set|remove)`);
  }
  const positional: string[] = [];
  let provider: string | undefined;
  let modelId: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "-h" || arg === "--help") return "help";
    if (arg === "-v" || arg === "--version") return "version";
    if (arg === "-c" || arg === "--continue") {
      options.continueRecent = true;
    } else if (arg === "--no-session") {
      options.persistent = false;
    } else if (arg === "--debug") {
      options.debug = true;
    } else if (arg === "--mode") {
      const mode = args[index + 1];
      if (mode !== "text" && mode !== "json") throw new Error("--mode requires text or json");
      options.outputMode = mode;
      index += 1;
    } else if (arg === "--purge-debug") {
      options.purgeDebug = true;
    } else if (arg === "--import-pi-provider") {
      const provider = args[index + 1];
      if (!provider) throw new Error("--import-pi-provider requires a provider");
      options.importPiProviders = [...(options.importPiProviders ?? []), provider];
      index += 1;
    } else if (arg === "--provider") {
      provider = args[index + 1];
      if (!provider) throw new Error("--provider requires a provider");
      index += 1;
    } else if (arg === "--model") {
      modelId = args[index + 1];
      if (!modelId) throw new Error("--model requires an ID");
      index += 1;
    } else if (arg === "--thinking") {
      const thinkingLevel = args[index + 1] as ThinkingLevel | undefined;
      if (!thinkingLevel || !THINKING_LEVELS.has(thinkingLevel)) {
        throw new Error("--thinking requires off|minimal|low|medium|high|xhigh|max");
      }
      options.thinkingLevel = thinkingLevel;
      index += 1;
    } else if (arg === "--memory-model") {
      options.memoryModel = parseModelSpec(args[index + 1], arg);
      index += 1;
    } else if (arg === "--executor-model" || arg === "--research-model") {
      const role = arg === "--executor-model" ? "executor" : "research";
      options.orchestrator ??= {};
      options.orchestrator[role] = parseModelSpec(args[index + 1], arg);
      index += 1;
    } else if (arg === "--max-delegations") {
      const value = args[index + 1];
      const limit = Number(value);
      if (!/^\d+$/.test(value) || !Number.isSafeInteger(limit) || limit < 1 || limit > MAX_ALLOWED_DELEGATIONS_PER_TASK) {
        throw new Error(`--max-delegations requires an integer from 1 to ${MAX_ALLOWED_DELEGATIONS_PER_TASK}`);
      }
      options.orchestrator ??= {};
      options.orchestrator.maxDelegationsPerTask = limit;
      index += 1;
    } else if (arg === "--memory-mode") {
      const memoryMode = args[index + 1];
      if (memoryMode !== "legacy-flush" && memoryMode !== "ledger" && memoryMode !== "dream") {
        throw new Error("--memory-mode requires legacy-flush, ledger, or dream");
      }
      options.memoryMode = memoryMode;
      index += 1;
    } else if (arg === "--no-user-rules") {
      options.userRules = false;
    } else if (arg === "--collect-user-rules") {
      options.collectUserRules = true;
    } else if (arg === "--compaction-ledger") {
      options.compactionLedger = true;
    } else if (arg === "--no-compaction-ledger") {
      options.compactionLedger = false;
    } else if (arg === "--eval-variant") {
      const variant = parseProductEvaluationVariant(args[index + 1]);
      if (!variant) throw new Error("--eval-variant requires single-agent|delegation|full");
      options.evaluation = { ...options.evaluation, variant };
      index += 1;
    } else if (arg === "--eval-seed") {
      const seed = Number(args[index + 1]);
      if (!Number.isSafeInteger(seed) || seed < 0 || seed > 0xffff_ffff) {
        throw new Error("--eval-seed requires a uint32 integer");
      }
      options.evaluation = { ...options.evaluation, seed };
      index += 1;
    } else if (arg === "--sandbox" || arg === "--bwrap" || arg === "--isolated") {
      options.safetyMode = "bwrap";
    } else if (arg === "--no-sandbox" || arg === "--guarded") {
      options.safetyMode = "guarded";
    } else if (arg === "--external-isolated") {
      options.safetyMode = "external-isolated";
    } else if (arg === "--sandbox-network") {
      options.safetyMode = "bwrap";
      options.sandbox = { ...options.sandbox, networkEnabled: true };
    } else if (arg === "-p" || arg === "--print") {
      const message = args[index + 1];
      if (!message) throw new Error(`${arg} requires a message`);
      options.message = message;
      index += 1;
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      positional.push(arg);
    }
  }
  if (!options.message && positional.length > 0) options.message = positional.join(" ");
  if (provider && modelId) {
    options.model = { provider, modelId, thinkingLevel: options.thinkingLevel ?? "high" };
  } else if (provider || modelId) {
    throw new Error("--provider and --model must be supplied together");
  }
  if (options.evaluation?.variant && options.evaluation.seed === undefined) options.evaluation.seed = 0;
  if (options.evaluation?.seed !== undefined && !options.evaluation.variant) {
    throw new Error("--eval-seed requires --eval-variant");
  }
  return options;
}

async function readApiKeyFromInput(provider: string, keyEnv?: string): Promise<string> {
  if (keyEnv) {
    const value = process.env[keyEnv]?.trim();
    if (!value) throw new Error(`Environment variable ${keyEnv} is not set or empty`);
    return value;
  }
  if (!process.stdin.isTTY) {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    }
    const value = Buffer.concat(chunks).toString("utf8").trim();
    if (!value) throw new Error("No API key received on stdin");
    return value;
  }
  return await new Promise<string>((resolve, reject) => {
    const stdin = process.stdin;
    const stderr = process.stderr;
    stderr.write(`API key for ${provider} (input hidden): `);
    let buffer = "";
    const wasRaw = stdin.isRaw;
    stdin.setRawMode?.(true);
    stdin.resume();
    const cleanup = () => {
      stdin.off("data", onData);
      stdin.setRawMode?.(Boolean(wasRaw));
      stdin.pause();
    };
    const onData = (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      for (const ch of text) {
        if (ch === "\u0003") {
          cleanup();
          stderr.write("\n");
          reject(new Error("Aborted"));
          return;
        }
        if (ch === "\r" || ch === "\n") {
          cleanup();
          stderr.write("\n");
          const trimmed = buffer.trim();
          if (!trimmed) reject(new Error("API key cannot be empty"));
          else resolve(trimmed);
          return;
        }
        if (ch === "\u007f" || ch === "\b") {
          buffer = buffer.slice(0, -1);
        } else if (ch >= " ") {
          buffer += ch;
        }
      }
    };
    stdin.on("data", onData);
  });
}

export async function main(args = process.argv.slice(2)): Promise<void> {
  const options = parseArgs(args);
  if (options === "help") {
    process.stdout.write(HELP);
    return;
  }
  if (options === "version") {
    process.stdout.write(`${VERSION}\n`);
    return;
  }

  if (options.auth) {
    const paths = resolveProductPaths();
    await ensureProductDirectories(paths);
    if (options.auth.action === "list") {
      const status = await listProviderAuth(paths);
      const lines = [
        `Auth file: ${status.authFile}`,
        `Stored providers: ${
          status.stored.length ? status.stored.map((item) => `${item.provider} (${item.type})`).join(", ") : "none"
        }`,
        `Environment providers: ${status.environment.length ? status.environment.join(", ") : "none"}`,
      ];
      process.stdout.write(`${lines.join("\n")}\n`);
      return;
    }
    if (options.auth.action === "set") {
      const apiKey = await readApiKeyFromInput(options.auth.provider, options.auth.keyEnv);
      const savedProvider = await setProviderApiKey(paths.authFile, options.auth.provider, apiKey);
      process.stdout.write(`Saved API key for ${savedProvider} in ${paths.authFile}.\n`);
      return;
    }
    const removed = await removeProviderAuth(paths.authFile, options.auth.provider);
    process.stdout.write(
      removed
        ? `Removed stored credentials for ${options.auth.provider}.\n`
        : `No stored credentials found for ${options.auth.provider}.\n`,
    );
    return;
  }

  if (options.importPiProviders) {
    const paths = resolveProductPaths();
    await ensureProductDirectories(paths);
    const imported = await importPiConfiguration({ paths, providers: options.importPiProviders });
    process.stdout.write(
      `Imported Pi providers: ${imported.providers.join(", ")} (credentials: ${
        imported.credentialsImported.join(", ") || "none"
      }; custom models: ${imported.modelDefinitionsImported.join(", ") || "none"}).\n`,
    );
    return;
  }

  if (options.purgeDebug) {
    const paths = resolveProductPaths();
    await ensureProductDirectories(paths);
    await new EventLog({ directory: paths.logsDir }).purgeDebug();
    process.stdout.write("Debug data purged.\n");
    return;
  }

  process.env.AI_AGENT = "context-agent";
  process.env.PI_CODING_AGENT = "true";
  const environmentVariant = parseProductEvaluationVariant(process.env.CONTEXT_AGENT_EVAL_VARIANT);
  const environmentSeed =
    process.env.CONTEXT_AGENT_EVAL_SEED === undefined ? undefined : Number(process.env.CONTEXT_AGENT_EVAL_SEED);
  if (
    environmentSeed !== undefined &&
    (!Number.isSafeInteger(environmentSeed) || environmentSeed < 0 || environmentSeed > 0xffff_ffff)
  ) {
    throw new Error("CONTEXT_AGENT_EVAL_SEED must be a uint32 integer");
  }
  const variant = options.evaluation?.variant ?? environmentVariant;
  const envRetryMaxRaw = process.env.CONTEXT_AGENT_EVAL_RETRY_MAX_RETRIES;
  const envRetryBaseRaw = process.env.CONTEXT_AGENT_EVAL_RETRY_BASE_DELAY_MS;
  const parseEnvInt = (raw: string | undefined, name: string, min: number, max: number): number | undefined => {
    if (raw === undefined || raw === "") return undefined;
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value < min || value > max) {
      throw new Error(`${name} must be an integer between ${min} and ${max}`);
    }
    return value;
  };
  const evalRetryMax = parseEnvInt(envRetryMaxRaw, "CONTEXT_AGENT_EVAL_RETRY_MAX_RETRIES", 0, 20);
  const evalRetryBaseMs = parseEnvInt(envRetryBaseRaw, "CONTEXT_AGENT_EVAL_RETRY_BASE_DELAY_MS", 100, 60_000);
  const evalRetry =
    evalRetryMax !== undefined || evalRetryBaseMs !== undefined
      ? {
          ...(evalRetryMax !== undefined ? { maxRetries: evalRetryMax } : {}),
          ...(evalRetryBaseMs !== undefined ? { baseDelayMs: evalRetryBaseMs } : {}),
          delegated: {
            ...(evalRetryMax !== undefined ? { maxRetries: Math.min(evalRetryMax, 4) } : {}),
            ...(evalRetryBaseMs !== undefined ? { baseDelayMs: evalRetryBaseMs } : {}),
          },
        }
      : undefined;
  const [{ createProductRuntime }, { InteractiveMode, runPrintMode }] = await Promise.all([
    import("./app-shell/runtime.js"),
    import("@earendil-works/pi-coding-agent"),
  ]);
  const runtime = await createProductRuntime({
    ...options,
    headless: Boolean(options.message),
    ...(evalRetry ? { retry: evalRetry } : {}),
    evaluation: variant ? { variant, seed: options.evaluation?.seed ?? environmentSeed ?? 0 } : undefined,
  });
  try {
    if (options.message || !process.stdin.isTTY || !process.stdout.isTTY) {
      for (const diagnostic of runtime.diagnostics) {
        process.stderr.write(`[${diagnostic.type}] ${diagnostic.message}\n`);
      }
    }
    if (options.message) {
      const exitCode = await runPrintMode(runtime, {
        mode: options.outputMode ?? "text",
        initialMessage: options.message,
        initialImages: [],
        messages: [],
      });
      // Pi emits errors in the JSON event stream, but only sets its exit code in text mode.
      const last = runtime.session.state.messages.at(-1);
      const failed = last?.role === "assistant" && (last.stopReason === "error" || last.stopReason === "aborted");
      if (exitCode || failed) process.exitCode = exitCode || 1;
      return;
    }

    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      throw new Error("Interactive mode requires a TTY; use --print <message>");
    }
    const mode = new InteractiveMode(runtime, {
      migratedProviders: [],
      modelFallbackMessage: runtime.modelFallbackMessage,
      initialMessage: undefined,
      initialImages: [],
      initialMessages: [],
    });
    await mode.run();
  } finally {
    await runtime.dispose();
  }
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    process.stderr.write(`context-agent: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
