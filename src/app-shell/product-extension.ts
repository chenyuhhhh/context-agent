import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ExtensionFactory, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ProductContextRuntimeState } from "../context-engine/pi-context-extension.js";
import { findProjectInstructionFile } from "../context-engine/project-instructions.js";
import { verifyMemoryGrounding } from "../memory/grounding.js";
import type { MemoryStore } from "../memory/memory-store.js";
import type { RetrievalStore } from "../memory/sqlite.js";
import type { EventLog, ProductEvent } from "../observability/event-log.js";
import type { SafetyMode } from "../tool-policy/guarded-tools.js";

export interface ProductUiState extends ProductContextRuntimeState {
  activeRoles: Set<string>;
  recentEvents: ProductEvent[];
  safetyMode?: SafetyMode;
  sandboxStatus?: string;
}

export interface ProductExtensionOptions {
  projectId: string;
  sessionId: string;
  store: RetrievalStore;
  memoryStore: MemoryStore;
  eventLog: EventLog;
  exportsDirectory: string;
  state: ProductUiState;
  trust?: {
    root: string;
    isTrusted: () => Promise<boolean>;
    setTrusted: (trusted: boolean) => Promise<void>;
  };
  onSessionShutdown?: () => Promise<void>;
}

function packetSummary(state: ProductUiState): string {
  const packet = state.packet;
  if (!packet) return "No current Context Packet. It is built at the next model boundary.";
  const selected = Object.values(packet.sections).flat();
  return [
    `Packet ${packet.id} revision ${packet.revision}`,
    `Budget: ${packet.budget.tokenEstimate}/${packet.budget.tokenBudget} tokens; truncated=${packet.budget.truncated}`,
    "Selected:",
    ...selected.map(
      (item) =>
        `+ ${item.id} [${item.sourceType}, authority=${item.instructionAuthority}] <- ${item.sourceLocation}${
          item.groundingWarning ? " (grounding drift flagged)" : ""
        }`,
    ),
    "Excluded:",
    ...(packet.excluded.length
      ? packet.excluded.map((item) => `- ${item.id} <- ${item.sourceLocation}: ${item.reason}`)
      : ["(none)"]),
  ].join("\n");
}

function rememberEvent(state: ProductUiState, event: ProductEvent): void {
  state.recentEvents.push(event);
  if (state.recentEvents.length > 100) state.recentEvents.splice(0, state.recentEvents.length - 100);
}

/** Product-owned slash commands, compact status UI, and metadata-only lifecycle logging. */
export function createProductExtension(options: ProductExtensionOptions): ExtensionFactory {
  return (pi) => {
    const memory = options.memoryStore;
    const record = async (event: Parameters<EventLog["append"]>[0]): Promise<void> => {
      const saved = await options.eventLog.append({
        projectId: options.projectId,
        sessionId: options.sessionId,
        ...event,
      });
      rememberEvent(options.state, saved);
    };

    const updateUi = (ctx: ExtensionContext): void => {
      if (!ctx.hasUI) return;
      const mode = options.state.safetyMode ?? "guarded";
      ctx.ui.setStatus(
        "context-agent-security",
        ctx.ui.theme.fg(mode === "guarded" ? "warning" : "success", mode),
      );
      ctx.ui.setStatus("context-agent-task", options.state.taskId ? `task:${options.state.taskId}` : undefined);
      ctx.ui.setStatus(
        "context-agent-roles",
        options.state.activeRoles.size ? `agents:${[...options.state.activeRoles].join(",")}` : undefined,
      );
      ctx.ui.setStatus(
        "context-agent-packet",
        options.state.packet ? `packet:${options.state.packet.id.slice(0, 8)}` : undefined,
      );
    };

    pi.registerCommand("context", {
      description: "Explain Context Packet provenance, authority, and token budget",
      handler: async (_args, ctx) => ctx.ui.notify(packetSummary(options.state), "info"),
    });
    pi.registerCommand("agents", {
      description: "Show active cognitive roles",
      handler: async (_args, ctx) =>
        ctx.ui.notify(
          `Orchestrator: active\nDelegated roles: ${[...options.state.activeRoles].join(", ") || "none"}`,
          "info",
        ),
    });
    pi.registerCommand("runs", {
      description: "Show recent structured lifecycle events",
      handler: async (_args, ctx) => {
        const lines = options.state.recentEvents
          .slice(-20)
          .map(
            (event) =>
              `${event.at} ${event.category}/${event.type}${event.status ? ` ${event.status}` : ""}${
                event.runId ? ` run=${event.runId}` : ""
              }`,
          );
        ctx.ui.notify(lines.join("\n") || "No run events recorded in this process.", "info");
      },
    });
    pi.registerCommand("sandbox", {
      description: "Show kernel process sandbox status",
      handler: async (_args, ctx) => {
        const mode = options.state.safetyMode ?? "guarded";
        const isolated = mode !== "guarded";
        ctx.ui.notify(
          isolated
            ? `Safety mode: ${mode}\n${options.state.sandboxStatus ?? "Kernel sandbox active."}`
            : "Safety mode: guarded\nHost path/credential policy is active without a kernel mount/network namespace.",
          isolated ? "info" : "warning",
        );
      },
    });

    if (options.trust) {
      const trust = options.trust;
      pi.registerCommand("trust", {
        description: "Show or change whether this project's instruction file may direct the agent",
        handler: async (raw, ctx) => {
          const [action = "status"] = raw.trim().split(/\s+/).filter(Boolean);
          try {
            const trusted = await trust.isTrusted();
            const instruction = await findProjectInstructionFile(trust.root);
            const describe = instruction
              ? `${instruction.filename} (${instruction.chars} characters)`
              : "no instruction file found";

            let output: string;
            let nowTrusted = trusted;
            if (action === "status") {
              output = [
                `Project: ${options.projectId}`,
                `Trusted: ${trusted ? "yes" : "no"}`,
                `Instruction file: ${describe}`,
                trusted
                  ? "This file directs the agent. It cannot override role contracts, result protocols, credential exclusions, or sandbox policy."
                  : "This file is supplied as attributed data only and cannot direct the agent. Run /trust project to grant it instruction authority.",
              ].join("\n");
            } else if (action === "project") {
              if (!instruction) throw new Error("There is no instruction file in this project to trust.");
              await trust.setTrusted(true);
              nowTrusted = true;
              output = `Trusted ${options.projectId}.\n${instruction.filename} directs the agent from your next message onward. Run /trust revoke to undo.`;
            } else if (action === "revoke") {
              await trust.setTrusted(false);
              nowTrusted = false;
              output = `Revoked trust for ${options.projectId}.\n${
                instruction ? `${instruction.filename} is ` : "Instruction files are "
              }attributed data again from your next message onward.`;
            } else {
              throw new Error("Usage: /trust [status|project|revoke]");
            }

            await record({ category: "policy", type: `trust_${action}`, data: { trusted: nowTrusted } });
            ctx.ui.notify(output, action === "project" ? "warning" : "info");
          } catch (error) {
            ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
          }
        },
      });
    }

    pi.registerCommand("memory", {
      description: "Show, verify grounding, list topics/sessions, clear, or export markdown-backed memory",
      handler: async (raw, ctx) => {
        const [action = "show", ...rest] = raw.trim().split(/\s+/).filter(Boolean);
        try {
          let output: string;
          if (action === "show") {
            const scope = rest[0] === "global" ? "global" : "workspace";
            const content = await memory.readCurated(scope);
            output = content
              ? `${memory.memoryFile(scope)}\n\n${content}`
              : `${memory.memoryFile(scope)}\n\n(empty)`;
          } else if (action === "topics") {
            const topics = await memory.listTopics();
            output = topics.length
              ? topics.map((t) => `- ${t.slug} (${t.content.length} chars) -> ${t.file}`).join("\n")
              : "No workspace topic files.";
          } else if (action === "grounding") {
            const curated = await memory.readCurated("workspace");
            if (!curated.trim()) {
              output = "Workspace memory is empty; nothing to verify.";
            } else {
              const report = verifyMemoryGrounding(curated, options.projectId);
              output = [
                `Checked ${report.checkedPaths} code reference(s) in workspace memory:`,
                `Verified paths: ${report.verifiedPaths.join(", ") || "none"}`,
                `Missing paths: ${report.missingPaths.join(", ") || "none"}`,
                `Missing symbols: ${
                  report.missingIdentifiers.map((i) => `${i.path}#${i.identifier}`).join(", ") || "none"
                }`,
              ].join("\n");
            }
          } else if (action === "sessions") {
            const notes = await memory.listSessionNotes();
            output = notes.length
              ? notes.map((note) => `- ${note.stem} (${note.content.trim().length} chars)`).join("\n")
              : "No pending session notes.";
          } else if (action === "path") {
            output = [
              `global:    ${memory.memoryFile("global")}`,
              `workspace: ${memory.memoryFile("workspace")}`,
              `topics:    ${memory.topicsDir}`,
              `sessions:  ${memory.sessionsDir}`,
            ].join("\n");
          } else if (action === "forget") {
            const scope = rest[0] === "global" ? "global" : "workspace";
            await memory.forget(scope);
            output =
              scope === "global"
                ? "Cleared global memory."
                : "Cleared workspace memory, including consolidated knowledge, topic files, search index, and pending session notes.";
          } else if (action === "export") {
            await mkdir(options.exportsDirectory, { recursive: true, mode: 0o700 });
            const file = path.join(options.exportsDirectory, `memory-${Date.now()}.md`);
            const [globalMemory, workspaceMemory, topics, notes] = await Promise.all([
              memory.readCurated("global"),
              memory.readCurated("workspace"),
              memory.listTopics(),
              memory.listSessionNotes(),
            ]);
            const document = [
              `# Global\n\n${globalMemory || "(empty)"}`,
              `# Workspace\n\n${workspaceMemory || "(empty)"}`,
              ...topics.map((topic) => `# Topic ${topic.slug}\n\n${topic.content}`),
              ...notes.map((note) => `# Session ${note.stem}\n\n${note.content.trim()}`),
            ].join("\n\n");
            await writeFile(file, `${document}\n`, { mode: 0o600 });
            output = `Exported to ${file}`;
          } else {
            throw new Error(
              "Usage: /memory [show [global|workspace]|topics|grounding|sessions|path|forget [global|workspace]|export]",
            );
          }
          await record({ category: "memory", type: `memory_${action}` });
          ctx.ui.notify(output, "info");
        } catch (error) {
          ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
        }
      },
    });

    pi.on("session_start", async (event, ctx) => {
      updateUi(ctx);
      await record({ category: "lifecycle", type: "session_start", data: { reason: event.reason } });
    });
    pi.on("input", async (event, ctx) => {
      updateUi(ctx);
      await record({
        category: "task",
        type: "input_received",
        taskId: options.state.taskId,
        data: { source: event.source, content: event.text },
      });
    });
    pi.on("agent_start", async (_event, ctx) => {
      options.state.activeRoles.add("orchestrator");
      updateUi(ctx);
      await record({
        category: "run",
        type: "agent_start",
        role: "orchestrator",
        status: "running",
        taskId: options.state.taskId,
      });
    });
    pi.on("agent_settled", async (_event, ctx) => {
      options.state.activeRoles.delete("orchestrator");
      updateUi(ctx);
      await record({
        category: "run",
        type: "agent_settled",
        role: "orchestrator",
        status: "settled",
        taskId: options.state.taskId,
      });
    });
    pi.on("tool_execution_start", async (event) =>
      record({
        category: "tool",
        type: "tool_start",
        taskId: options.state.taskId,
        data: { tool: event.toolName, toolCallId: event.toolCallId },
      }),
    );
    pi.on("tool_execution_end", async (event, ctx) => {
      updateUi(ctx);
      await record({
        category: "tool",
        type: "tool_end",
        taskId: options.state.taskId,
        status: event.isError ? "failed" : "completed",
        data: { tool: event.toolName, toolCallId: event.toolCallId },
      });
    });
    pi.on("session_shutdown", async (event) => {
      await record({ category: "lifecycle", type: "session_shutdown", data: { reason: event.reason } });
      await options.onSessionShutdown?.();
    });
  };
}
