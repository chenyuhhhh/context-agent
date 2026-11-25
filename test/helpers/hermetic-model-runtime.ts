import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ModelRuntime, type CreateModelRuntimeOptions } from "@earendil-works/pi-coding-agent";

const createdTempDirs = new Set<string>();

/**
 * Remove all temporary directories created by `createHermeticModelRuntime()`.
 * Invoked automatically in `test/setup-hermetic.ts` `afterAll`.
 */
export async function cleanupHermeticModelRuntimeDirs(): Promise<void> {
  const dirs = [...createdTempDirs];
  createdTempDirs.clear();
  await Promise.all(
    dirs.map((dir) => rm(dir, { recursive: true, force: true }).catch(() => undefined)),
  );
}

export interface CreateHermeticModelRuntimeOptions extends CreateModelRuntimeOptions {
  /**
   * Optional isolated directory to place `auth.json`, `models.json`, and `models-store.json` in.
   * When omitted, a fresh temporary directory is created and automatically removed on suite exit.
   */
  directory?: string;
}

/**
 * Create a `ModelRuntime` whose auth/models storage points into an isolated directory
 * (never `~/.pi/agent`) with network catalog refresh disabled.
 */
export async function createHermeticModelRuntime(
  options: CreateHermeticModelRuntimeOptions = {},
): Promise<ModelRuntime> {
  const { directory, ...rest } = options;
  let rootDir = directory;
  if (!rootDir) {
    rootDir = await mkdtemp(path.join(tmpdir(), "pi-test-model-runtime-"));
    createdTempDirs.add(rootDir);
  }
  const runtime = await ModelRuntime.create({
    authPath: path.join(rootDir, "auth.json"),
    modelsPath: path.join(rootDir, "models.json"),
    modelsStorePath: path.join(rootDir, "models-store.json"),
    allowModelNetwork: false,
    ...rest,
  });
  return settleRegisteredProviders(runtime);
}

/**
 * `registerNativeProvider()` starts an un-awaited background refresh. The SDK lets the refresh
 * that takes its sequence number last win, and which of two overlapping refreshes that is depends
 * on I/O timing, so a `refresh()` awaited right after a registration can return early while the
 * background one is still running and later replaces the availability snapshot under the test.
 * Track every refresh started on a hermetic runtime (the background one included, because the
 * SDK calls `this.refresh`) and make an awaited `refresh()` return only after all of them have
 * settled and one final pass has completed with nothing else in flight.
 */
function settleRegisteredProviders(runtime: ModelRuntime): ModelRuntime {
  const inFlight = new Set<Promise<unknown>>();
  const register = runtime.registerNativeProvider.bind(runtime);
  const rawRefresh = runtime.refresh.bind(runtime);
  let registering = 0;
  const tracked: typeof rawRefresh = (options) => {
    const pending = rawRefresh(options);
    inFlight.add(pending);
    const done = (): void => {
      inFlight.delete(pending);
    };
    pending.then(done, done);
    return pending;
  };
  // Every SDK method that starts its own background refresh is wrapped the same way.
  const duringRegistration = <Args extends unknown[], Result>(method: (...args: Args) => Result) =>
    (...args: Args): Result => {
      registering += 1;
      try {
        return method(...args);
      } finally {
        registering -= 1;
      }
    };
  runtime.registerNativeProvider = duringRegistration(register);
  runtime.registerProvider = duringRegistration(runtime.registerProvider.bind(runtime));
  runtime.unregisterProvider = duringRegistration(runtime.unregisterProvider.bind(runtime));
  runtime.refresh = async (options) => {
    // The SDK's own background call during a registration is only tracked, never drained, so two
    // draining callers cannot keep restarting each other.
    if (registering > 0) return tracked(options);
    let result = await tracked(options);
    while (inFlight.size > 0) {
      await Promise.allSettled([...inFlight]);
      result = await tracked(options);
    }
    return result;
  };
  return runtime;
}
