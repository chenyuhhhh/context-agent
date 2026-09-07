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
  dispose(): void;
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
  options: { tools?: ToolDefinition[]; extensions?: InlineExtension[]; settings?: Parameters<typeof SettingsManager.inMemory>[0] } = {},
): Promise<FakeSessionHarness> {
  const provider = fauxProvider({ provider: `context-agent-fake-${crypto.randomUUID()}` });
  provider.setResponses(responses);

  const modelRuntime = await ModelRuntime.create();
  modelRuntime.registerNativeProvider(provider.provider);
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
    dispose: () => session.dispose(),
  };
}
