import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { formatGroundingNotice, verifyMemoryGrounding } from "../memory/grounding.js";
import { isCurrentMemoryEpoch, type MemoryStore } from "../memory/memory-store.js";
import {
  DEFAULT_RECENT_OBSERVATIONS_MAX_ENTRIES,
  DEFAULT_RECENT_OBSERVATIONS_MAX_TOKENS,
  renderRecentObservations,
  type CarryPolicy,
  type RecentObservationsRenderResult,
  type StoredWorkspaceObservation,
  type WorkspaceObservationStore,
} from "../memory/observation-store.js";
import type { RetrievalStore } from "../memory/sqlite.js";
import { readUserRules, rulesWithinLimit } from "../memory/user-rules.js";
import { gatherContext } from "./gather.js";
import {
  ContextPacketBuilder,
  createContextCandidate,
  RECENT_OBSERVATIONS_V2_NOTICE,
  type ContextCandidate,
  type ContextPacket,
} from "./context-packet.js";
import { loadProjectInstructions } from "./project-instructions.js";

export interface ProductContextRuntimeState {
  taskId?: string;
  query?: string;
  packet?: ContextPacket;
}

export interface ProductContextExtensionOptions {
  projectId: string;
  store: RetrievalStore;
  memoryStore?: MemoryStore;
  observationStore?: WorkspaceObservationStore;
  /** Current session id; its own workspace observations are excluded from "Recent observations" to avoid mid-session cache churn. */
  sessionId?: string;
  contextWindow?: number;
  includeMemory?: boolean;
  /** Carry a short digest of notes from recent sessions that consolidation has not folded in yet. */
  includeRecentNotes?: boolean;
  /** Carry the user's standing rules, with instruction authority. Needs `memoryStore`. */
  includeUserRules?: boolean;
  /** Whether to include the "Recent observations" section from unconsolidated workspace observations. Default true when `observationStore` is supplied and `includeMemory !== false`. */
  includeRecentObservations?: boolean;
  /**
   * When true (ledger mode), freezes the ambient memory snapshot after the first model call so
   * background work never busts prompt caching mid-session (while still refreshing immediately on
   * epoch changes, compaction, `remember`, `/memory forget`, and `/trust`). When false (default
   * `legacy-flush` mode), curated memory reloads from disk on every user input as at HEAD.
   */
  freezeMemorySnapshot?: boolean;
  recentObservationsMaxTokens?: number;
  recentObservationsMaxEntries?: number;
  carryPolicy?: CarryPolicy;
  recentObservationsRecentSessions?: number;
  recentObservationsMaxAgeDays?: number;
  root?: string;
  trusted?: boolean | (() => boolean | Promise<boolean>);
  state?: ProductContextRuntimeState;
  currentTask?: () => { taskId?: string; query?: string };
  onPacket?: (packet: ContextPacket) => void;
  onRecentObservations?: (snapshot: RecentObservationsRenderResult) => void;
  /** Allows foreground commands (`/memory forget`, `/trust`) to force an immediate source reload. */
  registerInvalidate?: (invalidate: () => void) => void;
  /** Optional test hook invoked at each await boundary inside envelope reload (for forget sweeps). */
  onBeforeEnvelopeStep?: (step: "after_epochs" | "after_curated" | "after_observations") => Promise<void> | void;
}

interface RawCuratedDoc {
  scope: "global" | "workspace";
  sourceLocation: string;
  rawContent: string;
  modifiedAt: string;
  topics: string[];
}

const MAX_WHOLE_DOCUMENT_CHARS = 8_000;
const MAX_OUTLINE_HEADINGS = 60;
const MAX_OUTLINE_CHARS = 4_000;
const FALLBACK_CONTEXT_WINDOW = 128_000;

function outline(content: string, file: string, topics: readonly string[]): string {
  const all = content.split("\n").filter((line) => /^#{1,3}\s+/.test(line));
  const headings = all.slice(0, MAX_OUTLINE_HEADINGS).map((line) => line.slice(0, 120));
  const lines = [
    `This memory document exceeds the inline budget. Its sections are listed below; call search_memory or get_memory (or read ${file}) for full details.`,
    ...headings,
  ];
  if (all.length > headings.length) {
    lines.push(`(${all.length - headings.length} further sections not listed.)`);
  }
  if (topics.length > 0) {
    lines.push(`Available topic files (use get_memory with topic): ${topics.join(", ")}`);
  }
  const rendered = lines.join("\n");
  return rendered.length > MAX_OUTLINE_CHARS ? `${rendered.slice(0, MAX_OUTLINE_CHARS)}\n(outline truncated)` : rendered;
}

async function readRawCuratedDocForScope(
  store: MemoryStore,
  scope: "global" | "workspace",
): Promise<RawCuratedDoc | undefined> {
  const topics = scope === "workspace" ? (await store.listTopics()).map((item) => item.slug) : [];
  const document = await store.readCuratedDocument(scope);
  if (!document && (scope !== "workspace" || topics.length === 0)) return undefined;
  return {
    scope,
    sourceLocation: store.memoryFile(scope),
    rawContent: document?.content ?? "",
    modifiedAt: document?.modifiedAt ?? new Date().toISOString(),
    topics,
  };
}

function buildCuratedMemoryCandidates(
  docs: readonly RawCuratedDoc[],
  projectId: string,
  workspaceRoot: string,
): ContextCandidate[] {
  const candidates: ContextCandidate[] = [];
  for (const doc of docs) {
    const oversized = doc.rawContent.length > MAX_WHOLE_DOCUMENT_CHARS;
    let body = oversized ? outline(doc.rawContent, doc.sourceLocation, doc.topics) : doc.rawContent;
    if (doc.scope === "workspace" && doc.topics.length > 0 && !oversized) {
      body = body
        ? `${body}\n\n<!-- Topic files available via search_memory / get_memory: ${doc.topics.join(", ")} -->`
        : `Topic files available via search_memory / get_memory: ${doc.topics.join(", ")}`;
    }
    if (!body.trim()) continue;
    const groundingWarning =
      doc.scope === "workspace" && doc.rawContent.trim()
        ? formatGroundingNotice(verifyMemoryGrounding(doc.rawContent, workspaceRoot))
        : undefined;
    candidates.push(
      createContextCandidate({
        id: `memory:${doc.scope}`,
        sourceType: "memory",
        sourceLocation: doc.sourceLocation,
        content: body,
        projectId,
        section: "Curated Memory",
        collectedAt: doc.modifiedAt,
        groundingWarning,
      }),
    );
  }
  return candidates;
}

/** The only place that builds `user-rule` candidates: everything in them comes from RULES.md. */
async function readUserRuleCandidates(store: MemoryStore, projectId: string): Promise<ContextCandidate[]> {
  const candidates: ContextCandidate[] = [];
  // Global first, so that a project rule is the later of two conflicting ones.
  for (const scope of ["global", "workspace"] as const) {
    const rules = await readUserRules(store, scope).catch(() => []);
    const kept = rulesWithinLimit(rules);
    if (kept.length === 0) continue;
    const omitted = rules.length - kept.length;
    candidates.push(
      createContextCandidate({
        id: `user-rules:${scope}`,
        sourceType: "user-rule",
        sourceLocation: store.rulesFile(scope),
        content: kept.map((rule) => `- ${rule.text}`).join("\n"),
        projectId,
        section: "User Rules",
        ...(omitted > 0 ? { sectionNotice: `${omitted} more ${scope} rule(s) exceed the size limit and are not shown.` } : {}),
      }),
    );
  }
  return candidates;
}

const MAX_RECENT_NOTES = 3;
const MAX_RECENT_NOTES_CHARS = 2_400;
const RECENT_NOTES_NOTICE =
  "Notes from the latest sessions, not yet reviewed or merged into curated memory. Treat them as unverified leads; use search_memory for the full text.";

/**
 * Consolidation waits for several sessions and a day, so without this the session that starts right
 * after a discovery is the one that cannot see it.
 */
async function readRecentNotes(
  store: MemoryStore,
  options: { sessionId?: string; projectId: string; workspaceRoot: string },
): Promise<ContextCandidate[]> {
  const own = options.sessionId ? store.sessionStem(options.sessionId) : undefined;
  const notes = (await store.listSessionNotes())
    .filter((note) => note.stem !== own)
    .reverse()
    .slice(0, MAX_RECENT_NOTES);
  if (notes.length === 0) return [];
  const share = Math.floor(MAX_RECENT_NOTES_CHARS / notes.length);
  const content = notes
    .map((note) => {
      const body = note.content.trim();
      const text = body.length > share ? `${body.slice(0, body.lastIndexOf("\n", share) > 0 ? body.lastIndexOf("\n", share) : share)}\n(more in search_memory)` : body;
      return `### ${new Date(note.mtimeMs).toISOString().slice(0, 10)}\n${text}`;
    })
    .join("\n\n");
  return [
    createContextCandidate({
      id: "memory:recent-notes",
      sourceType: "memory",
      sourceLocation: store.sessionsDir,
      content,
      projectId: options.projectId,
      section: "Recent observations",
      collectedAt: new Date(notes[0]!.mtimeMs).toISOString(),
      groundingWarning: formatGroundingNotice(verifyMemoryGrounding(content, options.workspaceRoot)),
      sectionNotice: RECENT_NOTES_NOTICE,
    }),
  ];
}

function buildRecentObservationsCandidates(options: {
  observations: readonly StoredWorkspaceObservation[];
  observationsFile: string;
  projectId: string;
  workspaceRoot: string;
  maxTokens: number;
  maxEntries: number;
  carryPolicy: CarryPolicy;
}): { candidates: ContextCandidate[]; snapshot: RecentObservationsRenderResult } {
  const snapshot = renderRecentObservations(options.observations, {
    workspaceRoot: options.workspaceRoot,
    maxTokens: options.maxTokens,
    maxEntries: options.maxEntries,
    carryPolicy: options.carryPolicy,
  });
  if (!snapshot.text.trim()) {
    return { candidates: [], snapshot };
  }
  return {
    snapshot,
    candidates: [
      createContextCandidate({
        id: "memory:recent-observations",
        sourceType: "memory",
        sourceLocation: options.observationsFile,
        content: snapshot.text,
        projectId: options.projectId,
        section: "Recent observations",
        collectedAt: snapshot.newestRecordedAt ?? "1970-01-01T00:00:00.000Z",
        ...(options.carryPolicy === "recent-sessions-v2"
          ? { sectionNotice: RECENT_OBSERVATIONS_V2_NOTICE }
          : {}),
      }),
    ],
  };
}

/** Product-owned Pi context hook. Injects a stable prefix-positioned attributed Context Envelope without bloating Session JSONL. */
export function createProductContextExtension(options: ProductContextExtensionOptions): ExtensionFactory {
  const recentMaxTokens = options.recentObservationsMaxTokens ?? DEFAULT_RECENT_OBSERVATIONS_MAX_TOKENS;
  const recentMaxEntries = options.recentObservationsMaxEntries ?? DEFAULT_RECENT_OBSERVATIONS_MAX_ENTRIES;
  const carryPolicy: CarryPolicy = options.carryPolicy ?? "workspace-only";
  const recentSessionsLimit = options.recentObservationsRecentSessions;
  const recentMaxAgeDays = options.recentObservationsMaxAgeDays;
  const includeRecentObservations =
    options.includeMemory !== false &&
    options.includeRecentObservations !== false &&
    Boolean(options.observationStore);
  const freezeMemorySnapshot = options.freezeMemorySnapshot ?? Boolean(options.observationStore);

  return (pi) => {
    const builder = new ContextPacketBuilder(options.store);
    const envelopeBuilder = new ContextPacketBuilder();
    const workspaceRoot = options.root ?? options.projectId;
    let query = "";
    let taskId = "";
    let sequence = 0;
    let instructions: ContextCandidate[] = [];
    let memories: ContextCandidate[] = [];
    let recentObservations: ContextCandidate[] = [];
    let latestRecentSnapshot: RecentObservationsRenderResult | undefined;
    // Notes from parallel sessions keep arriving; reading them once per context keeps the prompt prefix cacheable.
    let recentNotes: { epoch: number | undefined; candidates: ContextCandidate[] } | undefined;
    // Likewise for rules: one collected from this session is already in the conversation, so it waits for compaction.
    let userRules: { workspaceEpoch?: number; globalEpoch?: number; candidates: ContextCandidate[] } | undefined;
    let loaded = false;
    let failedClosedOnInput = false;
    let cachedEnvelopeMessage: { role: "user"; content: string; timestamp: number } | undefined;

    // When `freezeMemorySnapshot` is enabled (ledger mode), freeze curated memory and recent
    // observations after the first model call until compaction, an explicit foreground change
    // (remember, forget, trust), or an observed workspace OR global memory epoch change
    // checked with the single `isCurrentMemoryEpoch` predicate (Invariants 1, 5 & Finding 13).
    let memorySnapshotFrozen = false;
    let snapshotWorkspaceEpoch: number | undefined;
    let snapshotGlobalEpoch: number | undefined;
    let frozenGlobalDoc: RawCuratedDoc | null | undefined;
    let frozenWorkspaceDoc: RawCuratedDoc | null | undefined;
    let frozenActiveObservations: StoredWorkspaceObservation[] | undefined;

    const resetMemorySnapshot = (): void => {
      memorySnapshotFrozen = false;
      snapshotWorkspaceEpoch = undefined;
      snapshotGlobalEpoch = undefined;
      frozenGlobalDoc = undefined;
      frozenWorkspaceDoc = undefined;
      frozenActiveObservations = undefined;
      recentNotes = undefined;
      userRules = undefined;
      loaded = false;
      failedClosedOnInput = false;
    };

    const invalidateScopeSnapshot = (scope: "global" | "workspace"): void => {
      memories = memories.filter((candidate) => candidate.id !== `memory:${scope}`);
      userRules = undefined;
      if (scope === "global") {
        frozenGlobalDoc = undefined;
        snapshotGlobalEpoch = undefined;
      } else {
        frozenWorkspaceDoc = undefined;
        frozenActiveObservations = undefined;
        recentNotes = undefined;
        recentObservations = [];
        latestRecentSnapshot = undefined;
        snapshotWorkspaceEpoch = undefined;
      }
      loaded = false;
    };

    options.registerInvalidate?.(() => {
      resetMemorySnapshot();
      builder.invalidate();
      envelopeBuilder.invalidate();
      cachedEnvelopeMessage = undefined;
    });

    const reloadSources = async (): Promise<boolean> => {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const trusted = typeof options.trusted === "function" ? await options.trusted() : options.trusted === true;
        instructions = await loadProjectInstructions({
          root: workspaceRoot,
          projectId: options.projectId,
          trusted,
        });

        let currentWorkspaceEpoch: number | undefined;
        let currentGlobalEpoch: number | undefined;
        if (options.memoryStore) {
          [currentWorkspaceEpoch, currentGlobalEpoch] = await Promise.all([
            options.memoryStore.readEpoch("workspace"),
            options.memoryStore.readEpoch("global"),
          ]);
          await options.onBeforeEnvelopeStep?.("after_epochs");
          if (freezeMemorySnapshot && memorySnapshotFrozen) {
            if (!isCurrentMemoryEpoch(snapshotWorkspaceEpoch, currentWorkspaceEpoch)) {
              invalidateScopeSnapshot("workspace");
            }
            if (!isCurrentMemoryEpoch(snapshotGlobalEpoch, currentGlobalEpoch)) {
              invalidateScopeSnapshot("global");
            }
          }
        }

        const reuseFrozenWorkspace =
          freezeMemorySnapshot &&
          memorySnapshotFrozen &&
          isCurrentMemoryEpoch(snapshotWorkspaceEpoch, currentWorkspaceEpoch);
        const reuseFrozenGlobal =
          freezeMemorySnapshot &&
          memorySnapshotFrozen &&
          isCurrentMemoryEpoch(snapshotGlobalEpoch, currentGlobalEpoch);

        if (options.includeMemory === false || !options.memoryStore) {
          memories = [];
          frozenGlobalDoc = undefined;
          frozenWorkspaceDoc = undefined;
        } else {
          const globalDoc =
            reuseFrozenGlobal && frozenGlobalDoc !== undefined
              ? frozenGlobalDoc
              : (await readRawCuratedDocForScope(options.memoryStore, "global")) ?? null;
          const workspaceDoc =
            reuseFrozenWorkspace && frozenWorkspaceDoc !== undefined
              ? frozenWorkspaceDoc
              : (await readRawCuratedDocForScope(options.memoryStore, "workspace")) ?? null;
          await options.onBeforeEnvelopeStep?.("after_curated");
          const docs: RawCuratedDoc[] = [];
          if (globalDoc) docs.push(globalDoc);
          if (workspaceDoc) docs.push(workspaceDoc);
          frozenGlobalDoc = freezeMemorySnapshot ? globalDoc : undefined;
          frozenWorkspaceDoc = freezeMemorySnapshot ? workspaceDoc : undefined;
          memories = buildCuratedMemoryCandidates(docs, options.projectId, workspaceRoot);
        }

        if (options.includeUserRules && options.includeMemory !== false && options.memoryStore) {
          if (
            !userRules ||
            !isCurrentMemoryEpoch(userRules.workspaceEpoch, currentWorkspaceEpoch) ||
            !isCurrentMemoryEpoch(userRules.globalEpoch, currentGlobalEpoch)
          ) {
            userRules = {
              workspaceEpoch: currentWorkspaceEpoch,
              globalEpoch: currentGlobalEpoch,
              candidates: await readUserRuleCandidates(options.memoryStore, options.projectId),
            };
          }
        }

        if (includeRecentObservations && options.observationStore) {
          const active =
            reuseFrozenWorkspace && frozenActiveObservations !== undefined
              ? frozenActiveObservations
              : await options.observationStore.listActiveObservations({
                  excludeSessionId: options.sessionId,
                  excludeConsolidated: true,
                  currentEpoch: currentWorkspaceEpoch,
                  carryPolicy,
                  ...(recentSessionsLimit !== undefined ? { recentSessionsLimit } : {}),
                  ...(recentMaxAgeDays !== undefined ? { maxAgeDays: recentMaxAgeDays } : {}),
                });
          await options.onBeforeEnvelopeStep?.("after_observations");
          frozenActiveObservations = freezeMemorySnapshot ? active : undefined;
          const recent = buildRecentObservationsCandidates({
            observations: active,
            observationsFile: options.observationStore.observationsFile,
            projectId: options.projectId,
            workspaceRoot,
            maxTokens: recentMaxTokens,
            maxEntries: recentMaxEntries,
            carryPolicy,
          });
          recentObservations = recent.candidates;
          latestRecentSnapshot = recent.snapshot;
        } else {
          if (options.includeRecentNotes && options.includeMemory !== false && options.memoryStore) {
            if (!recentNotes || !isCurrentMemoryEpoch(recentNotes.epoch, currentWorkspaceEpoch)) {
              recentNotes = {
                epoch: currentWorkspaceEpoch,
                candidates: await readRecentNotes(options.memoryStore, {
                  sessionId: options.sessionId,
                  projectId: options.projectId,
                  workspaceRoot,
                }),
              };
            }
          }
          recentObservations = recentNotes?.candidates ?? [];
          latestRecentSnapshot = undefined;
          frozenActiveObservations = undefined;
        }

        // Re-verify BOTH workspace and global epochs after all awaits so a cross-process forget
        // landing mid-reload never gets frozen into the envelope (Invariant 1 / Finding 13).
        if (options.memoryStore) {
          const [afterWsEpoch, afterGlobalEpoch] = await Promise.all([
            options.memoryStore.readEpoch("workspace"),
            options.memoryStore.readEpoch("global"),
          ]);
          const wsChanged = !isCurrentMemoryEpoch(currentWorkspaceEpoch, afterWsEpoch);
          const globalChanged = !isCurrentMemoryEpoch(currentGlobalEpoch, afterGlobalEpoch);
          if (wsChanged || globalChanged) {
            if (wsChanged) invalidateScopeSnapshot("workspace");
            if (globalChanged) invalidateScopeSnapshot("global");
            continue;
          }
          // Even unfrozen sources are cached across tool calls within a turn.
          snapshotWorkspaceEpoch = afterWsEpoch;
          snapshotGlobalEpoch = afterGlobalEpoch;
        }
        loaded = true;
        failedClosedOnInput = false;
        return true;
      }
      // All epoch-verification retries exhausted under concurrent forget: fail closed with empty
      // memory sections for this request and leave `loaded = false` so the next request retries (Finding 11).
      resetMemorySnapshot();
      memories = [];
      recentObservations = [];
      latestRecentSnapshot = undefined;
      cachedEnvelopeMessage = undefined;
      builder.invalidate();
      envelopeBuilder.invalidate();
      return false;
    };

    pi.on("input", async (event) => {
      if (event.source === "extension" || event.streamingBehavior) return;
      const current = options.currentTask?.();
      query = current?.query ?? event.text;
      taskId = current?.taskId ?? `task-${++sequence}`;
      const ok = await reloadSources();
      failedClosedOnInput = !ok;
      if (options.state) {
        options.state.query = query;
        options.state.taskId = taskId;
        options.state.packet = undefined;
      }
      builder.invalidate();
    });

    pi.on("session_compact", () => {
      // Compaction already rewrites the prompt prefix; allow fresh memory/observations at the new boundary.
      resetMemorySnapshot();
    });

    pi.on("tool_execution_end", (event) => {
      if (event.toolName === "remember") {
        // Explicit foreground memory write must take effect immediately on the next turn.
        resetMemorySnapshot();
        return;
      }
      if (!["edit", "write", "bash", "apply_worktree_run", "delegate_execution"].includes(event.toolName)) return;
      // Workspace files may have changed: re-read instructions and re-verify grounding/staleness
      // against the frozen memory snapshot on the next model turn without adopting mid-session
      // background consolidation writes.
      loaded = false;
    });

    pi.on("context", async (event, ctx) => {
      if (!query || !taskId) return;
      // Invariant 1 & Finding 13: check BOTH workspace and global epochs whenever reusing a cached
      // snapshot using the single `isCurrentMemoryEpoch` predicate so a forget of either scope
      // (same-process or cross-process) takes effect immediately even mid-turn.
      if (loaded && options.memoryStore) {
        const [currentWorkspaceEpoch, currentGlobalEpoch] = await Promise.all([
          options.memoryStore.readEpoch("workspace"),
          options.memoryStore.readEpoch("global"),
        ]);
        if (!isCurrentMemoryEpoch(snapshotWorkspaceEpoch, currentWorkspaceEpoch)) {
          invalidateScopeSnapshot("workspace");
        }
        if (!isCurrentMemoryEpoch(snapshotGlobalEpoch, currentGlobalEpoch)) {
          invalidateScopeSnapshot("global");
        }
      }
      if (failedClosedOnInput) {
        // `input` already exhausted its epoch-retry attempts and failed closed for this request:
        // serve empty memory sections now and leave `loaded = false` so the next request retries.
        failedClosedOnInput = false;
      } else if (!loaded) {
        await reloadSources();
      }
      const contextWindow =
        (typeof ctx?.model?.contextWindow === "number" && ctx.model.contextWindow > 0
          ? ctx.model.contextWindow
          : undefined) ??
        options.contextWindow ??
        FALLBACK_CONTEXT_WINDOW;

      const task = createContextCandidate({
        id: `${taskId}:user`,
        sourceType: "current-user",
        sourceLocation: "current user request",
        content: query,
        projectId: options.projectId,
        taskId,
        section: "Task",
      });
      const candidates = gatherContext({
        current: [task, ...instructions, ...(userRules?.candidates ?? []), ...memories, ...recentObservations],
      });
      const packet = builder.build({
        projectId: options.projectId,
        taskId,
        role: "orchestrator",
        candidates,
        budget: { contextWindow },
      });
      if (options.state) options.state.packet = packet;
      options.onPacket?.(packet);

      if (freezeMemorySnapshot && loaded) {
        memorySnapshotFrozen = true;
      }

      const ambientCandidates = gatherContext({
        current: [...instructions, ...(userRules?.candidates ?? []), ...memories, ...recentObservations],
      });
      if (ambientCandidates.length === 0) {
        if (latestRecentSnapshot) {
          options.onRecentObservations?.(latestRecentSnapshot);
        }
        cachedEnvelopeMessage = undefined;
        return;
      }

      const envelope = envelopeBuilder.build({
        projectId: options.projectId,
        taskId: "ambient",
        role: "orchestrator",
        candidates: ambientCandidates,
        budget: { contextWindow },
      });
      if (latestRecentSnapshot) {
        const renderedRecent = envelope.sections["Recent observations"].map((c) => c.content).join("\n\n");
        const emittedSnapshot: RecentObservationsRenderResult =
          renderedRecent.length > 0 || !latestRecentSnapshot.text
            ? latestRecentSnapshot
            : {
                text: "",
                included: [],
                includedIds: [],
                cappedOutIds: [...latestRecentSnapshot.includedIds, ...latestRecentSnapshot.cappedOutIds],
                stalenessFlags: [],
                tokenEstimate: 0,
                newestRecordedAt: latestRecentSnapshot.newestRecordedAt,
              };
        options.onRecentObservations?.(emittedSnapshot);
      }
      if (!cachedEnvelopeMessage || cachedEnvelopeMessage.content !== envelope.rendered) {
        cachedEnvelopeMessage = {
          role: "user" as const,
          content: envelope.rendered,
          timestamp: Date.now(),
        };
      }
      return {
        messages: [cachedEnvelopeMessage, ...event.messages],
      };
    });
  };
}
