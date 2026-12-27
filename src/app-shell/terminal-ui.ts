import path from "node:path";
import {
  keyText, VERSION, type AutocompleteProviderFactory,
  type ExtensionContext, type Theme,
} from "@earendil-works/pi-coding-agent";
import {
  Container, Text, TruncatedText, stripTerminalSequences, truncateToWidth, visibleWidth,
  type AutocompleteItem, type Component,
} from "@earendil-works/pi-tui";
import { redactSecrets } from "../memory/redaction.js";
import type { ProductDiagnostic, ProductExtensionOptions } from "./product-extension.js";

type Colors = Pick<Theme, "fg" | "bold">;

const trustActions = [
  ["status", "Inspect this project's instruction authority"],
  ["project", "Grant authority to this project's instruction file"],
  ["revoke", "Remove instruction authority"],
] as const;

export function completions(actions: readonly (readonly [string, string])[], prefix: string): AutocompleteItem[] | null {
  if (actions.some(([value]) => value === prefix)) return null;
  const items = actions.filter(([value]) => value.startsWith(prefix)).map(([value, description]) => ({
    label: value, value, description,
  }));
  return items.length ? items : null;
}

/** Keep Pi's built-in /trust selector, file completion, key handling and insertion semantics. */
export const completeTrust: AutocompleteProviderFactory = current => ({
  triggerCharacters: current.triggerCharacters,
  async getSuggestions(lines, line, column, options) {
    const input = line === 0 && lines[0]?.slice(0, column);
    if (input && input.startsWith("/trust ")) {
      const prefix = input.slice(7);
      const items = completions(trustActions, prefix);
      return items ? { items, prefix } : null;
    }
    return current.getSuggestions(lines, line, column, options);
  },
  applyCompletion: current.applyCompletion.bind(current),
  shouldTriggerFileCompletion: current.shouldTriggerFileCompletion?.bind(current),
});

export function safeLabel(text: string): string {
  return stripTerminalSequences(text).replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, " ");
}

// Measure terminal cells, including wide characters and theme escapes. Keep the right label intact.
function row(left: string, right: string, width: number): Component {
  const padding = width > 4 ? 1 : 0;
  const available = width - 2 * padding;
  const rightWidth = visibleWidth(right);
  if (!right || rightWidth + 10 > available) return new TruncatedText(left, padding);
  const label = truncateToWidth(left, available - rightWidth - 2);
  return new TruncatedText(label + " ".repeat(available - rightWidth - visibleWidth(label)) + right, padding);
}

function shortcuts(): string[] {
  const hint = (key: Parameters<typeof keyText>[0], action: string) => keyText(key) + " " + action;
  return [
    [hint("app.interrupt", "interrupt"), hint("app.clear", "clear · twice to exit"), hint("app.exit", "exit"), hint("app.suspend", "suspend")],
    [hint("app.model.select", "model"), hint("app.model.cycleForward", "next"), hint("app.model.cycleBackward", "previous"), hint("app.thinking.cycle", "effort")],
    [hint("app.tools.expand", "details"), hint("app.thinking.toggle", "thinking"), hint("app.editor.external", "editor"), hint("tui.editor.deleteToLineEnd", "delete to end")],
    [hint("app.message.followUp", "queue"), hint("app.message.dequeue", "edit queue"), hint("app.clipboard.pasteImage", "paste image"), "drop files to attach"],
    ["/ commands", "! shell", "!! shell outside context", "/trust Pi resources", "/trust status project instructions"],
    ["/login sign in", "context-agent auth set <provider> from your shell"],
  ].map(line => line.join("   "));
}

/** Pi calls setExpanded on the configured expand-tools shortcut, including after session replacement. */
export function terminalHeader(project: string, theme: Colors, getDetails: () => ProductDiagnostic[]) {
  let expanded = false;
  const name = safeLabel(path.basename(project) || project);
  return {
    setExpanded(value: boolean) { expanded = value; },
    invalidate() {},
    render(width: number) {
      if (width < 1) return [];
      const block = new Container();
      const details = getDetails();
      const title = theme.fg("accent", theme.bold("◆  Context")) + theme.fg("muted", "  /  ") + name;
      const more = keyText("app.tools.expand");
      const right = (width >= 64 ? "Pi " + VERSION + "   ·   " : "") + (more ? more + (expanded ? " close" : " details") : "");
      block.addChild(row(title, theme.fg("dim", right), width));
      if (expanded) {
        for (const line of shortcuts()) block.addChild(new Text(theme.fg("muted", line), width > 4 ? 1 : 0, 0));
        for (const item of details) {
          block.addChild(new Text(theme.fg("warning", safeLabel(item.message)), width > 4 ? 1 : 0, 0));
        }
      } else {
        const hints = ["/ commands", "! shell", keyText("app.interrupt") + " interrupt", keyText("app.exit") + " exit"];
        block.addChild(row(theme.fg("muted", hints.join("    ")), "", width));
        const providers = new Map<string, string[]>();
        for (const { missingCredentials } of details) {
          if (!missingCredentials) continue;
          const { provider, role } = missingCredentials;
          const roles = providers.get(provider) ?? [];
          if (!roles.includes(role)) roles.push(role);
          providers.set(provider, roles);
        }
        for (const [provider, roles] of providers) {
          const name = safeLabel(redactSecrets(provider).content);
          const notice = theme.fg("warning", "!  ") + theme.fg("accent", "/login") +
            "  " + name + theme.fg("muted", "  ·  " + roles.join(", "));
          block.addChild(new Text(notice, width > 4 ? 1 : 0, 0));
        }
      }
      return block.render(width);
    },
  };
}

export function terminalStatus(theme: Colors, options: ProductExtensionOptions, width: number): string[] {
  if (width < 1) return [];
  const { state } = options;
  const status = options.getAgentStatus?.();
  const budget = status?.budget;
  const count = status?.activeRuns.size ?? state.activeRoles.size;
  const mode = state.safetyMode ?? "guarded";
  const isolation = mode === "bwrap" ? "bwrap" + (state.networkEnabled ? " · net on" : " · net off") : mode;
  const safety = theme.fg(mode === "guarded" || state.networkEnabled ? "warning" : "success", isolation);
  const active = state.orchestratorActive || count > 0;
  const main = theme.fg(active ? "accent" : "muted", active ? "● Working" : "○ Idle");
  const parts = [main];
  if (count) parts.push(theme.fg("accent", count + " running"));
  if (budget) parts.push(theme.fg(budget.used >= budget.limit ? "warning" : "muted",
    (width >= 55 ? "Delegations " : "") + budget.used + "/" + budget.limit));
  const line = width < 32 ? row(safety, main, width) : row(parts.join("   "), safety, width);
  return line.render(width);
}

export function mountTerminal(ctx: ExtensionContext, options: ProductExtensionOptions, notify: boolean): void {
  const { ui } = ctx;
  const { state } = options;
  const diagnostics = options.startupNotifications ?? [];
  const hasHeader = ctx.mode === "tui" && typeof ui.setHeader === "function";
  const inHeader = (item: ProductDiagnostic) => hasHeader && item.type === "warning" && !!item.missingCredentials;
  let refresh: (() => void) | undefined;
  if (ctx.mode === "tui") {
    ui.setHeader?.((_tui, theme) => terminalHeader(options.projectId, theme, () => {
      // The runtime appends diagnostics on model changes. Show only the current selection.
      const status = options.getAgentStatus?.();
      const current = new Map<string, ProductDiagnostic>();
      for (const item of diagnostics) {
        if (!inHeader(item)) continue;
        const { provider, role } = item.missingCredentials!;
        if (status) {
          const binding = role === "memory" ? status.planner : status.roles?.[role];
          const missing = role === "memory" ? status.memory.source === "disabled" : status.roles?.[role]?.missingCredentials;
          if (!missing || !binding || (binding.provider !== provider && redactSecrets(binding.provider).content !== provider)) continue;
        }
        current.set(role, item);
      }
      return [...current.values()];
    }));
    ui.addAutocompleteProvider?.(completeTrust);
    ui.setWidget?.("context-agent", (tui, theme) => {
      refresh = () => tui.requestRender();
      return { invalidate() {}, render: width => terminalStatus(theme, options, width) };
    });
  } else if (ctx.mode === "rpc") {
    // RPC transports status entries but cannot render a TUI component factory.
    const mode = state.safetyMode ?? "guarded";
    ui.setStatus("context-agent-security", ui.theme.fg(mode === "guarded" ? "warning" : "success", mode));
  }
  state.refreshRoles = () => {
    try {
      const roles = [...state.activeRoles];
      ui.setStatus("context-agent-roles", roles.length ? "agents:" + roles.join(",") : undefined);
      ui.setStatus("context-agent-task", state.taskId ? "task:" + state.taskId : undefined);
      ui.setStatus("context-agent-packet", state.packet ? "packet:" + state.packet.id.slice(0, 8) : undefined);
      refresh?.();
    } catch {
      state.refreshRoles = undefined;
    }
  };
  state.refreshRoles();
  if (notify) {
    for (const item of diagnostics) {
      if (!inHeader(item)) ui.notify(terminalText(item.message, ctx), item.type);
    }
  }
}

/** Keep data from notes, paths and provider diagnostics out of the terminal control stream. */
export function terminalText(text: string, ctx: ExtensionContext): string {
  return ctx.mode === "tui" ? text.split("\n").map(safeLabel).join("\n") : text;
}

/** Preserve copyable plain-text results in RPC and text clients. */
export function presentFields(text: string, ctx: ExtensionContext): string {
  if (ctx.mode !== "tui") return text;
  const { theme } = ctx.ui;
  const lines = text.split("\n").map(safeLabel);
  const fields = lines.map(line => {
    const index = line.indexOf(": ");
    if (index < 1 || index > 24 || !/^[a-zA-Z ()]+$/.test(line.slice(0, index))) return { value: line };
    return { label: line.slice(0, index), value: line.slice(index + 2).trimStart() };
  });
  const widest = (process.stdout.columns ?? 80) >= 68
    ? fields.reduce((max, { label }) => Math.max(max, label ? visibleWidth(label) : 0), 0) : 0;
  return fields.map(({ label, value }) => {
    if (!label) return theme.fg("text", value);
    const space = " ".repeat(Math.max(2, widest - visibleWidth(label) + 2));
    return theme.fg("accent", label) + space + theme.fg("text", value);
  }).join("\n");
}
