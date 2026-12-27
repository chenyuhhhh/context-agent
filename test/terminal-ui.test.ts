import { CombinedAutocompleteProvider, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import type { ProductDiagnostic, ProductExtensionOptions } from "../src/app-shell/product-extension.js";
import { completeTrust, completions, mountTerminal, presentFields, terminalHeader, terminalStatus, terminalText } from "../src/app-shell/terminal-ui.js";

const plain = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
const styled = {
  fg: (_color: string, text: string) => "\x1b[38;5;120m" + text + "\x1b[39m",
  bold: (text: string) => "\x1b[1m" + text + "\x1b[22m",
};
const state = {
  activeRoles: new Set(["research"]),
  safetyMode: "bwrap",
  orchestratorActive: true,
  networkEnabled: true,
};
const options = {
  state,
  getAgentStatus: () => ({ budget: { used: 3, limit: 3 }, activeRuns: new Map([["first", "research"], ["second", "research"]]) }),
} as unknown as ProductExtensionOptions;

describe("terminal layout", () => {
  it.each([plain, styled])("fits small, wide and multilingual terminals across expansion and theme changes", theme => {
    const header = terminalHeader("/tmp/界面 🧪 \x1b[31mtest\x1b[0m \n " + "长名称".repeat(35), theme, () => [
      { type: "warning", message: "Diagnostic detail", missingCredentials: { provider: "local", role: "execution" } },
    ]);
    for (const expanded of [false, true]) {
      header.setExpanded(expanded);
      for (const width of [20, 32, 40, 80, 116, 180]) {
        const lines = header.render(width);
        for (const line of [...lines, ...terminalStatus(theme, options, width)]) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width);
          expect(line).not.toContain("\x1b[31m");
        }
        const text = lines.map(line => stripTerminalSequences(line)).join("\n");
        expect(text).toContain("Context");
        if (width >= 40) {
          expect(text).toContain(expanded ? "Diagnostic detail" : "/login  local");
          expect(text).not.toContain(expanded ? "/login  local" : "Diagnostic detail");
        }
      }
    }
    const status = stripTerminalSequences(terminalStatus(theme, options, 116).join(""));
    expect(status).toMatch(/Working.+2 running.+3\/3.+bwrap.+net on/);
  });

  it("suggests trust arguments without consuming Enter after a complete command", async () => {
    const base = new CombinedAutocompleteProvider([{ name: "trust" }, { name: "model" }], process.cwd());
    const fallback = vi.spyOn(base, "getSuggestions");
    const provider = completeTrust(base);
    const signal = new AbortController().signal;
    const suggest = (input: string) => provider.getSuggestions([input], 0, input.length, { signal });
    const input = "/trust sta";
    const result = await suggest(input);
    expect(result?.items.map(item => item.value)).toEqual(["status"]);
    expect(provider.applyCompletion([input], 0, input.length, result!.items[0]!, result!.prefix).lines[0]).toBe("/trust status");
    for (const action of ["status", "project", "revoke"]) expect(await suggest("/trust " + action)).toBeNull();
    expect(fallback).not.toHaveBeenCalled();
    await suggest("/mo");
    expect(fallback).toHaveBeenCalledOnce();
    expect(completions([["show", "read"]], "show")).toBeNull();
  });

  it("follows model changes and keeps actionable warnings visible", () => {
    let provider = "one";
    const missing = (): ProductDiagnostic => ({
      type: "warning", message: "Missing for " + provider, missingCredentials: { role: "research", provider },
    });
    const diagnostics: ProductDiagnostic[] = [missing(), { type: "warning", message: "Check configuration" }];
    const ui = { setStatus: vi.fn(), setHeader: vi.fn(), notify: vi.fn() };
    const runtime = {
      state: { activeRoles: new Set() }, projectId: "project", startupNotifications: diagnostics,
      getAgentStatus: () => ({ roles: { research: { provider, missingCredentials: true } } }),
    } as unknown as ProductExtensionOptions;
    mountTerminal({ mode: "tui", ui } as never, runtime, true);
    const header = ui.setHeader.mock.calls[0]![0](null, plain);
    const text = () => header.render(100).join("\n");
    expect(ui.notify).toHaveBeenCalledExactlyOnceWith("Check configuration", "warning");
    expect(text()).toContain("/login  one");
    provider = "two";
    expect(text()).not.toContain("/login");
    diagnostics.push(missing());
    expect(text()).toContain("/login  two");
    header.setExpanded(true);
    expect(text()).toContain("Missing for two");
    expect(text()).not.toContain("Missing for one");
  });

  it.each(["guarded", "bwrap", "external-isolated"] as const)("reports the %s isolation mode to RPC clients without a terminal widget", safetyMode => {
    const ui = { setStatus: vi.fn(), theme: plain };
    mountTerminal({ mode: "rpc", ui } as never, { ...options, state: { ...options.state, safetyMode } }, false);
    expect(ui.setStatus).toHaveBeenCalledWith("context-agent-security", safetyMode);
    expect(ui.setStatus).toHaveBeenCalledWith("context-agent-roles", "agents:research");
  });

  it("preserves RPC content and strips terminal control sequences only on the terminal", () => {
    const ui = { setStatus: vi.fn(), setWidget: vi.fn(), setHeader: vi.fn(), notify: vi.fn(), theme: plain };
    const text = "rule1  use:  exact spacing\n\x1b[2J/p:  例\u202e";
    const ctx = { mode: "rpc", ui } as never;
    const tui = { mode: "tui", ui } as never;
    mountTerminal(ctx, { ...options, state: { ...options.state } }, true);
    expect(ui.setWidget).not.toHaveBeenCalled();
    expect(ui.setHeader).not.toHaveBeenCalled();
    expect(presentFields(text, ctx)).toBe(text);
    expect(terminalText(text, ctx)).toBe(text);
    expect(presentFields(text, tui)).toBe("rule1  use:  exact spacing\n/p:  例 ");
    expect(terminalText(text, tui)).not.toMatch(/[\x1b\u202e]/);
  });
});
