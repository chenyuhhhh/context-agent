#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { InteractiveMode, runPrintMode } from "@earendil-works/pi-coding-agent";
import { EventLog } from "./observability/event-log.js";
import { ensureProductDirectories } from "./app-shell/directories.js";
import { resolveProductPaths } from "./app-shell/paths.js";
import { createProductRuntime } from "./app-shell/runtime.js";
import { importPiConfiguration } from "./app-shell/pi-config-import.js";
import type { ThinkingLevel } from "./agent-runtime/model-bindings.js";
import type { EvaluationVariant } from "./evaluation/config.js";
import { parseProductEvaluationVariant } from "./evaluation/features.js";

const VERSION = "0.1.0";
const HELP = `context-agent ${VERSION}

Usage:
  context-agent [options] [message]

Options:
  -p, --print <message>  Run a single prompt and exit
      --mode MODE        Print output format: text or json
  -c, --continue         Continue the most recent project session
      --no-session       Do not persist the session
      --auto-approve     Explicitly authorize Task Plans without confirmation (required for headless delegation)
      --debug            Save full debug events (retained seven days)
      --isolated         Route every file/process tool through fresh Docker
      --external-isolated
                        Use an externally managed container boundary (benchmark adapters only)
      --sandbox-image X  Use an installed fixed Docker image (default is digest-pinned Node 22.19)
      --sandbox-network  Enable network for this isolated run (explicit opt-in)
      --provider NAME    Select the main model provider
      --model ID         Select the main model (requires --provider)
      --thinking LEVEL   Set main thinking level
      --import-pi-provider NAME
                        Explicitly import one provider from ~/.pi/agent and exit
      --eval-variant NAME
                        Run a product ablation variant (delegation|context|shadow|full)
      --eval-seed N      Set the reproducible uint32 evaluation seed
      --purge-debug      Delete all saved debug events and exit
  -h, --help             Show this help
  -v, --version          Show the version
`;

interface CliOptions {
  message?: string;
  continueRecent: boolean;
  persistent: boolean;
  debug?: boolean;
  autoApprove?: boolean;
  purgeDebug?: boolean;
  safetyMode?: "guarded" | "isolated" | "external-isolated";
  sandbox?: { image?: string; networkEnabled?: boolean };
  model?: { provider?: string; modelId?: string; thinkingLevel?: ThinkingLevel };
  importPiProviders?: string[];
  evaluation?: { variant?: Exclude<EvaluationVariant, "pi-baseline">; seed?: number };
  outputMode?: "text" | "json";
}

const THINKING_LEVELS = new Set<ThinkingLevel>(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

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
    } else if (arg === "--auto-approve") {
      options.autoApprove = true;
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
      if (!thinkingLevel || !THINKING_LEVELS.has(thinkingLevel)) throw new Error("--thinking requires off|minimal|low|medium|high|xhigh|max");
      options.model = { ...options.model, thinkingLevel };
      index += 1;
    } else if (arg === "--eval-variant") {
      const variant = parseProductEvaluationVariant(args[index + 1]);
      if (!variant) throw new Error("--eval-variant requires delegation|context|shadow|full");
      options.evaluation = { ...options.evaluation, variant };
      index += 1;
    } else if (arg === "--eval-seed") {
      const seed = Number(args[index + 1]);
      if (!Number.isSafeInteger(seed) || seed < 0 || seed > 0xffff_ffff) throw new Error("--eval-seed requires a uint32 integer");
      options.evaluation = { ...options.evaluation, seed };
      index += 1;
    } else if (arg === "--isolated") {
      options.safetyMode = "isolated";
    } else if (arg === "--external-isolated") {
      options.safetyMode = "external-isolated";
    } else if (arg === "--sandbox-network") {
      options.safetyMode = "isolated";
      options.sandbox = { ...options.sandbox, networkEnabled: true };
    } else if (arg === "--sandbox-image") {
      const image = args[index + 1];
      if (!image) throw new Error("--sandbox-image requires an image");
      options.safetyMode = "isolated";
      options.sandbox = { ...options.sandbox, image };
      index += 1;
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
  if (options.model && (!options.model.provider || !options.model.modelId)) throw new Error("--provider and --model must be supplied together");
  if (options.model && !options.model.thinkingLevel) options.model.thinkingLevel = "high";
  if (options.evaluation?.variant && options.evaluation.seed === undefined) options.evaluation.seed = 0;
  if (options.evaluation?.seed !== undefined && !options.evaluation.variant) throw new Error("--eval-seed requires --eval-variant");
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
    process.stdout.write(`Imported Pi providers: ${imported.providers.join(", ")} (credentials: ${imported.credentialsImported.join(", ") || "none"}; custom models: ${imported.modelDefinitionsImported.join(", ") || "none"}).\n`);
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
  const environmentSeed = process.env.CONTEXT_AGENT_EVAL_SEED === undefined ? undefined : Number(process.env.CONTEXT_AGENT_EVAL_SEED);
  if (environmentSeed !== undefined && (!Number.isSafeInteger(environmentSeed) || environmentSeed < 0 || environmentSeed > 0xffff_ffff)) {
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
      const output = diagnostic.type === "error" ? process.stderr : process.stdout;
      output.write(`[${diagnostic.type}] ${diagnostic.message}\n`);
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
  try { return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href; }
  catch { return import.meta.url === pathToFileURL(process.argv[1]).href; }
}

if (isMainModule()) {
  main().catch((error: unknown) => {
    process.stderr.write(`context-agent: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
