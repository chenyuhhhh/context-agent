import { buildSessionContext, type ExtensionContext } from "@earendil-works/pi-coding-agent";

interface MessageLike { role?: string; content?: unknown; toolCallId?: string; toolName?: string; isError?: boolean; customType?: string }

/** Build a bounded, reasoning-free snapshot of what Main has actually observed so far. */
export function buildCurrentShadowContext(ctx: Pick<ExtensionContext, "sessionManager">, packet?: string): string {
  const session = buildSessionContext(ctx.sessionManager.getEntries(), ctx.sessionManager.getLeafId());
  const trajectory = boundTrajectory(serializeShadowTrajectory(session.messages as MessageLike[]));
  return [packet ? `<context-packet>\n${boundText(packet, 40_000, "bounded-context-packet")}\n</context-packet>` : undefined, trajectory].filter(Boolean).join("\n\n");
}

export function serializeShadowTrajectory(messages: readonly MessageLike[]): string {
  const results = new Map<string, string>();
  for (const message of messages) {
    if (message.role === "toolResult" && message.toolCallId) results.set(message.toolCallId, summarizeToolResult(message));
  }
  const lines: string[] = [];
  for (const message of messages) {
    if (message.role === "user") appendText(lines, "USER", message.content);
    else if (message.role === "assistant" && Array.isArray(message.content)) {
      for (const raw of message.content) {
        if (!raw || typeof raw !== "object") continue;
        const block = raw as { type?: string; text?: string; id?: string; name?: string; arguments?: unknown };
        if (block.type === "text" && block.text) lines.push(`MAIN: ${compact(block.text)}`);
        if (block.type === "toolCall" && block.name) {
          const result = block.id ? results.get(block.id) : undefined;
          lines.push(`TOOL: ${block.name}(${safeJson(block.arguments)})${result ? ` · ${result}` : ""}`);
        }
      }
    } else if (message.role === "toolResult" && (!message.toolCallId || !results.has(message.toolCallId))) {
      lines.push(`TOOL RESULT: ${summarizeToolResult(message)}`);
    } else if (message.role === "custom" && typeof message.customType === "string" && message.customType.startsWith("context-agent/")) {
      appendText(lines, "SHADOW ADVISORY", message.content);
    }
  }
  return `<main-agent-trajectory>\n${lines.join("\n")}\n</main-agent-trajectory>`;
}

function summarizeToolResult(message: MessageLike): string {
  const text = textContent(message.content);
  const lines = text.split(/\r?\n/).filter(Boolean);
  const first = compact(lines[0] ?? "").slice(0, 240);
  const last = compact(lines.at(-1) ?? "").slice(0, 240);
  const preview = first && last && first !== last ? `${first} … ${last}` : first || last;
  return `${message.isError ? "error" : "success"} · ${message.toolName ?? "tool"} · ${lines.length} lines${preview ? ` · ${preview}` : ""}`;
}

function appendText(lines: string[], label: string, content: unknown): void {
  const text = textContent(content);
  if (text) lines.push(`${label}: ${compact(text)}`);
}
function textContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((item): item is { type?: string; text?: string } => Boolean(item) && typeof item === "object")
    .filter((item) => item.type === "text" && typeof item.text === "string").map((item) => item.text).join("\n");
}
function boundTrajectory(value: string, maxChars = 60_000): string { return boundText(value, maxChars, "bounded-shadow-context"); }
function boundText(value: string, maxChars: number, reason: string): string {
  if (value.length <= maxChars) return value;
  const headSize = Math.min(10_000, Math.floor(maxChars / 3));
  const head = value.slice(0, headSize);
  const tail = value.slice(-(maxChars - head.length));
  return `${head}\n<content-omitted reason="${reason}" chars="${value.length - maxChars}"/>\n${tail}`;
}
function compact(value: string): string { return value.replace(/\s+/g, " ").trim(); }
function safeJson(value: unknown): string { try { return JSON.stringify(value) ?? ""; } catch { return "[unserializable]"; } }
