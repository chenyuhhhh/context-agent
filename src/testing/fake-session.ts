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
): Promise<FakeSessionHarness> {
  const provider = fauxProvider({ provider: `context-agent-fake-${crypto.randomUUID()}` });
  provider.setResponses(responses);

  const modelRuntime = await ModelRuntime.create();
  modelRuntime.registerNativeProvider(provider.provider);
  await modelRuntime.refresh({ allowNetwork: false });

  const { session } = await createAgentSession({
    model: provider.getModel(),
    thinkingLevel: "off",
    modelRuntime,
    resourceLoader: emptyResourceLoader(),
    noTools: "all",
    sessionManager: SessionManager.inMemory(),
    settingsManager: SettingsManager.inMemory({ compaction: { enabled: false } }),
  });

  return {
    session,
    provider,
    dispose: () => session.dispose(),
  };
}
