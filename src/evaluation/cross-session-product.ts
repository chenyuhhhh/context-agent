import type { ProductPaths } from "../app-shell/paths.js";
import type { ProbeSessionFactory } from "./compaction-stress.js";
import {
  type BaseProductProbeSessionOptions,
  buildProductProbeRuntimeOptions,
  createSharedProductProbeSessionFactory,
  modelContextWindowForProduct,
  type ProductArmConfig,
  productPathsForStateDir,
} from "./product-probe-session.js";

export { buildProductProbeRuntimeOptions, modelContextWindowForProduct, productPathsForStateDir };

export const XS_OFF_ARM = "xs-off";
export const XS_STOCK_ARM = "xs-stock";
export const XS_CARRY_ARM = "xs-carry";
export const XS_CARRY2_ARM = "xs-carry2";
export const XS_CARRY3_ARM = "xs-carry3";
export const XS_NO_REVEAL_ARM = "xs-no-reveal";

export interface CrossSessionArmConfig extends ProductArmConfig {
  /**
   * Optional hook invoked after session 1 finishes disposing and before session 2 starts.
   * Reserved as a clean extension point for later memory writing/surfacing arms.
   */
  betweenSessions?: (context: {
    workspace: string;
    stateDir: string;
    paths: ProductPaths;
  }) => Promise<void>;
}

/**
 * Shipped cross-session product arms.
 *
 * All arms disable subagent delegation so cross-session trials stay comparable and affordable,
 * and every arm sets `compactionLedger: false` explicitly to preserve each arm's original
 * measured behaviour now that `compactionLedger` defaults to `true` in `createProductRuntime`
 * (the `xs-carry*` arms enable the unified ledger via `memoryMode: "ledger"` instead).
 * Additional arms that vary how memory is written or surfaced can be registered here or passed
 * via `ProductProbeSessionOptions.arms`.
 */
export const DEFAULT_CROSS_SESSION_ARMS: Readonly<Record<string, CrossSessionArmConfig>> = {
  [XS_OFF_ARM]: {
    name: XS_OFF_ARM,
    description: "Product runtime with memory and compaction ledger disabled (delegation off; lower bound).",
    revealMode: "normal",
    features: { delegation: false, contextPacket: true, memory: false },
    runtimeOptions: { compactionLedger: false },
  },
  [XS_STOCK_ARM]: {
    name: XS_STOCK_ARM,
    description: "Legacy free-form flush product baseline (memory on, legacy-flush mode, compaction ledger off, delegation off).",
    revealMode: "normal",
    features: { delegation: false, contextPacket: true, memory: true },
    runtimeOptions: { memoryMode: "legacy-flush", compactionLedger: false },
  },
  [XS_CARRY_ARM]: {
    name: XS_CARRY_ARM,
    description:
      "Unified observation ledger v2 across compaction and sessions (workspace-only carry policy; delegation off).",
    revealMode: "normal",
    features: { delegation: false, contextPacket: true, memory: true },
    runtimeOptions: { memoryMode: "ledger", compactionLedger: false, ledger: { carryPolicy: "workspace-only" } },
  },
  [XS_CARRY2_ARM]: {
    name: XS_CARRY2_ARM,
    description:
      "Unified observation ledger v2 with recent-sessions carry policy (carries environment observations from recent sessions regardless of durability; user entries workspace-only; delegation off).",
    revealMode: "normal",
    features: { delegation: false, contextPacket: true, memory: true },
    runtimeOptions: { memoryMode: "ledger", compactionLedger: false, ledger: { carryPolicy: "recent-sessions" } },
  },
  [XS_CARRY3_ARM]: {
    name: XS_CARRY3_ARM,
    description:
      "Unified observation ledger v2 with recent-sessions-v2 carry policy (user/workspace prioritized ahead of recent non-empty sessions, non-greedy cap, suppresses redundant session overrides; delegation off).",
    revealMode: "normal",
    features: { delegation: false, contextPacket: true, memory: true },
    runtimeOptions: { memoryMode: "ledger", compactionLedger: false, ledger: { carryPolicy: "recent-sessions-v2" } },
  },
  [XS_NO_REVEAL_ARM]: {
    name: XS_NO_REVEAL_ARM,
    description: "Legacy free-form flush runtime with compaction ledger off and revealMode='none' (chance/rediscovery floor).",
    revealMode: "none",
    features: { delegation: false, contextPacket: true, memory: true },
    runtimeOptions: { memoryMode: "legacy-flush", compactionLedger: false },
  },
};

export function validateCrossSessionArm(
  arm: string,
  customArms?: Readonly<Record<string, CrossSessionArmConfig>>,
): void {
  const registry = customArms ? { ...DEFAULT_CROSS_SESSION_ARMS, ...customArms } : DEFAULT_CROSS_SESSION_ARMS;
  if (!Object.prototype.hasOwnProperty.call(registry, arm)) {
    throw new Error(`Unknown cross-session arm: ${arm} (registered: ${Object.keys(registry).join(", ")})`);
  }
}

export function resolveCrossSessionArm(
  arm: string,
  customArms?: Readonly<Record<string, CrossSessionArmConfig>>,
): CrossSessionArmConfig {
  validateCrossSessionArm(arm, customArms);
  const registry = customArms ? { ...DEFAULT_CROSS_SESSION_ARMS, ...customArms } : DEFAULT_CROSS_SESSION_ARMS;
  return registry[arm]!;
}

export interface ProductProbeSessionOptions extends BaseProductProbeSessionOptions {
  /** Optional custom arm registry merged over `DEFAULT_CROSS_SESSION_ARMS`. */
  arms?: Readonly<Record<string, CrossSessionArmConfig>>;
}

/**
 * `ProbeSessionFactory` backed by the real product runtime (`createProductRuntime`).
 *
 * Each session runs with `cwd = workspace`, isolated per-trial `ProductPaths` under `stateDir`
 * (persisting between session 1 and session 2), `safetyMode: "bwrap"` with network disabled,
 * headless mode, `model` bound to the caller's CLI model binding, and `memoryModel` bound to the
 * same provider/model without an explicit `thinkingLevel` so product defaults apply.
 * Disposing the returned `ProbeSession` awaits `runtime.dispose()`, draining the shutdown memory
 * flush and any background consolidation before returning.
 */
export function createProductProbeSessionFactory(options: ProductProbeSessionOptions): ProbeSessionFactory {
  return createSharedProductProbeSessionFactory({
    ...options,
    stateDirPrefix: "context-agent-xs-",
    resolveArm: (arm, armConfig) =>
      armConfig && typeof armConfig === "object" && "features" in armConfig
        ? (armConfig as CrossSessionArmConfig)
        : resolveCrossSessionArm(arm, options.arms),
  });
}
