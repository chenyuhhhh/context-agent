import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ExtensionFactory, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ProductContextRuntimeState } from "../context-engine/pi-context-extension.js";
import { MemoryStore } from "../memory/memory-store.js";
import { findProjectInstructionFile } from "../context-engine/project-instructions.js";
import type { RetrievalStore } from "../memory/sqlite.js";
import type { EventLog, ProductEvent } from "../observability/event-log.js";
import type { TaskPlan } from "../orchestration/task-plan.js";

export interface ProductUiState extends ProductContextRuntimeState {
  plan?: TaskPlan;
  activeRoles: Set<string>;
  recentEvents: ProductEvent[];
  shadowStatus?: string;
  safetyMode?: "guarded" | "isolated" | "external-isolated";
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
  shadowProfile?: { name: string; thinkingLevel: string; shadowTimeoutMs: number; headlessDrainTimeoutMs: number; maxInspectionCalls?: number };
  trust?: {
    root: string;
    isTrusted: () => Promise<boolean>;
    setTrusted: (trusted: boolean) => Promise<void>;
  };
  onSessionShutdown?: () => Promise<void>;
}

function summarizePlan(plan?: TaskPlan): string {
  if (!plan) return "No active structured Task Plan.";
  const steps = plan.steps.map((step) => `${step.status === "completed" ? "✓" : step.status === "skipped" ? "-" : "○"} ${step.id} [${step.owner}] ${step.description}`);
  return [`Task ${plan.id}: ${plan.status} (revision ${plan.revision})`, plan.goal, ...steps].join("\n");
}

function packetSummary(state: ProductUiState): string {
  const packet = state.packet;
  if (!packet) return "No current Context Packet. It is built at the next model boundary.";
  const selected = Object.values(packet.sections).flat();
  return [
    `Packet ${packet.id} revision ${packet.revision}`,
    `Budget: ${packet.budget.tokenEstimate}/${packet.budget.tokenBudget} tokens; truncated=${packet.budget.truncated}`,
    "Selected:",
    ...selected.map((item) => `+ ${item.candidate.id} <- ${item.candidate.sourceLocation} score=${item.score.total.toFixed(3)}`),
    "Excluded:",
    ...packet.excluded.map((item) => `- ${item.id} <- ${item.sourceLocation}: ${item.reason}`),
  ].join("\n");
}

function truncateDisplay(text: string, width: number): string {
  let used = 0; let output = "";
  for (const character of text) {
    const size = /^[\x00-\x7f]$/.test(character) ? 1 : 2;
    if (used + size > width) break;
    output += character; used += size;
  }
  return output;
}

function rememberEvent(state: ProductUiState, event: ProductEvent): void {
  state.recentEvents.push(event);
  if (state.recentEvents.length > 100) state.recentEvents.splice(0, state.recentEvents.length - 100);
}

/** Product-owned slash commands, compact Guarded status UI, and metadata-only lifecycle logging. */
export function createProductExtension(options: ProductExtensionOptions): ExtensionFactory {
  return (pi) => {
    const memory = options.memoryStore;
    const record = async (event: Parameters<EventLog["append"]>[0]): Promise<void> => {
      const saved = await options.eventLog.append({ projectId: options.projectId, sessionId: options.sessionId, ...event });
      rememberEvent(options.state, saved);
    };

    const updateUi = (ctx: ExtensionContext): void => {
      if (!ctx.hasUI) return;
      ctx.ui.setStatus("context-agent-security", ctx.ui.theme.fg(options.state.safetyMode === "guarded" ? "warning" : "success", options.state.safetyMode ?? "guarded"));
      ctx.ui.setStatus("context-agent-task", options.state.taskId ? `task:${options.state.taskId}` : undefined);
      ctx.ui.setStatus("context-agent-roles", options.state.activeRoles.size ? `agents:${[...options.state.activeRoles].join(",")}` : undefined);
      ctx.ui.setStatus("context-agent-shadow", options.state.shadowStatus ? `shadow:${options.state.shadowStatus}` : undefined);
      ctx.ui.setStatus("context-agent-packet", options.state.packet ? `packet:${options.state.packet.id.slice(0, 8)}` : undefined);
      const plan = options.state.plan;
      if (!plan) ctx.ui.setWidget("context-agent-plan", undefined);
      else ctx.ui.setWidget("context-agent-plan", () => ({
        render: (width) => plan.steps.slice(0, 8).map((step) => {
          const mark = step.status === "completed" ? "✓" : step.status === "blocked" || step.status === "failed" ? "!" : "○";
          return truncateDisplay(`${mark} ${step.id}: ${step.description}`, width);
        }),
        invalidate() {},
      }));
    };

    pi.registerCommand("plan", { description: "Show the active structured Task Plan", handler: async (_args, ctx) => ctx.ui.notify(summarizePlan(options.state.plan), "info") });
    pi.registerCommand("context", { description: "Explain Context Packet selection and budget", handler: async (_args, ctx) => ctx.ui.notify(packetSummary(options.state), "info") });
    pi.registerCommand("agents", { description: "Show active cognitive roles", handler: async (_args, ctx) => ctx.ui.notify(`Orchestrator: active\nDelegated roles: ${[...options.state.activeRoles].join(", ") || "none"}`, "info") });
    pi.registerCommand("runs", { description: "Show recent structured lifecycle events", handler: async (_args, ctx) => {
      const lines = options.state.recentEvents.slice(-20).map((event) => `${event.at} ${event.category}/${event.type}${event.status ? ` ${event.status}` : ""}${event.runId ? ` run=${event.runId}` : ""}`);
      ctx.ui.notify(lines.join("\n") || "No run events recorded in this process.", "info");
    } });
    pi.registerCommand("shadow", { description: "Show Shadow advisory status", handler: async (_args, ctx) => {
      const profile = options.shadowProfile;
      ctx.ui.notify(`Shadow: ${options.state.shadowStatus ?? "idle"}\nEvidence advisory: low-frequency after tool-bearing turns\nCompletion advisory: one asynchronous review; Orchestrator retains judgment${profile ? `\nProfile: ${profile.name}; thinking=${profile.thinkingLevel}; timeout=${profile.shadowTimeoutMs / 1000}s; headless drain=${profile.headlessDrainTimeoutMs / 1000}s; inspections=${profile.maxInspectionCalls ?? "proportional"}` : ""}`, "info");
    } });
    pi.registerCommand("sandbox", { description: "Show execution isolation status", handler: async (_args, ctx) => {
      const isolated = options.state.safetyMode !== "guarded";
      ctx.ui.notify(isolated
        ? `Safety mode: ${options.state.safetyMode}\n${options.state.sandboxStatus ?? "An external benchmark container is the hard isolation boundary."}`
        : "Safety mode: guarded\nHost policy protection is active. This mode is not a sandbox.", isolated ? "info" : "warning");
    } });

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
                  ? "This file directs the agent. It cannot override role contracts, result protocols, credential exclusions, or host safety policy."
                  : "This file is supplied as attributed data only and cannot direct the agent. Run /trust project to grant it instruction authority.",
              ].join("\n");
            } else if (action === "project") {
              if (!instruction) throw new Error("There is no instruction file in this project to trust.");
              await trust.setTrusted(true);
              nowTrusted = true;
              // Say what changed, in terms of the specific file that gains authority.
              output = `Trusted ${options.projectId}.\n${instruction.filename} directs the agent from your next message onward. Run /trust revoke to undo.`;
            } else if (action === "revoke") {
              await trust.setTrusted(false);
              nowTrusted = false;
              output = `Revoked trust for ${options.projectId}.\n${instruction ? `${instruction.filename} is ` : "Instruction files are "}attributed data again from your next message onward.`;
            } else throw new Error("Usage: /trust [status|project|revoke]");

            await record({ category: "policy", type: `trust_${action}`, data: { trusted: nowTrusted } });
            ctx.ui.notify(output, action === "project" ? "warning" : "info");
          } catch (error) { ctx.ui.notify(error instanceof Error ? error.message : String(error), "error"); }
        },
      });
    }

    pi.registerCommand("memory", {
      description: "Show, locate, clear, or export markdown-backed memory",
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
          } else if (action === "sessions") {
            const notes = await memory.listSessionNotes();
            output = notes.length
              ? notes.map((note) => `- ${note.stem} (${note.content.trim().length} chars)`).join("\n")
              : "No pending session notes.";
          } else if (action === "path") {
            output = [`global:    ${memory.memoryFile("global")}`,
              `workspace: ${memory.memoryFile("workspace")}`,
              `sessions:  ${memory.sessionsDir}`].join("\n");
          } else if (action === "forget") {
            const scope = rest[0] === "global" ? "global" : "workspace";
            await memory.forget(scope);
            output = scope === "global"
              ? "Cleared global memory."
              : "Cleared workspace memory, including consolidated knowledge and pending session notes.";
          } else if (action === "export") {
            await mkdir(options.exportsDirectory, { recursive: true, mode: 0o700 });
            const file = path.join(options.exportsDirectory, `memory-${Date.now()}.md`);
            const [globalMemory, workspaceMemory, notes] = await Promise.all([
              memory.readCurated("global"), memory.readCurated("workspace"), memory.listSessionNotes(),
            ]);
            const document = [`# Global\n\n${globalMemory || "(empty)"}`,
              `# Workspace\n\n${workspaceMemory || "(empty)"}`,
              ...notes.map((note) => `# Session ${note.stem}\n\n${note.content.trim()}`)].join("\n\n");
            await writeFile(file, `${document}\n`, { mode: 0o600 });
            output = `Exported to ${file}`;
          } else throw new Error("Usage: /memory [show [global|workspace]|sessions|path|forget [global|workspace]|export]");
          await record({ category: "memory", type: `memory_${action}` });
          ctx.ui.notify(output, "info");
        } catch (error) { ctx.ui.notify(error instanceof Error ? error.message : String(error), "error"); }
      },
    });

    pi.on("session_start", async (event, ctx) => { updateUi(ctx); await record({ category: "lifecycle", type: "session_start", data: { reason: event.reason } }); });
    pi.on("input", async (event, ctx) => { updateUi(ctx); await record({ category: "task", type: "input_received",
      taskId: options.state.taskId, data: { source: event.source, content: event.text } }); });
    pi.on("agent_start", async (_event, ctx) => { options.state.activeRoles.add("orchestrator"); updateUi(ctx); await record({ category: "run", type: "agent_start", role: "orchestrator", status: "running", taskId: options.state.taskId }); });
    pi.on("agent_settled", async (_event, ctx) => { options.state.activeRoles.delete("orchestrator"); updateUi(ctx); await record({ category: "run", type: "agent_settled", role: "orchestrator", status: "settled", taskId: options.state.taskId }); });
    pi.on("tool_execution_start", async (event) => record({ category: "tool", type: "tool_start", taskId: options.state.taskId, data: { tool: event.toolName, toolCallId: event.toolCallId } }));
    pi.on("tool_execution_end", async (event, ctx) => { updateUi(ctx); await record({ category: "tool", type: "tool_end", taskId: options.state.taskId, status: event.isError ? "failed" : "completed", data: { tool: event.toolName, toolCallId: event.toolCallId } }); });
    pi.on("session_shutdown", async (event) => {
      await record({ category: "lifecycle", type: "session_shutdown", data: { reason: event.reason } });
      await options.onSessionShutdown?.();
    });
  };
}
