import {
  DEFAULT_ARM_EXTENSIONS,
  type ArmExtensionEntry,
  validateArmName,
} from "./compaction-stress-pi.js";
import {
  CODEX_CLI_ARM,
  PROD_BASELINE_ARM,
  PROD_LEDGER_ARM,
  PROD_NO_REVEAL_ARM,
  type ProbeSessionFactory,
  type StressRuntime,
} from "./compaction-stress.js";
import {
  type BaseProductProbeSessionOptions,
  buildProductProbeRuntimeOptions,
  createSharedProductProbeSessionFactory,
  modelContextWindowForProduct,
  type ProductArmConfig,
  productPathsForStateDir,
} from "./product-probe-session.js";

export {
  buildProductProbeRuntimeOptions,
  modelContextWindowForProduct,
  PROD_BASELINE_ARM,
  PROD_LEDGER_ARM,
  PROD_NO_REVEAL_ARM,
  productPathsForStateDir,
  type ProductArmConfig,
  type StressRuntime,
};

/**
 * Shipped single-session forced-compaction arms running on the real product runtime.
 *
 * All arms run with memory enabled, delegation disabled, isolated per-trial state directory,
 * bubblewrap sandbox (network off), headless mode, and `memoryMode` unset (product default
 * legacy-flush). Every arm sets `compactionLedger` explicitly so arm definitions do not drift
 * with runtime defaults: `prod-baseline` and `prod-no-reveal` set `compactionLedger: false`,
 * and `prod-ledger` sets `compactionLedger: true`.
 */
export const DEFAULT_PRODUCT_STRESS_ARMS: Readonly<Record<string, ProductArmConfig>> = {
  [PROD_BASELINE_ARM]: {
    name: PROD_BASELINE_ARM,
    description: "Product runtime with compaction ledger off (memoryMode unset, compactionLedger off, memory on, delegation off).",
    revealMode: "normal",
    features: { delegation: false, contextPacket: true, memory: true },
    runtimeOptions: { compactionLedger: false },
  },
  [PROD_LEDGER_ARM]: {
    name: PROD_LEDGER_ARM,
    description:
      "Product runtime with in-session compaction ledger v2 + recall_output on (memoryMode unset, compactionLedger on, memory on, delegation off).",
    revealMode: "normal",
    features: { delegation: false, contextPacket: true, memory: true },
    runtimeOptions: { compactionLedger: true },
  },
  [PROD_NO_REVEAL_ARM]: {
    name: PROD_NO_REVEAL_ARM,
    description: "Product runtime with compaction ledger off and probe revealMode='none' (chance/rediscovery floor).",
    revealMode: "none",
    features: { delegation: false, contextPacket: true, memory: true },
    runtimeOptions: { compactionLedger: false },
  },
};

export function validateProductStressArm(
  arm: string,
  customArms?: Readonly<Record<string, ProductArmConfig>>,
): void {
  const registry = customArms ? { ...DEFAULT_PRODUCT_STRESS_ARMS, ...customArms } : DEFAULT_PRODUCT_STRESS_ARMS;
  if (!Object.prototype.hasOwnProperty.call(registry, arm)) {
    throw new Error(`Unknown product arm: ${arm} (registered: ${Object.keys(registry).join(", ")})`);
  }
}

export function resolveProductStressArm(
  arm: string,
  customArms?: Readonly<Record<string, ProductArmConfig>>,
): ProductArmConfig {
  validateProductStressArm(arm, customArms);
  const registry = customArms ? { ...DEFAULT_PRODUCT_STRESS_ARMS, ...customArms } : DEFAULT_PRODUCT_STRESS_ARMS;
  return registry[arm]!;
}

/**
 * Validate an arm name against the chosen single-session stress runtime (`bare`, `product`, or `codex`),
 * emitting a clear mismatch message when an arm belongs to a different runtime.
 */
export function validateStressArmForRuntime(
  runtime: StressRuntime,
  arm: string,
  options?: {
    bareArmExtensions?: Record<string, ArmExtensionEntry>;
    productArms?: Readonly<Record<string, ProductArmConfig>>;
  },
): void {
  const bareRegistry = options?.bareArmExtensions
    ? { ...DEFAULT_ARM_EXTENSIONS, ...options.bareArmExtensions }
    : DEFAULT_ARM_EXTENSIONS;
  const productRegistry = options?.productArms
    ? { ...DEFAULT_PRODUCT_STRESS_ARMS, ...options.productArms }
    : DEFAULT_PRODUCT_STRESS_ARMS;

  if (runtime === "bare") {
    if (!Object.prototype.hasOwnProperty.call(bareRegistry, arm)) {
      if (arm === CODEX_CLI_ARM) {
        throw new Error(
          `Arm "${arm}" is a codex-runtime arm and cannot be used with --runtime bare ` +
            `(pass --runtime codex, or choose a bare arm: ${Object.keys(bareRegistry).join(", ")})`,
        );
      }
      if (Object.prototype.hasOwnProperty.call(productRegistry, arm)) {
        throw new Error(
          `Arm "${arm}" is a product-runtime arm and cannot be used with --runtime bare ` +
            `(pass --runtime product, or choose a bare arm: ${Object.keys(bareRegistry).join(", ")})`,
        );
      }
      validateArmName(arm, options?.bareArmExtensions);
    }
    return;
  }

  if (runtime === "product") {
    if (!Object.prototype.hasOwnProperty.call(productRegistry, arm)) {
      if (arm === CODEX_CLI_ARM) {
        throw new Error(
          `Arm "${arm}" is a codex-runtime arm and cannot be used with --runtime product ` +
            `(pass --runtime codex, or choose a product arm: ${Object.keys(productRegistry).join(", ")})`,
        );
      }
      if (Object.prototype.hasOwnProperty.call(bareRegistry, arm)) {
        throw new Error(
          `Arm "${arm}" is a bare-runtime arm and cannot be used with --runtime product ` +
            `(pass --runtime bare, or choose a product arm: ${Object.keys(productRegistry).join(", ")})`,
        );
      }
      validateProductStressArm(arm, options?.productArms);
    }
    return;
  }

  if (runtime === "codex") {
    if (arm === CODEX_CLI_ARM) {
      return;
    }
    if (Object.prototype.hasOwnProperty.call(productRegistry, arm)) {
      throw new Error(
        `Arm "${arm}" is a product-runtime arm and cannot be used with --runtime codex ` +
          `(pass --runtime product, or choose the codex arm: ${CODEX_CLI_ARM})`,
      );
    }
    if (Object.prototype.hasOwnProperty.call(bareRegistry, arm)) {
      throw new Error(
        `Arm "${arm}" is a bare-runtime arm and cannot be used with --runtime codex ` +
          `(pass --runtime bare, or choose the codex arm: ${CODEX_CLI_ARM})`,
      );
    }
    throw new Error(`Unknown codex arm: ${arm} (registered: ${CODEX_CLI_ARM})`);
  }

  throw new Error(`Invalid runtime "${String(runtime)}" (expected bare, product, or codex)`);
}

export interface ProductStressSessionOptions extends BaseProductProbeSessionOptions {
  /** Optional custom product arm registry merged over `DEFAULT_PRODUCT_STRESS_ARMS`. */
  arms?: Readonly<Record<string, ProductArmConfig>>;
}

/**
 * Single-session forced-compaction `ProbeSessionFactory` backed by the real product runtime.
 *
 * Reuses the shared product-runtime construction from `product-probe-session.ts`: one session
 * per trial, isolated per-trial state directory removed on dispose, context budget applied via
 * the runtime's `compaction` override, and the same system-prompt handling as the cross-session
 * product adapter (`BASE_SYSTEM_PROMPT` + ambient `<context-packet>` envelope).
 */
export function createProductStressSessionFactory(options: ProductStressSessionOptions): ProbeSessionFactory {
  return createSharedProductProbeSessionFactory({
    ...options,
    stateDirPrefix: "context-agent-prod-stress-",
    resolveArm: (arm, armConfig) =>
      armConfig && typeof armConfig === "object" && "features" in armConfig
        ? (armConfig as ProductArmConfig)
        : resolveProductStressArm(arm, options.arms),
  });
}
