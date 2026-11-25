import { rmSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  fauxAssistantMessage,
  fauxProvider,
  type FauxProviderHandle,
  type FauxResponseStep,
} from "@earendil-works/pi-ai";
import {
  type AgentSession,
  createAgentSession,
  createExtensionRuntime,
  DefaultResourceLoader,
  type InlineExtension,
  type ToolDefinition,
  ModelRuntime,
  type ResourceLoader,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";

export interface FakeSessionHarness {
  session: AgentSession;
  provider: FauxProviderHandle;
  /** Isolated temp directory created for the default ModelRuntime; undefined when `modelRuntime` was injected. */
  readonly runtimeDir?: string;
  dispose(): void;
}

export interface FakeSessionOptions {
  tools?: ToolDefinition[];
  extensions?: InlineExtension[];
  settings?: Parameters<typeof SettingsManager.inMemory>[0];
  /** Optional pre-configured isolated ModelRuntime; when omitted, a fresh temp-dir runtime is created and cleaned up on dispose. */
  modelRuntime?: ModelRuntime;
}

function emptyResourceLoader(): ResourceLoader {
  return {
    getExtensions: () => ({ extensions: [], errors: [], runtime: createExtensionRuntime() }),
    getSkills: () => ({ skills: [], diagnostics: [] }),
    getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }),
    getAgentsFiles: () => ({ agentsFiles: [] }),
    getSystemPrompt: () => "You are a deterministic test agent.",
    getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () => [],
    getAppendSystemPromptSources: () => [],
    extendResources: () => {},
    reload: async () => {},
  };
}

/** Creates a network-free Pi AgentSession with scripted model responses. */
export async function createFakeSession(
  responses: FauxResponseStep[] = [fauxAssistantMessage("ok")],
  options: FakeSessionOptions = {},
): Promise<FakeSessionHarness> {
  const provider = fauxProvider({ provider: `context-agent-fake-${crypto.randomUUID()}` });
  provider.setResponses(responses);

  let tempDir: string | undefined;
  let cleanedUp = false;
  const cleanupTempDir = (): void => {
    if (cleanedUp || !tempDir) return;
    cleanedUp = true;
    try {
      rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup on dispose.
    }
  };

  try {
    let modelRuntime = options.modelRuntime;
    if (!modelRuntime) {
      tempDir = await mkdtemp(path.join(tmpdir(), "context-agent-fake-session-"));
      modelRuntime = await ModelRuntime.create({
        authPath: path.join(tempDir, "auth.json"),
        modelsPath: path.join(tempDir, "models.json"),
        modelsStorePath: path.join(tempDir, "models-store.json"),
        allowModelNetwork: false,
      });
    }
    // Registration starts its own un-awaited background refresh, and of two overlapping refreshes
    // the SDK keeps whichever takes its sequence number last. Capture the background one, let it
    // settle, then refresh once more so the snapshot cannot change under the caller afterwards.
    const background: Promise<unknown>[] = [];
    const refresh = modelRuntime.refresh.bind(modelRuntime);
    modelRuntime.refresh = (refreshOptions) => {
      const pending = refresh(refreshOptions);
      background.push(pending);
      return pending;
    };
    try {
      modelRuntime.registerNativeProvider(provider.provider);
    } finally {
      modelRuntime.refresh = refresh;
    }
    await Promise.allSettled(background);
    await modelRuntime.refresh({ allowNetwork: false });

    const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, ...options.settings });
    let resourceLoader: ResourceLoader = emptyResourceLoader();
    if (options.extensions) {
      resourceLoader = new DefaultResourceLoader({
        cwd: process.cwd(), agentDir: process.cwd(),
        settingsManager, noExtensions: true, extensionFactories: options.extensions,
        noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
        systemPrompt: "You are a deterministic test agent.",
      });
      await resourceLoader.reload();
    }
    const { session } = await createAgentSession({
      model: provider.getModel(),
      thinkingLevel: "off",
      modelRuntime,
      resourceLoader,
      noTools: "builtin",
      tools: (options.tools ?? []).map((tool) => tool.name),
      customTools: options.tools,
      sessionManager: SessionManager.inMemory(),
      settingsManager,
    });

    return {
      session,
      provider,
      ...(tempDir ? { runtimeDir: tempDir } : {}),
      dispose: () => {
        try {
          session.dispose();
        } finally {
          cleanupTempDir();
        }
      },
    };
  } catch (error) {
    cleanupTempDir();
    throw error;
  }
}
