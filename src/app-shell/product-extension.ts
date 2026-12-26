import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionFactory, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { DelegatedRole } from "../agent-runtime/contracts.js";
import type { ResolvedRoleModel } from "../agent-runtime/role-models.js";
import type { ProductContextRuntimeState } from "../context-engine/pi-context-extension.js";
import { findProjectInstructionFile } from "../context-engine/project-instructions.js";
import { verifyMemoryGrounding } from "../memory/grounding.js";
import type { DreamOutcome } from "../memory/dream.js";
import type { ResolvedMemoryModel } from "../memory/memory-model.js";
import type { MemoryScope, MemoryStore } from "../memory/memory-store.js";
import { WorkspaceObservationStore } from "../memory/observation-store.js";
import { redactSecrets } from "../memory/redaction.js";
import type { RetrievalStore } from "../memory/sqlite.js";
import {
  addUserRule,
  dropUserRule,
  MAX_USER_RULES,
  readUserRules,
  rulesWithinLimit,
  takeNewUserRules,
  type UserRule,
} from "../memory/user-rules.js";
import type { EventLog, ProductEvent } from "../observability/event-log.js";
import type { SafetyMode } from "../tool-policy/guarded-tools.js";
import { formatModelSpec, type ModelSpec } from "./config.js";

interface AgentStatus {
  planner?: ModelSpec;
  roles?: Record<DelegatedRole, ResolvedRoleModel>;
  memory: Pick<ResolvedMemoryModel, "binding" | "source" | "usable">;
  activeRuns: ReadonlyMap<string, DelegatedRole>;
  budget?: { used: number; limit: number };
}

export interface ProductUiState extends ProductContextRuntimeState {
  activeRoles: ReadonlySet<DelegatedRole>;
  orchestratorActive?: boolean;
  refreshRoles?: () => void;
  recentEvents: ProductEvent[];
  safetyMode?: SafetyMode;
  sandboxStatus?: string;
}

export interface ProductExtensionOptions {
  projectId: string;
  sessionId: string;
  store: RetrievalStore;
  memoryStore: MemoryStore;
  observationStore?: WorkspaceObservationStore;
  eventLog: EventLog;
  exportsDirectory: string;
  state: ProductUiState;
  getAgentStatus?: () => AgentStatus;
  trust?: {
    root: string;
    isTrusted: () => Promise<boolean>;
    setTrusted: (trusted: boolean) => Promise<void>;
  };
  ledgerMode?: boolean;
  /** Whether saved user rules reach the agent; the commands work either way. */
  userRules?: boolean;
  startupNotifications?: readonly { message: string; level: "info" | "warning" | "error" }[];
  onTrustChanged?: () => Promise<void> | void;
  /** Runs a dreaming pass after checking the current memory model. */
  dream?: (preview: boolean) => Promise<DreamOutcome>;
  onMemoryChanged?: () => Promise<void> | void;
  onMemoryForget?: (scope: MemoryScope, ctx: ExtensionContext) => Promise<void> | void;
  onModelSelect?: (model: Model<Api> | undefined) => Promise<void> | void;
  onSessionShutdown?: (reason?: string) => Promise<void>;
}

function describeAgents(state: ProductUiState, status?: AgentStatus): string {
  const model = (spec?: ModelSpec): string => spec ? redactSecrets(formatModelSpec(spec)).content : "(unset)";
  const delegated = (binding?: ResolvedRoleModel): string =>
    binding ? `${model(binding)} (${binding.source}${binding.usable ? "" : ", unusable"})` : "(unset)";
  const memory = status?.memory;
  const memorySource = memory && !memory.usable && memory.source !== "disabled"
    ? `${memory.source}, disabled`
    : memory?.source;
  const counts = new Map<DelegatedRole, number>();
  for (const role of status?.activeRuns.values() ?? state.activeRoles) {
    counts.set(role, (counts.get(role) ?? 0) + 1);
  }
  const runs = [...counts].map(([role, count]) => `${role} (${count})`).join(", ");
  return [
    `Planner (Orchestrator): ${state.orchestratorActive ? "active" : "idle"} ${model(status?.planner)}`,
    `Executor: ${delegated(status?.roles?.execution)}`,
    `Research: ${delegated(status?.roles?.research)}`,
    `Memory: ${model(memory?.binding)}${memorySource ? ` (${memorySource})` : ""}`,
    `Active delegated runs: ${runs || "none"}`,
    ...(status?.budget ? [`Delegation budget: ${status.budget.used}/${status.budget.limit} for this task`] : []),
  ].join("\n");
}

async function describeGrounding(memory: MemoryStore, projectId: string): Promise<string> {
  const [curated, topics] = await Promise.all([memory.readCurated("workspace"), memory.listTopics()]);
  const documents = [{ slug: undefined, content: curated }, ...topics].filter(({ content }) => content.trim());
  if (!documents.length) return "Workspace memory is empty; nothing to verify.";

  const verified = new Set<string>();
  const missing = new Set<string>();
  const symbols = new Set<string>();
  const staleTopics: string[] = [];
  for (const { slug, content } of documents) {
    const report = verifyMemoryGrounding(content, projectId);
    for (const file of report.verifiedPaths) verified.add(file);
    for (const file of report.missingPaths) missing.add(file);
    for (const { path, identifier } of report.missingIdentifiers) symbols.add(`${path}#${identifier}`);
    if (slug && (report.missingPaths.length || report.missingIdentifiers.length)) {
      staleTopics.push(`topics/${slug}.md`);
    }
  }

  const list = (items: Set<string>) => [...items].sort().join(", ") || "none";
  return [
    `Checked ${verified.size + missing.size} code reference(s) in workspace memory:`,
    `Verified paths: ${list(verified)}`,
    `Missing paths: ${list(missing)}`,
    `Missing symbols: ${list(symbols)}`,
    ...(staleTopics.length ? [`Topics with drift: ${staleTopics.join(", ")}`] : []),
  ].join("\n");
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

function describeDream(outcome: DreamOutcome, preview: boolean): string {
  if ("reason" in outcome) return `Dreaming ${outcome.status}: ${outcome.reason}`;
  return [
    outcome.status === "unchanged"
      ? `Reviewed ${outcome.sessionsReviewed} session(s); memory needs no change.`
      : `Reviewed ${outcome.sessionsReviewed} session(s) in ${outcome.rounds} round(s)${preview ? " (preview, nothing saved)" : ""}.`,
    ...outcome.applied.map((edit) => `+ ${edit}`),
    ...outcome.rejected.map((item) => `- rejected ${item.edit}: ${item.reason}`),
    ...outcome.links.map((link) => `~ link [[${link.from}]] in ${link.page || "overview"} -> ${link.to ?? "plain text"}`),
    `Cost: $${outcome.usage.cost.toFixed(4)} (${outcome.usage.modelCalls} calls)`,
  ].join("\n");
}

async function describeRules(memory: MemoryStore, active: boolean): Promise<string> {
  const describe = (rule: UserRule): string => {
    const origin = [rule.at?.slice(0, 10), rule.session && `session ${rule.session.slice(0, 8)}`].filter(Boolean).join(", ");
    return `${rule.id}  ${rule.text}${origin ? `  (${origin})` : ""}`;
  };
  const sections = await Promise.all(
    (["workspace", "global"] as const).map(async (scope) => {
      const rules = await readUserRules(memory, scope);
      const omitted = rules.length - rulesWithinLimit(rules).length;
      return [
        `${scope === "workspace" ? "Workspace" : "Global"} rules (${rules.length}/${MAX_USER_RULES}) ${memory.rulesFile(scope)}`,
        ...(rules.length ? rules.map(describe) : ["(none)"]),
        ...(omitted > 0 ? [`The last ${omitted} exceed the size limit and do not reach the agent.`] : []),
      ].join("\n");
    }),
  );
  return [...sections, ...(active ? [] : ["User rules are off in this session; none of these reach the agent."])].join("\n\n");
}

function rememberEvent(state: ProductUiState, event: ProductEvent): void {
  state.recentEvents.push(event);
  if (state.recentEvents.length > 100) state.recentEvents.splice(0, state.recentEvents.length - 100);
}

/** Product-owned slash commands, compact status UI, and metadata-only lifecycle logging. */
export function createProductExtension(options: ProductExtensionOptions): ExtensionFactory {
  return (pi) => {
    const memory = options.memoryStore;
    const observationStore =
      options.observationStore ?? (options.ledgerMode ? new WorkspaceObservationStore(memory) : undefined);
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
      options.state.refreshRoles = () => {
        const roles = [...options.state.activeRoles];
        try {
          ctx.ui.setStatus("context-agent-roles", roles.length ? `agents:${roles.join(",")}` : undefined);
        } catch {
          // A detached UI must not interrupt RunManager's synchronous lifecycle notifications.
          options.state.refreshRoles = undefined;
        }
      };
      options.state.refreshRoles();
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
      description: "Show model bindings, active delegated runs and the current task's delegation budget",
      handler: async (_args, ctx) => ctx.ui.notify(describeAgents(options.state, options.getAgentStatus?.()), "info"),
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
              await options.onTrustChanged?.();
              nowTrusted = true;
              output = `Trusted ${options.projectId}.\n${instruction.filename} directs the agent from your next message onward. Run /trust revoke to undo.`;
            } else if (action === "revoke") {
              await trust.setTrusted(false);
              await options.onTrustChanged?.();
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
      description: "Show, verify grounding, list topics/sessions/rules, clear, or export markdown-backed memory",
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
          } else if (action === "rules") {
            const add = /^\s*rules\s+add\s+(--global\s+)?(\S[\s\S]*)$/.exec(raw);
            if (rest.length === 0) {
              output = await describeRules(memory, options.userRules === true);
            } else if (add) {
              const rule = await addUserRule(memory, add[1] ? "global" : "workspace", {
                text: add[2]!,
                session: options.sessionId,
              });
              await options.onMemoryChanged?.();
              output = `Saved ${rule.id}: ${rule.text}`;
            } else if (rest[0] === "drop" && rest.length === 2) {
              const rule = await dropUserRule(memory, rest[1]!);
              await options.onMemoryChanged?.();
              output = `Removed ${rule.id}: ${rule.text}`;
            } else {
              throw new Error("Usage: /memory rules [add [--global] <text>|drop <id>]");
            }
          } else if (action === "topics") {
            const topics = await memory.listTopics();
            output = topics.length
              ? topics.map((t) => `- ${t.slug} (${t.content.length} chars) -> ${t.file}`).join("\n")
              : "No workspace topic files.";
          } else if (action === "grounding") {
            output = await describeGrounding(memory, options.projectId);
          } else if (action === "sessions") {
            const notes = await memory.listSessionNotes();
            const notesSection = notes.length
              ? notes.map((note) => `- ${note.stem} (${note.content.trim().length} chars)`).join("\n")
              : "No pending session notes.";
            const quarantined =
              options.ledgerMode && observationStore ? await observationStore.listQuarantinedFiles() : [];
            if (quarantined.length > 0) {
              const qLines = quarantined.map((item) =>
                item.record
                  ? `- ${item.record.id} (session=${item.record.sessionId}, attempts=${item.record.attempts ?? 0}): ${item.record.lastError ?? "quarantined"}`
                  : `- ${item.name} (unparseable: ${item.parseError ?? "invalid JSON"})`,
              );
              output = `${notesSection}\n\nQuarantined pending extractions (${quarantined.length}):\n${qLines.join("\n")}\nRun /memory retry [id] to requeue for extraction.`;
            } else {
              output = notesSection;
            }
          } else if (action === "quarantined" && options.ledgerMode && observationStore) {
            const quarantined = await observationStore.listQuarantinedFiles();
            output = quarantined.length
              ? [
                  `Quarantined pending extractions (${quarantined.length}):`,
                  ...quarantined.map((item) =>
                    item.record
                      ? `- ${item.record.id} (session=${item.record.sessionId}, attempts=${item.record.attempts ?? 0}) -> ${item.file}\n  reason: ${item.record.lastError ?? "quarantined"}`
                      : `- ${item.name} (unparseable) -> ${item.file}\n  reason: ${item.parseError ?? "invalid JSON"}`,
                  ),
                  "Run /memory retry [id] to requeue a valid file for extraction (or /memory retry for all valid files).",
                ].join("\n")
              : "No quarantined pending extractions.";
          } else if (action === "retry" && options.ledgerMode && observationStore) {
            const targetId = rest[0];
            const res = await observationStore.requeueQuarantinedPendingExtractions(
              targetId ? { id: targetId } : {},
            );
            const parts: string[] = [];
            if (res.requeued.length > 0) {
              parts.push(
                `Requeued ${res.requeued.length} pending extraction(s) for the next drain/start: ${res.requeued.join(", ")}`,
              );
            }
            if (res.skippedUnparseable.length > 0) {
              parts.push(`Skipped unparseable file(s): ${res.skippedUnparseable.join(", ")}`);
            }
            if (res.discardedStale.length > 0) {
              parts.push(`Discarded stale-epoch file(s): ${res.discardedStale.join(", ")}`);
            }
            output = parts.length > 0 ? parts.join("\n") : "No matching quarantined pending extractions found.";
          } else if (action === "path") {
            output = options.ledgerMode
              ? [
                  `global:       ${memory.memoryFile("global")}`,
                  `workspace:    ${memory.memoryFile("workspace")}`,
                  `rules:        ${memory.rulesFile("workspace")}`,
                  `global rules: ${memory.rulesFile("global")}`,
                  `topics:       ${memory.topicsDir}`,
                  `sessions:     ${memory.sessionsDir}`,
                  `observations: ${memory.observationsFile}`,
                  `pending:      ${memory.pendingDir}`,
                  `quarantine:   ${memory.pendingQuarantineDir}`,
                ].join("\n")
              : [
                  `global:    ${memory.memoryFile("global")}`,
                  `workspace: ${memory.memoryFile("workspace")}`,
                  `rules:     ${memory.rulesFile("workspace")}`,
                  `global rules: ${memory.rulesFile("global")}`,
                  `topics:    ${memory.topicsDir}`,
                  `sessions:  ${memory.sessionsDir}`,
                ].join("\n");
          } else if (action === "forget") {
            const scope = rest[0] === "global" ? "global" : "workspace";
            await memory.forget(scope);
            await options.onMemoryForget?.(scope, ctx);
            output =
              scope === "global"
                ? "Cleared global memory and global user rules."
                : options.ledgerMode
                  ? "Cleared workspace memory, including user rules, consolidated knowledge, topic files, search index, observations, pending files, and session notes."
                  : "Cleared workspace memory, including user rules, consolidated knowledge, topic files, search index, and pending session notes.";
          } else if (action === "dream") {
            if (!options.dream) throw new Error("Dreaming needs a memory model; configure one or pass --memory-model.");
            const preview = rest[0] === "preview";
            ctx.ui.notify("Reviewing past sessions; this makes several memory-model calls...", "info");
            const outcome = await options.dream(preview);
            // The new pages become visible from the next request.
            if (!preview && outcome.status === "completed") await options.onMemoryChanged?.();
            output = describeDream(outcome, preview);
          } else if (action === "export") {
            await mkdir(options.exportsDirectory, { recursive: true, mode: 0o700 });
            const file = path.join(options.exportsDirectory, `memory-${Date.now()}.md`);
            const [globalRules, workspaceRules, globalMemory, workspaceMemory, topics, notes] = await Promise.all([
              memory.readRulesDocument("global"),
              memory.readRulesDocument("workspace"),
              memory.readCurated("global"),
              memory.readCurated("workspace"),
              memory.listTopics(),
              memory.listSessionNotes(),
            ]);
            const document = [
              ...(globalRules.trim() ? [`# Global rules\n\n${globalRules.trim()}`] : []),
              ...(workspaceRules.trim() ? [`# Workspace rules\n\n${workspaceRules.trim()}`] : []),
              `# Global\n\n${globalMemory || "(empty)"}`,
              `# Workspace\n\n${workspaceMemory || "(empty)"}`,
              ...topics.map((topic) => `# Topic ${topic.slug}\n\n${topic.content}`),
              ...notes.map((note) => `# Session ${note.stem}\n\n${note.content.trim()}`),
            ].join("\n\n");
            await writeFile(file, `${document}\n`, { mode: 0o600 });
            output = `Exported to ${file}`;
          } else {
            throw new Error(
              options.ledgerMode
                ? "Usage: /memory [show [global|workspace]|rules [add [--global] <text>|drop <id>]|topics|grounding|sessions|dream [preview]|quarantined|retry [id]|path|forget [global|workspace]|export]"
                : "Usage: /memory [show [global|workspace]|rules [add [--global] <text>|drop <id>]|topics|grounding|sessions|dream [preview]|path|forget [global|workspace]|export]",
            );
          }
          await record({ category: "memory", type: `memory_${action}` });
          ctx.ui.notify(output, "info");
        } catch (error) {
          ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
        }
      },
    });

    let startupNotified = false;
    pi.on("session_start", async (event, ctx) => {
      updateUi(ctx);
      if (!startupNotified && ctx.hasUI && options.startupNotifications?.length) {
        startupNotified = true;
        for (const notification of options.startupNotifications) {
          ctx.ui.notify(notification.message, notification.level);
        }
      }
      if (ctx.hasUI && options.userRules) {
        const fresh = await takeNewUserRules(memory).catch(() => []);
        if (fresh.length > 0) {
          ctx.ui.notify(
            [
              `${fresh.length} user rule(s) collected from your earlier messages. /memory rules to review, /memory rules drop <id> to remove.`,
              ...fresh.map((rule) => `${rule.id}  ${rule.text}`),
            ].join("\n"),
            "info",
          );
        }
      }
      await record({ category: "lifecycle", type: "session_start", data: { reason: event.reason } });
    });
    pi.on("input", async (event, ctx) => {
      updateUi(ctx);
      await record({
        category: "task",
        type: "input_received",
        taskId: options.state.taskId,
        data: { source: event.source, content: redactSecrets(event.text).content },
      });
    });
    pi.on("agent_start", async (_event, ctx) => {
      options.state.orchestratorActive = true;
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
      options.state.orchestratorActive = false;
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
    pi.on("model_select", async (event) => {
      await options.onModelSelect?.(event.model);
    });
    pi.on("session_shutdown", async (event) => {
      options.state.refreshRoles = undefined;
      await record({ category: "lifecycle", type: "session_shutdown", data: { reason: event.reason } });
      await options.onSessionShutdown?.(event.reason);
    });
  };
}
