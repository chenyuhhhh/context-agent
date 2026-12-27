import type { Api, Model } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { ModelSpec } from "../app-shell/config.js";
import { OPENAI_CODEX_MODELS, type EvaluationModelConfiguration } from "../evaluation/config.js";
import { checkProviderUsableOffline } from "../memory/memory-model.js";
import type { DelegatedRole } from "./contracts.js";
import { ModelBindingRegistry, type ModelBindingInput, type ThinkingLevel } from "./model-bindings.js";

export const DEFAULT_EXECUTOR_THINKING_LEVEL: ThinkingLevel = "medium";
export const DEFAULT_RESEARCH_THINKING_LEVEL: ThinkingLevel = "low";

export type DelegatedRoleModelSource = "explicit" | "config" | "main" | "evaluation" | "default";

export interface ResolvedRoleModel {
  role: DelegatedRole;
  provider: string;
  modelId: string;
  thinkingLevel: ThinkingLevel;
  source: DelegatedRoleModelSource;
  usable: boolean;
  warning?: string;
  /** Only a direct credential warning can be collapsed into a sign-in reminder. */
  missingCredentials?: true;
}

export interface RoleModelResolutionOptions {
  modelRuntime: ModelRuntime;
  explicit?: Partial<Record<DelegatedRole, ModelSpec>>;
  configured?: Partial<Record<DelegatedRole, ModelSpec>>;
  evaluationModels?: EvaluationModelConfiguration;
  getMainModel: () => Model<Api> | undefined;
  getMainThinkingLevel?: () => ThinkingLevel | undefined;
}

type ResolvedRoles = Record<DelegatedRole, ResolvedRoleModel>;

export class RoleModelController {
  readonly registry = new ModelBindingRegistry();
  readonly #options: RoleModelResolutionOptions;
  #resolved?: ResolvedRoles;
  #generation = 0;

  constructor(options: RoleModelResolutionOptions) {
    this.#options = options;
  }

  /** Last synchronized roles, or undefined before the first sync. */
  snapshot(): ResolvedRoles | undefined {
    return this.#resolved;
  }

  async sync(): Promise<{ resolved: ResolvedRoles; warnings: string[] }> {
    const generation = ++this.#generation;
    const matrix = this.#options.evaluationModels;
    const model = matrix ? undefined : this.#options.getMainModel();
    const main = model && { provider: model.provider, modelId: model.id };
    const orchestrator = matrix?.orchestrator ?? (main && {
      ...main,
      thinkingLevel: this.#options.getMainThinkingLevel?.() ?? "high",
    });

    const [execution, research] = await Promise.all([
      this.#resolve("execution", main),
      this.#resolve("research", main),
    ]);
    const resolved = Object.freeze({ execution: Object.freeze(execution), research: Object.freeze(research) });
    const warnings = [execution, research].flatMap((result) => result.warning ? [result.warning] : []);

    // A slow offline auth check must not revert a more recent main-model switch.
    if (generation === this.#generation) {
      if (orchestrator) this.#bind({ role: "orchestrator", ...orchestrator });
      this.#bind(execution);
      this.#bind(research);
      this.#resolved = resolved;
    }
    return { resolved, warnings };
  }

  #bind(input: ModelBindingInput): void {
    const current = this.registry.get(input.role);
    if (
      current?.provider === input.provider &&
      current.modelId === input.modelId &&
      current.thinkingLevel === input.thinkingLevel
    ) return;
    this.registry.set(input);
  }

  async #resolve(role: DelegatedRole, main: ModelSpec | undefined): Promise<ResolvedRoleModel> {
    const matrix = this.#options.evaluationModels;
    if (matrix) return this.#check(role, matrix[role], "evaluation");

    const explicit = this.#options.explicit?.[role];
    if (explicit) return this.#check(role, explicit, "explicit");

    const configured = this.#options.configured?.[role];
    if (configured) {
      const candidate = await this.#check(role, configured, "config");
      if (candidate.usable || !main) return candidate;
      const fallback = await this.#check(role, main, "main");
      delete fallback.missingCredentials;
      fallback.warning = [
        candidate.warning,
        `Falling back to the main model ${main.provider}/${main.modelId}.`,
        fallback.warning,
      ].filter(Boolean).join(" ");
      return fallback;
    }

    // ADR-0026: a missing credential is never permission to switch providers.
    if (main) return this.#check(role, main, "main");
    return this.#check(role, OPENAI_CODEX_MODELS[role], "default");
  }

  async #check(role: DelegatedRole, spec: ModelSpec, source: DelegatedRoleModelSource): Promise<ResolvedRoleModel> {
    const { modelRuntime } = this.#options;
    const { provider, modelId } = spec;
    const defaultThinking = role === "execution" ? DEFAULT_EXECUTOR_THINKING_LEVEL : DEFAULT_RESEARCH_THINKING_LEVEL;
    const thinkingLevel = spec.thinkingLevel ?? defaultThinking;
    const binding = { role, provider, modelId, thinkingLevel, source };
    const description = `${role} model ${provider}/${modelId}`;
    if (!modelRuntime.getModel(provider, modelId)) {
      return {
        ...binding,
        usable: false,
        warning: `The ${description} is not registered. Register it or choose a registered model.`,
      };
    }
    if (!(await checkProviderUsableOffline(modelRuntime, provider))) {
      return {
        ...binding,
        usable: false,
        missingCredentials: true,
        warning: `No credentials found for the ${description}. Configure credentials for ${provider}.`,
      };
    }
    return { ...binding, usable: true };
  }
}
