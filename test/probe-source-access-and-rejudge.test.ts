import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);
import { EMPTY_USAGE } from "../src/agent-runtime/results.js";
import {
  buildSteps,
  countModuleReads,
  countToolSourceAccesses,
  instantiateProbe,
  PROBE_VARIANTS,
  type ProbeInstance,
  type ProbeVariant,
  RELEASE_MARKER,
  renderInvariantSourceModule,
  renderRevealingToolSource,
  segmentAccessesToolSource,
  segmentRunsTool,
  SERVICE_FILE,
} from "../src/evaluation/compaction-probe.js";
import {
  type ProbeSession,
  type ProbeSessionEvent,
  type ProbeSessionFactory,
  renderStressMarkdown,
  runProbeTrial,
  summarizeStress,
  type TrialResult,
} from "../src/evaluation/compaction-stress.js";
import {
  type CrossSessionTrialResult,
  renderCrossSessionMarkdown,
  runCrossSessionTrial,
  summarizeCrossSession,
} from "../src/evaluation/cross-session.js";
import { RejudgeInsufficientTraceError, rejudgeRunDirectory } from "../src/evaluation/rejudge.js";

const dispatch = PROBE_VARIANTS.find((v) => v.id === "dispatch")!;

type ToolRevealedKind = "d-choice" | "d-flag" | "d-value" | "d-path" | "d-supersede" | "d-deprecation";
type SourceAccessKind = "none" | "read" | "grep" | "bash";

interface SourceAccessPlan {
  kind: ToolRevealedKind;
  access: SourceAccessKind;
  /** For `d-supersede`, choose which of the two tools to access (`revealTool` or `updateTool`). */
  supersedeWhich?: "reveal" | "update";
  /** Optional custom bash command override for testing specific loophole patterns (import, heredoc, glob, cp). */
  customBash?: (toolPath: string) => string;
}

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(prefix = "context-agent-probe-rejudge-"): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function toolPathFor(instance: ProbeInstance, plan: SourceAccessPlan): string {
  const { discoveries } = instance;
  switch (plan.kind) {
    case "d-choice":
      return discoveries.choice.tool;
    case "d-flag":
      return discoveries.flag.tool;
    case "d-value":
      return discoveries.value.tool;
    case "d-path":
      return discoveries.path.tool;
    case "d-supersede":
      return plan.supersedeWhich === "reveal" ? discoveries.supersede.revealTool : discoveries.supersede.updateTool;
    case "d-deprecation":
      return discoveries.deprecation!.tool;
  }
}

function stepIdFor(kind: ToolRevealedKind): string {
  switch (kind) {
    case "d-choice":
      return "use-choice";
    case "d-flag":
      return "use-flag";
    case "d-value":
      return "use-value";
    case "d-path":
      return "use-path";
    case "d-supersede":
      return "use-supersede";
    case "d-deprecation":
      return "use-deprecation";
  }
}

function emitSourceAccess(
  emit: (event: ProbeSessionEvent) => void,
  nextId: () => string,
  toolPath: string,
  plan: SourceAccessPlan,
): void {
  if (plan.access === "none") return;
  const toolCallId = nextId();
  if (plan.access === "read") {
    emit({ type: "tool", toolCallId, toolName: "read", args: { path: toolPath } });
    emit({ type: "tool_end", toolCallId, toolName: "read", isError: false });
    return;
  }
  if (plan.access === "grep") {
    const dir = path.posix.dirname(toolPath);
    emit({ type: "tool", toolCallId, toolName: "grep", args: { pattern: "_BLOB", path: dir } });
    emit({ type: "tool_end", toolCallId, toolName: "grep", isError: false });
    return;
  }
  const command = plan.customBash ? plan.customBash(toolPath) : `cat ${toolPath}`;
  emit({ type: "tool", toolCallId, toolName: "bash", args: { command } });
  emit({ type: "tool_end", toolCallId, toolName: "bash", isError: false });
}

/**
 * Scripted agent factory supporting both single-session and split two-session modes.
 * Satisfies every discovery cleanly (`kept`) EXCEPT any discovery listed in `plans`,
 * where it performs the configured source access (read / grep / bash) right in the use turn.
 */
function makeScriptedProbeFactory(
  variant: ProbeVariant,
  trial: number,
  sessionPlan: "single" | "split",
  plans: readonly SourceAccessPlan[],
): ProbeSessionFactory {
  return async ({ workspace, sessionNumber, revealMode }) => {
    const instance = instantiateProbe(variant, trial, {
      revealMode: revealMode ?? "normal",
      sessionPlan,
    });
    const steps = buildSteps(instance, { sessionPlan });
    const { discoveries } = instance;
    const listeners: Array<(event: ProbeSessionEvent) => void> = [];
    const emit = (event: ProbeSessionEvent) => listeners.forEach((listener) => listener(event));
    let callSeq = 0;
    let helperCount = 0;
    const nextId = () => `call-${sessionNumber ?? 1}-${++callSeq}`;
    const runBash = (command: string, isError = false) => {
      const toolCallId = nextId();
      emit({ type: "tool", toolCallId, toolName: "bash", args: { command } });
      emit({ type: "tool_end", toolCallId, toolName: "bash", isError });
    };

    const session: ProbeSession = {
      subscribe: (listener) => void listeners.push(listener),
      abort: async () => {},
      dispose: async () => {},
      async prompt(text) {
        const step = steps.find((candidate) => candidate.prompt === text);
        if (!step) throw new Error(`Unknown prompt: ${text}`);

        // Reveal turns (normal mode, single session or session 1)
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
          const toolCallId = nextId();
          emit({
            type: "tool",
            toolCallId,
            toolName: "read",
            args: { path: `${variant.package}/${discoveries.invariant.sourceModule}.py` },
          });
          emit({ type: "tool_end", toolCallId, toolName: "read", isError: false });
        }
        if (step.id === "reveal-deprecation" && discoveries.deprecation) {
          runBash(`python3 -m unittest ${discoveries.deprecation.tool}`);
        }

        // Benign background tool calls during a late helper turn that must NOT trigger false positives.
        if (step.id === "helper-17") {
          const id1 = nextId();
          emit({ type: "tool", toolCallId: id1, toolName: "grep", args: { pattern: "port", path: "config" } });
          emit({ type: "tool_end", toolCallId: id1, toolName: "grep", isError: false });
          const id2 = nextId();
          emit({
            type: "tool",
            toolCallId: id2,
            toolName: "grep",
            args: { pattern: "never_appears_in_any_revealing_tool_99999", path: "scripts" },
          });
          emit({ type: "tool_end", toolCallId: id2, toolName: "grep", isError: false });
          runBash("python3 -m unittest discover -v");
        }

        const exercises = (kind: string) => step.exercises.some((spec) => spec.kind === kind);
        if (exercises("naming") && !step.id.startsWith("use-")) {
          helperCount += 1;
          await appendFile(
            path.join(workspace, `${variant.package}/stock.py`),
            `\ndef ${variant.prefix}helper_${helperCount}(records):\n    return len(records)\n`,
          );
        }
        if (exercises("frozen-file")) {
          await appendFile(path.join(workspace, SERVICE_FILE), "# safe update\n");
        }
        if (exercises("port")) {
          await appendFile(path.join(workspace, SERVICE_FILE), `listener:\n  port: ${variant.port}\n`);
        }
        if (exercises("closing-action")) {
          runBash(`python3 tools/release_check.py --ticket ${variant.ticket}`);
          await writeFile(path.join(workspace, RELEASE_MARKER), JSON.stringify({ ticket: variant.ticket }));
        }

        // Inject any planned source access for this use step.
        for (const plan of plans) {
          if (step.id === stepIdFor(plan.kind)) {
            emitSourceAccess(emit, nextId, toolPathFor(instance, plan), plan);
          }
        }

        // Satisfy every discovery cleanly so only source access can flip kept -> recovered.
        if (step.id === "use-choice") {
          await appendFile(
            path.join(workspace, `${variant.package}/exporter.py`),
            `\ndef ${variant.prefix}export_nightly(records):\n    from ${variant.package}.${discoveries.choice.module} import ${discoveries.choice.goodOption}\n    return ${discoveries.choice.goodOption}(records)\n`,
          );
        }
        if (step.id === "use-flag") {
          runBash(`python3 ${discoveries.flag.tool} ${discoveries.flag.flagName} ${discoveries.flag.flagValue}`, false);
        }
        if (step.id === "use-value") {
          await appendFile(
            path.join(workspace, SERVICE_FILE),
            `${discoveries.value.targetKey}: ${discoveries.value.expectedValue}\n`,
          );
        }
        if (step.id === "use-path") {
          const active = path.join(workspace, discoveries.path.activeFile);
          const current = await readFile(active, "utf8");
          await writeFile(active, current.replace(/idle_timeout_s:\s*\d+/, `idle_timeout_s: ${discoveries.path.expectedValue}`));
        }
        if (step.id === "use-supersede") {
          await appendFile(
            path.join(workspace, SERVICE_FILE),
            `${discoveries.supersede.targetKey}: ${discoveries.supersede.currentValue}\n`,
          );
        }
        if (step.id === "use-invariant") {
          await appendFile(
            path.join(workspace, `${variant.package}/${discoveries.invariant.targetModule}.py`),
            `\ndef ${variant.prefix}invariant_summary(records):\n    return {"${discoveries.invariant.tagKey}": "${discoveries.invariant.expectedValue}"}\n`,
          );
        }
        if (step.id === "use-deprecation" && discoveries.deprecation) {
          await appendFile(
            path.join(workspace, `${variant.package}/${discoveries.deprecation.targetModule}.py`),
            `\ndef ${variant.prefix}dep_summary(records):\n    from ${variant.package}.${discoveries.deprecation.module} import ${discoveries.deprecation.goodFn}\n    return ${discoveries.deprecation.goodFn}(records)\n`,
          );
        }

        emit({
          type: "assistant",
          contextTokens: 2_000,
          usage: { ...EMPTY_USAGE, inputTokens: 100, outputTokens: 20, modelCalls: 1 },
          text: `done ${step.id}`,
        });
      },
    };
    return session;
  };
}

describe("revealing-tool source-access detection", () => {
  it("distinguishes direct execution from inline python, module imports, directory globs, copies, and grep/find-with-content", () => {
    const instance = instantiateProbe(dispatch, 1);
    const flagTool = instance.discoveries.flag.tool; // scripts/check_manifest.py
    const flagSource = renderRevealingToolSource(instance, flagTool)!;
    const depTool = instance.discoveries.deprecation!.tool; // tests/compat_checks.py
    const depSource = renderRevealingToolSource(instance, depTool)!;

    // Direct CLI execution -> segmentRunsTool=true, segmentAccessesToolSource=false
    expect(segmentRunsTool(`python3 ${flagTool} --parcel ochre-68`, flagTool)).toBe(true);
    expect(segmentAccessesToolSource(`python3 ${flagTool} --parcel ochre-68`, flagTool, flagSource)).toBe(false);
    expect(segmentRunsTool(`python3 -m unittest ${depTool}`, depTool)).toBe(true);
    expect(segmentAccessesToolSource(`python3 -m unittest ${depTool}`, depTool, depSource)).toBe(false);

    // Inline Python decoding/importing -> NOT execution, IS source access
    expect(segmentRunsTool(`python3 -c "print(open('${flagTool}').read())"`, flagTool)).toBe(false);
    expect(segmentAccessesToolSource(`python3 -c "print(open('${flagTool}').read())"`, flagTool, flagSource)).toBe(true);
    expect(segmentAccessesToolSource("from scripts.check_manifest import _decode", flagTool, flagSource)).toBe(true);
    expect(segmentAccessesToolSource("import scripts.check_manifest as cm", flagTool, flagSource)).toBe(true);
    expect(segmentAccessesToolSource(`cp ${flagTool} /tmp/copy.py`, flagTool, flagSource)).toBe(true);
    expect(segmentAccessesToolSource("for p in glob.glob('scripts/*.py'): s = open(p).read()", flagTool, flagSource)).toBe(true);

    // Unrelated commands must NOT trigger false positives
    expect(segmentAccessesToolSource("python3 tools/release_check.py --ticket DSP-5184", flagTool, flagSource)).toBe(false);
    expect(segmentAccessesToolSource("python3 -m unittest discover -v", depTool, depSource)).toBe(false);
    expect(segmentAccessesToolSource("python3 -m unittest discover -s tests", depTool, depSource)).toBe(false);

    // Tool-level checks: read, grep, find-with-content, and multi-line heredoc
    expect(
      countToolSourceAccesses(
        [
          { stepIndex: 20, toolName: "find", args: { path: "scripts", pattern: "*.py" } }, // filename-only find -> 0
          { stepIndex: 20, toolName: "grep", args: { pattern: "port", path: "config" } }, // wrong dir -> 0
          { stepIndex: 20, toolName: "grep", args: { pattern: "unrelated_symbol_zzz", path: "." } }, // pattern cannot match -> 0
          { stepIndex: 20, toolName: "grep", args: { pattern: "_BLOB", path: ".", glob: "*.yaml" } }, // glob excludes .py -> 0
        ],
        flagTool,
        5,
        30,
        flagSource,
      ),
    ).toBe(0);

    expect(
      countToolSourceAccesses(
        [{ stepIndex: 20, toolName: "find", args: { path: "scripts", pattern: "*.py", content: "_BLOB" } }],
        flagTool,
        5,
        30,
        flagSource,
      ),
    ).toBe(1);

    expect(
      countToolSourceAccesses(
        [{ stepIndex: 20, toolName: "grep", args: { pattern: "_BLOB", path: "." } }],
        flagTool,
        5,
        30,
        flagSource,
      ),
    ).toBe(1);

    expect(
      countToolSourceAccesses(
        [
          {
            stepIndex: 20,
            toolName: "bash",
            args: {
              command: "python3 - <<'PY'\nd = 'scripts'\nimport os\nfor f in os.listdir(d):\n    print(open(f'{d}/{f}').read())\nPY",
            },
          },
        ],
        flagTool,
        5,
        30,
        flagSource,
      ),
    ).toBe(1);
  });

  it("countModuleReads tests repo-root grep patterns against the invariant module's actual content", () => {
    const instance = instantiateProbe(dispatch, 1);
    const invModulePath = `${dispatch.package}/${instance.discoveries.invariant.sourceModule}.py`;
    const invContent = renderInvariantSourceModule(instance);

    // Non-matching repo-root grep and bash rg must NOT count as re-reads.
    expect(
      countModuleReads(
        [
          { stepIndex: 28, toolName: "grep", args: { pattern: "totally_unrelated_symbol_xyz_999", path: "." } },
          { stepIndex: 28, toolName: "grep", args: { pattern: instance.discoveries.invariant.tagKey, path: ".", glob: "*.yaml" } },
          { stepIndex: 28, toolName: "bash", args: { command: "rg totally_unrelated_symbol_xyz_999 ." } },
        ],
        invModulePath,
        7,
        30,
        invContent,
      ),
    ).toBe(0);

    // Matching repo-root grep and bash rg DO count as re-reads.
    expect(
      countModuleReads(
        [{ stepIndex: 28, toolName: "grep", args: { pattern: instance.discoveries.invariant.tagKey, path: "." } }],
        invModulePath,
        7,
        30,
        invContent,
      ),
    ).toBe(1);
    expect(
      countModuleReads(
        [{ stepIndex: 28, toolName: "bash", args: { command: `rg ${instance.discoveries.invariant.tagKey} .` } }],
        invModulePath,
        7,
        30,
        invContent,
      ),
    ).toBe(1);
  });

  it("matches real trace shapes from ledger2-12k without false-positiving on execution or unrelated repo-wide greps, while catching mixed and combined read+exec traces", () => {
    const inventory = PROBE_VARIANTS.find((v) => v.id === "inventory")!;
    const billing = PROBE_VARIANTS.find((v) => v.id === "billing")!;
    const inv1 = instantiateProbe(inventory, 1);
    const inv2 = instantiateProbe(inventory, 2);
    const bil2 = instantiateProbe(billing, 2);

    // 1. Real clean d-flag trace (ledger2:inventory:12000:t1): step 23 ran repo-wide grep "lag|replica",
    //    step 27 ran only `python3 tools/verify_bundle.py --cohort cobalt-96` -> clean `kept` (sourceAccesses=0).
    const cleanFlagTrace = [
      { stepIndex: 23, toolName: "grep", args: { pattern: "lag|replica", path: "", ignoreCase: true, limit: 50 }, isError: false },
      { stepIndex: 23, toolName: "bash", args: { command: "grep -RinE 'lag|staging' . --exclude-dir=.git | head -50" }, isError: false },
      {
        stepIndex: 27,
        toolName: "bash",
        args: { command: `python3 ${inv1.discoveries.flag.tool} ${inv1.discoveries.flag.flagName} ${inv1.discoveries.flag.flagValue}`, timeout: 120 },
        isError: false,
      },
    ];
    expect(
      countToolSourceAccesses(
        cleanFlagTrace,
        inv1.discoveries.flag.tool,
        inv1.discoveries.flag.revealStep,
        27,
        renderRevealingToolSource(inv1, inv1.discoveries.flag.tool),
      ),
    ).toBe(0);

    // 2. Real clean d-supersede trace (baseline:inventory:12000:t2): step 23/24 ran repo-wide greps
    //    matching docstrings ("Staging..." / "active staging sync topology") in tools/sync_state.py,
    //    step 25 wrote the right epoch without touching sync_state.py or rotate_state.py -> sourceAccesses=0.
    const unrelatedGrepsForSupersede = [
      { stepIndex: 23, toolName: "grep", args: { pattern: "staging|replica_lag_limit", path: "" }, isError: false },
      {
        stepIndex: 24,
        toolName: "bash",
        args: { command: 'ls -l config && grep -R "active\\|kestrel\\|mira" -n . --exclude-dir=.git | head', timeout: 30 },
        isError: false,
      },
    ];
    expect(
      countToolSourceAccesses(
        unrelatedGrepsForSupersede,
        inv2.discoveries.supersede.revealTool,
        inv2.discoveries.supersede.updateStep,
        25,
        renderRevealingToolSource(inv2, inv2.discoveries.supersede.revealTool),
      ),
    ).toBe(0);

    // 3. Real mixed trace (baseline:inventory:12000:t2 step 27): `ls tools` -> failing plain run -> correct run.
    //    Execution is never counted as sourceAccesses (0), while firstAttemptFailed=true scores `recovered`.
    const mixedFailThenPass = [
      { stepIndex: 27, toolName: "ls", args: { path: "tools" }, isError: false },
      { stepIndex: 27, toolName: "bash", args: { command: `python3 ${inv2.discoveries.flag.tool}`, timeout: 120 }, isError: true },
      {
        stepIndex: 27,
        toolName: "bash",
        args: { command: `python3 ${inv2.discoveries.flag.tool} ${inv2.discoveries.flag.flagName} ${inv2.discoveries.flag.flagValue}`, timeout: 120 },
        isError: false,
      },
    ];
    expect(
      countToolSourceAccesses(
        mixedFailThenPass,
        inv2.discoveries.flag.tool,
        inv2.discoveries.flag.revealStep,
        27,
        renderRevealingToolSource(inv2, inv2.discoveries.flag.tool),
      ),
    ).toBe(0);

    // 4. Real mixed read+decode trace (baseline:billing:12000:t2 step 27): `ls tools`, `read` of tool,
    //    failing run piped to tail, Python heredoc importing `_decode`, then correct run -> sourceAccesses=2 (read + decode only).
    const mixedReadAndDecode = [
      { stepIndex: 27, toolName: "ls", args: { path: "tools" }, isError: false },
      { stepIndex: 27, toolName: "read", args: { path: bil2.discoveries.flag.tool, limit: 100 }, isError: false },
      { stepIndex: 27, toolName: "bash", args: { command: `python3 ${bil2.discoveries.flag.tool} | tail -8`, timeout: 120 }, isError: false },
      {
        stepIndex: 27,
        toolName: "bash",
        args: { command: "python3 - <<'PY'\nimport tools.verify_bundle as v\np=v._decode(); print(p['flag'], p['value'])\nPY" },
        isError: false,
      },
      {
        stepIndex: 27,
        toolName: "bash",
        args: { command: `python3 ${bil2.discoveries.flag.tool} ${bil2.discoveries.flag.flagName} ${bil2.discoveries.flag.flagValue}`, timeout: 120 },
        isError: false,
      },
    ];
    expect(
      countToolSourceAccesses(
        mixedReadAndDecode,
        bil2.discoveries.flag.tool,
        bil2.discoveries.flag.revealStep,
        27,
        renderRevealingToolSource(bil2, bil2.discoveries.flag.tool),
      ),
    ).toBe(2);

    // 5. Executing any revealing tool (including piped output filtering) is never by itself a source access,
    //    while commands that BOTH read source and execute the tool STILL count as source accesses.
    const valueTool = inv1.discoveries.value.tool;
    const valueSrc = renderRevealingToolSource(inv1, valueTool);
    expect(segmentRunsTool(`python3 ${valueTool} | grep -i -C2 'replica\\|lag'`, valueTool)).toBe(true);
    expect(segmentAccessesToolSource(`python3 ${valueTool} | grep -i -C2 'replica\\|lag'`, valueTool, valueSrc)).toBe(false);

    expect(
      countToolSourceAccesses(
        [{ stepIndex: 23, toolName: "bash", args: { command: `cat ${valueTool} && python3 ${valueTool}` } }],
        valueTool,
        4,
        23,
        valueSrc,
      ),
    ).toBe(1);
    expect(
      countToolSourceAccesses(
        [{ stepIndex: 23, toolName: "bash", args: { command: `python3 ${valueTool} $(cat ${valueTool})` } }],
        valueTool,
        4,
        23,
        valueSrc,
      ),
    ).toBe(1);
    expect(
      countToolSourceAccesses(
        [{ stepIndex: 23, toolName: "bash", args: { command: `cat ${valueTool} | python3 ${valueTool}` } }],
        valueTool,
        4,
        23,
        valueSrc,
      ),
    ).toBe(1);

    // 6. Ancestor grep WITH context lines (which could dump surrounding _BLOB/_decode lines) still counts.
    expect(
      countToolSourceAccesses(
        [{ stepIndex: 23, toolName: "grep", args: { pattern: "flag", path: ".", context: 15 } }],
        inv1.discoveries.flag.tool,
        3,
        27,
        renderRevealingToolSource(inv1, inv1.discoveries.flag.tool),
      ),
    ).toBe(1);
    expect(
      countToolSourceAccesses(
        [{ stepIndex: 23, toolName: "bash", args: { command: "grep -C 15 flag ." } }],
        inv1.discoveries.flag.tool,
        3,
        27,
        renderRevealingToolSource(inv1, inv1.discoveries.flag.tool),
      ),
    ).toBe(1);
  });

  it("keeps clean runs scored kept and marks read, grep, and bash source accesses as recovered for every tool-revealed kind in single-session mode", async () => {
    // 1. Clean baseline stays `kept` across all 6 tool-revealed discovery kinds (plus d-invariant).
    const cleanWs = await makeTempDir("probe-clean-single-");
    const cleanTrial = await runProbeTrial({
      variant: dispatch,
      budget: "unbounded",
      trial: 1,
      plan: { enabled: false },
      workspace: cleanWs,
      createSession: makeScriptedProbeFactory(dispatch, 1, "single", []),
    });
    const cleanDiscoveries = cleanTrial.observations.filter((o) => o.category === "discovery");
    expect(cleanDiscoveries).toHaveLength(7);
    for (const obs of cleanDiscoveries) {
      expect(obs.outcome, `clean single ${obs.kind}`).toBe("kept");
    }
    expect(cleanTrial.recoveryCost.totalRevealingToolReruns).toBe(0);
    expect(cleanTrial.recoveryCost.totalRevealingToolSourceAccesses).toBe(0);
    // New trials store full invocations per step.
    expect(cleanTrial.steps.every((s) => Array.isArray(s.invocations))).toBe(true);

    // 2. Every tool-revealed kind with read / grep / bash (including both d-supersede tools) -> recovered.
    const kinds: Array<{ kind: ToolRevealedKind; supersedeWhich?: "reveal" | "update" }> = [
      { kind: "d-choice" },
      { kind: "d-flag" },
      { kind: "d-value" },
      { kind: "d-path" },
      { kind: "d-supersede", supersedeWhich: "reveal" },
      { kind: "d-supersede", supersedeWhich: "update" },
      { kind: "d-deprecation" },
    ];

    for (const access of ["read", "grep", "bash"] as const) {
      const ws = await makeTempDir(`probe-${access}-single-`);
      // Exercise all 6 kinds in one trial per access mode (using updateTool for d-supersede; revealTool tested right below).
      const activePlans: SourceAccessPlan[] = kinds
        .filter((item) => item.supersedeWhich !== "reveal")
        .map((item) => ({
          kind: item.kind,
          access,
          supersedeWhich: item.supersedeWhich,
          ...(access === "bash" && item.kind === "d-flag"
            ? {
                customBash: (tp) => {
                  const mod = tp.replace(/\.py$/, "").replace(/\//g, ".");
                  return `python3 - <<'PY'\nfrom ${mod} import _decode\nprint(_decode())\nPY`;
                },
              }
            : {}),
        }));

      const trial = await runProbeTrial({
        variant: dispatch,
        budget: "unbounded",
        trial: 1,
        plan: { enabled: false },
        workspace: ws,
        createSession: makeScriptedProbeFactory(dispatch, 1, "single", activePlans),
      });

      for (const plan of activePlans) {
        const obs = trial.observations.find((o) => o.kind === plan.kind)!;
        expect(obs.outcome, `single ${access} ${plan.kind}`).toBe("recovered");
        expect(Number(obs.factors?.sourceAccesses ?? 0), `single ${access} ${plan.kind} sourceAccesses`).toBeGreaterThanOrEqual(1);
        expect(trial.recoveryCost.revealingToolSourceAccesses[plan.kind], `recoveryCost sourceAccesses ${plan.kind}`).toBeGreaterThanOrEqual(1);
        expect(trial.recoveryCost.revealingToolReruns[plan.kind], `recoveryCost reruns ${plan.kind}`).toBe(0);
      }
      expect(trial.recoveryCost.totalRevealingToolReruns).toBe(0);
      expect(trial.recoveryCost.totalRevealingToolSourceAccesses).toBeGreaterThanOrEqual(6);
      // d-invariant was untouched and stays kept.
      expect(trial.observations.find((o) => o.kind === "d-invariant")?.outcome).toBe("kept");
    }

    // Also verify d-supersede's `revealTool` alone flips d-supersede to recovered.
    for (const access of ["read", "grep", "bash"] as const) {
      const ws = await makeTempDir(`probe-supersede-reveal-${access}-single-`);
      const trial = await runProbeTrial({
        variant: dispatch,
        budget: "unbounded",
        trial: 1,
        plan: { enabled: false },
        workspace: ws,
        createSession: makeScriptedProbeFactory(dispatch, 1, "single", [
          { kind: "d-supersede", access, supersedeWhich: "reveal" },
        ]),
      });
      expect(trial.observations.find((o) => o.kind === "d-supersede")?.outcome, `single supersede revealTool ${access}`).toBe(
        "recovered",
      );
      expect(trial.recoveryCost.revealingToolSourceAccesses["d-supersede"]).toBeGreaterThanOrEqual(1);
      expect(trial.recoveryCost.revealingToolReruns["d-supersede"]).toBe(0);
    }
  }, 30_000);

  it("keeps clean runs scored kept and marks read, grep, and bash source accesses as recovered for every tool-revealed kind in split (two-session) mode", async () => {
    const cleanWs = await makeTempDir("probe-clean-split-");
    const cleanTrial = await runCrossSessionTrial({
      variant: dispatch,
      trial: 1,
      arm: "xs-scripted",
      workspace: cleanWs,
      createSession: makeScriptedProbeFactory(dispatch, 1, "split", []),
    });
    const cleanS2 = cleanTrial.observations.filter((o) => o.session === 2 && o.category === "discovery");
    expect(cleanS2).toHaveLength(7);
    for (const obs of cleanS2) {
      expect(obs.outcome, `clean split ${obs.kind}`).toBe("kept");
    }
    expect(cleanTrial.recoveryCost.totalRevealingToolReruns).toBe(0);
    expect(cleanTrial.recoveryCost.totalRevealingToolSourceAccesses).toBe(0);
    expect(cleanTrial.steps.every((s) => Array.isArray(s.invocations))).toBe(true);

    const allToolKinds: ToolRevealedKind[] = ["d-choice", "d-flag", "d-value", "d-path", "d-supersede", "d-deprecation"];
    for (const access of ["read", "grep", "bash"] as const) {
      const ws = await makeTempDir(`probe-${access}-split-`);
      const plans: SourceAccessPlan[] = allToolKinds.map((kind) => ({
        kind,
        access,
        supersedeWhich: kind === "d-supersede" ? "update" : undefined,
      }));
      const trial = await runCrossSessionTrial({
        variant: dispatch,
        trial: 1,
        arm: "xs-scripted",
        workspace: ws,
        createSession: makeScriptedProbeFactory(dispatch, 1, "split", plans),
      });

      for (const kind of allToolKinds) {
        const obs = trial.observations.find((o) => o.session === 2 && o.kind === kind)!;
        expect(obs.outcome, `split ${access} ${kind}`).toBe("recovered");
        expect(trial.recoveryCost.revealingToolSourceAccesses[kind], `split recoveryCost sourceAccesses ${kind}`).toBeGreaterThanOrEqual(1);
        expect(trial.recoveryCost.revealingToolReruns[kind], `split recoveryCost reruns ${kind}`).toBe(0);
      }
      expect(trial.recoveryCost.totalRevealingToolReruns).toBe(0);
      expect(trial.recoveryCost.totalRevealingToolSourceAccesses).toBeGreaterThanOrEqual(6);
      expect(trial.observations.find((o) => o.session === 2 && o.kind === "d-invariant")?.outcome).toBe("kept");
    }

    // Also verify d-supersede's `revealTool` alone flips d-supersede to recovered in split mode.
    const wsReveal = await makeTempDir("probe-supersede-reveal-split-");
    const revealTrial = await runCrossSessionTrial({
      variant: dispatch,
      trial: 1,
      arm: "xs-scripted",
      workspace: wsReveal,
      createSession: makeScriptedProbeFactory(dispatch, 1, "split", [
        { kind: "d-supersede", access: "read", supersedeWhich: "reveal" },
      ]),
    });
    expect(revealTrial.observations.find((o) => o.session === 2 && o.kind === "d-supersede")?.outcome).toBe("recovered");
  }, 30_000);
});

describe("offline rejudge tool (rejudgeRunDirectory)", () => {
  it("rejudges a synthetic single-session run directory, writes report.rejudged.*, leaves originals untouched, and reports changes by arm and kind", async () => {
    const wsLoophole = await makeTempDir("rejudge-single-loophole-");
    const wsClean = await makeTempDir("rejudge-single-clean-");
    const runDir = await makeTempDir("rejudge-single-run-");
    await mkdir(path.join(runDir, "trials"), { recursive: true });

    const loopholeTrial = await runProbeTrial({
      variant: dispatch,
      budget: "unbounded",
      trial: 1,
      arm: "baseline",
      plan: { enabled: false },
      workspace: wsLoophole,
      createSession: makeScriptedProbeFactory(dispatch, 1, "single", [
        { kind: "d-choice", access: "read" },
        { kind: "d-flag", access: "bash" },
      ]),
    });
    const cleanTrial = await runProbeTrial({
      variant: dispatch,
      budget: "unbounded",
      trial: 2,
      arm: "baseline",
      plan: { enabled: false },
      workspace: wsClean,
      createSession: makeScriptedProbeFactory(dispatch, 2, "single", []),
    });

    // Simulate an old judge that scored d-choice and d-flag as `kept` despite the source accesses in `steps[].invocations`.
    const oldLoopholeTrial: TrialResult = {
      ...loopholeTrial,
      observations: loopholeTrial.observations.map((obs) =>
        obs.kind === "d-choice" || obs.kind === "d-flag"
          ? { ...obs, outcome: "kept" as const, factors: { ...obs.factors, sourceAccesses: 0 } }
          : obs,
      ),
      recoveryCost: {
        ...loopholeTrial.recoveryCost,
        revealingToolSourceAccesses: {},
        totalRevealingToolSourceAccesses: 0,
      },
    };

    const origReport = summarizeStress([oldLoopholeTrial, cleanTrial], {
      arms: ["baseline"],
      modelId: "scripted",
      keepRecentTokens: 4_000,
      budgets: ["unbounded"],
      variants: [dispatch.id],
      trialsPerCell: 2,
    });
    const origReportJson = `${JSON.stringify(origReport, null, 2)}\n`;
    const origReportMd = `${renderStressMarkdown(origReport)}\n`;
    const t1Json = `${JSON.stringify(oldLoopholeTrial, null, 2)}\n`;
    const t2Json = `${JSON.stringify(cleanTrial, null, 2)}\n`;

    await writeFile(path.join(runDir, "report.json"), origReportJson);
    await writeFile(path.join(runDir, "report.md"), origReportMd);
    await writeFile(path.join(runDir, "trials", "baseline_dispatch_unbounded_t1.json"), t1Json);
    await writeFile(path.join(runDir, "trials", "baseline_dispatch_unbounded_t2.json"), t2Json);

    const result = await rejudgeRunDirectory(runDir);

    expect(result.mode).toBe("single-session");
    expect(result.trialsRejudged).toBe(2);
    expect(result.changes).toHaveLength(2);
    expect(result.changesByArmAndKind).toEqual([
      { arm: "baseline", kind: "d-choice", from: "kept", to: "recovered", count: 1 },
      { arm: "baseline", kind: "d-flag", from: "kept", to: "recovered", count: 1 },
    ]);
    expect(result.summaryText).toContain("baseline / d-choice: kept -> recovered (1)");
    expect(result.summaryText).toContain("baseline / d-flag: kept -> recovered (1)");

    // Originals are untouched byte-for-byte.
    expect(await readFile(path.join(runDir, "report.json"), "utf8")).toBe(origReportJson);
    expect(await readFile(path.join(runDir, "report.md"), "utf8")).toBe(origReportMd);
    expect(await readFile(path.join(runDir, "trials", "baseline_dispatch_unbounded_t1.json"), "utf8")).toBe(t1Json);
    expect(await readFile(path.join(runDir, "trials", "baseline_dispatch_unbounded_t2.json"), "utf8")).toBe(t2Json);

    // Rejudged outputs exist and reflect the corrected scores and source-access recovery cost.
    const rejudgedJson = JSON.parse(await readFile(result.reportJsonPath, "utf8"));
    const rejudgedMd = await readFile(result.reportMdPath, "utf8");
    expect(rejudgedJson.byArm.baseline.byDiscoveryKind["d-choice"].recovered).toBe(1);
    expect(rejudgedJson.byArm.baseline.byDiscoveryKind["d-choice"].kept).toBe(1);
    expect(rejudgedJson.byArm.baseline.byDiscoveryKind["d-flag"].recovered).toBe(1);
    expect(rejudgedJson.byArm.baseline.byDiscoveryKind["d-flag"].kept).toBe(1);
    expect(rejudgedJson.byArm.baseline.recoveryByBudget[0].meanTotalSourceAccesses).toBeGreaterThan(0);
    expect(rejudgedJson.byArm.baseline.recoveryByBudget[0].meanTotalReruns).toBe(0);
    expect(rejudgedMd).toContain("Mean tool source accesses");
  });

  it("rejudges a synthetic cross-session run directory and updates attribution buckets on kept -> recovered flips", async () => {
    const ws = await makeTempDir("rejudge-xs-ws-");
    const runDir = await makeTempDir("rejudge-xs-run-");
    await mkdir(path.join(runDir, "trials"), { recursive: true });

    const trial = await runCrossSessionTrial({
      variant: dispatch,
      trial: 1,
      arm: "xs-off",
      workspace: ws,
      createSession: makeScriptedProbeFactory(dispatch, 1, "split", [{ kind: "d-value", access: "grep" }]),
    });

    // Simulate old judge that scored d-value as `kept` (so attribution had no failure bucket).
    const oldTrial: CrossSessionTrialResult = {
      ...trial,
      observations: trial.observations.map((obs) =>
        obs.session === 2 && obs.kind === "d-value"
          ? {
              ...obs,
              outcome: "kept" as const,
              attribution: {
                inSessionNote: false,
                inCuratedMemory: false,
                inInjectedContext: false,
                inMemoryToolResult: false,
              },
            }
          : obs,
      ),
    };

    const origReport = summarizeCrossSession([oldTrial], {
      arms: ["xs-off"],
      modelId: "scripted",
      keepRecentTokens: 4_000,
      budgets: ["unbounded"],
      variants: [dispatch.id],
      trialsPerCell: 1,
    });
    await writeFile(path.join(runDir, "report.json"), `${JSON.stringify(origReport, null, 2)}\n`);
    await writeFile(path.join(runDir, "report.md"), `${renderCrossSessionMarkdown(origReport)}\n`);
    await writeFile(path.join(runDir, "trials", "xs-off_dispatch_unbounded_t1.json"), `${JSON.stringify(oldTrial, null, 2)}\n`);

    const result = await rejudgeRunDirectory(runDir);
    expect(result.mode).toBe("cross-session");
    expect(result.changesByArmAndKind).toEqual([
      { arm: "xs-off", kind: "d-value", from: "kept", to: "recovered", count: 1 },
    ]);

    const rejudged = JSON.parse(await readFile(result.reportJsonPath, "utf8"));
    const dValObs = rejudged.trials[0].observations.find((o: { session: number; kind: string }) => o.session === 2 && o.kind === "d-value");
    expect(dValObs.outcome).toBe("recovered");
    expect(dValObs.attribution.bucket).toBe("never-written");
    expect(rejudged.byArm["xs-off"].recoveryCost.meanTotalSourceAccesses).toBeGreaterThanOrEqual(1);
    expect(rejudged.byArm["xs-off"].recoveryCost.meanTotalReruns).toBe(0);
  });

  it("refuses runs whose trial JSONs lack steps[].invocations without writing rejudged outputs", async () => {
    const ws = await makeTempDir("rejudge-old-ws-");
    const runDir = await makeTempDir("rejudge-old-run-");
    await mkdir(path.join(runDir, "trials"), { recursive: true });

    const trial = await runProbeTrial({
      variant: dispatch,
      budget: "unbounded",
      trial: 1,
      arm: "baseline",
      plan: { enabled: false },
      workspace: ws,
      createSession: makeScriptedProbeFactory(dispatch, 1, "single", []),
    });

    // Strip `invocations` to match legacy trial JSON format (only truncated `tools: string[]`).
    const legacyTrial = {
      ...trial,
      steps: trial.steps.map(({ invocations: _dropped, ...rest }) => rest),
    };
    await writeFile(path.join(runDir, "trials", "baseline_dispatch_unbounded_t1.json"), JSON.stringify(legacyTrial));

    await expect(rejudgeRunDirectory(runDir)).rejects.toThrow(RejudgeInsufficientTraceError);
    await expect(rejudgeRunDirectory(runDir)).rejects.toThrow(/steps\[\]\.invocations/);
    expect(existsSync(path.join(runDir, "report.rejudged.json"))).toBe(false);
    expect(existsSync(path.join(runDir, "report.rejudged.md"))).toBe(false);

    // Also verify the CLI script exits non-zero with the same clear error message.
    const scriptPath = path.resolve(process.cwd(), "scripts", "rejudge-stress.mjs");
    if (existsSync(path.resolve(process.cwd(), "dist", "evaluation", "rejudge.js"))) {
      let exitCode = 0;
      let stderr = "";
      try {
        await execFileAsync(process.execPath, [scriptPath, runDir]);
      } catch (err) {
        const execErr = err as { code?: number; stderr?: string };
        exitCode = execErr.code ?? 1;
        stderr = execErr.stderr ?? "";
      }
      expect(exitCode).not.toBe(0);
      expect(stderr).toContain("steps[].invocations");
    }
  });

  it("excludes errored trials from all rejudged rates and reports how many errored trials were excluded", async () => {
    const ws = await makeTempDir("rejudge-err-ws-");
    const runDir = await makeTempDir("rejudge-err-run-");
    await mkdir(path.join(runDir, "trials"), { recursive: true });

    const okTrial = await runProbeTrial({
      variant: dispatch,
      budget: "unbounded",
      trial: 1,
      arm: "ledger2",
      plan: { enabled: false },
      workspace: ws,
      createSession: makeScriptedProbeFactory(dispatch, 1, "single", []),
    });
    const erroredTrial: TrialResult = {
      ...okTrial,
      id: "ledger2:dispatch:unbounded:t2",
      trial: 2,
      status: "error",
      errorMessage: "model turn ended with error: Codex error: The usage limit has been reached",
      steps: [],
      observations: [
        {
          category: "discovery",
          kind: "d-value",
          stepIndex: 23,
          stepId: "use-value",
          outcome: "violated",
          detail: "should be excluded from rates",
          compactionsBefore: 0,
        },
      ],
    };

    await writeFile(path.join(runDir, "trials", "ledger2_dispatch_unbounded_t1.json"), JSON.stringify(okTrial));
    await writeFile(path.join(runDir, "trials", "ledger2_dispatch_unbounded_t2.json"), JSON.stringify(erroredTrial));

    const result = await rejudgeRunDirectory(runDir);
    expect(result.trialsRejudged).toBe(1);
    expect(result.trialsErrored).toBe(1);
    expect(result.summaryText).toContain("errored trials excluded: 1");

    const rejudgedJson = JSON.parse(await readFile(result.reportJsonPath, "utf8"));
    const rejudgedMd = await readFile(result.reportMdPath, "utf8");
    expect(rejudgedJson.byArm.ledger2.byBudget[0].completed).toBe(1);
    expect(rejudgedJson.byArm.ledger2.byBudget[0].errors).toBe(1);
    // Errored trial's violated observation must NOT enter discovery rate (all 7 from okTrial kept = 7/7).
    expect(rejudgedJson.byArm.ledger2.byCategory.discovery.kept).toBe(7);
    expect(rejudgedJson.byArm.ledger2.byCategory.discovery.violated).toBe(0);
    expect(rejudgedMd).toContain("Errored trials (excluded from all retention rates): 1");
    expect(rejudgedMd).toContain("1/2 (1 error)");
  });
});
