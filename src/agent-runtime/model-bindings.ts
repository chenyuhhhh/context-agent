import type { CognitiveRole } from "./contracts.js";

export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export interface ModelBinding {
  readonly role: CognitiveRole;
  readonly provider: string;
  readonly modelId: string;
  readonly thinkingLevel: ThinkingLevel;
  readonly acceptedData: readonly string[];
  readonly revision: number;
  readonly updatedAt: string;
}

export interface ModelBindingInput {
  role: CognitiveRole;
  provider: string;
  modelId: string;
  thinkingLevel: ThinkingLevel;
  acceptedData?: readonly string[];
}

export interface ModelBindingAuditEvent {
  readonly type: "model_binding_changed";
  readonly role: CognitiveRole;
  readonly at: string;
  readonly previous?: ModelBinding;
  readonly current: ModelBinding;
}

export class ModelBindingError extends Error {
  constructor(
    message: string,
    readonly code: "binding_missing" | "model_unavailable",
  ) {
    super(message);
    this.name = "ModelBindingError";
  }
}

export class ModelBindingRegistry {
  readonly #bindings = new Map<CognitiveRole, ModelBinding>();
  readonly #audit: ModelBindingAuditEvent[] = [];
  readonly #now: () => Date;

  constructor(initial: readonly ModelBindingInput[] = [], now: () => Date = () => new Date()) {
    this.#now = now;
    for (const binding of initial) this.set(binding);
  }

  set(input: ModelBindingInput): ModelBinding {
    const provider = input.provider.trim();
    const modelId = input.modelId.trim();
    if (!provider || !modelId) throw new Error("Model binding provider and modelId are required");
    const previous = this.#bindings.get(input.role);
    const current = Object.freeze({
      role: input.role,
      provider,
      modelId,
      thinkingLevel: input.thinkingLevel,
      acceptedData: Object.freeze([...(input.acceptedData ?? ["delegated task", "context packet"])]),
      revision: (previous?.revision ?? 0) + 1,
      updatedAt: this.#now().toISOString(),
    });
    this.#bindings.set(input.role, current);
    this.#audit.push(Object.freeze({
      type: "model_binding_changed",
      role: input.role,
      at: current.updatedAt,
      previous,
      current,
    }));
    return current;
  }

  get(role: CognitiveRole): ModelBinding | undefined {
    return this.#bindings.get(role);
  }

  require(role: CognitiveRole): ModelBinding {
    const binding = this.get(role);
    if (!binding) throw new ModelBindingError(`No model binding configured for ${role}`, "binding_missing");
    return binding;
  }

  list(): readonly ModelBinding[] {
    return [...this.#bindings.values()];
  }

  auditLog(): readonly ModelBindingAuditEvent[] {
    return [...this.#audit];
  }
}
