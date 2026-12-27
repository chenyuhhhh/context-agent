import type { Api, Model } from "@earendil-works/pi-ai";
import type { ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { ThinkingLevel } from "../agent-runtime/model-bindings.js";
import { checkProviderUsableOffline } from "../memory/memory-model.js";
import type { ModelSpec } from "./config.js";

/** An explicit selection must exist. A configured preference also needs offline credentials. */
export async function selectPlanner(
  runtime: ModelRuntime,
  options: { model?: Required<ModelSpec>; thinkingLevel?: ThinkingLevel },
  configured: ModelSpec | undefined,
  warn: (message: string) => void,
): Promise<{ model?: Model<Api>; thinkingLevel?: ThinkingLevel }> {
  const spec = options.model ?? configured;
  if (!spec) return { thinkingLevel: options.thinkingLevel };
  const model = runtime.getModel(spec.provider, spec.modelId);
  if (options.model) {
    if (!model) throw new Error(`Configured model ${spec.provider}/${spec.modelId} is unavailable`);
    return { model, thinkingLevel: options.model.thinkingLevel };
  }
  if (model && await checkProviderUsableOffline(runtime, spec.provider)) {
    return { model, thinkingLevel: options.thinkingLevel ?? spec.thinkingLevel ?? "high" };
  }
  const reason = model ? "has no configured credentials" : "is not registered";
  warn(`Configured planner ${spec.provider}/${spec.modelId} ${reason}. Falling back to Pi's model selection.`);
  return { thinkingLevel: options.thinkingLevel };
}

/** Seed the role registry before Pi selects the actual session model. Do not override Pi's choice. */
export function initialSessionModel(runtime: ModelRuntime, manager: SessionManager, settings: SettingsManager) {
  const session = manager.buildSessionContext();
  const restored = session.messages.length ? session.model : undefined;
  if (restored) {
    const model = runtime.getModel(restored.provider, restored.modelId);
    if (model && runtime.hasConfiguredAuth(model.provider)) return model;
  }
  const provider = settings.getDefaultProvider();
  const id = settings.getDefaultModel();
  if (provider && id) {
    const model = runtime.getModel(provider, id);
    if (model && runtime.hasConfiguredAuth(model.provider)) return model;
  }
  return runtime.getAvailableSnapshot()[0];
}
