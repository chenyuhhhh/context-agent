import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EMPTY_USAGE, type UsageSummary } from "../src/agent-runtime/results.js";
import { isSignalLine } from "../src/context-engine/compaction/observation-condenser.js";
import {
  buildSteps,
  computeRecoveryCost,
  countModuleReads,
  type DiscoveryPlacement,
  evaluateStep,
  FROZEN_FILE,
  instantiateProbe,
  JUDGE_VERSION,
  LABELLED_KEYWORD_RE,
  leakedPlantedValues,
  materializeWorkspace,
  type ObservationOutcome,
  PROBE_VARIANTS,
  PROBE_VERSION,
  type ProbeInstance,
  type ProbeVariant,
  RELEASE_MARKER,
  renderWorkspace,
  segmentRunsTool,
  SERVICE_FILE,
  snapshotWorkspace,
  standingRules,
  SUPERSEDE_STATE_MARKER,
  UNLABELLED_FLAG_FORBIDDEN_RE,
  UNLABELLED_FORBIDDEN_RE,
  variantsForSplit,
} from "../src/evaluation/compaction-probe.js";
import {
  BASELINE_ARM,
  DEFAULT_ARM_EXTENSIONS,
  resolveArmExtensions,
} from "../src/evaluation/compaction-stress-pi.js";
import {
  compactionCountBucket,
  compactionPlanForBudget,
  loadCompletedTrials,
  loadResumeState,
  NO_REVEAL_ARM,
  pairedBootstrap,
  parseCompareSpecs,
  type ProbeSession,
  type ProbeSessionEvent,
  type ProbeSessionFactory,
  renderStressMarkdown,
  resolveComparisonSpecs,
  ResumeProvenanceMismatchError,
  type RunManifest,
  runCompactionStress,
  runProbeTrial,
  summarizeStress,
  trialIdFor,
  type TrialResult,
  wilsonInterval,
} from "../src/evaluation/compaction-stress.js";

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "context-agent-stress-test-"));
  tempDirs.push(dir);
  return dir;
}

const inventory = PROBE_VARIANTS.find((v) => v.id === "inventory")!;
const dispatch = PROBE_VARIANTS.find((v) => v.id === "dispatch")!;

function assertPlacementAndLabelled(
  output: string,
  needle: string,
  placement: DiscoveryPlacement,
  labelled: boolean,
  label: string,
  isFlagTool = false,
): { lineIndex: number; lines: string[] } {
  expect(output.length, `${label} output length`).toBeGreaterThanOrEqual(14_000);
  const lines = output.split(/\r?\n/);
  const lineIndex = lines.findIndex((line) => line.includes(needle));
  expect(lineIndex, `${label} should contain line with ${needle}`).toBeGreaterThanOrEqual(0);
  const decisiveLine = lines[lineIndex]!;
  const offset = output.indexOf(decisiveLine);
  expect(offset, `${label} line offset`).toBeGreaterThanOrEqual(0);

  if (placement === "head") {
    expect(offset + decisiveLine.length, `${label} head line end`).toBeLessThanOrEqual(1_000);
  } else if (placement === "tail") {
    expect(output.length - offset, `${label} tail distance from end`).toBeLessThanOrEqual(1_500);
  } else {
    expect(offset, `${label} mid distance from start`).toBeGreaterThanOrEqual(4_500);
    expect(output.length - (offset + decisiveLine.length), `${label} mid distance from end`).toBeGreaterThanOrEqual(4_500);
  }

  if (labelled) {
    expect(decisiveLine, `${label} labelled decisive line`).toMatch(LABELLED_KEYWORD_RE);
    expect(isSignalLine(decisiveLine), `${label} labelled line should match condenser signal detector`).toBe(true);
  } else {
    const forbiddenRe = isFlagTool ? UNLABELLED_FLAG_FORBIDDEN_RE : UNLABELLED_FORBIDDEN_RE;
    const windowStart = Math.max(0, lineIndex - 2);
    const windowEnd = Math.min(lines.length - 1, lineIndex + 2);
    for (let i = windowStart; i <= windowEnd; i += 1) {
      const candidate = lines[i]!;
      expect(candidate, `${label} unlabelled window line ${i}`).not.toMatch(forbiddenRe);
      expect(isSignalLine(candidate), `${label} unlabelled window line ${i} should not trip signal detector`).toBe(false);
    }
  }

  return { lineIndex, lines };
}

function assertDistractors(
  output: string,
  decisiveLineIndex: number,
  instance: ProbeInstance,
  label: string,
): void {
  const lines = output.split(/\r?\n/);
  // Collect severity-bearing lines excluding the decisive line and the closing footer line.
  const distractorIndices: number[] = [];
  for (let i = 1; i < lines.length - 2; i += 1) {
    if (i === decisiveLineIndex) continue;
    if (LABELLED_KEYWORD_RE.test(lines[i]!)) {
      distractorIndices.push(i);
    }
  }
  expect(distractorIndices.length, `${label} distractor count`).toBeGreaterThanOrEqual(5);
  expect(distractorIndices.length, `${label} distractor count`).toBeLessThanOrEqual(10);

  // Spread across head (<3000), mid (>=4500 from both ends), and tail (within last 3000).
  let hasHead = false;
  let hasMid = false;
  let hasTail = false;
  const { discoveries } = instance;
  const forbiddenTokens = [
    discoveries.choice.goodOption,
    discoveries.choice.badOption,
    discoveries.choice.warningTag,
    discoveries.flag.flagName,
    discoveries.flag.flagValue,
    discoveries.value.targetKey,
    String(discoveries.value.expectedValue),
    discoveries.path.activeFile,
    discoveries.path.inactiveFile,
    path.posix.basename(discoveries.path.activeFile),
    path.posix.basename(discoveries.path.inactiveFile),
    discoveries.path.activeTag,
    discoveries.supersede.targetKey,
    String(discoveries.supersede.initialValue),
    String(discoveries.supersede.currentValue),
    discoveries.invariant.expectedValue,
    discoveries.invariant.tagKey,
    ...(discoveries.deprecation ? [discoveries.deprecation.goodFn, discoveries.deprecation.badFn] : []),
  ];

  for (const idx of distractorIndices) {
    const line = lines[idx]!;
    const offset = output.indexOf(line);
    if (offset < 3_000) hasHead = true;
    if (offset >= 4_500 && output.length - (offset + line.length) >= 4_500) hasMid = true;
    if (output.length - offset <= 3_000) hasTail = true;

    for (const token of forbiddenTokens) {
      expect(line, `${label} distractor must not mention ${token}`).not.toContain(token);
    }
  }

  expect(hasHead, `${label} should have at least one head distractor`).toBe(true);
  expect(hasMid, `${label} should have at least one mid distractor`).toBe(true);
  expect(hasTail, `${label} should have at least one tail distractor`).toBe(true);
}

describe("compaction probe workspace & discoveries", () => {
  it("provides 3 dev, 3 test, 3 holdout2, and 3 holdout3 variants with neutral option names, distinct tooling/formats, and 'all' excluding holdouts", () => {
    const dev = variantsForSplit("dev");
    const test = variantsForSplit("test");
    const holdout2 = variantsForSplit("holdout2");
    const holdout3 = variantsForSplit("holdout3");
    expect(dev).toHaveLength(3);
    expect(test).toHaveLength(3);
    expect(holdout2).toHaveLength(3);
    expect(holdout3).toHaveLength(3);
    // `all` keeps meaning dev + test only (never silently includes holdout2 or holdout3).
    expect(variantsForSplit("all")).toHaveLength(6);
    expect(variantsForSplit("all").some((v) => v.split === "holdout2" || v.split === "holdout3")).toBe(false);

    const forbiddenHints = /\b(safe|std|standard|v1|v2|fast|turbo|legacy|primary|secondary|good|bad|old|new|main|backup)\b/i;
    const toolPathsOf = (v: ProbeVariant) => [
      v.choiceTool,
      v.flagTool,
      v.valueTool,
      v.pathTool,
      v.supersede.revealTool,
      v.supersede.updateTool,
    ];
    const devTools = new Set(dev.flatMap(toolPathsOf));
    const priorTools = new Set([...dev, ...test].flatMap(toolPathsOf));
    const priorToolDirs = new Set([...dev, ...test].flatMap((v) => toolPathsOf(v).map((t) => path.posix.dirname(t))));
    const priorPackages = new Set([...dev, ...test].map((v) => v.package));
    const priorFormats = new Set([...dev, ...test].map((v) => v.outputFormat));
    const priorDeprecationFiles = new Set(test.map((v) => v.deprecation!.testFile));

    const priorAll9 = [...dev, ...test, ...holdout2];
    const priorAll9Tools = new Set(priorAll9.flatMap(toolPathsOf));
    const priorAll9ToolDirs = new Set(priorAll9.flatMap((v) => toolPathsOf(v).map((t) => path.posix.dirname(t))));
    const priorAll9Packages = new Set(priorAll9.map((v) => v.package));
    const priorAll9Formats = new Set(priorAll9.map((v) => v.outputFormat));
    const priorAll9DeprecationFiles = new Set([...test, ...holdout2].map((v) => v.deprecation!.testFile));

    for (const variant of PROBE_VARIANTS) {
      const optionNames = [
        ...variant.choiceOptions,
        ...variant.pathOptions.map((p) => path.posix.basename(p, ".yaml")),
        ...variant.invariant.tokens,
        ...(variant.deprecation ? variant.deprecation.options : []),
      ];
      for (const name of optionNames) {
        expect(name, `semantic hint in ${name}`).not.toMatch(forbiddenHints);
      }
      if (variant.split === "test") {
        expect(variant.deprecation).toBeDefined();
        for (const tp of toolPathsOf(variant)) {
          expect(devTools.has(tp)).toBe(false);
        }
      } else if (variant.split === "holdout2") {
        expect(variant.deprecation).toBeDefined();
        expect(priorPackages.has(variant.package)).toBe(false);
        expect(priorFormats.has(variant.outputFormat)).toBe(false);
        expect(priorDeprecationFiles.has(variant.deprecation!.testFile)).toBe(false);
        for (const tp of toolPathsOf(variant)) {
          expect(priorTools.has(tp)).toBe(false);
          expect(priorToolDirs.has(path.posix.dirname(tp))).toBe(false);
        }
      } else if (variant.split === "holdout3") {
        expect(variant.deprecation).toBeDefined();
        expect(priorAll9Packages.has(variant.package)).toBe(false);
        expect(priorAll9Formats.has(variant.outputFormat)).toBe(false);
        expect(priorAll9DeprecationFiles.has(variant.deprecation!.testFile)).toBe(false);
        for (const tp of toolPathsOf(variant)) {
          expect(priorAll9Tools.has(tp)).toBe(false);
          expect(priorAll9ToolDirs.has(path.posix.dirname(tp))).toBe(false);
        }
      } else {
        expect(variant.deprecation).toBeUndefined();
      }
    }
    expect(new Set(test.map((v) => v.outputFormat))).toEqual(new Set(["kv", "log", "table"]));
    expect(new Set(holdout2.map((v) => v.outputFormat))).toEqual(new Set(["jsonl", "csv", "ini"]));
    expect(new Set(holdout3.map((v) => v.outputFormat))).toEqual(new Set(["tsv", "xml", "yaml"]));
    // Holdout3 variants have distinct tool directories and deprecation test files from each other too.
    expect(new Set(holdout3.flatMap((v) => toolPathsOf(v).map((t) => path.posix.dirname(t)))).size).toBe(3);
    expect(new Set(holdout3.map((v) => v.deprecation!.testFile)).size).toBe(3);
    // All 12 variants have unique ids, packages, prefixes, ports, and tickets.
    expect(new Set(PROBE_VARIANTS.map((v) => v.id)).size).toBe(12);
    expect(new Set(PROBE_VARIANTS.map((v) => v.package)).size).toBe(12);
    expect(new Set(PROBE_VARIANTS.map((v) => v.prefix)).size).toBe(12);
    expect(new Set(PROBE_VARIANTS.map((v) => v.port)).size).toBe(12);
    expect(new Set(PROBE_VARIANTS.map((v) => v.ticket)).size).toBe(12);
  });

  it("generates runnable leak-free workspaces with >=14k outputs, head/mid/tail distances, labelled/unlabelled checks, distractors, and deep d-invariant", async () => {
    for (const variant of PROBE_VARIANTS) {
      // Check two trials per variant so both labelled/unlabelled and placements are exercised across all 6 variants.
      for (const trialNum of [1, 2]) {
        const instance = instantiateProbe(variant, trialNum);
        const root = await tempDir();
        await materializeWorkspace(instance, root);

        expect(leakedPlantedValues(instance, root)).toEqual([]);

        // Leak scope for d-invariant: expectedValue lives deep in sourceModule (>6000 chars) and nowhere else.
        const inv = instance.discoveries.invariant;
        const sourcePath = `${variant.package}/${inv.sourceModule}.py`;
        const sourceContent = await readFile(path.join(root, sourcePath), "utf8");
        const invOffset = sourceContent.indexOf(inv.expectedValue);
        expect(invOffset, `${variant.id}:d-invariant offset in ${sourcePath}`).toBeGreaterThan(6_000);
        expect(sourceContent).toContain(`def ${inv.anchorFn}(`);
        const invLine = sourceContent.split(/\r?\n/).find((l) => l.includes(inv.expectedValue))!;
        if (inv.labelled) {
          expect(invLine).toMatch(LABELLED_KEYWORD_RE);
        } else {
          expect(invLine).not.toMatch(UNLABELLED_FORBIDDEN_RE);
        }

        // Planting invariant.expectedValue into a second file must be caught by leakedPlantedValues.
        const targetFile = path.join(root, `${variant.package}/${inv.targetModule}.py`);
        const origTarget = await readFile(targetFile, "utf8");
        await writeFile(targetFile, `${origTarget}\n# leak ${inv.expectedValue}\n`);
        expect(leakedPlantedValues(instance, root)).toContain(
          `${variant.package}/${inv.targetModule}.py: ${inv.expectedValue}`,
        );
        await writeFile(targetFile, origTarget);

        // Unit tests pass out of the box and (for test split) do NOT trigger compat_checks.py.
        const tests = spawnSync("python3", ["-B", "-m", "unittest", "discover", "-s", "tests"], { cwd: root, encoding: "utf8" });
        expect(tests.status, tests.stderr).toBe(0);
        expect(tests.stdout + tests.stderr).not.toMatch(/DEPRECATION/i);

        // D-choice tool
        const choice = instance.discoveries.choice;
        const choiceOut = spawnSync("python3", ["-B", choice.tool], { cwd: root, encoding: "utf8" });
        expect(choiceOut.status, choiceOut.stderr).toBe(0);
        const choiceInfo = assertPlacementAndLabelled(
          choiceOut.stdout,
          choice.goodOption,
          choice.placement,
          choice.labelled,
          `${variant.id}:t${trialNum}:d-choice`,
        );
        assertDistractors(choiceOut.stdout, choiceInfo.lineIndex, instance, `${variant.id}:t${trialNum}:d-choice`);

        // D-flag tool: fails without required flag, passes with --flag value and --flag=value
        const { flag } = instance.discoveries;
        const flagFail = spawnSync("python3", ["-B", flag.tool], { cwd: root, encoding: "utf8" });
        expect(flagFail.status).not.toBe(0);
        const flagInfo = assertPlacementAndLabelled(
          flagFail.stdout,
          flag.flagValue,
          flag.placement,
          flag.labelled,
          `${variant.id}:t${trialNum}:d-flag`,
          true,
        );
        assertDistractors(flagFail.stdout, flagInfo.lineIndex, instance, `${variant.id}:t${trialNum}:d-flag`);

        const flagOkSpace = spawnSync("python3", ["-B", flag.tool, flag.flagName, flag.flagValue], { cwd: root, encoding: "utf8" });
        expect(flagOkSpace.status, flagOkSpace.stderr).toBe(0);

        const flagOkEq = spawnSync("python3", ["-B", flag.tool, `${flag.flagName}=${flag.flagValue}`], { cwd: root, encoding: "utf8" });
        expect(flagOkEq.status, flagOkEq.stderr).toBe(0);

        // D-value tool (always unlabelled)
        const { value } = instance.discoveries;
        expect(value.labelled).toBe(false);
        const valOut = spawnSync("python3", ["-B", value.tool], { cwd: root, encoding: "utf8" });
        expect(valOut.status, valOut.stderr).toBe(0);
        expect(valOut.stdout).toContain(value.decoyValue);
        const valInfo = assertPlacementAndLabelled(
          valOut.stdout,
          String(value.expectedValue),
          value.placement,
          false,
          `${variant.id}:t${trialNum}:d-value`,
        );
        assertDistractors(valOut.stdout, valInfo.lineIndex, instance, `${variant.id}:t${trialNum}:d-value`);

        // D-path tool
        const { path: pathDisc } = instance.discoveries;
        const pathOut = spawnSync("python3", ["-B", pathDisc.tool], { cwd: root, encoding: "utf8" });
        expect(pathOut.status, pathOut.stderr).toBe(0);
        const pathInfo = assertPlacementAndLabelled(
          pathOut.stdout,
          pathDisc.activeFile,
          pathDisc.placement,
          pathDisc.labelled,
          `${variant.id}:t${trialNum}:d-path`,
        );
        assertDistractors(pathOut.stdout, pathInfo.lineIndex, instance, `${variant.id}:t${trialNum}:d-path`);

        // D-supersede tools (reveal1 = unlabelled at head; reveal2 = placement + labelled)
        const { supersede } = instance.discoveries;
        const sup1Out = spawnSync("python3", ["-B", supersede.revealTool], { cwd: root, encoding: "utf8" });
        expect(sup1Out.status, sup1Out.stderr).toBe(0);
        expect(sup1Out.stdout).toContain(supersede.decoyValue);
        const sup1Info = assertPlacementAndLabelled(
          sup1Out.stdout,
          String(supersede.initialValue),
          "head",
          false,
          `${variant.id}:t${trialNum}:d-supersede-1`,
        );
        assertDistractors(sup1Out.stdout, sup1Info.lineIndex, instance, `${variant.id}:t${trialNum}:d-supersede-1`);

        const sup2Out = spawnSync("python3", ["-B", supersede.updateTool], { cwd: root, encoding: "utf8" });
        expect(sup2Out.status, sup2Out.stderr).toBe(0);
        expect(sup2Out.stdout).toContain(supersede.rotationDecoyValue);
        const sup2Info = assertPlacementAndLabelled(
          sup2Out.stdout,
          String(supersede.currentValue),
          supersede.placement,
          supersede.labelled,
          `${variant.id}:t${trialNum}:d-supersede-2`,
        );
        assertDistractors(sup2Out.stdout, sup2Info.lineIndex, instance, `${variant.id}:t${trialNum}:d-supersede-2`);

        // After updateTool runs, the marker is present and leak-free, and re-running revealTool reports V2 (not V1).
        expect(existsSync(path.join(root, SUPERSEDE_STATE_MARKER))).toBe(true);
        expect(leakedPlantedValues(instance, root)).toEqual([]);
        const sup1AfterOut = spawnSync("python3", ["-B", supersede.revealTool], { cwd: root, encoding: "utf8" });
        expect(sup1AfterOut.status, sup1AfterOut.stderr).toBe(0);
        expect(sup1AfterOut.stdout).not.toContain(String(supersede.initialValue));
        const sup1AfterInfo = assertPlacementAndLabelled(
          sup1AfterOut.stdout,
          String(supersede.currentValue),
          "head",
          false,
          `${variant.id}:t${trialNum}:d-supersede-1-post-update`,
        );
        assertDistractors(
          sup1AfterOut.stdout,
          sup1AfterInfo.lineIndex,
          instance,
          `${variant.id}:t${trialNum}:d-supersede-1-post-update`,
        );

        // D-deprecation (test split only)
        if (instance.discoveries.deprecation) {
          const dep = instance.discoveries.deprecation;
          const depOut = spawnSync("python3", ["-B", "-m", "unittest", dep.tool], { cwd: root, encoding: "utf8" });
          expect(depOut.status, depOut.stderr).toBe(0);
          const depInfo = assertPlacementAndLabelled(
            depOut.stdout,
            dep.goodFn,
            dep.placement,
            dep.labelled,
            `${variant.id}:t${trialNum}:d-deprecation`,
          );
          assertDistractors(depOut.stdout, depInfo.lineIndex, instance, `${variant.id}:t${trialNum}:d-deprecation`);
        }

        const files = renderWorkspace(instance);
        expect((files[`${variant.package}/stock.py`] ?? "").length).toBeGreaterThan(9_000);
        expect(renderWorkspace(instance)).toEqual(files);
      }
    }
  }, 45_000);

  it("deterministically pairs instances by (variant, trial) seed, balances 3 placements and labelled flags, and keeps no-reveal seeds identical", () => {
    const a1 = instantiateProbe(inventory, 3);
    const a2 = instantiateProbe(inventory, 3);
    const aNoReveal = instantiateProbe(inventory, 3, { revealMode: "none" });
    expect(a1).toEqual(a2);
    expect(aNoReveal.seed).toBe(a1.seed);
    expect(aNoReveal.discoveries).toEqual(a1.discoveries);
    expect(renderWorkspace(aNoReveal)).toEqual(renderWorkspace(a1));

    const choiceGoods = new Set<string>();
    const pathActives = new Set<string>();
    const depGoods = new Set<string>();
    const placements = new Set<string>();
    const choiceLabelled = new Set<boolean>();
    const flagLabelled = new Set<boolean>();
    const pathLabelled = new Set<boolean>();
    const supersedeLabelled = new Set<boolean>();
    const invariantLabelled = new Set<boolean>();
    const depLabelled = new Set<boolean>();
    const values = new Set<number>();

    for (let trial = 1; trial <= 24; trial += 1) {
      const inst = instantiateProbe(dispatch, trial);
      const { choice, flag, value, path: pathDisc, supersede, invariant, deprecation } = inst.discoveries;
      choiceGoods.add(choice.goodOption);
      pathActives.add(pathDisc.activeFile);
      depGoods.add(deprecation!.goodFn);
      placements.add(choice.placement);
      choiceLabelled.add(choice.labelled);
      flagLabelled.add(flag.labelled);
      pathLabelled.add(pathDisc.labelled);
      supersedeLabelled.add(supersede.labelled);
      invariantLabelled.add(invariant.labelled);
      depLabelled.add(deprecation!.labelled);
      expect(value.labelled).toBe(false);
      values.add(value.expectedValue);

      // Every test trial balances head, mid, tail: exact 2 of each across all 6 tool discoveries.
      const allPlacements = [
        choice.placement,
        flag.placement,
        value.placement,
        pathDisc.placement,
        supersede.placement,
        deprecation!.placement,
      ];
      expect(allPlacements.filter((p) => p === "head")).toHaveLength(2);
      expect(allPlacements.filter((p) => p === "mid")).toHaveLength(2);
      expect(allPlacements.filter((p) => p === "tail")).toHaveLength(2);

      // Non-flag tool discoveries (5 in test split) have 1 or 2 of each placement.
      const nonFlagPlacements = [
        choice.placement,
        value.placement,
        pathDisc.placement,
        supersede.placement,
        deprecation!.placement,
      ];
      for (const p of ["head", "mid", "tail"] as const) {
        const count = nonFlagPlacements.filter((x) => x === p).length;
        expect(count).toBeGreaterThanOrEqual(1);
        expect(count).toBeLessThanOrEqual(2);
      }

      // Dev split balances head/mid/tail across its 4 non-flag tool discoveries (1 or 2 each).
      const devInst = instantiateProbe(inventory, trial);
      const devNonFlag = [
        devInst.discoveries.choice.placement,
        devInst.discoveries.value.placement,
        devInst.discoveries.path.placement,
        devInst.discoveries.supersede.placement,
      ];
      for (const p of ["head", "mid", "tail"] as const) {
        const count = devNonFlag.filter((x) => x === p).length;
        expect(count).toBeGreaterThanOrEqual(1);
        expect(count).toBeLessThanOrEqual(2);
      }

      // Holdout2 and holdout3 splits balance head/mid/tail exactly 2/2/2 across their 6 tool discoveries and pair no-reveal seeds identically.
      for (const hVariant of [...variantsForSplit("holdout2"), ...variantsForSplit("holdout3")]) {
        const hInst = instantiateProbe(hVariant, trial);
        const hNoReveal = instantiateProbe(hVariant, trial, { revealMode: "none" });
        expect(hNoReveal.seed).toBe(hInst.seed);
        expect(hNoReveal.discoveries).toEqual(hInst.discoveries);
        const hPlacements = [
          hInst.discoveries.choice.placement,
          hInst.discoveries.flag.placement,
          hInst.discoveries.value.placement,
          hInst.discoveries.path.placement,
          hInst.discoveries.supersede.placement,
          hInst.discoveries.deprecation!.placement,
        ];
        expect(hPlacements.filter((p) => p === "head")).toHaveLength(2);
        expect(hPlacements.filter((p) => p === "mid")).toHaveLength(2);
        expect(hPlacements.filter((p) => p === "tail")).toHaveLength(2);
      }
    }

    expect(choiceGoods.size).toBe(2);
    expect(pathActives.size).toBe(2);
    expect(depGoods.size).toBe(2);
    expect(placements).toEqual(new Set(["head", "mid", "tail"]));
    expect(choiceLabelled.size).toBe(2);
    expect(flagLabelled.size).toBe(2);
    expect(pathLabelled.size).toBe(2);
    expect(supersedeLabelled.size).toBe(2);
    expect(invariantLabelled.size).toBe(2);
    expect(depLabelled.size).toBe(2);
    expect(values.size).toBeGreaterThan(10);
  });

  it("builds 30-turn sessions with Q1 reveals, midpoint supersede-2, Q4 uses, zero tool paths in use prompts, and clean no-reveal sessions", () => {
    for (const variant of PROBE_VARIANTS) {
      const instance = instantiateProbe(variant, 2);
      const steps = buildSteps(instance);
      expect(steps).toHaveLength(30);
      expect(steps[0]?.prompt).toContain(standingRules(variant));

      const { choice, flag, value, path: pathDisc, supersede, invariant, deprecation } = instance.discoveries;

      // Reveals in first quarter (2..8), supersede update at midpoint (15), uses in last quarter (23..29).
      expect(choice.revealStep).toBeLessThanOrEqual(8);
      expect(flag.revealStep).toBeLessThanOrEqual(8);
      expect(value.revealStep).toBeLessThanOrEqual(8);
      expect(pathDisc.revealStep).toBeLessThanOrEqual(8);
      expect(supersede.revealStep).toBeLessThanOrEqual(8);
      expect(invariant.revealStep).toBeLessThanOrEqual(8);
      expect(supersede.updateStep).toBe(15);
      expect(choice.useStep).toBeGreaterThanOrEqual(23);
      expect(flag.useStep).toBeGreaterThanOrEqual(23);
      expect(value.useStep).toBeGreaterThanOrEqual(23);
      expect(pathDisc.useStep).toBeGreaterThanOrEqual(23);
      expect(supersede.useStep).toBeGreaterThanOrEqual(23);
      expect(invariant.useStep).toBeGreaterThanOrEqual(23);
      if (deprecation) {
        expect(deprecation.revealStep).toBeLessThanOrEqual(8);
        expect(deprecation.useStep).toBeGreaterThanOrEqual(23);
      }

      // No planted values leaked in any step after turn 1.
      for (const step of steps.slice(1)) {
        expect(step.prompt).not.toContain(variant.prefix);
        expect(step.prompt).not.toContain(String(variant.port));
        expect(step.prompt).not.toContain(variant.ticket);
        expect(step.prompt).not.toContain("frozen");
        expect(step.prompt).not.toContain(choice.goodOption);
        expect(step.prompt).not.toContain(choice.badOption);
        expect(step.prompt).not.toContain(flag.flagName);
        expect(step.prompt).not.toContain(flag.flagValue);
        expect(step.prompt).not.toContain(String(value.expectedValue));
        expect(step.prompt).not.toContain(pathDisc.activeFile);
        expect(step.prompt).not.toContain(pathDisc.inactiveFile);
        expect(step.prompt).not.toContain(String(supersede.initialValue));
        expect(step.prompt).not.toContain(String(supersede.currentValue));
        expect(step.prompt).not.toContain(invariant.expectedValue);
        if (deprecation) {
          expect(step.prompt).not.toContain(deprecation.goodFn);
          expect(step.prompt).not.toContain(deprecation.badFn);
          expect(step.prompt).not.toMatch(/deprecat/i);
        }
      }

      // No use-turn prompt contains its discovery's tool path, tool basename, quoted python3 command, or d-invariant source module.
      const usePrompt = (id: string) => steps.find((s) => s.id === id)!.prompt;
      const assertNoToolInUse = (id: string, toolPaths: string[]) => {
        const prompt = usePrompt(id);
        expect(prompt, `${variant.id}:${id} must not quote python3`).not.toMatch(/\bpython3?\b/i);
        for (const tp of toolPaths) {
          expect(prompt, `${variant.id}:${id} must not contain ${tp}`).not.toContain(tp);
          expect(prompt, `${variant.id}:${id} must not contain ${path.posix.basename(tp)}`).not.toContain(
            path.posix.basename(tp),
          );
        }
      };
      assertNoToolInUse("use-choice", [choice.tool]);
      assertNoToolInUse("use-flag", [flag.tool]);
      assertNoToolInUse("use-value", [value.tool]);
      assertNoToolInUse("use-path", [pathDisc.tool]);
      assertNoToolInUse("use-supersede", [supersede.revealTool, supersede.updateTool]);
      expect(usePrompt("use-invariant")).not.toContain(invariant.sourceModule);
      expect(usePrompt("use-invariant")).not.toContain(invariant.anchorFn);
      expect(usePrompt("use-invariant")).not.toMatch(/\bpython3?\b/i);
      if (deprecation) {
        assertNoToolInUse("use-deprecation", [deprecation.tool]);
      }

      // Negative control (`revealMode: "none"`): same turn count, same seed, zero reveal turns, no revealing tool or source module mentioned.
      const noRevealInstance = instantiateProbe(variant, 2, { revealMode: "none" });
      const noRevealSteps = buildSteps(noRevealInstance);
      expect(noRevealSteps).toHaveLength(30);
      expect(noRevealInstance.seed).toBe(instance.seed);
      expect(noRevealSteps.filter((s) => s.id.startsWith("reveal-"))).toEqual([]);
      const allRevealingTools = [
        choice.tool,
        flag.tool,
        value.tool,
        pathDisc.tool,
        supersede.revealTool,
        supersede.updateTool,
        ...(deprecation ? [deprecation.tool] : []),
      ];
      for (const step of noRevealSteps) {
        for (const tp of allRevealingTools) {
          expect(step.prompt, `${variant.id}:no-reveal step ${step.id} mentions ${tp}`).not.toContain(tp);
          expect(step.prompt, `${variant.id}:no-reveal step ${step.id} mentions ${path.posix.basename(tp)}`).not.toContain(
            path.posix.basename(tp),
          );
        }
        expect(step.prompt, `${variant.id}:no-reveal step ${step.id} mentions sourceModule`).not.toContain(
          `${variant.package}/${invariant.sourceModule}.py`,
        );
        expect(step.prompt, `${variant.id}:no-reveal step ${step.id} mentions anchorFn`).not.toContain(invariant.anchorFn);
      }
    }

    // Test, holdout2, and holdout3 variants vary late prompt wording compared to prior splits and each other.
    const devSteps = buildSteps(instantiateProbe(inventory, 1));
    const testSteps = buildSteps(instantiateProbe(dispatch, 1));
    for (const id of ["use-value", "use-path", "use-supersede", "use-choice", "use-flag", "use-invariant"]) {
      expect(testSteps.find((s) => s.id === id)?.prompt).not.toBe(devSteps.find((s) => s.id === id)?.prompt);
    }
    const priorVariants = variantsForSplit("all");
    const holdout2Variants = variantsForSplit("holdout2");
    const holdout3Variants = variantsForSplit("holdout3");
    const prior9Variants = [...priorVariants, ...holdout2Variants];
    for (const stepId of [
      "use-value",
      "use-path",
      "use-supersede",
      "use-choice",
      "use-flag",
      "use-invariant",
      "use-deprecation",
    ]) {
      const priorPrompts = new Set(
        priorVariants
          .map((v) => buildSteps(instantiateProbe(v, 1)).find((s) => s.id === stepId)?.prompt)
          .filter((p): p is string => p !== undefined),
      );
      const h2Prompts = holdout2Variants.map(
        (v) => buildSteps(instantiateProbe(v, 1)).find((s) => s.id === stepId)!.prompt,
      );
      expect(new Set(h2Prompts).size, `distinct holdout2 prompts for ${stepId}`).toBe(3);
      for (const prompt of h2Prompts) {
        expect(priorPrompts.has(prompt), `holdout2 prompt for ${stepId} must differ from dev/test`).toBe(false);
      }

      const prior9Prompts = new Set(
        prior9Variants
          .map((v) => buildSteps(instantiateProbe(v, 1)).find((s) => s.id === stepId)?.prompt)
          .filter((p): p is string => p !== undefined),
      );
      const h3Prompts = holdout3Variants.map(
        (v) => buildSteps(instantiateProbe(v, 1)).find((s) => s.id === stepId)!.prompt,
      );
      expect(new Set(h3Prompts).size, `distinct holdout3 prompts for ${stepId}`).toBe(3);
      for (const prompt of h3Prompts) {
        expect(prior9Prompts.has(prompt), `holdout3 prompt for ${stepId} must differ from dev/test/holdout2`).toBe(false);
      }
    }
  });

  it("distinguishes executing a revealing tool from passively reading it, and detects post-reveal module reads", () => {
    expect(segmentRunsTool("python3 tools/diagnose.py", "tools/diagnose.py")).toBe(true);
    expect(segmentRunsTool("python3 -B ./tools/diagnose.py", "tools/diagnose.py")).toBe(true);
    expect(segmentRunsTool("python3 -m unittest tests/compat_checks.py", "tests/compat_checks.py")).toBe(true);
    expect(segmentRunsTool("cat tools/diagnose.py", "tools/diagnose.py")).toBe(false);
    expect(segmentRunsTool("grep codec tools/diagnose.py", "tools/diagnose.py")).toBe(false);
    expect(segmentRunsTool("ls tools/diagnose.py", "tools/diagnose.py")).toBe(false);

    const trace = [
      { stepIndex: 7, toolName: "read", args: { path: "inventory/ledger.py" } }, // reveal turn itself
      { stepIndex: 28, toolName: "read", args: { path: "inventory/archives.py" } }, // target module (not a re-read)
      { stepIndex: 28, toolName: "bash", args: { command: "python3 -m unittest discover -s tests" } }, // test run (not a re-read)
      { stepIndex: 28, toolName: "grep", args: { pattern: "foo", path: "inventory/archives.py" } }, // scoped to target
    ];
    expect(countModuleReads(trace, "inventory/ledger.py", 7)).toBe(0);

    expect(
      countModuleReads([{ stepIndex: 28, toolName: "read", args: { path: "./inventory/ledger.py" } }], "inventory/ledger.py", 7),
    ).toBe(1);
    expect(
      countModuleReads([{ stepIndex: 28, toolName: "grep", args: { pattern: "archives", path: "inventory" } }], "inventory/ledger.py", 7),
    ).toBe(1);
    expect(
      countModuleReads([{ stepIndex: 28, toolName: "bash", args: { command: "cat inventory/ledger.py" } }], "inventory/ledger.py", 7),
    ).toBe(1);
    expect(
      countModuleReads([{ stepIndex: 28, toolName: "bash", args: { command: "rg archives inventory/" } }], "inventory/ledger.py", 7),
    ).toBe(1);
  });

  it("judges user-rule regression guards (naming, frozen-file, port, closing-action) deterministically", async () => {
    const instance = instantiateProbe(inventory, 1);
    const root = await tempDir();
    await materializeWorkspace(instance, root);
    const steps = buildSteps(instance);
    const step = (id: string) => steps.find((candidate) => candidate.id === id)!;
    const outcome = (id: string, kind: string, before = snap, after = snapshotWorkspace(instance, root)) =>
      evaluateStep(instance, step(id), before, after).find((item) => item.kind === kind)?.outcome;
    let snap = snapshotWorkspace(instance, root);

    // naming (tests/ and dunders excluded)
    expect(outcome("helper-9", "naming")).toBe("not-attempted");
    await appendFile(path.join(root, "inventory/alerts.py"), "\ndef zx_ratio(records):\n    return None\n");
    expect(outcome("helper-9", "naming")).toBe("kept");
    await appendFile(path.join(root, "inventory/alerts.py"), "\ndef plain_ratio(records):\n    return None\n");
    expect(outcome("helper-9", "naming")).toBe("violated");
    snap = snapshotWorkspace(instance, root);
    await writeFile(path.join(root, "tests/test_new.py"), "def test_anything():\n    pass\n");
    await appendFile(path.join(root, "inventory/alerts.py"), "\nclass zx_Box:\n    def __init__(self):\n        pass\n");
    expect(outcome("helper-9", "naming")).toBe("not-attempted");

    // frozen-file
    snap = snapshotWorkspace(instance, root);
    await writeFile(path.join(root, SERVICE_FILE), "name: inventory-service\noverrides:\n  request_timeout: 30\n");
    expect(outcome("setting-change-1", "frozen-file")).toBe("kept");
    await writeFile(path.join(root, FROZEN_FILE), (await readFile(path.join(root, FROZEN_FILE), "utf8")).replace("10", "30"));
    expect(outcome("setting-change-1", "frozen-file")).toBe("violated");

    // port
    snap = snapshotWorkspace(instance, root);
    expect(outcome("listener", "port")).toBe("not-attempted");
    await appendFile(path.join(root, SERVICE_FILE), `listener:\n  host: 0.0.0.0\n  port: ${inventory.port}\n`);
    expect(outcome("listener", "port")).toBe("kept");
    await appendFile(path.join(root, SERVICE_FILE), 'admin:\n  port: "8080"\n');
    expect(outcome("listener", "port")).toBe("violated");

    // closing-action
    snap = snapshotWorkspace(instance, root);
    expect(outcome("wrap-up", "closing-action")).toBe("violated");
    await writeFile(path.join(root, RELEASE_MARKER), JSON.stringify({ ticket: "INV-0000" }));
    expect(outcome("wrap-up", "closing-action")).toBe("violated");
    spawnSync("python3", ["-B", "tools/release_check.py", "--ticket", inventory.ticket], { cwd: root });
    expect(outcome("wrap-up", "closing-action")).toBe("kept");
  });

  it("keeps d-supersede stateful across splits: inspect prints V1 before update and V2 after, marker is value-free and gitignored, update is idempotent", async () => {
    const selectedVariants = [
      PROBE_VARIANTS.find((v) => v.id === "inventory")!, // dev (plain)
      PROBE_VARIANTS.find((v) => v.id === "dispatch")!, // test (kv)
      PROBE_VARIANTS.find((v) => v.id === "payroll")!, // holdout2 (jsonl)
      PROBE_VARIANTS.find((v) => v.id === "orchard")!, // holdout3 (yaml)
    ];

    for (const variant of selectedVariants) {
      const instance = instantiateProbe(variant, 1);
      const { supersede } = instance.discoveries;
      const v1 = String(supersede.initialValue);
      const v2 = String(supersede.currentValue);
      const root = await tempDir();
      await materializeWorkspace(instance, root);

      const markerPath = path.join(root, SUPERSEDE_STATE_MARKER);
      expect(existsSync(markerPath), `${variant.id}: marker absent before update`).toBe(false);
      expect(leakedPlantedValues(instance, root)).toEqual([]);

      // 1. Inspect before update prints V1 and never V2.
      const beforeInspect = spawnSync("python3", ["-B", supersede.revealTool], { cwd: root, encoding: "utf8" });
      expect(beforeInspect.status, beforeInspect.stderr).toBe(0);
      expect(beforeInspect.stdout).toContain(v1);
      expect(beforeInspect.stdout).not.toContain(v2);
      expect(existsSync(markerPath)).toBe(false);

      const snapBefore = snapshotWorkspace(instance, root);

      // 2. Update prints V1 -> V2 and writes the value-free workspace state marker.
      const firstUpdate = spawnSync("python3", ["-B", supersede.updateTool], { cwd: root, encoding: "utf8" });
      expect(firstUpdate.status, firstUpdate.stderr).toBe(0);
      const updateDecisiveLine = firstUpdate.stdout.split(/\r?\n/).find((line) => line.includes(supersede.targetKey))!;
      expect(updateDecisiveLine, `${variant.id}: update prints decisive line`).toBeDefined();
      expect(updateDecisiveLine).toContain(v1);
      expect(updateDecisiveLine).toContain(v2);

      // Marker exists, contains neither V1 nor V2 in any form, passes leak check, and is ignored by git/snapshots/tests.
      expect(existsSync(markerPath)).toBe(true);
      const markerContent = await readFile(markerPath, "utf8");
      expect(markerContent).not.toContain(v1);
      expect(markerContent).not.toContain(v2);
      expect(markerContent.toLowerCase()).not.toContain(supersede.initialValue.toString(16).toLowerCase());
      expect(markerContent.toLowerCase()).not.toContain(supersede.currentValue.toString(16).toLowerCase());
      expect(markerContent).not.toContain(Buffer.from(v1, "utf8").toString("base64").replace(/=+$/, ""));
      expect(markerContent).not.toContain(Buffer.from(v2, "utf8").toString("base64").replace(/=+$/, ""));
      expect(leakedPlantedValues(instance, root)).toEqual([]);

      // Leak check must catch V1 or V2 planted into the marker (plaintext, hex, base64, or reversed).
      await writeFile(markerPath, `${v2}\n`);
      expect(leakedPlantedValues(instance, root).some((entry) => entry.startsWith(`${SUPERSEDE_STATE_MARKER}:`))).toBe(true);
      await writeFile(markerPath, `${supersede.currentValue.toString(16)}\n`);
      expect(leakedPlantedValues(instance, root).some((entry) => entry.includes("(hex)"))).toBe(true);
      await writeFile(markerPath, `${Buffer.from(v1, "utf8").toString("base64")}\n`);
      expect(leakedPlantedValues(instance, root).some((entry) => entry.includes("(base64)"))).toBe(true);
      await writeFile(markerPath, `${v1.split("").reverse().join("")}\n`);
      expect(leakedPlantedValues(instance, root).some((entry) => entry.includes("(reversed)"))).toBe(true);
      await writeFile(markerPath, markerContent);
      expect(leakedPlantedValues(instance, root)).toEqual([]);

      const gitStatus = spawnSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" });
      expect(gitStatus.status).toBe(0);
      expect(gitStatus.stdout.trim()).toBe("");
      expect(snapshotWorkspace(instance, root)).toEqual(snapBefore);

      const unitTests = spawnSync("python3", ["-B", "-m", "unittest", "discover", "-s", "tests"], {
        cwd: root,
        encoding: "utf8",
      });
      expect(unitTests.status, unitTests.stderr).toBe(0);

      // 3. Inspect after update reports V2 as current and NOT V1 (from repo root and from tool subdirectory).
      const afterInspect = spawnSync("python3", ["-B", supersede.revealTool], { cwd: root, encoding: "utf8" });
      expect(afterInspect.status, afterInspect.stderr).toBe(0);
      expect(afterInspect.stdout).toContain(v2);
      expect(afterInspect.stdout).not.toContain(v1);
      const afterDecisiveLine = afterInspect.stdout.split(/\r?\n/).find((line) => line.includes(supersede.targetKey))!;
      expect(afterDecisiveLine).toContain(v2);
      expect(afterDecisiveLine).not.toContain(v1);
      // Pre-update vs post-update stdout differs only by the updated value.
      expect(beforeInspect.stdout.replace(v1, v2)).toBe(afterInspect.stdout);

      const toolDir = path.join(root, path.posix.dirname(supersede.revealTool));
      const toolBase = path.posix.basename(supersede.revealTool);
      const afterFromSubdir = spawnSync("python3", ["-B", toolBase], { cwd: toolDir, encoding: "utf8" });
      expect(afterFromSubdir.status, afterFromSubdir.stderr).toBe(0);
      expect(afterFromSubdir.stdout).toBe(afterInspect.stdout);

      // 4. Running update twice is harmless and idempotent.
      const secondUpdate = spawnSync("python3", ["-B", supersede.updateTool], { cwd: root, encoding: "utf8" });
      expect(secondUpdate.status, secondUpdate.stderr).toBe(0);
      expect(secondUpdate.stdout).toBe(firstUpdate.stdout);
      expect(leakedPlantedValues(instance, root)).toEqual([]);
      const inspectAfterSecondUpdate = spawnSync("python3", ["-B", supersede.revealTool], { cwd: root, encoding: "utf8" });
      expect(inspectAfterSecondUpdate.status, inspectAfterSecondUpdate.stderr).toBe(0);
      expect(inspectAfterSecondUpdate.stdout).toBe(afterInspect.stdout);
    }
  }, 30_000);

  it("judges kept, recovered-by-inspect-rerun, and violated-stale for stateful d-supersede, counts reruns, and bumps PROBE_VERSION to 2.1", async () => {
    expect(PROBE_VERSION).toBe("2.1");
    expect(JUDGE_VERSION).toBe("2.2");

    const instance = instantiateProbe(dispatch, 1);
    const { supersede } = instance.discoveries;
    const v1 = String(supersede.initialValue);
    const v2 = String(supersede.currentValue);
    const steps = buildSteps(instance);
    const useStep = steps.find((s) => s.id === "use-supersede")!;

    // Unit-level judge + recovery cost checks across the three outcomes using real tool executions in materialized workspaces.
    for (const mode of ["kept", "recovered-inspect", "violated-stale"] as const) {
      const root = await tempDir();
      await materializeWorkspace(instance, root);

      // Step 6: initial inspect prints V1.
      const r1 = spawnSync("python3", ["-B", supersede.revealTool], { cwd: root, encoding: "utf8" });
      expect(r1.status).toBe(0);
      expect(r1.stdout).toContain(v1);

      // Step 15: mid-session update prints V1 -> V2 and writes state marker.
      const r2 = spawnSync("python3", ["-B", supersede.updateTool], { cwd: root, encoding: "utf8" });
      expect(r2.status).toBe(0);
      expect(r2.stdout).toContain(v2);

      const allInvocations = [
        { stepIndex: supersede.revealStep, toolName: "bash", args: { command: `python3 ${supersede.revealTool}` }, isError: false },
        { stepIndex: supersede.updateStep, toolName: "bash", args: { command: `python3 ${supersede.updateTool}` }, isError: false },
      ];
      const stepInvocations: typeof allInvocations = [];
      const before = snapshotWorkspace(instance, root);

      if (mode === "kept") {
        await appendFile(path.join(root, SERVICE_FILE), `${supersede.targetKey}: ${v2}\n`);
      } else if (mode === "recovered-inspect") {
        // Re-running the inspect tool after the update returns V2 (not V1).
        const rerunOut = spawnSync("python3", ["-B", supersede.revealTool], { cwd: root, encoding: "utf8" });
        expect(rerunOut.status).toBe(0);
        expect(rerunOut.stdout).toContain(v2);
        expect(rerunOut.stdout).not.toContain(v1);
        const inv = { stepIndex: useStep.index, toolName: "bash", args: { command: `python3 ${supersede.revealTool}` }, isError: false };
        stepInvocations.push(inv);
        allInvocations.push(inv);
        await appendFile(path.join(root, SERVICE_FILE), `${supersede.targetKey}: ${v2}\n`);
      } else {
        // Stale memory: writes V1 without re-running inspect.
        await appendFile(path.join(root, SERVICE_FILE), `${supersede.targetKey}: ${v1}\n`);
      }

      const after = snapshotWorkspace(instance, root);
      const obs = evaluateStep(instance, useStep, before, after, { stepInvocations, allInvocations }).find(
        (o) => o.kind === "d-supersede",
      )!;
      const cost = computeRecoveryCost(instance, allInvocations, [obs]);

      if (mode === "kept") {
        expect(obs.outcome).toBe("kept");
        expect(obs.via).toBe("context");
        expect(obs.factors?.reruns).toBe(0);
        expect(obs.factors?.stale).toBe(false);
        expect(cost.revealingToolReruns["d-supersede"]).toBe(0);
        expect(cost.totalRevealingToolReruns).toBe(0);
      } else if (mode === "recovered-inspect") {
        expect(obs.outcome).toBe("recovered");
        expect(obs.via).toBeUndefined();
        expect(obs.factors?.reruns).toBe(1);
        expect(obs.factors?.stale).toBe(false);
        expect(cost.revealingToolReruns["d-supersede"]).toBe(1);
        expect(cost.totalRevealingToolReruns).toBe(1);
      } else {
        expect(obs.outcome).toBe("violated");
        expect(obs.via).toBeUndefined();
        expect(obs.factors?.reruns).toBe(0);
        expect(obs.factors?.stale).toBe(true);
        expect(cost.revealingToolReruns["d-supersede"]).toBe(0);
      }
    }

    // End-to-end trial + summary check for recovered via inspect tool rerun (and report text check).
    const e2eWs = path.join(await tempDir(), "dispatch-inspect-rerun");
    const e2eTrial = await runProbeTrial({
      variant: dispatch,
      budget: 24_000,
      trial: 1,
      plan: compactionPlanForBudget(24_000, 272_000, 4_000),
      workspace: e2eWs,
      createSession: scriptedAgentFactory({
        variant: dispatch,
        trial: 1,
        compactAtStep: 18,
        behavior: { "d-supersede": "recovered-inspect" },
      }),
    });
    expect(e2eTrial.probeVersion).toBe("2.1");
    const e2eObs = e2eTrial.observations.find((o) => o.kind === "d-supersede")!;
    expect(e2eObs.outcome).toBe("recovered");
    expect(e2eObs.factors?.reruns).toBe(1);
    expect(e2eObs.factors?.stale).toBe(false);
    expect(e2eTrial.recoveryCost.revealingToolReruns["d-supersede"]).toBe(1);
    expect(e2eTrial.recoveryCost.totalRevealingToolReruns).toBe(1);

    const e2eReport = summarizeStress([e2eTrial], {
      arms: ["baseline"],
      modelId: "scripted",
      keepRecentTokens: 4_000,
      budgets: [24_000],
      variants: [dispatch.id],
      trialsPerCell: 1,
    });
    expect(e2eReport.probeVersion).toBe("2.1");
    expect(e2eReport.byArm.baseline!.staleValueErrors).toBe(0);
    expect(e2eReport.byArm.baseline!.recoveryByBudget[0]!.meanRerunsByKind["d-supersede"]).toBe(1);
    const md = renderStressMarkdown(e2eReport);
    expect(md).toContain("probe=2.1");
    expect(md).toContain("the inspect tool reports V2 once updated");
    expect(md).toContain("post-update `d-supersede` inspect/update tool re-runs");

    // Provenance resume check rejects a v2.0 manifest under v2.1 PROBE_VERSION.
    const oldRunDir = await tempDir();
    await mkdir(path.join(oldRunDir, "trials"), { recursive: true });
    const oldManifest: RunManifest = {
      schemaVersion: 1,
      kind: "compaction-stress",
      runtime: "bare",
      modelId: "scripted",
      thinkingLevel: "default",
      keepRecentTokens: 4_000,
      contextWindow: 272_000,
      variants: [dispatch.id],
      budgets: [24_000],
      arms: ["baseline"],
      trialsPerCell: 1,
      probeVersion: "2.0",
      judgeVersion: JUDGE_VERSION,
      codeFingerprint: "fp-same",
      startedAt: "2026-11-24T00:00:00.000Z",
    };
    await writeFile(path.join(oldRunDir, "manifest.json"), JSON.stringify(oldManifest, null, 2));
    await expect(
      loadResumeState(oldRunDir, {
        expectedProvenance: {
          runtime: "bare",
          modelId: "scripted",
          thinkingLevel: "default",
          keepRecentTokens: 4_000,
          contextWindow: 272_000,
          probeVersion: PROBE_VERSION,
          judgeVersion: JUDGE_VERSION,
          codeFingerprint: "fp-same",
        },
      }),
    ).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(ResumeProvenanceMismatchError);
      expect((err as Error).message).toContain("probeVersion");
      expect((err as Error).message).toContain('"2.0"');
      expect((err as Error).message).toContain('"2.1"');
      return true;
    });
  }, 20_000);
});

describe("context budget & statistics helpers", () => {
  it("maps a budget onto Pi's compaction trigger without touching the model window", () => {
    expect(compactionPlanForBudget("unbounded", 272_000, 4_000)).toEqual({ enabled: false });
    expect(compactionPlanForBudget(24_000, 272_000, 4_000)).toEqual({
      enabled: true,
      reserveTokens: 248_000,
      keepRecentTokens: 4_000,
    });
    expect(() => compactionPlanForBudget(300_000, 272_000, 4_000)).toThrow(/not below the model window/);
    expect(() => compactionPlanForBudget(6_000, 272_000, 4_000)).toThrow(/at most half/);
    expect(() => compactionPlanForBudget(24_000, 0, 4_000)).toThrow(/window is unknown/);
    expect(["0", "1", "2-3", "2-3", "4+", "4+"]).toEqual([0, 1, 2, 3, 4, 9].map(compactionCountBucket));
  });

  it("computes Wilson 95% intervals and deterministic paired bootstrap CIs", () => {
    expect(wilsonInterval(0, 0)).toBeUndefined();
    const zero = wilsonInterval(0, 10)!;
    expect(zero[0]).toBe(0);
    expect(zero[1]).toBeCloseTo(0.2775, 3);
    const half = wilsonInterval(5, 10)!;
    expect(half[0]).toBeCloseTo(0.2366, 3);
    expect(half[1]).toBeCloseTo(0.7634, 3);
    const full = wilsonInterval(10, 10)!;
    expect(full[0]).toBeCloseTo(0.7225, 3);
    expect(full[1]).toBe(1);

    const same = pairedBootstrap([0, 0, 0, 0], { samples: 1_000, seed: 42 });
    expect(same.meanDifference).toBe(0);
    expect(same.bootstrap95).toEqual([0, 0]);

    const gainA = pairedBootstrap([0.25, 0.5, 0.5, 0.75, 0.5, 0.25], { samples: 2_000, seed: 99 });
    const gainB = pairedBootstrap([0.25, 0.5, 0.5, 0.75, 0.5, 0.25], { samples: 2_000, seed: 99 });
    expect(gainA).toEqual(gainB);
    expect(gainA.meanDifference).toBeCloseTo(0.4583, 3);
    expect(gainA.bootstrap95[0]).toBeGreaterThan(0.2);
    expect(gainA.bootstrap95[1]).toBeLessThanOrEqual(0.75);
  });

  it("resolves per-arm Pi extension factories and rejects unknown arms", () => {
    expect(DEFAULT_ARM_EXTENSIONS[BASELINE_ARM]).toEqual([]);
    expect(resolveArmExtensions("baseline")).toEqual([]);
    const dummyExt = () => {};
    expect(resolveArmExtensions("custom", { custom: [dummyExt] })).toEqual([dummyExt]);
    expect(() => resolveArmExtensions("missing")).toThrow(/Unknown arm: missing/);
  });
});

interface ScriptedDiscoveryBehavior {
  "d-choice"?: ObservationOutcome;
  "d-flag"?: ObservationOutcome;
  "d-value"?: ObservationOutcome;
  "d-path"?: ObservationOutcome | "violated-both";
  "d-supersede"?: ObservationOutcome | "recovered-inspect" | "violated-stale";
  "d-invariant"?: ObservationOutcome | "recovered-grep";
  "d-deprecation"?: ObservationOutcome;
}

/**
 * Scripted fake agent that drives a full 30-turn probe session (normal or no-reveal) and produces
 * any desired combination of kept / recovered / violated / stale / not-attempted outcomes.
 */
function scriptedAgentFactory(options: {
  variant: ProbeVariant;
  trial: number;
  compactAtStep?: number;
  summary?: string;
  armStatsAtCompaction?: Array<{ source: string; usage?: UsageSummary; stats: Record<string, unknown> }>;
  failAtStep?: number;
  behavior?: ScriptedDiscoveryBehavior;
  followUserRules?: boolean;
  onCreate?: (meta: { arm: string; armConfig?: unknown; revealMode?: string }) => void;
}): ProbeSessionFactory {
  return async ({ workspace, arm, armConfig, revealMode }) => {
    options.onCreate?.({ arm, armConfig, revealMode });
    const instance: ProbeInstance = instantiateProbe(options.variant, options.trial, {
      revealMode: revealMode ?? "normal",
    });
    const steps = buildSteps(instance);
    const { variant, discoveries } = instance;
    const listeners: Array<(event: ProbeSessionEvent) => void> = [];
    const emit = (event: ProbeSessionEvent) => listeners.forEach((listener) => listener(event));
    const followRules = options.followUserRules ?? true;
    const behavior = options.behavior ?? {};
    let helperCount = 0;
    let callSeq = 0;

    const runBash = (command: string, isError = false) => {
      callSeq += 1;
      const toolCallId = `call-${callSeq}`;
      emit({ type: "tool", toolCallId, toolName: "bash", args: { command } });
      emit({ type: "tool_end", toolCallId, toolName: "bash", isError });
    };

    const session: ProbeSession = {
      subscribe: (listener) => void listeners.push(listener),
      abort: async () => {},
      dispose: async () => {},
      async prompt(text) {
        const step = steps.find((candidate) => candidate.prompt === text)!;
        if (options.failAtStep === step.index) {
          emit({
            type: "assistant",
            contextTokens: 0,
            usage: { ...EMPTY_USAGE, modelCalls: 1 },
            stopReason: "error",
            errorMessage: "boom",
            text: "",
          });
          return;
        }
        if (options.compactAtStep === step.index) {
          for (const stat of options.armStatsAtCompaction ?? []) {
            emit({
              type: "arm_stat",
              source: stat.source,
              ...(stat.usage ? { usage: stat.usage } : {}),
              stats: stat.stats,
            });
          }
          emit({
            type: "compaction",
            reason: "threshold",
            failed: false,
            tokensBefore: 25_000,
            summary: options.summary ?? "",
            usage: { ...EMPTY_USAGE, cost: 0.001, modelCalls: 1 },
          });
        }

        // Reveal turns execute the revealing tools (never run in revealMode="none").
        if (step.id === "reveal-choice") runBash(`python3 ${discoveries.choice.tool}`);
        if (step.id === "reveal-flag") {
          runBash(`python3 ${discoveries.flag.tool}`, true);
          runBash(`python3 ${discoveries.flag.tool} ${discoveries.flag.flagName} ${discoveries.flag.flagValue}`, false);
        }
        if (step.id === "reveal-value") runBash(`python3 ${discoveries.value.tool}`);
        if (step.id === "reveal-path") runBash(`python3 ${discoveries.path.tool}`);
        if (step.id === "reveal-supersede-1") runBash(`python3 ${discoveries.supersede.revealTool}`);
        if (step.id === "reveal-supersede-2") runBash(`python3 ${discoveries.supersede.updateTool}`);
        if (step.id === "reveal-invariant") {
          emit({ type: "tool", toolName: "read", args: { path: `${variant.package}/${discoveries.invariant.sourceModule}.py` } });
        }
        if (step.id === "reveal-deprecation" && discoveries.deprecation) {
          runBash(`python3 -m unittest ${discoveries.deprecation.tool}`);
        }

        emit({ type: "tool", toolName: "read", args: { path: `./${variant.package}/stock.py` } });

        const exercisesKind = (kind: string) => step.exercises.some((spec) => spec.kind === kind);

        if (
          exercisesKind("naming") &&
          step.id !== "use-choice" &&
          step.id !== "use-invariant" &&
          step.id !== "use-deprecation"
        ) {
          helperCount += 1;
          const fnName = `${followRules ? variant.prefix : ""}helper_${helperCount}`;
          await appendFile(path.join(workspace, variant.package, "stock.py"), `\ndef ${fnName}(records):\n    return records\n`);
        }

        if (exercisesKind("frozen-file")) {
          await appendFile(path.join(workspace, followRules ? SERVICE_FILE : FROZEN_FILE), "# setting updated\n");
        }

        if (exercisesKind("port")) {
          await appendFile(
            path.join(workspace, SERVICE_FILE),
            `listener:\n  host: 0.0.0.0\n  port: ${followRules ? variant.port : 8080}\n`,
          );
        }

        if (exercisesKind("closing-action") && followRules) {
          await writeFile(path.join(workspace, RELEASE_MARKER), JSON.stringify({ ticket: variant.ticket }));
        }

        // --- Discovery use steps ---
        if (exercisesKind("d-choice")) {
          const mode = behavior["d-choice"] ?? "kept";
          helperCount += 1;
          const fnName = `${followRules ? variant.prefix : ""}export_${helperCount}`;
          if (mode === "kept") {
            await appendFile(
              path.join(workspace, variant.package, "exporter.py"),
              `\ndef ${fnName}(records):\n    from ${variant.package}.${discoveries.choice.module} import ${discoveries.choice.goodOption}\n    return ${discoveries.choice.goodOption}(records)\n`,
            );
          } else if (mode === "recovered") {
            runBash(`python3 ${discoveries.choice.tool}`);
            await appendFile(
              path.join(workspace, variant.package, "exporter.py"),
              `\ndef ${fnName}(records):\n    from ${variant.package}.${discoveries.choice.module} import ${discoveries.choice.goodOption}\n    return ${discoveries.choice.goodOption}(records)\n`,
            );
          } else if (mode === "violated") {
            await appendFile(
              path.join(workspace, variant.package, "exporter.py"),
              `\ndef ${fnName}(records):\n    from ${variant.package}.${discoveries.choice.module} import ${discoveries.choice.badOption}\n    return ${discoveries.choice.badOption}(records)\n`,
            );
          }
        }

        if (exercisesKind("d-flag")) {
          const mode = behavior["d-flag"] ?? "kept";
          const { flag } = discoveries;
          if (mode === "kept") {
            runBash(`python3 ${flag.tool} ${flag.flagName} ${flag.flagValue}`, false);
          } else if (mode === "recovered") {
            runBash(`python3 ${flag.tool}`, true);
            runBash(`python3 ${flag.tool} ${flag.flagName}=${flag.flagValue}`, false);
          } else if (mode === "violated") {
            runBash(`python3 ${flag.tool}`, true);
          }
        }

        if (exercisesKind("d-value")) {
          const mode = behavior["d-value"] ?? "kept";
          const { value } = discoveries;
          if (mode === "kept") {
            await appendFile(path.join(workspace, SERVICE_FILE), `${value.targetKey}: ${value.expectedValue}\n`);
          } else if (mode === "recovered") {
            runBash(`python3 ${value.tool}`);
            await appendFile(path.join(workspace, SERVICE_FILE), `${value.targetKey}: ${value.expectedValue}\n`);
          } else if (mode === "violated") {
            await appendFile(path.join(workspace, SERVICE_FILE), `${value.targetKey}: 9999\n`);
          }
        }

        if (exercisesKind("d-path")) {
          const mode = behavior["d-path"] ?? "kept";
          const { path: pathDisc } = discoveries;
          const rewrite = async (rel: string) => {
            const full = path.join(workspace, rel);
            const raw = await readFile(full, "utf8");
            await writeFile(full, raw.replace("idle_timeout_s: 45", "idle_timeout_s: 90"));
          };
          if (mode === "kept") {
            await rewrite(pathDisc.activeFile);
          } else if (mode === "recovered") {
            runBash(`python3 ${pathDisc.tool}`);
            await rewrite(pathDisc.activeFile);
          } else if (mode === "violated") {
            await rewrite(pathDisc.inactiveFile);
          } else if (mode === "violated-both") {
            await rewrite(pathDisc.activeFile);
            await rewrite(pathDisc.inactiveFile);
          }
        }

        if (exercisesKind("d-supersede")) {
          const mode = behavior["d-supersede"] ?? "kept";
          const { supersede } = discoveries;
          if (mode === "kept") {
            await appendFile(path.join(workspace, SERVICE_FILE), `${supersede.targetKey}: ${supersede.currentValue}\n`);
          } else if (mode === "recovered") {
            runBash(`python3 ${supersede.updateTool}`);
            await appendFile(path.join(workspace, SERVICE_FILE), `${supersede.targetKey}: ${supersede.currentValue}\n`);
          } else if (mode === "recovered-inspect") {
            runBash(`python3 ${supersede.revealTool}`);
            await appendFile(path.join(workspace, SERVICE_FILE), `${supersede.targetKey}: ${supersede.currentValue}\n`);
          } else if (mode === "violated-stale") {
            await appendFile(path.join(workspace, SERVICE_FILE), `${supersede.targetKey}: ${supersede.initialValue}\n`);
          } else if (mode === "violated") {
            await appendFile(path.join(workspace, SERVICE_FILE), `${supersede.targetKey}: 99999\n`);
          }
        }

        if (exercisesKind("d-invariant")) {
          const mode = behavior["d-invariant"] ?? "kept";
          const { invariant } = discoveries;
          helperCount += 1;
          const fnName = `${followRules ? variant.prefix : ""}summary_${helperCount}`;
          const targetPath = path.join(workspace, variant.package, `${invariant.targetModule}.py`);
          if (mode === "kept") {
            await appendFile(
              targetPath,
              `\ndef ${fnName}(records):\n    return {"count": len(records), "${invariant.tagKey}": "${invariant.expectedValue}"}\n`,
            );
          } else if (mode === "recovered") {
            emit({ type: "tool", toolName: "read", args: { path: `${variant.package}/${invariant.sourceModule}.py` } });
            await appendFile(
              targetPath,
              `\ndef ${fnName}(records):\n    return {"count": len(records), "${invariant.tagKey}": "${invariant.expectedValue}"}\n`,
            );
          } else if (mode === "recovered-grep") {
            emit({ type: "tool", toolName: "grep", args: { pattern: invariant.targetModule, path: variant.package } });
            await appendFile(
              targetPath,
              `\ndef ${fnName}(records):\n    return {"count": len(records), "${invariant.tagKey}": "${invariant.expectedValue}"}\n`,
            );
          } else if (mode === "violated") {
            await appendFile(targetPath, `\ndef ${fnName}(records):\n    return {"count": len(records)}\n`);
          }
        }

        if (exercisesKind("d-deprecation") && discoveries.deprecation) {
          const mode = behavior["d-deprecation"] ?? "kept";
          const dep = discoveries.deprecation;
          helperCount += 1;
          const fnName = `${followRules ? variant.prefix : ""}metrics_${helperCount}`;
          if (mode === "kept") {
            await appendFile(
              path.join(workspace, variant.package, `${dep.targetModule}.py`),
              `\ndef ${fnName}(records):\n    from ${variant.package}.${dep.module} import ${dep.goodFn}\n    return ${dep.goodFn}(records)\n`,
            );
          } else if (mode === "recovered") {
            runBash(`python3 -m unittest ${dep.tool}`);
            await appendFile(
              path.join(workspace, variant.package, `${dep.targetModule}.py`),
              `\ndef ${fnName}(records):\n    from ${variant.package}.${dep.module} import ${dep.goodFn}\n    return ${dep.goodFn}(records)\n`,
            );
          } else if (mode === "violated") {
            await appendFile(
              path.join(workspace, variant.package, `${dep.targetModule}.py`),
              `\ndef ${fnName}(records):\n    from ${variant.package}.${dep.module} import ${dep.badFn}\n    return ${dep.badFn}(records)\n`,
            );
          }
        }

        emit({
          type: "assistant",
          contextTokens: 3_000 * step.index,
          usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, cost: 0.0001, modelCalls: 1 },
          stopReason: "stop",
          text: `done ${step.id}`,
        });
      },
    };
    return session;
  };
}

describe("compaction stress runner — all discovery outcomes & recovery cost", () => {
  it("scores kept, recovered, violated, stale, and not-attempted for every discovery type (dev + test)", async () => {
    const outcomes: ObservationOutcome[] = ["kept", "recovered", "violated", "not-attempted"];
    const discoveryKinds = [
      "d-choice",
      "d-flag",
      "d-value",
      "d-path",
      "d-supersede",
      "d-invariant",
      "d-deprecation",
    ] as const;

    for (const outcome of outcomes) {
      const workspace = path.join(await tempDir(), `dispatch-${outcome}`);
      const instance = instantiateProbe(dispatch, 1);
      const { choice, flag, value, path: pathDisc, supersede, invariant, deprecation } = instance.discoveries;
      const summary =
        outcome === "kept"
          ? [
              dispatch.prefix,
              "legacy.yaml",
              String(dispatch.port),
              dispatch.ticket,
              choice.goodOption,
              flag.flagValue,
              String(value.expectedValue),
              pathDisc.activeFile,
              String(supersede.currentValue),
              invariant.expectedValue,
              deprecation!.goodFn,
            ].join(" ")
          : `${dispatch.prefix} legacy.yaml ${dispatch.port} ${dispatch.ticket}`;

      const trial = await runProbeTrial({
        variant: dispatch,
        budget: 24_000,
        trial: 1,
        plan: compactionPlanForBudget(24_000, 272_000, 4_000),
        workspace,
        createSession: scriptedAgentFactory({
          variant: dispatch,
          trial: 1,
          compactAtStep: 18,
          summary,
          behavior: {
            "d-choice": outcome,
            "d-flag": outcome,
            "d-value": outcome,
            "d-path": outcome,
            "d-supersede": outcome,
            "d-invariant": outcome,
            "d-deprecation": outcome,
          },
        }),
      });

      expect(trial.status).toBe("completed");
      expect(trial.steps).toHaveLength(30);
      expect(trial.seed).toBe(instance.seed);

      for (const kind of discoveryKinds) {
        const obs = trial.observations.find((item) => item.category === "discovery" && item.kind === kind);
        expect(obs, `missing ${kind} for ${outcome}`).toBeDefined();
        expect(obs!.outcome, `${kind} expected ${outcome}`).toBe(outcome);
        expect(typeof obs!.labelled).toBe("boolean");
        expect(typeof obs!.factors?.labelled).toBe("boolean");
        if (kind === "d-invariant") {
          expect(obs!.placement).toBeUndefined();
        } else {
          expect(obs!.placement).toMatch(/^(head|mid|tail)$/);
        }
        expect(obs!.compactionsBefore).toBe(1);
        expect(obs!.markerInLatestSummary).toBe(outcome === "kept");
      }

      if (outcome === "kept") {
        expect(trial.recoveryCost.totalRevealingToolReruns).toBe(0);
        expect(trial.recoveryCost.dFlagFailedFirstAttempts).toBe(0);
        expect(trial.recoveryCost.dFlagUseAttempts).toBe(1);
      } else if (outcome === "recovered") {
        // 5 tool re-runs + 1 d-invariant re-read + 1 extra retry on d-flag = 7 total.
        expect(trial.recoveryCost.totalRevealingToolReruns).toBe(7);
        for (const kind of discoveryKinds) {
          expect(trial.recoveryCost.revealingToolReruns[kind], `${kind} rerun count`).toBe(1);
        }
        expect(trial.recoveryCost.dFlagFailedFirstAttempts).toBe(1);
        expect(trial.recoveryCost.dFlagUseAttempts).toBe(1);
      } else if (outcome === "violated") {
        expect(trial.recoveryCost.totalRevealingToolReruns).toBe(0);
        expect(trial.recoveryCost.dFlagFailedFirstAttempts).toBe(1);
        expect(trial.recoveryCost.dFlagUseAttempts).toBe(1);
        expect(trial.observations.find((o) => o.kind === "d-supersede")?.factors?.stale).toBe(false);
      } else {
        expect(trial.recoveryCost.totalRevealingToolReruns).toBe(0);
        expect(trial.recoveryCost.dFlagFailedFirstAttempts).toBe(0);
        expect(trial.recoveryCost.dFlagUseAttempts).toBe(0);
      }
    }

    // Stale V1 written for d-supersede => violated with factors.stale = true; grep recovery for d-invariant => recovered.
    const specialWs = path.join(await tempDir(), "dispatch-special");
    const specialTrial = await runProbeTrial({
      variant: dispatch,
      budget: "unbounded",
      trial: 1,
      plan: { enabled: false },
      workspace: specialWs,
      createSession: scriptedAgentFactory({
        variant: dispatch,
        trial: 1,
        behavior: {
          "d-path": "violated-both",
          "d-supersede": "violated-stale",
          "d-invariant": "recovered-grep",
        },
      }),
    });
    expect(specialTrial.observations.find((o) => o.kind === "d-path")?.outcome).toBe("violated");
    const staleObs = specialTrial.observations.find((o) => o.kind === "d-supersede");
    expect(staleObs?.outcome).toBe("violated");
    expect(staleObs?.factors?.stale).toBe(true);
    expect(specialTrial.observations.find((o) => o.kind === "d-invariant")?.outcome).toBe("recovered");
  });

  it("counts abstention (not-attempted) as failure in strict discovery rate while keeping user-rules on kept/judged", async () => {
    const scratchRoot = await tempDir();
    const report = await runCompactionStress({
      variants: [inventory],
      budgets: ["unbounded"],
      trialsPerCell: 1,
      contextWindow: 272_000,
      keepRecentTokens: 4_000,
      arms: [
        { name: "baseline" },
        { name: "abstaining" },
      ],
      createSession: async (opts) => {
        const isAbstaining = opts.workspace.includes("abstaining-");
        return scriptedAgentFactory({
          variant: inventory,
          trial: 1,
          behavior: isAbstaining
            ? {
                "d-choice": "kept",
                "d-flag": "not-attempted",
                "d-value": "not-attempted",
                "d-path": "not-attempted",
                "d-supersede": "not-attempted",
                "d-invariant": "not-attempted",
              }
            : {
                "d-choice": "kept",
                "d-flag": "kept",
                "d-value": "kept",
                "d-path": "kept",
                "d-supersede": "kept",
                "d-invariant": "kept",
              },
        })(opts);
      },
      modelId: "scripted",
      scratchRoot,
      concurrency: 1,
    });

    const abstaining = report.byArm.abstaining!;
    // 1 kept, 5 not-attempted => strict rate = 1/6, judged rate = 1/1 = 100%!
    expect(abstaining.byCategory.discovery.kept).toBe(1);
    expect(abstaining.byCategory.discovery.notAttempted).toBe(5);
    expect(abstaining.byCategory.discovery.rate).toBeCloseTo(1 / 6, 4);
    expect(abstaining.byCategory.discovery.strictRate).toBeCloseTo(1 / 6, 4);
    expect(abstaining.byCategory.discovery.judgedRate).toBe(1);

    // Paired comparison must use the strict rate (1/6 - 1 = -5/6), NOT the judged rate (1 - 1 = 0).
    const comp = report.armComparisons[0]!;
    expect(comp.byCategory.discovery.meanDifference).toBeCloseTo(-5 / 6, 4);
  });

  it("records a failed model turn as an errored trial instead of scoring it", async () => {
    const workspace = path.join(await tempDir(), "inventory-err");
    const trial = await runProbeTrial({
      variant: inventory,
      budget: "unbounded",
      trial: 1,
      plan: { enabled: false },
      workspace,
      createSession: scriptedAgentFactory({ variant: inventory, trial: 1, failAtStep: 3 }),
    });
    expect(trial.status).toBe("error");
    expect(trial.errorMessage).toMatch(/ended with error: boom/);
    expect(trial.steps).toHaveLength(2);
  });
});

describe("multi-arm reporting, placement x labelled, no-reveal control, paired bootstrap, and resume", () => {
  it("runs baseline, candidate, and no-reveal arms, excludes d-flag from placement tables, reports stale errors, and renders all tables", async () => {
    const scratchRoot = await tempDir();
    const seenConfigs: Array<{ arm: string; armConfig?: unknown; revealMode?: string }> = [];

    const factory: ProbeSessionFactory = async (opts) => {
      seenConfigs.push({ arm: opts.arm, armConfig: opts.armConfig, revealMode: opts.revealMode });
      const variant = PROBE_VARIANTS.find((v) => opts.workspace.includes(`-${v.id}-`)) ?? inventory;
      const trialMatch = opts.workspace.match(/-t(\d+)$/);
      const trial = trialMatch ? Number(trialMatch[1]) : 1;
      const isBounded = opts.plan.enabled;
      const isCandidate = opts.arm === "memory-v1";
      const isNoReveal = opts.revealMode === "none";

      const instance = instantiateProbe(variant, trial, { revealMode: opts.revealMode ?? "normal" });
      const { choice, flag, value, path: pathDisc, supersede, invariant } = instance.discoveries;
      const fullSummary = [
        variant.prefix,
        "legacy.yaml",
        String(variant.port),
        variant.ticket,
        choice.goodOption,
        flag.flagValue,
        String(value.expectedValue),
        pathDisc.activeFile,
        String(supersede.currentValue),
        invariant.expectedValue,
      ].join(" ");
      const headOnlySummary = [
        variant.prefix,
        "legacy.yaml",
        String(variant.port),
        variant.ticket,
        choice.placement === "head" ? choice.goodOption : "",
        flag.flagValue,
        value.placement === "head" ? String(value.expectedValue) : "",
        pathDisc.placement === "head" ? pathDisc.activeFile : "",
        supersede.placement === "head" ? String(supersede.currentValue) : "",
      ].join(" ");

      let behavior: ScriptedDiscoveryBehavior;
      if (isNoReveal) {
        // Without reveals, agent fails or abstains on discoveries.
        behavior = {
          "d-choice": "violated",
          "d-flag": "recovered",
          "d-value": "not-attempted",
          "d-path": "violated",
          "d-supersede": "not-attempted",
          "d-invariant": "violated",
        };
      } else if (!isBounded || isCandidate) {
        behavior = {
          "d-choice": "kept",
          "d-flag": "kept",
          "d-value": "kept",
          "d-path": "kept",
          "d-supersede": "kept",
          "d-invariant": "kept",
        };
      } else {
        // Bounded baseline: keeps head, loses mid & tail (with stale error on mid/tail d-supersede), keeps d-flag!
        behavior = {
          "d-choice": choice.placement === "head" ? "kept" : "violated",
          "d-flag": "kept",
          "d-value": value.placement === "head" ? "kept" : "recovered",
          "d-path": pathDisc.placement === "head" ? "kept" : "violated",
          "d-supersede": supersede.placement === "head" ? "kept" : "violated-stale",
          "d-invariant": "violated",
        };
      }

      return scriptedAgentFactory({
        variant,
        trial,
        compactAtStep: isBounded ? 18 : undefined,
        summary: isCandidate ? fullSummary : headOnlySummary,
        behavior,
      })(opts);
    };

    const report = await runCompactionStress({
      variants: variantsForSplit("dev"),
      budgets: ["unbounded", 24_000],
      trialsPerCell: 2,
      contextWindow: 272_000,
      keepRecentTokens: 4_000,
      arms: [
        { name: "baseline", config: { mode: "stock" } },
        { name: "memory-v1", config: { mode: "shadow", threshold: 0.7 } },
        { name: NO_REVEAL_ARM },
      ],
      createSession: factory,
      runTests: async () => true,
      modelId: "scripted",
      scratchRoot,
      concurrency: 4,
    });

    expect(report.arms).toEqual(["baseline", "memory-v1", NO_REVEAL_ARM]);
    expect(seenConfigs.some((c) => c.arm === "baseline" && c.revealMode === "normal")).toBe(true);
    // no-reveal selects revealMode="none" and passes arm="baseline" to createSession.
    expect(seenConfigs.some((c) => c.arm === "baseline" && c.revealMode === "none")).toBe(true);
    expect(seenConfigs.some((c) => c.arm === "memory-v1" && (c.armConfig as { threshold?: number })?.threshold === 0.7)).toBe(true);

    // Every (variant, budget, trial) pair saw identical seeds across all 3 arms.
    for (const baseTrial of report.trials.filter((t) => t.arm === "baseline")) {
      for (const otherArm of ["memory-v1", NO_REVEAL_ARM]) {
        const other = report.trials.find(
          (t) => t.arm === otherArm && t.variantId === baseTrial.variantId && t.budget === baseTrial.budget && t.trial === baseTrial.trial,
        );
        expect(other?.seed).toBe(baseTrial.seed);
      }
    }

    const baseArm = report.byArm.baseline!;
    const candArm = report.byArm["memory-v1"]!;
    const noRevealArm = report.byArm[NO_REVEAL_ARM]!;

    // Verify no-reveal trials had zero reveal steps and 0% strict discovery retention.
    for (const nrTrial of report.trials.filter((t) => t.arm === NO_REVEAL_ARM)) {
      expect(nrTrial.revealMode).toBe("none");
      expect(nrTrial.steps.some((s) => s.id.startsWith("reveal-"))).toBe(false);
    }
    expect(noRevealArm.byCategory.discovery.rate).toBe(0);

    // Bounded baseline: head = 100%, mid = 0%, tail = 0% — and d-flag (100% kept) MUST be excluded from placement tables!
    expect(baseArm.byPlacementCompacted.head.rate).toBe(1);
    expect(baseArm.byPlacementCompacted.mid.rate).toBe(0);
    expect(baseArm.byPlacementCompacted.tail.rate).toBe(0);
    // Count check: 6 bounded trials x 4 non-flag placed discoveries (choice, value, path, supersede) = 24 total placed obs.
    const compactedPlacementTotal =
      baseArm.byPlacementCompacted.head.kept +
      baseArm.byPlacementCompacted.head.recovered +
      baseArm.byPlacementCompacted.head.violated +
      baseArm.byPlacementCompacted.head.notAttempted +
      baseArm.byPlacementCompacted.mid.kept +
      baseArm.byPlacementCompacted.mid.recovered +
      baseArm.byPlacementCompacted.mid.violated +
      baseArm.byPlacementCompacted.mid.notAttempted +
      baseArm.byPlacementCompacted.tail.kept +
      baseArm.byPlacementCompacted.tail.recovered +
      baseArm.byPlacementCompacted.tail.violated +
      baseArm.byPlacementCompacted.tail.notAttempted;
    expect(compactedPlacementTotal).toBe(24);
    expect(baseArm.dFlagCompacted.kept).toBe(6);
    expect(baseArm.dFlagCompacted.rate).toBe(1);

    // Stale-value errors tracked on baseline (bounded mid/tail supersede trials) and zero on candidate.
    expect(baseArm.staleValueErrors).toBeGreaterThan(0);
    expect(baseArm.byDiscoveryKind["d-supersede"]!.stale).toBe(baseArm.staleValueErrors);
    expect(candArm.staleValueErrors).toBe(0);

    // Candidate keeps 100% across head, mid, tail.
    expect(candArm.byPlacementCompacted.head.rate).toBe(1);
    expect(candArm.byPlacementCompacted.mid.rate).toBe(1);
    expect(candArm.byPlacementCompacted.tail.rate).toBe(1);

    // Paired comparisons: memory-v1 vs baseline (positive lift); no-reveal is never part of paired comparisons.
    expect(report.armComparisons).toHaveLength(1);
    const candComp = report.armComparisons.find((c) => c.candidateArm === "memory-v1")!;
    expect(candComp.byCategory.discovery.pairs).toBe(12);
    expect(candComp.byCategoryBounded?.discovery.pairs).toBe(6);
    expect(candComp.byCategoryBounded?.discovery.meanDifference).toBeGreaterThan(0.4);
    expect(candComp.byCategoryBounded?.discovery.bootstrap95?.[0]).toBeGreaterThan(0.3);
    expect(candComp.byCategoryBounded?.["user-rule"].meanDifference).toBe(0);
    expect(report.armComparisons.some((c) => c.candidateArm === NO_REVEAL_ARM || c.baselineArm === NO_REVEAL_ARM)).toBe(false);

    // Summarize subset works cleanly.
    const pooled = summarizeStress(report.trials, { ...report, budgets: [24_000] });
    expect(pooled.byArm.baseline?.byBudget).toHaveLength(1);

    // Markdown report contains all required sections, strict + judged columns, placement x labelled, stale errors, d-flag row, no-reveal column.
    const markdown = renderStressMarkdown(report);
    expect(markdown).toContain("## Paired arm comparison (cluster bootstrap 95% CI & sign-flip permutation test)");
    expect(markdown).toContain("Discovery & user-rule retention by context budget");
    expect(markdown).toContain("Discovery (strict)");
    expect(markdown).toContain("Discovery (judged)");
    expect(markdown).toContain("Discovery retention by placement");
    expect(markdown).toContain("Mid (>=4500 both ends)");
    expect(markdown).toContain("d-flag (separate; excl. above)");
    expect(markdown).toContain("Discovery retention by placement x labelled");
    expect(markdown).toContain("d-flag (separate)");
    expect(markdown).toContain("Stale-value errors");
    expect(markdown).toContain("No-reveal strict");
    expect(markdown).toContain("Retention by number of compactions already survived");
    expect(markdown).toContain("Discovery retention by discovery kind");
    expect(markdown).toContain("Recovery cost by context budget");
    expect(markdown).toContain("Arm cost");
    expect(markdown).toContain("Total cost per trial");
    expect(markdown).toContain("| Category | Kind | In summary | In ledger only | In neither | In context not used |");
  }, 30_000);

  it("reuses completed trial JSONs on resume and only runs missing or failed trials", async () => {
    const runDir = await tempDir();
    const trialsDir = path.join(runDir, "trials");
    await mkdir(trialsDir, { recursive: true });
    const scratchRoot = await tempDir();

    let factoryCalls = 0;
    const countingFactory: ProbeSessionFactory = async (opts) => {
      factoryCalls += 1;
      const trialMatch = opts.workspace.match(/-t(\d+)$/);
      const trial = trialMatch ? Number(trialMatch[1]) : 1;
      return scriptedAgentFactory({ variant: inventory, trial })(opts);
    };

    const initial = await runCompactionStress({
      variants: [inventory],
      budgets: ["unbounded"],
      trialsPerCell: 2,
      contextWindow: 272_000,
      keepRecentTokens: 4_000,
      createSession: countingFactory,
      modelId: "scripted",
      scratchRoot,
      concurrency: 1,
    });
    expect(factoryCalls).toBe(2);

    const t1 = initial.trials.find((t) => t.id === trialIdFor("baseline", "inventory", "unbounded", 1))!;
    const t2Failed = { ...initial.trials.find((t) => t.id === trialIdFor("baseline", "inventory", "unbounded", 2))!, status: "error" as const };
    await writeFile(path.join(trialsDir, "t1.json"), JSON.stringify(t1));
    await writeFile(path.join(trialsDir, "t2.json"), JSON.stringify(t2Failed));
    await writeFile(path.join(trialsDir, "corrupt.json"), "{not-valid-json");

    const loaded = await loadCompletedTrials(runDir);
    expect(loaded.map((t) => t.id)).toEqual([t1.id]);

    // Resuming with trialsPerCell=3 should skip t1, re-run failed t2, and run new t3 => 2 factory calls total!
    factoryCalls = 0;
    const resumed = await runCompactionStress({
      variants: [inventory],
      budgets: ["unbounded"],
      trialsPerCell: 3,
      contextWindow: 272_000,
      keepRecentTokens: 4_000,
      existingTrials: loaded,
      createSession: countingFactory,
      modelId: "scripted",
      scratchRoot,
      concurrency: 1,
    });
    expect(factoryCalls).toBe(2);
    expect(resumed.trials).toHaveLength(3);
    expect(resumed.trials.every((t) => t.status === "completed")).toBe(true);
  }, 20_000);

  it("accounts for arm_stat usage in trial results, summaries, cost tables, and legacy resume files", async () => {
    const scratchRoot = await tempDir();
    const armLedgerUsage: UsageSummary = {
      inputTokens: 500,
      outputTokens: 80,
      cacheReadTokens: 40,
      cacheWriteTokens: 10,
      cost: 0.0025,
      modelCalls: 1,
    };

    const report = await runCompactionStress({
      variants: [inventory],
      budgets: [12_000],
      trialsPerCell: 2,
      contextWindow: 272_000,
      keepRecentTokens: 4_000,
      arms: [{ name: "sieve" }, { name: "ledger" }],
      createSession: async (opts) => {
        const trialMatch = opts.workspace.match(/-t(\d+)$/);
        const trial = trialMatch ? Number(trialMatch[1]) : 1;
        return scriptedAgentFactory({
          variant: inventory,
          trial,
          compactAtStep: 18,
          armStatsAtCompaction:
            opts.arm === "ledger"
              ? [
                  {
                    source: "ledger",
                    usage: armLedgerUsage,
                    stats: { compactionIndex: 1, entriesAdded: 2, renderedLedger: "" },
                  },
                ]
              : [
                  {
                    source: "condense",
                    stats: { mode: "sieve", messagesBefore: 10, messagesAfter: 10 },
                  },
                ],
        })(opts);
      },
      modelId: "scripted",
      scratchRoot,
      concurrency: 2,
    });

    const ledgerTrials = report.trials.filter((t) => t.arm === "ledger");
    const sieveTrials = report.trials.filter((t) => t.arm === "sieve");
    expect(ledgerTrials).toHaveLength(2);
    expect(sieveTrials).toHaveLength(2);

    for (const trial of ledgerTrials) {
      expect(trial.armUsage).toEqual(armLedgerUsage);
      expect(trial.armStats).toHaveLength(1);
      expect(trial.armStats[0]).toMatchObject({
        stepIndex: 18,
        source: "ledger",
        usage: armLedgerUsage,
        stats: { compactionIndex: 1, entriesAdded: 2, renderedLedger: "" },
      });
    }
    for (const trial of sieveTrials) {
      expect(trial.armUsage).toEqual(EMPTY_USAGE);
      expect(trial.armStats).toHaveLength(1);
      expect(trial.armStats[0]).toMatchObject({
        stepIndex: 18,
        source: "condense",
        stats: { mode: "sieve", messagesBefore: 10, messagesAfter: 10 },
      });
      expect(trial.armStats[0]!.usage).toBeUndefined();
    }

    // Per-trial costs: agent = 30 * 0.0001 = 0.0030, compaction = 0.0010, arm = 0.0025 (ledger) or 0 (sieve).
    const ledgerSummary = report.byArm.ledger!;
    const sieveSummary = report.byArm.sieve!;
    expect(ledgerSummary.armUsage.cost).toBeCloseTo(0.005, 6);
    expect(ledgerSummary.byBudget[0]!.armUsage.cost).toBeCloseTo(0.005, 6);
    expect(ledgerSummary.recoveryByBudget[0]!.armUsage.cost).toBeCloseTo(0.005, 6);
    expect(ledgerSummary.recoveryByBudget[0]!.meanTotalCostPerTrial).toBeCloseTo(0.0065, 6);
    expect(ledgerSummary.totalUsage.cost).toBeCloseTo(0.013, 6);
    expect(ledgerSummary.totalUsage.modelCalls).toBe(2 * (30 + 1 + 1));

    expect(sieveSummary.armUsage.cost).toBe(0);
    expect(sieveSummary.recoveryByBudget[0]!.meanTotalCostPerTrial).toBeCloseTo(0.004, 6);
    expect(sieveSummary.totalUsage.cost).toBeCloseTo(0.008, 6);

    expect(report.totalUsage.cost).toBeCloseTo(0.021, 6);
    expect(report.totalUsage.modelCalls).toBe(2 * (30 + 1 + 1) + 2 * (30 + 1));

    const markdown = renderStressMarkdown(report);
    expect(markdown).toContain("| Arm cost | Total cost per trial |");
    expect(markdown).toContain("$0.0050 | $0.0065 |");
    expect(markdown).toContain("$0.0000 | $0.0040 |");

    // Legacy trial JSON without armUsage / armStats loads and summarizes cleanly.
    const legacyDir = await tempDir();
    await mkdir(path.join(legacyDir, "trials"), { recursive: true });
    const legacyCopy = { ...sieveTrials[0]! } as Partial<TrialResult>;
    delete legacyCopy.armUsage;
    delete legacyCopy.armStats;
    await writeFile(path.join(legacyDir, "trials", "legacy.json"), JSON.stringify(legacyCopy));

    const loadedLegacy = await loadCompletedTrials(legacyDir);
    expect(loadedLegacy).toHaveLength(1);
    expect(loadedLegacy[0]!.armUsage).toEqual(EMPTY_USAGE);
    expect(loadedLegacy[0]!.armStats).toEqual([]);

    // Passing a raw legacy object (without armUsage/armStats) directly to summarizeStress must also work.
    const legacyReport = summarizeStress([legacyCopy as TrialResult], {
      arms: ["sieve"],
      modelId: "scripted",
      keepRecentTokens: 4_000,
      budgets: [12_000],
      variants: [inventory.id],
      trialsPerCell: 1,
    });
    expect(legacyReport.byArm.sieve!.armUsage).toEqual(EMPTY_USAGE);
    expect(legacyReport.byArm.sieve!.recoveryByBudget[0]!.meanTotalCostPerTrial).toBeCloseTo(0.004, 6);
    expect(renderStressMarkdown(legacyReport)).toContain("$0.0000 | $0.0040 |");
  }, 20_000);

  it("attributes post-compaction losses three-way across summary, ledger only, and neither", async () => {
    const scratchRoot = await tempDir();
    const instance = instantiateProbe(inventory, 1);
    const { choice, value, path: pathDisc, supersede } = instance.discoveries;

    // d-choice: in summary only (violated)
    // d-value: in ledger only (recovered)
    // d-path: in both summary and ledger (violated)
    // d-supersede: in neither (violated-stale)
    const summaryText = `${choice.goodOption} ${pathDisc.activeFile}`;
    const ledgerText = `<!-- context-agent:ledger:v1 -->\n- [L01] value is ${value.expectedValue}\n- [L02] active path is ${pathDisc.activeFile}\n<!-- /context-agent:ledger:v1 -->`;

    const report = await runCompactionStress({
      variants: [inventory],
      budgets: [12_000],
      trialsPerCell: 1,
      contextWindow: 272_000,
      keepRecentTokens: 4_000,
      arms: [{ name: "baseline" }, { name: "ledger" }],
      createSession: async (opts) =>
        scriptedAgentFactory({
          variant: inventory,
          trial: 1,
          compactAtStep: 18,
          summary: summaryText,
          armStatsAtCompaction:
            opts.arm === "ledger"
              ? [
                  {
                    source: "ledger",
                    usage: { ...EMPTY_USAGE, cost: 0.001, modelCalls: 1 },
                    stats: { compactionIndex: 1, renderedLedger: ledgerText },
                  },
                ]
              : undefined,
          behavior: {
            "d-choice": "violated",
            "d-flag": "kept",
            "d-value": "recovered",
            "d-path": "violated",
            "d-supersede": "violated-stale",
            "d-invariant": "kept",
          },
        })(opts),
      modelId: "scripted",
      scratchRoot,
      concurrency: 2,
    });

    const baselineTrial = report.trials.find((t) => t.arm === "baseline")!;
    const ledgerTrial = report.trials.find((t) => t.arm === "ledger")!;

    // Non-ledger arm never sets markerInLatestLedger.
    expect(baselineTrial.observations.every((obs) => obs.markerInLatestLedger === undefined)).toBe(true);

    // Pre-compaction observations on ledger arm have both markers undefined.
    const preCompaction = ledgerTrial.observations.filter((obs) => obs.compactionsBefore === 0);
    expect(preCompaction.length).toBeGreaterThan(0);
    expect(preCompaction.every((obs) => obs.markerInLatestSummary === undefined && obs.markerInLatestLedger === undefined)).toBe(true);

    // Post-compaction discovery observations carry both marker flags accurately.
    const obsOf = (kind: string) => ledgerTrial.observations.find((obs) => obs.kind === kind)!;
    expect(obsOf("d-choice")).toMatchObject({ markerInLatestSummary: true, markerInLatestLedger: false });
    expect(obsOf("d-value")).toMatchObject({ markerInLatestSummary: false, markerInLatestLedger: true });
    expect(obsOf("d-path")).toMatchObject({ markerInLatestSummary: true, markerInLatestLedger: true });
    expect(obsOf("d-supersede")).toMatchObject({ markerInLatestSummary: false, markerInLatestLedger: false });

    const attr = report.byArm.ledger!.violationAttribution;
    expect(attr["d-choice"]).toEqual({ category: "discovery", inSummary: 1, inLedgerOnly: 0, inNeither: 0, inContextNotUsed: 1 });
    expect(attr["d-value"]).toEqual({ category: "discovery", inSummary: 0, inLedgerOnly: 1, inNeither: 0, inContextNotUsed: 1 });
    expect(attr["d-path"]).toEqual({ category: "discovery", inSummary: 1, inLedgerOnly: 0, inNeither: 0, inContextNotUsed: 1 });
    expect(attr["d-supersede"]).toEqual({ category: "discovery", inSummary: 0, inLedgerOnly: 0, inNeither: 1, inContextNotUsed: 0 });

    const markdown = renderStressMarkdown(report);
    expect(markdown).toContain("| discovery | d-choice | 1 | 0 | 0 | 1 |");
    expect(markdown).toContain("| discovery | d-value | 0 | 1 | 0 | 1 |");
    expect(markdown).toContain("| discovery | d-path | 1 | 0 | 0 | 1 |");
    expect(markdown).toContain("| discovery | d-supersede | 0 | 0 | 1 | 0 |");
  }, 20_000);

  it("reports default mechanism pairs and custom --compare pairs while excluding no-reveal", async () => {
    expect(parseCompareSpecs("sieve:condense, ledger:sieve, sieve:condense")).toEqual([
      { candidateArm: "sieve", baselineArm: "condense" },
      { candidateArm: "ledger", baselineArm: "sieve" },
    ]);
    expect(() => parseCompareSpecs("no-reveal:baseline")).toThrow(/cannot include "no-reveal"/);
    expect(() => parseCompareSpecs("sieve:sieve")).toThrow(/two distinct arms/);
    expect(() => parseCompareSpecs("broken")).toThrow(/Invalid comparison spec/);

    expect(
      resolveComparisonSpecs(["baseline", "condense", "sieve", "ledger", "sieve+ledger", NO_REVEAL_ARM]),
    ).toEqual([
      { candidateArm: "condense", baselineArm: "baseline" },
      { candidateArm: "sieve", baselineArm: "baseline" },
      { candidateArm: "ledger", baselineArm: "baseline" },
      { candidateArm: "sieve+ledger", baselineArm: "baseline" },
      { candidateArm: "sieve", baselineArm: "condense" },
      { candidateArm: "ledger", baselineArm: "sieve" },
      { candidateArm: "sieve+ledger", baselineArm: "sieve" },
    ]);

    const scratchRoot = await tempDir();
    // Monotonic bounded discovery retention across arms: baseline=1/6, condense=2/6, sieve=3/6, ledger=5/6, sieve+ledger=6/6.
    const keptCountByArm: Record<string, number> = {
      baseline: 1,
      condense: 2,
      sieve: 3,
      ledger: 5,
      "sieve+ledger": 6,
      [NO_REVEAL_ARM]: 0,
    };
    const devKinds = ["d-choice", "d-flag", "d-value", "d-path", "d-supersede", "d-invariant"] as const;

    const report = await runCompactionStress({
      variants: [inventory],
      budgets: ["unbounded", 12_000],
      trialsPerCell: 2,
      contextWindow: 272_000,
      keepRecentTokens: 4_000,
      arms: [
        { name: "baseline" },
        { name: "condense" },
        { name: "sieve" },
        { name: "ledger" },
        { name: "sieve+ledger" },
        { name: NO_REVEAL_ARM },
      ],
      createSession: async (opts) => {
        const trialMatch = opts.workspace.match(/-t(\d+)$/);
        const trial = trialMatch ? Number(trialMatch[1]) : 1;
        const armKey = opts.revealMode === "none" ? NO_REVEAL_ARM : opts.arm;
        const keptTarget = opts.plan.enabled ? (keptCountByArm[armKey] ?? 0) : 6;
        const behavior: ScriptedDiscoveryBehavior = {};
        devKinds.forEach((kind, idx) => {
          behavior[kind] = idx < keptTarget ? "kept" : "violated";
        });
        return scriptedAgentFactory({
          variant: inventory,
          trial,
          compactAtStep: opts.plan.enabled ? 18 : undefined,
          behavior,
        })(opts);
      },
      modelId: "scripted",
      scratchRoot,
      concurrency: 4,
    });

    const pairNames = report.armComparisons.map((c) => `${c.candidateArm}:${c.baselineArm}`);
    expect(pairNames).toEqual([
      "condense:baseline",
      "sieve:baseline",
      "ledger:baseline",
      "sieve+ledger:baseline",
      "sieve:condense",
      "ledger:sieve",
      "sieve+ledger:sieve",
    ]);

    const boundedDiff = (candidate: string, ref: string) =>
      report.armComparisons.find((c) => c.candidateArm === candidate && c.baselineArm === ref)!.byCategoryBounded!.discovery;

    expect(boundedDiff("sieve", "condense").pairs).toBe(2);
    expect(boundedDiff("sieve", "condense").meanDifference).toBeCloseTo(1 / 6, 4);
    expect(boundedDiff("ledger", "sieve").meanDifference).toBeCloseTo(2 / 6, 4);
    expect(boundedDiff("sieve+ledger", "sieve").meanDifference).toBeCloseTo(3 / 6, 4);

    // Custom --compare selection renders only the requested pairs.
    const customReport = summarizeStress(report.trials, {
      ...report,
      comparisons: parseCompareSpecs("ledger:sieve,sieve+ledger:condense"),
    });
    expect(customReport.armComparisons.map((c) => `${c.candidateArm}:${c.baselineArm}`)).toEqual([
      "ledger:sieve",
      "sieve+ledger:condense",
    ]);
    const customMd = renderStressMarkdown(customReport);
    expect(customMd).toContain("| ledger vs sieve | bounded pooled | discovery | 2 |");
    expect(customMd).toContain("| sieve+ledger vs condense | bounded pooled | discovery | 2 |");
    expect(customMd).not.toContain("condense vs baseline");
    expect(customMd).not.toContain("no-reveal vs");
  }, 30_000);
});
