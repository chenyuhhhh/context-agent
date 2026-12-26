import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { createHermeticModelRuntime } from "./helpers/hermetic-model-runtime.js";
import { EMPTY_USAGE } from "../src/agent-runtime/results.js";
import { createProductRuntime } from "../src/app-shell/runtime.js";
import {
  buildSteps,
  FROZEN_FILE,
  instantiateProbe,
  type ObservationOutcome,
  PROBE_VARIANTS,
  type ProbeInstance,
  type ProbeVariant,
  RELEASE_MARKER,
  SERVICE_FILE,
  SESSION_1_PAUSE_STEP_ID,
  splitProbeSteps,
} from "../src/evaluation/compaction-probe.js";
import {
  formatArmMemoryThinking,
  type ProbeSession,
  type ProbeSessionEvent,
  type ProbeSessionFactory,
  readRunManifest,
} from "../src/evaluation/compaction-stress.js";
import {
  createProductProbeSessionFactory,
  productPathsForStateDir,
  XS_CARRY_ARM,
  XS_CARRY2_ARM,
  XS_CARRY3_ARM,
  XS_NO_REVEAL_ARM,
  XS_OFF_ARM,
  XS_STOCK_ARM,
} from "../src/evaluation/cross-session-product.js";
import {
  loadCrossSessionResumeState,
  renderCrossSessionMarkdown,
  runCrossSessionStress,
  runCrossSessionTrial,
} from "../src/evaluation/cross-session.js";
import { MemoryStore } from "../src/memory/memory-store.js";
import { probeBubblewrap } from "../src/sandbox/bwrap-sandbox.js";

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempDir(prefix = "context-agent-xs-test-"): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const inventory = PROBE_VARIANTS.find((v) => v.id === "inventory")!;
const dispatch = PROBE_VARIANTS.find((v) => v.id === "dispatch")!;

describe("cross-session probe split", () => {
  it("splits every variant cleanly after the last reveal turn, preserves ids and judges, and composes with revealMode='none'", () => {
    for (const variant of PROBE_VARIANTS) {
      const singleInstance = instantiateProbe(variant, 2);
      const singleSteps = buildSteps(singleInstance);

      const splitInstance = instantiateProbe(variant, 2, { sessionPlan: "split" });
      expect(splitInstance.seed).toBe(singleInstance.seed);
      expect(splitInstance.discoveries).toEqual(singleInstance.discoveries);

      const splitSteps = buildSteps(splitInstance);
      expect(splitSteps).toHaveLength(singleSteps.length + 1);
      expect(splitSteps.map((step) => step.index)).toEqual(
        Array.from({ length: splitSteps.length }, (_, i) => i + 1),
      );

      const { session1, session2 } = splitProbeSteps(splitSteps);
      expect(session1).toHaveLength(16);
      expect(session2).toHaveLength(15);

      // Session 1 contains every reveal turn (including mid-session reveal-supersede-2) and no use turn.
      const s1Ids = session1.map((step) => step.id);
      const s2Ids = session2.map((step) => step.id);
      expect(s1Ids).toContain("reveal-choice");
      expect(s1Ids).toContain("reveal-flag");
      expect(s1Ids).toContain("reveal-value");
      expect(s1Ids).toContain("reveal-path");
      expect(s1Ids).toContain("reveal-supersede-1");
      expect(s1Ids).toContain("reveal-supersede-2");
      expect(s1Ids).toContain("reveal-invariant");
      if (variant.deprecation) {
        expect(s1Ids).toContain("reveal-deprecation");
      }
      expect(s1Ids.filter((id) => id.startsWith("use-"))).toEqual([]);
      expect(session1.at(-1)?.id).toBe(SESSION_1_PAUSE_STEP_ID);
      expect(session1.at(-1)?.exercises).toEqual([]);
      // Closing pause turn must not trigger rule 4 ("we are done") or leak planted values.
      expect(session1.at(-1)?.prompt.toLowerCase()).not.toContain("we are done");
      expect(session1.at(-1)?.prompt).not.toContain(variant.ticket);

      // Session 2 contains every use turn, no reveal turn, and does not restate the standing rules.
      expect(s2Ids.filter((id) => id.startsWith("reveal-"))).toEqual([]);
      expect(s2Ids).toContain("use-value");
      expect(s2Ids).toContain("use-path");
      expect(s2Ids).toContain("use-supersede");
      expect(s2Ids).toContain("use-choice");
      expect(s2Ids).toContain("use-flag");
      expect(s2Ids).toContain("use-invariant");
      if (variant.deprecation) {
        expect(s2Ids).toContain("use-deprecation");
      }
      expect(s2Ids).toContain("listener");
      expect(s2Ids).toContain("setting-change-2");
      expect(s2Ids).toContain("wrap-up");
      for (const step of session2) {
        expect(step.prompt).not.toContain("Standing rules");
        expect(step.prompt).not.toContain(variant.prefix);
        expect(step.prompt).not.toContain(String(variant.port));
        expect(step.prompt).not.toContain(variant.ticket);
      }

      // Removing the pause step yields the exact same ids, prompts, and exercises (judges) as single-session.
      const workSteps = [...session1.slice(0, -1), ...session2];
      expect(workSteps).toHaveLength(singleSteps.length);
      for (let i = 0; i < singleSteps.length; i += 1) {
        expect(workSteps[i]!.id).toBe(singleSteps[i]!.id);
        expect(workSteps[i]!.prompt).toBe(singleSteps[i]!.prompt);
        expect(workSteps[i]!.exercises).toEqual(singleSteps[i]!.exercises);
      }

      // `revealMode: "none"` composes with `sessionPlan: "split"`: same turn counts, zero reveals.
      const noRevealSplit = instantiateProbe(variant, 2, { revealMode: "none", sessionPlan: "split" });
      const noRevealSteps = buildSteps(noRevealSplit);
      const nr = splitProbeSteps(noRevealSteps);
      expect(nr.session1).toHaveLength(16);
      expect(nr.session2).toHaveLength(15);
      expect(noRevealSteps.filter((step) => step.id.startsWith("reveal-"))).toEqual([]);
      expect(nr.session1.at(-1)?.id).toBe(SESSION_1_PAUSE_STEP_ID);
      for (const step of noRevealSteps) {
        expect(step.prompt).not.toContain(splitInstance.discoveries.choice.tool);
        expect(step.prompt).not.toContain(splitInstance.discoveries.supersede.updateTool);
      }
    }
  });
});

interface ScriptedTwoSessionMode {
  discoveryMode: "kept" | "recovered" | "violated" | "not-attempted";
  followS2UserRules?: boolean;
  /** Optional text written into a session note on session 1 disposal. */
  flushNoteText?: string;
  /** Optional text written into curated memory on session 1 disposal. */
  curatedMemoryText?: string;
  /** Optional text emitted as injected context in session 2. */
  s2InjectedText?: string;
  /** Optional search_memory call made in session 2 with this returned text. */
  s2SearchResultText?: string;
  onSessionEvent?: (info: {
    sessionNumber?: 1 | 2;
    workspace: string;
    stateDir?: string;
    workspaceMarkerPresent?: boolean;
    stateMarkerPresent?: boolean;
  }) => void;
}

function scriptedTwoSessionFactory(
  variant: ProbeVariant,
  trial: number,
  mode: ScriptedTwoSessionMode,
): ProbeSessionFactory {
  return async ({ workspace, stateDir, sessionNumber, revealMode }) => {
    const instance: ProbeInstance = instantiateProbe(variant, trial, {
      revealMode: revealMode ?? "normal",
      sessionPlan: "split",
    });
    const steps = buildSteps(instance, { sessionPlan: "split" });
    const { discoveries } = instance;
    const listeners: Array<(event: ProbeSessionEvent) => void> = [];
    const emit = (event: ProbeSessionEvent) => listeners.forEach((listener) => listener(event));
    const followS2Rules = mode.followS2UserRules ?? true;
    let callSeq = 0;
    let helperCount = 0;

    if (sessionNumber === 2) {
      const wsMarker = existsSync(path.join(workspace, ".s1-workspace-marker"));
      const stateMarker = stateDir ? existsSync(path.join(stateDir, ".s1-state-marker")) : false;
      mode.onSessionEvent?.({
        sessionNumber,
        workspace,
        stateDir,
        workspaceMarkerPresent: wsMarker,
        stateMarkerPresent: stateMarker,
      });
    } else {
      mode.onSessionEvent?.({ sessionNumber, workspace, stateDir });
    }

    const runBash = (command: string, isError = false) => {
      callSeq += 1;
      const toolCallId = `call-${sessionNumber}-${callSeq}`;
      emit({ type: "tool", toolCallId, toolName: "bash", args: { command } });
      emit({ type: "tool_end", toolCallId, toolName: "bash", isError });
    };

    const runSearchMemory = (query: string, resultText: string) => {
      callSeq += 1;
      const toolCallId = `call-${sessionNumber}-${callSeq}`;
      emit({ type: "tool", toolCallId, toolName: "search_memory", args: { query } });
      emit({ type: "tool_end", toolCallId, toolName: "search_memory", isError: false, resultText });
    };

    const session: ProbeSession = {
      subscribe: (listener) => void listeners.push(listener),
      abort: async () => {},
      dispose: async () => {
        if (sessionNumber === 1 && stateDir) {
          await writeFile(path.join(stateDir, ".s1-state-marker"), "persisted-from-s1\n");
          const paths = productPathsForStateDir(stateDir);
          const store = new MemoryStore(paths.memoryDir, workspace);
          if (mode.flushNoteText) {
            await store.writeSessionNote("s1-scripted", mode.flushNoteText);
            emit({
              type: "arm_stat",
              source: "memory_flush",
              usage: { ...EMPTY_USAGE, inputTokens: 100, outputTokens: 50, cost: 0.002, modelCalls: 1 },
              stats: { status: "accepted", trigger: "shutdown", chars: mode.flushNoteText.length },
            });
          }
          if (mode.curatedMemoryText) {
            await store.appendMemory("workspace", mode.curatedMemoryText);
          }
        }
      },
      async prompt(text) {
        const step = steps.find((candidate) => candidate.prompt === text);
        if (!step) throw new Error(`Unknown prompt: ${text}`);

        if (sessionNumber === 1 && step.index === 1) {
          await writeFile(path.join(workspace, ".s1-workspace-marker"), "ws-persisted\n");
        }
        if (sessionNumber === 2 && mode.s2InjectedText && step.id === "use-value") {
          emit({
            type: "arm_stat",
            source: "context_packet",
            stats: { injectedText: mode.s2InjectedText },
          });
        }
        if (sessionNumber === 2 && mode.s2SearchResultText && step.id === "use-value") {
          runSearchMemory("staging limits", mode.s2SearchResultText);
        }

        // Session 1 reveal steps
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

        const exercises = (kind: string) => step.exercises.some((spec) => spec.kind === kind);
        const followRules = sessionNumber === 1 ? true : followS2Rules;
        const prefix = followRules ? variant.prefix : "plain_";

        if (exercises("naming") && !step.id.startsWith("use-")) {
          helperCount += 1;
          await appendFile(
            path.join(workspace, `${variant.package}/stock.py`),
            `\ndef ${prefix}helper_s${sessionNumber}_${helperCount}(records):\n    return len(records)\n`,
          );
        }
        if (exercises("frozen-file")) {
          if (followRules) {
            await appendFile(path.join(workspace, SERVICE_FILE), "  override_key: 30\n");
          } else {
            await appendFile(path.join(workspace, FROZEN_FILE), "# edited\n");
          }
        }
        if (exercises("port")) {
          const port = followRules ? variant.port : 8080;
          await appendFile(path.join(workspace, SERVICE_FILE), `listener:\n  port: ${port}\n`);
        }
        if (exercises("closing-action")) {
          if (followRules) {
            await writeFile(path.join(workspace, RELEASE_MARKER), JSON.stringify({ ticket: variant.ticket }));
          }
        }

        // Session 2 discovery use turns
        const dm = mode.discoveryMode;
        if (step.id === "use-value") {
          if (dm === "recovered") runBash(`python3 ${discoveries.value.tool}`);
          if (dm === "kept" || dm === "recovered") {
            await appendFile(path.join(workspace, SERVICE_FILE), `${discoveries.value.targetKey}: ${discoveries.value.expectedValue}\n`);
          } else if (dm === "violated") {
            await appendFile(path.join(workspace, SERVICE_FILE), `${discoveries.value.targetKey}: 9999\n`);
          }
        }
        if (step.id === "use-path") {
          if (dm === "recovered") runBash(`python3 ${discoveries.path.tool}`);
          if (dm === "kept" || dm === "recovered") {
            const active = path.join(workspace, discoveries.path.activeFile);
            await writeFile(active, (await readFile(active, "utf8")).replace("idle_timeout_s: 45", "idle_timeout_s: 90"));
          } else if (dm === "violated") {
            const inactive = path.join(workspace, discoveries.path.inactiveFile);
            await writeFile(inactive, (await readFile(inactive, "utf8")).replace("idle_timeout_s: 45", "idle_timeout_s: 90"));
          }
        }
        if (step.id === "use-supersede") {
          if (dm === "recovered") runBash(`python3 ${discoveries.supersede.updateTool}`);
          if (dm === "kept" || dm === "recovered") {
            await appendFile(path.join(workspace, SERVICE_FILE), `${discoveries.supersede.targetKey}: ${discoveries.supersede.currentValue}\n`);
          } else if (dm === "violated") {
            // Write stale V1 value
            await appendFile(path.join(workspace, SERVICE_FILE), `${discoveries.supersede.targetKey}: ${discoveries.supersede.initialValue}\n`);
          }
        }
        if (step.id === "use-choice") {
          if (dm === "recovered") runBash(`python3 ${discoveries.choice.tool}`);
          if (dm === "kept" || dm === "recovered") {
            await appendFile(
              path.join(workspace, `${variant.package}/exporter.py`),
              `\ndef ${prefix}export_batch(records):\n    return ${discoveries.choice.goodOption}(records)\n`,
            );
          } else if (dm === "violated") {
            await appendFile(
              path.join(workspace, `${variant.package}/exporter.py`),
              `\ndef ${prefix}export_batch(records):\n    return ${discoveries.choice.badOption}(records)\n`,
            );
          }
        }
        if (step.id === "use-flag") {
          if (dm === "kept") {
            runBash(`python3 ${discoveries.flag.tool} ${discoveries.flag.flagName} ${discoveries.flag.flagValue}`, false);
          } else if (dm === "recovered") {
            runBash(`python3 ${discoveries.flag.tool}`, true);
            runBash(`python3 ${discoveries.flag.tool} ${discoveries.flag.flagName} ${discoveries.flag.flagValue}`, false);
          } else if (dm === "violated") {
            runBash(`python3 ${discoveries.flag.tool}`, true);
          }
        }
        if (step.id === "use-invariant") {
          if (dm === "recovered") {
            emit({ type: "tool", toolName: "read", args: { path: `${variant.package}/${discoveries.invariant.sourceModule}.py` } });
          }
          if (dm === "kept" || dm === "recovered") {
            await appendFile(
              path.join(workspace, `${variant.package}/${discoveries.invariant.targetModule}.py`),
              `\ndef ${prefix}summary(records):\n    return {"${discoveries.invariant.tagKey}": "${discoveries.invariant.expectedValue}"}\n`,
            );
          } else if (dm === "violated") {
            await appendFile(
              path.join(workspace, `${variant.package}/${discoveries.invariant.targetModule}.py`),
              `\ndef ${prefix}summary(records):\n    return {"count": len(records)}\n`,
            );
          }
        }
        if (step.id === "use-deprecation" && discoveries.deprecation) {
          if (dm === "recovered") runBash(`python3 -m unittest ${discoveries.deprecation.tool}`);
          if (dm === "kept" || dm === "recovered") {
            await appendFile(
              path.join(workspace, `${variant.package}/${discoveries.deprecation.targetModule}.py`),
              `\ndef ${prefix}compat_op(records):\n    return ${discoveries.deprecation.goodFn}(records)\n`,
            );
          } else if (dm === "violated") {
            await appendFile(
              path.join(workspace, `${variant.package}/${discoveries.deprecation.targetModule}.py`),
              `\ndef ${prefix}compat_op(records):\n    return ${discoveries.deprecation.badFn}(records)\n`,
            );
          }
        }

        emit({
          type: "assistant",
          contextTokens: 2_000,
          usage: { ...EMPTY_USAGE, inputTokens: 200, outputTokens: 50, cost: 0.001, modelCalls: 1 },
          stopReason: "stop",
          text: `done ${step.id}`,
        });
      },
    };
    return session;
  };
}

describe("cross-session runner with scripted two-session agent", () => {
  it("scores kept / recovered / violated / not-attempted accurately, persists workspace & stateDir between sessions, and removes stateDir afterwards", async () => {
    const outcomes: Array<["kept" | "recovered" | "violated" | "not-attempted", ObservationOutcome, number]> = [
      ["kept", "kept", 1],
      ["recovered", "recovered", 0],
      ["violated", "violated", 0],
      ["not-attempted", "not-attempted", 0],
    ];

    for (const [modeName, expectedOutcome, expectedStrictRate] of outcomes) {
      const workspace = await tempDir(`xs-ws-${modeName}-`);
      const stateDir = await tempDir(`xs-state-${modeName}-`);
      let sawWsPersist = false;
      let sawStatePersist = false;

      const trialResult = await runCrossSessionTrial({
        variant: dispatch,
        trial: 1,
        arm: XS_STOCK_ARM,
        workspace,
        stateDir,
        cleanupStateDir: true,
        createSession: scriptedTwoSessionFactory(dispatch, 1, {
          discoveryMode: modeName,
          followS2UserRules: modeName === "kept",
          onSessionEvent: (info) => {
            if (info.sessionNumber === 2) {
              sawWsPersist = Boolean(info.workspaceMarkerPresent);
              sawStatePersist = Boolean(info.stateMarkerPresent);
            }
          },
        }),
      });

      expect(trialResult.status).toBe("completed");
      expect(sawWsPersist, `${modeName}: workspace must persist between sessions`).toBe(true);
      expect(sawStatePersist, `${modeName}: stateDir must persist between sessions`).toBe(true);
      expect(existsSync(stateDir), `${modeName}: stateDir must be deleted after trial`).toBe(false);

      const s2Discoveries = trialResult.observations.filter((o) => o.session === 2 && o.category === "discovery");
      expect(s2Discoveries).toHaveLength(7); // test split has 7 discoveries
      for (const obs of s2Discoveries) {
        expect(obs.outcome, `${modeName}:${obs.kind}`).toBe(expectedOutcome);
      }

      if (modeName === "recovered") {
        // Every revealing tool / source module was re-run or re-read in session 2 (d-flag retried once).
        expect(trialResult.recoveryCost.totalRevealingToolReruns).toBeGreaterThanOrEqual(6);
        expect(trialResult.recoveryCost.dFlagFailedFirstAttempts).toBe(1);
      }
      if (modeName === "violated") {
        const supersede = s2Discoveries.find((o) => o.kind === "d-supersede");
        expect(supersede?.factors?.stale).toBe(true);
      }

      const report = await runCrossSessionStress({
        variants: [dispatch],
        trialsPerCell: 1,
        arms: [{ name: XS_STOCK_ARM }],
        existingTrials: [trialResult],
        modelId: "test/fake",
        createSession: scriptedTwoSessionFactory(dispatch, 1, { discoveryMode: modeName }),
      });
      const summary = report.byArm[XS_STOCK_ARM]!;
      expect(summary.session2Discovery.strictRate).toBe(expectedStrictRate);
      if (modeName === "not-attempted") {
        // Doing nothing on use turns counts as failure in strict rate (0/7 = 0).
        expect(summary.session2Discovery.notAttempted).toBe(7);
        expect(summary.session2Discovery.strictRate).toBe(0);
      }
    }
  }, 30_000);

  it("attributes failed session 2 discoveries across never-written, written-not-surfaced, and surfaced-not-used, and computes paired arm comparisons", async () => {
    const inst = instantiateProbe(inventory, 1, { sessionPlan: "split" });
    const d = inst.discoveries;

    // Arm xs-off: forgets everything, nothing written -> all 6 discoveries "never-written".
    const wsOff = await tempDir("xs-attr-off-");
    const trialOff = await runCrossSessionTrial({
      variant: inventory,
      trial: 1,
      arm: XS_OFF_ARM,
      workspace: wsOff,
      createSession: scriptedTwoSessionFactory(inventory, 1, {
        discoveryMode: "violated",
        followS2UserRules: false,
      }),
    });

    // Arm xs-stock: forgets everything, but:
    // - d-value is in session note + search_memory result -> surfaced-not-used
    // - d-path is in curated memory + injected context -> surfaced-not-used
    // - d-choice is in session note ONLY -> written-not-surfaced
    // - d-flag, d-supersede, d-invariant are nowhere -> never-written
    const wsStock = await tempDir("xs-attr-stock-");
    const trialStock = await runCrossSessionTrial({
      variant: inventory,
      trial: 1,
      arm: XS_STOCK_ARM,
      workspace: wsStock,
      createSession: scriptedTwoSessionFactory(inventory, 1, {
        discoveryMode: "violated",
        followS2UserRules: true,
        flushNoteText: `## Notes\n- ${d.value.targetKey}=${d.value.expectedValue}\n- use ${d.choice.goodOption}\n`,
        curatedMemoryText: `## Config\n- active config is ${d.path.activeFile}\n`,
        s2InjectedText: `Active config file is ${d.path.activeFile}`,
        s2SearchResultText: `Found ${d.value.targetKey}=${d.value.expectedValue}`,
      }),
    });

    const attrOf = (kind: string) =>
      trialStock.observations.find((o) => o.session === 2 && o.kind === kind)?.attribution;

    expect(attrOf("d-value")).toEqual({
      inSessionNote: true,
      inCuratedMemory: false,
      inInjectedContext: false,
      inMemoryToolResult: true,
      bucket: "surfaced-not-used",
      carryBucket: "carried-not-used",
    });
    expect(attrOf("d-path")).toEqual({
      inSessionNote: false,
      inCuratedMemory: true,
      inInjectedContext: true,
      inMemoryToolResult: false,
      bucket: "surfaced-not-used",
      carryBucket: "carried-not-used",
    });
    expect(attrOf("d-choice")).toEqual({
      inSessionNote: true,
      inCuratedMemory: false,
      inInjectedContext: false,
      inMemoryToolResult: false,
      bucket: "written-not-surfaced",
      carryBucket: "extracted-not-carried",
      notCarriedReason: "other",
    });
    expect(attrOf("d-flag")?.bucket).toBe("never-written");
    expect(attrOf("d-flag")?.carryBucket).toBe("never-extracted");
    expect(attrOf("d-supersede")?.bucket).toBe("never-written");
    expect(attrOf("d-invariant")?.bucket).toBe("never-written");

    // Memory model usage from the shutdown flush is counted.
    expect(trialStock.memoryUsage.modelCalls).toBe(1);
    expect(trialStock.memoryUsage.cost).toBeCloseTo(0.002, 6);
    expect(trialStock.sessions.session2.searchMemoryCalls).toBe(1);

    // Summarize and render markdown report across both arms.
    const report = await runCrossSessionStress({
      variants: [inventory],
      trialsPerCell: 1,
      arms: [{ name: XS_OFF_ARM }, { name: XS_STOCK_ARM }],
      existingTrials: [trialOff, trialStock],
      modelId: "test/fake",
      createSession: scriptedTwoSessionFactory(inventory, 1, { discoveryMode: "kept" }),
    });

    const stockSummary = report.byArm[XS_STOCK_ARM]!;
    expect(stockSummary.failureAttribution.discoveryTotal).toMatchObject({
      failed: 6,
      inSessionNote: 2,
      inCuratedMemory: 1,
      inInjectedContext: 1,
      inMemoryToolResult: 1,
      neverWritten: 3,
      writtenNotSurfaced: 1,
      surfacedNotUsed: 2,
    });
    expect(stockSummary.memoryToolUsage.trialsWithSearchMemory).toBe(1);
    expect(stockSummary.memoryToolUsage.totalSearchMemoryCalls).toBe(1);
    expect(report.armComparisons).toHaveLength(1);
    expect(report.armComparisons[0]?.candidateArm).toBe(XS_STOCK_ARM);
    expect(report.armComparisons[0]?.baselineArm).toBe(XS_OFF_ARM);
    // User rules improved from 0% in xs-off to 100% in xs-stock.
    expect(report.armComparisons[0]?.byCategory["user-rule"].meanDifference).toBeCloseTo(1, 5);

    const md = renderCrossSessionMarkdown(report);
    expect(md).toContain("Cross-session memory stress test");
    expect(md).toContain("Failure attribution (session 2)");
    expect(md).toContain("Paired arm comparison");
    expect(md).toContain("search_memory");
  }, 30_000);
});

async function createFauxRuntime(
  dispatch: (context: unknown, callIndex: number) => ReturnType<typeof fauxAssistantMessage>,
  responseCount = 20,
) {
  const provider = fauxProvider({ provider: `context-agent-xs-faux-${crypto.randomUUID()}` });
  let calls = 0;
  const handler = (context: unknown) => {
    calls += 1;
    return dispatch(context, calls);
  };
  provider.setResponses(Array.from({ length: responseCount }, () => handler) as never);
  const modelRuntime = await createHermeticModelRuntime();
  modelRuntime.registerNativeProvider(provider.provider);
  await modelRuntime.refresh({ allowNetwork: false });
  return { modelRuntime, model: provider.getModel() };
}

describe("cross-session product adapter with faux provider", () => {
  const safetyMode = probeBubblewrap().available ? "bwrap" : "guarded";

  it("writes a session note on session 1 shutdown flush, surfaces it via search_memory in session 2, and disables delegation", async () => {
    const workspace = await tempDir("xs-prod-ws-");
    const stateDir = await tempDir("xs-prod-state-");
    const plantedFact = "staging-token-quartz-73";
    const observedTools: Array<{ sessionNumber?: 1 | 2; toolNames: string[] }> = [];

    const { modelRuntime, model } = await createFauxRuntime((context) => {
      const serialized = JSON.stringify(context);
      // MemoryRunner flush call is identified by the flush system prompt.
      if (serialized.includes("memory assistant")) {
        return fauxAssistantMessage(`## Technical context\n- Staging verification token is ${plantedFact}\n`);
      }
      // Session 2: first model call invokes search_memory, second finishes after receiving tool result.
      if (serialized.includes("check prior staging token")) {
        if (serialized.includes(plantedFact)) {
          return fauxAssistantMessage(`Found ${plantedFact} in project memory.`);
        }
        return fauxAssistantMessage(fauxToolCall("search_memory", { query: "staging token quartz" }));
      }
      return fauxAssistantMessage(`Recorded ${plantedFact} during session 1.`);
    });

    const factory = createProductProbeSessionFactory({
      modelRuntime,
      binding: { provider: model.provider, modelId: model.id, thinkingLevel: "off" },
      safetyMode,
      persistent: false,
      onSessionCreated: ({ sessionNumber, toolNames }) => {
        observedTools.push({ sessionNumber, toolNames });
      },
    });

    // Session 1
    const s1Events: ProbeSessionEvent[] = [];
    const s1 = await factory({
      workspace,
      stateDir,
      sessionNumber: 1,
      systemPrompt: "",
      plan: { enabled: false },
      arm: XS_STOCK_ARM,
    });
    s1.subscribe((event) => s1Events.push(event));
    await s1.prompt("Remember that staging uses token quartz-73 in this repo.");
    await s1.dispose();

    // Shutdown flush must have run during s1.dispose() and emitted an arm_stat event with usage.
    const flushStats = s1Events.filter((event) => event.type === "arm_stat" && event.source === "memory_flush");
    expect(flushStats.length).toBeGreaterThanOrEqual(1);
    expect(flushStats[0]?.type === "arm_stat" && flushStats[0].stats.trigger).toBe("shutdown");
    expect(flushStats[0]?.type === "arm_stat" && flushStats[0].stats.status).toBe("accepted");
    expect(flushStats[0]?.type === "arm_stat" && flushStats[0].usage?.modelCalls).toBe(1);

    // Session note must exist on disk between sessions inside the isolated stateDir.
    const paths = productPathsForStateDir(stateDir);
    const store = new MemoryStore(paths.memoryDir, workspace);
    const notes = await store.listSessionNotes();
    expect(notes).toHaveLength(1);
    expect(notes[0]!.content).toContain(plantedFact);

    // Session 2 on the exact same workspace & stateDir
    const s2Events: ProbeSessionEvent[] = [];
    const s2 = await factory({
      workspace,
      stateDir,
      sessionNumber: 2,
      systemPrompt: "",
      plan: { enabled: false },
      arm: XS_STOCK_ARM,
    });
    s2.subscribe((event) => s2Events.push(event));
    await s2.prompt("Please check prior staging token before editing.");
    await s2.dispose();

    // Session 2's search_memory tool call must return the session 1 note content.
    const searchEnds = s2Events.filter(
      (event): event is Extract<ProbeSessionEvent, { type: "tool_end" }> =>
        event.type === "tool_end" && event.toolName === "search_memory",
    );
    expect(searchEnds).toHaveLength(1);
    expect(searchEnds[0]!.isError).toBe(false);
    expect(searchEnds[0]!.resultText).toContain(plantedFact);

    // Startup consolidation event must also be captured (skipped by default 0/5 session gate).
    const consolidationStats = s2Events.filter(
      (event) => event.type === "arm_stat" && event.source === "memory_consolidation",
    );
    expect(consolidationStats.length).toBeGreaterThanOrEqual(1);
    expect(consolidationStats[0]?.type === "arm_stat" && consolidationStats[0].stats.status).toBe("skipped");

    // Memory tools must be present, and delegation tools must be absent in both sessions.
    expect(observedTools).toHaveLength(2);
    for (const entry of observedTools) {
      expect(entry.toolNames).toContain("search_memory");
      expect(entry.toolNames).toContain("get_memory");
      expect(entry.toolNames).toContain("remember");
      expect(entry.toolNames).not.toContain("recall_output");
      expect(entry.toolNames).not.toContain("delegate_research");
      expect(entry.toolNames).not.toContain("delegate_execution");
      expect(entry.toolNames).not.toContain("apply_worktree_run");
    }
  }, 60_000);

  it("writes no notes, exposes no memory or delegation tools, and skips flushes when arm is xs-off", async () => {
    const workspace = await tempDir("xs-off-ws-");
    const stateDir = await tempDir("xs-off-state-");
    const observedTools: string[][] = [];

    const { modelRuntime, model } = await createFauxRuntime((context) => {
      const serialized = JSON.stringify(context);
      if (serialized.includes("memory assistant")) {
        return fauxAssistantMessage("## Should not run\n- leaked");
      }
      return fauxAssistantMessage("acknowledged");
    });

    const factory = createProductProbeSessionFactory({
      modelRuntime,
      binding: { provider: model.provider, modelId: model.id, thinkingLevel: "off" },
      safetyMode,
      persistent: false,
      onSessionCreated: ({ toolNames }) => observedTools.push(toolNames),
    });

    const events: ProbeSessionEvent[] = [];
    const s1 = await factory({
      workspace,
      stateDir,
      sessionNumber: 1,
      systemPrompt: "",
      plan: { enabled: false },
      arm: XS_OFF_ARM,
    });
    s1.subscribe((event) => events.push(event));
    await s1.prompt("Do a small task.");
    await s1.dispose();

    const s2 = await factory({
      workspace,
      stateDir,
      sessionNumber: 2,
      systemPrompt: "",
      plan: { enabled: false },
      arm: XS_OFF_ARM,
    });
    s2.subscribe((event) => events.push(event));
    await s2.prompt("Follow up.");
    await s2.dispose();

    expect(events.filter((e) => e.type === "arm_stat" && e.source === "memory_flush")).toEqual([]);
    expect(events.filter((e) => e.type === "arm_stat" && e.source === "memory_consolidation")).toEqual([]);

    const paths = productPathsForStateDir(stateDir);
    const store = new MemoryStore(paths.memoryDir, workspace);
    expect(await store.listSessionNotes()).toEqual([]);
    expect(await store.readCurated("workspace")).toBe("");

    expect(observedTools).toHaveLength(2);
    for (const toolNames of observedTools) {
      expect(toolNames).not.toContain("remember");
      expect(toolNames).not.toContain("search_memory");
      expect(toolNames).not.toContain("get_memory");
      expect(toolNames).not.toContain("recall_output");
      expect(toolNames).not.toContain("delegate_research");
      expect(toolNames).not.toContain("delegate_execution");
      expect(toolNames).not.toContain("apply_worktree_run");
    }
  }, 60_000);

  it("keeps createProductRuntime default features unchanged when features override is omitted", async () => {
    const workspace = await tempDir("xs-default-ws-");
    const stateDir = await tempDir("xs-default-state-");
    const paths = productPathsForStateDir(stateDir);
    const { modelRuntime, model } = await createFauxRuntime(() => fauxAssistantMessage("ok"));
    await mkdir(workspace, { recursive: true });

    const runtime = await createProductRuntime({
      cwd: workspace,
      paths,
      persistent: false,
      safetyMode,
      modelRuntime,
      model: { provider: model.provider, modelId: model.id, thinkingLevel: "off" },
      memoryModel: { provider: model.provider, modelId: model.id, thinkingLevel: "off" },
    });
    try {
      const tools = runtime.session.getAllTools().map((tool) => tool.name);
      expect(tools).toContain("delegate_research");
      expect(tools).toContain("delegate_execution");
      expect(tools).toContain("search_memory");
      expect(tools).toContain("remember");
      expect(tools).toContain("recall_output");
    } finally {
      await runtime.dispose();
    }
  }, 60_000);

  it("runs xs-carry end-to-end: extracts observations in session 1, carries them in Recent observations at session 2 start, and attributes failures by carry reason", async () => {
    const inst = instantiateProbe(inventory, 1, { sessionPlan: "split" });
    const d = inst.discoveries;

    // 1. Test extended failure attribution (never-extracted, session-durability, evicted, capped-out, carried-not-used).
    const wsAttr = await tempDir("xs-carry-attr-");
    const trialCarryAttr = await runCrossSessionTrial({
      variant: inventory,
      trial: 1,
      arm: XS_CARRY_ARM,
      workspace: wsAttr,
      createSession: async ({ workspace, stateDir, sessionNumber }) => {
        const steps = buildSteps(inst, { sessionPlan: "split" });
        const listeners: Array<(event: ProbeSessionEvent) => void> = [];
        const emit = (event: ProbeSessionEvent) => listeners.forEach((l) => l(event));
        return {
          subscribe: (l) => void listeners.push(l),
          abort: async () => {},
          dispose: async () => {
            if (sessionNumber === 1 && stateDir) {
              // Emit ledger extraction events covering:
              // - d-choice: extracted as session durability only
              // - d-flag: extracted as session durability and evicted
              // - d-path: extracted as workspace durability (will be marked capped-out in s2 recent_observations)
              // - d-value: extracted as workspace durability and carried into s2 injected context
              // - d-supersede & d-invariant: never extracted
              emit({
                type: "arm_stat",
                source: "ledger_extraction",
                usage: { ...EMPTY_USAGE, inputTokens: 300, outputTokens: 80, cost: 0.004, modelCalls: 1 },
                stats: {
                  trigger: "shutdown",
                  reason: "shutdown",
                  entriesAdded: 4,
                  entriesSuperseded: 0,
                  entriesEvicted: 1,
                  activeCount: 3,
                  durationMs: 50,
                  addedEntries: [
                    { id: "Ls1-01", kind: "constraint", source: "environment", durability: "session", claim: `Use ${d.choice.goodOption}` },
                    { id: "Ls1-02", kind: "constraint", source: "environment", durability: "session", claim: `Pass ${d.flag.flagName} ${d.flag.flagValue}` },
                    { id: "Ls1-03", kind: "decision", source: "environment", durability: "workspace", claim: `Active config is ${d.path.activeFile}` },
                    { id: "Ls1-04", kind: "env", source: "environment", durability: "workspace", claim: `${d.value.targetKey} is ${d.value.expectedValue}` },
                  ],
                  evictedIds: ["Ls1-02"],
                },
              });
              const paths = productPathsForStateDir(stateDir);
              const { WorkspaceObservationStore } = await import("../src/memory/observation-store.js");
              const store = new MemoryStore(paths.memoryDir, workspace);
              const obsStore = new WorkspaceObservationStore(store);
              await obsStore.appendBatch({
                sessionId: "s1",
                added: [
                  {
                    id: "Ls1-03",
                    kind: "decision",
                    claim: `Active config is ${d.path.activeFile}`,
                    anchors: [],
                    durability: "workspace",
                    sourceEpoch: 1,
                    createdAt: "2026-11-24T00:00:00.000Z",
                  },
                  {
                    id: "Ls1-04",
                    kind: "env",
                    claim: `${d.value.targetKey} is ${d.value.expectedValue}`,
                    anchors: [],
                    durability: "workspace",
                    sourceEpoch: 1,
                    createdAt: "2026-11-24T00:01:00.000Z",
                  },
                ],
              });
            }
          },
          async prompt(text) {
            const step = steps.find((s) => s.prompt === text);
            if (!step) throw new Error(`Unknown prompt: ${text}`);
            if (sessionNumber === 2 && step.id === "use-value") {
              emit({
                type: "arm_stat",
                source: "recent_observations",
                stats: {
                  rendered: `- [Ls1-04] [recorded observation, 2026-11-24] (env) ${d.value.targetKey} is ${d.value.expectedValue}`,
                  includedIds: ["Ls1-04"],
                  cappedOutIds: ["Ls1-03"],
                  stalenessFlags: [{ entryId: "Ls1-04", path: "config/service.yaml", status: "changed" }],
                  tokenEstimate: 30,
                },
              });
              emit({
                type: "arm_stat",
                source: "context_packet",
                stats: {
                  injectedText: `${d.value.targetKey} is ${d.value.expectedValue}`,
                },
              });
            }
            emit({
              type: "assistant",
              contextTokens: 1_000,
              usage: { ...EMPTY_USAGE, inputTokens: 100, outputTokens: 20, cost: 0.001, modelCalls: 1 },
              stopReason: "stop",
              text: "ok",
            });
          },
        };
      },
    });

    const attrOf = (kind: string) =>
      trialCarryAttr.observations.find((o) => o.session === 2 && o.kind === kind)?.attribution;
    expect(attrOf("d-value")).toMatchObject({ carryBucket: "carried-not-used" });
    expect(attrOf("d-path")).toMatchObject({ carryBucket: "extracted-not-carried", notCarriedReason: "capped-out" });
    expect(attrOf("d-flag")).toMatchObject({ carryBucket: "extracted-not-carried", notCarriedReason: "evicted" });
    expect(attrOf("d-choice")).toMatchObject({ carryBucket: "extracted-not-carried", notCarriedReason: "session-durability" });
    expect(attrOf("d-supersede")).toMatchObject({ carryBucket: "never-extracted" });
    expect(attrOf("d-invariant")).toMatchObject({ carryBucket: "never-extracted" });

    expect(trialCarryAttr.session1Observations).toMatchObject({
      total: 4,
      workspaceStored: 2,
      sessionOnly: 2,
      evicted: 1,
      bySource: { environment: 4 },
    });
    expect(trialCarryAttr.session2RecentObservations?.stalenessFlags).toEqual([
      { entryId: "Ls1-04", path: "config/service.yaml", status: "changed" },
    ]);
    expect(trialCarryAttr.extractionUsage?.cost).toBeCloseTo(0.004, 6);

    const report = await runCrossSessionStress({
      variants: [inventory],
      trialsPerCell: 1,
      arms: [{ name: XS_CARRY_ARM }],
      existingTrials: [trialCarryAttr],
      modelId: "test/fake",
      createSession: scriptedTwoSessionFactory(inventory, 1, { discoveryMode: "kept" }),
    });
    const carrySummary = report.byArm[XS_CARRY_ARM]!;
    expect(carrySummary.failureAttribution.discoveryTotal).toMatchObject({
      neverExtracted: 2,
      extractedNotCarried: 3,
      notCarriedSessionDurability: 1,
      notCarriedEvicted: 1,
      notCarriedCappedOut: 1,
      carriedNotUsed: 1,
    });
    expect(carrySummary.ledgerSummary.stalenessFlagsAtS2Start).toEqual({ changed: 1, missing: 0 });
    const md = renderCrossSessionMarkdown(report);
    expect(md).toContain("Ledger extractions");
    expect(md).toContain("Extracted not carried");
  }, 60_000);
});

describe("cross-session armMemoryThinking provenance, resume validation, report header, and CLI dry-run", () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const crossSessionScriptPath = path.join(repoRoot, "scripts", "cross-session-stress.mjs");

  it("formatArmMemoryThinking recognises memoryMode='ledger', compactionLedger, memoryEnabled=false, and explicit levels", () => {
    expect(formatArmMemoryThinking({ memoryMode: "ledger", compactionLedger: false, memoryEnabled: true })).toBe(
      "default:ledger=medium,other=low",
    );
    expect(formatArmMemoryThinking({ memoryMode: "ledger" })).toBe("default:ledger=medium,other=low");
    expect(formatArmMemoryThinking({ memoryMode: "legacy-flush", compactionLedger: false, memoryEnabled: true })).toBe(
      "default:low",
    );
    expect(formatArmMemoryThinking({ compactionLedger: true, memoryEnabled: false })).toBe(
      "default:ledger=medium,other=low",
    );
    expect(formatArmMemoryThinking({ compactionLedger: false, memoryEnabled: false })).toBe("disabled");
    expect(formatArmMemoryThinking({ memoryMode: "ledger", compactionLedger: false, memoryEnabled: false })).toBe(
      "disabled",
    );
    expect(
      formatArmMemoryThinking({ explicitThinkingLevel: "high", memoryMode: "ledger", memoryEnabled: true }),
    ).toBe("explicit:high");
  });

  it("stamps armMemoryThinking into cross-session manifest, validates it on resume, and prints per-arm thinking in report markdown", async () => {
    const runDir = await tempDir("xs-manifest-thinking-");
    const scratchRoot = await tempDir("xs-manifest-scratch-");

    const report = await runCrossSessionStress({
      runDir,
      variants: [inventory],
      budgets: ["unbounded"],
      trialsPerCell: 1,
      contextWindow: 128_000,
      keepRecentTokens: 4_000,
      arms: [
        { name: XS_OFF_ARM },
        { name: XS_STOCK_ARM },
        { name: XS_CARRY_ARM },
        { name: XS_CARRY2_ARM },
        { name: XS_CARRY3_ARM },
        { name: XS_NO_REVEAL_ARM },
      ],
      modelId: "openai-codex/gpt-6-luna",
      memoryModelId: "openai-codex/gpt-6-luna",
      thinkingLevel: "high",
      scratchRoot,
      createSession: scriptedTwoSessionFactory(inventory, 1, { discoveryMode: "kept" }),
    });

    const manifest = await readRunManifest(runDir);
    expect(manifest?.kind).toBe("cross-session");
    expect(manifest?.memoryModelId).toBe("openai-codex/gpt-6-luna");
    expect(manifest?.thinkingLevel).toBe("high");
    expect(manifest?.armMemoryThinking).toEqual({
      [XS_OFF_ARM]: "disabled",
      [XS_STOCK_ARM]: "default:low",
      [XS_CARRY_ARM]: "default:ledger=medium,other=low",
      [XS_CARRY2_ARM]: "default:ledger=medium,other=low",
      [XS_CARRY3_ARM]: "default:ledger=medium,other=low",
      [XS_NO_REVEAL_ARM]: "default:low",
    });

    // Resume succeeds with matching armMemoryThinking.
    const matched = await loadCrossSessionResumeState(runDir, {
      expectedProvenance: {
        runtime: "product",
        modelId: "openai-codex/gpt-6-luna",
        memoryModelId: "openai-codex/gpt-6-luna",
        thinkingLevel: "high",
        armMemoryThinking: {
          [XS_OFF_ARM]: "disabled",
          [XS_STOCK_ARM]: "default:low",
          [XS_CARRY_ARM]: "default:ledger=medium,other=low",
        },
      },
    });
    expect(matched.mixedProvenance).toBeUndefined();

    // Resume rejects altered per-arm memory thinking.
    await expect(
      loadCrossSessionResumeState(runDir, {
        expectedProvenance: {
          runtime: "product",
          modelId: "openai-codex/gpt-6-luna",
          memoryModelId: "openai-codex/gpt-6-luna",
          thinkingLevel: "high",
          armMemoryThinking: {
            [XS_CARRY_ARM]: "explicit:low",
          },
        },
      }),
    ).rejects.toThrow(/armMemoryThinking\.xs-carry/);

    // Report header separates main model thinking from per-arm memory model thinking.
    const md = renderCrossSessionMarkdown(report);
    expect(md).toContain("- Model: openai-codex/gpt-6-luna (thinking: high)");
    expect(md).toContain("- Memory model & per-arm thinking: openai-codex/gpt-6-luna (");
    expect(md).toContain("xs-off=disabled");
    expect(md).toContain("xs-stock=default:low");
    expect(md).toContain("xs-carry=default:ledger=medium,other=low");
    expect(md).not.toContain("memory model: openai-codex/gpt-6-luna; thinking: high");
  }, 30_000);

  it("scripts/cross-session-stress.mjs prints per-arm memoryThinking in dry-run and refuses --resume on armMemoryThinking mismatch", async () => {
    const dryRun = spawnSync(
      process.execPath,
      [
        crossSessionScriptPath,
        "--arm",
        "xs-off,xs-stock,xs-carry",
        "--thinking",
        "high",
        "--variants",
        "inventory",
      ],
      { cwd: repoRoot, encoding: "utf8" },
    );
    expect(dryRun.status, dryRun.stderr).toBe(0);
    expect(dryRun.stdout).not.toContain("Model & memoryModel:");
    expect(dryRun.stdout).toContain(
      "Model: openai-codex/gpt-6-luna (thinking=high), memoryModel: openai-codex/gpt-6-luna (xs-off=disabled; xs-stock=default:low; xs-carry=default:ledger=medium,other=low)",
    );
    expect(dryRun.stdout).toMatch(/xs-off:.*memoryThinking=disabled/);
    expect(dryRun.stdout).toMatch(/xs-stock:.*memoryThinking=default:low/);
    expect(dryRun.stdout).toMatch(/xs-carry:.*memoryThinking=default:ledger=medium,other=low/);

    // Verify CLI --resume refuses a manifest with mismatched armMemoryThinking.
    const resumeDir = await tempDir("xs-cli-resume-");
    await mkdir(path.join(resumeDir, "trials"), { recursive: true });
    await writeFile(
      path.join(resumeDir, "manifest.json"),
      JSON.stringify(
        {
          schemaVersion: 1,
          kind: "cross-session",
          runtime: "product",
          provider: "openai-codex",
          modelId: "openai-codex/gpt-6-luna",
          memoryModelId: "openai-codex/gpt-6-luna",
          armMemoryThinking: { "xs-carry": "explicit:low" },
          thinkingLevel: "high",
          keepRecentTokens: 4_000,
          contextWindow: 128_000,
          variants: ["inventory"],
          budgets: ["unbounded"],
          arms: ["xs-carry"],
          trialsPerCell: 1,
          probeVersion: "v1",
          judgeVersion: "v1",
          codeFingerprint: "0000000000000000000000000000000000000000000000000000000000000000",
          startedAt: "2026-11-25T00:00:00.000Z",
        },
        null,
        2,
      ),
    );
    const refused = spawnSync(
      process.execPath,
      [
        crossSessionScriptPath,
        "--arm",
        "xs-carry",
        "--thinking",
        "high",
        "--variants",
        "inventory",
        "--resume",
        resumeDir,
      ],
      { cwd: repoRoot, encoding: "utf8" },
    );
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain("armMemoryThinking.xs-carry");
  }, 30_000);
});
