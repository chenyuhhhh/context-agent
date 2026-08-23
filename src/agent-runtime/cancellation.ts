import type { RunManager } from "./run-manager.js";
import type { RunTerminationReason } from "./results.js";

/** Maps application lifecycle boundaries to Run Manager cancellation reasons. */
export class RunCancellationCoordinator {
  readonly #manager: RunManager;
  #taskController?: AbortController;
  #detachSignals?: () => void;

  constructor(manager: RunManager) {
    this.#manager = manager;
  }

  async beginUserTask(): Promise<AbortSignal> {
    if (this.#taskController) {
      this.#taskController.abort("user_cancelled");
      await this.#manager.cancelAll("user_cancelled");
    }
    this.#taskController = new AbortController();
    return this.#taskController.signal;
  }

  async cancelUserTask(): Promise<void> {
    this.#taskController?.abort("user_cancelled");
    await this.#manager.cancelAll("user_cancelled");
  }

  async sessionReplaced(): Promise<void> {
    this.#taskController?.abort("session_replaced");
    await this.#manager.cancelAll("session_replaced");
  }

  async processExit(): Promise<void> {
    this.#taskController?.abort("process_exit");
    await this.#manager.cancelAll("process_exit");
  }

  attachProcessSignals(target: NodeJS.Process = process): () => void {
    this.#detachSignals?.();
    const handle = () => void this.processExit();
    target.once("SIGINT", handle);
    target.once("SIGTERM", handle);
    this.#detachSignals = () => {
      target.off("SIGINT", handle);
      target.off("SIGTERM", handle);
      this.#detachSignals = undefined;
    };
    return this.#detachSignals;
  }

  async cancel(reason: RunTerminationReason): Promise<void> {
    this.#taskController?.abort(reason);
    await this.#manager.cancelAll(reason);
  }

  dispose(): void {
    this.#detachSignals?.();
  }
}
