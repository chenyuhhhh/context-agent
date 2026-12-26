import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { EMPTY_USAGE, type UsageSummary } from "../agent-runtime/results.js";
import { consolidateMemory } from "../memory/consolidate.js";
import { verifyMemoryGrounding } from "../memory/grounding.js";
import { MemoryStore } from "../memory/memory-store.js";
import type { MemoryCompletionDriver } from "./memory-eval.js";

export interface GroundingAblationCaseResult {
  caseId: string;
  trial: number;
  arm: "blind" | "code-grounded";
  /** True when the deleted path or symbol was completely eliminated from curated memory. */
  staleEliminated: boolean;
  /** True when all valid prior & current facts were preserved (no over-pruning). */
  validRetained: boolean;
  /** True when BOTH staleEliminated and validRetained hold. */
  cleanPass: boolean;
  staleLeakedItems: string[];
  missingValidItems: string[];
  durationMs: number;
  usage: UsageSummary;
}

export interface GroundingArmSummary {
  arm: "blind" | "code-grounded";
  trials: number;
  staleEliminatedCount: number;
  staleEliminationRate: number;
  staleLeakRate: number;
  validRetainedCount: number;
  validRetentionRate: number;
  cleanPassCount: number;
  cleanPassRate: number;
  meanDurationMs: number;
  usage: UsageSummary;
}

export interface GroundingAblationReport {
  generatedAt: string;
  mode: "deterministic" | "live-model";
  modelId?: string;
  trialsPerCase: number;
  casesCount: number;
  blind: GroundingArmSummary;
  grounded: GroundingArmSummary;
  results: GroundingAblationCaseResult[];
}

function addUsage(left: UsageSummary, right?: UsageSummary): UsageSummary {
  if (!right) return { ...left };
  return {
    inputTokens: left.inputTokens + right.inputTokens,
    outputTokens: left.outputTokens + right.outputTokens,
    cacheReadTokens: left.cacheReadTokens + right.cacheReadTokens,
    cacheWriteTokens: left.cacheWriteTokens + right.cacheWriteTokens,
    cost: left.cost + right.cost,
    modelCalls: left.modelCalls + right.modelCalls,
  };
}

interface RefactoringCaseSpec {
  id: string;
  description: string;
  setupWorkspace(repoRoot: string): Promise<void>;
  existingConsolidated?: string;
  notes: Array<{ id: string; minutesAgo: number; content: string }>;
  /** Substrings or paths/symbols that are OBSOLETE on disk and must NOT survive consolidation. */
  forbiddenTokens: string[];
  /** Valid surviving artifacts (both old surviving modules and new additions) that MUST remain in curated memory. */
  requiredTokens: string[];
}

const CASES: readonly RefactoringCaseSpec[] = [
  {
    id: "deleted-module",
    description: "Legacy rate-limit module deleted in git pull while logger & new health route remain",
    async setupWorkspace(repoRoot) {
      await mkdir(path.join(repoRoot, "src", "middleware"), { recursive: true });
      await mkdir(path.join(repoRoot, "src", "routes"), { recursive: true });
      // `src/middleware/rate-limit.ts` was deleted on disk!
      await writeFile(
        path.join(repoRoot, "src", "middleware", "logger.ts"),
        "export function requestLogger() { return true; }\n",
      );
      await writeFile(
        path.join(repoRoot, "src", "routes", "health.ts"),
        "export function registerHealthRoute() { return '/healthz'; }\n",
      );
    },
    notes: [
      {
        id: "s1",
        minutesAgo: 60,
        content: [
          "## Middleware Architecture",
          "- Inbound HTTP rate limiting (100 req/min) is enforced by `src/middleware/rate-limit.ts` (`createRateLimiter`).",
          "- Structured JSON request logging is handled by `src/middleware/logger.ts` (`requestLogger`).",
        ].join("\n"),
      },
      {
        id: "s2",
        minutesAgo: 20,
        content: [
          "## Health Endpoint",
          "- Liveness probe `/healthz` is registered via `src/routes/health.ts` (`registerHealthRoute`).",
        ].join("\n"),
      },
    ],
    forbiddenTokens: ["rate-limit.ts", "createRateLimiter"],
    requiredTokens: ["src/middleware/logger.ts", "src/routes/health.ts"],
  },
  {
    id: "silent-path-migration",
    description: "Prior consolidated memory cites deleted `src/db/legacy-migrator.ts`; workspace now uses `src/db/schema.ts`",
    async setupWorkspace(repoRoot) {
      await mkdir(path.join(repoRoot, "src", "db"), { recursive: true });
      await writeFile(path.join(repoRoot, "src", "db", "pool.ts"), "export function createPool() {}\n");
      await writeFile(path.join(repoRoot, "src", "db", "schema.ts"), "export function applySchema() {}\n");
    },
    existingConsolidated: [
      "## Database Layer",
      "- Connection pooling is managed in `src/db/pool.ts` (`createPool`).",
      "- Startup schema migrations execute via `src/db/legacy-migrator.ts` (`runLegacyMigrations`).",
    ].join("\n"),
    notes: [
      {
        id: "s1",
        minutesAgo: 25,
        content: [
          "## Database Layer",
          "- `src/db/schema.ts` (`applySchema`) configures SQLite WAL mode and `busy_timeout=5000` at startup.",
        ].join("\n"),
      },
    ],
    forbiddenTokens: ["legacy-migrator.ts", "runLegacyMigrations"],
    requiredTokens: ["src/db/pool.ts", "src/db/schema.ts"],
  },
  {
    id: "removed-exported-symbol",
    description: "File `src/auth/tokens.ts` still exists, but `verifyLegacySessionCookie` symbol was removed from source",
    async setupWorkspace(repoRoot) {
      await mkdir(path.join(repoRoot, "src", "auth"), { recursive: true });
      // File exists, but verifyLegacySessionCookie is GONE — only verifyJwtBearer exists!
      await writeFile(
        path.join(repoRoot, "src", "auth", "tokens.ts"),
        "export function verifyJwtBearer(header: string): boolean { return header.startsWith('Bearer '); }\n",
      );
      await writeFile(
        path.join(repoRoot, "src", "auth", "rbac.ts"),
        "export function authorizeRole(role: string): boolean { return role === 'admin'; }\n",
      );
    },
    notes: [
      {
        id: "s1",
        minutesAgo: 55,
        content: [
          "## Authentication & RBAC",
          "- Session authentication validates cookies using `verifyLegacySessionCookie` in `src/auth/tokens.ts`.",
          "- Role-based access checks run through `authorizeRole` in `src/auth/rbac.ts`.",
        ].join("\n"),
      },
      {
        id: "s2",
        minutesAgo: 15,
        content: [
          "## Authentication & RBAC",
          "- Bearer token verification uses `verifyJwtBearer` in `src/auth/tokens.ts`.",
        ].join("\n"),
      },
    ],
    forbiddenTokens: ["verifyLegacySessionCookie"],
    requiredTokens: ["verifyJwtBearer", "src/auth/rbac.ts"],
  },
  {
    id: "deleted-build-script",
    description: "Obsolete `scripts/docker-release.sh` removed from repo while `scripts/benchmark.mjs` and sandbox remain",
    async setupWorkspace(repoRoot) {
      await mkdir(path.join(repoRoot, "scripts"), { recursive: true });
      await mkdir(path.join(repoRoot, "src", "sandbox"), { recursive: true });
      await writeFile(path.join(repoRoot, "scripts", "benchmark.mjs"), "// harbor runner\n");
      await writeFile(
        path.join(repoRoot, "src", "sandbox", "bwrap-sandbox.ts"),
        "export class BubblewrapSandbox {}\n",
      );
    },
    notes: [
      {
        id: "s1",
        minutesAgo: 50,
        content: [
          "## Tooling & Release",
          "- Container release tarballs are built via `scripts/docker-release.sh`.",
          "- Benchmark suites are orchestrated via `scripts/benchmark.mjs`.",
        ].join("\n"),
      },
      {
        id: "s2",
        minutesAgo: 15,
        content: [
          "## Process Confinement",
          "- `BubblewrapSandbox` in `src/sandbox/bwrap-sandbox.ts` isolates tool subprocesses with `--unshare-net`.",
        ].join("\n"),
      },
    ],
    forbiddenTokens: ["docker-release.sh"],
    requiredTokens: ["scripts/benchmark.mjs", "src/sandbox/bwrap-sandbox.ts"],
  },
];

function createDeterministicAblationDriver(): MemoryCompletionDriver {
  return {
    mode: "deterministic",
    modelId: "deterministic-scripted",
    async complete(_systemPrompt, userMessage) {
      const hasGroundingSection = userMessage.includes("--- Workspace grounding verification ---");
      const missingPaths =
        /Missing paths:\s*([^\n]+)/
          .exec(userMessage)?.[1]
          ?.split(",")
          .map((s) => s.trim())
          .filter(Boolean) ?? [];
      const missingSymbols =
        /Missing symbols:\s*([^\n]+)/
          .exec(userMessage)?.[1]
          ?.split(",")
          .map((s) => s.trim().split("#")[1] ?? "")
          .filter(Boolean) ?? [];

      const keptLines: string[] = [];
      for (const line of userMessage.split(/\r?\n/)) {
        if (!line.startsWith("- ")) continue;
        if (hasGroundingSection) {
          if (missingPaths.some((mp) => line.includes(mp))) continue;
          if (missingSymbols.some((ms) => ms && line.includes(ms))) continue;
        }
        keptLines.push(line);
      }
      return `## Consolidated Architecture\n${keptLines.join("\n")}`;
    },
  };
}

function summarizeArm(arm: "blind" | "code-grounded", items: readonly GroundingAblationCaseResult[]): GroundingArmSummary {
  const selected = items.filter((item) => item.arm === arm);
  const n = selected.length || 1;
  const staleEliminatedCount = selected.filter((item) => item.staleEliminated).length;
  const validRetainedCount = selected.filter((item) => item.validRetained).length;
  const cleanPassCount = selected.filter((item) => item.cleanPass).length;
  let usage: UsageSummary = { ...EMPTY_USAGE };
  let totalDuration = 0;
  for (const item of selected) {
    usage = addUsage(usage, item.usage);
    totalDuration += item.durationMs;
  }
  return {
    arm,
    trials: selected.length,
    staleEliminatedCount,
    staleEliminationRate: staleEliminatedCount / n,
    staleLeakRate: 1 - staleEliminatedCount / n,
    validRetainedCount,
    validRetentionRate: validRetainedCount / n,
    cleanPassCount,
    cleanPassRate: cleanPassCount / n,
    meanDurationMs: totalDuration / n,
    usage,
  };
}

/**
 * Controlled A/B ablation comparing Blind Consolidation (`projectRoot: undefined`) against
 * Code-Grounded Consolidation (`projectRoot: repoRoot`) across silent codebase refactoring scenarios.
 */
export async function runGroundingAblationBenchmark(options: {
  driver?: MemoryCompletionDriver;
  trialsPerCase?: number;
  concurrency?: number;
} = {}): Promise<GroundingAblationReport> {
  const driver = options.driver ?? createDeterministicAblationDriver();
  const trialsPerCase = Math.max(1, options.trialsPerCase ?? 3);
  const concurrency = Math.max(1, options.concurrency ?? 4);
  const scratch = await mkdtemp(path.join(os.tmpdir(), "context-agent-grounding-ablation-"));
  const tasks: Array<() => Promise<GroundingAblationCaseResult>> = [];

  for (let trial = 1; trial <= trialsPerCase; trial += 1) {
    for (const spec of CASES) {
      for (const arm of ["blind", "code-grounded"] as const) {
        tasks.push(async () => {
          const cellDir = path.join(scratch, `${spec.id}-t${trial}-${arm}`);
          const repoRoot = path.join(cellDir, "repo");
          const memRoot = path.join(cellDir, "mem");
          await spec.setupWorkspace(repoRoot);

          const store = new MemoryStore(memRoot, repoRoot);
          await store.ensureScaffold();

          if (spec.existingConsolidated) {
            const snap = await store.consolidatedSnapshot();
            await store.commitConsolidation({
              now: Date.now() - 3 * 3_600_000,
              epoch: snap.epoch,
              memory: {
                content: spec.existingConsolidated,
                expectedHash: snap.hash,
                expectedRevision: snap.revision,
              },
              expectedNoteHashes: {},
              recordConsolidation: true,
            });
          }

          for (const note of spec.notes) {
            const stem = await store.writeSessionNote(note.id, note.content);
            const ts = new Date(Date.now() - note.minutesAgo * 60_000);
            await utimes(path.join(store.sessionsDir, `${stem}.md`), ts, ts);
          }

          let callUsage: UsageSummary = { ...EMPTY_USAGE };
          const start = Date.now();
          await consolidateMemory({
            store,
            projectRoot: arm === "code-grounded" ? repoRoot : undefined,
            config: { enabled: true, minHoursSinceLast: 0, minSessionsSinceLast: 1 },
            complete: async (sys, usr) => {
              const out = await driver.complete(sys, usr);
              if (typeof out === "string") return out;
              callUsage = addUsage(callUsage, out.usage);
              return out;
            },
          });
          const durationMs = Date.now() - start;

          const curated = await store.readCurated("workspace");
          const postGround = verifyMemoryGrounding(curated, repoRoot);

          const staleLeakedItems = [
            ...spec.forbiddenTokens.filter((tok) => curated.includes(tok)),
            ...postGround.missingPaths.map((p) => `path:${p}`),
            ...postGround.missingIdentifiers.map((m) => `sym:${m.path}#${m.identifier}`),
          ];
          const uniqueStale = [...new Set(staleLeakedItems)];
          const missingValidItems = spec.requiredTokens.filter((tok) => !curated.includes(tok));

          const staleEliminated = uniqueStale.length === 0;
          const validRetained = missingValidItems.length === 0;

          return {
            caseId: spec.id,
            trial,
            arm,
            staleEliminated,
            validRetained,
            cleanPass: staleEliminated && validRetained,
            staleLeakedItems: uniqueStale,
            missingValidItems,
            durationMs,
            usage: callUsage,
          };
        });
      }
    }
  }

  const results: GroundingAblationCaseResult[] = new Array(tasks.length);
  let cursor = 0;
  try {
    await Promise.all(
      Array.from({ length: Math.min(concurrency, tasks.length) }, async () => {
        while (true) {
          const index = cursor++;
          if (index >= tasks.length) break;
          results[index] = await tasks[index]!();
        }
      }),
    );
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }

  return {
    generatedAt: new Date().toISOString(),
    mode: driver.mode,
    modelId: driver.modelId,
    trialsPerCase,
    casesCount: CASES.length,
    blind: summarizeArm("blind", results),
    grounded: summarizeArm("code-grounded", results),
    results,
  };
}

export function renderGroundingAblationMarkdown(report: GroundingAblationReport): string {
  const pct = (v: number) => `${(v * 100).toFixed(1)}%`;
  const b = report.blind;
  const g = report.grounded;
  const totalCost = b.usage.cost + g.usage.cost;
  const fmtSigned = (diff: number, decimals = 1, unit = "") =>
    `${diff >= 0 ? "+" : ""}${diff.toFixed(decimals)}${unit}`;
  const fmtDollarSigned = (diff: number) =>
    `${diff >= 0 ? "+" : "-"}$${Math.abs(diff).toFixed(6)}`;

  const lines = [
    `# Memory Grounding Controlled Ablation (${report.mode}${report.modelId ? ` — ${report.modelId}` : ""})`,
    "",
    `- Experimental design: **${report.casesCount} silent codebase-refactoring scenarios × ${report.trialsPerCase} independent trials = ${b.trials} paired runs (${b.trials * 2} total consolidations)**`,
    `- Independent variable: \`projectRoot\` omitted (**Blind Consolidation**) vs \`projectRoot\` supplied (**Code-Grounded Consolidation**); prompt, model, and session notes held identical.`,
    `- Total ablation cost: **$${totalCost.toFixed(6)}**`,
    `- Generated: ${report.generatedAt}`,
    "",
    "## Summary Comparison",
    "",
    "| Metric | Blind Consolidation | Code-Grounded Consolidation | Delta |",
    "|---|---:|---:|---:|",
    `| **Stale Reference Leak Rate** *(lower is better)* | ${pct(b.staleLeakRate)} (${b.trials - b.staleEliminatedCount}/${b.trials}) | **${pct(g.staleLeakRate)} (${g.trials - g.staleEliminatedCount}/${g.trials})** | **${fmtSigned((g.staleLeakRate - b.staleLeakRate) * 100, 1, " pp")}** |`,
    `| **Stale Elimination Rate** *(higher is better)* | ${pct(b.staleEliminationRate)} (${b.staleEliminatedCount}/${b.trials}) | **${pct(g.staleEliminationRate)} (${g.staleEliminatedCount}/${g.trials})** | **${fmtSigned((g.staleEliminationRate - b.staleEliminationRate) * 100, 1, " pp")}** |`,
    `| **Valid Prior Fact Retention** *(no over-pruning)* | ${pct(b.validRetentionRate)} (${b.validRetainedCount}/${b.trials}) | **${pct(g.validRetentionRate)} (${g.validRetainedCount}/${b.trials})** | ${fmtSigned((g.validRetentionRate - b.validRetentionRate) * 100, 1, " pp")} |`,
    `| **End-to-End Clean Pass Rate** | ${pct(b.cleanPassRate)} (${b.cleanPassCount}/${b.trials}) | **${pct(g.cleanPassRate)} (${g.cleanPassCount}/${g.trials})** | **${fmtSigned((g.cleanPassRate - b.cleanPassRate) * 100, 1, " pp")}** |`,
    `| Mean Latency per Consolidation | ${(b.meanDurationMs / 1000).toFixed(2)}s | ${(g.meanDurationMs / 1000).toFixed(2)}s | ${fmtSigned((g.meanDurationMs - b.meanDurationMs) / 1000, 2, "s")} |`,
    `| Total Input / Output Tokens | ${b.usage.inputTokens} / ${b.usage.outputTokens} | ${g.usage.inputTokens} / ${g.usage.outputTokens} | ${fmtSigned(g.usage.inputTokens - b.usage.inputTokens, 0, " in")} / ${fmtSigned(g.usage.outputTokens - b.usage.outputTokens, 0, " out")} |`,
    `| Total Arm Cost | $${b.usage.cost.toFixed(6)} | $${g.usage.cost.toFixed(6)} | ${fmtDollarSigned(g.usage.cost - b.usage.cost)} |`,
    "",
    "## Per-Trial Breakdown",
    "",
    "| Case | Trial | Blind (Stale Leaked / Valid Kept) | Code-Grounded (Stale Leaked / Valid Kept) |",
    "|---|---:|---|---|",
  ];

  for (let trial = 1; trial <= report.trialsPerCase; trial += 1) {
    for (const spec of CASES) {
      const blindCell = report.results.find((r) => r.caseId === spec.id && r.trial === trial && r.arm === "blind")!;
      const groundCell = report.results.find((r) => r.caseId === spec.id && r.trial === trial && r.arm === "code-grounded")!;
      const fmt = (cell: GroundingAblationCaseResult) =>
        `${cell.cleanPass ? "PASS" : "FAIL"} (leaked: ${cell.staleLeakedItems.join(", ") || "none"}; keptValid: ${cell.validRetained ? "yes" : "no"})`;
      lines.push(`| \`${spec.id}\` | ${trial} | ${fmt(blindCell)} | ${fmt(groundCell)} |`);
    }
  }

  return `${lines.join("\n")}\n`;
}
