import { createHash } from "node:crypto";
import { opendir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import type { KnowledgeChunkRecord, RetrievalStore, SearchHit } from "./sqlite.js";

const MAX_FILE_SIZE = 1024 * 1024;
const HARD_DIRECTORY_EXCLUSIONS = new Set([
  ".git", "node_modules", "vendor", "dist", "build", "coverage", ".next", ".nuxt", "target", "__pycache__", ".context-agent",
]);
/** Project instruction files are loaded verbatim as trusted instructions, never as retrievable chunks. */
const INSTRUCTION_FILE = /^(AGENTS(\.override)?|CLAUDE)\.(md|MD)$/;
const SENSITIVE_PARTS = /(^|\/)(\.env(?:\..*)?|\.ssh|\.aws|\.gnupg|\.kube|credentials?|secrets?|auth)(\/|$)/i;
const PRIVATE_KEY = /(^|\/)(id_(rsa|dsa|ecdsa|ed25519)|.*\.(pem|p12|pfx|key))$/i;

export interface KnowledgeIndexOptions {
  root: string;
  projectId: string;
  store: RetrievalStore;
  sensitivePaths?: string[];
}

export interface IndexReport {
  indexed: number;
  unchanged: number;
  removed: number;
  excluded: number;
}

interface IgnoreRule { negative: boolean; directoryOnly: boolean; regex: RegExp }

function fingerprint(content: Buffer | string): string {
  return createHash("sha256").update(content).digest("hex");
}

function globRegex(pattern: string): RegExp {
  let output = "";
  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index];
    if (character === "*") {
      if (pattern[index + 1] === "*") { output += ".*"; index += 1; }
      else output += "[^/]*";
    } else if (character === "?") output += "[^/]";
    else output += character.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(pattern.includes("/") ? `^${output}$` : `(^|/)${output}($|/)`);
}

async function loadIgnoreRules(root: string): Promise<IgnoreRule[]> {
  const rules: IgnoreRule[] = [];
  for (const name of [".gitignore", ".ignore", ".context-agent-ignore"]) {
    let content: string;
    try { content = await readFile(path.join(root, name), "utf8"); } catch { continue; }
    for (const raw of content.split(/\r?\n/)) {
      const trimmed = raw.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const negative = trimmed.startsWith("!");
      const value = (negative ? trimmed.slice(1) : trimmed).replace(/^\//, "").replace(/\/$/, "");
      if (value) rules.push({ negative, directoryOnly: trimmed.endsWith("/"), regex: globRegex(value) });
    }
  }
  return rules;
}

function ignored(relative: string, directory: boolean, rules: IgnoreRule[]): boolean {
  let result = false;
  for (const rule of rules) {
    if ((!rule.directoryOnly || directory) && rule.regex.test(relative)) result = !rule.negative;
  }
  return result;
}

function languageFor(file: string): string | undefined {
  const extension = path.extname(file).toLowerCase();
  return ({ ".ts": "typescript", ".tsx": "tsx", ".js": "javascript", ".jsx": "jsx", ".py": "python", ".rs": "rust", ".go": "go", ".java": "java", ".rb": "ruby", ".sh": "shell", ".md": "markdown", ".json": "json", ".yaml": "yaml", ".yml": "yaml" } as Record<string, string>)[extension];
}

function markdownRanges(lines: string[]): Array<[number, number]> {
  const starts = lines.flatMap((line, index) => /^#{1,6}\s/.test(line) ? [index] : []);
  if (starts.length === 0) return windowRanges(lines.length);
  if (starts[0] !== 0) starts.unshift(0);
  return starts.map((start, index) => [start, (starts[index + 1] ?? lines.length) - 1]);
}

function windowRanges(length: number): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  for (let start = 0; start < length; start += 100) ranges.push([start, Math.min(start + 119, length - 1)]);
  return ranges;
}

function chunks(projectId: string, relative: string, content: string, language?: string): KnowledgeChunkRecord[] {
  const lines = content.split(/\r?\n/);
  const ranges = language === "markdown" ? markdownRanges(lines) : windowRanges(lines.length);
  return ranges.filter(([start, end]) => lines.slice(start, end + 1).some((line) => line.trim())).map(([start, end], index) => {
    const text = lines.slice(start, end + 1).join("\n");
    const hash = fingerprint(text);
    return { id: fingerprint(`${projectId}\0${relative}\0${start}\0${hash}`), projectId, path: relative, lineStart: start + 1, lineEnd: end + 1, content: text, fingerprint: hash, language };
  });
}

export class KnowledgeIndex {
  readonly #root: string;
  readonly #projectId: string;
  readonly #store: RetrievalStore;
  readonly #sensitive: string[];

  constructor(options: KnowledgeIndexOptions) {
    this.#root = path.resolve(options.root);
    this.#projectId = options.projectId;
    this.#store = options.store;
    this.#sensitive = (options.sensitivePaths ?? []).map((item) => item.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/$/, ""));
  }

  async update(): Promise<IndexReport> {
    const rules = await loadIgnoreRules(this.#root);
    const seen = new Set<string>();
    const report: IndexReport = { indexed: 0, unchanged: 0, removed: 0, excluded: 0 };
    const visit = async (directory: string): Promise<void> => {
      const entries = [];
      for await (const entry of await opendir(directory)) entries.push(entry);
      entries.sort((left, right) => left.name.localeCompare(right.name));
      for (const entry of entries) {
        const absolute = path.join(directory, entry.name);
        const relative = path.relative(this.#root, absolute).replaceAll(path.sep, "/");
        const hardExcluded = relative.split("/").some((part) => HARD_DIRECTORY_EXCLUSIONS.has(part))
          || SENSITIVE_PARTS.test(relative) || PRIVATE_KEY.test(relative)
          || this.#sensitive.some((sensitive) => relative === sensitive || relative.startsWith(`${sensitive}/`))
          || INSTRUCTION_FILE.test(relative);
        if (hardExcluded || ignored(relative, entry.isDirectory(), rules)) { report.excluded += 1; continue; }
        if (entry.isDirectory()) { await visit(absolute); continue; }
        if (!entry.isFile() || entry.isSymbolicLink()) { report.excluded += 1; continue; }
        const info = await stat(absolute);
        if (info.size > MAX_FILE_SIZE) { report.excluded += 1; continue; }
        const bytes = await readFile(absolute);
        if (bytes.subarray(0, 8192).includes(0)) { report.excluded += 1; continue; }
        const content = bytes.toString("utf8");
        if (content.includes("\uFFFD")) { report.excluded += 1; continue; }
        seen.add(relative);
        const hash = fingerprint(bytes);
        const existing = this.#store.getKnowledgeDocument(this.#projectId, relative);
        if (existing?.fingerprint === hash) { report.unchanged += 1; continue; }
        const language = languageFor(relative);
        this.#store.upsertKnowledgeDocument({ path: relative, projectId: this.#projectId, mtimeMs: info.mtimeMs, size: info.size, fingerprint: hash, language }, chunks(this.#projectId, relative, content, language));
        report.indexed += 1;
      }
    };
    await visit(this.#root);
    for (const indexedPath of this.#store.listKnowledgePaths(this.#projectId)) {
      if (!seen.has(indexedPath)) {
        this.#store.deleteKnowledgeDocument(this.#projectId, indexedPath);
        report.removed += 1;
      }
    }
    return report;
  }

  search(query: string, limit = 20): SearchHit[] { return this.#store.searchKnowledge(this.#projectId, query, limit); }
}
