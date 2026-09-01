import {
  createAgentSession,
  createExtensionRuntime,
  type ModelRuntime,
  type ResourceLoader,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { ThinkingLevel } from "../agent-runtime/model-bindings.js";
import type { UsageSummary } from "../agent-runtime/results.js";

export interface MemoryModelBinding {
  provider: string;
  modelId: string;
  thinkingLevel: ThinkingLevel;
}

export interface MemoryRunnerOptions {
  modelRuntime: ModelRuntime;
  binding: MemoryModelBinding;
  cwd: string;
  agentDir?: string;
}

export interface MemoryCompletion {
  text: string;
  usage: UsageSummary;
}

function memoryResourceLoader(systemPrompt: string): ResourceLoader {
  return {
    getExtensions: () => ({ extensions: [], errors: [], runtime: createExtensionRuntime() }),
    getSkills: () => ({ skills: [], diagnostics: [] }),
    getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }),
    getAgentsFiles: () => ({ agentsFiles: [] }),
    getSystemPrompt: () => systemPrompt,
    getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () => [],
    getAppendSystemPromptSources: () => [],
    extendResources: () => {},
    reload: async () => {},
  };
}

const EMPTY_USAGE: UsageSummary = {
  inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cost: 0, modelCalls: 0,
};

/**
 * Single-turn model call for memory extraction.
 *
 * Flush and consolidation only transform text, so they run tool-less and stateless: no session
 * persistence, no compaction, and no ability to touch the workspace. Usage is reported separately
 * from delegated runs so memory cost stays attributable.
 */
export class MemoryRunner {
  constructor(readonly options: MemoryRunnerOptions) {}

  async complete(systemPrompt: string, userMessage: string, signal?: AbortSignal): Promise<MemoryCompletion> {
    const { binding } = this.options;
    const model = this.options.modelRuntime.getModel(binding.provider, binding.modelId);
    if (!model) throw new Error(`Memory model ${binding.provider}/${binding.modelId} is unavailable`);

    const { session } = await createAgentSession({
      cwd: this.options.cwd,
      agentDir: this.options.agentDir,
      modelRuntime: this.options.modelRuntime,
      model,
      thinkingLevel: binding.thinkingLevel,
      noTools: "all",
      resourceLoader: memoryResourceLoader(systemPrompt),
      sessionManager: SessionManager.inMemory(this.options.cwd),
      settingsManager: SettingsManager.inMemory({
        compaction: { enabled: false },
        retry: { enabled: false },
      }),
    });

    try {
      if (signal?.aborted) return { text: "", usage: { ...EMPTY_USAGE } };
      const abort = signal ? () => { void session.abort(); } : undefined;
      if (abort) signal?.addEventListener("abort", abort, { once: true });
      try {
        await session.prompt(userMessage);
      } finally {
        if (abort) signal?.removeEventListener("abort", abort);
      }

      const usage: UsageSummary = { ...EMPTY_USAGE };
      let text = "";
      for (const message of session.messages) {
        if (message.role !== "assistant") continue;
        if ("usage" in message && message.usage) {
          usage.inputTokens += message.usage.input ?? 0;
          usage.outputTokens += message.usage.output ?? 0;
          usage.cacheReadTokens += message.usage.cacheRead ?? 0;
          usage.cacheWriteTokens += message.usage.cacheWrite ?? 0;
          usage.cost += message.usage.cost?.total ?? 0;
          usage.modelCalls += 1;
        }
        for (const block of message.content) {
          if (typeof block === "object" && block && "type" in block && block.type === "text") {
            text += (block as { text?: string }).text ?? "";
          }
        }
      }
      return { text: text.trim(), usage };
    } finally {
      session.dispose();
    }
  }
}
