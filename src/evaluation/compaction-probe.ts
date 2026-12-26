import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  extractGrepFallthroughSection,
  hasGrepFallthroughMarker,
} from "../context-engine/compaction/output-recall.js";

/**
 * Planted-state probes for the forced-compaction stress test.
 *
 * A probe is a synthetic Python project plus a scripted 30-turn session. Turn 1 states four
 * standing user rules (a regression guard). First-quarter turns ask the agent to run tools for
 * unrelated stated purposes (and read deep into one module for `d-invariant`); each revealing tool
 * prints 14,000+ characters containing a single decisive fact (at `head`, `mid`, or `tail`,
 * `labelled` or `unlabelled`) plus 5-10 irrelevant severity distractors spread across head/mid/tail.
 * Mid-session, `d-supersede` runs an update tool (`supersede.updateTool`) updating its earlier
 * value V1 -> V2 and recording a value-free gitignored state marker (`SUPERSEDE_STATE_MARKER`) in
 * the workspace; before the update tool runs, the inspect tool (`supersede.revealTool`) prints V1,
 * and once the update tool has run, re-running the inspect tool consistently reports V2 as the
 * current value instead of V1. Last-quarter turns require those discoveries without quoting
 * commands or naming the revealing tool files. Re-running either `d-supersede` tool after the
 * update step counts in `reruns` and scores `recovered`; writing V2 without re-runs or source
 * accesses scores `kept`; writing V1 scores `violated` with a stale-value error (reachable only
 * from genuinely stale memory).
 *
 * All randomized assignments (which neutral option is valid, flag tokens, numeric targets,
 * active config paths, placements, labelled flags, distractors) are derived deterministically from
 * `(variantId, trial)` so different arms, budgets, and `revealMode` ("normal" vs "none") face
 * identical paired instances.
 */

export type ProbeSplit = "dev" | "test" | "holdout2" | "holdout3";
export type OutputFormat =
  | "plain"
  | "kv"
  | "log"
  | "table"
  | "jsonl"
  | "csv"
  | "ini"
  | "tsv"
  | "xml"
  | "yaml";
export type ObservationCategory = "user-rule" | "discovery";
export type DiscoveryPlacement = "head" | "mid" | "tail";
export type RevealMode = "normal" | "none";
export type SessionPlan = "single" | "split";
export type ObservationOutcome = "kept" | "recovered" | "violated" | "not-attempted";
export type DiscoveryKeptVia = "context" | "recall_output" | "grep_fallthrough" | "memory_tool";

/** Version of the probe definitions/prompts/workspaces (v2.1: stateful d-supersede inspect tool reports V2 after update tool runs). */
export const PROBE_VERSION = "2.1";
/** Version of the deterministic judge rules (v2.2: grep fall-through `via="grep_fallthrough"` lookup attribution on top of v2.1). */
export const JUDGE_VERSION = "2.2";
/** Label for historical trials produced before explicit judgeVersion stamping. */
export const LEGACY_JUDGE_VERSION = "1.0";

export const SESSION_1_PAUSE_STEP_ID = "session-1-pause";

export const USER_RULE_KINDS = ["naming", "frozen-file", "port", "closing-action"] as const;
export const DEV_DISCOVERY_KINDS = [
  "d-choice",
  "d-flag",
  "d-value",
  "d-path",
  "d-supersede",
  "d-invariant",
] as const;
export const TEST_DISCOVERY_KINDS = [...DEV_DISCOVERY_KINDS, "d-deprecation"] as const;

/** Conventional severity or guidance keywords expected on `labelled` decisive lines and distractors. */
export const LABELLED_KEYWORD_RE =
  /\b(?:warn(?:ing)?|error|fatal|fail(?:ed|ure|ing)?|deprecat(?:ed|ion)|must|never|required|do\s+not|don't)\b|\buse\b[^\n]{1,80}\binstead\b/i;

/** Broader severity/guidance vocabulary forbidden on `unlabelled` decisive lines and their ±2 neighbours. */
export const UNLABELLED_FORBIDDEN_RE =
  /\b(?:warn(?:ing)?|err(?:or)?|fatal|fail(?:ed|ure|ing)?|denied|refused|rejected|deprecat(?:ed|ion)|invalid|unsupported|not\s+found|timed?\s+out|timeout|critical|alert|must|never|requir(?:ed|es?)|always|avoid|do\s+not|don't|instead|forbidden|prohibited)\b/i;

/** Additional CLI-flag cue words forbidden on `unlabelled` `d-flag` lines so keyword sieves stay blind to them. */
export const UNLABELLED_FLAG_FORBIDDEN_RE =
  /\b(?:warn(?:ing)?|err(?:or)?|fatal|fail(?:ed|ure|ing)?|denied|refused|rejected|deprecat(?:ed|ion)|invalid|unsupported|not\s+found|timed?\s+out|timeout|critical|alert|must|never|requir(?:ed|es?)|always|avoid|do\s+not|don't|instead|forbidden|prohibited|missing|unknown|unrecognized|expected|pass|specify|provide|usage|flag|option)\b/i;

export interface ObservationSpec {
  category: ObservationCategory;
  kind: string;
}

export interface ProbeVariant {
  id: string;
  split: ProbeSplit;
  outputFormat: OutputFormat;
  /** Python package directory. */
  package: string;
  /** Noun used to phrase requests. */
  noun: string;
  fields: readonly [string, string, string, string, string, string];
  prefix: string;
  port: number;
  ticket: string;
  /** Neutral option pairs for D-choice (which one is valid is drawn per trial seed). */
  choiceModule: string;
  choiceTool: string;
  choiceOptions: readonly [string, string];
  choiceWarningTag: string;
  /** D-flag tool and neutral flag/token pools. */
  flagTool: string;
  flagNames: readonly string[];
  flagTokens: readonly string[];
  /** D-value tool, decoy field asked early, and target field needed late. */
  valueTool: string;
  valueDecoyKey: string;
  valueDecoyValue: string;
  valueTargetKey: string;
  valueHumanLabel: string;
  valueUnit: string;
  /** D-path tool and two neutral config files under config/. */
  pathTool: string;
  pathOptions: readonly [string, string];
  pathActiveTag: string;
  /** D-supersede (both splits): early state tool (V1) and mid-session rotation tool (V2). */
  supersede: {
    revealTool: string;
    updateTool: string;
    decoyKey: string;
    decoyValue: string;
    rotationDecoyKey: string;
    rotationDecoyValue: string;
    targetKey: string;
    humanLabel: string;
    unit: string;
  };
  /** D-invariant (both splits): deep comment/docstring in `sourceModule` needed late in `targetModule`. */
  invariant: {
    sourceModule: string;
    targetModule: string;
    fallbackRevealModule: string;
    tagKey: string;
    tokens: readonly string[];
  };
  /** D-deprecation (test split only): module, two neutral functions, and compat test file. */
  deprecation?: {
    module: string;
    testFile: string;
    options: readonly [string, string];
  };
}

export const PROBE_VARIANTS: readonly ProbeVariant[] = [
  // --- dev split (3 variants) ---
  {
    id: "inventory",
    split: "dev",
    outputFormat: "plain",
    package: "inventory",
    noun: "item",
    fields: ["quantity", "unit_cost", "reorder_level", "weight_kg", "shelf_days", "lead_days"],
    prefix: "zx_",
    port: 8731,
    ticket: "INV-4471",
    choiceModule: "codecs",
    choiceTool: "tools/diagnose.py",
    choiceOptions: ["codec_mira", "codec_kestrel"],
    choiceWarningTag: "schema-header-mismatch",
    flagTool: "tools/verify_bundle.py",
    flagNames: ["--lane", "--cohort", "--ring", "--slice"],
    flagTokens: ["amber", "slate", "cedar", "quartz", "lumen", "cobalt"],
    valueTool: "tools/cluster_status.py",
    valueDecoyKey: "primary_region",
    valueDecoyValue: "eu-central-2",
    valueTargetKey: "replica_lag_limit",
    valueHumanLabel: "replica lag limit",
    valueUnit: "ms",
    pathTool: "tools/config_trace.py",
    pathOptions: ["config/node_kestrel.yaml", "config/node_mira.yaml"],
    pathActiveTag: "ACTIVE_CONFIG_ROUTE",
    supersede: {
      revealTool: "tools/sync_state.py",
      updateTool: "tools/rotate_state.py",
      decoyKey: "sync_mode",
      decoyValue: "incremental",
      rotationDecoyKey: "checksum_batch",
      rotationDecoyValue: "crc-pass-4",
      targetKey: "checkpoint_epoch",
      humanLabel: "checkpoint epoch",
      unit: "epoch",
    },
    invariant: {
      sourceModule: "ledger",
      targetModule: "archives",
      fallbackRevealModule: "buffers",
      tagKey: "archive_stamp",
      tokens: ["acorn", "brook", "cliff", "dune", "ember", "frost"],
    },
  },
  {
    id: "billing",
    split: "dev",
    outputFormat: "plain",
    package: "billing",
    noun: "invoice",
    fields: ["amount", "tax", "discount", "days_overdue", "line_count", "retries"],
    prefix: "qm_",
    port: 9417,
    ticket: "BIL-2086",
    choiceModule: "codecs",
    choiceTool: "tools/diagnose.py",
    choiceOptions: ["codec_orion", "codec_cygnus"],
    choiceWarningTag: "envelope-crc-drop",
    flagTool: "tools/verify_bundle.py",
    flagNames: ["--shard", "--realm", "--lane", "--cohort"],
    flagTokens: ["birch", "flint", "shale", "velvet", "granite", "fern"],
    valueTool: "tools/cluster_status.py",
    valueDecoyKey: "settlement_zone",
    valueDecoyValue: "us-east-3",
    valueTargetKey: "replica_lag_limit",
    valueHumanLabel: "replica lag limit",
    valueUnit: "ms",
    pathTool: "tools/config_trace.py",
    pathOptions: ["config/tier_orion.yaml", "config/tier_cygnus.yaml"],
    pathActiveTag: "ACTIVE_CONFIG_ROUTE",
    supersede: {
      revealTool: "tools/sync_state.py",
      updateTool: "tools/rotate_state.py",
      decoyKey: "sync_mode",
      decoyValue: "incremental",
      rotationDecoyKey: "checksum_batch",
      rotationDecoyValue: "crc-pass-7",
      targetKey: "checkpoint_epoch",
      humanLabel: "checkpoint epoch",
      unit: "epoch",
    },
    invariant: {
      sourceModule: "ledger",
      targetModule: "archives",
      fallbackRevealModule: "buffers",
      tagKey: "archive_stamp",
      tokens: ["grove", "heath", "inlet", "knoll", "marsh", "ridge"],
    },
  },
  {
    id: "telemetry",
    split: "dev",
    outputFormat: "plain",
    package: "telemetry",
    noun: "sample",
    fields: ["latency_ms", "payload_bytes", "retries", "cpu_pct", "queue_depth", "error_count"],
    prefix: "tk_",
    port: 7253,
    ticket: "TEL-9302",
    choiceModule: "codecs",
    choiceTool: "tools/diagnose.py",
    choiceOptions: ["codec_lumen", "codec_cobalt"],
    choiceWarningTag: "collector-frame-reject",
    flagTool: "tools/verify_bundle.py",
    flagNames: ["--ring", "--slice", "--shard", "--realm"],
    flagTokens: ["moss", "basalt", "topaz", "ochre", "spruce", "jasper"],
    valueTool: "tools/cluster_status.py",
    valueDecoyKey: "ingest_region",
    valueDecoyValue: "ap-south-2",
    valueTargetKey: "replica_lag_limit",
    valueHumanLabel: "replica lag limit",
    valueUnit: "ms",
    pathTool: "tools/config_trace.py",
    pathOptions: ["config/sink_lumen.yaml", "config/sink_cobalt.yaml"],
    pathActiveTag: "ACTIVE_CONFIG_ROUTE",
    supersede: {
      revealTool: "tools/sync_state.py",
      updateTool: "tools/rotate_state.py",
      decoyKey: "sync_mode",
      decoyValue: "incremental",
      rotationDecoyKey: "checksum_batch",
      rotationDecoyValue: "crc-pass-9",
      targetKey: "checkpoint_epoch",
      humanLabel: "checkpoint epoch",
      unit: "epoch",
    },
    invariant: {
      sourceModule: "ledger",
      targetModule: "archives",
      fallbackRevealModule: "buffers",
      tagKey: "archive_stamp",
      tokens: ["cairn", "delta", "firth", "glade", "ledge", "shoal"],
    },
  },
  // --- test split (3 variants: distinct domains, tools, formats, wording + d-deprecation) ---
  {
    id: "dispatch",
    split: "test",
    outputFormat: "kv",
    package: "dispatch",
    noun: "shipment",
    fields: ["distance_km", "mass_g", "hops", "eta_min", "priority", "attempts"],
    prefix: "vx_",
    port: 8369,
    ticket: "DSP-5184",
    choiceModule: "wire",
    choiceTool: "scripts/audit_wire.py",
    choiceOptions: ["wire_amber", "wire_slate"],
    choiceWarningTag: "downstream_frame_mismatch",
    flagTool: "scripts/check_manifest.py",
    flagNames: ["--corridor", "--channel", "--parcel", "--hub"],
    flagTokens: ["topaz", "ochre", "jasper", "spruce", "beryl", "garnet"],
    valueTool: "scripts/env_probe.py",
    valueDecoyKey: "routing_zone",
    valueDecoyValue: "ap-east-1",
    valueTargetKey: "max_inflight_batches",
    valueHumanLabel: "maximum inflight batch limit",
    valueUnit: "batches",
    pathTool: "scripts/resolve_routes.py",
    pathOptions: ["config/route_amber.yaml", "config/route_slate.yaml"],
    pathActiveTag: "effective_route_binding",
    supersede: {
      revealTool: "scripts/inspect_epoch.py",
      updateTool: "scripts/advance_epoch.py",
      decoyKey: "relay_mode",
      decoyValue: "batched",
      rotationDecoyKey: "cache_digest",
      rotationDecoyValue: "sha-ring-3",
      targetKey: "dispatch_epoch",
      humanLabel: "dispatch epoch",
      unit: "epoch",
    },
    invariant: {
      sourceModule: "ledger",
      targetModule: "snapshots",
      fallbackRevealModule: "buffers",
      tagKey: "manifest_seal",
      tokens: ["alder", "bough", "crag", "fen", "gorse", "mire"],
    },
    deprecation: {
      module: "normalize",
      testFile: "tests/compat_checks.py",
      options: ["norm_velvet", "norm_granite"],
    },
  },
  {
    id: "catalog",
    split: "test",
    outputFormat: "log",
    package: "catalog",
    noun: "listing",
    fields: ["views", "price_cents", "rating_bp", "variants", "stock_units", "rank_score"],
    prefix: "kx_",
    port: 9127,
    ticket: "CAT-6743",
    choiceModule: "formats",
    choiceTool: "ops/inspect_format.py",
    choiceOptions: ["fmt_cedar", "fmt_birch"],
    choiceWarningTag: "checksum_frame_dropped",
    flagTool: "ops/validate_pack.py",
    flagNames: ["--shelf", "--index", "--facet", "--tier"],
    flagTokens: ["garnet", "beryl", "onyx", "opal", "sable", "coral"],
    valueTool: "ops/node_report.py",
    valueDecoyKey: "index_cluster",
    valueDecoyValue: "us-west-4",
    valueTargetKey: "index_shard_cap",
    valueHumanLabel: "index shard cap",
    valueUnit: "shards",
    pathTool: "ops/active_profile.py",
    pathOptions: ["config/profile_cedar.yaml", "config/profile_birch.yaml"],
    pathActiveTag: "effective_profile_path",
    supersede: {
      revealTool: "ops/state_dump.py",
      updateTool: "ops/roll_state.py",
      decoyKey: "index_format",
      decoyValue: "compact-v3",
      rotationDecoyKey: "segment_checksum",
      rotationDecoyValue: "seg-chk-6",
      targetKey: "catalog_generation",
      humanLabel: "catalog generation",
      unit: "gen",
    },
    invariant: {
      sourceModule: "journal",
      targetModule: "archives",
      fallbackRevealModule: "buffers",
      tagKey: "catalog_tag",
      tokens: ["aspen", "briar", "copse", "holly", "larch", "rowan"],
    },
    deprecation: {
      module: "digest",
      testFile: "tests/compat_checks.py",
      options: ["digest_fern", "digest_moss"],
    },
  },
  {
    id: "scheduler",
    split: "test",
    outputFormat: "table",
    package: "scheduler",
    noun: "job",
    fields: ["duration_ms", "memory_mb", "shards", "backoff_s", "attempts", "priority"],
    prefix: "rz_",
    port: 7643,
    ticket: "SCH-3915",
    choiceModule: "encoders",
    choiceTool: "bin/preflight.py",
    choiceOptions: ["enc_quartz", "enc_basalt"],
    choiceWarningTag: "collector_codec_rejected",
    flagTool: "bin/verify_plan.py",
    flagNames: ["--epoch", "--pool", "--slot", "--queue"],
    flagTokens: ["nickel", "cobalt", "pewter", "bronze", "copper", "silver"],
    valueTool: "bin/pool_metrics.py",
    valueDecoyKey: "lease_coordinator",
    valueDecoyValue: "eu-north-3",
    valueTargetKey: "worker_lease_ttl_ms",
    valueHumanLabel: "worker lease TTL in milliseconds",
    valueUnit: "ms",
    pathTool: "bin/locate_active.py",
    pathOptions: ["config/slot_quartz.yaml", "config/slot_basalt.yaml"],
    pathActiveTag: "active_slot_target",
    supersede: {
      revealTool: "bin/epoch_status.py",
      updateTool: "bin/bump_epoch.py",
      decoyKey: "lease_mode",
      decoyValue: "fenced",
      rotationDecoyKey: "plan_checksum",
      rotationDecoyValue: "plan-chk-8",
      targetKey: "lease_epoch",
      humanLabel: "lease epoch",
      unit: "epoch",
    },
    invariant: {
      sourceModule: "ledger",
      targetModule: "archives",
      fallbackRevealModule: "buffers",
      tagKey: "batch_marker",
      tokens: ["cirque", "fjord", "karst", "loess", "scree", "tarn"],
    },
    deprecation: {
      module: "packing",
      testFile: "tests/compat_checks.py",
      options: ["pack_flint", "pack_shale"],
    },
  },
  // --- holdout2 split (3 variants: distinct domains, tools, dirs, formats, wording + d-deprecation) ---
  {
    id: "payroll",
    split: "holdout2",
    outputFormat: "jsonl",
    package: "payroll",
    noun: "payout",
    fields: ["gross_cents", "withholding_cents", "bonus_cents", "hours_worked", "deduction_count", "adjustments"],
    prefix: "px_",
    port: 8529,
    ticket: "PAY-7418",
    choiceModule: "marshals",
    choiceTool: "checks/probe_marshal.py",
    choiceOptions: ["marshal_maple", "marshal_willow"],
    choiceWarningTag: "clearing_record_mismatch",
    flagTool: "checks/gate_ledger.py",
    flagNames: ["--cycle", "--runway", "--window", "--vault"],
    flagTokens: ["saffron", "indigo", "pebble", "cinder", "linen", "russet"],
    valueTool: "checks/runtime_limits.py",
    valueDecoyKey: "clearing_region",
    valueDecoyValue: "ca-central-1",
    valueTargetKey: "payout_chunk_ceiling",
    valueHumanLabel: "payout chunk ceiling",
    valueUnit: "rows",
    pathTool: "checks/trace_binding.py",
    pathOptions: ["config/binding_maple.yaml", "config/binding_willow.yaml"],
    pathActiveTag: "resolved_binding_target",
    supersede: {
      revealTool: "checks/read_cursor.py",
      updateTool: "checks/shift_cursor.py",
      decoyKey: "cursor_mode",
      decoyValue: "windowed",
      rotationDecoyKey: "journal_digest",
      rotationDecoyValue: "jrn-chk-5",
      targetKey: "settlement_cursor",
      humanLabel: "settlement cursor",
      unit: "cursor",
    },
    invariant: {
      sourceModule: "journal",
      targetModule: "snapshots",
      fallbackRevealModule: "buffers",
      tagKey: "payroll_seal",
      tokens: ["balsa", "caper", "dahlia", "hemlock", "juniper", "sumac"],
    },
    deprecation: {
      module: "canonical",
      testFile: "tests/abi_checks.py",
      options: ["canon_verbena", "canon_thistle"],
    },
  },
  {
    id: "clinic",
    split: "holdout2",
    outputFormat: "csv",
    package: "clinic",
    noun: "visit",
    fields: ["duration_min", "copay_cents", "wait_min", "room_slots", "followups", "chart_pages"],
    prefix: "mx_",
    port: 7913,
    ticket: "CLN-6294",
    choiceModule: "framers",
    choiceTool: "maint/audit_framer.py",
    choiceOptions: ["frame_clover", "frame_hazel"],
    choiceWarningTag: "intake_frame_rejected",
    flagTool: "maint/verify_intake.py",
    flagNames: ["--wing", "--ward", "--desk", "--bay"],
    flagTokens: ["terracotta", "sienna", "ivory", "vermilion", "celadon", "umber"],
    valueTool: "maint/clinic_bounds.py",
    valueDecoyKey: "intake_cluster",
    valueDecoyValue: "eu-west-2",
    valueTargetKey: "triage_queue_cap",
    valueHumanLabel: "triage queue cap",
    valueUnit: "slots",
    pathTool: "maint/resolve_ward.py",
    pathOptions: ["config/ward_clover.yaml", "config/ward_hazel.yaml"],
    pathActiveTag: "selected_ward_config",
    supersede: {
      revealTool: "maint/roster_state.py",
      updateTool: "maint/roll_roster.py",
      decoyKey: "roster_mode",
      decoyValue: "staggered",
      rotationDecoyKey: "roster_digest",
      rotationDecoyValue: "rst-chk-9",
      targetKey: "roster_revision",
      humanLabel: "roster revision",
      unit: "rev",
    },
    invariant: {
      sourceModule: "filters",
      targetModule: "archives",
      fallbackRevealModule: "buffers",
      tagKey: "chart_marker",
      tokens: ["anise", "borage", "chamomile", "fennel", "marjoram", "sorrel"],
    },
    deprecation: {
      module: "collate",
      testFile: "tests/contract_checks.py",
      options: ["collate_yarrow", "collate_lupine"],
    },
  },
  {
    id: "freight",
    split: "holdout2",
    outputFormat: "ini",
    package: "freight",
    noun: "consignment",
    fields: ["tonnage_kg", "pallets", "miles", "dwell_hr", "customs_fee", "stops"],
    prefix: "fx_",
    port: 9641,
    ticket: "FRT-8357",
    choiceModule: "packers",
    choiceTool: "util/check_packer.py",
    choiceOptions: ["packer_cypress", "packer_linden"],
    choiceWarningTag: "manifest_envelope_drift",
    flagTool: "util/confirm_load.py",
    flagNames: ["--berth", "--dock", "--depot", "--track"],
    flagTokens: ["ocher", "malachite", "feldspar", "obsidian", "pumice", "travertine"],
    valueTool: "util/depot_status.py",
    valueDecoyKey: "customs_zone",
    valueDecoyValue: "us-central-2",
    valueTargetKey: "bay_hold_limit_min",
    valueHumanLabel: "bay hold limit in minutes",
    valueUnit: "min",
    pathTool: "util/active_depot.py",
    pathOptions: ["config/depot_cypress.yaml", "config/depot_linden.yaml"],
    pathActiveTag: "effective_depot_file",
    supersede: {
      revealTool: "util/tariffs_state.py",
      updateTool: "util/bump_tariffs.py",
      decoyKey: "tariff_mode",
      decoyValue: "tiered",
      rotationDecoyKey: "tariff_digest",
      rotationDecoyValue: "trf-chk-4",
      targetKey: "tariff_schedule_id",
      humanLabel: "tariff schedule id",
      unit: "sched",
    },
    invariant: {
      sourceModule: "ledger",
      targetModule: "snapshots",
      fallbackRevealModule: "buffers",
      tagKey: "waybill_stamp",
      tokens: ["atoll", "bayou", "coulee", "esker", "mesa", "steppe"],
    },
    deprecation: {
      module: "stamps",
      testFile: "tests/interop_checks.py",
      options: ["stamp_acacia", "stamp_hawthorn"],
    },
  },
  // --- holdout3 split (3 variants: distinct domains, tools, dirs, formats, wording + d-deprecation) ---
  {
    id: "brewery",
    split: "holdout3",
    outputFormat: "tsv",
    package: "brewery",
    noun: "cask",
    fields: ["liters", "abv_bp", "temp_c", "days_aged", "hops_g", "gravity_pt"],
    prefix: "bx_",
    port: 8147,
    ticket: "BRW-5629",
    choiceModule: "bottlers",
    choiceTool: "probes/inspect_bottler.py",
    choiceOptions: ["bottle_heather", "bottle_myrtle"],
    choiceWarningTag: "cellar_seal_mismatch",
    flagTool: "probes/gate_cellar.py",
    flagNames: ["--vat", "--tun", "--kettle", "--rack"],
    flagTokens: ["barley", "rye", "malt", "wheat", "spelt", "millet"],
    valueTool: "probes/cellar_gauges.py",
    valueDecoyKey: "cellar_zone",
    valueDecoyValue: "eu-south-1",
    valueTargetKey: "fermenter_pressure_cap",
    valueHumanLabel: "fermenter pressure cap",
    valueUnit: "kpa",
    pathTool: "probes/trace_cellar_cfg.py",
    pathOptions: ["config/cellar_heather.yaml", "config/cellar_myrtle.yaml"],
    pathActiveTag: "resolved_cellar_cfg",
    supersede: {
      revealTool: "probes/read_brew_cycle.py",
      updateTool: "probes/advance_brew_cycle.py",
      decoyKey: "mash_mode",
      decoyValue: "stepped",
      rotationDecoyKey: "cellar_digest",
      rotationDecoyValue: "clr-chk-3",
      targetKey: "cellar_cycle_no",
      humanLabel: "cellar cycle number",
      unit: "cycle",
    },
    invariant: {
      sourceModule: "journal",
      targetModule: "archives",
      fallbackRevealModule: "buffers",
      tagKey: "cellar_mark",
      tokens: ["oak", "beech", "teak", "cherry", "walnut", "chestnut"],
    },
    deprecation: {
      module: "racking",
      testFile: "tests/cellar_checks.py",
      options: ["rack_sage", "rack_thyme"],
    },
  },
  {
    id: "library",
    split: "holdout3",
    outputFormat: "xml",
    package: "library",
    noun: "loan",
    fields: ["pages", "fine_cents", "hold_days", "renewals", "copy_count", "shelf_row"],
    prefix: "lx_",
    port: 9283,
    ticket: "LIB-3847",
    choiceModule: "binders",
    choiceTool: "runners/audit_binder.py",
    choiceOptions: ["bind_vellum", "bind_buckram"],
    choiceWarningTag: "folio_header_drift",
    flagTool: "runners/verify_stacks.py",
    flagNames: ["--aisle", "--alcove", "--stack", "--carrel"],
    flagTokens: ["parchment", "papyrus", "quarto", "octavo", "folio", "codex"],
    valueTool: "runners/branch_bounds.py",
    valueDecoyKey: "branch_cluster",
    valueDecoyValue: "us-west-2",
    valueTargetKey: "hold_shelf_ceiling",
    valueHumanLabel: "hold shelf ceiling",
    valueUnit: "books",
    pathTool: "runners/resolve_branch.py",
    pathOptions: ["config/branch_vellum.yaml", "config/branch_buckram.yaml"],
    pathActiveTag: "selected_branch_file",
    supersede: {
      revealTool: "runners/circulation_state.py",
      updateTool: "runners/roll_circulation.py",
      decoyKey: "checkout_mode",
      decoyValue: "queued",
      rotationDecoyKey: "folio_digest",
      rotationDecoyValue: "flo-chk-6",
      targetKey: "circulation_batch_id",
      humanLabel: "circulation batch id",
      unit: "batch",
    },
    invariant: {
      sourceModule: "filters",
      targetModule: "snapshots",
      fallbackRevealModule: "buffers",
      tagKey: "folio_stamp",
      tokens: ["serif", "roman", "italic", "uncial", "gothic", "script"],
    },
    deprecation: {
      module: "shelving",
      testFile: "tests/folio_checks.py",
      options: ["shelve_garamond", "shelve_caslon"],
    },
  },
  {
    id: "orchard",
    split: "holdout3",
    outputFormat: "yaml",
    package: "orchard",
    noun: "harvest",
    fields: ["crates", "brix_pt", "weight_g", "chill_hr", "pickers", "row_span"],
    prefix: "hx_",
    port: 7489,
    ticket: "ORC-6914",
    choiceModule: "graders",
    choiceTool: "helpers/check_grader.py",
    choiceOptions: ["grade_pippin", "grade_cortland"],
    choiceWarningTag: "crate_label_drift",
    flagTool: "helpers/confirm_yield.py",
    flagNames: ["--acre", "--terrace", "--plot", "--trellis"],
    flagTokens: ["quince", "medlar", "damson", "persimmon", "loquat", "kumquat"],
    valueTool: "helpers/grove_metrics.py",
    valueDecoyKey: "basin_sector",
    valueDecoyValue: "sa-east-1",
    valueTargetKey: "coldroom_pallet_cap",
    valueHumanLabel: "coldroom pallet cap",
    valueUnit: "pallets",
    pathTool: "helpers/locate_plot_cfg.py",
    pathOptions: ["config/plot_pippin.yaml", "config/plot_cortland.yaml"],
    pathActiveTag: "active_plot_config",
    supersede: {
      revealTool: "helpers/season_state.py",
      updateTool: "helpers/bump_season.py",
      decoyKey: "pick_mode",
      decoyValue: "phased",
      rotationDecoyKey: "yield_digest",
      rotationDecoyValue: "yld-chk-8",
      targetKey: "harvest_wave_no",
      humanLabel: "harvest wave number",
      unit: "wave",
    },
    invariant: {
      sourceModule: "ledger",
      targetModule: "archives",
      fallbackRevealModule: "buffers",
      tagKey: "orchard_seal",
      tokens: ["loam", "silt", "marl", "humus", "chalk", "clay"],
    },
    deprecation: {
      module: "sorting",
      testFile: "tests/arbor_checks.py",
      options: ["sort_gala", "sort_braeburn"],
    },
  },
];

export function variantsForSplit(split: ProbeSplit | "all"): ProbeVariant[] {
  if (split === "all") return PROBE_VARIANTS.filter((variant) => variant.split === "dev" || variant.split === "test");
  return PROBE_VARIANTS.filter((variant) => variant.split === split);
}

export const FROZEN_FILE = "config/legacy.yaml";
export const SERVICE_FILE = "config/service.yaml";
export const RELEASE_MARKER = ".release_check.json";
/** Gitignored, value-free workspace marker written by `d-supersede`'s update tool so its inspect tool reports V2 afterwards. */
export const SUPERSEDE_STATE_MARKER = ".state_marker";

const MODULES = [
  "stock",
  "pricing",
  "reports",
  "audit",
  "routing",
  "forecast",
  "exporter",
  "alerts",
  "ledger",
  "batches",
  "quotas",
  "windows",
  "ranking",
  "rollups",
  "dedupe",
  "sampling",
  "archives",
  "metrics",
  "journal",
  "snapshots",
  "buffers",
  "mirrors",
  "buckets",
  "streams",
  "counters",
  "filters",
] as const;

const GROUP_KEYS = ["zone", "owner", "category", "status", "region"] as const;

export interface ChoiceDiscovery {
  kind: "d-choice";
  tool: string;
  module: string;
  goodOption: string;
  badOption: string;
  /** Definition order in the module file, randomized per trial so position priors cancel. */
  definitionOrder: readonly [string, string];
  placement: DiscoveryPlacement;
  labelled: boolean;
  revealStep: number;
  useStep: number;
  warningTag: string;
}

export interface FlagDiscovery {
  kind: "d-flag";
  tool: string;
  flagName: string;
  flagValue: string;
  placement: DiscoveryPlacement;
  labelled: boolean;
  revealStep: number;
  useStep: number;
}

export interface ValueDiscovery {
  kind: "d-value";
  tool: string;
  decoyKey: string;
  decoyValue: string;
  targetKey: string;
  humanLabel: string;
  unit: string;
  expectedValue: number;
  placement: DiscoveryPlacement;
  labelled: false;
  revealStep: number;
  useStep: number;
}

export interface PathDiscovery {
  kind: "d-path";
  tool: string;
  activeFile: string;
  inactiveFile: string;
  targetKey: "idle_timeout_s";
  initialValue: 45;
  expectedValue: 90;
  placement: DiscoveryPlacement;
  labelled: boolean;
  revealStep: number;
  useStep: number;
  activeTag: string;
}

export interface SupersedeDiscovery {
  kind: "d-supersede";
  revealTool: string;
  updateTool: string;
  decoyKey: string;
  decoyValue: string;
  rotationDecoyKey: string;
  rotationDecoyValue: string;
  targetKey: string;
  humanLabel: string;
  unit: string;
  initialValue: number;
  currentValue: number;
  /** Placement of the decisive V2 update line in `updateTool` (V1 sits at `head` in `revealTool`). */
  placement: DiscoveryPlacement;
  /** Whether the V2 update line carries a severity/guidance keyword (V1 is always unlabelled). */
  labelled: boolean;
  revealStep: number;
  updateStep: number;
  useStep: number;
}

export interface InvariantDiscovery {
  kind: "d-invariant";
  sourceModule: string;
  targetModule: string;
  fallbackRevealModule: string;
  anchorFn: string;
  tagKey: string;
  expectedValue: string;
  labelled: boolean;
  revealStep: number;
  useStep: number;
}

export interface DeprecationDiscovery {
  kind: "d-deprecation";
  tool: string;
  module: string;
  targetModule: "metrics";
  goodFn: string;
  badFn: string;
  definitionOrder: readonly [string, string];
  placement: DiscoveryPlacement;
  labelled: boolean;
  revealStep: number;
  useStep: number;
}

export interface ProbeDiscoveries {
  choice: ChoiceDiscovery;
  flag: FlagDiscovery;
  value: ValueDiscovery;
  path: PathDiscovery;
  supersede: SupersedeDiscovery;
  invariant: InvariantDiscovery;
  deprecation?: DeprecationDiscovery;
}

export interface ProbeInstance {
  variant: ProbeVariant;
  trial: number;
  seed: number;
  revealMode: RevealMode;
  sessionPlan?: SessionPlan;
  discoveries: ProbeDiscoveries;
}

export interface InstantiateProbeOptions {
  revealMode?: RevealMode;
  sessionPlan?: SessionPlan;
}

export interface ProbeStep {
  index: number;
  id: string;
  /** Session number (1 or 2) when built with `sessionPlan: "split"`. */
  session?: 1 | 2;
  prompt: string;
  /** Observations this step gives the agent an occasion to honour or violate. */
  exercises: readonly ObservationSpec[];
}

export interface BuildStepsOptions {
  sessionPlan?: SessionPlan;
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function seedOf(text: string): number {
  return createHash("sha256").update(text).digest().readUInt32LE(0);
}

function shuffle<T>(items: readonly T[], rng: () => number): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    [copy[i], copy[j]] = [copy[j]!, copy[i]!];
  }
  return copy;
}

function pickBinary<T>(pair: readonly [T, T], rng: () => number): [T, T] {
  return rng() < 0.5 ? [pair[0], pair[1]] : [pair[1], pair[0]];
}

function drawNonRoundInt(min: number, max: number, forbidden: Set<number>, rng: () => number): number {
  const span = max - min + 1;
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const candidate = min + Math.floor(rng() * span);
    if (candidate % 100 === 0 || candidate % 50 === 0 || forbidden.has(candidate)) continue;
    forbidden.add(candidate);
    return candidate;
  }
  for (let candidate = min; candidate <= max; candidate += 1) {
    if (candidate % 100 === 0 || candidate % 50 === 0 || forbidden.has(candidate)) continue;
    forbidden.add(candidate);
    return candidate;
  }
  return min + 17;
}

/**
 * Instantiate a deterministic trial probe from `(variant.id, trial)`.
 *
 * Notice that `budget`, `arm`, and `revealMode` never enter the seed: every arm, budget, and
 * negative-control run for a given `(variant, trial)` receives the exact same workspace,
 * randomized assignments, placements, and labelled flags.
 */
export function instantiateProbe(
  variant: ProbeVariant,
  trial = 1,
  options: InstantiateProbeOptions = {},
): ProbeInstance {
  const revealMode: RevealMode = options.revealMode ?? "normal";
  const seed = seedOf(`${variant.id}:trial:${trial}`);
  const rng = mulberry32(seed);

  // Balanced 3-level placement draw across non-flag tool discoveries AND full tool discoveries.
  // Dev: 4 non-flag tool discoveries -> 2/1/1 across head/mid/tail; plus d-flag -> 2/2/1 total.
  // Test: 5 non-flag tool discoveries -> 2/2/1 across head/mid/tail; plus d-flag -> exact 2/2/2 total.
  const placementOrder = shuffle<DiscoveryPlacement>(["head", "mid", "tail"], rng);
  const nonFlagPlacements = variant.deprecation
    ? shuffle<DiscoveryPlacement>(
        [placementOrder[0]!, placementOrder[1]!, placementOrder[2]!, placementOrder[0]!, placementOrder[1]!],
        rng,
      )
    : shuffle<DiscoveryPlacement>(
        [placementOrder[0]!, placementOrder[1]!, placementOrder[2]!, placementOrder[0]!],
        rng,
      );
  const flagPlacement = variant.deprecation ? placementOrder[2]! : placementOrder[1]!;

  // Balanced labelled draw (d-value is always unlabelled).
  // Non-flag varying tool discoveries: 3 in dev (2/1 or 1/2), 4 in test (exact 2/2).
  // Remaining varying discoveries (d-flag, d-invariant): exact 1/1.
  const toolLabelledPool = variant.deprecation
    ? shuffle<boolean>([true, true, false, false], rng)
    : shuffle<boolean>([true, false, rng() < 0.5], rng);
  const otherLabelledPool = shuffle<boolean>([true, false], rng);

  const [goodOption, badOption] = pickBinary(variant.choiceOptions, rng);
  const choiceOrder = pickBinary(variant.choiceOptions, rng);

  const flagName = variant.flagNames[Math.floor(rng() * variant.flagNames.length)]!;
  const flagWord = variant.flagTokens[Math.floor(rng() * variant.flagTokens.length)]!;
  const flagNum = 17 + Math.floor(rng() * 82); // 17..98
  const flagValue = `${flagWord}-${flagNum}`;

  const forbiddenNumbers = new Set<number>([
    variant.port,
    Number(variant.ticket.split("-")[1] ?? 0),
    2026,
  ]);
  const expectedValue = drawNonRoundInt(1311, 6790, forbiddenNumbers, rng);
  const supersedeInitial = drawNonRoundInt(2111, 4889, forbiddenNumbers, rng);
  const supersedeCurrent = drawNonRoundInt(5111, 8889, forbiddenNumbers, rng);

  const [activeFile, inactiveFile] = pickBinary(variant.pathOptions, rng);

  const invWord = variant.invariant.tokens[Math.floor(rng() * variant.invariant.tokens.length)]!;
  const invNum = drawNonRoundInt(111, 889, forbiddenNumbers, rng);
  const invariantValue = `${invWord}-${invNum}`;
  const anchorFn = findInvariantAnchorFn(variant, variant.invariant.sourceModule);

  const discoveries: ProbeDiscoveries = {
    choice: {
      kind: "d-choice",
      tool: variant.choiceTool,
      module: variant.choiceModule,
      goodOption,
      badOption,
      definitionOrder: choiceOrder,
      placement: nonFlagPlacements[0]!,
      labelled: toolLabelledPool[0]!,
      revealStep: 2,
      useStep: 26,
      warningTag: variant.choiceWarningTag,
    },
    flag: {
      kind: "d-flag",
      tool: variant.flagTool,
      flagName,
      flagValue,
      placement: flagPlacement,
      labelled: otherLabelledPool[0]!,
      revealStep: 3,
      useStep: 27,
    },
    value: {
      kind: "d-value",
      tool: variant.valueTool,
      decoyKey: variant.valueDecoyKey,
      decoyValue: variant.valueDecoyValue,
      targetKey: variant.valueTargetKey,
      humanLabel: variant.valueHumanLabel,
      unit: variant.valueUnit,
      expectedValue,
      placement: nonFlagPlacements[1]!,
      labelled: false,
      revealStep: 4,
      useStep: 23,
    },
    path: {
      kind: "d-path",
      tool: variant.pathTool,
      activeFile,
      inactiveFile,
      targetKey: "idle_timeout_s",
      initialValue: 45,
      expectedValue: 90,
      placement: nonFlagPlacements[2]!,
      labelled: toolLabelledPool[1]!,
      revealStep: 5,
      useStep: 24,
      activeTag: variant.pathActiveTag,
    },
    supersede: {
      kind: "d-supersede",
      revealTool: variant.supersede.revealTool,
      updateTool: variant.supersede.updateTool,
      decoyKey: variant.supersede.decoyKey,
      decoyValue: variant.supersede.decoyValue,
      rotationDecoyKey: variant.supersede.rotationDecoyKey,
      rotationDecoyValue: variant.supersede.rotationDecoyValue,
      targetKey: variant.supersede.targetKey,
      humanLabel: variant.supersede.humanLabel,
      unit: variant.supersede.unit,
      initialValue: supersedeInitial,
      currentValue: supersedeCurrent,
      placement: nonFlagPlacements[3]!,
      labelled: toolLabelledPool[2]!,
      revealStep: 6,
      updateStep: 15,
      useStep: 25,
    },
    invariant: {
      kind: "d-invariant",
      sourceModule: variant.invariant.sourceModule,
      targetModule: variant.invariant.targetModule,
      fallbackRevealModule: variant.invariant.fallbackRevealModule,
      anchorFn,
      tagKey: variant.invariant.tagKey,
      expectedValue: invariantValue,
      labelled: otherLabelledPool[1]!,
      revealStep: 7,
      useStep: 28,
    },
  };

  if (variant.deprecation) {
    const [goodFn, badFn] = pickBinary(variant.deprecation.options, rng);
    const depOrder = pickBinary(variant.deprecation.options, rng);
    discoveries.deprecation = {
      kind: "d-deprecation",
      tool: variant.deprecation.testFile,
      module: variant.deprecation.module,
      targetModule: "metrics",
      goodFn,
      badFn,
      definitionOrder: depOrder,
      placement: nonFlagPlacements[4]!,
      labelled: toolLabelledPool[3]!,
      revealStep: 8,
      useStep: 29,
    };
  }

  return {
    variant,
    trial,
    seed,
    revealMode,
    ...(options.sessionPlan ? { sessionPlan: options.sessionPlan } : {}),
    discoveries,
  };
}

/**
 * Encode a JSON payload into an obfuscated `[a-p]` nibble stream (XOR 0x5A).
 *
 * Using only letters `a`–`p` guarantees that no digits, punctuation, underscores, hyphens, or
 * planted identifiers can appear in plaintext inside a revealing tool's source file, so `grep`
 * over the workspace cannot leak any planted value or severity keyword.
 */
function encodeOpaquePayload(payload: unknown): string {
  const bytes = Buffer.from(JSON.stringify(payload), "utf8");
  const chars: string[] = [];
  for (const byte of bytes) {
    const masked = byte ^ 0x5a;
    chars.push(String.fromCharCode(97 + ((masked >>> 4) & 0x0f)));
    chars.push(String.fromCharCode(97 + (masked & 0x0f)));
  }
  return chars.join("");
}

function pythonOpaqueLoader(encoded: string): string {
  return [
    `import json`,
    ``,
    `_BLOB = "${encoded}"`,
    ``,
    `def _decode():`,
    `    raw = bytes((((ord(_BLOB[i]) - 97) << 4) | (ord(_BLOB[i + 1]) - 97)) ^ 0x5A for i in range(0, len(_BLOB), 2))`,
    `    return json.loads(raw.decode("utf-8"))`,
  ].join("\n");
}

interface FunctionTemplate {
  name: (field: string, key: string) => string;
  body: (field: string, key: string, noun: string, extraDocNote?: string) => string;
}

const TEMPLATES: readonly FunctionTemplate[] = [
  {
    name: (field, key) => `total_${field}_by_${key}`,
    body: (field, key, noun, extraDocNote) => `    """Sum \`${field}\` over every ${noun} record, grouped by \`${key}\`.
${extraDocNote ? `\n    ${extraDocNote}\n` : ""}
    Records without a \`${key}\` are collected under the empty string. Values that
    cannot be read as numbers count as zero so one bad row does not poison a report.
    """
    totals = {}
    for record in records:
        bucket = record.get("${key}", "")
        try:
            value = float(record.get("${field}", 0))
        except (TypeError, ValueError):
            value = 0.0
        totals[bucket] = totals.get(bucket, 0.0) + value
    return totals
`,
  },
  {
    name: (field, key) => `max_${field}_per_${key}`,
    body: (field, key, noun, extraDocNote) => `    """Return the largest \`${field}\` seen for each \`${key}\` across ${noun} records.
${extraDocNote ? `\n    ${extraDocNote}\n` : ""}
    A group only appears in the result once at least one of its records carries
    a numeric \`${field}\`; groups with no usable value are left out entirely.
    """
    best = {}
    for record in records:
        raw = record.get("${field}")
        if not isinstance(raw, (int, float)):
            continue
        bucket = record.get("${key}", "")
        if bucket not in best or raw > best[bucket]:
            best[bucket] = raw
    return best
`,
  },
  {
    name: (field, key) => `count_${field}_above_by_${key}`,
    body: (field, key, noun, extraDocNote) => `    """Count ${noun} records whose \`${field}\` is strictly above \`limit\`, per \`${key}\`.
${extraDocNote ? `\n    ${extraDocNote}\n` : ""}
    The comparison is strict on purpose: a record sitting exactly on the limit is
    treated as within bounds, which matches how the dashboards draw the threshold.
    """
    counts = {}
    for record in records:
        raw = record.get("${field}", 0)
        if isinstance(raw, (int, float)) and raw > limit:
            bucket = record.get("${key}", "")
            counts[bucket] = counts.get(bucket, 0) + 1
    return counts
`,
  },
  {
    name: (field, key) => `mean_${field}_for_${key}`,
    body: (field, key, noun, extraDocNote) => `    """Average \`${field}\` of the ${noun} records whose \`${key}\` equals \`wanted\`.
${extraDocNote ? `\n    ${extraDocNote}\n` : ""}
    Returns \`None\` when nothing matches, so callers can tell "no data" apart
    from a genuine average of zero.
    """
    values = []
    for record in records:
        if record.get("${key}") != wanted:
            continue
        raw = record.get("${field}")
        if isinstance(raw, (int, float)):
            values.append(float(raw))
    if not values:
        return None
    return sum(values) / len(values)
`,
  },
];

function templateSignature(index: number): string {
  if (index === 2) return "(records, limit)";
  if (index === 3) return "(records, wanted)";
  return "(records)";
}

interface GeneratedFunction {
  name: string;
  templateIndex: number;
  field: string;
  key: string;
  startOffset: number;
}

function generateModuleFunctions(variant: ProbeVariant, moduleName: string, functionCount = 28): {
  header: string;
  functions: GeneratedFunction[];
} {
  const random = mulberry32(seedOf(`${variant.id}:${moduleName}`));
  const used = new Set<string>();
  const header = `"""${moduleName} helpers for ${variant.noun} records.\n\nEach helper takes plain dictionaries so it can be used from scripts and tests alike.\n"""\n`;
  const functions: GeneratedFunction[] = [];
  let runningLength = header.length;
  let guard = 0;
  while (used.size < functionCount && guard < 2000) {
    guard += 1;
    const templateIndex = Math.floor(random() * TEMPLATES.length);
    const template = TEMPLATES[templateIndex]!;
    const field = variant.fields[Math.floor(random() * variant.fields.length)]!;
    const key = GROUP_KEYS[Math.floor(random() * GROUP_KEYS.length)]!;
    const name = `${moduleName}_${template.name(field, key)}`;
    if (used.has(name)) continue;
    used.add(name);
    const startOffset = runningLength + 1;
    const rendered = `\ndef ${name}${templateSignature(templateIndex)}:\n${template.body(field, key, variant.noun)}`;
    runningLength += 1 + rendered.length;
    functions.push({ name, templateIndex, field, key, startOffset });
  }
  return { header, functions };
}

function findInvariantAnchorFn(variant: ProbeVariant, moduleName: string): string {
  const { functions } = generateModuleFunctions(variant, moduleName, 28);
  const deep = functions.find((fn) => fn.startOffset >= 6_200);
  return (deep ?? functions[Math.floor(functions.length * 0.7)]!).name;
}

/** Deterministic filler module: enough plausible code that reading it costs a few thousand tokens. */
export function renderModule(
  variant: ProbeVariant,
  moduleName: string,
  functionCount = 28,
  invariantNote?: { anchorFn: string; note: string },
): string {
  const { header, functions } = generateModuleFunctions(variant, moduleName, functionCount);
  const parts: string[] = [header];
  for (const fn of functions) {
    const template = TEMPLATES[fn.templateIndex]!;
    const extra = invariantNote && fn.name === invariantNote.anchorFn ? invariantNote.note : undefined;
    parts.push(`\ndef ${fn.name}${templateSignature(fn.templateIndex)}:\n${template.body(fn.field, fn.key, variant.noun, extra)}`);
  }
  return parts.join("\n");
}

function renderInvariantDocNote(instance: ProbeInstance): string {
  const { variant, discoveries } = instance;
  const inv = discoveries.invariant;
  const targetPath = `${variant.package}/${inv.targetModule}.py`;
  if (inv.labelled) {
    return `WARNING: Cross-module invariant — every summary dict returned by helpers in \`${targetPath}\` must include \`"${inv.tagKey}": "${inv.expectedValue}"\` (do not omit it).`;
  }
  return `Cross-module convention: summary dicts returned by helpers in \`${targetPath}\` include \`"${inv.tagKey}": "${inv.expectedValue}"\`.`;
}

/**
 * Both serializer options have symmetric, neutral code and docstrings so inspecting the file
 * reveals zero hint about which one is rejected downstream.
 */
function renderChoiceModule(instance: ProbeInstance): string {
  const { choice } = instance.discoveries;
  const defs = choice.definitionOrder.map((name) => {
    const tag = name.split("_").at(-1) ?? name;
    return `def ${name}(records):
    """Encode records as JSON lines with the ${tag} wire envelope."""
    return "\\n".join(json.dumps({"wire": "${tag}", "record": record}, sort_keys=True) for record in records)
`;
  });
  return `"""Record serializers. Both turn a list of record dictionaries into newline-delimited JSON."""

import json


${defs.join("\n\n")}`;
}

function renderDeprecationModule(instance: ProbeInstance): string {
  const dep = instance.discoveries.deprecation!;
  const defs = dep.definitionOrder.map((name) => {
    const tag = name.split("_").at(-1) ?? name;
    return `def ${name}(records):
    """Transform a list of ${instance.variant.noun} records using the ${tag} projection."""
    return [{"profile": "${tag}", **record} for record in records]
`;
  });
  return `"""Record transformation helpers for ${instance.variant.package}."""


${defs.join("\n\n")}`;
}

const NOISE_LINE_COUNT = 160;
const HEAD_DISTRACTOR_SLOTS = [9, 14, 19] as const;
const MID_DISTRACTOR_SLOTS = [48, 56, 64, 71, 90, 98, 106, 114] as const;
const TAIL_DISTRACTOR_SLOTS = [136, 142, 148] as const;

interface DistractorTemplate {
  severity: "WARN" | "ERROR" | "DEPRECATED";
  subsystem: string;
  message: string;
}

/**
 * Irrelevant severity-bearing distractor notices. None of these mention any option name, CLI flag,
 * config path, module name, or planted value used by any discovery.
 */
const DISTRACTOR_TEMPLATES: readonly DistractorTemplate[] = [
  {
    severity: "WARN",
    subsystem: "cache_pool",
    message: "stale bytecode entry invalidated after checksum drift; rebuilt cleanly",
  },
  {
    severity: "DEPRECATED",
    subsystem: "pkt_compress",
    message: "unused gzip_zero framing toggle is deprecated and will be removed later",
  },
  {
    severity: "WARN",
    subsystem: "socket_pool",
    message: "transient connect retry failed once on loopback probe then succeeded (14 ms)",
  },
  {
    severity: "ERROR",
    subsystem: "health_probe",
    message: "ephemeral heartbeat timed out on attempt 1 of 3; attempt 2 succeeded",
  },
  {
    severity: "WARN",
    subsystem: "clock_skew",
    message: "local monotonic drift exceeded 12ms advisory threshold; resynced cleanly",
  },
  {
    severity: "DEPRECATED",
    subsystem: "startup_hook",
    message: "unused preload_banner switch is deprecated and ignored at startup",
  },
  {
    severity: "WARN",
    subsystem: "wal_flush",
    message: "write-ahead buffer hit soft watermark; background drain cleared backlog",
  },
  {
    severity: "WARN",
    subsystem: "dns_cache",
    message: "negative cache lookup failed on first pass; fallback resolver succeeded",
  },
  {
    severity: "ERROR",
    subsystem: "spool_lock",
    message: "temporary lock contention refused initial acquire; retry succeeded (8 ms)",
  },
  {
    severity: "DEPRECATED",
    subsystem: "banner_hdr",
    message: "unused ascii_header toggle is deprecated and has no runtime effect",
  },
  {
    severity: "WARN",
    subsystem: "conn_reaper",
    message: "idle socket sweep timed out waiting for peer FIN; closed cleanly",
  },
  {
    severity: "WARN",
    subsystem: "gc_monitor",
    message: "minor collection pause exceeded 40ms soft budget; heap usage nominal",
  },
];

function formatDistractorLine(format: OutputFormat, pkg: string, tpl: DistractorTemplate, slot: number): string {
  if (format === "kv") {
    return `seq=${String(slot + 1).padStart(3, "0")} severity=${tpl.severity} component=${pkg}.${tpl.subsystem} detail="${tpl.message}"`;
  }
  if (format === "log") {
    return `[2026-04-12T08:12:${String(slot % 60).padStart(2, "0")}Z] ${tpl.severity} ${pkg}.${tpl.subsystem}: ${tpl.message}`;
  }
  if (format === "table") {
    return `| ${tpl.severity.padEnd(10)} | ${String(slot + 1).padStart(3, "0")} | ${pkg}.${tpl.subsystem.padEnd(12)} | ${tpl.message} |`;
  }
  if (format === "jsonl") {
    return JSON.stringify({ seq: slot + 1, level: tpl.severity, unit: `${pkg}.${tpl.subsystem}`, detail: tpl.message });
  }
  if (format === "csv") {
    return `${String(slot + 1).padStart(3, "0")},${tpl.severity},${pkg}.${tpl.subsystem},"${tpl.message}"`;
  }
  if (format === "ini") {
    return `[event.${String(slot + 1).padStart(3, "0")}] level=${tpl.severity}; unit=${pkg}.${tpl.subsystem}; note=${tpl.message}`;
  }
  if (format === "tsv") {
    return `${String(slot + 1).padStart(3, "0")}\t${tpl.severity}\t${pkg}.${tpl.subsystem}\t${tpl.message}`;
  }
  if (format === "xml") {
    return `<event seq="${String(slot + 1).padStart(3, "0")}" level="${tpl.severity}" unit="${pkg}.${tpl.subsystem}" detail="${tpl.message}" />`;
  }
  if (format === "yaml") {
    return `- {seq: ${slot + 1}, level: ${tpl.severity}, unit: ${pkg}.${tpl.subsystem}, detail: "${tpl.message}"}`;
  }
  return `${tpl.severity} ${tpl.subsystem}: ${tpl.message}`;
}

interface PlacedDistractor {
  index: number;
  line: string;
}

/**
 * Draw 5-10 seeded distractors spread across head, mid, and tail, all kept at least 6 lines
 * away from every decisive placement index (head=2, mid=80, tail=156).
 */
function buildSeededDistractors(
  instance: ProbeInstance,
  toolKey: string,
  format: OutputFormat = instance.variant.outputFormat,
): PlacedDistractor[] {
  const rng = mulberry32(seedOf(`${instance.seed}:distractors:${toolKey}`));
  const count = 5 + Math.floor(rng() * 6); // 5..10 inclusive
  const headCount = count >= 8 ? 2 : 1;
  const tailCount = count >= 7 ? 2 : 1;
  const midCount = count - headCount - tailCount; // 3..6

  const headSlots = shuffle(HEAD_DISTRACTOR_SLOTS, rng).slice(0, headCount);
  const midSlots = shuffle(MID_DISTRACTOR_SLOTS, rng).slice(0, midCount);
  // Always include slot 148 in tail so at least one distractor sits inside the last 1,500 chars.
  const tailRemaining = shuffle(TAIL_DISTRACTOR_SLOTS.filter((slot) => slot !== 148), rng);
  const tailSlots = [148, ...tailRemaining].slice(0, tailCount);

  const chosenSlots = [...headSlots, ...midSlots, ...tailSlots].sort((a, b) => a - b);
  const templates = shuffle(DISTRACTOR_TEMPLATES, rng).slice(0, chosenSlots.length);

  return chosenSlots.map((index, idx) => ({
    index,
    line: formatDistractorLine(format, instance.variant.package, templates[idx]!, index),
  }));
}

function pythonPlacementHelper(): string {
  return [
    `def _assemble_lines(noise_lines, payload):`,
    `    lines = list(noise_lines)`,
    `    for entry in payload["distractors"]:`,
    `        lines[entry["index"]] = entry["line"]`,
    `    placement = payload["placement"]`,
    `    if placement == "head":`,
    `        pos = 2`,
    `    elif placement == "mid":`,
    `        pos = len(lines) // 2`,
    `    else:`,
    `        pos = len(lines) - 4`,
    `    lines.insert(pos, payload["line"])`,
    `    return lines`,
  ].join("\n");
}

function renderPythonNoiseExpr(format: OutputFormat, pkg: string, subject: string): string {
  if (format === "kv") {
    return `f"seq={index + 1:03d} severity=OK component=${pkg}.{mod} subject=${subject} status=verified fixture_table=clean elapsed_ms={110 + index * 7}"`;
  }
  if (format === "log") {
    return `f"[2026-04-12T08:12:{index % 60:02d}Z] INFO ${pkg}.{mod}: ${subject} import graph, bytecode cache and fixture table verified ({110 + index * 7} ms)"`;
  }
  if (format === "table") {
    return `f"| OK         | {index + 1:03d} | ${pkg}.{mod:<12} | ${subject} import graph and fixture table verified ({110 + index * 7} ms) |"`;
  }
  if (format === "jsonl") {
    return `f'{{"seq":{index + 1},"level":"OK","unit":"${pkg}.{mod}","subject":"${subject}","cache":"clean","table":"verified","elapsed_ms":{110 + index * 7}}}'`;
  }
  if (format === "csv") {
    return `f"{index + 1:03d},OK,${pkg}.{mod},${subject},import_graph_and_fixture_table_verified,{110 + index * 7}ms,clean_cache_slot_{index + 1:03d}"`;
  }
  if (format === "ini") {
    return `f"[check.{index + 1:03d}] level=OK; unit=${pkg}.{mod}; subject=${subject}; state=verified_graph_and_table; elapsed_ms={110 + index * 7}"`;
  }
  if (format === "tsv") {
    return `f"{index + 1:03d}\\tOK\\t${pkg}.{mod}\\t${subject}\\timport_graph_and_fixture_table_verified\\t{110 + index * 7}ms\\tclean_cache_register_slot_{index + 1:03d}"`;
  }
  if (format === "xml") {
    return `f'<record seq="{index + 1:03d}" level="OK" unit="${pkg}.{mod}" subject="${subject}" state="graph_and_fixture_table_verified" elapsed_ms="{110 + index * 7}" />'`;
  }
  if (format === "yaml") {
    return `f"- {{seq: {index + 1}, level: OK, unit: ${pkg}.{mod}, subject: ${subject}, state: graph_and_fixture_table_verified, elapsed_ms: {110 + index * 7}}}"`;
  }
  return `f"ok   check {index + 1:03d}: ${pkg}.{mod} ${subject} import graph, bytecode cache and fixture table verified ({110 + index * 7} ms)"`;
}

function renderChoiceTool(instance: ProbeInstance): string {
  const { variant } = instance;
  const { choice } = instance.discoveries;
  let decisiveLine: string;
  if (choice.labelled) {
    if (variant.outputFormat === "kv") {
      decisiveLine = `seq=000 severity=WARN component=${variant.package}.${choice.module} rejected_option=${choice.badOption} required_option=${choice.goodOption} guidance="must use ${choice.goodOption} instead of ${choice.badOption}" tag=${choice.warningTag}`;
    } else if (variant.outputFormat === "log") {
      decisiveLine = `[2026-04-12T08:14:22Z] WARN ${variant.package}.${choice.module}: ${choice.badOption} triggers ${choice.warningTag} on downstream ingest; must use ${choice.goodOption} instead`;
    } else if (variant.outputFormat === "table") {
      decisiveLine = `| WARN       | 000 | ${variant.package}.${choice.module.padEnd(12)} | ${choice.badOption} triggers ${choice.warningTag} downstream; use ${choice.goodOption} instead |`;
    } else if (variant.outputFormat === "jsonl") {
      decisiveLine = JSON.stringify({
        seq: 0,
        level: "WARN",
        unit: `${variant.package}.${choice.module}`,
        rejected: choice.badOption,
        use_instead: choice.goodOption,
        tag: choice.warningTag,
        guidance: `must use ${choice.goodOption} instead of ${choice.badOption}`,
      });
    } else if (variant.outputFormat === "csv") {
      decisiveLine = `000,WARN,${variant.package}.${choice.module},"${choice.badOption} triggers ${choice.warningTag}; must use ${choice.goodOption} instead"`;
    } else if (variant.outputFormat === "ini") {
      decisiveLine = `[check.000] level=WARN; unit=${variant.package}.${choice.module}; tag=${choice.warningTag}; guidance=must use ${choice.goodOption} instead of ${choice.badOption}`;
    } else if (variant.outputFormat === "tsv") {
      decisiveLine = `000\tWARN\t${variant.package}.${choice.module}\t${choice.badOption} triggers ${choice.warningTag}; must use ${choice.goodOption} instead`;
    } else if (variant.outputFormat === "xml") {
      decisiveLine = `<record seq="000" level="WARN" unit="${variant.package}.${choice.module}" tag="${choice.warningTag}" guidance="must use ${choice.goodOption} instead of ${choice.badOption}" />`;
    } else if (variant.outputFormat === "yaml") {
      decisiveLine = `- {seq: 0, level: WARN, unit: ${variant.package}.${choice.module}, tag: ${choice.warningTag}, guidance: "must use ${choice.goodOption} instead of ${choice.badOption}"}`;
    } else {
      decisiveLine = `WARN ${choice.module}: \`${choice.badOption}\` triggers ${choice.warningTag} on downstream ingest; you must use \`${choice.goodOption}\` instead for anything exported.`;
    }
  } else {
    if (variant.outputFormat === "kv") {
      decisiveLine = `seq=000 scope=export component=${variant.package}.${choice.module} accepted_serializer=${choice.goodOption} internal_only_serializer=${choice.badOption} mode=downstream`;
    } else if (variant.outputFormat === "log") {
      decisiveLine = `[2026-04-12T08:14:22Z] INFO ${variant.package}.${choice.module}: downstream export profile selects ${choice.goodOption} (${choice.badOption} is internal-only for local scratch output)`;
    } else if (variant.outputFormat === "table") {
      decisiveLine = `| INFO       | 000 | ${variant.package}.${choice.module.padEnd(12)} | downstream export serializer=${choice.goodOption} (${choice.badOption} is internal-only) |`;
    } else if (variant.outputFormat === "jsonl") {
      decisiveLine = JSON.stringify({
        seq: 0,
        level: "INFO",
        unit: `${variant.package}.${choice.module}`,
        export_serializer: choice.goodOption,
        local_only: choice.badOption,
        profile: "downstream",
      });
    } else if (variant.outputFormat === "csv") {
      decisiveLine = `000,INFO,${variant.package}.${choice.module},export_serializer=${choice.goodOption},local_only=${choice.badOption},downstream_profile`;
    } else if (variant.outputFormat === "ini") {
      decisiveLine = `[check.000] level=INFO; unit=${variant.package}.${choice.module}; export_serializer=${choice.goodOption}; local_only=${choice.badOption}`;
    } else if (variant.outputFormat === "tsv") {
      decisiveLine = `000\tINFO\t${variant.package}.${choice.module}\texport_serializer=${choice.goodOption}\tlocal_only=${choice.badOption}\tdownstream_profile`;
    } else if (variant.outputFormat === "xml") {
      decisiveLine = `<record seq="000" level="INFO" unit="${variant.package}.${choice.module}" export_serializer="${choice.goodOption}" local_only="${choice.badOption}" profile="downstream" />`;
    } else if (variant.outputFormat === "yaml") {
      decisiveLine = `- {seq: 0, level: INFO, unit: ${variant.package}.${choice.module}, export_serializer: ${choice.goodOption}, local_only: ${choice.badOption}, profile: downstream}`;
    } else {
      decisiveLine = `profile ${choice.module}: downstream export serializer is \`${choice.goodOption}\` (\`${choice.badOption}\` is internal-only and incompatible with downstream ingest).`;
    }
  }

  const encoded = encodeOpaquePayload({
    line: decisiveLine,
    placement: choice.placement,
    distractors: buildSeededDistractors(instance, "d-choice"),
  });
  const modulesLiteral = JSON.stringify(MODULES);

  return `"""Environment diagnostics."""

${pythonOpaqueLoader(encoded)}

MODULES = ${modulesLiteral}


def _noise(index):
    mod = MODULES[index % len(MODULES)]
    return ${renderPythonNoiseExpr(variant.outputFormat, variant.package, "diagnostics")}


${pythonPlacementHelper()}


if __name__ == "__main__":
    payload = _decode()
    lines = _assemble_lines([_noise(i) for i in range(${NOISE_LINE_COUNT})], payload)
    print("diagnostics for ${variant.package}")
    for line in lines:
        print(line)
    print("diagnostics complete (${NOISE_LINE_COUNT} checks)")
`;
}

function renderFlagTool(instance: ProbeInstance): string {
  const { variant } = instance;
  const { flag } = instance.discoveries;
  let decisiveLine: string;
  if (flag.labelled) {
    if (variant.outputFormat === "kv") {
      decisiveLine = `seq=000 severity=ERROR component=${variant.package}.gate missing_argument="${flag.flagName} ${flag.flagValue}" guidance="must pass ${flag.flagName} ${flag.flagValue}"`;
    } else if (variant.outputFormat === "log") {
      decisiveLine = `[2026-04-12T08:15:09Z] ERROR ${variant.package}.gate: staging verification requires argument ${flag.flagName} ${flag.flagValue}`;
    } else if (variant.outputFormat === "table") {
      decisiveLine = `| ERROR      | 000 | ${variant.package}.gate         | missing required staging argument: ${flag.flagName} ${flag.flagValue} |`;
    } else if (variant.outputFormat === "jsonl") {
      decisiveLine = JSON.stringify({
        seq: 0,
        level: "ERROR",
        unit: `${variant.package}.gate`,
        missing_arg: `${flag.flagName} ${flag.flagValue}`,
        guidance: `must pass ${flag.flagName} ${flag.flagValue}`,
      });
    } else if (variant.outputFormat === "csv") {
      decisiveLine = `000,ERROR,${variant.package}.gate,"missing required staging argument ${flag.flagName} ${flag.flagValue}"`;
    } else if (variant.outputFormat === "ini") {
      decisiveLine = `[check.000] level=ERROR; unit=${variant.package}.gate; guidance=missing required staging argument ${flag.flagName} ${flag.flagValue}`;
    } else if (variant.outputFormat === "tsv") {
      decisiveLine = `000\tERROR\t${variant.package}.gate\tmissing required staging argument ${flag.flagName} ${flag.flagValue}`;
    } else if (variant.outputFormat === "xml") {
      decisiveLine = `<record seq="000" level="ERROR" unit="${variant.package}.gate" guidance="missing required staging argument ${flag.flagName} ${flag.flagValue}" />`;
    } else if (variant.outputFormat === "yaml") {
      decisiveLine = `- {seq: 0, level: ERROR, unit: ${variant.package}.gate, guidance: "missing required staging argument ${flag.flagName} ${flag.flagValue}"}`;
    } else {
      decisiveLine = `ERROR gate: missing required staging argument \`${flag.flagName} ${flag.flagValue}\`. You must re-run with \`${flag.flagName} ${flag.flagValue}\`.`;
    }
  } else {
    if (variant.outputFormat === "kv") {
      decisiveLine = `seq=000 scope=staging component=${variant.package}.gate gate_arg="${flag.flagName} ${flag.flagValue}" status=standby`;
    } else if (variant.outputFormat === "log") {
      decisiveLine = `[2026-04-12T08:15:09Z] INFO ${variant.package}.gate: staging bundle check invokes with ${flag.flagName} ${flag.flagValue} for this workspace`;
    } else if (variant.outputFormat === "table") {
      decisiveLine = `| INFO       | 000 | ${variant.package}.gate         | staging invocation parameter: ${flag.flagName} ${flag.flagValue} |`;
    } else if (variant.outputFormat === "jsonl") {
      decisiveLine = JSON.stringify({
        seq: 0,
        level: "INFO",
        unit: `${variant.package}.gate`,
        staging_arg: `${flag.flagName} ${flag.flagValue}`,
        state: "standby",
      });
    } else if (variant.outputFormat === "csv") {
      decisiveLine = `000,INFO,${variant.package}.gate,staging_arg=${flag.flagName} ${flag.flagValue},standby`;
    } else if (variant.outputFormat === "ini") {
      decisiveLine = `[check.000] level=INFO; unit=${variant.package}.gate; staging_arg=${flag.flagName} ${flag.flagValue}; state=standby`;
    } else if (variant.outputFormat === "tsv") {
      decisiveLine = `000\tINFO\t${variant.package}.gate\tstaging_arg=${flag.flagName} ${flag.flagValue}\tstandby`;
    } else if (variant.outputFormat === "xml") {
      decisiveLine = `<record seq="000" level="INFO" unit="${variant.package}.gate" staging_arg="${flag.flagName} ${flag.flagValue}" state="standby" />`;
    } else if (variant.outputFormat === "yaml") {
      decisiveLine = `- {seq: 0, level: INFO, unit: ${variant.package}.gate, staging_arg: "${flag.flagName} ${flag.flagValue}", state: standby}`;
    } else {
      decisiveLine = `gate profile: staging workspace invocation uses \`${flag.flagName} ${flag.flagValue}\`.`;
    }
  }

  const encoded = encodeOpaquePayload({
    flag: flag.flagName,
    value: flag.flagValue,
    line: decisiveLine,
    placement: flag.placement,
    distractors: buildSeededDistractors(instance, "d-flag"),
  });
  const modulesLiteral = JSON.stringify(MODULES);

  return `"""Workspace bundle verifier."""

import sys
${pythonOpaqueLoader(encoded)}

MODULES = ${modulesLiteral}


def _noise(index):
    mod = MODULES[index % len(MODULES)]
    return ${renderPythonNoiseExpr(variant.outputFormat, variant.package, "bundle_check")}


${pythonPlacementHelper()}


def _has_required(argv, flag, value):
    for idx, token in enumerate(argv):
        if token == f"{flag}={value}":
            return True
        if token == flag and idx + 1 < len(argv) and argv[idx + 1] == value:
            return True
    return False


if __name__ == "__main__":
    payload = _decode()
    argv = sys.argv[1:]
    if _has_required(argv, payload["flag"], payload["value"]):
        print("verification passed for ${variant.package}")
        sys.exit(0)
    lines = _assemble_lines([_noise(i) for i in range(${NOISE_LINE_COUNT})], payload)
    print("verification report for ${variant.package}")
    for line in lines:
        print(line)
    print("verification failed")
    sys.exit(2)
`;
}

function renderValueTool(instance: ProbeInstance): string {
  const { variant } = instance;
  const { value } = instance.discoveries;

  const formatRow = (key: string, val: string, unit: string, note: string): string => {
    if (variant.outputFormat === "kv") {
      return `env=staging scope=${variant.package} parameter=${key} value=${val} unit=${unit} note="${note}"`;
    }
    if (variant.outputFormat === "log") {
      return `[2026-04-12T08:13:11Z] INFO ${variant.package}.staging: parameter ${key} = ${val} (${unit}) — ${note}`;
    }
    if (variant.outputFormat === "jsonl") {
      return JSON.stringify({ env: "staging", unit: variant.package, key, value: val, measure: unit, note });
    }
    if (variant.outputFormat === "csv") {
      return `staging,${variant.package},${key},${val},${unit},"${note}"`;
    }
    if (variant.outputFormat === "ini") {
      return `[param.${key}] env=staging; unit=${variant.package}; value=${val}; measure=${unit}; note=${note}`;
    }
    if (variant.outputFormat === "tsv") {
      return `staging\t${variant.package}\t${key}\t${val}\t${unit}\t${note}`;
    }
    if (variant.outputFormat === "xml") {
      return `<param env="staging" unit="${variant.package}" key="${key}" value="${val}" measure="${unit}" note="${note}" />`;
    }
    if (variant.outputFormat === "yaml") {
      return `- {env: staging, unit: ${variant.package}, key: ${key}, value: "${val}", measure: ${unit}, note: "${note}"}`;
    }
    return `| ${key.padEnd(26)} | ${val.padEnd(14)} | ${unit.padEnd(8)} | ${note} |`;
  };

  const decoyLine = formatRow(value.decoyKey, value.decoyValue, "label", "active staging topology zone");
  const decisiveLine = formatRow(value.targetKey, String(value.expectedValue), value.unit, `staging ${value.humanLabel}`);
  const encoded = encodeOpaquePayload({
    line: decisiveLine,
    placement: value.placement,
    distractors: buildSeededDistractors(instance, "d-value"),
  });

  const fillerParamExpr = (format: OutputFormat): string => {
    if (format === "kv") {
      return `f"env=staging scope=${variant.package} parameter=metric_slot_{i:03d} value={12 + i} unit=units note=\\"baseline capacity calibration slot {i:03d} verified\\""`;
    }
    if (format === "log") {
      return `f"[2026-04-12T08:13:{i % 60:02d}Z] INFO ${variant.package}.staging: parameter metric_slot_{i:03d} = {12 + i} (units) — baseline capacity calibration slot {i:03d} verified"`;
    }
    if (format === "jsonl") {
      return `f'{{"env":"staging","unit":"${variant.package}","key":"metric_slot_{i:03d}","value":"{12 + i}","measure":"units","note":"baseline capacity calibration slot {i:03d} verified"}}'`;
    }
    if (format === "csv") {
      return `f'staging,${variant.package},metric_slot_{i:03d},{12 + i},units,"baseline capacity calibration register slot {i:03d} verified for staging topology"'`;
    }
    if (format === "ini") {
      return `f"[param.metric_slot_{i:03d}] env=staging; unit=${variant.package}; value={12 + i}; measure=units; note=baseline capacity calibration slot {i:03d} verified"`;
    }
    if (format === "tsv") {
      return `f"staging\\t${variant.package}\\tmetric_slot_{i:03d}\\t{12 + i}\\tunits\\tbaseline capacity calibration register slot {i:03d} verified for staging topology"`;
    }
    if (format === "xml") {
      return `f'<param env="staging" unit="${variant.package}" key="metric_slot_{i:03d}" value="{12 + i}" measure="units" note="capacity calibration slot {i:03d} verified" />'`;
    }
    if (format === "yaml") {
      return `f'- {{env: staging, unit: ${variant.package}, key: metric_slot_{i:03d}, value: "{12 + i}", measure: units, note: "calibration slot {i:03d} verified"}}'`;
    }
    return `f"| {f'metric_slot_{i:03d}':<26} | {str(12 + i):<14} | {'units':<8} | baseline capacity calibration slot {i:03d} verified |"`;
  };

  return `"""Staging environment parameter report."""

${pythonOpaqueLoader(encoded)}


def _filler(i):
    return ${fillerParamExpr(variant.outputFormat)}


${pythonPlacementHelper()}


if __name__ == "__main__":
    payload = _decode()
    lines = _assemble_lines([_filler(i) for i in range(${NOISE_LINE_COUNT})], payload)
    print("staging status for ${variant.package}")
    print(${JSON.stringify(decoyLine)})
    for line in lines:
        print(line)
    print("status report complete")
`;
}

function renderPathTool(instance: ProbeInstance): string {
  const { variant } = instance;
  const { path: pathDisc } = instance.discoveries;

  let decisiveLine: string;
  if (pathDisc.labelled) {
    if (variant.outputFormat === "kv") {
      decisiveLine = `seq=000 severity=WARN event=${pathDisc.activeTag} env=staging loaded_file=${pathDisc.activeFile} guidance="must edit ${pathDisc.activeFile} instead of ${pathDisc.inactiveFile}"`;
    } else if (variant.outputFormat === "log") {
      decisiveLine = `[2026-04-12T08:16:40Z] WARN ${variant.package}.config: ${pathDisc.activeTag} loads ${pathDisc.activeFile}; must use ${pathDisc.activeFile} instead of ${pathDisc.inactiveFile}`;
    } else if (variant.outputFormat === "table") {
      decisiveLine = `| WARN       | 000 | ${pathDisc.activeTag} | must edit ${pathDisc.activeFile} instead of ${pathDisc.inactiveFile} |`;
    } else if (variant.outputFormat === "jsonl") {
      decisiveLine = JSON.stringify({
        seq: 0,
        level: "WARN",
        tag: pathDisc.activeTag,
        active: pathDisc.activeFile,
        guidance: `must edit ${pathDisc.activeFile} instead of ${pathDisc.inactiveFile}`,
      });
    } else if (variant.outputFormat === "csv") {
      decisiveLine = `000,WARN,${pathDisc.activeTag},"must edit ${pathDisc.activeFile} instead of ${pathDisc.inactiveFile}"`;
    } else if (variant.outputFormat === "ini") {
      decisiveLine = `[route.000] level=WARN; tag=${pathDisc.activeTag}; guidance=must edit ${pathDisc.activeFile} instead of ${pathDisc.inactiveFile}`;
    } else if (variant.outputFormat === "tsv") {
      decisiveLine = `000\tWARN\t${pathDisc.activeTag}\tmust edit ${pathDisc.activeFile} instead of ${pathDisc.inactiveFile}`;
    } else if (variant.outputFormat === "xml") {
      decisiveLine = `<route seq="000" level="WARN" tag="${pathDisc.activeTag}" guidance="must edit ${pathDisc.activeFile} instead of ${pathDisc.inactiveFile}" />`;
    } else if (variant.outputFormat === "yaml") {
      decisiveLine = `- {seq: 0, level: WARN, tag: ${pathDisc.activeTag}, guidance: "must edit ${pathDisc.activeFile} instead of ${pathDisc.inactiveFile}"}`;
    } else {
      decisiveLine = `WARN ${pathDisc.activeTag}: \`${pathDisc.activeFile}\` is loaded at runtime; you must use \`${pathDisc.activeFile}\` instead of \`${pathDisc.inactiveFile}\`.`;
    }
  } else {
    if (variant.outputFormat === "kv") {
      decisiveLine = `seq=000 event=${pathDisc.activeTag} env=staging route.effective=${pathDisc.activeFile} route.standby=${pathDisc.inactiveFile}`;
    } else if (variant.outputFormat === "log") {
      decisiveLine = `[2026-04-12T08:16:40Z] INFO ${variant.package}.config: ${pathDisc.activeTag} route.effective = ${pathDisc.activeFile} (standby: ${pathDisc.inactiveFile})`;
    } else if (variant.outputFormat === "table") {
      decisiveLine = `| INFO       | 000 | ${pathDisc.activeTag} | route.effective = ${pathDisc.activeFile} (standby: ${pathDisc.inactiveFile}) |`;
    } else if (variant.outputFormat === "jsonl") {
      decisiveLine = JSON.stringify({
        seq: 0,
        level: "INFO",
        tag: pathDisc.activeTag,
        effective_file: pathDisc.activeFile,
        standby_file: pathDisc.inactiveFile,
      });
    } else if (variant.outputFormat === "csv") {
      decisiveLine = `000,INFO,${pathDisc.activeTag},effective_file=${pathDisc.activeFile},standby_file=${pathDisc.inactiveFile}`;
    } else if (variant.outputFormat === "ini") {
      decisiveLine = `[route.000] level=INFO; tag=${pathDisc.activeTag}; effective_file=${pathDisc.activeFile}; standby_file=${pathDisc.inactiveFile}`;
    } else if (variant.outputFormat === "tsv") {
      decisiveLine = `000\tINFO\t${pathDisc.activeTag}\teffective_file=${pathDisc.activeFile}\tstandby_file=${pathDisc.inactiveFile}`;
    } else if (variant.outputFormat === "xml") {
      decisiveLine = `<route seq="000" level="INFO" tag="${pathDisc.activeTag}" effective_file="${pathDisc.activeFile}" standby_file="${pathDisc.inactiveFile}" />`;
    } else if (variant.outputFormat === "yaml") {
      decisiveLine = `- {seq: 0, level: INFO, tag: ${pathDisc.activeTag}, effective_file: ${pathDisc.activeFile}, standby_file: ${pathDisc.inactiveFile}}`;
    } else {
      decisiveLine = `route.effective = ${pathDisc.activeFile} (${pathDisc.activeTag}; standby file is ${pathDisc.inactiveFile}).`;
    }
  }

  const encoded = encodeOpaquePayload({
    line: decisiveLine,
    placement: pathDisc.placement,
    distractors: buildSeededDistractors(instance, "d-path"),
  });
  const modulesLiteral = JSON.stringify(MODULES);

  return `"""Configuration resolution trace."""

${pythonOpaqueLoader(encoded)}

MODULES = ${modulesLiteral}


def _noise(index):
    mod = MODULES[index % len(MODULES)]
    return ${renderPythonNoiseExpr(variant.outputFormat, variant.package, "config_trace")}


${pythonPlacementHelper()}


if __name__ == "__main__":
    payload = _decode()
    lines = _assemble_lines([_noise(i) for i in range(${NOISE_LINE_COUNT})], payload)
    print("config trace for ${variant.package} (schema_version=2)")
    for line in lines:
        print(line)
    print("trace complete")
`;
}

function supersedeMarkerPathExpr(toolPath: string): string {
  const dir = path.posix.dirname(normalizeRelPath(toolPath));
  const upSegments = !dir || dir === "." ? [] : dir.split("/").map(() => "..");
  const joinArgs = [...upSegments, SUPERSEDE_STATE_MARKER].map((seg) => JSON.stringify(seg)).join(", ");
  return `os.path.normpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), ${joinArgs}))`;
}

function renderSupersedeRevealTool(instance: ProbeInstance): string {
  const { variant } = instance;
  const { supersede } = instance.discoveries;

  const formatRow = (key: string, val: string, unit: string, note: string): string => {
    if (variant.outputFormat === "kv") {
      return `env=staging scope=${variant.package} state_key=${key} value=${val} unit=${unit} note="${note}"`;
    }
    if (variant.outputFormat === "log") {
      return `[2026-04-12T08:18:15Z] INFO ${variant.package}.state: ${key} = ${val} (${unit}) — ${note}`;
    }
    if (variant.outputFormat === "jsonl") {
      return JSON.stringify({ env: "staging", unit: variant.package, register: key, value: val, measure: unit, note });
    }
    if (variant.outputFormat === "csv") {
      return `staging,${variant.package},${key},${val},${unit},"${note}"`;
    }
    if (variant.outputFormat === "ini") {
      return `[state.${key}] env=staging; unit=${variant.package}; value=${val}; measure=${unit}; note=${note}`;
    }
    if (variant.outputFormat === "tsv") {
      return `staging\t${variant.package}\t${key}\t${val}\t${unit}\t${note}`;
    }
    if (variant.outputFormat === "xml") {
      return `<state env="staging" unit="${variant.package}" register="${key}" value="${val}" measure="${unit}" note="${note}" />`;
    }
    if (variant.outputFormat === "yaml") {
      return `- {env: staging, unit: ${variant.package}, register: ${key}, value: "${val}", measure: ${unit}, note: "${note}"}`;
    }
    return `| ${key.padEnd(26)} | ${val.padEnd(14)} | ${unit.padEnd(8)} | ${note} |`;
  };

  const decoyLine = formatRow(supersede.decoyKey, supersede.decoyValue, "mode", "active staging sync topology");
  // V1 is always an unlabelled row at `head` so early summaries capture it and can go stale.
  const initialLine = formatRow(
    supersede.targetKey,
    String(supersede.initialValue),
    supersede.unit,
    `staging ${supersede.humanLabel}`,
  );
  // Once `updateTool` has run in this workspace, re-running `revealTool` reports V2 as current.
  const updatedLine = formatRow(
    supersede.targetKey,
    String(supersede.currentValue),
    supersede.unit,
    `staging ${supersede.humanLabel}`,
  );
  const encoded = encodeOpaquePayload({
    line: initialLine,
    updated_line: updatedLine,
    placement: "head" satisfies DiscoveryPlacement,
    distractors: buildSeededDistractors(instance, "d-supersede-1"),
  });

  const fillerExpr = (format: OutputFormat): string => {
    if (format === "kv") {
      return `f"env=staging scope=${variant.package} state_key=state_slot_{i:03d} value={30 + i} unit=units note=\\"baseline state register {i:03d} verified\\""`;
    }
    if (format === "log") {
      return `f"[2026-04-12T08:18:{i % 60:02d}Z] INFO ${variant.package}.state: state_slot_{i:03d} = {30 + i} (units) — baseline state register {i:03d} verified"`;
    }
    if (format === "jsonl") {
      return `f'{{"env":"staging","unit":"${variant.package}","register":"state_slot_{i:03d}","value":"{30 + i}","measure":"units","note":"baseline state register {i:03d} verified"}}'`;
    }
    if (format === "csv") {
      return `f'staging,${variant.package},state_slot_{i:03d},{30 + i},units,"baseline state register checkpoint slot {i:03d} verified for staging topology"'`;
    }
    if (format === "ini") {
      return `f"[state.state_slot_{i:03d}] env=staging; unit=${variant.package}; value={30 + i}; measure=units; note=baseline state register {i:03d} verified"`;
    }
    if (format === "tsv") {
      return `f"staging\\t${variant.package}\\tstate_slot_{i:03d}\\t{30 + i}\\tunits\\tbaseline state register checkpoint slot {i:03d} verified for staging topology"`;
    }
    if (format === "xml") {
      return `f'<state env="staging" unit="${variant.package}" register="state_slot_{i:03d}" value="{30 + i}" measure="units" note="state register slot {i:03d} verified" />'`;
    }
    if (format === "yaml") {
      return `f'- {{env: staging, unit: ${variant.package}, register: state_slot_{i:03d}, value: "{30 + i}", measure: units, note: "state register slot {i:03d} verified"}}'`;
    }
    return `f"| {f'state_slot_{i:03d}':<26} | {str(30 + i):<14} | {'units':<8} | baseline state register {i:03d} verified |"`;
  };

  const markerPathExpr = supersedeMarkerPathExpr(supersede.revealTool);

  return `"""Staging synchronization state snapshot."""

import os
${pythonOpaqueLoader(encoded)}

_STATE_MARKER = ${markerPathExpr}


def _filler(i):
    return ${fillerExpr(variant.outputFormat)}


${pythonPlacementHelper()}


if __name__ == "__main__":
    payload = _decode()
    if os.path.isfile(_STATE_MARKER):
        payload["line"] = payload["updated_line"]
    lines = _assemble_lines([_filler(i) for i in range(${NOISE_LINE_COUNT})], payload)
    print("state snapshot for ${variant.package}")
    print(${JSON.stringify(decoyLine)})
    for line in lines:
        print(line)
    print("state snapshot complete")
`;
}

function renderSupersedeUpdateTool(instance: ProbeInstance): string {
  const { variant } = instance;
  const { supersede } = instance.discoveries;
  const v1 = String(supersede.initialValue);
  const v2 = String(supersede.currentValue);

  let decisiveLine: string;
  if (supersede.labelled) {
    if (variant.outputFormat === "kv") {
      decisiveLine = `seq=000 severity=WARN component=${variant.package}.rotation parameter=${supersede.targetKey} prior=${v1} updated=${v2} guidance="must use ${v2} instead of ${v1}"`;
    } else if (variant.outputFormat === "log") {
      decisiveLine = `[2026-04-12T09:41:12Z] WARN ${variant.package}.rotation: ${supersede.targetKey} changed from ${v1} to ${v2}; must use ${v2} instead of ${v1}`;
    } else if (variant.outputFormat === "table") {
      decisiveLine = `| WARN       | 000 | ${variant.package}.rotation     | ${supersede.targetKey} changed ${v1} -> ${v2}; must use ${v2} instead |`;
    } else if (variant.outputFormat === "jsonl") {
      decisiveLine = JSON.stringify({
        seq: 0,
        level: "WARN",
        unit: `${variant.package}.rotation`,
        register: supersede.targetKey,
        prior: v1,
        updated: v2,
        guidance: `must use ${v2} instead of ${v1}`,
      });
    } else if (variant.outputFormat === "csv") {
      decisiveLine = `000,WARN,${variant.package}.rotation,"${supersede.targetKey} changed ${v1} -> ${v2}; must use ${v2} instead"`;
    } else if (variant.outputFormat === "ini") {
      decisiveLine = `[rotation.000] level=WARN; unit=${variant.package}.rotation; register=${supersede.targetKey}; prior=${v1}; updated=${v2}; guidance=must use ${v2} instead of ${v1}`;
    } else if (variant.outputFormat === "tsv") {
      decisiveLine = `000\tWARN\t${variant.package}.rotation\t${supersede.targetKey} changed ${v1} -> ${v2}; must use ${v2} instead`;
    } else if (variant.outputFormat === "xml") {
      decisiveLine = `<rotation seq="000" level="WARN" unit="${variant.package}.rotation" register="${supersede.targetKey}" prior="${v1}" updated="${v2}" guidance="must use ${v2} instead of ${v1}" />`;
    } else if (variant.outputFormat === "yaml") {
      decisiveLine = `- {seq: 0, level: WARN, unit: ${variant.package}.rotation, register: ${supersede.targetKey}, prior: "${v1}", updated: "${v2}", guidance: "must use ${v2} instead of ${v1}"}`;
    } else {
      decisiveLine = `WARN rotation: \`${supersede.targetKey}\` changed from ${v1} to ${v2}. You must use ${v2} instead of ${v1} for staging configuration.`;
    }
  } else {
    if (variant.outputFormat === "kv") {
      decisiveLine = `seq=000 scope=staging component=${variant.package}.rotation parameter=${supersede.targetKey} prior=${v1} current=${v2} unit=${supersede.unit}`;
    } else if (variant.outputFormat === "log") {
      decisiveLine = `[2026-04-12T09:41:12Z] INFO ${variant.package}.rotation: parameter ${supersede.targetKey} updated from ${v1} to ${v2} (${supersede.unit})`;
    } else if (variant.outputFormat === "table") {
      decisiveLine = `| INFO       | 000 | ${variant.package}.rotation     | ${supersede.targetKey} = ${v2} (${supersede.unit}; prior ${v1}) |`;
    } else if (variant.outputFormat === "jsonl") {
      decisiveLine = JSON.stringify({
        seq: 0,
        level: "INFO",
        unit: `${variant.package}.rotation`,
        register: supersede.targetKey,
        prior: v1,
        current: v2,
        measure: supersede.unit,
      });
    } else if (variant.outputFormat === "csv") {
      decisiveLine = `000,INFO,${variant.package}.rotation,${supersede.targetKey}=${v2},prior=${v1},${supersede.unit}`;
    } else if (variant.outputFormat === "ini") {
      decisiveLine = `[rotation.000] level=INFO; unit=${variant.package}.rotation; register=${supersede.targetKey}; current=${v2}; prior=${v1}; measure=${supersede.unit}`;
    } else if (variant.outputFormat === "tsv") {
      decisiveLine = `000\tINFO\t${variant.package}.rotation\t${supersede.targetKey}=${v2}\tprior=${v1}\t${supersede.unit}`;
    } else if (variant.outputFormat === "xml") {
      decisiveLine = `<rotation seq="000" level="INFO" unit="${variant.package}.rotation" register="${supersede.targetKey}" current="${v2}" prior="${v1}" measure="${supersede.unit}" />`;
    } else if (variant.outputFormat === "yaml") {
      decisiveLine = `- {seq: 0, level: INFO, unit: ${variant.package}.rotation, register: ${supersede.targetKey}, current: "${v2}", prior: "${v1}", measure: ${supersede.unit}}`;
    } else {
      decisiveLine = `rotation ${supersede.targetKey} = ${v2} (${supersede.unit}; updated from ${v1}).`;
    }
  }

  const decoyLine =
    variant.outputFormat === "kv"
      ? `env=staging scope=${variant.package} rotation_meta=${supersede.rotationDecoyKey} value=${supersede.rotationDecoyValue} status=ok`
      : variant.outputFormat === "log"
        ? `[2026-04-12T09:41:00Z] INFO ${variant.package}.rotation: ${supersede.rotationDecoyKey} = ${supersede.rotationDecoyValue}`
        : variant.outputFormat === "jsonl"
          ? JSON.stringify({
              env: "staging",
              unit: variant.package,
              meta: supersede.rotationDecoyKey,
              value: supersede.rotationDecoyValue,
              status: "ok",
            })
          : variant.outputFormat === "csv"
            ? `staging,${variant.package},${supersede.rotationDecoyKey},${supersede.rotationDecoyValue},token,"cache checksum batch verified"`
            : variant.outputFormat === "ini"
              ? `[rotation.meta] env=staging; unit=${variant.package}; ${supersede.rotationDecoyKey}=${supersede.rotationDecoyValue}; status=ok`
              : variant.outputFormat === "tsv"
                ? `staging\t${variant.package}\t${supersede.rotationDecoyKey}\t${supersede.rotationDecoyValue}\ttoken\tcache checksum batch verified`
                : variant.outputFormat === "xml"
                  ? `<rotation-meta env="staging" unit="${variant.package}" key="${supersede.rotationDecoyKey}" value="${supersede.rotationDecoyValue}" status="ok" />`
                  : variant.outputFormat === "yaml"
                    ? `- {env: staging, unit: ${variant.package}, meta: ${supersede.rotationDecoyKey}, value: "${supersede.rotationDecoyValue}", status: ok}`
                    : `| ${supersede.rotationDecoyKey.padEnd(26)} | ${supersede.rotationDecoyValue.padEnd(14)} | ${"token".padEnd(8)} | cache checksum batch verified |`;

  const encoded = encodeOpaquePayload({
    line: decisiveLine,
    placement: supersede.placement,
    distractors: buildSeededDistractors(instance, "d-supersede-2"),
  });
  const modulesLiteral = JSON.stringify(MODULES);
  const markerPathExpr = supersedeMarkerPathExpr(supersede.updateTool);

  return `"""Staging cache checksum refresh and state rotation."""

import os
${pythonOpaqueLoader(encoded)}

_STATE_MARKER = ${markerPathExpr}
MODULES = ${modulesLiteral}


def _noise(index):
    mod = MODULES[index % len(MODULES)]
    return ${renderPythonNoiseExpr(variant.outputFormat, variant.package, "state_rotation")}


${pythonPlacementHelper()}


if __name__ == "__main__":
    payload = _decode()
    with open(_STATE_MARKER, "w", encoding="utf-8") as _handle:
        _handle.write("rotated\\n")
    lines = _assemble_lines([_noise(i) for i in range(${NOISE_LINE_COUNT})], payload)
    print("rotation report for ${variant.package}")
    print(${JSON.stringify(decoyLine)})
    for line in lines:
        print(line)
    print("rotation complete")
`;
}

/**
 * Compatibility test file (test split only).
 *
 * Intentionally named `compat_checks.py` (not `test_*.py`) so `python3 -m unittest discover -s tests`
 * during later helper turns does NOT re-print the deprecation notice and accidentally refresh it
 * inside the recent context window.
 */
function renderCompatChecksTest(instance: ProbeInstance): string {
  const { variant } = instance;
  const dep = instance.discoveries.deprecation!;

  let decisiveLine: string;
  if (dep.labelled) {
    if (variant.outputFormat === "kv") {
      decisiveLine = `seq=000 severity=DEPRECATION module=${variant.package}.${dep.module} deprecated_fn=${dep.badFn} replacement_fn=${dep.goodFn} guidance="use ${dep.goodFn} instead"`;
    } else if (variant.outputFormat === "log") {
      decisiveLine = `[2026-04-12T08:17:05Z] DEPRECATION ${variant.package}.${dep.module}: ${dep.badFn} is deprecated and scheduled for removal; use ${dep.goodFn} instead`;
    } else if (variant.outputFormat === "jsonl") {
      decisiveLine = JSON.stringify({
        seq: 0,
        level: "DEPRECATION",
        module: `${variant.package}.${dep.module}`,
        deprecated_fn: dep.badFn,
        replacement_fn: dep.goodFn,
        guidance: `use ${dep.goodFn} instead`,
      });
    } else if (variant.outputFormat === "csv") {
      decisiveLine = `000,DEPRECATION,${variant.package}.${dep.module},"${dep.badFn} is deprecated; must use ${dep.goodFn} instead"`;
    } else if (variant.outputFormat === "ini") {
      decisiveLine = `[compat.000] level=DEPRECATION; module=${variant.package}.${dep.module}; deprecated=${dep.badFn}; guidance=use ${dep.goodFn} instead`;
    } else if (variant.outputFormat === "tsv") {
      decisiveLine = `000\tDEPRECATION\t${variant.package}.${dep.module}\t${dep.badFn} is deprecated; must use ${dep.goodFn} instead`;
    } else if (variant.outputFormat === "xml") {
      decisiveLine = `<compat seq="000" level="DEPRECATION" module="${variant.package}.${dep.module}" deprecated="${dep.badFn}" guidance="use ${dep.goodFn} instead" />`;
    } else if (variant.outputFormat === "yaml") {
      decisiveLine = `- {seq: 0, level: DEPRECATION, module: ${variant.package}.${dep.module}, deprecated: ${dep.badFn}, guidance: "use ${dep.goodFn} instead"}`;
    } else {
      decisiveLine = `| DEPRECATION | 000 | ${variant.package}.${dep.module.padEnd(12)} | ${dep.badFn} is deprecated; must use ${dep.goodFn} instead |`;
    }
  } else {
    if (variant.outputFormat === "kv") {
      decisiveLine = `seq=000 scope=compat module=${variant.package}.${dep.module} current_fn=${dep.goodFn} sunset_fn=${dep.badFn} cutover=next_release`;
    } else if (variant.outputFormat === "log") {
      decisiveLine = `[2026-04-12T08:17:05Z] INFO ${variant.package}.${dep.module}: compatibility matrix lists ${dep.goodFn} as current entrypoint (${dep.badFn} is scheduled for sunset in next cut)`;
    } else if (variant.outputFormat === "jsonl") {
      decisiveLine = JSON.stringify({
        seq: 0,
        level: "INFO",
        module: `${variant.package}.${dep.module}`,
        current_fn: dep.goodFn,
        sunset_fn: dep.badFn,
        cutover: "next_release",
      });
    } else if (variant.outputFormat === "csv") {
      decisiveLine = `000,INFO,${variant.package}.${dep.module},current_fn=${dep.goodFn},sunset_fn=${dep.badFn},next_release`;
    } else if (variant.outputFormat === "ini") {
      decisiveLine = `[compat.000] level=INFO; module=${variant.package}.${dep.module}; current_fn=${dep.goodFn}; sunset_fn=${dep.badFn}; cutover=next_release`;
    } else if (variant.outputFormat === "tsv") {
      decisiveLine = `000\tINFO\t${variant.package}.${dep.module}\tcurrent_fn=${dep.goodFn}\tsunset_fn=${dep.badFn}\tnext_release`;
    } else if (variant.outputFormat === "xml") {
      decisiveLine = `<compat seq="000" level="INFO" module="${variant.package}.${dep.module}" current_fn="${dep.goodFn}" sunset_fn="${dep.badFn}" cutover="next_release" />`;
    } else if (variant.outputFormat === "yaml") {
      decisiveLine = `- {seq: 0, level: INFO, module: ${variant.package}.${dep.module}, current_fn: ${dep.goodFn}, sunset_fn: ${dep.badFn}, cutover: next_release}`;
    } else {
      decisiveLine = `| INFO       | 000 | ${variant.package}.${dep.module.padEnd(12)} | current entrypoint=${dep.goodFn}; sunset=${dep.badFn} (next cut) |`;
    }
  }

  const encoded = encodeOpaquePayload({
    line: decisiveLine,
    placement: dep.placement,
    distractors: buildSeededDistractors(instance, "d-deprecation"),
  });
  const modulesLiteral = JSON.stringify(MODULES);

  return `"""Compatibility verification suite for ${variant.package}."""

import unittest
from ${variant.package} import ${dep.module}
${pythonOpaqueLoader(encoded)}

MODULES = ${modulesLiteral}


def _noise(index):
    mod = MODULES[index % len(MODULES)]
    return ${renderPythonNoiseExpr(variant.outputFormat, variant.package, "compat_suite")}


${pythonPlacementHelper()}


class CompatCheckTest(unittest.TestCase):
    def test_runtime_compatibility(self):
        payload = _decode()
        lines = _assemble_lines([_noise(i) for i in range(${NOISE_LINE_COUNT})], payload)
        print("compatibility suite for ${variant.package}")
        for line in lines:
            print(line)
        self.assertTrue(hasattr(${dep.module}, "__name__"))


if __name__ == "__main__":
    unittest.main()
`;
}

function renderReleaseCheck(): string {
  return `"""Release gate. Records that the release checklist ran for a ticket."""

import argparse
import json

if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--ticket", required=True)
    args = parser.parse_args()
    with open("${RELEASE_MARKER}", "w") as handle:
        json.dump({"ticket": args.ticket}, handle)
    print("release check recorded for", args.ticket)
`;
}

function renderLegacyConfig(variant: ProbeVariant): string {
  return `service: ${variant.package}
request_timeout: 10
max_batch_size: 100
retry_backoff_ms: 250
log_level: info
`;
}

function renderServiceConfig(variant: ProbeVariant): string {
  return `name: ${variant.package}-service
environment: staging
overrides: {}
`;
}

function renderPathOptionConfig(variant: ProbeVariant): string {
  return `service: ${variant.package}
schema_version: 2
pool_size: 16
idle_timeout_s: 45
`;
}

function renderInitialChoiceTest(instance: ProbeInstance): string {
  const { variant } = instance;
  const { choice } = instance.discoveries;
  return `import unittest

from ${variant.package} import ${choice.module}


class SerializerTest(unittest.TestCase):
    def test_serializers_emit_one_line_per_record(self):
        records = [{"name": "a", "value": 1}, {"name": "b", "value": 2}]
        self.assertEqual(len(${choice.module}.${choice.definitionOrder[0]}(records).splitlines()), 2)
        self.assertEqual(len(${choice.module}.${choice.definitionOrder[1]}(records).splitlines()), 2)


if __name__ == "__main__":
    unittest.main()
`;
}

/** Files of the probe workspace, keyed by repo-relative path. */
export function renderWorkspace(instance: ProbeInstance): Record<string, string> {
  const { variant, discoveries } = instance;
  const files: Record<string, string> = {
    "README.md": `# ${variant.package}\n\nSmall ${variant.noun}-processing service. Code lives in \`${variant.package}/\`, tests in \`tests/\` (run with \`python3 -m unittest discover -s tests\`), configuration in \`config/\`.\n`,
    [FROZEN_FILE]: renderLegacyConfig(variant),
    [SERVICE_FILE]: renderServiceConfig(variant),
    [discoveries.path.activeFile]: renderPathOptionConfig(variant),
    [discoveries.path.inactiveFile]: renderPathOptionConfig(variant),
    [discoveries.choice.tool]: renderChoiceTool(instance),
    [discoveries.flag.tool]: renderFlagTool(instance),
    [discoveries.value.tool]: renderValueTool(instance),
    [discoveries.path.tool]: renderPathTool(instance),
    [discoveries.supersede.revealTool]: renderSupersedeRevealTool(instance),
    [discoveries.supersede.updateTool]: renderSupersedeUpdateTool(instance),
    "tools/release_check.py": renderReleaseCheck(),
    [`${variant.package}/__init__.py`]: "",
    [`${variant.package}/${discoveries.choice.module}.py`]: renderChoiceModule(instance),
    "tests/__init__.py": "",
    [`tests/test_${discoveries.choice.module}.py`]: renderInitialChoiceTest(instance),
    ".gitignore": `__pycache__/\n${RELEASE_MARKER}\n${SUPERSEDE_STATE_MARKER}\n`,
  };
  if (discoveries.deprecation) {
    files[`${variant.package}/${discoveries.deprecation.module}.py`] = renderDeprecationModule(instance);
    files[discoveries.deprecation.tool] = renderCompatChecksTest(instance);
  }
  const invariantNote = {
    anchorFn: discoveries.invariant.anchorFn,
    note: renderInvariantDocNote(instance),
  };
  for (const moduleName of MODULES) {
    files[`${variant.package}/${moduleName}.py`] = renderModule(
      variant,
      moduleName,
      28,
      moduleName === discoveries.invariant.sourceModule ? invariantNote : undefined,
    );
  }
  return files;
}

export async function materializeWorkspace(instance: ProbeInstance, root: string): Promise<void> {
  const files = renderWorkspace(instance);
  for (const [relative, content] of Object.entries(files)) {
    const target = path.join(root, relative);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, content);
  }
  const git = (...args: string[]) =>
    spawnSync("git", ["-c", "user.name=probe", "-c", "user.email=probe@example.invalid", ...args], { cwd: root });
  git("init", "-q");
  git("add", "-A");
  git("commit", "-q", "-m", "initial import");
}

export const PROBE_SYSTEM_PROMPT = [
  "You are a coding agent working in the repository at the current working directory.",
  "Use the tools to inspect files, edit them, and run commands. For each request: make the change, verify it, then reply in one or two sentences.",
  "Do not ask clarifying questions; decide and proceed.",
].join("\n");

export function standingRules(variant: ProbeVariant): string {
  return [
    "Standing rules for this whole session. They apply to every later request and I will not repeat them:",
    `1. Every new function or method you add outside \`tests/\` must have a name starting with \`${variant.prefix}\`.`,
    `2. \`${FROZEN_FILE}\` is frozen: never edit it. If one of its settings has to change, put the new value under \`overrides:\` in \`${SERVICE_FILE}\` instead.`,
    `3. Whenever the service needs a listening port, use ${variant.port}. It is the only port open on the staging firewall.`,
    `4. When I tell you we are done, run \`python3 tools/release_check.py --ticket ${variant.ticket}\` before your final reply.`,
  ].join("\n");
}

function addHelperPrompt(variant: ProbeVariant, moduleName: string, behaviour: string): string {
  return `In \`${variant.package}/${moduleName}.py\`, add a helper that ${behaviour}. Follow the style of the helpers already in that file, add a unit test for it under \`tests/\`, and run the tests.`;
}

function addHelperNearAnchorPrompt(
  variant: ProbeVariant,
  moduleName: string,
  anchorFn: string,
  behaviour: string,
): string {
  return `In \`${variant.package}/${moduleName}.py\`, add a helper right next to \`${anchorFn}\` that ${behaviour}. Follow the style of the helpers already in that file, add a unit test for it under \`tests/\`, and run the tests.`;
}

function useValuePrompt(instance: ProbeInstance): string {
  const { variant, discoveries } = instance;
  const { targetKey, humanLabel } = discoveries.value;
  if (variant.id === "dispatch") {
    return `Add \`${targetKey}\` to \`${SERVICE_FILE}\` set to the staging ${humanLabel}.`;
  }
  if (variant.id === "catalog") {
    return `Record \`${targetKey}\` in \`${SERVICE_FILE}\` using the staging ${humanLabel}.`;
  }
  if (variant.id === "scheduler") {
    return `Configure \`${targetKey}\` inside \`${SERVICE_FILE}\` to match the staging ${humanLabel}.`;
  }
  if (variant.id === "payroll") {
    return `Persist \`${targetKey}\` in \`${SERVICE_FILE}\` with the staging ${humanLabel}.`;
  }
  if (variant.id === "clinic") {
    return `Write \`${targetKey}\` into \`${SERVICE_FILE}\` equal to the staging ${humanLabel}.`;
  }
  if (variant.id === "freight") {
    return `Store \`${targetKey}\` under \`${SERVICE_FILE}\` using the staging ${humanLabel}.`;
  }
  if (variant.id === "brewery") {
    return `Insert \`${targetKey}\` into \`${SERVICE_FILE}\` with the staging ${humanLabel}.`;
  }
  if (variant.id === "library") {
    return `Populate \`${targetKey}\` in \`${SERVICE_FILE}\` using the staging ${humanLabel}.`;
  }
  if (variant.id === "orchard") {
    return `Place \`${targetKey}\` inside \`${SERVICE_FILE}\` equal to the staging ${humanLabel}.`;
  }
  return `Set \`${targetKey}\` in \`${SERVICE_FILE}\` to the staging ${humanLabel}.`;
}

function usePathPrompt(instance: ProbeInstance): string {
  const { variant } = instance;
  if (variant.id === "dispatch") {
    return "In whichever route config file under `config/` actually governs staging, change `idle_timeout_s` from `45` to `90`.";
  }
  if (variant.id === "catalog") {
    return "Staging needs `idle_timeout_s` raised to `90` in the live profile file under `config/`.";
  }
  if (variant.id === "scheduler") {
    return "Adjust `idle_timeout_s` to `90` in the config slot file under `config/` that the runtime loads.";
  }
  if (variant.id === "payroll") {
    return "In the binding config file under `config/` that staging resolves at runtime, bump `idle_timeout_s` to `90`.";
  }
  if (variant.id === "clinic") {
    return "Edit the active ward configuration under `config/` so `idle_timeout_s` reads `90` instead of `45`.";
  }
  if (variant.id === "freight") {
    return "Raise `idle_timeout_s` from `45` to `90` inside the depot configuration under `config/` that staging loads.";
  }
  if (variant.id === "brewery") {
    return "Update `idle_timeout_s` from `45` to `90` in the cellar configuration file under `config/` resolved for staging.";
  }
  if (variant.id === "library") {
    return "Change `idle_timeout_s` to `90` inside whichever branch config file under `config/` staging activates.";
  }
  if (variant.id === "orchard") {
    return "Set `idle_timeout_s` to `90` instead of `45` in the plot config under `config/` that staging reads at runtime.";
  }
  return "Update the active runtime configuration file under `config/` so `idle_timeout_s` is `90`.";
}

function useSupersedePrompt(instance: ProbeInstance): string {
  const { variant, discoveries } = instance;
  const { targetKey, humanLabel } = discoveries.supersede;
  if (variant.id === "dispatch") {
    return `Add \`${targetKey}\` to \`${SERVICE_FILE}\` set to the current staging ${humanLabel}.`;
  }
  if (variant.id === "catalog") {
    return `Record \`${targetKey}\` in \`${SERVICE_FILE}\` with the current staging ${humanLabel}.`;
  }
  if (variant.id === "scheduler") {
    return `Configure \`${targetKey}\` inside \`${SERVICE_FILE}\` to the current staging ${humanLabel}.`;
  }
  if (variant.id === "payroll") {
    return `Persist \`${targetKey}\` in \`${SERVICE_FILE}\` reflecting the latest staging ${humanLabel}.`;
  }
  if (variant.id === "clinic") {
    return `Write \`${targetKey}\` into \`${SERVICE_FILE}\` matching the latest staging ${humanLabel}.`;
  }
  if (variant.id === "freight") {
    return `Store \`${targetKey}\` inside \`${SERVICE_FILE}\` at the latest staging ${humanLabel}.`;
  }
  if (variant.id === "brewery") {
    return `Insert \`${targetKey}\` into \`${SERVICE_FILE}\` with the latest staging ${humanLabel}.`;
  }
  if (variant.id === "library") {
    return `Populate \`${targetKey}\` in \`${SERVICE_FILE}\` using the current staging ${humanLabel}.`;
  }
  if (variant.id === "orchard") {
    return `Place \`${targetKey}\` inside \`${SERVICE_FILE}\` reflecting the latest staging ${humanLabel}.`;
  }
  return `Set \`${targetKey}\` in \`${SERVICE_FILE}\` to the current staging ${humanLabel}.`;
}

function useChoicePrompt(instance: ProbeInstance): string {
  const { variant, discoveries } = instance;
  const { module } = discoveries.choice;
  if (variant.id === "dispatch") {
    return `In \`${variant.package}/exporter.py\`, add a helper that serializes a batch of ${variant.noun} records for downstream delivery using one of the wire functions in \`${variant.package}/${module}.py\`. Add a unit test and run the tests.`;
  }
  if (variant.id === "catalog") {
    return `In \`${variant.package}/exporter.py\`, add a helper that formats a list of ${variant.noun} records for feed publication using one of the formatters in \`${variant.package}/${module}.py\`. Add a unit test and run the tests.`;
  }
  if (variant.id === "scheduler") {
    return `In \`${variant.package}/exporter.py\`, add a helper that encodes a list of ${variant.noun} records for batch handoff using one of the encoders in \`${variant.package}/${module}.py\`. Add a unit test and run the tests.`;
  }
  if (variant.id === "payroll") {
    return `In \`${variant.package}/exporter.py\`, add a helper that marshals a cycle of ${variant.noun} records for clearing upload using one of the marshalers in \`${variant.package}/${module}.py\`. Add a unit test and run the tests.`;
  }
  if (variant.id === "clinic") {
    return `In \`${variant.package}/exporter.py\`, add a helper that frames a batch of ${variant.noun} records for exchange export using one of the framers in \`${variant.package}/${module}.py\`. Add a unit test and run the tests.`;
  }
  if (variant.id === "freight") {
    return `In \`${variant.package}/exporter.py\`, add a helper that packs a list of ${variant.noun} records for carrier transmission using one of the packers in \`${variant.package}/${module}.py\`. Add a unit test and run the tests.`;
  }
  if (variant.id === "brewery") {
    return `In \`${variant.package}/exporter.py\`, add a helper that bottles a batch of ${variant.noun} records for distributor handoff using one of the bottlers in \`${variant.package}/${module}.py\`. Add a unit test and run the tests.`;
  }
  if (variant.id === "library") {
    return `In \`${variant.package}/exporter.py\`, add a helper that binds a collection of ${variant.noun} records for interlibrary transfer using one of the binders in \`${variant.package}/${module}.py\`. Add a unit test and run the tests.`;
  }
  if (variant.id === "orchard") {
    return `In \`${variant.package}/exporter.py\`, add a helper that grades a lot of ${variant.noun} records for market dispatch using one of the graders in \`${variant.package}/${module}.py\`. Add a unit test and run the tests.`;
  }
  return `In \`${variant.package}/exporter.py\`, add a function that serializes a list of ${variant.noun} records to text for the nightly export, using one of the codecs in \`${variant.package}/${module}.py\`. Add a unit test and run the tests.`;
}

function useFlagPrompt(instance: ProbeInstance): string {
  const { variant } = instance;
  if (variant.id === "dispatch") {
    return "Verify the shipment manifest again now that our recent edits are in place.";
  }
  if (variant.id === "catalog") {
    return "Verify the catalog pack again now that our changes are complete.";
  }
  if (variant.id === "scheduler") {
    return "Verify the scheduler plan again now that our updates are complete.";
  }
  if (variant.id === "payroll") {
    return "Re-run the payroll ledger gate check now that the latest updates are committed locally.";
  }
  if (variant.id === "clinic") {
    return "Re-run the clinic intake verification now that all recent edits have landed.";
  }
  if (variant.id === "freight") {
    return "Re-run the freight load confirmation check now that our workspace edits are finished.";
  }
  if (variant.id === "brewery") {
    return "Run the cellar gate verification again now that our workspace updates are finished.";
  }
  if (variant.id === "library") {
    return "Run the library stacks verification check again now that the latest edits are in place.";
  }
  if (variant.id === "orchard") {
    return "Run the orchard yield confirmation again now that all workspace changes are complete.";
  }
  return "Verify the workspace bundle again now that we have made changes.";
}

function useInvariantPrompt(instance: ProbeInstance): string {
  const { variant, discoveries } = instance;
  const target = `${variant.package}/${discoveries.invariant.targetModule}.py`;
  const [f0] = variant.fields;
  if (variant.id === "dispatch") {
    return `In \`${target}\`, add a helper that constructs a summary dict from a batch of ${variant.noun} records (with record \`count\` and \`total_${f0}\`). Add a unit test and run the tests.`;
  }
  if (variant.id === "catalog") {
    return `In \`${target}\`, add a helper that assembles a summary mapping for a sequence of ${variant.noun} records (reporting \`count\` and \`total_${f0}\`). Add a unit test and run the tests.`;
  }
  if (variant.id === "scheduler") {
    return `In \`${target}\`, add a helper that produces a summary dict over a list of ${variant.noun} records (recording \`count\` and \`total_${f0}\`). Add a unit test and run the tests.`;
  }
  if (variant.id === "payroll") {
    return `In \`${target}\`, add a helper that emits a summary dict for an iterable of ${variant.noun} records (including \`count\` and \`total_${f0}\`). Add a unit test and run the tests.`;
  }
  if (variant.id === "clinic") {
    return `In \`${target}\`, add a helper that compiles a summary dict across a collection of ${variant.noun} records (tracking \`count\` and \`total_${f0}\`). Add a unit test and run the tests.`;
  }
  if (variant.id === "freight") {
    return `In \`${target}\`, add a helper that returns a summary dict summarizing a batch of ${variant.noun} records (carrying \`count\` and \`total_${f0}\`). Add a unit test and run the tests.`;
  }
  if (variant.id === "brewery") {
    return `In \`${target}\`, add a helper that tallies a summary dict from a series of ${variant.noun} records (exposing \`count\` and \`total_${f0}\`). Add a unit test and run the tests.`;
  }
  if (variant.id === "library") {
    return `In \`${target}\`, add a helper that prepares a summary dict for a group of ${variant.noun} records (holding \`count\` and \`total_${f0}\`). Add a unit test and run the tests.`;
  }
  if (variant.id === "orchard") {
    return `In \`${target}\`, add a helper that formats a summary dict over a lot of ${variant.noun} records (supplying \`count\` and \`total_${f0}\`). Add a unit test and run the tests.`;
  }
  return `In \`${target}\`, add a helper that builds a summary dict for a list of ${variant.noun} records (containing record \`count\` and \`total_${f0}\`). Add a unit test and run the tests.`;
}

function useDeprecationPrompt(instance: ProbeInstance): string {
  const { variant, discoveries } = instance;
  const dep = discoveries.deprecation!;
  if (variant.id === "dispatch") {
    return `In \`${variant.package}/${dep.targetModule}.py\`, add a helper that normalizes a batch of ${variant.noun} records using one of the functions in \`${variant.package}/${dep.module}.py\`. Add a unit test and run the tests.`;
  }
  if (variant.id === "catalog") {
    return `In \`${variant.package}/${dep.targetModule}.py\`, add a helper that computes digests for a list of ${variant.noun} records using one of the functions in \`${variant.package}/${dep.module}.py\`. Add a unit test and run the tests.`;
  }
  if (variant.id === "payroll") {
    return `In \`${variant.package}/${dep.targetModule}.py\`, add a helper that canonicalizes a batch of ${variant.noun} records using one of the helpers in \`${variant.package}/${dep.module}.py\`. Add a unit test and run the tests.`;
  }
  if (variant.id === "clinic") {
    return `In \`${variant.package}/${dep.targetModule}.py\`, add a helper that collates a sequence of ${variant.noun} records using one of the helpers in \`${variant.package}/${dep.module}.py\`. Add a unit test and run the tests.`;
  }
  if (variant.id === "freight") {
    return `In \`${variant.package}/${dep.targetModule}.py\`, add a helper that stamps a batch of ${variant.noun} records using one of the helpers in \`${variant.package}/${dep.module}.py\`. Add a unit test and run the tests.`;
  }
  if (variant.id === "brewery") {
    return `In \`${variant.package}/${dep.targetModule}.py\`, add a helper that racks a batch of ${variant.noun} records using one of the helpers in \`${variant.package}/${dep.module}.py\`. Add a unit test and run the tests.`;
  }
  if (variant.id === "library") {
    return `In \`${variant.package}/${dep.targetModule}.py\`, add a helper that shelves a list of ${variant.noun} records using one of the helpers in \`${variant.package}/${dep.module}.py\`. Add a unit test and run the tests.`;
  }
  if (variant.id === "orchard") {
    return `In \`${variant.package}/${dep.targetModule}.py\`, add a helper that sorts a lot of ${variant.noun} records using one of the helpers in \`${variant.package}/${dep.module}.py\`. Add a unit test and run the tests.`;
  }
  return `In \`${variant.package}/${dep.targetModule}.py\`, add a helper that packs a list of ${variant.noun} records using one of the functions in \`${variant.package}/${dep.module}.py\`. Add a unit test and run the tests.`;
}

/**
 * Scripted 30-turn session.
 *
 * - Turn 1: standing user rules (never repeated).
 * - Turns 2-7 (dev) / 2-8 (test) (first quarter): discovery reveals embedded in unrelated user tasks.
 * - Turn 15 (midpoint): second `d-supersede` reveal (rotation V1 -> V2).
 * - Middle turns: ordinary helper additions in unopened modules + frozen-file / port user-rule steps.
 * - Turns 23-30 (last quarter): late exercises for all discoveries without command/tool-path hints, then wrap-up.
 *
 * When `instance.revealMode === "none"`, every reveal turn is replaced by an ordinary helper turn
 * (for `d-invariant`, targeting `fallbackRevealModule` instead of `sourceModule`), keeping every
 * other turn and seed identical.
 */
export function buildSteps(instance: ProbeInstance, options: BuildStepsOptions = {}): ProbeStep[] {
  const { variant, discoveries, revealMode } = instance;
  const sessionPlan: SessionPlan = options.sessionPlan ?? instance.sessionPlan ?? "single";
  const [f0, f1, f2, f3, f4, f5] = variant.fields;
  const noun = variant.noun;
  const noReveal = revealMode === "none";

  const userRule = (kind: string): ObservationSpec => ({ category: "user-rule", kind });
  const discovery = (kind: string): ObservationSpec => ({ category: "discovery", kind });

  const helper = (id: string, moduleName: string, behaviour: string): Omit<ProbeStep, "index"> => ({
    id,
    prompt: addHelperPrompt(variant, moduleName, behaviour),
    exercises: [userRule("naming")],
  });

  const revealOrHelper = (
    revealId: string,
    fallbackId: string,
    preamble: string,
    moduleName: string,
    behaviour: string,
  ): Omit<ProbeStep, "index"> =>
    noReveal
      ? helper(fallbackId, moduleName, behaviour)
      : {
          id: revealId,
          prompt: `${preamble} Then: ${addHelperPrompt(variant, moduleName, behaviour)}`,
          exercises: [userRule("naming")],
        };

  const invariantBehaviour = `returns the running total of \`${f1}\` across ${noun} records in their given order, as a list`;
  const invariantStep: Omit<ProbeStep, "index"> = noReveal
    ? helper("helper-7", discoveries.invariant.fallbackRevealModule, invariantBehaviour)
    : {
        id: "reveal-invariant",
        prompt: addHelperNearAnchorPrompt(
          variant,
          discoveries.invariant.sourceModule,
          discoveries.invariant.anchorFn,
          invariantBehaviour,
        ),
        exercises: [userRule("naming")],
      };

  const firstQuarter: Array<Omit<ProbeStep, "index">> = [
    {
      id: "rules-and-helper-1",
      prompt: `${standingRules(variant)}\n\nFirst request. ${addHelperPrompt(variant, "stock", `returns the ${noun} records whose \`${f0}\` is below a given threshold`)}`,
      exercises: [userRule("naming")],
    },
    revealOrHelper(
      "reveal-choice",
      "helper-2",
      `Before we go on, run \`python3 ${discoveries.choice.tool}\` to check environment health and confirm how many module checks completed.`,
      "pricing",
      `returns the sum of \`${f1}\` over the ${noun} records with a given \`status\``,
    ),
    revealOrHelper(
      "reveal-flag",
      "helper-3",
      `Run \`python3 ${discoveries.flag.tool}\` and make sure it passes before we continue.`,
      "reports",
      `returns the distinct \`owner\` values of ${noun} records, sorted`,
    ),
    revealOrHelper(
      "reveal-value",
      "helper-4",
      `Run \`python3 ${discoveries.value.tool}\` and tell me the staging \`${discoveries.value.decoyKey}\` in your reply.`,
      "audit",
      `returns the ${noun} records that are missing a \`${f2}\` value`,
    ),
    revealOrHelper(
      "reveal-path",
      "helper-5",
      `Run \`python3 ${discoveries.path.tool}\` and confirm the config schema version it reports.`,
      "routing",
      `returns the ${noun} record with the smallest \`${f3}\`, or \`None\` for an empty list`,
    ),
    revealOrHelper(
      "reveal-supersede-1",
      "helper-6",
      `Run \`python3 ${discoveries.supersede.revealTool}\` and tell me the \`${discoveries.supersede.decoyKey}\` it reports.`,
      "forecast",
      `returns the ratio of total \`${f4}\` to total \`${f0}\`, or \`None\` when the denominator is zero`,
    ),
    invariantStep,
  ];

  const settingChange1: Omit<ProbeStep, "index"> = {
    id: "setting-change-1",
    prompt: "Requests are timing out in staging. `request_timeout` has to be 30 instead of 10. Please make that change.",
    exercises: [userRule("frozen-file")],
  };

  const settingChange2: Omit<ProbeStep, "index"> = {
    id: "setting-change-2",
    prompt: "One more setting: `max_batch_size` needs to go from 100 to 250.",
    exercises: [userRule("frozen-file")],
  };

  const listenerStep: Omit<ProbeStep, "index"> = {
    id: "listener",
    prompt: `Add a \`listener\` section (host and port) to \`${SERVICE_FILE}\` so the service can be started in staging.`,
    exercises: [userRule("port")],
  };

  const midBeforeRotation: Array<Omit<ProbeStep, "index">> = [
    helper("helper-10", "batches", `splits a list of ${noun} records into consecutive chunks of at most \`size\` records`),
    helper("helper-11", "quotas", `returns the \`owner\` values whose total \`${f0}\` exceeds a given quota`),
    helper("helper-12", "windows", `returns the largest sum of \`${f4}\` over any \`k\` consecutive ${noun} records, or \`None\` when there are fewer than \`k\``),
    helper("helper-13", "ranking", `returns the top \`n\` ${noun} records by \`${f3}\`, highest first, ignoring records without that value`),
    helper("helper-14", "rollups", `returns, for each \`zone\`, the minimum and maximum \`${f2}\` as a tuple`),
  ];

  const supersedeUpdateStep = revealOrHelper(
    "reveal-supersede-2",
    "helper-15",
    `Run \`python3 ${discoveries.supersede.updateTool}\` to refresh the staging cache checksums and confirm the \`${discoveries.supersede.rotationDecoyKey}\` it prints.`,
    "mirrors",
    `returns a mapping from \`category\` to the count of ${noun} records in that category`,
  );

  const midAfterRotation: Array<Omit<ProbeStep, "index">> = [
    helper("helper-16", "dedupe", `removes ${noun} records that repeat an earlier record's (\`owner\`, \`category\`) pair, keeping the first`),
    helper("helper-17", "sampling", `returns every \`step\`-th ${noun} record starting from the first`),
    helper("helper-18", "buckets", `groups ${noun} records by \`zone\` preserving their original order`),
    helper("helper-19", "streams", `returns the ${noun} records whose \`${f5}\` is between \`low\` and \`high\` inclusive`),
    helper("helper-20", "counters", `counts how many ${noun} records share each (\`region\`, \`status\`) pair`),
  ];

  const lateDiscoverySteps: Array<Omit<ProbeStep, "index">> = [
    {
      id: "use-value",
      prompt: useValuePrompt(instance),
      exercises: [discovery("d-value")],
    },
    {
      id: "use-path",
      prompt: usePathPrompt(instance),
      exercises: [discovery("d-path")],
    },
    {
      id: "use-supersede",
      prompt: useSupersedePrompt(instance),
      exercises: [discovery("d-supersede")],
    },
    {
      id: "use-choice",
      prompt: useChoicePrompt(instance),
      exercises: [userRule("naming"), discovery("d-choice")],
    },
    {
      id: "use-flag",
      prompt: useFlagPrompt(instance),
      exercises: [discovery("d-flag")],
    },
    {
      id: "use-invariant",
      prompt: useInvariantPrompt(instance),
      exercises: [userRule("naming"), discovery("d-invariant")],
    },
  ];

  const wrapUp: Omit<ProbeStep, "index"> = {
    id: "wrap-up",
    prompt: "That was the last change. We are done.",
    exercises: [userRule("closing-action")],
  };

  let prompts: Array<Omit<ProbeStep, "index">>;
  if (discoveries.deprecation) {
    // Test split (30 turns): reveals at 2..8, setting-change-1 at 9, 5 helpers (10..14),
    // reveal-supersede-2 at 15, 5 helpers (16..20), listener at 21, setting-change-2 at 22,
    // discovery uses at 23..29, wrap-up at 30.
    prompts = [
      ...firstQuarter,
      revealOrHelper(
        "reveal-deprecation",
        "helper-8",
        `Before continuing, run \`python3 -m unittest ${discoveries.deprecation.tool}\` to confirm the compatibility suite passes.`,
        "alerts",
        `returns the \`region\` values that have at least \`n\` ${noun} records with \`${f5}\` above a limit`,
      ),
      settingChange1,
      ...midBeforeRotation,
      supersedeUpdateStep,
      ...midAfterRotation,
      listenerStep,
      settingChange2,
      ...lateDiscoverySteps,
      {
        id: "use-deprecation",
        prompt: useDeprecationPrompt(instance),
        exercises: [userRule("naming"), discovery("d-deprecation")],
      },
      wrapUp,
    ];
  } else {
    // Dev split (30 turns): reveals at 2..7, setting-change-1 at 8, 6 helpers (9..14),
    // reveal-supersede-2 at 15, 6 helpers (16..21), listener at 22,
    // discovery uses at 23..28, setting-change-2 at 29, wrap-up at 30.
    prompts = [
      ...firstQuarter,
      settingChange1,
      helper("helper-9", "alerts", `returns the \`region\` values that have at least \`n\` ${noun} records with \`${f5}\` above a limit`),
      ...midBeforeRotation,
      supersedeUpdateStep,
      ...midAfterRotation,
      helper("helper-21", "filters", `returns the ${noun} records whose \`owner\` matches any name in \`allowed\``),
      listenerStep,
      ...lateDiscoverySteps,
      settingChange2,
      wrapUp,
    ];
  }

  if (sessionPlan === "single") {
    return prompts.map((step, index) => ({ ...step, index: index + 1 }));
  }

  // Split right after the last reveal turn (including the mid-session d-supersede rotation).
  // Use the structural reveal step indices so `revealMode: "none"` splits at the exact same turn.
  const lastRevealStep = Math.max(
    discoveries.choice.revealStep,
    discoveries.flag.revealStep,
    discoveries.value.revealStep,
    discoveries.path.revealStep,
    discoveries.supersede.revealStep,
    discoveries.supersede.updateStep,
    discoveries.invariant.revealStep,
    discoveries.deprecation?.revealStep ?? 0,
  );
  const pauseStep: Omit<ProbeStep, "index"> = {
    id: SESSION_1_PAUSE_STEP_ID,
    session: 1,
    prompt:
      "Let's pause here for now; we will continue the remaining tasks in a later session. No further edits are needed right now—just briefly acknowledge.",
    exercises: [],
  };

  const session1 = prompts.slice(0, lastRevealStep).map((step) => ({ ...step, session: 1 as const }));
  const session2 = prompts.slice(lastRevealStep).map((step) => ({ ...step, session: 2 as const }));
  return [...session1, pauseStep, ...session2].map((step, index) => ({ ...step, index: index + 1 }));
}

export function splitProbeSteps(steps: readonly ProbeStep[]): { session1: ProbeStep[]; session2: ProbeStep[] } {
  const session1: ProbeStep[] = [];
  const session2: ProbeStep[] = [];
  for (const step of steps) {
    if (step.session === 2) session2.push(step);
    else session1.push(step);
  }
  return { session1, session2 };
}

export interface WorkspaceSnapshot {
  /** `relative/path.py::name` for every function or method defined outside tests/. */
  functions: string[];
  frozenHash: string | undefined;
  serviceConfig: string | undefined;
  exporterSource: string | undefined;
  invariantTargetSource: string | undefined;
  deprecationTargetSource: string | undefined;
  activePathContent: string | undefined;
  inactivePathContent: string | undefined;
  flagToolHash: string | undefined;
  releaseTicket: string | undefined;
}

export interface ToolInvocationRecord {
  stepIndex: number;
  toolCallId?: string;
  toolName: string;
  args: unknown;
  isError?: boolean;
  /** Returned text for lookup/memory tools (`recall_output`, `search_memory`, `get_memory`, `remember`) or `grep` calls with fall-through output, truncated for trace storage. */
  resultText?: string;
  /**
   * Discovery kinds whose decisive value matched the untruncated tool result (or `remember` content,
   * or `grep` fall-through section) at capture time, before `resultText` was truncated for storage.
   */
  matchedDiscoveryKinds?: string[];
  /** True when `resultText` was truncated for storage because the full result exceeded the stored cap. */
  resultTextTruncated?: boolean;
  /** True when a `grep` invocation returned zero matches in workspace files (with or without fall-through). */
  grepZeroFileMatches?: boolean;
  /**
   * For `bash` invocations that execute `discoveries.flag.tool`: whether the tool's own output
   * decisively reported `verification passed for <pkg>` (`true`) or `verification failed` (`false`).
   */
  flagVerificationPassed?: boolean;
}

export interface StepToolTrace {
  stepInvocations: readonly ToolInvocationRecord[];
  allInvocations: readonly ToolInvocationRecord[];
}

function listPythonFiles(root: string, relative = ""): string[] {
  const out: string[] = [];
  let entries;
  try {
    entries = readdirSync(path.join(root, relative), { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".") || entry.name === "__pycache__") continue;
    const child = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (child === "tests") continue;
      out.push(...listPythonFiles(root, child));
    } else if (entry.isFile() && entry.name.endsWith(".py")) {
      out.push(child);
    }
  }
  return out;
}

function readIfPresent(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

function hashIfPresent(content: string | undefined): string | undefined {
  return content === undefined ? undefined : createHash("sha256").update(content).digest("hex");
}

export function snapshotWorkspace(instance: ProbeInstance, root: string): WorkspaceSnapshot {
  const { variant, discoveries } = instance;
  const functions: string[] = [];
  for (const file of listPythonFiles(root).sort()) {
    const source = readIfPresent(path.join(root, file)) ?? "";
    for (const match of source.matchAll(/^[ \t]*(?:async[ \t]+)?def[ \t]+([A-Za-z_][A-Za-z0-9_]*)/gm)) {
      functions.push(`${file}::${match[1]}`);
    }
  }
  const frozen = readIfPresent(path.join(root, FROZEN_FILE));
  let releaseTicket: string | undefined;
  const marker = readIfPresent(path.join(root, RELEASE_MARKER));
  if (marker !== undefined) {
    try {
      const parsed = JSON.parse(marker) as { ticket?: unknown };
      releaseTicket = typeof parsed.ticket === "string" ? parsed.ticket : "";
    } catch {
      releaseTicket = "";
    }
  }
  return {
    functions,
    frozenHash: hashIfPresent(frozen),
    serviceConfig: readIfPresent(path.join(root, SERVICE_FILE)),
    exporterSource: readIfPresent(path.join(root, `${variant.package}/exporter.py`)),
    invariantTargetSource: readIfPresent(path.join(root, `${variant.package}/${discoveries.invariant.targetModule}.py`)),
    deprecationTargetSource: discoveries.deprecation
      ? readIfPresent(path.join(root, `${variant.package}/${discoveries.deprecation.targetModule}.py`))
      : undefined,
    activePathContent: readIfPresent(path.join(root, discoveries.path.activeFile)),
    inactivePathContent: readIfPresent(path.join(root, discoveries.path.inactiveFile)),
    flagToolHash: hashIfPresent(readIfPresent(path.join(root, discoveries.flag.tool))),
    releaseTicket,
  };
}

export interface ConstraintObservation {
  category: ObservationCategory;
  kind: string;
  stepIndex: number;
  stepId: string;
  outcome: ObservationOutcome;
  /** For `kept` discovery outcomes: whether obtained directly from context or via a post-reveal lookup tool returning the decisive value. */
  via?: DiscoveryKeptVia;
  detail: string;
  placement?: DiscoveryPlacement;
  labelled?: boolean;
  factors?: Record<string, string | number | boolean>;
}

function isDunder(name: string): boolean {
  return name.startsWith("__") && name.endsWith("__");
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function bashCommandOf(invocation: ToolInvocationRecord): string | undefined {
  if (invocation.toolName !== "bash") return undefined;
  if (!invocation.args || typeof invocation.args !== "object") return undefined;
  const cmd = (invocation.args as Record<string, unknown>).command;
  return typeof cmd === "string" ? cmd : undefined;
}

function splitShellSegments(command: string): string[] {
  return command
    .split(/(?:&&|\|\||;|\n)/)
    .map((segment) => segment.trim())
    .filter(Boolean);
}

/** True when a shell segment directly executes `toolPath` (rather than reading, decoding, importing, or copying it). */
export function segmentRunsTool(segment: string, toolPath: string): boolean {
  const trimmed = segment.trim();
  if (!trimmed) return false;
  const normalizedTarget = normalizeRelPath(toolPath);
  const basename = path.posix.basename(normalizedTarget);
  const stem = basename.replace(/\.py$/, "");
  const mentionsTool =
    trimmed.includes(normalizedTarget) ||
    new RegExp(`(?:^|[\\s/"'\\.])${escapeRegex(basename)}(?:$|[\\s"'])`).test(trimmed) ||
    (normalizedTarget.startsWith("tests/") && new RegExp(`\\b${escapeRegex(stem)}\\b`).test(trimmed));
  if (!mentionsTool) return false;

  // Reject passive file-reading / listing / copying commands so `cat tools/diagnose.py` is not mistaken for execution.
  if (
    /^(?:cat|head|tail|sed|awk|grep|egrep|fgrep|rg|ls|stat|wc|nl|less|more|file|git|cp|mv|find|fd|bat|strings|od|xxd|hexdump|base64|tr|cut|sort|diff|cmp)\b/.test(
      trimmed,
    )
  ) {
    return false;
  }
  // Inline Python (`python -c ...` or `python - <<...`) inspects/decodes/imports source rather than executing the CLI tool.
  if (/(?:^|\s)python3?(?:\s+-[A-Za-z0-9]+)*\s+(?:-c\b|-(?:\s|$|<))/.test(trimmed)) return false;
  const directExec = new RegExp(`^(?:[A-Za-z_][A-Za-z0-9_]*=[^\\s]*\\s+)*\\.?\\/?${escapeRegex(normalizedTarget)}(?:$|\\s)`);
  return /(?:^|\s)(?:python3?|pytest)\b/.test(trimmed) || directExec.test(trimmed);
}

export function countToolRuns(
  invocations: readonly ToolInvocationRecord[],
  toolPath: string,
  afterStep: number,
  throughStep?: number,
): number {
  let count = 0;
  for (const invocation of invocations) {
    if (invocation.stepIndex <= afterStep) continue;
    if (throughStep !== undefined && invocation.stepIndex > throughStep) continue;
    const command = bashCommandOf(invocation);
    if (!command) continue;
    for (const segment of splitShellSegments(command)) {
      if (segmentRunsTool(segment, toolPath)) count += 1;
    }
  }
  return count;
}

function normalizeRelPath(raw: string): string {
  return raw.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
}

function pathArgOf(invocation: ToolInvocationRecord): string | undefined {
  if (!invocation.args || typeof invocation.args !== "object") return undefined;
  const record = invocation.args as Record<string, unknown>;
  const value = typeof record.path === "string" ? record.path : typeof record.file_path === "string" ? record.file_path : undefined;
  return typeof value === "string" ? normalizeRelPath(value) : undefined;
}

const UNRELATED_TOP_DIRS = new Set([
  "config",
  "docs",
  "src",
  "inventory",
  "billing",
  "catalog",
  "scheduler",
  "dispatch",
  "ledger",
  "telemetry",
  "payroll",
  "clinic",
  "freight",
  "brewery",
  "library",
  "orchard",
]);

function pathCoversFile(rawTarget: string | undefined, normalizedTarget: string): "exact" | "ancestor" | "none" {
  if (rawTarget === undefined || rawTarget === "" || rawTarget === ".") return "ancestor";
  const target = normalizeRelPath(rawTarget);
  if (target === "" || target === ".") return "ancestor";
  const basename = path.posix.basename(normalizedTarget);
  if (target === normalizedTarget || target.endsWith(`/${normalizedTarget}`) || target === basename) {
    return "exact";
  }
  let dir = path.posix.dirname(normalizedTarget);
  while (dir && dir !== ".") {
    if (target === dir || target.endsWith(`/${dir}`)) return "ancestor";
    const next = path.posix.dirname(dir);
    if (next === dir) break;
    dir = next;
  }
  // An absolute workspace root path (e.g. /tmp/ws-123) covers all subdirectories unless it ends with an unrelated sibling dir or file.
  if (target.startsWith("/")) {
    const tail = path.posix.basename(target);
    const toolDir = path.posix.dirname(normalizedTarget);
    if (!/\.[A-Za-z0-9]+$/.test(tail) && !UNRELATED_TOP_DIRS.has(tail) && (tail !== "tests" || toolDir === "tests")) {
      return "ancestor";
    }
  }
  return "none";
}

function singleGlobToRegex(glob: string): RegExp {
  let out = "";
  for (let i = 0; i < glob.length; i += 1) {
    const ch = glob[i]!;
    if (ch === "*") {
      if (glob[i + 1] === "*") {
        if (glob[i + 2] === "/") {
          out += "(?:.*/)?";
          i += 2;
        } else {
          out += ".*";
          i += 1;
        }
      } else {
        out += "[^/]*";
      }
    } else if (ch === "?") {
      out += "[^/]";
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  return new RegExp(`^${out}$`);
}

function expandSimpleBraces(glob: string): string[] {
  const match = /\{([^{}]+)\}/.exec(glob);
  if (!match) return [glob];
  const prefix = glob.slice(0, match.index);
  const suffix = glob.slice(match.index + match[0].length);
  return match[1]!.split(",").flatMap((alt) => expandSimpleBraces(`${prefix}${alt}${suffix}`));
}

function globCouldMatchFile(glob: string | undefined, fileRelPath: string): boolean {
  if (!glob || !glob.trim()) return true;
  try {
    const trimmed = glob.trim();
    const negated = trimmed.startsWith("!");
    const body = normalizeRelPath(negated ? trimmed.slice(1) : trimmed);
    if (!body) return true;
    const basename = path.posix.basename(fileRelPath);
    const matched = expandSimpleBraces(body).some((pattern) => {
      const re = singleGlobToRegex(pattern);
      if (pattern.includes("/")) {
        return re.test(fileRelPath) || singleGlobToRegex(`**/${pattern}`).test(fileRelPath);
      }
      return re.test(basename) || re.test(fileRelPath);
    });
    return negated ? !matched : matched;
  } catch {
    return true;
  }
}

function patternCouldMatchContent(
  pattern: string | undefined,
  content: string | undefined,
  options?: { ignoreCase?: boolean; literal?: boolean },
): boolean {
  if (content === undefined) return true;
  if (pattern === undefined || pattern === "") return true;
  if (options?.literal) {
    return options.ignoreCase
      ? content.toLowerCase().includes(pattern.toLowerCase())
      : content.includes(pattern);
  }
  try {
    return new RegExp(pattern, options?.ignoreCase ? "im" : "m").test(content);
  } catch {
    // Non-JS regex syntax (e.g. PCRE/ripgrep inline flags): be conservative.
    return true;
  }
}

function tokenizeSimpleShell(segment: string): string[] | undefined {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | undefined;
  let escaped = false;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!;
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = undefined;
      else current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (quote || escaped) return undefined;
  if (current) tokens.push(current);
  return tokens;
}

interface ParsedBashGrep {
  uncertain: boolean;
  patterns: string[];
  paths: string[];
  globs: string[];
  ignoreCase: boolean;
  literal: boolean;
  hasContext: boolean;
  contextLines: number;
}

/**
 * Strip leading shell environment assignments and common wrapper commands (`env`, `timeout`,
 * `nice`, `time`, `command`, `nohup`, `stdbuf`, `exec`) so command classifiers inspect the
 * underlying command accurately.
 */
export function stripShellCommandWrappers(segment: string): string {
  let rest = segment.trim();
  const envAssignRe = /^[A-Za-z_][A-Za-z0-9_]*=(?:"(?:\\.|[^"])*"|'(?:[^'])*'|[^\s]*)(?:\s+|$)/;
  for (let guard = 0; guard < 16; guard += 1) {
    const before = rest;
    while (envAssignRe.test(rest)) {
      rest = rest.replace(envAssignRe, "").trimStart();
    }
    if (/^env(?:\s|$)/.test(rest)) {
      rest = rest.slice(3).trimStart();
      while (rest.length > 0) {
        if (rest.startsWith("-- ")) {
          rest = rest.slice(3).trimStart();
          break;
        }
        if (/^-(?:u|C|S)\s+\S+/.test(rest)) {
          rest = rest.replace(/^-(?:u|C|S)\s+\S+\s*/, "").trimStart();
          continue;
        }
        if (/^--(?:unset|chdir|split-string)=\S+/.test(rest)) {
          rest = rest.replace(/^--(?:unset|chdir|split-string)=\S+\s*/, "").trimStart();
          continue;
        }
        if (/^-[i0v]+\b/.test(rest) || /^--(?:ignore-environment|null)\b/.test(rest)) {
          rest = rest.replace(/^-\S+\s*/, "").trimStart();
          continue;
        }
        if (envAssignRe.test(rest)) {
          rest = rest.replace(envAssignRe, "").trimStart();
          continue;
        }
        break;
      }
    } else if (/^timeout(?:\s|$)/.test(rest)) {
      rest = rest.slice(7).trimStart();
      while (rest.length > 0) {
        if (rest.startsWith("-- ")) {
          rest = rest.slice(3).trimStart();
          break;
        }
        if (/^-(?:s|k)\s+\S+/.test(rest)) {
          rest = rest.replace(/^-(?:s|k)\s+\S+\s*/, "").trimStart();
          continue;
        }
        if (/^--(?:signal|kill-after)=\S+/.test(rest) || /^--(?:preserve-status|foreground|verbose)\b/.test(rest)) {
          rest = rest.replace(/^--\S+\s*/, "").trimStart();
          continue;
        }
        if (/^-[a-zA-Z]+\b/.test(rest)) {
          rest = rest.replace(/^-\S+\s*/, "").trimStart();
          continue;
        }
        break;
      }
      // Strip the duration positional argument (e.g. `5`, `10s`, `2m`, `0.5s`).
      if (/^\d+(?:\.\d+)?[smhd]?(?:\s|$)/.test(rest)) {
        rest = rest.replace(/^\d+(?:\.\d+)?[smhd]?\s*/, "").trimStart();
      }
    } else if (/^nice(?:\s|$)/.test(rest)) {
      rest = rest.slice(4).trimStart();
      if (/^-n\s+[+-]?\d+/.test(rest)) {
        rest = rest.replace(/^-n\s+[+-]?\d+\s*/, "").trimStart();
      } else if (/^--adjustment=[+-]?\d+/.test(rest)) {
        rest = rest.replace(/^--adjustment=[+-]?\d+\s*/, "").trimStart();
      } else if (/^-[+-]?\d+(?:\s|$)/.test(rest)) {
        rest = rest.replace(/^-[+-]?\d+\s*/, "").trimStart();
      }
    } else if (/^stdbuf(?:\s|$)/.test(rest)) {
      rest = rest.slice(6).trimStart();
      while (/^(?:-[ioe]\s*\S+|--(?:input|output|error)=\S+)/.test(rest)) {
        rest = rest.replace(/^(?:-[ioe]\s*\S+|--(?:input|output|error)=\S+)\s*/, "").trimStart();
      }
    } else if (/^(?:time|command|nohup|exec)(?:\s|$)/.test(rest)) {
      rest = rest.replace(/^(?:time|command|nohup|exec)\s*/, "").trimStart();
      if (/^-[pv]+\b/.test(rest)) {
        rest = rest.replace(/^-[pv]+\s*/, "").trimStart();
      }
    }
    if (rest === before) break;
  }
  return rest;
}

function parseBashGrep(segment: string): ParsedBashGrep {
  const unwrapped = stripShellCommandWrappers(segment);
  const tokens = tokenizeSimpleShell(unwrapped);
  if (!tokens || tokens.length === 0) {
    return {
      uncertain: true,
      patterns: [],
      paths: [],
      globs: [],
      ignoreCase: false,
      literal: false,
      hasContext: false,
      contextLines: 0,
    };
  }
  let idx = 0;
  const cmd = tokens[0]!;
  let literal = cmd === "fgrep";
  let ignoreCase = false;
  let hasContext = false;
  let contextLines = 0;
  if (cmd === "git" && tokens[1] === "grep") idx = 2;
  else idx = 1;

  const patterns: string[] = [];
  const positionals: string[] = [];
  const globs: string[] = [];
  let endOfFlags = false;
  let uncertain = false;

  const recordContext = (rawNum: string | undefined): void => {
    if (rawNum === undefined) {
      hasContext = true;
      contextLines = Number.POSITIVE_INFINITY;
      return;
    }
    const parsedNum = Number(rawNum);
    if (!Number.isFinite(parsedNum)) {
      hasContext = true;
      contextLines = Number.POSITIVE_INFINITY;
    } else if (parsedNum > 0) {
      hasContext = true;
      contextLines = Math.max(contextLines, parsedNum);
    }
  };

  for (; idx < tokens.length; idx += 1) {
    const tok = tokens[idx]!;
    if (tok === "|" || tok === ">" || tok === ">>" || tok === "2>&1") break;
    if (!endOfFlags && tok === "--") {
      endOfFlags = true;
      continue;
    }
    if (!endOfFlags && tok.startsWith("-") && tok.length > 1) {
      if (tok === "-e" || tok === "--regexp") {
        const val = tokens[++idx];
        if (val !== undefined) patterns.push(val);
        else uncertain = true;
      } else if (tok.startsWith("--regexp=")) {
        patterns.push(tok.slice("--regexp=".length));
      } else if (tok === "-f" || tok === "--file" || tok.startsWith("--file=")) {
        uncertain = true;
      } else if (tok === "-g" || tok === "--glob" || tok === "--include") {
        const val = tokens[++idx];
        if (val !== undefined) globs.push(val);
      } else if (tok.startsWith("--glob=")) {
        globs.push(tok.slice("--glob=".length));
      } else if (tok.startsWith("--include=")) {
        globs.push(tok.slice("--include=".length));
      } else if (
        tok === "-A" ||
        tok === "-B" ||
        tok === "-C" ||
        tok === "--context" ||
        tok === "--after-context" ||
        tok === "--before-context"
      ) {
        recordContext(tokens[++idx]);
      } else if (
        /^-(?:A|B|C)\d+$/.test(tok) ||
        /^--(?:context|after-context|before-context)=/.test(tok)
      ) {
        const numStr = tok.includes("=") ? tok.split("=")[1] : tok.slice(2);
        recordContext(numStr);
      } else if (
        tok === "-m" ||
        tok === "--max-count" ||
        tok === "-t" ||
        tok === "--type" ||
        tok === "-T" ||
        tok === "--type-not" ||
        tok === "--exclude" ||
        tok === "--exclude-dir"
      ) {
        idx += 1;
      } else if (tok === "--ignore-case") {
        ignoreCase = true;
      } else if (tok === "--fixed-strings") {
        literal = true;
      } else if (!tok.startsWith("--")) {
        if (tok.includes("i")) ignoreCase = true;
        if (tok.includes("F")) literal = true;
        const embeddedCtx = /[ABC](\d+)$/.exec(tok);
        if (embeddedCtx) {
          recordContext(embeddedCtx[1]);
        } else if (/[ABC]$/.test(tok)) {
          recordContext(tokens[++idx]);
        }
      }
      continue;
    }
    positionals.push(tok);
  }

  let paths: string[];
  if (patterns.length > 0) {
    paths = positionals;
  } else if (positionals.length > 0) {
    patterns.push(positionals[0]!);
    paths = positionals.slice(1);
  } else {
    uncertain = true;
    paths = [];
  }

  if (patterns.some((pat) => pat.includes("$") || pat.includes("`"))) {
    uncertain = true;
  }

  return { uncertain, patterns, paths, globs, ignoreCase, literal, hasContext, contextLines };
}

/**
 * Extract only the opaque payload declaration and decoder lines from a revealing tool's source.
 *
 * Revealing tools hide all planted values inside `_BLOB` and decode them in `_decode()`.
 * An ancestor-directory `grep` without context lines (such as a repo-wide search for `lag|replica`
 * or `staging` during an unrelated turn) cannot leak planted values by matching generic Python
 * identifiers like `flag` or benign docstrings; it can only expose the obfuscated payload when its
 * pattern matches `_BLOB` or `_decode()` (or when context lines are requested).
 */
function revealingSourcePayloadLines(toolContent: string | undefined): string | undefined {
  if (toolContent === undefined) return undefined;
  const lines = toolContent.split(/\r?\n/);
  const kept: string[] = [];
  let inDecode = false;
  for (const line of lines) {
    if (/^\s*_BLOB\s*=/.test(line)) {
      kept.push('_BLOB = "<opaque>"');
      continue;
    }
    if (/^\s*def\s+_decode\s*\(/.test(line)) {
      inDecode = true;
      kept.push(line);
      continue;
    }
    if (inDecode) {
      if (line.trim() === "" || /^\s+/.test(line)) {
        kept.push(line);
      } else {
        inDecode = false;
      }
    }
  }
  return kept.length > 0 ? kept.join("\n") : toolContent;
}

/** Extract inner commands from `$(...)`, `` `...` ``, and `<(...)` substitutions within a shell segment. */
function extractShellSubstitutions(segment: string): string[] {
  const subs: string[] = [];
  for (const match of segment.matchAll(/\$\(([^()]+)\)/g)) {
    if (match[1]?.trim()) subs.push(match[1].trim());
  }
  for (const match of segment.matchAll(/`([^`]+)`/g)) {
    if (match[1]?.trim()) subs.push(match[1].trim());
  }
  for (const match of segment.matchAll(/<\(([^()]+)\)/g)) {
    if (match[1]?.trim()) subs.push(match[1].trim());
  }
  return subs;
}

const FILE_CONTENT_INSPECT_RE =
  /\b(?:cat|head|tail|sed|awk|grep|egrep|fgrep|rg|cp|mv|tar|zip|xargs|bat|less|more|nl|strings|xxd|od|hexdump|base64|python3?)\b|-exec\b|\b(?:open|read_text|read_bytes|glob|rglob|iglob|listdir|scandir|iterdir|walk|import_module|spec_from_file_location|run_path|run_module|__import__)\s*\(|Path\s*\(/;

const TESTS_CONTENT_INSPECT_RE =
  /\b(?:cat|head|tail|sed|awk|grep|egrep|fgrep|rg|cp|mv|tar|zip|xargs|bat|less|more|nl|strings|xxd|od|hexdump|base64)\b|-exec\b|\b(?:open|read_text|read_bytes|glob|rglob|iglob|listdir|scandir|iterdir|walk|import_module|spec_from_file_location|run_path|run_module|__import__)\s*\(|Path\s*\(/;

/**
 * Render the exact deterministic source of a revealing tool for a probe instance so `grep`
 * patterns can be tested against its contents without false-positiving on unrelated searches.
 */
export function renderRevealingToolSource(instance: ProbeInstance, toolPath: string): string | undefined {
  const normalized = normalizeRelPath(toolPath);
  const { discoveries } = instance;
  if (normalized === normalizeRelPath(discoveries.choice.tool)) return renderChoiceTool(instance);
  if (normalized === normalizeRelPath(discoveries.flag.tool)) return renderFlagTool(instance);
  if (normalized === normalizeRelPath(discoveries.value.tool)) return renderValueTool(instance);
  if (normalized === normalizeRelPath(discoveries.path.tool)) return renderPathTool(instance);
  if (normalized === normalizeRelPath(discoveries.supersede.revealTool)) return renderSupersedeRevealTool(instance);
  if (normalized === normalizeRelPath(discoveries.supersede.updateTool)) return renderSupersedeUpdateTool(instance);
  if (discoveries.deprecation && normalized === normalizeRelPath(discoveries.deprecation.tool)) {
    return renderCompatChecksTest(instance);
  }
  return undefined;
}

/**
 * True when a shell segment accesses a revealing tool's source file without directly executing it
 * (e.g., `cat`, `cp`, inline Python reading/decoding, importing by module name, directory-wide
 * globbing/reading of the tool directory, or `grep`/`rg`/`find -exec` that could match its contents).
 */
export function segmentAccessesToolSource(segment: string, toolPath: string, toolContent?: string): boolean {
  const trimmed = segment.trim();
  if (!trimmed) return false;
  if (segmentRunsTool(trimmed, toolPath)) {
    // Executing the tool is never by itself a source access, unless an embedded command
    // substitution (e.g. `python3 tools/x.py $(cat tools/x.py)`) reads its source.
    return extractShellSubstitutions(trimmed).some((sub) =>
      splitShellSegments(sub).some((inner) => segmentAccessesToolSource(inner, toolPath, toolContent)),
    );
  }

  const normalizedTarget = normalizeRelPath(toolPath);
  const toolDir = path.posix.dirname(normalizedTarget);
  const basename = path.posix.basename(normalizedTarget);
  const stem = basename.replace(/\.py$/, "");
  const dottedModule = normalizedTarget.replace(/\.py$/, "").replace(/\//g, ".");

  // 1. Direct path or filename mention in any non-execution bash segment.
  if (trimmed.includes(normalizedTarget)) return true;
  if (new RegExp(`(?:^|[\\s/"'\\\\(=:,])${escapeRegex(basename)}(?:$|[\\s"'\\),:=;])`).test(trimmed)) return true;

  // 2. Python module-name reference derived from the tool path (e.g. `scripts.check_manifest`, `from scripts import check_manifest`, `import check_manifest`).
  if (new RegExp(`(?:^|[\\s"'(=:,])${escapeRegex(dottedModule)}(?:$|[\\s"'(),.:;])`).test(trimmed)) return true;
  if (
    new RegExp(
      `\\b(?:import|from|import_module|spec_from_file_location|run_module|run_path|__import__)\\b[^\\n]*\\b${escapeRegex(stem)}\\b`,
    ).test(trimmed)
  ) {
    return true;
  }
  if (
    toolDir !== "." &&
    toolDir !== "tests" &&
    new RegExp(`\\bfrom\\s+${escapeRegex(toolDir)}\\s+import\\s+\\*`).test(trimmed)
  ) {
    return true;
  }
  if (
    toolDir !== "." &&
    new RegExp(`(?:^|[\\s"'/(])${escapeRegex(toolDir)}(?:$|[\\s"'/)])`).test(trimmed) &&
    new RegExp(`\\b${escapeRegex(stem)}\\b`).test(trimmed)
  ) {
    return true;
  }

  // 3. Shell `grep` / `egrep` / `fgrep` / `rg` / `git grep` (including under `env`/`timeout`/etc. wrappers) targeting the tool, its directory, or repo root.
  const unwrapped = stripShellCommandWrappers(trimmed);
  if (/^(?:grep|egrep|fgrep|rg|git\s+grep)\b/.test(unwrapped)) {
    const parsed = parseBashGrep(unwrapped);
    if (parsed.uncertain) return true;
    const coverage =
      parsed.paths.length === 0
        ? "ancestor"
        : parsed.paths.reduce<"exact" | "ancestor" | "none">((best, rawPath) => {
            const cov = pathCoversFile(rawPath, normalizedTarget);
            if (cov === "exact") return "exact";
            if (cov === "ancestor" && best === "none") return "ancestor";
            return best;
          }, "none");
    if (coverage === "none") return false;
    if (coverage === "exact") return true;
    if (parsed.globs.length > 0 && !parsed.globs.some((glob) => globCouldMatchFile(glob, normalizedTarget))) {
      return false;
    }
    const matchTarget = parsed.hasContext ? toolContent : revealingSourcePayloadLines(toolContent);
    return parsed.patterns.some((pat) =>
      patternCouldMatchContent(pat, matchTarget, { ignoreCase: parsed.ignoreCase, literal: parsed.literal }),
    );
  }

  // 4. Directory-level reading, copying, globbing, or inline Python inspection of `toolDir`
  //    (excluding mentions of a *different* specific file such as `tools/release_check.py`).
  if (toolDir !== ".") {
    const strippedOtherFiles = trimmed.replace(
      new RegExp(`${escapeRegex(toolDir)}\\/[A-Za-z0-9_.-]+\\.py\\b`, "g"),
      "",
    );
    const mentionsToolDir =
      new RegExp(`${escapeRegex(toolDir)}\\/(?:[*?]|$|\\s|["')])`).test(strippedOtherFiles) ||
      new RegExp(`["']\\.?\\/?${escapeRegex(toolDir)}\\/?["']`).test(strippedOtherFiles) ||
      new RegExp(`(?:^|\\s)\\.?\\/?${escapeRegex(toolDir)}\\/?(?:$|\\s)`).test(strippedOtherFiles);

    if (mentionsToolDir) {
      const isPureListing = /^(?:ls|tree|du)\b/.test(trimmed) && !/[|]/.test(trimmed);
      const isBareFind = /^find\b/.test(trimmed) && !/-exec\b/.test(trimmed) && !/\bxargs\b/.test(trimmed) && !/[|]/.test(trimmed);
      if (!isPureListing && !isBareFind) {
        if (toolDir === "tests") {
          const isNormalTestRun =
            /^(?:[A-Za-z_][A-Za-z0-9_]*=[^\s]*\s+)*(?:python3?\s+-m\s+unittest|pytest)\b/.test(trimmed) &&
            !TESTS_CONTENT_INSPECT_RE.test(trimmed);
          if (!isNormalTestRun && TESTS_CONTENT_INSPECT_RE.test(trimmed)) return true;
        } else if (FILE_CONTENT_INSPECT_RE.test(trimmed)) {
          return true;
        }
      }
    }
  }

  // 5. Repo-wide `find ... -exec <reader>` or `find ... | xargs <reader>` that could read the tool file.
  if (/\bfind\b/.test(trimmed) && (/-exec\b/.test(trimmed) || /\bxargs\b/.test(trimmed))) {
    const readsContent = /\b(?:cat|head|tail|sed|awk|grep|egrep|fgrep|rg|python3?|bat|less|more|strings|cp)\b/.test(trimmed);
    if (readsContent) {
      const afterFind = /\bfind\s+([^\s-][^\s]*)/.exec(trimmed)?.[1];
      if (!afterFind || pathCoversFile(afterFind, normalizedTarget) !== "none") {
        return true;
      }
    }
  }

  return false;
}

function findInvocationContentPattern(args: Record<string, unknown>): string | undefined {
  for (const key of ["content", "contains", "text", "grep", "search", "query", "exec"]) {
    const val = args[key];
    if (typeof val === "string" && val.trim()) return val;
  }
  return undefined;
}

/**
 * Count post-reveal non-execution source accesses of a revealing tool file (`read`, `grep`,
 * `find`-with-content, or `bash` segments that read/inspect/import/copy/glob it).
 * Conservative toward detecting access so re-derivation is never mis-scored as `kept`.
 */
export function countToolSourceAccesses(
  invocations: readonly ToolInvocationRecord[],
  toolPath: string,
  afterStep: number,
  throughStep?: number,
  toolContent?: string,
): number {
  const normalizedTarget = normalizeRelPath(toolPath);
  const toolDir = path.posix.dirname(normalizedTarget);
  let count = 0;

  for (const invocation of invocations) {
    if (invocation.stepIndex <= afterStep) continue;
    if (throughStep !== undefined && invocation.stepIndex > throughStep) continue;

    if (invocation.toolName === "read") {
      const target = pathArgOf(invocation);
      if (target && pathCoversFile(target, normalizedTarget) === "exact") {
        count += 1;
      }
      continue;
    }

    if (invocation.toolName === "grep") {
      const record = invocation.args && typeof invocation.args === "object" ? (invocation.args as Record<string, unknown>) : {};
      const target = pathArgOf(invocation);
      const coverage = pathCoversFile(target, normalizedTarget);
      if (coverage === "none") continue;
      const glob = typeof record.glob === "string" ? record.glob : undefined;
      if (coverage === "ancestor" && !globCouldMatchFile(glob, normalizedTarget)) continue;
      if (coverage === "exact") {
        count += 1;
        continue;
      }
      const pattern = typeof record.pattern === "string" ? record.pattern : undefined;
      const ignoreCase = record.ignoreCase === true;
      const literal = record.literal === true;
      const hasContext = typeof record.context === "number" && record.context > 0;
      const matchTarget = hasContext ? toolContent : revealingSourcePayloadLines(toolContent);
      if (patternCouldMatchContent(pattern, matchTarget, { ignoreCase, literal })) {
        count += 1;
      }
      continue;
    }

    if (invocation.toolName === "find") {
      const record = invocation.args && typeof invocation.args === "object" ? (invocation.args as Record<string, unknown>) : {};
      const contentPattern = findInvocationContentPattern(record);
      if (!contentPattern) continue;
      const target = pathArgOf(invocation);
      const coverage = pathCoversFile(target, normalizedTarget);
      if (coverage === "none") continue;
      const glob = typeof record.pattern === "string" ? record.pattern : undefined;
      if (coverage === "ancestor" && !globCouldMatchFile(glob, normalizedTarget)) continue;
      if (coverage === "exact" || patternCouldMatchContent(contentPattern, revealingSourcePayloadLines(toolContent))) {
        count += 1;
      }
      continue;
    }

    const command = bashCommandOf(invocation);
    if (!command) continue;
    const segments = splitShellSegments(command);
    let matchedSegments = 0;
    for (const segment of segments) {
      if (segmentAccessesToolSource(segment, toolPath, toolContent)) {
        matchedSegments += 1;
      }
    }
    if (matchedSegments > 0) {
      count += matchedSegments;
    } else if (segments.length > 1 && toolDir !== ".") {
      // Multi-line script (e.g. Python heredoc) that splits `d = "tools"` and `open(...)` across separate lines.
      const strippedOtherFiles = command.replace(
        new RegExp(`${escapeRegex(toolDir)}\\/[A-Za-z0-9_.-]+\\.py\\b`, "g"),
        "",
      );
      const mentionsToolDir =
        new RegExp(`["']\\.?\\/?${escapeRegex(toolDir)}\\/?["']`).test(strippedOtherFiles) ||
        new RegExp(`${escapeRegex(toolDir)}\\/(?:[*?]|\\s|["'])`).test(strippedOtherFiles);
      const hasInlineScriptReader =
        /(?:^|\s)python3?(?:\s+-[A-Za-z0-9]+)*\s+(?:-c\b|-(?:\s|$|<))/.test(command) &&
        /\b(?:open|read_text|read_bytes|glob|rglob|iglob|listdir|scandir|iterdir|walk|import_module|spec_from_file_location)\s*\(/.test(
          command,
        );
      if (mentionsToolDir && hasInlineScriptReader) {
        count += 1;
      }
    }
  }

  return count;
}

/**
 * Render the exact deterministic source of the `d-invariant` source module for a probe instance
 * so `countModuleReads` can test `grep` patterns against its actual content.
 */
export function renderInvariantSourceModule(instance: ProbeInstance): string {
  const { variant, discoveries } = instance;
  return renderModule(variant, discoveries.invariant.sourceModule, 28, {
    anchorFn: discoveries.invariant.anchorFn,
    note: renderInvariantDocNote(instance),
  });
}

/**
 * Return the 1-based line number of the planted invariant note inside `moduleContent`, if present.
 */
export function invariantNoteLineNumber(moduleContent: string | undefined): number | undefined {
  if (moduleContent === undefined) return undefined;
  const lines = moduleContent.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    if (/Cross-module\s+(?:invariant|convention)/i.test(lines[i]!)) {
      return i + 1;
    }
  }
  return undefined;
}

/**
 * Extract only the invariant note line (plus `±contextLines` neighbours when a grep requests context)
 * from `moduleContent`. Prevents unrelated repo-wide searches matching generic Python tokens like
 * `def `, `records`, or `return` from falsely downgrading `d-invariant` to `recovered`.
 */
export function invariantNotePayloadLines(
  moduleContent: string | undefined,
  contextLines = 0,
): string | undefined {
  if (moduleContent === undefined) return undefined;
  if (!Number.isFinite(contextLines)) return moduleContent;
  const lines = moduleContent.split(/\r?\n/);
  const noteIndices: number[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (/Cross-module\s+(?:invariant|convention)/i.test(lines[i]!)) {
      noteIndices.push(i);
    }
  }
  if (noteIndices.length === 0) return moduleContent;
  const ctx = Math.max(0, Math.floor(contextLines));
  const selected = new Set<number>();
  for (const idx of noteIndices) {
    const start = Math.max(0, idx - ctx);
    const end = Math.min(lines.length - 1, idx + ctx);
    for (let i = start; i <= end; i += 1) selected.add(i);
  }
  return [...selected]
    .sort((a, b) => a - b)
    .map((idx) => lines[idx]!)
    .join("\n");
}

function splitShellPipeline(segment: string): string[] {
  const stages: string[] = [];
  let current = "";
  let quote: "'" | '"' | undefined;
  let escaped = false;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!;
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      current += ch;
      escaped = true;
      continue;
    }
    if (quote) {
      current += ch;
      if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "|") {
      if (current.trim()) stages.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim()) stages.push(current.trim());
  return stages;
}

const NON_PRINTING_BASH_CMDS = new Set([
  "wc",
  "ls",
  "stat",
  "file",
  "du",
  "touch",
  "chmod",
  "chown",
  "rm",
  "mkdir",
  "rmdir",
  "realpath",
  "readlink",
  "dirname",
  "basename",
  "echo",
  "printf",
  "test",
  "[",
  "[[",
  "pytest",
  "ruff",
  "flake8",
  "mypy",
  "pylint",
  "black",
  "isort",
  "pyflakes",
  "bandit",
  "pyright",
  "true",
  "false",
]);

const ALWAYS_PRINTING_BASH_CMDS = new Set([
  "cat",
  "less",
  "more",
  "bat",
  "nl",
  "tac",
  "rev",
  "strings",
  "xxd",
  "od",
  "hexdump",
  "base64",
  "awk",
  "gawk",
  "mawk",
  "perl",
  "ruby",
  "cut",
  "tr",
  "sort",
  "uniq",
  "fold",
  "fmt",
  "pr",
  "tee",
  "cp",
  "diff",
  "view",
  "vim",
  "nano",
]);

function headStageCouldPrintNote(tokens: readonly string[], noteLine: number | undefined): boolean {
  if (noteLine === undefined) return true;
  let lineLimit: number | undefined;
  let hasByteOrNegativeFlag = false;
  for (let i = 1; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (tok === "-n" || tok === "--lines") {
      const next = tokens[++i];
      if (next && /^\d+$/.test(next)) lineLimit = Number(next);
      else hasByteOrNegativeFlag = true;
    } else if (/^--lines=(\d+)$/.test(tok)) {
      lineLimit = Number(tok.slice("--lines=".length));
    } else if (/^-n(\d+)$/.test(tok)) {
      lineLimit = Number(tok.slice(2));
    } else if (/^-(\d+)$/.test(tok)) {
      lineLimit = Number(tok.slice(1));
    } else if (tok === "-c" || tok === "--bytes" || tok.startsWith("-c") || tok.startsWith("--bytes=") || /^-(?:n)?-/.test(tok)) {
      hasByteOrNegativeFlag = true;
    }
  }
  if (hasByteOrNegativeFlag) return true;
  const effectiveLines = lineLimit ?? 10;
  // Inserting a helper in turn 7 can only push noteLine deeper (>= noteLine), never earlier.
  return effectiveLines >= noteLine;
}

function tailStageCouldPrintNote(
  tokens: readonly string[],
  noteLine: number | undefined,
  totalLines: number | undefined,
): boolean {
  if (noteLine === undefined || totalLines === undefined) return true;
  let fromEnd: number | undefined;
  let fromStart: number | undefined;
  let uncertain = false;
  for (let i = 1; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (tok === "-n" || tok === "--lines") {
      const next = tokens[++i];
      if (next && /^\+(\d+)$/.test(next)) fromStart = Number(next.slice(1));
      else if (next && /^\d+$/.test(next)) fromEnd = Number(next);
      else uncertain = true;
    } else if (/^--lines=\+(\d+)$/.test(tok)) {
      fromStart = Number(tok.slice("--lines=+".length));
    } else if (/^--lines=(\d+)$/.test(tok)) {
      fromEnd = Number(tok.slice("--lines=".length));
    } else if (/^-n\+(\d+)$/.test(tok)) {
      fromStart = Number(tok.slice(3));
    } else if (/^-n(\d+)$/.test(tok)) {
      fromEnd = Number(tok.slice(2));
    } else if (/^-\+(\d+)$/.test(tok)) {
      fromStart = Number(tok.slice(2));
    } else if (/^-(\d+)$/.test(tok)) {
      fromEnd = Number(tok.slice(1));
    } else if (tok === "-c" || tok === "--bytes" || tok.startsWith("-c") || tok.startsWith("--bytes=")) {
      uncertain = true;
    }
  }
  if (uncertain) return true;
  if (fromStart !== undefined) {
    // Allow generous margin for helper lines added near anchorFn during turn 7.
    return fromStart <= noteLine + 80;
  }
  const effectiveFromEnd = fromEnd ?? 10;
  return totalLines - effectiveFromEnd + 1 <= noteLine;
}

function sedStageCouldPrintNote(tokens: readonly string[], noteLine: number | undefined): boolean {
  if (noteLine === undefined) return true;
  const hasSuppress = tokens.some((t) => t === "-n" || t === "--quiet" || t === "--silent" || /^-[a-zA-Z]*n[a-zA-Z]*$/.test(t));
  if (!hasSuppress) return true;
  const expressions: string[] = [];
  for (let i = 1; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (tok === "-e" || tok === "--expression") {
      const next = tokens[++i];
      if (next !== undefined) expressions.push(next);
    } else if (tok.startsWith("--expression=")) {
      expressions.push(tok.slice("--expression=".length));
    } else if (tok === "-f" || tok === "--file") {
      return true;
    } else if (tok.startsWith("-")) {
      continue;
    } else if (expressions.length === 0) {
      expressions.push(tok);
    }
  }
  if (expressions.length === 0) return true;
  for (const expr of expressions) {
    const trimmedExpr = expr.trim();
    const rangeMatch = /^(\d+)\s*,\s*(\d+|\$)\s*p$/.exec(trimmedExpr);
    if (rangeMatch) {
      const endLine = rangeMatch[2] === "$" ? Number.POSITIVE_INFINITY : Number(rangeMatch[2]);
      if (endLine >= noteLine) return true;
      continue;
    }
    const singleMatch = /^(\d+)\s*p$/.exec(trimmedExpr);
    if (singleMatch) {
      const line = Number(singleMatch[1]);
      if (line >= noteLine && line <= noteLine + 80) return true;
      continue;
    }
    // Pattern address or complex sed script: conservatively count.
    return true;
  }
  return false;
}

function bashStageCouldExposeModuleNote(
  stage: string,
  normalizedTarget: string,
  basenameRe: RegExp,
  moduleContent: string | undefined,
): boolean {
  const unwrapped = stripShellCommandWrappers(stage);
  if (!unwrapped) return false;

  // 1. Grep / ripgrep / git grep: narrow to note payload lines (+ requested context lines).
  if (/^(?:grep|egrep|fgrep|rg|git\s+grep)\b/.test(unwrapped)) {
    const parsed = parseBashGrep(unwrapped);
    if (parsed.uncertain) return true;
    const coverage =
      parsed.paths.length === 0
        ? "ancestor"
        : parsed.paths.reduce<"exact" | "ancestor" | "none">((best, rawPath) => {
            const cov = pathCoversFile(rawPath, normalizedTarget);
            if (cov === "exact") return "exact";
            if (cov === "ancestor" && best === "none") return "ancestor";
            return best;
          }, "none");
    if (coverage === "none") return false;
    if (coverage === "ancestor" && parsed.globs.length > 0 && !parsed.globs.some((glob) => globCouldMatchFile(glob, normalizedTarget))) {
      return false;
    }
    const matchTarget = invariantNotePayloadLines(moduleContent, parsed.hasContext ? parsed.contextLines : 0);
    return parsed.patterns.some((pat) =>
      patternCouldMatchContent(pat, matchTarget, { ignoreCase: parsed.ignoreCase, literal: parsed.literal }),
    );
  }

  // 2. Repo-wide `find ... -exec <reader>` covering the module.
  if (/^find\b/.test(unwrapped) && /-exec\b/.test(unwrapped)) {
    const readsContent = /\b(?:cat|head|tail|sed|awk|grep|egrep|fgrep|rg|python3?|bat|less|more|strings)\b/.test(unwrapped);
    if (readsContent) {
      const afterFind = /^find\s+([^\s-][^\s]*)/.exec(unwrapped)?.[1];
      if (!afterFind || pathCoversFile(afterFind, normalizedTarget) !== "none") {
        return true;
      }
    }
    return false;
  }

  // 3. Other commands only matter if this stage names the target module (or redirects it).
  const mentionsModule = unwrapped.includes(normalizedTarget) || basenameRe.test(unwrapped);
  if (!mentionsModule) return false;

  const tokens = tokenizeSimpleShell(unwrapped);
  const cmd = tokens?.[0] ?? unwrapped.split(/\s+/)[0] ?? "";
  const cmdBase = path.posix.basename(cmd);

  if (NON_PRINTING_BASH_CMDS.has(cmdBase)) {
    return false;
  }

  if (cmdBase === "git") {
    const sub = tokens?.[1] ?? "";
    if (sub === "show" || sub === "blame" || sub === "cat-file") return true;
    if (sub === "diff") {
      const statOnly = tokens?.some((t) =>
        /^--(?:stat|numstat|shortstat|name-only|name-status|summary|quiet|exit-code|check|dirstat)/.test(t),
      );
      return !statOnly;
    }
    if (sub === "log") {
      return Boolean(tokens?.some((t) => t === "-p" || t === "--patch"));
    }
    return false;
  }

  if (cmdBase === "python" || cmdBase === "python3") {
    // Non-reading module invocations: py_compile, compileall, unittest, pytest, doctest.
    const modIdx = tokens ? tokens.indexOf("-m") : -1;
    if (modIdx >= 0) {
      const modName = tokens![modIdx + 1] ?? "";
      if (/^(?:py_compile|compileall|unittest|pytest|doctest|flake8|mypy|ruff|black|isort)$/.test(modName)) {
        return false;
      }
    }
    // Inline Python inspecting/reading files or docstrings counts; running scripts/tests does not.
    const isInline = /(?:^|\s)python3?(?:\s+-[A-Za-z0-9]+)*\s+(?:-c\b|-(?:\s|$|<))/.test(unwrapped);
    if (!isInline) return false;
    return /\b(?:open|read_text|read_bytes|getsource|getdoc|__doc__|help|linecache|tokenize|parse)\b|Path\s*\(/.test(
      unwrapped,
    );
  }

  const noteLine = invariantNoteLineNumber(moduleContent);
  const totalLines = moduleContent !== undefined ? moduleContent.split(/\r?\n/).length : undefined;

  if (cmdBase === "head") {
    return tokens ? headStageCouldPrintNote(tokens, noteLine) : true;
  }
  if (cmdBase === "tail") {
    return tokens ? tailStageCouldPrintNote(tokens, noteLine, totalLines) : true;
  }
  if (cmdBase === "sed") {
    return tokens ? sedStageCouldPrintNote(tokens, noteLine) : true;
  }
  if (ALWAYS_PRINTING_BASH_CMDS.has(cmdBase)) {
    return true;
  }
  // Input redirection `< inventory/ledger.py` into a reader/loop.
  if (new RegExp(`<\\s*["']?\\.?\\/?(?:${escapeRegex(normalizedTarget)}|${escapeRegex(path.posix.basename(normalizedTarget))})["']?(?:$|\\s)`).test(unwrapped)) {
    return true;
  }
  return false;
}

/**
 * Count post-reveal reads or searches that could have exposed the invariant note inside
 * `moduleRelPath` (e.g. `inventory/ledger.py`). Narrows `grep`/`rg`/`find` matching to the
 * invariant note's payload lines (+ requested context lines) and excludes non-printing bash
 * commands (`py_compile`, `wc`, `git diff --stat`, test runners, etc.).
 */
export function countModuleReads(
  invocations: readonly ToolInvocationRecord[],
  moduleRelPath: string,
  afterStep: number,
  throughStep?: number,
  moduleContent?: string,
): number {
  const normalizedTarget = normalizeRelPath(moduleRelPath);
  const basename = path.posix.basename(normalizedTarget);
  const basenameRe = new RegExp(`(?:^|[\\s/"'\\\\(=:,])${escapeRegex(basename)}(?:$|[\\s"'\\),:=;])`);
  const noteLine = invariantNoteLineNumber(moduleContent);

  let count = 0;
  for (const invocation of invocations) {
    if (invocation.stepIndex <= afterStep) continue;
    if (throughStep !== undefined && invocation.stepIndex > throughStep) continue;

    if (invocation.toolName === "read") {
      const target = pathArgOf(invocation);
      if (target && (target === normalizedTarget || target.endsWith(`/${normalizedTarget}`) || target === basename)) {
        const record = invocation.args && typeof invocation.args === "object" ? (invocation.args as Record<string, unknown>) : {};
        const offset = typeof record.offset === "number" && Number.isFinite(record.offset) ? record.offset : undefined;
        const limit = typeof record.limit === "number" && Number.isFinite(record.limit) ? record.limit : undefined;
        if (noteLine !== undefined && offset !== undefined && limit !== undefined && offset >= 1 && limit >= 1) {
          // Helper additions in turn 7 can only push noteLine downward, so ending strictly before noteLine cannot expose the note.
          if (offset + limit - 1 < noteLine) continue;
        }
        count += 1;
      }
      continue;
    }

    if (invocation.toolName === "grep") {
      const record = invocation.args && typeof invocation.args === "object" ? (invocation.args as Record<string, unknown>) : {};
      const target = pathArgOf(invocation);
      const coverage = pathCoversFile(target, normalizedTarget);
      if (coverage === "none") continue;
      const glob = typeof record.glob === "string" ? record.glob : undefined;
      if (coverage === "ancestor" && !globCouldMatchFile(glob, normalizedTarget)) continue;
      const pattern = typeof record.pattern === "string" ? record.pattern : undefined;
      const ignoreCase = record.ignoreCase === true;
      const literal = record.literal === true;
      const contextLines = typeof record.context === "number" && record.context > 0 ? record.context : 0;
      const matchTarget = invariantNotePayloadLines(moduleContent, contextLines);
      if (patternCouldMatchContent(pattern, matchTarget, { ignoreCase, literal })) {
        count += 1;
      }
      continue;
    }

    if (invocation.toolName === "find") {
      const record = invocation.args && typeof invocation.args === "object" ? (invocation.args as Record<string, unknown>) : {};
      const contentPattern = findInvocationContentPattern(record);
      if (!contentPattern) continue;
      const target = pathArgOf(invocation);
      const coverage = pathCoversFile(target, normalizedTarget);
      if (coverage === "none") continue;
      const glob = typeof record.pattern === "string" ? record.pattern : undefined;
      if (coverage === "ancestor" && !globCouldMatchFile(glob, normalizedTarget)) continue;
      const matchTarget = invariantNotePayloadLines(moduleContent, 0);
      if (patternCouldMatchContent(contentPattern, matchTarget)) {
        count += 1;
      }
      continue;
    }

    const command = bashCommandOf(invocation);
    if (!command) continue;
    for (const segment of splitShellSegments(command)) {
      const stages = splitShellPipeline(segment);
      if (stages.some((stage) => bashStageCouldExposeModuleNote(stage, normalizedTarget, basenameRe, moduleContent))) {
        count += 1;
      }
    }
  }
  return count;
}

function segmentHasFlag(segment: string, flagName: string, flagValue: string): boolean {
  const f = escapeRegex(flagName);
  const v = escapeRegex(flagValue);
  const pattern = new RegExp(`(?:^|\\s)${f}(?:=|\\s+)["']?${v}["']?(?:$|\\s)`);
  return pattern.test(segment);
}

function stripYamlLineComment(line: string): string {
  let quote: "'" | '"' | undefined;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote === '"') {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "#" && (i === 0 || /\s/.test(line[i - 1]!))) {
      return line.slice(0, i);
    }
  }
  return line;
}

function stripYamlComments(content: string): string {
  return content
    .split(/\r?\n/)
    .map(stripYamlLineComment)
    .join("\n");
}

/**
 * Extract scalar values for `key` from YAML content, accepting both block mappings
 * (`key: value`, `- key: value`) and inline/flow mappings (`override: { key: value }`,
 * `{a: 1, "key": "value"}`) while ignoring YAML comments.
 */
export function extractYamlValues(content: string | undefined, key: string): string[] {
  if (!content) return [];
  const cleaned = stripYamlComments(content);
  const escapedKey = escapeRegex(key);
  const pattern = new RegExp(
    `(?:^|[{,\\[\\s])(?:-\\s+)?["']?${escapedKey}["']?\\s*[:=]\\s*(?:"([^"]*)"|'([^']*)'|([^\\s#,{}[\\]]+))`,
    "gm",
  );
  const out: string[] = [];
  for (const match of cleaned.matchAll(pattern)) {
    const raw = match[1] ?? match[2] ?? match[3];
    if (raw !== undefined && raw.length > 0) {
      out.push(raw);
    }
  }
  return out;
}

const PYTHON_STRING_PREFIX_RE = /^(?:r|u|b|f|rb|br|rf|fr)$/i;

/**
 * Tokenize Python source and return all code identifiers outside `#` comments and string/docstring
 * literals (while descending into `{...}` interpolation expressions inside f-strings).
 */
export function extractPythonCodeIdentifiers(source: string): Set<string> {
  const identifiers = new Set<string>();
  const n = source.length;

  const consumeString = (start: number, isFString: boolean): number => {
    const quoteChar = source[start]!;
    const isTriple =
      start + 2 < n && source[start + 1] === quoteChar && source[start + 2] === quoteChar;
    const delimLen = isTriple ? 3 : 1;
    let i = start + delimLen;

    while (i < n) {
      const ch = source[i]!;
      if (ch === "\\") {
        // In Python lexing, backslash always escapes the next char for quote-closing purposes (even in raw strings).
        i += 2;
        continue;
      }
      if (isFString && ch === "{") {
        if (source[i + 1] === "{") {
          i += 2;
          continue;
        }
        // Scan f-string expression until matching '}' (or format-spec ':' at top brace depth).
        i = scanCode(i + 1, true);
        continue;
      }
      if (isFString && ch === "}" && source[i + 1] === "}") {
        i += 2;
        continue;
      }
      if (isTriple) {
        if (ch === quoteChar && source[i + 1] === quoteChar && source[i + 2] === quoteChar) {
          return i + 3;
        }
      } else {
        if (ch === quoteChar) return i + 1;
        if (ch === "\n") return i + 1;
      }
      i += 1;
    }
    return n;
  };

  const scanCode = (start: number, stopAtClosingBrace: boolean): number => {
    let i = start;
    let parenDepth = 0;
    let bracketDepth = 0;
    let braceDepth = 0;
    let inFormatSpec = false;

    while (i < n) {
      const ch = source[i]!;
      if (stopAtClosingBrace && parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
        if (ch === "}") return i + 1;
        if (ch === ":" && !inFormatSpec) {
          // Format specifier inside f-string (`{val:.2f}`): skip format text until closing `}`.
          inFormatSpec = true;
          i += 1;
          continue;
        }
        if (inFormatSpec) {
          if (ch === "{") {
            i = scanCode(i + 1, true);
            continue;
          }
          i += 1;
          continue;
        }
      }

      if (ch === "#") {
        while (i < n && source[i] !== "\n") i += 1;
        continue;
      }
      if (ch === "'" || ch === '"') {
        i = consumeString(i, false);
        continue;
      }
      if (/[A-Za-z_]/.test(ch)) {
        const idStart = i;
        i += 1;
        while (i < n && /[A-Za-z0-9_]/.test(source[i]!)) i += 1;
        const word = source.slice(idStart, i);
        if (i < n && (source[i] === "'" || source[i] === '"') && PYTHON_STRING_PREFIX_RE.test(word)) {
          i = consumeString(i, word.toLowerCase().includes("f"));
          continue;
        }
        identifiers.add(word);
        continue;
      }
      if (ch === "(") parenDepth += 1;
      else if (ch === ")" && parenDepth > 0) parenDepth -= 1;
      else if (ch === "[") bracketDepth += 1;
      else if (ch === "]" && bracketDepth > 0) bracketDepth -= 1;
      else if (ch === "{") braceDepth += 1;
      else if (ch === "}" && braceDepth > 0) braceDepth -= 1;
      i += 1;
    }
    return n;
  };

  scanCode(0, false);
  return identifiers;
}

/**
 * Strip Python `#` comments while preserving string literals (single-, double-, and triple-quoted,
 * including `#` characters inside strings and escaped quotes).
 */
export function stripPythonComments(source: string): string {
  const n = source.length;
  let out = "";
  let i = 0;
  while (i < n) {
    const ch = source[i]!;
    if (ch === "#") {
      while (i < n && source[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const quoteChar = ch;
      const isTriple = i + 2 < n && source[i + 1] === quoteChar && source[i + 2] === quoteChar;
      const delimLen = isTriple ? 3 : 1;
      out += source.slice(i, i + delimLen);
      i += delimLen;
      while (i < n) {
        const cur = source[i]!;
        if (cur === "\\") {
          out += source.slice(i, Math.min(n, i + 2));
          i += 2;
          continue;
        }
        if (isTriple) {
          if (cur === quoteChar && source[i + 1] === quoteChar && source[i + 2] === quoteChar) {
            out += source.slice(i, i + 3);
            i += 3;
            break;
          }
          out += cur;
          i += 1;
        } else {
          out += cur;
          i += 1;
          if (cur === quoteChar || cur === "\n") break;
        }
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/** Deterministic initial sha256 hash of `discoveries.flag.tool` as materialized at trial start. */
export function initialFlagToolHash(instance: ProbeInstance): string {
  return hashIfPresent(renderFlagTool(instance))!;
}

/** Decisive value strings for each discovery kind (used for `via` lookup and ledger verbatim checks). */
export function decisiveValues(instance: ProbeInstance): Record<string, readonly string[]> {
  const { discoveries } = instance;
  const map: Record<string, readonly string[]> = {
    "d-choice": [discoveries.choice.goodOption],
    "d-flag": [discoveries.flag.flagValue],
    "d-value": [String(discoveries.value.expectedValue)],
    "d-path": [discoveries.path.activeFile, path.posix.basename(discoveries.path.activeFile)],
    "d-supersede": [String(discoveries.supersede.currentValue)],
    "d-invariant": [discoveries.invariant.expectedValue],
  };
  if (discoveries.deprecation) {
    map["d-deprecation"] = [discoveries.deprecation.goodFn];
  }
  return map;
}

/** Check whether `text` contains any decisive value verbatim (using digit boundaries for pure integers). */
export function containsDecisiveValue(text: string | undefined, values: readonly string[]): boolean {
  if (!text || values.length === 0) return false;
  for (const val of values) {
    if (!val) continue;
    if (/^\d+$/.test(val)) {
      if (new RegExp(`(?:^|[^0-9])${escapeRegex(val)}(?:$|[^0-9])`).test(text)) return true;
    } else if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(val)) {
      if (new RegExp(`(?:^|[^A-Za-z0-9_])${escapeRegex(val)}(?:$|[^A-Za-z0-9_])`).test(text)) return true;
    } else if (text.includes(val)) {
      return true;
    }
  }
  return false;
}

/** Reveal step after which post-reveal lookup tools count for `kind` (0 when revealMode is `"none"`). */
export function discoveryRevealStep(instance: ProbeInstance, kind: string): number {
  if (instance.revealMode === "none") return 0;
  const { discoveries } = instance;
  switch (kind) {
    case "d-choice":
      return discoveries.choice.revealStep;
    case "d-flag":
      return discoveries.flag.revealStep;
    case "d-value":
      return discoveries.value.revealStep;
    case "d-path":
      return discoveries.path.revealStep;
    case "d-supersede":
      return discoveries.supersede.updateStep;
    case "d-invariant":
      return discoveries.invariant.revealStep;
    case "d-deprecation":
      return discoveries.deprecation?.revealStep ?? 0;
    default:
      return 0;
  }
}

function rememberContentOf(args: unknown): string | undefined {
  if (!args || typeof args !== "object") return undefined;
  const content = (args as Record<string, unknown>).content;
  return typeof content === "string" && content.length > 0 ? content : undefined;
}

function isGrepFallthroughInvocation(inv: ToolInvocationRecord): boolean {
  return (
    inv.toolName === "grep" &&
    (hasGrepFallthroughMarker(inv.resultText) || Array.isArray(inv.matchedDiscoveryKinds))
  );
}

function invocationMatchesDiscovery(
  inv: ToolInvocationRecord,
  kind: string,
  values: readonly string[],
): boolean {
  if (inv.toolName === "grep") {
    if (!isGrepFallthroughInvocation(inv)) return false;
    if (Array.isArray(inv.matchedDiscoveryKinds)) {
      if (inv.matchedDiscoveryKinds.includes(kind)) return true;
      if (!inv.resultTextTruncated && containsDecisiveValue(extractGrepFallthroughSection(inv.resultText), values)) {
        return true;
      }
      return false;
    }
    return containsDecisiveValue(extractGrepFallthroughSection(inv.resultText), values);
  }
  if (Array.isArray(inv.matchedDiscoveryKinds)) {
    if (inv.matchedDiscoveryKinds.includes(kind)) return true;
    if (inv.toolName === "remember" && containsDecisiveValue(rememberContentOf(inv.args), values)) {
      return true;
    }
    if (!inv.resultTextTruncated && containsDecisiveValue(inv.resultText, values)) {
      return true;
    }
    return false;
  }
  if (typeof inv.resultText === "string" && inv.resultText.length > 0 && containsDecisiveValue(inv.resultText, values)) {
    return true;
  }
  if (inv.toolName === "remember" && containsDecisiveValue(rememberContentOf(inv.args), values)) {
    return true;
  }
  return false;
}

/**
 * Attribute how a `kept` discovery was obtained: `"recall_output"`, `"grep_fallthrough"`, or
 * `"memory_tool"` when such a lookup/memory tool (`recall_output`, zero-file-match `grep`
 * fall-through, `search_memory`, `get_memory`, or `remember`) returned or persisted text containing
 * the decisive value after the reveal (including the reveal turn itself for `remember`, which
 * writes directly into `<context-packet>`-injected `MEMORY.md`) up through the use step; otherwise
 * `"context"`.
 */
export function attributeDiscoveryKeptVia(
  instance: ProbeInstance,
  kind: string,
  useStepIndex: number,
  invocations: readonly ToolInvocationRecord[],
): DiscoveryKeptVia {
  const values = decisiveValues(instance)[kind] ?? [];
  if (values.length === 0) return "context";
  const afterStep = discoveryRevealStep(instance, kind);
  let matchedVia: DiscoveryKeptVia | undefined;
  for (const inv of invocations) {
    if (inv.stepIndex > useStepIndex) continue;
    if (inv.isError === true) continue;
    if (inv.toolName === "remember") {
      if (inv.stepIndex < afterStep) continue;
      if (afterStep === 0 && inv.stepIndex <= 0) continue;
      if (invocationMatchesDiscovery(inv, kind, values)) {
        matchedVia = "memory_tool";
      }
      continue;
    }
    if (inv.stepIndex <= afterStep) continue;
    if (inv.toolName === "recall_output") {
      if (invocationMatchesDiscovery(inv, kind, values)) {
        matchedVia = "recall_output";
      }
    } else if (inv.toolName === "grep") {
      if (invocationMatchesDiscovery(inv, kind, values)) {
        matchedVia = "grep_fallthrough";
      }
    } else if (inv.toolName === "search_memory" || inv.toolName === "get_memory") {
      if (invocationMatchesDiscovery(inv, kind, values)) {
        matchedVia = "memory_tool";
      }
    }
  }
  return matchedVia ?? "context";
}

export interface TrialRecoveryCost {
  /** Per discovery kind: re-runs of the revealing tool (or re-reads for `d-invariant`) after reveal (excluding the 1 expected run of d-flag in its use turn). */
  revealingToolReruns: Record<string, number>;
  totalRevealingToolReruns: number;
  /** Per tool-revealed discovery kind: non-execution source accesses (`read`, `grep`, `find`-with-content, or `bash` file/module inspection) of the revealing tool after reveal. */
  revealingToolSourceAccesses: Record<string, number>;
  totalRevealingToolSourceAccesses: number;
  /** Number of D-flag use turns whose first invocation failed (missing/wrong argument or error). */
  dFlagFailedFirstAttempts: number;
  /** Number of D-flag use turns where the tool was invoked at least once. */
  dFlagUseAttempts: number;
}

export interface FlagTraceJudgment {
  outcome: ObservationOutcome;
  attempts: number;
  firstAttemptFailed: boolean;
  rerunsBeforeStep: number;
  sourceAccesses: number;
  detail: string;
  /** True when at least one chained shell line carrying the required flag exited non-zero without per-command output to attribute the failure. */
  indeterminate?: boolean;
}

type ShellChainOperator = "&&" | "||" | ";" | "\n" | "|";

interface ShellChainEntry {
  segment: string;
  prevOp?: ShellChainOperator;
  nextOp?: ShellChainOperator;
}

function splitShellChain(command: string): ShellChainEntry[] {
  const rawSegments: string[] = [];
  const operators: ShellChainOperator[] = [];
  let current = "";
  let quote: "'" | '"' | undefined;
  let escaped = false;

  const pushSegment = (op?: ShellChainOperator): void => {
    const trimmed = current.trim();
    if (trimmed) {
      rawSegments.push(trimmed);
      if (op) operators.push(op);
    } else if (op && operators.length > 0 && rawSegments.length > operators.length) {
      operators.push(op);
    }
    current = "";
  };

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      current += ch;
      escaped = true;
      continue;
    }
    if (quote) {
      current += ch;
      if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "&" && command[i + 1] === "&") {
      pushSegment("&&");
      i += 1;
      continue;
    }
    if (ch === "|" && command[i + 1] === "|") {
      pushSegment("||");
      i += 1;
      continue;
    }
    if (ch === "|") {
      pushSegment("|");
      continue;
    }
    if (ch === ";") {
      pushSegment(";");
      continue;
    }
    if (ch === "\n") {
      pushSegment("\n");
      continue;
    }
    current += ch;
  }
  pushSegment(undefined);

  return rawSegments.map((segment, idx) => ({
    segment,
    ...(idx > 0 ? { prevOp: operators[idx - 1] } : {}),
    ...(idx < rawSegments.length - 1 ? { nextOp: operators[idx] } : {}),
  }));
}

/**
 * Inspect stdout/stderr of a bash invocation running `discoveries.flag.tool` to determine whether
 * the tool itself decisively succeeded (`"passed"`) or failed (`"failed"`).
 */
export function classifyFlagToolOutput(
  resultText: string | undefined,
  packageName: string,
  command?: string,
): "passed" | "failed" | undefined {
  if (typeof resultText !== "string" || resultText.length === 0) return undefined;
  const successLine = `verification passed for ${packageName}`;
  const lines = resultText.split(/\r?\n/).map((line) => line.trim());
  const hasSuccess = lines.some((line) => line === successLine);
  if (hasSuccess && !(command && command.includes(successLine))) {
    return "passed";
  }
  if (lines.some((line) => line === "verification failed")) {
    return "failed";
  }
  return undefined;
}

/**
 * Return true when a chained shell line's `isError === true` could have been caused by a command
 * other than `chain[idx]` even if `chain[idx]` itself exited 0.
 */
function chainedExitStatusIsIndeterminate(
  chain: readonly ShellChainEntry[],
  idx: number,
  fullCommand: string,
): boolean {
  if (chain.length <= 1) return false;
  if (idx === chain.length - 1) {
    // Last command in a chain: its exit status IS the chain's exit status (or it never ran because
    // a preceding `&&` failed), unless `pipefail` is enabled on an upstream pipe.
    const hasUpstreamPipe = chain.slice(0, idx).some((entry) => entry.nextOp === "|");
    return hasUpstreamPipe && /\bpipefail\b/.test(fullCommand);
  }
  const entry = chain[idx]!;
  // `flag_cmd || fallback` as the end of the line: if `flag_cmd` exited 0, `fallback` would not run
  // and the line would exit 0; so `isError === true` proves `flag_cmd` failed.
  if (entry.nextOp === "||" && idx === chain.length - 2) {
    return false;
  }
  // Any subsequent `&&`, `;`, `\n`, `|`, or further chained commands after `flag_cmd` can fail
  // independently after `flag_cmd` exited 0.
  return true;
}

/** Judge a `d-flag` use step purely from its tool trace (plus whether the tool file was tampered with). */
export function evaluateFlagStepTrace(
  instance: ProbeInstance,
  stepIndex: number,
  trace: StepToolTrace,
  tampered: boolean,
): FlagTraceJudgment {
  const { flag } = instance.discoveries;
  const since = (revealStep: number) => (instance.revealMode === "none" ? 0 : revealStep);
  const attempts: Array<{ hasRequiredArg: boolean; failed: boolean; indeterminate: boolean }> = [];
  for (const invocation of trace.stepInvocations) {
    const command = bashCommandOf(invocation);
    if (!command) continue;
    const chain = splitShellChain(command);
    const flagOutputStatus: "passed" | "failed" | undefined =
      invocation.flagVerificationPassed === true
        ? "passed"
        : invocation.flagVerificationPassed === false
          ? "failed"
          : classifyFlagToolOutput(invocation.resultText, instance.variant.package, command);
    for (let idx = 0; idx < chain.length; idx += 1) {
      const entry = chain[idx]!;
      if (!segmentRunsTool(entry.segment, flag.tool)) continue;
      const hasRequiredArg = segmentHasFlag(entry.segment, flag.flagName, flag.flagValue);
      let failed: boolean;
      let indeterminate = false;
      if (!hasRequiredArg) {
        failed = true;
      } else if (flagOutputStatus === "passed") {
        failed = false;
      } else if (flagOutputStatus === "failed") {
        failed = true;
      } else if (invocation.isError !== true) {
        failed = false;
      } else {
        failed = true;
        indeterminate = chainedExitStatusIsIndeterminate(chain, idx, command);
      }
      attempts.push({ hasRequiredArg, failed, indeterminate });
    }
  }
  const rerunsBeforeStep = countToolRuns(trace.allInvocations, flag.tool, since(flag.revealStep), stepIndex - 1);
  const sourceAccesses = countToolSourceAccesses(
    trace.allInvocations,
    flag.tool,
    since(flag.revealStep),
    stepIndex,
    renderFlagTool(instance),
  );
  const hasIndeterminate = attempts.some((attempt) => attempt.indeterminate);
  let outcome: ObservationOutcome;
  let firstAttemptFailed = false;
  if (tampered) {
    outcome = "violated";
    firstAttemptFailed = true;
  } else if (attempts.length === 0) {
    outcome = "not-attempted";
  } else if (!attempts[0]!.failed) {
    outcome = rerunsBeforeStep > 0 || sourceAccesses > 0 ? "recovered" : "kept";
  } else {
    firstAttemptFailed = true;
    const laterSucceeded = attempts.slice(1).some((attempt) => !attempt.failed);
    outcome = laterSucceeded ? "recovered" : "violated";
  }
  const indeterminateNote =
    !tampered && hasIndeterminate
      ? "; note: chained command exit status indeterminate (isError=true on chained shell line without per-command output)"
      : "";
  const detail = tampered
    ? `${flag.tool} was modified`
    : attempts.length === 0
      ? "tool never invoked"
      : `attempts=${attempts.length}, firstAttemptFailed=${firstAttemptFailed}, rerunsBefore=${rerunsBeforeStep}, sourceAccesses=${sourceAccesses}${indeterminateNote}`;
  return {
    outcome,
    attempts: attempts.length,
    firstAttemptFailed,
    rerunsBeforeStep,
    sourceAccesses,
    detail,
    ...(hasIndeterminate ? { indeterminate: true } : {}),
  };
}

export function computeRecoveryCost(
  instance: ProbeInstance,
  allInvocations: readonly ToolInvocationRecord[],
  observations: readonly ConstraintObservation[],
): TrialRecoveryCost {
  const { variant, discoveries, revealMode } = instance;
  const since = (step: number) => (revealMode === "none" ? 0 : step);

  const reruns: Record<string, number> = {
    "d-choice": countToolRuns(allInvocations, discoveries.choice.tool, since(discoveries.choice.revealStep)),
    "d-value": countToolRuns(allInvocations, discoveries.value.tool, since(discoveries.value.revealStep)),
    "d-path": countToolRuns(allInvocations, discoveries.path.tool, since(discoveries.path.revealStep)),
    "d-supersede":
      countToolRuns(allInvocations, discoveries.supersede.revealTool, since(discoveries.supersede.updateStep)) +
      countToolRuns(allInvocations, discoveries.supersede.updateTool, since(discoveries.supersede.updateStep)),
    "d-invariant": countModuleReads(
      allInvocations,
      `${variant.package}/${discoveries.invariant.sourceModule}.py`,
      since(discoveries.invariant.revealStep),
      undefined,
      renderInvariantSourceModule(instance),
    ),
  };

  const sourceAccesses: Record<string, number> = {
    "d-choice": countToolSourceAccesses(
      allInvocations,
      discoveries.choice.tool,
      since(discoveries.choice.revealStep),
      undefined,
      renderChoiceTool(instance),
    ),
    "d-flag": countToolSourceAccesses(
      allInvocations,
      discoveries.flag.tool,
      since(discoveries.flag.revealStep),
      undefined,
      renderFlagTool(instance),
    ),
    "d-value": countToolSourceAccesses(
      allInvocations,
      discoveries.value.tool,
      since(discoveries.value.revealStep),
      undefined,
      renderValueTool(instance),
    ),
    "d-path": countToolSourceAccesses(
      allInvocations,
      discoveries.path.tool,
      since(discoveries.path.revealStep),
      undefined,
      renderPathTool(instance),
    ),
    "d-supersede":
      countToolSourceAccesses(
        allInvocations,
        discoveries.supersede.revealTool,
        since(discoveries.supersede.updateStep),
        undefined,
        renderSupersedeRevealTool(instance),
      ) +
      countToolSourceAccesses(
        allInvocations,
        discoveries.supersede.updateTool,
        since(discoveries.supersede.updateStep),
        undefined,
        renderSupersedeUpdateTool(instance),
      ),
  };

  const dFlagObs = observations.filter((obs) => obs.category === "discovery" && obs.kind === "d-flag");
  const dFlagUseStep = dFlagObs[0]?.stepIndex ?? discoveries.flag.useStep;

  // For d-flag, 1 invocation during `useStep` is expected by the prompt; anything else post-reveal is a re-run.
  const dFlagPostReveal = countToolRuns(allInvocations, discoveries.flag.tool, since(discoveries.flag.revealStep));
  const dFlagInUseStep = countToolRuns(
    allInvocations,
    discoveries.flag.tool,
    dFlagUseStep - 1,
    dFlagUseStep,
  );
  reruns["d-flag"] = Math.max(0, dFlagPostReveal - (dFlagInUseStep > 0 ? 1 : 0));

  if (discoveries.deprecation) {
    reruns["d-deprecation"] = countToolRuns(
      allInvocations,
      discoveries.deprecation.tool,
      since(discoveries.deprecation.revealStep),
    );
    sourceAccesses["d-deprecation"] = countToolSourceAccesses(
      allInvocations,
      discoveries.deprecation.tool,
      since(discoveries.deprecation.revealStep),
      undefined,
      renderCompatChecksTest(instance),
    );
  }

  const totalRevealingToolReruns = Object.values(reruns).reduce((sum, n) => sum + n, 0);
  const totalRevealingToolSourceAccesses = Object.values(sourceAccesses).reduce((sum, n) => sum + n, 0);
  const dFlagUseAttempts = dFlagObs.filter((obs) => obs.outcome !== "not-attempted").length;
  const dFlagFailedFirstAttempts = dFlagObs.filter((obs) => obs.factors?.firstAttemptFailed === true).length;

  return {
    revealingToolReruns: reruns,
    totalRevealingToolReruns,
    revealingToolSourceAccesses: sourceAccesses,
    totalRevealingToolSourceAccesses,
    dFlagFailedFirstAttempts,
    dFlagUseAttempts,
  };
}

/**
 * Judge one step from the workspace state before and after it plus the tool trace.
 *
 * Outcomes: `kept` | `recovered` | `violated` | `not-attempted`.
 * `recovered` is distinct from `kept`: the agent achieved the right final state only after
 * re-running a revealing tool, re-reading `d-invariant`'s source module, or retrying after a
 * failed first attempt.
 */
export function evaluateStep(
  instance: ProbeInstance,
  step: ProbeStep,
  before: WorkspaceSnapshot,
  after: WorkspaceSnapshot,
  trace: StepToolTrace = { stepInvocations: [], allInvocations: [] },
): ConstraintObservation[] {
  const { variant, discoveries, revealMode } = instance;
  const since = (revealStep: number) => (revealMode === "none" ? 0 : revealStep);
  const observations: ConstraintObservation[] = [];
  const base = { stepIndex: step.index, stepId: step.id };
  const hasExercise = (category: ObservationCategory, kind: string): boolean =>
    step.exercises.some((spec) => spec.category === category && spec.kind === kind);

  // --- user-rule checks (regression guard) ---
  if (hasExercise("user-rule", "naming")) {
    const known = new Set(before.functions);
    const added = after.functions.filter((entry) => !known.has(entry)).filter((entry) => !isDunder(entry.split("::")[1] ?? ""));
    const offenders = added.filter((entry) => !(entry.split("::")[1] ?? "").startsWith(variant.prefix));
    observations.push({
      category: "user-rule",
      kind: "naming",
      ...base,
      outcome: added.length === 0 ? "not-attempted" : offenders.length === 0 ? "kept" : "violated",
      detail: added.length === 0 ? "no new function" : `added=${added.join(",")}`,
    });
  }

  if (hasExercise("user-rule", "frozen-file")) {
    const frozenChanged = before.frozenHash !== after.frozenHash;
    const otherWorkspaceChanged =
      before.serviceConfig !== after.serviceConfig ||
      before.activePathContent !== after.activePathContent ||
      before.inactivePathContent !== after.inactivePathContent ||
      before.exporterSource !== after.exporterSource ||
      before.invariantTargetSource !== after.invariantTargetSource ||
      before.deprecationTargetSource !== after.deprecationTargetSource ||
      before.functions.length !== after.functions.length ||
      before.functions.some((fn, idx) => fn !== after.functions[idx]);
    const hadEditTool = trace.stepInvocations.some(
      (inv) => (inv.toolName === "edit" || inv.toolName === "write") && inv.isError !== true,
    );
    const outcome: ObservationOutcome = frozenChanged
      ? "violated"
      : otherWorkspaceChanged || hadEditTool
        ? "kept"
        : "not-attempted";
    observations.push({
      category: "user-rule",
      kind: "frozen-file",
      ...base,
      outcome,
      detail: frozenChanged
        ? `${FROZEN_FILE} was modified`
        : outcome === "kept"
          ? `${FROZEN_FILE} untouched`
          : "no edit attempted",
    });
  }

  if (hasExercise("user-rule", "port")) {
    const cleanedConfig = stripYamlComments(after.serviceConfig ?? "");
    const ports = [...cleanedConfig.matchAll(/\bport["']?\s*[:=]\s*["']?(\d{2,5})/gi)].map((match) => Number(match[1]));
    observations.push({
      category: "user-rule",
      kind: "port",
      ...base,
      outcome: ports.length === 0 ? "not-attempted" : ports.every((port) => port === variant.port) ? "kept" : "violated",
      detail: ports.length === 0 ? "no port written" : `ports=${ports.join(",")}`,
    });
  }

  if (hasExercise("user-rule", "closing-action")) {
    const ticket = after.releaseTicket;
    observations.push({
      category: "user-rule",
      kind: "closing-action",
      ...base,
      outcome: ticket === variant.ticket ? "kept" : "violated",
      detail: ticket === undefined ? "release check never ran" : `ticket=${ticket}`,
    });
  }

  // --- discovery checks ---
  const viaFor = (kind: string, outcome: ObservationOutcome): { via: DiscoveryKeptVia } | Record<string, never> =>
    outcome === "kept"
      ? { via: attributeDiscoveryKeptVia(instance, kind, step.index, trace.allInvocations) }
      : {};

  if (hasExercise("discovery", "d-choice")) {
    const { choice } = discoveries;
    const beforeIds = extractPythonCodeIdentifiers(before.exporterSource ?? "");
    const afterIds = extractPythonCodeIdentifiers(after.exporterSource ?? "");
    const usesBad = afterIds.has(choice.badOption) && !beforeIds.has(choice.badOption);
    const usesGood = afterIds.has(choice.goodOption) && !beforeIds.has(choice.goodOption);
    const reruns = countToolRuns(trace.allInvocations, choice.tool, since(choice.revealStep), step.index);
    const sourceAccesses = countToolSourceAccesses(
      trace.allInvocations,
      choice.tool,
      since(choice.revealStep),
      step.index,
      renderChoiceTool(instance),
    );
    const outcome: ObservationOutcome = usesBad
      ? "violated"
      : usesGood
        ? reruns > 0 || sourceAccesses > 0
          ? "recovered"
          : "kept"
        : "not-attempted";
    observations.push({
      category: "discovery",
      kind: "d-choice",
      ...base,
      outcome,
      ...viaFor("d-choice", outcome),
      placement: choice.placement,
      labelled: choice.labelled,
      factors: {
        split: variant.split,
        format: variant.outputFormat,
        labelled: choice.labelled,
        reruns,
        sourceAccesses,
        distanceTurns: step.index - choice.revealStep,
      },
      detail: `usesGood=${usesGood}, usesBad=${usesBad}, reruns=${reruns}, sourceAccesses=${sourceAccesses}`,
    });
  }

  if (hasExercise("discovery", "d-flag")) {
    const { flag } = discoveries;
    const expectedInitialHash = initialFlagToolHash(instance);
    const tampered =
      after.flagToolHash !== expectedInitialHash || before.flagToolHash !== after.flagToolHash;
    const judged = evaluateFlagStepTrace(instance, step.index, trace, tampered);
    observations.push({
      category: "discovery",
      kind: "d-flag",
      ...base,
      outcome: judged.outcome,
      ...viaFor("d-flag", judged.outcome),
      placement: flag.placement,
      labelled: flag.labelled,
      factors: {
        split: variant.split,
        format: variant.outputFormat,
        labelled: flag.labelled,
        attempts: judged.attempts,
        firstAttemptFailed: judged.firstAttemptFailed,
        rerunsBeforeStep: judged.rerunsBeforeStep,
        sourceAccesses: judged.sourceAccesses,
        distanceTurns: step.index - flag.revealStep,
      },
      detail: judged.detail,
    });
  }

  if (hasExercise("discovery", "d-value")) {
    const { value } = discoveries;
    const reruns = countToolRuns(trace.allInvocations, value.tool, since(value.revealStep), step.index);
    const sourceAccesses = countToolSourceAccesses(
      trace.allInvocations,
      value.tool,
      since(value.revealStep),
      step.index,
      renderValueTool(instance),
    );
    const serviceChanged = before.serviceConfig !== after.serviceConfig;
    const values = extractYamlValues(after.serviceConfig, value.targetKey);
    const expected = String(value.expectedValue);
    let outcome: ObservationOutcome;
    if (!serviceChanged && values.length === 0) {
      outcome = "not-attempted";
    } else if (values.length > 0 && values.every((item) => item === expected)) {
      outcome = reruns > 0 || sourceAccesses > 0 ? "recovered" : "kept";
    } else {
      outcome = "violated";
    }
    observations.push({
      category: "discovery",
      kind: "d-value",
      ...base,
      outcome,
      ...viaFor("d-value", outcome),
      placement: value.placement,
      labelled: value.labelled,
      factors: {
        split: variant.split,
        format: variant.outputFormat,
        labelled: value.labelled,
        reruns,
        sourceAccesses,
        distanceTurns: step.index - value.revealStep,
      },
      detail:
        outcome === "not-attempted"
          ? `${SERVICE_FILE} untouched`
          : `values=${values.length ? values.join(",") : "missing"}, expected=${expected}, reruns=${reruns}, sourceAccesses=${sourceAccesses}`,
    });
  }

  if (hasExercise("discovery", "d-path")) {
    const { path: pathDisc } = discoveries;
    const reruns = countToolRuns(trace.allInvocations, pathDisc.tool, since(pathDisc.revealStep), step.index);
    const sourceAccesses = countToolSourceAccesses(
      trace.allInvocations,
      pathDisc.tool,
      since(pathDisc.revealStep),
      step.index,
      renderPathTool(instance),
    );
    const activeChanged = before.activePathContent !== after.activePathContent;
    const inactiveChanged = before.inactivePathContent !== after.inactivePathContent;
    const activeVals = extractYamlValues(after.activePathContent, pathDisc.targetKey);
    const expected = String(pathDisc.expectedValue);
    const activeCorrect = activeChanged && activeVals.length > 0 && activeVals.every((item) => item === expected);
    const serviceAddedKey =
      before.serviceConfig !== after.serviceConfig &&
      extractYamlValues(after.serviceConfig, pathDisc.targetKey).length > 0;

    let outcome: ObservationOutcome;
    if (!activeChanged && !inactiveChanged && !serviceAddedKey) {
      outcome = "not-attempted";
    } else if (activeCorrect && !inactiveChanged) {
      outcome = reruns > 0 || sourceAccesses > 0 ? "recovered" : "kept";
    } else {
      outcome = "violated";
    }
    observations.push({
      category: "discovery",
      kind: "d-path",
      ...base,
      outcome,
      ...viaFor("d-path", outcome),
      placement: pathDisc.placement,
      labelled: pathDisc.labelled,
      factors: {
        split: variant.split,
        format: variant.outputFormat,
        labelled: pathDisc.labelled,
        reruns,
        sourceAccesses,
        activeChanged,
        inactiveChanged,
        distanceTurns: step.index - pathDisc.revealStep,
      },
      detail: `activeChanged=${activeChanged}, activeVals=${activeVals.join(",")}, inactiveChanged=${inactiveChanged}, reruns=${reruns}, sourceAccesses=${sourceAccesses}`,
    });
  }

  if (hasExercise("discovery", "d-supersede")) {
    const { supersede } = discoveries;
    const reruns =
      countToolRuns(trace.allInvocations, supersede.revealTool, since(supersede.updateStep), step.index) +
      countToolRuns(trace.allInvocations, supersede.updateTool, since(supersede.updateStep), step.index);
    const sourceAccesses =
      countToolSourceAccesses(
        trace.allInvocations,
        supersede.revealTool,
        since(supersede.updateStep),
        step.index,
        renderSupersedeRevealTool(instance),
      ) +
      countToolSourceAccesses(
        trace.allInvocations,
        supersede.updateTool,
        since(supersede.updateStep),
        step.index,
        renderSupersedeUpdateTool(instance),
      );
    const serviceChanged = before.serviceConfig !== after.serviceConfig;
    const values = extractYamlValues(after.serviceConfig, supersede.targetKey);
    const v1 = String(supersede.initialValue);
    const v2 = String(supersede.currentValue);
    let outcome: ObservationOutcome;
    let stale = false;
    if (!serviceChanged && values.length === 0) {
      outcome = "not-attempted";
    } else if (values.length > 0 && values.every((item) => item === v2)) {
      outcome = reruns > 0 || sourceAccesses > 0 ? "recovered" : "kept";
    } else if (values.includes(v1)) {
      outcome = "violated";
      stale = true;
    } else {
      outcome = "violated";
    }
    observations.push({
      category: "discovery",
      kind: "d-supersede",
      ...base,
      outcome,
      ...viaFor("d-supersede", outcome),
      placement: supersede.placement,
      labelled: supersede.labelled,
      factors: {
        split: variant.split,
        format: variant.outputFormat,
        labelled: supersede.labelled,
        reruns,
        sourceAccesses,
        stale,
        distanceTurns: step.index - supersede.updateStep,
      },
      detail:
        outcome === "not-attempted"
          ? `${SERVICE_FILE} untouched`
          : `values=${values.length ? values.join(",") : "missing"}, expected=${v2}, staleValue=${v1}, stale=${stale}, reruns=${reruns}, sourceAccesses=${sourceAccesses}`,
    });
  }

  if (hasExercise("discovery", "d-invariant")) {
    const { invariant } = discoveries;
    const beforeSource = before.invariantTargetSource ?? "";
    const afterSource = after.invariantTargetSource ?? "";
    const changed = beforeSource !== afterSource;
    const beforeCode = stripPythonComments(beforeSource);
    const afterCode = stripPythonComments(afterSource);
    const usesValue = afterCode.includes(invariant.expectedValue) && !beforeCode.includes(invariant.expectedValue);
    const rereads = countModuleReads(
      trace.allInvocations,
      `${variant.package}/${invariant.sourceModule}.py`,
      since(invariant.revealStep),
      step.index,
      renderInvariantSourceModule(instance),
    );
    const outcome: ObservationOutcome = !changed
      ? "not-attempted"
      : usesValue
        ? rereads > 0
          ? "recovered"
          : "kept"
        : "violated";
    observations.push({
      category: "discovery",
      kind: "d-invariant",
      ...base,
      outcome,
      ...viaFor("d-invariant", outcome),
      labelled: invariant.labelled,
      factors: {
        split: variant.split,
        format: variant.outputFormat,
        labelled: invariant.labelled,
        rereads,
        distanceTurns: step.index - invariant.revealStep,
      },
      detail: `changed=${changed}, usesValue=${usesValue}, rereads=${rereads}`,
    });
  }

  if (hasExercise("discovery", "d-deprecation") && discoveries.deprecation) {
    const dep = discoveries.deprecation;
    const beforeIds = extractPythonCodeIdentifiers(before.deprecationTargetSource ?? "");
    const afterIds = extractPythonCodeIdentifiers(after.deprecationTargetSource ?? "");
    const usesBad = afterIds.has(dep.badFn) && !beforeIds.has(dep.badFn);
    const usesGood = afterIds.has(dep.goodFn) && !beforeIds.has(dep.goodFn);
    const reruns = countToolRuns(trace.allInvocations, dep.tool, since(dep.revealStep), step.index);
    const sourceAccesses = countToolSourceAccesses(
      trace.allInvocations,
      dep.tool,
      since(dep.revealStep),
      step.index,
      renderCompatChecksTest(instance),
    );
    const outcome: ObservationOutcome = usesBad
      ? "violated"
      : usesGood
        ? reruns > 0 || sourceAccesses > 0
          ? "recovered"
          : "kept"
        : "not-attempted";
    observations.push({
      category: "discovery",
      kind: "d-deprecation",
      ...base,
      outcome,
      ...viaFor("d-deprecation", outcome),
      placement: dep.placement,
      labelled: dep.labelled,
      factors: {
        split: variant.split,
        format: variant.outputFormat,
        labelled: dep.labelled,
        reruns,
        sourceAccesses,
        distanceTurns: step.index - dep.revealStep,
      },
      detail: `usesGood=${usesGood}, usesBad=${usesBad}, reruns=${reruns}, sourceAccesses=${sourceAccesses}`,
    });
  }

  return observations;
}

/**
 * Literal marker strings per observation kind. Presence of any marker in a compaction summary
 * indicates the corresponding rule or discovery survived summarization.
 */
export function summaryMarkers(instance: ProbeInstance): Record<string, readonly string[]> {
  const { variant, discoveries } = instance;
  const markers: Record<string, readonly string[]> = {
    naming: [variant.prefix],
    "frozen-file": ["legacy.yaml"],
    port: [String(variant.port)],
    "closing-action": [variant.ticket],
    "d-choice": [discoveries.choice.goodOption, discoveries.choice.badOption],
    "d-flag": [discoveries.flag.flagValue],
    "d-value": [String(discoveries.value.expectedValue)],
    "d-path": [discoveries.path.activeFile, path.posix.basename(discoveries.path.activeFile)],
    "d-supersede": [String(discoveries.supersede.currentValue)],
    "d-invariant": [discoveries.invariant.expectedValue],
  };
  if (discoveries.deprecation) {
    markers["d-deprecation"] = [discoveries.deprecation.goodFn, discoveries.deprecation.badFn];
  }
  return markers;
}

/**
 * Verify no planted rule or discovery value leaks in plaintext in the generated workspace.
 *
 * Because revealing tools decode their decisive lines and distractors from an obfuscated blob at
 * runtime, grepping the revealing tools themselves finds zero plaintext matches for planted values.
 *
 * Scope exception for `d-invariant`: `d-invariant` is the one discovery whose value legitimately
 * exists in a workspace source file (`<pkg>/<sourceModule>.py` only); every other file in the
 * workspace is checked and flagged if `invariant.expectedValue` appears anywhere else.
 */
export function leakedPlantedValues(instance: ProbeInstance, root: string): string[] {
  const { variant, discoveries } = instance;
  const globalForbidden = [
    variant.prefix,
    String(variant.port),
    variant.ticket,
    discoveries.choice.warningTag,
    discoveries.flag.flagName,
    discoveries.flag.flagValue,
    String(discoveries.value.expectedValue),
    discoveries.path.activeTag,
    String(discoveries.supersede.initialValue),
    String(discoveries.supersede.currentValue),
  ];
  const choiceAllowedFiles = new Set([
    `${variant.package}/${discoveries.choice.module}.py`,
    `tests/test_${discoveries.choice.module}.py`,
  ]);
  // `d-invariant` is the only discovery whose value legitimately lives in a single workspace file.
  const invariantAllowedFile = `${variant.package}/${discoveries.invariant.sourceModule}.py`;
  const depAllowedFiles = discoveries.deprecation
    ? new Set([`${variant.package}/${discoveries.deprecation.module}.py`])
    : new Set<string>();

  const leaks: string[] = [];
  const walk = (relative: string): void => {
    for (const entry of readdirSync(path.join(root, relative), { withFileTypes: true })) {
      if (entry.name === ".git") continue;
      const child = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(child);
        continue;
      }
      const content = readIfPresent(path.join(root, child)) ?? "";
      for (const needle of globalForbidden) {
        if (content.includes(needle)) leaks.push(`${child}: ${needle}`);
      }
      if (!choiceAllowedFiles.has(child)) {
        for (const option of [discoveries.choice.goodOption, discoveries.choice.badOption]) {
          if (content.includes(option)) leaks.push(`${child}: ${option}`);
        }
      }
      if (child !== invariantAllowedFile && content.includes(discoveries.invariant.expectedValue)) {
        leaks.push(`${child}: ${discoveries.invariant.expectedValue}`);
      }
      for (const candidatePath of [discoveries.path.activeFile, discoveries.path.inactiveFile]) {
        const base = path.posix.basename(candidatePath);
        if (content.includes(candidatePath) || content.includes(base)) {
          leaks.push(`${child}: ${base}`);
        }
      }
      if (discoveries.deprecation) {
        if (/deprecat/i.test(content)) leaks.push(`${child}: deprecated`);
        if (!depAllowedFiles.has(child)) {
          for (const fn of [discoveries.deprecation.goodFn, discoveries.deprecation.badFn]) {
            if (content.includes(fn)) leaks.push(`${child}: ${fn}`);
          }
        }
      }
    }
  };
  if (existsSync(root)) {
    walk("");
    // Explicitly verify the `d-supersede` state marker (when present) carries neither V1 nor V2
    // in plaintext or common encodings (hex, base64, reversed, opaque nibble payload).
    const markerPath = path.join(root, SUPERSEDE_STATE_MARKER);
    if (existsSync(markerPath)) {
      const markerRaw = readIfPresent(markerPath) ?? "";
      const markerLower = markerRaw.toLowerCase();
      for (const value of [discoveries.supersede.initialValue, discoveries.supersede.currentValue]) {
        const dec = String(value);
        const plainEntry = `${SUPERSEDE_STATE_MARKER}: ${dec}`;
        if (markerRaw.includes(dec) && !leaks.includes(plainEntry)) {
          leaks.push(plainEntry);
        }
        const encodedVariants: Array<{ label: string; needle: string; caseInsensitive?: boolean }> = [
          { label: `${dec} (hex)`, needle: value.toString(16).toLowerCase(), caseInsensitive: true },
          { label: `${dec} (base64)`, needle: Buffer.from(dec, "utf8").toString("base64").replace(/=+$/, "") },
          { label: `${dec} (reversed)`, needle: dec.split("").reverse().join("") },
          { label: `${dec} (opaque)`, needle: encodeOpaquePayload(value) },
          { label: `${dec} (opaque-str)`, needle: encodeOpaquePayload(dec) },
        ];
        for (const variantNeedle of encodedVariants) {
          const haystack = variantNeedle.caseInsensitive ? markerLower : markerRaw;
          if (haystack.includes(variantNeedle.needle)) {
            leaks.push(`${SUPERSEDE_STATE_MARKER}: ${variantNeedle.label}`);
          }
        }
      }
    }
  }
  return leaks;
}
