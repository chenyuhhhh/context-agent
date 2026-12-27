import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { findProjectInstructionFile } from "../context-engine/project-instructions.js";
import { presentFields, safeLabel, terminalText } from "./terminal-ui.js";
import type { TrustStore } from "./trust.js";

/**
 * Pi owns bare /trust in the TUI. Its subcommands belong to the product and must be
 * consumed before task creation, prompt expansion, memory extraction or model calls.
 */
export function createProjectTrustExtension(options: {
  projectId: string;
  store: TrustStore;
  onChanged: () => void;
  record: (action: string, trusted: boolean) => Promise<void>;
}): ExtensionFactory {
  return pi => {
    pi.on("input", async (event, ctx) => {
      if (!/^\/trust(?:\s|$)/.test(event.text)) return;
      if (event.source === "extension" || event.images?.length) return { action: "handled" };
      const action = event.text.slice("/trust".length).trim() || "status";
      try {
        const project = ctx.mode === "tui" ? safeLabel(options.projectId) : options.projectId;
        const trusted = action === "status" && await options.store.isTrusted(options.projectId);
        // Revocation must work even if the project is gone or its instruction file is unreadable.
        const instruction = action === "status" || action === "project"
          ? await findProjectInstructionFile(options.projectId) : undefined;
        const describe = instruction
          ? `${instruction.filename} (${instruction.chars} characters)`
          : "no instruction file found";

        let output: string;
        let nowTrusted = trusted;
        if (action === "status") {
          output = [
            `Project: ${project}`,
            `Trusted: ${trusted ? "yes" : "no"}`,
            `Instruction file: ${describe}`,
            trusted
              ? "Project instructions can direct the agent within role and sandbox limits. /trust revoke removes this authority."
              : instruction ? "Supplied as data only. /trust project grants instruction authority." : "",
          ].filter(Boolean).join("\n");
        } else if (action === "project") {
          if (!instruction) throw new Error("There is no instruction file in this project to trust.");
          await options.store.setTrusted(options.projectId, true);
          options.onChanged();
          nowTrusted = true;
          output = `Trusted ${project}.\n${instruction.filename} directs the agent from your next message onward. Run /trust revoke to undo.`;
        } else if (action === "revoke") {
          await options.store.setTrusted(options.projectId, false);
          options.onChanged();
          nowTrusted = false;
          output = `Revoked trust for ${project}.\nProject instructions are data only from your next message onward.`;
        } else {
          throw new Error("Usage: /trust [status|project|revoke]");
        }

        await options.record(action, nowTrusted);
        ctx.ui.notify(presentFields(output, ctx), action === "project" ? "warning" : "info");
      } catch (error) {
        // Pi continues to the next input handler after an exception. A detached UI
        // must never turn a trust command into a model prompt.
        try {
          ctx.ui.notify(terminalText(error instanceof Error ? error.message : String(error), ctx), "error");
        } catch {
          return { action: "handled" };
        }
      }
      return { action: "handled" };
    });
  };
}
