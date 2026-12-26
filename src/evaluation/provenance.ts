import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

export type ManifestRunKind = "compaction-stress" | "cross-session";
export type ManifestRuntime = "bare" | "product" | "codex";
export type ManifestBudget = number | "unbounded";

export interface RunManifest {
  schemaVersion: 1;
  kind: ManifestRunKind;
  runtime: ManifestRuntime;
  provider?: string;
  modelId: string;
  memoryModelId?: string;
  /** Per-arm memory thinking policy (product runs), distinguishing explicit vs product-defaulted extraction thinking across arms. */
  armMemoryThinking?: Record<string, string>;
  thinkingLevel: string;
  keepRecentTokens: number;
  contextWindow: number;
  split?: string;
  variants: string[];
  budgets: ManifestBudget[];
  arms: string[];
  trialsPerCell: number;
  probeVersion: string;
  judgeVersion: string;
  codeFingerprint: string;
  gitHead?: string;
  gitDirty?: boolean;
  startedAt: string;
}

export interface TrialProvenanceStamp {
  modelId?: string;
  thinkingLevel?: string;
  runtime?: ManifestRuntime;
  keepRecentTokens?: number;
  contextWindow?: number;
  codeFingerprint?: string;
  judgeVersion?: string;
  probeVersion?: string;
}

export interface ExpectedProvenance {
  runtime?: ManifestRuntime;
  modelId: string;
  memoryModelId?: string;
  armMemoryThinking?: Record<string, string>;
  thinkingLevel?: string;
  keepRecentTokens?: number;
  contextWindow?: number;
  probeVersion?: string;
  judgeVersion?: string;
  codeFingerprint?: string;
}

/** Canonical per-arm memory thinking label stamped in product run manifests. */
export function formatArmMemoryThinking(params: {
  explicitThinkingLevel?: string;
  compactionLedger?: boolean;
  memoryMode?: string;
  memoryEnabled?: boolean;
}): string {
  if (params.memoryEnabled === false && !params.compactionLedger) {
    return "disabled";
  }
  if (params.explicitThinkingLevel !== undefined) {
    return `explicit:${params.explicitThinkingLevel}`;
  }
  const usesLedger =
    Boolean(params.compactionLedger) ||
    (params.memoryMode === "ledger" && params.memoryEnabled !== false);
  if (usesLedger) {
    return "default:ledger=medium,other=low";
  }
  return "default:low";
}

export interface ProvenanceFieldDiff {
  field: string;
  expected: unknown;
  actual: unknown;
}

export interface TrialProvenanceDiff {
  trialId: string;
  diffs: ProvenanceFieldDiff[];
}

export interface MixedProvenanceSummary {
  allowedOverride: boolean;
  manifestMissing?: boolean;
  manifestDiffs: ProvenanceFieldDiff[];
  mismatchedTrials: TrialProvenanceDiff[];
}

export class ResumeProvenanceMismatchError extends Error {
  readonly runDir: string;
  readonly summary: MixedProvenanceSummary;

  constructor(runDir: string, summary: MixedProvenanceSummary) {
    super(formatResumeMismatchMessage(runDir, summary));
    this.name = "ResumeProvenanceMismatchError";
    this.runDir = runDir;
    this.summary = summary;
  }
}

export function formatResumeMismatchMessage(runDir: string, summary: MixedProvenanceSummary): string {
  const lines: string[] = [`Refusing to --resume "${runDir}" due to provenance mismatch:`];
  if (summary.manifestMissing) {
    lines.push("  - manifest.json: missing (legacy run directory with no manifest)");
  }
  for (const diff of summary.manifestDiffs) {
    lines.push(
      `  - manifest.${diff.field}: expected=${JSON.stringify(diff.expected)}, found=${JSON.stringify(diff.actual)}`,
    );
  }
  const sampleTrials = summary.mismatchedTrials.slice(0, 10);
  for (const trial of sampleTrials) {
    const fields = trial.diffs
      .map((d) => `${d.field} (expected=${JSON.stringify(d.expected)}, found=${JSON.stringify(d.actual)})`)
      .join("; ");
    lines.push(`  - trial ${trial.trialId}: ${fields}`);
  }
  if (summary.mismatchedTrials.length > sampleTrials.length) {
    lines.push(`  - ... and ${summary.mismatchedTrials.length - sampleTrials.length} more mismatched trial(s)`);
  }
  lines.push("Pass --allow-mismatch to override and mark mixed provenance in the report.");
  return lines.join("\n");
}

function collectFilesRecursive(dir: string, extension: string, relative = ""): string[] {
  const out: string[] = [];
  let entries;
  try {
    entries = readdirSync(path.join(dir, relative), { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const child = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      out.push(...collectFilesRecursive(dir, extension, child));
    } else if (entry.isFile() && entry.name.endsWith(extension)) {
      out.push(child);
    }
  }
  return out;
}

/**
 * Compute a deterministic sha256 fingerprint over the sorted `(posixPath, sha256(bytes))`
 * entries of all `.js` files under `distDir` (defaulting to the built `dist/` tree that
 * executes the harness). Falls back to `"unavailable"` if no `.js` files exist.
 */
export function computeCodeFingerprint(distDir?: string): string {
  const resolvedDist = resolveDefaultDistDir(distDir);
  if (!resolvedDist || !existsSync(resolvedDist)) {
    return "unavailable";
  }
  const files = collectFilesRecursive(resolvedDist, ".js").sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (files.length === 0) {
    return "unavailable";
  }
  const outer = createHash("sha256");
  for (const rel of files) {
    const bytes = readFileSync(path.join(resolvedDist, rel));
    const fileHash = createHash("sha256").update(bytes).digest("hex");
    outer.update(`${rel}\0${fileHash}\n`);
  }
  return outer.digest("hex");
}

function resolveDefaultDistDir(explicitDir?: string): string | undefined {
  if (explicitDir) return path.resolve(explicitDir);
  const here = path.dirname(fileURLToPath(import.meta.url));
  // When running from built `dist/evaluation/provenance.js`, parent is `dist`.
  const parent = path.resolve(here, "..");
  if (path.basename(parent) === "dist" && existsSync(parent)) {
    return parent;
  }
  // When running from `src/evaluation/provenance.ts` (e.g. vitest), check repo's `dist/`.
  const repoDist = path.resolve(here, "..", "..", "dist");
  if (existsSync(repoDist)) {
    return repoDist;
  }
  return undefined;
}

/**
 * Read informational git HEAD commit and dirty flag without mutating the repository
 * (`--no-optional-locks` avoids touching `.git/index`). Tolerates git being absent.
 */
export function readGitInfo(repoRoot?: string): { gitHead?: string; gitDirty?: boolean } {
  const cwd = repoRoot ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
  try {
    const env = { ...process.env, GIT_OPTIONAL_LOCKS: "0" };
    const headRes = spawnSync("git", ["--no-optional-locks", "rev-parse", "HEAD"], {
      cwd,
      encoding: "utf8",
      timeout: 5_000,
      env,
    });
    if (headRes.status !== 0) {
      return {};
    }
    const gitHead = headRes.stdout.trim();
    if (!gitHead) return {};
    const statusRes = spawnSync("git", ["--no-optional-locks", "status", "--porcelain"], {
      cwd,
      encoding: "utf8",
      timeout: 5_000,
      env,
    });
    const gitDirty = statusRes.status === 0 ? statusRes.stdout.trim().length > 0 : undefined;
    return {
      gitHead,
      ...(gitDirty !== undefined ? { gitDirty } : {}),
    };
  } catch {
    return {};
  }
}

export function extractProviderFromModelId(modelId: string): string | undefined {
  const slash = modelId.indexOf("/");
  return slash > 0 ? modelId.slice(0, slash) : undefined;
}

export function normalizeThinkingLevel(thinkingLevel: string | undefined): string {
  return thinkingLevel && thinkingLevel.trim().length > 0 ? thinkingLevel.trim() : "default";
}

export function manifestPathFor(runDir: string): string {
  return path.join(path.resolve(runDir), "manifest.json");
}

export async function readRunManifest(runDir: string): Promise<RunManifest | undefined> {
  const file = manifestPathFor(runDir);
  if (!existsSync(file)) return undefined;
  try {
    const parsed = JSON.parse(await readFile(file, "utf8")) as Partial<RunManifest>;
    if (!parsed || typeof parsed !== "object" || typeof parsed.modelId !== "string") {
      return undefined;
    }
    return parsed as RunManifest;
  } catch {
    return undefined;
  }
}

/**
 * Write `manifest.json` into `runDir`. By default refuses to silently overwrite an existing
 * manifest so resumed runs never clobber the original provenance record.
 */
export async function writeRunManifest(
  runDir: string,
  manifest: RunManifest,
  options: { overwrite?: boolean } = {},
): Promise<{ path: string; written: boolean }> {
  const resolvedDir = path.resolve(runDir);
  const file = manifestPathFor(resolvedDir);
  await mkdir(resolvedDir, { recursive: true });
  if (existsSync(file) && !options.overwrite) {
    return { path: file, written: false };
  }
  await writeFile(file, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  return { path: file, written: true };
}

function compareField(
  diffs: ProvenanceFieldDiff[],
  field: string,
  expected: unknown,
  actual: unknown,
): void {
  if (expected === undefined) return;
  if (actual !== expected) {
    diffs.push({ field, expected, actual: actual === undefined ? "<missing>" : actual });
  }
}

export function diffTrialStamp(
  trial: { id: string } & TrialProvenanceStamp,
  expected: ExpectedProvenance,
): ProvenanceFieldDiff[] {
  const diffs: ProvenanceFieldDiff[] = [];
  compareField(diffs, "modelId", expected.modelId, trial.modelId);
  compareField(
    diffs,
    "thinkingLevel",
    expected.thinkingLevel !== undefined ? normalizeThinkingLevel(expected.thinkingLevel) : undefined,
    trial.thinkingLevel !== undefined ? normalizeThinkingLevel(trial.thinkingLevel) : undefined,
  );
  compareField(diffs, "runtime", expected.runtime, trial.runtime);
  compareField(diffs, "keepRecentTokens", expected.keepRecentTokens, trial.keepRecentTokens);
  compareField(diffs, "contextWindow", expected.contextWindow, trial.contextWindow);
  compareField(diffs, "codeFingerprint", expected.codeFingerprint, trial.codeFingerprint);
  compareField(diffs, "probeVersion", expected.probeVersion, trial.probeVersion);
  compareField(diffs, "judgeVersion", expected.judgeVersion, trial.judgeVersion);
  return diffs;
}

export function diffManifest(manifest: RunManifest, expected: ExpectedProvenance): ProvenanceFieldDiff[] {
  const diffs: ProvenanceFieldDiff[] = [];
  compareField(diffs, "runtime", expected.runtime, manifest.runtime);
  compareField(diffs, "modelId", expected.modelId, manifest.modelId);
  if (expected.memoryModelId !== undefined) {
    compareField(diffs, "memoryModelId", expected.memoryModelId, manifest.memoryModelId);
  }
  if (expected.armMemoryThinking !== undefined) {
    if (!manifest.armMemoryThinking) {
      diffs.push({
        field: "armMemoryThinking",
        expected: expected.armMemoryThinking,
        actual: "<missing>",
      });
    } else {
      for (const arm of Object.keys(expected.armMemoryThinking).sort()) {
        if (Object.prototype.hasOwnProperty.call(manifest.armMemoryThinking, arm)) {
          compareField(
            diffs,
            `armMemoryThinking.${arm}`,
            expected.armMemoryThinking[arm],
            manifest.armMemoryThinking[arm],
          );
        }
      }
    }
  }
  compareField(
    diffs,
    "thinkingLevel",
    expected.thinkingLevel !== undefined ? normalizeThinkingLevel(expected.thinkingLevel) : undefined,
    manifest.thinkingLevel !== undefined ? normalizeThinkingLevel(manifest.thinkingLevel) : undefined,
  );
  compareField(diffs, "keepRecentTokens", expected.keepRecentTokens, manifest.keepRecentTokens);
  compareField(diffs, "contextWindow", expected.contextWindow, manifest.contextWindow);
  compareField(diffs, "probeVersion", expected.probeVersion, manifest.probeVersion);
  compareField(diffs, "judgeVersion", expected.judgeVersion, manifest.judgeVersion);
  compareField(diffs, "codeFingerprint", expected.codeFingerprint, manifest.codeFingerprint);
  return diffs;
}

/**
 * Validate `manifest.json` and every loaded trial stamp in `runDir` against `expected`.
 * Throws `ResumeProvenanceMismatchError` on any mismatch (including missing manifest or
 * unstamped legacy trials) unless `allowMismatch` is true, in which case it returns a
 * `mixedProvenance` report object detailing every mismatch.
 */
export async function validateResumeProvenance(options: {
  runDir: string;
  expected: ExpectedProvenance;
  trials: ReadonlyArray<{ id: string } & TrialProvenanceStamp>;
  allowMismatch?: boolean;
}): Promise<{ manifest?: RunManifest; mixedProvenance?: MixedProvenanceSummary }> {
  const manifest = await readRunManifest(options.runDir);
  const manifestMissing = manifest === undefined;
  const manifestDiffs = manifest ? diffManifest(manifest, options.expected) : [];
  const mismatchedTrials: TrialProvenanceDiff[] = [];

  for (const trial of options.trials) {
    const diffs = diffTrialStamp(trial, options.expected);
    if (diffs.length > 0) {
      mismatchedTrials.push({ trialId: trial.id, diffs });
    }
  }

  const hasMismatch = manifestMissing || manifestDiffs.length > 0 || mismatchedTrials.length > 0;
  if (!hasMismatch) {
    return { manifest };
  }

  const summary: MixedProvenanceSummary = {
    allowedOverride: Boolean(options.allowMismatch),
    ...(manifestMissing ? { manifestMissing: true } : {}),
    manifestDiffs,
    mismatchedTrials,
  };

  if (!options.allowMismatch) {
    throw new ResumeProvenanceMismatchError(options.runDir, summary);
  }

  return { manifest, mixedProvenance: summary };
}

/**
 * Detect internal provenance heterogeneity across a list of trials (e.g. two trials stamped
 * with different models, runtimes, code fingerprints, or judge versions).
 */
export function detectInternalMixedProvenance(
  trials: ReadonlyArray<{ id: string; status?: "completed" | "error" } & TrialProvenanceStamp>,
  expected?: Partial<ExpectedProvenance>,
): MixedProvenanceSummary | undefined {
  const stampFields = [
    "modelId",
    "thinkingLevel",
    "runtime",
    "keepRecentTokens",
    "contextWindow",
    "codeFingerprint",
    "probeVersion",
    "judgeVersion",
  ] as const;

  const isFieldApplicable = (
    trial: { status?: "completed" | "error" },
    field: (typeof stampFields)[number],
  ): boolean => {
    // Errored trials have no judged observations and are excluded from all rates/rejudging,
    // so differing or absent `judgeVersion` on an errored trial must not flag mixed provenance.
    if (field === "judgeVersion" && trial.status !== undefined && trial.status !== "completed") {
      return false;
    }
    return true;
  };

  const referenceValues: Record<string, unknown> = {};
  for (const field of stampFields) {
    const exp = expected?.[field];
    if (exp !== undefined) {
      referenceValues[field] = field === "thinkingLevel" ? normalizeThinkingLevel(String(exp)) : exp;
    } else {
      const firstDefined = trials.find((t) => isFieldApplicable(t, field) && t[field] !== undefined)?.[field];
      if (firstDefined !== undefined) {
        referenceValues[field] =
          field === "thinkingLevel" ? normalizeThinkingLevel(String(firstDefined)) : firstDefined;
      }
    }
  }

  // Only flag internal conflicts when at least one trial carries a non-undefined value for a field
  // AND another trial carries a DIFFERENT non-undefined value (or a mix of stamped & unstamped trials).
  const fieldHasConflict = new Set<string>();
  for (const field of stampFields) {
    const distinct = new Set<string>();
    let hasDefined = false;
    let hasMissing = false;
    for (const trial of trials) {
      if (!isFieldApplicable(trial, field)) continue;
      const raw = trial[field];
      if (raw === undefined) {
        hasMissing = true;
      } else {
        hasDefined = true;
        const val = field === "thinkingLevel" ? normalizeThinkingLevel(String(raw)) : raw;
        distinct.add(JSON.stringify(val));
      }
    }
    if (distinct.size > 1 || (hasDefined && hasMissing)) {
      fieldHasConflict.add(field);
    } else if (hasDefined && expected?.[field] !== undefined) {
      const expVal =
        field === "thinkingLevel" ? normalizeThinkingLevel(String(expected[field])) : expected[field];
      if (!distinct.has(JSON.stringify(expVal))) {
        fieldHasConflict.add(field);
      }
    }
  }

  if (fieldHasConflict.size === 0) return undefined;

  const mismatchedTrials: TrialProvenanceDiff[] = [];
  for (const trial of trials) {
    const diffs: ProvenanceFieldDiff[] = [];
    for (const field of fieldHasConflict) {
      if (!isFieldApplicable(trial, field as (typeof stampFields)[number])) continue;
      const refVal = referenceValues[field];
      const raw = trial[field as keyof TrialProvenanceStamp];
      const actual =
        raw === undefined
          ? "<missing>"
          : field === "thinkingLevel"
            ? normalizeThinkingLevel(String(raw))
            : raw;
      if (actual !== refVal) {
        diffs.push({ field, expected: refVal, actual });
      }
    }
    if (diffs.length > 0) {
      mismatchedTrials.push({ trialId: trial.id, diffs });
    }
  }

  if (mismatchedTrials.length === 0) return undefined;
  return {
    allowedOverride: true,
    manifestDiffs: [],
    mismatchedTrials,
  };
}

export function renderMixedProvenanceWarning(mixed: MixedProvenanceSummary): string[] {
  const lines: string[] = [
    "> **WARNING: MIXED PROVENANCE** — This report combines trials produced under differing run metadata or code fingerprints (`--allow-mismatch` override or legacy unstamped trials). Paired arm comparisons may be confounded.",
    "",
  ];
  if (mixed.manifestMissing) {
    lines.push("- Manifest status: `manifest.json` was missing in the resumed run directory (legacy run).");
  }
  for (const diff of mixed.manifestDiffs) {
    lines.push(
      `- Manifest mismatch on \`${diff.field}\`: manifest=${JSON.stringify(diff.actual)}, current=${JSON.stringify(diff.expected)}`,
    );
  }
  if (mixed.mismatchedTrials.length > 0) {
    lines.push(`- Mismatched trials (${mixed.mismatchedTrials.length}):`);
    for (const trial of mixed.mismatchedTrials) {
      const desc = trial.diffs
        .map((d) => `${d.field}: trial=${JSON.stringify(d.actual)} vs current=${JSON.stringify(d.expected)}`)
        .join("; ");
      lines.push(`  - \`${trial.trialId}\`: ${desc}`);
    }
  }
  lines.push("");
  return lines;
}
