#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { InteractiveMode, runPrintMode } from "@earendil-works/pi-coding-agent";
import type { ThinkingLevel } from "./agent-runtime/model-bindings.js";
import { ensureProductDirectories } from "./app-shell/directories.js";
import { resolveProductPaths } from "./app-shell/paths.js";
import { importPiConfiguration } from "./app-shell/pi-config-import.js";
import { createProductRuntime, type ProductMemoryMode } from "./app-shell/runtime.js";
import type { EvaluationVariant } from "./evaluation/config.js";
import { parseProductEvaluationVariant } from "./evaluation/features.js";
import { EventLog } from "./observability/event-log.js";
import type { SafetyMode } from "./tool-policy/guarded-tools.js";

const VERSION = "0.2.0";
const HELP = `context-agent ${VERSION}

Usage:
  context-agent [options] [message]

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
      --thinking LEVEL   Set main thinking level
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
                         Enable in-session compaction ledger (default; accepted as a no-op for compatibility)
      --import-pi-provider NAME
                         Explicitly import one provider from ~/.pi/agent and exit
      --eval-variant NAME
                         Run a product ablation variant (single-agent|delegation|full)
      --eval-seed N      Set the reproducible uint32 evaluation seed
      --purge-debug      Delete all saved debug events and exit
  -h, --help             Show this help
  -v, --version          Show the version
`;

export interface CliOptions {
  message?: string;
  continueRecent: boolean;
  persistent: boolean;
  debug?: boolean;
  purgeDebug?: boolean;
  safetyMode?: SafetyMode;
  sandbox?: { networkEnabled?: boolean };
  model?: { provider?: string; modelId?: string; thinkingLevel?: ThinkingLevel };
  memoryModel?: { provider: string; modelId: string; thinkingLevel?: ThinkingLevel };
  memoryMode?: ProductMemoryMode;
  userRules?: boolean;
  collectUserRules?: boolean;
  compactionLedger?: boolean;
  importPiProviders?: string[];
  evaluation?: { variant?: Exclude<EvaluationVariant, "pi-baseline">; seed?: number };
  outputMode?: "text" | "json";
}

const THINKING_LEVELS = new Set<ThinkingLevel>(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

function parseMemoryModelSpec(spec: string | undefined): {
  provider: string;
  modelId: string;
  thinkingLevel?: ThinkingLevel;
} {
  const trimmed = spec?.trim() ?? "";
  const slashIndex = trimmed.indexOf("/");
  if (slashIndex <= 0 || slashIndex === trimmed.length - 1) {
    throw new Error("--memory-model requires <provider>/<modelId>[:thinking]");
  }
  const provider = trimmed.slice(0, slashIndex).trim();
  const rest = trimmed.slice(slashIndex + 1).trim();
  if (!provider || !rest) {
    throw new Error("--memory-model requires <provider>/<modelId>[:thinking]");
  }
  const lastColon = rest.lastIndexOf(":");
  if (lastColon >= 0) {
    const modelId = rest.slice(0, lastColon).trim();
    const rawThinking = rest.slice(lastColon + 1).trim();
    if (!modelId) {
      throw new Error("--memory-model requires <provider>/<modelId>[:thinking]");
    }
    if (!THINKING_LEVELS.has(rawThinking as ThinkingLevel)) {
      throw new Error("--memory-model thinking level requires off|minimal|low|medium|high|xhigh|max");
    }
    return { provider, modelId, thinkingLevel: rawThinking as ThinkingLevel };
  }
  return { provider, modelId: rest };
}

export function parseArgs(args: string[]): CliOptions | "help" | "version" {
  const options: CliOptions = { continueRecent: false, persistent: true };
  const positional: string[] = [];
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
      const provider = args[index + 1];
      if (!provider) throw new Error("--provider requires a provider");
      options.model = { ...options.model, provider };
      index += 1;
    } else if (arg === "--model") {
      const modelId = args[index + 1];
      if (!modelId) throw new Error("--model requires an ID");
      options.model = { ...options.model, modelId };
      index += 1;
    } else if (arg === "--thinking") {
      const thinkingLevel = args[index + 1] as ThinkingLevel | undefined;
      if (!thinkingLevel || !THINKING_LEVELS.has(thinkingLevel)) {
        throw new Error("--thinking requires off|minimal|low|medium|high|xhigh|max");
      }
      options.model = { ...options.model, thinkingLevel };
      index += 1;
    } else if (arg === "--memory-model") {
      options.memoryModel = parseMemoryModelSpec(args[index + 1]);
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
  if (options.model && (!options.model.provider || !options.model.modelId)) {
    throw new Error("--provider and --model must be supplied together");
  }
  if (options.model && !options.model.thinkingLevel) options.model.thinkingLevel = "high";
  if (options.evaluation?.variant && options.evaluation.seed === undefined) options.evaluation.seed = 0;
  if (options.evaluation?.seed !== undefined && !options.evaluation.variant) {
    throw new Error("--eval-seed requires --eval-variant");
  }
  return options;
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
  const runtime = await createProductRuntime({
    ...options,
    headless: Boolean(options.message),
    model: options.model as { provider: string; modelId: string; thinkingLevel: ThinkingLevel } | undefined,
    evaluation: variant ? { variant, seed: options.evaluation?.seed ?? environmentSeed ?? 0 } : undefined,
  });
  try {
    for (const diagnostic of runtime.diagnostics) {
      process.stderr.write(`[${diagnostic.type}] ${diagnostic.message}\n`);
    }

    if (options.message) {
      await runPrintMode(runtime, {
        mode: options.outputMode ?? "text",
        initialMessage: options.message,
        initialImages: [],
        messages: [],
      });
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

function isMainModule(): boolean {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return import.meta.url === pathToFileURL(process.argv[1]).href;
  }
}

if (isMainModule()) {
  main().catch((error: unknown) => {
    process.stderr.write(`context-agent: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
