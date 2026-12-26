import { estimateTokens } from "../context-engine/context-packet.js";
import type { MemoryScope, MemoryStore } from "./memory-store.js";
import { redactSecrets } from "./redaction.js";

/**
 * Standing rules in the user's own words.
 *
 * Rules carry instruction authority, which memory never does, so nothing a model wrote may become
 * one: the extraction model only points at a sentence, and what is stored is that sentence as the
 * user typed it. See ADR-0038.
 */

export const MAX_USER_RULES = 40;
export const MAX_USER_RULES_TOKENS = 1_500;
export const MIN_RULE_WIDTH = 8;
export const MAX_RULE_CHARS = 400;
/** Longer inputs are more likely a pasted log or document than something the user typed. */
export const MAX_CAPTURED_INPUT_CHARS = 4_000;

export interface UserRule {
  /** `R01` in the workspace file, `G01` in the global one. */
  id: string;
  scope: MemoryScope;
  text: string;
  /** Absent on rules the user wrote into the file by hand. */
  session?: string;
  at?: string;
  /** Collected automatically and not yet announced to the user. */
  isNew?: boolean;
}

export type NewUserRule = Omit<UserRule, "id" | "scope">;

export interface CapturedInput {
  text: string;
  at: number;
  /** Workspace forget epoch when the user typed it. */
  epoch: number;
}

export interface RuleProposal {
  quote: string;
  scope: string;
  replaces?: string;
}

const flat = (text: string): string => text.normalize("NFC").replace(/\s+/g, " ").trim();

/** Display width: CJK is denser, so "用中文回复" is a full rule at five characters. */
function width(text: string): number {
  return text.length + (text.match(/[\u3000-\u9fff\uac00-\ud7af\uff00-\uffef]/g)?.length ?? 0);
}

const comparable = (text: string): string => flat(text).toLowerCase().replace(/[.。!！;；]+$/, "");

// --- RULES.md -----------------------------------------------------------------------------------

const FILE_HEADER = "<!-- Standing user rules, one per \"- \" line. Safe to edit by hand. -->";
const RULE_META = /\s*<!--\s*([RG]\d+)((?:\s+[a-z]+(?:=[^\s>]+)?)*)\s*-->$/;

interface RuleItem extends UserRule {
  /** Line range in the document. */
  start: number;
  end: number;
  /** The file does not carry this id yet. */
  unsaved: boolean;
}

function parseItems(document: string, scope: MemoryScope): RuleItem[] {
  const prefix = scope === "global" ? "G" : "R";
  const lines = document.split(/\r?\n/);
  const items: RuleItem[] = [];
  let commented = false;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    // A rule the user disabled by wrapping it in a multi-line comment stays disabled.
    if (commented || /^\s*<!--/.test(line)) {
      commented = !line.includes("-->");
      continue;
    }
    if (!/^[-*+]\s+\S/.test(line)) continue;
    let end = index + 1;
    while (end < lines.length && /^\s+\S/.test(lines[end]!)) end += 1;
    const raw = flat(lines.slice(index, end).join(" ").replace(/^[-*+]\s+/, ""));
    const meta = RULE_META.exec(raw);
    const text = (meta ? raw.slice(0, meta.index) : raw).trim();
    const fields = new Map((meta?.[2] ?? "").trim().split(/\s+/).map((field) => {
      const at = field.indexOf("=");
      return at < 0 ? [field, ""] : [field.slice(0, at), field.slice(at + 1)];
    }));
    const id = meta?.[1]?.startsWith(prefix) && !items.some((item) => item.id === meta[1]) ? meta[1] : "";
    if (text) {
      items.push({
        id,
        scope,
        text,
        ...(fields.get("session") ? { session: fields.get("session")! } : {}),
        ...(fields.get("at") ? { at: fields.get("at")! } : {}),
        ...(fields.has("new") ? { isNew: true } : {}),
        start: index,
        end,
        unsaved: !id,
      });
    }
    index = end - 1;
  }
  let last = Math.max(0, ...items.map((item) => Number(item.id.slice(1))));
  for (const item of items) {
    if (!item.id) item.id = `${prefix}${String(++last).padStart(2, "0")}`;
  }
  return items;
}

function renderItem(rule: UserRule): string {
  const fields = [
    rule.id,
    ...(rule.session ? [`session=${rule.session}`] : []),
    ...(rule.at ? [`at=${rule.at}`] : []),
    ...(rule.isNew ? ["new"] : []),
  ];
  return `- ${rule.text} <!-- ${fields.join(" ")} -->`;
}

/** Edits only the lines of the rules it touches, so headings and comments the user added survive. */
function rewrite(
  document: string,
  scope: MemoryScope,
  change: { drop?: ReadonlySet<string>; add?: readonly NewUserRule[]; announce?: boolean },
): { document: string; added: UserRule[] } {
  const items = parseItems(document, scope);
  const lines = (document.trim() ? document : FILE_HEADER).trimEnd().split(/\r?\n/);
  for (const item of [...items].reverse()) {
    if (change.drop?.has(item.id)) {
      lines.splice(item.start, item.end - item.start);
    } else if (item.unsaved || (change.announce && item.isNew)) {
      lines.splice(
        item.start,
        item.end - item.start,
        renderItem({ ...item, isNew: change.announce ? false : item.isNew }),
      );
    }
  }
  let last = Math.max(0, ...items.map((item) => Number(item.id.slice(1))));
  const added = (change.add ?? []).map((rule): UserRule => ({
    ...rule,
    scope,
    id: `${scope === "global" ? "G" : "R"}${String(++last).padStart(2, "0")}`,
  }));
  return { document: `${[...lines, ...added.map(renderItem)].join("\n")}\n`, added };
}

function overLimit(rules: readonly Pick<UserRule, "text">[]): boolean {
  return rules.length > MAX_USER_RULES
    || estimateTokens(rules.map((rule) => `- ${rule.text}`).join("\n")) > MAX_USER_RULES_TOKENS;
}

/** The rules that fit the limits, in file order. Only a hand-edited file can hold more. */
export function rulesWithinLimit(rules: readonly UserRule[]): UserRule[] {
  let count = rules.length;
  while (overLimit(rules.slice(0, count))) count -= 1;
  return rules.slice(0, count);
}

export async function readUserRules(store: MemoryStore, scope: MemoryScope): Promise<UserRule[]> {
  return parseItems(await store.readRulesDocument(scope), scope)
    .map(({ start: _start, end: _end, unsaved: _unsaved, ...rule }) => rule);
}

/** Why a rule cannot be saved, given every saved rule and the ones that would share its file. */
function refusal(text: string, existing: readonly UserRule[], file: readonly UserRule[]): string | undefined {
  if (width(text) < MIN_RULE_WIDTH) return "too short to stand on its own";
  if (text.length > MAX_RULE_CHARS) return `longer than ${MAX_RULE_CHARS} characters`;
  if (text.includes("[redacted]") || redactSecrets(text).matched.length > 0) return "looks like it contains a credential";
  const same = existing.find((rule) => comparable(rule.text) === comparable(text));
  if (same) return `already saved as ${same.id}`;
  if (overLimit([...file, { text }])) {
    return `the limit of ${MAX_USER_RULES} rules or about ${MAX_USER_RULES_TOKENS} tokens is reached`;
  }
  return undefined;
}

/** Adds a rule the user typed into a command. Throws with the reason when it is refused. */
export async function addUserRule(
  store: MemoryStore,
  scope: MemoryScope,
  input: { text: string; session?: string; now?: Date },
): Promise<UserRule> {
  const text = flat(input.text);
  return store.editRulesDocument(scope, (document) => {
    const existing = parseItems(document, scope);
    const reason = refusal(text, existing, existing);
    if (reason) throw new Error(`Rule not saved: ${reason}.`);
    const { document: next, added } = rewrite(document, scope, {
      add: [{ text, session: input.session, at: (input.now ?? new Date()).toISOString() }],
    });
    return { document: next, result: added[0]! };
  });
}

export async function dropUserRule(store: MemoryStore, id: string): Promise<UserRule> {
  const wanted = id.toUpperCase();
  const scope: MemoryScope = wanted.startsWith("G") ? "global" : "workspace";
  return store.editRulesDocument(scope, (document) => {
    const rule = parseItems(document, scope).find((item) => item.id === wanted);
    if (!rule) throw new Error(`No rule ${id}. Run /memory rules to list them.`);
    return { document: rewrite(document, scope, { drop: new Set([wanted]) }).document, result: rule };
  });
}

/** Rules collected since the last announcement; each is returned to one caller only. */
export async function takeNewUserRules(store: MemoryStore): Promise<UserRule[]> {
  if (!(await readUserRules(store, "workspace")).some((rule) => rule.isNew)) return [];
  return store.editRulesDocument("workspace", (document) => ({
    document: rewrite(document, "workspace", { announce: true }).document,
    result: parseItems(document, "workspace").filter((rule) => rule.isNew),
  }));
}

// --- What the user typed ------------------------------------------------------------------------

/**
 * The part of an input the user can be taken to have written.
 *
 * File blocks run to the last closing tag and an open fence runs to the end, so content that
 * contains its own closing marker cannot pass as typed text. Invisible characters go too: they
 * would let a pasted sentence carry words the user never saw.
 */
export function typedText(input: string): string {
  if (input.length > MAX_CAPTURED_INPUT_CHARS) return "";
  const withoutFiles = input
    .replace(/(?![\u200C\u200D])\p{Cf}/gu, "")
    .replace(/<file name="[\s\S]*<\/file>/, "\n\n")
    .replace(/<file name="[\s\S]*$/, "\n\n");
  const kept: string[] = [];
  let fence: string | undefined;
  for (const line of withoutFiles.split(/\r?\n/)) {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (marker?.startsWith(fence) && !line.trim().slice(marker.length)) fence = undefined;
      kept.push("");
    } else if (marker) {
      fence = marker;
      kept.push("");
    } else {
      kept.push(/^\s*>/.test(line) ? "" : line);
    }
  }
  return redactSecrets(kept.join("\n")).content.trim();
}

/** Words that tie a statement to the current work. "From this session on" is the opposite. */
const LASTING_START = /从(?:本次|这次|今天|现在|本次会话|这次会话)(?:起|开始|往后)|from (?:this (?:session|point)|today|now) on(?:wards?)?/gi;
const TEMPORARY = new RegExp(
  [
    String.raw`\b(?:this|current) (?:(?:whole|entire|current|particular|one) )?(?:session|conversation|chat|task|time|run|pr|pull request|branch|ticket|turn|request)\b`,
    String.raw`\b(?:for now|for the moment|right now|today|temporarily|just (?:this )?once|for the (?:rest|remainder|duration) of|until (?:further notice|tomorrow|i (?:say|tell)))\b`,
    "本次|这次|此次|这一次|这回|本轮|这轮|这一轮|本会话|该会话|这个会话|当前会话|本任务|这个任务|当前任务|这个分支|当前分支|今天|暂时|临时(?!文件|目录|表|变量|数据)|先别|先不要",
  ].join("|"),
  "i",
);

const isTemporary = (text: string): boolean => TEMPORARY.test(text.replace(LASTING_START, " "));

const BULLET = /^(\s*)(?:[-*+•]\s+|\d+[.)]\s+|\d+、\s*)/;
const ABBREVIATION = /(?:^|[\s(])(?:e\.g|i\.e|etc|vs|approx|cf|fig|[A-Za-z])\.$/i;
/** A line ending like this continues on the next one, so cutting there could drop a "not". */
const UNFINISHED = /[,，、(（-]$|\b(?:not|never|ever|always|to|the|a|an|and|or|of|in|for|with|don't|do|must|should|be|use)$|(?:不要|不|别|禁止|必须|和|或|的)$/i;

interface Block {
  text: string;
  /** End offsets of the sentences in `text`; a list item is kept whole. */
  ends: number[];
  /** Headings and lead-in lines that govern this block. */
  leadIns: string[];
}

function sentenceEnds(text: string): number[] {
  const ends: number[] = [];
  for (const match of text.matchAll(/[。！？]+["'”’」』）)]*|[.!?]+["'”’)\]]*(?=\s|$)/g)) {
    const end = match.index + match[0].length;
    const start = ends.at(-1) ?? 0;
    const inCode = (text.slice(0, match.index).split("`").length - 1) % 2 === 1;
    if (inCode || ABBREVIATION.test(text.slice(start, match.index + 1))) continue;
    ends.push(end);
  }
  if (ends.at(-1) !== text.length) ends.push(text.length);
  return ends;
}

const continues = (line: string): boolean =>
  !/[.。!！?？:：;；]["'”’」』）)]*$/.test(line) && (width(line) >= 60 || UNFINISHED.test(line));

function blocksOf(text: string): Block[] {
  const blocks: Block[] = [];
  let heading: string | undefined;
  /** The paragraph a following list belongs to. */
  let intro: string | undefined;
  /** A colon-terminated line governs what follows it in the same paragraph. */
  let paragraphLeads: string[] = [];
  let parents: { indent: number; text: string }[] = [];
  let open = false;
  const lines = text.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (!line.trim()) {
      open = false;
      continue;
    }
    if (/^#{1,6}\s/.test(line)) {
      heading = flat(line);
      intro = undefined;
      parents = [];
      open = false;
      continue;
    }
    const bullet = BULLET.exec(line);
    const parts = [bullet ? line.slice(bullet[0].length) : line];
    while (index + 1 < lines.length) {
      const next = lines[index + 1]!;
      if (!next.trim() || BULLET.test(next) || /^#{1,6}\s/.test(next)) break;
      if (!(bullet && /^\s+/.test(next)) && !continues(parts.at(-1)!.trim())) break;
      parts.push(next);
      index += 1;
    }
    const body = flat(parts.join(" "));
    if (!body) continue;
    if (bullet) {
      const indent = bullet[1]!.length;
      parents = parents.filter((parent) => parent.indent < indent);
      blocks.push({
        text: body,
        ends: [body.length],
        leadIns: [heading, intro, ...parents.map((parent) => parent.text)].filter((item) => item !== undefined),
      });
      parents.push({ indent, text: body });
      open = false;
      continue;
    }
    if (!open) paragraphLeads = intro && /[:：]$/.test(intro) && parents.length === 0 ? [intro] : [];
    parents = [];
    blocks.push({
      text: body,
      ends: sentenceEnds(body),
      leadIns: [heading, ...paragraphLeads].filter((item) => item !== undefined),
    });
    if (/[:：]$/.test(body)) paragraphLeads.push(body);
    // Every line of the paragraph may qualify the list below it, not only the last one.
    intro = open && intro ? `${intro} ${body}` : body;
    open = true;
  }
  return blocks;
}

export type RuleMatch = { text: string; at: number } | { reason: string };

/** Finds the whole sentence or list item a quote was taken from. */
export function findQuotedRule(quote: string, inputs: readonly CapturedInput[]): RuleMatch {
  const wanted = flat(quote.replace(BULLET, ""));
  if (!wanted) return { reason: "empty quote" };
  const found = new Map<string, { at: number; temporary: boolean }>();
  for (const input of inputs) {
    for (const block of blocksOf(input.text)) {
      for (let from = block.text.indexOf(wanted); from >= 0; from = block.text.indexOf(wanted, from + 1)) {
        const start = [0, ...block.ends].filter((end) => end <= from).at(-1)!;
        const end = block.ends.find((candidate) => candidate >= from + wanted.length)!;
        const text = block.text.slice(start, end).trim();
        found.set(text, { at: input.at, temporary: [text, ...block.leadIns].some(isTemporary) });
      }
    }
  }
  if (found.size === 0) return { reason: "not the user's words" };
  const text = found.has(wanted) ? wanted : found.size === 1 ? [...found.keys()][0]! : undefined;
  if (text === undefined) return { reason: "quote matches several statements" };
  const { at, temporary } = found.get(text)!;
  return temporary ? { reason: "limited to the current work" } : { text, at };
}

// --- Extraction ---------------------------------------------------------------------------------

export function parseRuleProposals(response: string): RuleProposal[] {
  const parsed: unknown = JSON.parse(response.slice(response.indexOf("["), response.lastIndexOf("]") + 1));
  if (!Array.isArray(parsed)) throw new Error("expected a JSON array");
  return parsed.flatMap((item: unknown): RuleProposal[] => {
    if (!item || typeof item !== "object") return [];
    const { quote, scope, replaces } = item as Record<string, unknown>;
    if (typeof quote !== "string") return [];
    return [{ quote, scope: String(scope), ...(typeof replaces === "string" && replaces ? { replaces } : {}) }];
  });
}

export interface SavedRules {
  added: UserRule[];
  replaced: UserRule[];
  rejected: { quote: string; reason: string }[];
}

/**
 * Checks what the model picked and stores what passes. `known` is the rule list the model was shown:
 * a rule edited since then is not the one it meant to replace.
 */
export async function saveProposedRules(
  store: MemoryStore,
  proposals: readonly RuleProposal[],
  context: { inputs: readonly CapturedInput[]; known: readonly UserRule[]; epoch: number; session: string },
): Promise<SavedRules> {
  const rejected: SavedRules["rejected"] = [];
  const matched: { quote: string; text: string; at: number; replaces?: string }[] = [];
  for (const { quote, scope, replaces } of proposals) {
    const match = scope === "project" ? findQuotedRule(quote, context.inputs) : { reason: `scope is ${scope}` };
    if ("reason" in match) rejected.push({ quote, reason: match.reason });
    else matched.push({ quote, ...match, replaces });
  }
  if (matched.length === 0) return { added: [], replaced: [], rejected };

  const globalRules = await readUserRules(store, "global");
  return store.editRulesDocument(
    "workspace",
    (document) => {
      let next = document;
      const added: UserRule[] = [];
      const replaced: UserRule[] = [];
      const refused: SavedRules["rejected"] = [];
      for (const item of matched) {
        const current = parseItems(next, "workspace");
        const shown = context.known.find((rule) => rule.id === item.replaces);
        const target = shown && current.find((rule) => rule.id === shown.id && rule.text === shown.text);
        // A quote older than the rule it would replace is the user's earlier wording, not a change.
        const older = target?.at !== undefined && Date.parse(target.at) >= item.at;
        const reason = older
          ? `older than ${target.id}`
          : refusal(item.text, [...current, ...globalRules], current.filter((rule) => rule !== target));
        if (reason) {
          refused.push({ quote: item.quote, reason });
          continue;
        }
        const result = rewrite(next, "workspace", {
          ...(target ? { drop: new Set([target.id]) } : {}),
          add: [{ text: item.text, session: context.session, at: new Date(item.at).toISOString(), isNew: true }],
        });
        next = result.document;
        added.push(...result.added);
        if (target) replaced.push(target);
      }
      return { document: next, result: { added, replaced, rejected: [...rejected, ...refused] } };
    },
    context.epoch,
  );
}
