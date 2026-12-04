import type { MascotRole, MascotState } from "@/components/ui/Mascot";
import type { EventEnvelope } from "@/lib/events/types";
import { redactText } from "@/lib/security/redactor";
import { summarizeEvent } from "@/lib/ui/event-summary";
import {
  applyRunEventMutable,
  cloneRunView,
  createRunView,
  openAsks,
  pendingApprovals,
  type RunEvent,
  type RunSkeleton,
  type RunView,
} from "@/lib/ui/run-model";

export const RECENT_EDGE_WINDOW = 12;

/**
 * `skipped`: the task will never run, usually because a re-plan task
 * superseded it. It is finished work, not "Pending".
 */
export type PlotStatus = "merged" | "running" | "rejected" | "waiting" | "skipped" | "pending";

export interface WardenBadge {
  ok: boolean;
  seq: number;
}

export interface Resident {
  id: string;
  skeletonId: string | null;
  sessionId: string | null;
  role: MascotRole | null;
  mascotState: MascotState;
  retired: boolean;
  modelId: string | null;
  taskId: string | null;
  lastEventSeq: number | null;
  lastSummary: string | null;
}

export interface CryptPlot {
  id: string;
  kind: "task" | "staff";
  taskId: string | null;
  title: string | null;
  role: MascotRole | null;
  state: string | null;
  merged: number;
  total: number;
  residents: Resident[];
  status: PlotStatus;
  /** True when a skipped task was superseded by a re-plan task. */
  superseded?: boolean;
  wardenBadge: WardenBadge | null;
}

export type CryptEdgeKind = "message" | "waiting" | "done" | "rejected";

export interface CryptEdge {
  kind: CryptEdgeKind;
  from: string;
  to: string;
  seq: number;
}

export interface NecromancerRow {
  id: "necromancer";
  role: "necromancer";
  taskId: null;
  mascotState: MascotState;
  modelId: string | null;
  lastEventSeq: number | null;
  lastSummary: string | null;
}

export interface RosterRow {
  id: string;
  skeletonId: string | null;
  sessionId: string | null;
  role: MascotRole | null;
  taskId: string | null;
  mascotState: MascotState;
  modelId: string | null;
  retired: boolean;
  lastEventSeq: number | null;
  lastSummary: string | null;
}

export interface RosterGroups {
  active: RosterRow[];
  needsYou: RosterRow[];
  stalled: RosterRow[];
  standingBy: RosterRow[];
  retired: RosterRow[];
}

export interface CryptRoster {
  pinned: NecromancerRow;
  groups: RosterGroups;
}

export interface CryptAltar {
  phase: string | null;
  mergedTasks: number;
  totalTasks: number;
  lastEventSeq: number | null;
}

export interface CurrentEventDetail {
  seq: number;
  ts: number | null;
  actor: string | null;
  kind: string;
  target: string | null;
  title: string;
  bodyMarkdown: string;
}

export interface CryptMap {
  altar: CryptAltar;
  plots: CryptPlot[];
  edges: CryptEdge[];
  roster: CryptRoster;
  current: CurrentEventDetail | null;
}

export type ChannelEdgeKind =
  | "message"
  | "cc"
  | "ask"
  | "answer"
  | "approval"
  | "approved"
  | "denied"
  | "dispatch"
  | "verdict"
  | "merged";

export interface ChannelNode {
  id: string;
  role: MascotRole | "owner" | null;
  taskId: string | null;
  label: string;
  retired: boolean;
  interacted: boolean;
}

export interface ChannelEdge {
  from: string;
  to: string;
  kind: ChannelEdgeKind;
  count: number;
  firstSeq: number;
  lastSeq: number;
}

export interface ChannelEdgeRef {
  from: string;
  to: string;
  kind: ChannelEdgeKind;
}

export interface ChannelGraph {
  nodes: ChannelNode[];
  edges: ChannelEdge[];
  current: ChannelEdgeRef | null;
}

export interface CryptPulse {
  seq: number;
  kind: ChannelEdgeKind;
  cryptKind: CryptEdgeKind | ChannelEdgeKind;
  from: string;
  to: string;
  channel: ChannelEdgeRef;
  crypt: {
    from: string;
    to: string;
    kind: CryptEdgeKind | ChannelEdgeKind;
    plotId: string | null;
    residentId: string | null;
  };
}

interface PactTaskMeta {
  taskId: string;
  title: string | null;
  role: MascotRole | null;
}

interface SkeletonExtra {
  id: string;
  skeletonId: string | null;
  sessionId: string | null;
  explicitRole: MascotRole | null;
  raisedModelId: string | null;
  taskIds: string[];
  stalled: boolean;
  consecutiveExpiredApprovals: number;
  explicitlyTerminated: boolean;
  lastEvent: RunEvent | null;
}

interface RecentMessageEntry {
  appliedIndex: number;
  edge: CryptEdge;
}

interface ChannelEdgeAccumulator {
  from: string;
  to: string;
  kind: ChannelEdgeKind;
  count: number;
  firstSeq: number;
  lastSeq: number;
}

interface CryptFoldState {
  runView: RunView;
  appliedCount: number;
  lastEventSeq: number | null;
  pactApprovedOnce: boolean;
  taskOrder: string[];
  taskMeta: Map<string, PactTaskMeta>;
  taskStateAtSeq: Map<string, { state: string; seq: number; reason?: string }>;
  skeletonOrder: string[];
  channelNodeOrder: string[];
  skeletonExtras: Map<string, SkeletonExtra>;
  taskToSkeletons: Map<string, string[]>;
  pendingDispatchTasks: Set<string>;
  approvalToSkeleton: Map<string, string>;
  askToSkeleton: Map<string, string>;
  countedExpiredApprovals: Set<string>;
  wardenBadges: Map<string, WardenBadge>;
  wardenPresent: boolean;
  recentMessageEdges: RecentMessageEntry[];
  persistentPlotEdges: Map<string, CryptEdge>;
  necromancerLastEvent: RunEvent | null;
  channelEdgeOrder: string[];
  channelEdges: Map<string, ChannelEdgeAccumulator>;
  currentChannelEdge: ChannelEdgeRef | null;
  lastPulse: CryptPulse | null;
  currentRawEvent: RunEvent | null;
}

export interface CryptMapIndex {
  events: readonly unknown[];
  checkpointEvery: number;
  checkpoints: Array<{ cursor: number; state: CryptFoldState }>;
}

const VALID_MASCOT_ROLES: ReadonlySet<string> = new Set<MascotRole>([
  "necromancer",
  "planner",
  "exhumer",
  "bonesetter",
  "soul-stitcher",
  "warden",
  "scribe",
]);

const TERMINAL_SKELETON_STATES: ReadonlySet<string> = new Set([
  "completed",
  "done",
  "merged",
  "failed",
  "error",
  "stopped",
  "laid_to_rest",
  "abandoned",
  "rejected",
  "exited",
  "finished",
  "retired",
  "cancelled",
]);

const FAILED_SKELETON_STATES: ReadonlySet<string> = new Set([
  "failed",
  "error",
  "rejected",
  "laid_to_rest",
  "abandoned",
  "stopped",
]);

const DONE_SKELETON_STATES: ReadonlySet<string> = new Set([
  "completed",
  "done",
  "merged",
  "finished",
]);

const WORKING_SKELETON_STATES: ReadonlySet<string> = new Set([
  "starting",
  "running",
  "working",
  "auditing",
  "recovering",
]);

const TERMINAL_TASK_STATES: ReadonlySet<string> = new Set([
  "merged",
  "rejected",
  "failed",
  "abandoned",
  // A skipped (usually superseded) task never runs again: its Skeletons retire.
  "skipped",
]);

function isRunEvent(value: unknown): value is RunEvent {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as RunEvent).seq === "number" &&
    Number.isFinite((value as RunEvent).seq) &&
    typeof (value as RunEvent).kind === "string"
  );
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function normalizeMascotRole(value: unknown): MascotRole | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase().replace(/_/g, "-");
  return VALID_MASCOT_ROLES.has(normalized) ? (normalized as MascotRole) : null;
}

function clampCursor(length: number, cursor: number): number {
  if (!Number.isFinite(cursor)) return 0;
  return Math.max(0, Math.min(length, Math.floor(cursor)));
}

function safeSummarize(event: RunEvent): string {
  const envelope: EventEnvelope = {
    runId: "",
    seq: event.seq,
    ts: typeof event.ts === "number" ? event.ts : 0,
    kind: event.kind,
    actor: typeof event.actor === "string" ? event.actor : "",
    data: {
      refs: [],
      ...asRecord(event.data),
    },
    ...(typeof event.skeletonId === "string" ? { skeletonId: event.skeletonId } : {}),
    ...(typeof event.taskId === "string" ? { taskId: event.taskId } : {}),
    ...(typeof event.attempt === "number" ? { attempt: event.attempt } : {}),
  };
  return redactText(summarizeEvent(envelope));
}

function createInitialCryptFoldState(): CryptFoldState {
  return {
    runView: createRunView(),
    appliedCount: 0,
    lastEventSeq: null,
    pactApprovedOnce: false,
    taskOrder: [],
    taskMeta: new Map(),
    taskStateAtSeq: new Map(),
    skeletonOrder: [],
    channelNodeOrder: [],
    skeletonExtras: new Map(),
    taskToSkeletons: new Map(),
    pendingDispatchTasks: new Set(),
    approvalToSkeleton: new Map(),
    askToSkeleton: new Map(),
    countedExpiredApprovals: new Set(),
    wardenBadges: new Map(),
    wardenPresent: false,
    recentMessageEdges: [],
    persistentPlotEdges: new Map(),
    necromancerLastEvent: null,
    channelEdgeOrder: [],
    channelEdges: new Map(),
    currentChannelEdge: null,
    lastPulse: null,
    currentRawEvent: null,
  };
}

function cloneCryptFoldState(state: CryptFoldState): CryptFoldState {
  const taskMeta = new Map<string, PactTaskMeta>();
  for (const [k, v] of state.taskMeta) taskMeta.set(k, { ...v });

  const taskStateAtSeq = new Map<string, { state: string; seq: number; reason?: string }>();
  for (const [k, v] of state.taskStateAtSeq) taskStateAtSeq.set(k, { ...v });

  const skeletonExtras = new Map<string, SkeletonExtra>();
  for (const [k, v] of state.skeletonExtras) {
    skeletonExtras.set(k, {
      ...v,
      taskIds: [...v.taskIds],
    });
  }

  const taskToSkeletons = new Map<string, string[]>();
  for (const [k, v] of state.taskToSkeletons) taskToSkeletons.set(k, [...v]);

  const wardenBadges = new Map<string, WardenBadge>();
  for (const [k, v] of state.wardenBadges) wardenBadges.set(k, { ...v });

  const persistentPlotEdges = new Map<string, CryptEdge>();
  for (const [k, v] of state.persistentPlotEdges) persistentPlotEdges.set(k, { ...v });

  const channelEdges = new Map<string, ChannelEdgeAccumulator>();
  for (const [k, v] of state.channelEdges) channelEdges.set(k, { ...v });

  return {
    runView: cloneRunView(state.runView),
    appliedCount: state.appliedCount,
    lastEventSeq: state.lastEventSeq,
    pactApprovedOnce: state.pactApprovedOnce,
    taskOrder: [...state.taskOrder],
    taskMeta,
    taskStateAtSeq,
    skeletonOrder: [...state.skeletonOrder],
    channelNodeOrder: [...state.channelNodeOrder],
    skeletonExtras,
    taskToSkeletons,
    pendingDispatchTasks: new Set(state.pendingDispatchTasks),
    approvalToSkeleton: new Map(state.approvalToSkeleton),
    askToSkeleton: new Map(state.askToSkeleton),
    countedExpiredApprovals: new Set(state.countedExpiredApprovals),
    wardenBadges,
    wardenPresent: state.wardenPresent,
    recentMessageEdges: state.recentMessageEdges.map((entry) => ({
      appliedIndex: entry.appliedIndex,
      edge: { ...entry.edge },
    })),
    persistentPlotEdges,
    necromancerLastEvent: state.necromancerLastEvent,
    channelEdgeOrder: [...state.channelEdgeOrder],
    channelEdges,
    currentChannelEdge: state.currentChannelEdge ? { ...state.currentChannelEdge } : null,
    lastPulse: state.lastPulse
      ? {
          ...state.lastPulse,
          channel: { ...state.lastPulse.channel },
          crypt: { ...state.lastPulse.crypt },
        }
      : null,
    currentRawEvent: state.currentRawEvent,
  };
}

function ensureTask(
  state: CryptFoldState,
  taskId: string,
  title: string | null = null,
  role: MascotRole | null = null
): void {
  if (!state.taskMeta.has(taskId)) {
    if (!state.taskOrder.includes(taskId)) {
      state.taskOrder.push(taskId);
    }
    state.taskMeta.set(taskId, { taskId, title, role });
    return;
  }
  if (!state.taskOrder.includes(taskId)) {
    state.taskOrder.push(taskId);
  }
  const existing = state.taskMeta.get(taskId)!;
  if (title !== null && existing.title === null) existing.title = title;
  if (role !== null && existing.role === null) existing.role = role;
}

function matchSkeletonIdToKnownTask(
  skeletonId: string,
  taskOrder: readonly string[]
): string | null {
  const candidates = [...taskOrder].sort((a, b) => b.length - a.length);
  for (const taskId of candidates) {
    const clean = taskId.replace(/[^A-Za-z0-9_.-]/g, "_");
    if (skeletonId.startsWith(`skel-${clean}-`) || skeletonId.startsWith(`skel-${taskId}-`)) {
      return taskId;
    }
  }
  return null;
}

function linkSkeletonToTask(state: CryptFoldState, skeletonId: string, taskId: string): void {
  const extra = state.skeletonExtras.get(skeletonId);
  if (extra && !extra.taskIds.includes(taskId)) {
    extra.taskIds.push(taskId);
  }
  const list = state.taskToSkeletons.get(taskId) ?? [];
  if (!list.includes(skeletonId)) {
    list.push(skeletonId);
    state.taskToSkeletons.set(taskId, list);
  }
}

function markWardenPresent(state: CryptFoldState): void {
  if (!state.wardenPresent) {
    state.wardenPresent = true;
    if (!state.channelNodeOrder.includes("warden")) {
      state.channelNodeOrder.push("warden");
    }
  }
}

function ensureSkeletonExtra(
  state: CryptFoldState,
  id: string,
  skeletonId: string | null,
  sessionId: string | null
): SkeletonExtra {
  let extra = state.skeletonExtras.get(id);
  if (!extra) {
    extra = {
      id,
      skeletonId,
      sessionId,
      explicitRole: null,
      raisedModelId: null,
      taskIds: [],
      stalled: false,
      consecutiveExpiredApprovals: 0,
      explicitlyTerminated: false,
      lastEvent: null,
    };
    state.skeletonExtras.set(id, extra);
    state.skeletonOrder.push(id);
    if (!state.channelNodeOrder.includes(id)) {
      state.channelNodeOrder.push(id);
    }
  } else {
    if (skeletonId && !extra.skeletonId) extra.skeletonId = skeletonId;
    if (sessionId && !extra.sessionId) extra.sessionId = sessionId;
  }
  return extra;
}

function latestSkeletonForTask(state: CryptFoldState, taskId: string | undefined): string | null {
  if (!taskId) return null;
  const list = state.taskToSkeletons.get(taskId);
  if (!list || list.length === 0) return null;
  return list[list.length - 1];
}

function resolveChannelEndpoint(
  state: CryptFoldState,
  raw: string | undefined,
  eventSkeletonId: string | undefined
): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();

  if (lower === "user" || lower === "owner") return "owner";
  if (lower === "necromancer") return "necromancer";
  if (lower === "skeleton") {
    return eventSkeletonId && state.skeletonExtras.has(eventSkeletonId)
      ? eventSkeletonId
      : null;
  }
  if (state.skeletonExtras.has(trimmed)) {
    return trimmed;
  }
  if (lower === "warden") {
    // Prefer a raised warden skeleton if eventSkeletonId names one, else the canonical warden node.
    if (eventSkeletonId && state.skeletonExtras.has(eventSkeletonId)) {
      const extra = state.skeletonExtras.get(eventSkeletonId);
      if (extra?.explicitRole === "warden") return eventSkeletonId;
    }
    return "warden";
  }

  // Match by role name among known skeletons (most recently added matching role).
  const role = normalizeMascotRole(lower);
  if (role) {
    if (eventSkeletonId && state.skeletonExtras.has(eventSkeletonId)) {
      const extra = state.skeletonExtras.get(eventSkeletonId);
      if (extra?.explicitRole === role) return eventSkeletonId;
    }
    for (let i = state.skeletonOrder.length - 1; i >= 0; i--) {
      const id = state.skeletonOrder[i];
      if (state.skeletonExtras.get(id)?.explicitRole === role) {
        return id;
      }
    }
  }

  return null;
}

function recordChannelEdge(
  state: CryptFoldState,
  from: string,
  to: string,
  kind: ChannelEdgeKind,
  seq: number
): ChannelEdgeRef {
  const key = `${from}\u0000${to}\u0000${kind}`;
  const existing = state.channelEdges.get(key);
  if (existing) {
    existing.count += 1;
    if (seq < existing.firstSeq) existing.firstSeq = seq;
    if (seq > existing.lastSeq) existing.lastSeq = seq;
  } else {
    state.channelEdgeOrder.push(key);
    state.channelEdges.set(key, {
      from,
      to,
      kind,
      count: 1,
      firstSeq: seq,
      lastSeq: seq,
    });
  }
  return { from, to, kind };
}

function isExpiredApprovalResolution(data: Record<string, unknown>): boolean {
  if (data.expired === true) return true;
  const decision = str(data.decision)?.toLowerCase() ?? "";
  if (
    decision === "expired" ||
    decision === "denied (expired)" ||
    decision === "timeout"
  ) {
    return true;
  }
  const reason = str(data.reason)?.toLowerCase() ?? "";
  if (
    (decision === "denied" || decision === "deny" || decision === "") &&
    (reason.includes("expired") || reason.includes("deadline"))
  ) {
    return true;
  }
  return false;
}

function approvalResolutionEdgeKind(data: Record<string, unknown>): "approved" | "denied" {
  if (isExpiredApprovalResolution(data)) return "denied";
  const decision = str(data.decision)?.toLowerCase() ?? "";
  if (
    decision === "approved" ||
    decision === "approve" ||
    decision === "approve_once" ||
    decision === "approve_pattern" ||
    decision === "allow" ||
    decision === "allowed" ||
    data.approved === true
  ) {
    return "approved";
  }
  return "denied";
}

function resolveVerdictOk(kind: string, data: Record<string, unknown>): boolean | null {
  if (typeof data.ok === "boolean") return data.ok;
  if (kind === "gate.result") {
    const nested = asRecord(data.result);
    if (typeof nested.ok === "boolean") return nested.ok;
    return null;
  }
  if (kind === "verdict") {
    const v = str(data.verdict)?.toLowerCase();
    if (!v) return null;
    if (v === "approve" || v === "approved") return true;
    if (v === "reject" || v === "rejected" || v === "changes_requested" || v === "deny" || v === "denied") {
      return false;
    }
  }
  return null;
}

function stepCryptFold(state: CryptFoldState, rawEvent: unknown): void {
  if (!isRunEvent(rawEvent)) {
    state.currentRawEvent = null;
    state.currentChannelEdge = null;
    state.lastPulse = null;
    return;
  }

  const event = rawEvent;
  const data = asRecord(event.data);
  const kind = event.kind;
  const rawSkeletonId = str(event.skeletonId) ?? str(data.skeletonId);
  const sessionId = str(data.sessionId);
  const effectiveSkeletonId =
    rawSkeletonId ?? (kind.startsWith("skeleton.") ? sessionId : undefined);
  const explicitTaskId = str(event.taskId) ?? str(data.taskId);

  // Feed run-model reducer in place (O(1) per step); skip duplicate seq before
  // mutating appliedCount or channel/graph state.
  const eventForRunModel: RunEvent =
    !rawSkeletonId && effectiveSkeletonId
      ? { ...event, skeletonId: effectiveSkeletonId }
      : event;
  if (!applyRunEventMutable(state.runView, eventForRunModel)) {
    state.currentChannelEdge = null;
    state.lastPulse = null;
    return;
  }

  state.appliedCount += 1;
  state.lastEventSeq = event.seq;
  state.currentRawEvent = event;
  state.currentChannelEdge = null;
  state.lastPulse = null;

  // Sync timestamp-expired approvals from runView BEFORE applying fresh
  // skeleton activity (e.g., skeleton.tool_call) so earlier expiries cannot
  // overwrite a newer activity reset.
  for (const approval of state.runView.approvals) {
    if (
      approval.status === "resolved" &&
      approval.resolution === "denied (expired)" &&
      !state.countedExpiredApprovals.has(approval.approvalId)
    ) {
      state.countedExpiredApprovals.add(approval.approvalId);
      const skel = approval.skeletonId ?? state.approvalToSkeleton.get(approval.approvalId);
      if (skel) {
        const extra = state.skeletonExtras.get(skel);
        if (extra) extra.consecutiveExpiredApprovals += 1;
      }
    }
  }

  const actorLower = typeof event.actor === "string" ? event.actor.trim().toLowerCase() : "";
  if (
    actorLower === "necromancer" ||
    kind.startsWith("necromancer.") ||
    kind.startsWith("run.")
  ) {
    state.necromancerLastEvent = event;
  }

  // Track Pact tasks and their order.
  if (
    (kind === "pact.drafted" ||
      kind === "pact.edited" ||
      (kind === "pact.revised" && !state.pactApprovedOnce)) &&
    Array.isArray(data.tasks)
  ) {
    const newOrder: string[] = [];
    for (const rawTask of data.tasks) {
      const rec = asRecord(rawTask);
      const tId = str(rec.id) ?? str(rec.taskId);
      if (!tId) continue;
      const title = str(rec.title) ?? str(rec.description) ?? null;
      const role = normalizeMascotRole(rec.role);
      const existing = state.taskMeta.get(tId);
      state.taskMeta.set(tId, {
        taskId: tId,
        title: title ?? existing?.title ?? null,
        role: role ?? existing?.role ?? null,
      });
      if (!newOrder.includes(tId)) newOrder.push(tId);
    }
    for (const oldId of state.taskOrder) {
      if (!newOrder.includes(oldId) && state.taskStateAtSeq.has(oldId)) {
        newOrder.push(oldId);
      }
    }
    if (newOrder.length > 0) {
      state.taskOrder = newOrder;
    }
  } else if (kind === "pact.revised" && state.pactApprovedOnce && Array.isArray(data.tasks)) {
    // Legion re-plan `pact.revised` carries proposed delta tasks before approval;
    // cache their titles/roles without dropping pending tasks or adding unapproved
    // proposals to `taskOrder` until accepted (`pact.approved` / `replan.applied` / `task.state`).
    for (const rawTask of data.tasks) {
      const rec = asRecord(rawTask);
      const tId = str(rec.id) ?? str(rec.taskId);
      if (!tId) continue;
      const title = str(rec.title) ?? str(rec.description) ?? null;
      const role = normalizeMascotRole(rec.role);
      const existing = state.taskMeta.get(tId);
      state.taskMeta.set(tId, {
        taskId: tId,
        title: title ?? existing?.title ?? null,
        role: role ?? existing?.role ?? null,
      });
    }
  } else if (kind === "pact.approved") {
    const approvedIds: string[] = [];
    if (Array.isArray(data.approvedTaskIds)) {
      for (const rawId of data.approvedTaskIds) {
        const tId = str(rawId);
        if (tId) approvedIds.push(tId);
      }
    }
    const addedIds: string[] = [];
    if (Array.isArray(data.addedTaskIds)) {
      for (const rawId of data.addedTaskIds) {
        const tId = str(rawId);
        if (tId) addedIds.push(tId);
      }
    }
    if (!state.pactApprovedOnce) {
      state.pactApprovedOnce = true;
      for (const tId of approvedIds) {
        ensureTask(state, tId);
      }
      if (approvedIds.length > 0) {
        const approvedSet = new Set(approvedIds);
        state.taskOrder = state.taskOrder.filter(
          (id) => approvedSet.has(id) || state.taskStateAtSeq.has(id)
        );
      }
    } else {
      for (const tId of [...addedIds, ...approvedIds]) {
        ensureTask(state, tId);
      }
    }
  } else if (kind === "replan.applied") {
    const appliedIds = Array.isArray(data.addedTaskIds)
      ? data.addedTaskIds
      : Array.isArray(data.approvedTaskIds)
      ? data.approvedTaskIds
      : [];
    for (const rawId of appliedIds) {
      const tId = str(rawId);
      if (tId) ensureTask(state, tId);
    }
  }

  // Track skeleton metadata and explicit roles/models.
  if (effectiveSkeletonId && (kind.startsWith("skeleton.") || state.skeletonExtras.has(effectiveSkeletonId))) {
    const extra = ensureSkeletonExtra(
      state,
      effectiveSkeletonId,
      rawSkeletonId ?? null,
      sessionId ?? null
    );
    extra.lastEvent = event;

    const explicitRole = normalizeMascotRole(data.role) ?? normalizeMascotRole(data.agent);
    if (explicitRole) extra.explicitRole = explicitRole;

    if (kind === "skeleton.raised") {
      const modelId = str(data.modelId);
      if (modelId) extra.raisedModelId = modelId;
      extra.stalled = false;
      extra.consecutiveExpiredApprovals = 0;
      extra.explicitlyTerminated = false;
    } else if (kind === "skeleton.reraised") {
      extra.stalled = false;
      extra.consecutiveExpiredApprovals = 0;
      extra.explicitlyTerminated = false;
    } else if (kind === "skeleton.tool_call") {
      extra.stalled = false;
      extra.consecutiveExpiredApprovals = 0;
      extra.explicitlyTerminated = false;
    } else if (kind === "skeleton.stalled") {
      extra.stalled = true;
    } else if (kind === "skeleton.failed" || kind === "skeleton.laid_to_rest") {
      extra.explicitlyTerminated = true;
    } else if (kind === "skeleton.state") {
      const nextState = (str(data.state) ?? str(data.status) ?? "").toLowerCase();
      if (TERMINAL_SKELETON_STATES.has(nextState)) {
        extra.explicitlyTerminated = true;
      } else if (WORKING_SKELETON_STATES.has(nextState)) {
        extra.explicitlyTerminated = false;
        extra.stalled = false;
      }
    }

    const inferredTaskId =
      explicitTaskId ?? matchSkeletonIdToKnownTask(effectiveSkeletonId, state.taskOrder);
    if (inferredTaskId) {
      linkSkeletonToTask(state, effectiveSkeletonId, inferredTaskId);
    }
  }

  if (kind === "run.done" || kind === "admin.kill" || (kind === "run.phase" && state.runView.phase === "done")) {
    for (const extra of state.skeletonExtras.values()) {
      extra.explicitlyTerminated = true;
    }
  }

  // Handle event-specific edges and state updates.
  let channelRef: ChannelEdgeRef | null = null;
  let pulseCrypt: CryptPulse["crypt"] | null = null;

  switch (kind) {
    case "task.state": {
      if (!explicitTaskId) break;
      const taskRole = normalizeMascotRole(data.role);
      const taskTitle = str(data.title) ?? null;
      ensureTask(state, explicitTaskId, taskTitle, taskRole);
      const nextState = (str(data.state) ?? str(data.status) ?? "pending").toLowerCase();
      const stateReason = str(data.reason);
      state.taskStateAtSeq.set(explicitTaskId, {
        state: nextState,
        seq: event.seq,
        ...(stateReason ? { reason: stateReason } : {}),
      });

      if (nextState === "rejected" || nextState === "failed") {
        if (state.wardenBadges.get(explicitTaskId)?.ok === true) {
          state.wardenBadges.delete(explicitTaskId);
        }
        state.persistentPlotEdges.set(explicitTaskId, {
          kind: "rejected",
          from: explicitTaskId,
          to: "altar",
          seq: event.seq,
        });
      } else if (nextState === "ready" || nextState === "running") {
        state.wardenBadges.delete(explicitTaskId);
        const prev = state.persistentPlotEdges.get(explicitTaskId);
        if (prev?.kind === "rejected") {
          state.persistentPlotEdges.delete(explicitTaskId);
        }
      }

      if (nextState === "running") {
        const latestSkel = latestSkeletonForTask(state, explicitTaskId);
        const latestIsActive = (() => {
          if (!latestSkel) return false;
          const extra = state.skeletonExtras.get(latestSkel);
          if (extra?.explicitlyTerminated) return false;
          const runSkel = state.runView.skeletons.find((s) => s.skeletonId === latestSkel);
          const sState = runSkel?.state?.toLowerCase() ?? "";
          return !TERMINAL_SKELETON_STATES.has(sState) && !FAILED_SKELETON_STATES.has(sState);
        })();
        const targetSkeleton =
          (effectiveSkeletonId && state.skeletonExtras.has(effectiveSkeletonId)
            ? effectiveSkeletonId
            : null) ?? (latestIsActive ? latestSkel : null);
        if (targetSkeleton) {
          state.pendingDispatchTasks.delete(explicitTaskId);
          channelRef = recordChannelEdge(state, "necromancer", targetSkeleton, "dispatch", event.seq);
          pulseCrypt = {
            from: "necromancer",
            to: targetSkeleton,
            kind: "dispatch",
            plotId: explicitTaskId,
            residentId: targetSkeleton,
          };
        } else {
          state.pendingDispatchTasks.add(explicitTaskId);
        }
      }
      break;
    }

    case "skeleton.raised": {
      if (!effectiveSkeletonId) break;
      const extra = state.skeletonExtras.get(effectiveSkeletonId);
      const linkedTaskId = extra?.taskIds[extra.taskIds.length - 1];
      if (linkedTaskId && state.pendingDispatchTasks.has(linkedTaskId)) {
        state.pendingDispatchTasks.delete(linkedTaskId);
        channelRef = recordChannelEdge(
          state,
          "necromancer",
          effectiveSkeletonId,
          "dispatch",
          event.seq
        );
        pulseCrypt = {
          from: "necromancer",
          to: effectiveSkeletonId,
          kind: "dispatch",
          plotId: linkedTaskId,
          residentId: effectiveSkeletonId,
        };
      }
      break;
    }

    case "task.merged": {
      if (!explicitTaskId) break;
      ensureTask(state, explicitTaskId);
      state.taskStateAtSeq.set(explicitTaskId, { state: "merged", seq: event.seq });
      state.persistentPlotEdges.set(explicitTaskId, {
        kind: "done",
        from: explicitTaskId,
        to: "altar",
        seq: event.seq,
      });
      const targetSkeleton =
        (effectiveSkeletonId && state.skeletonExtras.has(effectiveSkeletonId)
          ? effectiveSkeletonId
          : null) ?? latestSkeletonForTask(state, explicitTaskId);
      if (targetSkeleton) {
        channelRef = recordChannelEdge(state, targetSkeleton, "necromancer", "merged", event.seq);
        pulseCrypt = {
          from: explicitTaskId,
          to: "altar",
          kind: "done",
          plotId: explicitTaskId,
          residentId: targetSkeleton,
        };
      }
      break;
    }

    case "gate.result": {
      // Deterministic Grimoire AST syntax gate (Requirement 9.13): do not
      // impersonate Warden presence, Warden verdict edges, or Warden seal badges.
      break;
    }

    case "verdict": {
      markWardenPresent(state);
      const targetTaskId = explicitTaskId ?? str(data.target);
      const ok = resolveVerdictOk(kind, data);
      if (targetTaskId && ok !== null && state.taskMeta.has(targetTaskId)) {
        state.wardenBadges.set(targetTaskId, { ok, seq: event.seq });
      }
      const targetSkeleton =
        (effectiveSkeletonId && state.skeletonExtras.has(effectiveSkeletonId)
          ? effectiveSkeletonId
          : null) ?? latestSkeletonForTask(state, targetTaskId);
      if (targetSkeleton) {
        channelRef = recordChannelEdge(state, "warden", targetSkeleton, "verdict", event.seq);
        pulseCrypt = {
          from: "warden",
          to: targetTaskId && state.taskMeta.has(targetTaskId) ? targetTaskId : targetSkeleton,
          kind: "verdict",
          plotId: targetTaskId && state.taskMeta.has(targetTaskId) ? targetTaskId : null,
          residentId: targetSkeleton,
        };
      }
      break;
    }

    case "approval.requested": {
      const approvalId = str(data.approvalId);
      const skel = effectiveSkeletonId && state.skeletonExtras.has(effectiveSkeletonId)
        ? effectiveSkeletonId
        : undefined;
      if (approvalId && skel) {
        state.approvalToSkeleton.set(approvalId, skel);
      }
      if (skel) {
        channelRef = recordChannelEdge(state, skel, "owner", "approval", event.seq);
        const extra = state.skeletonExtras.get(skel);
        pulseCrypt = {
          from: skel,
          to: "owner",
          kind: "waiting",
          plotId: extra?.taskIds[0] ?? "staff",
          residentId: skel,
        };
      }
      break;
    }

    case "approval.resolved": {
      const approvalId = str(data.approvalId);
      const skel =
        (effectiveSkeletonId && state.skeletonExtras.has(effectiveSkeletonId)
          ? effectiveSkeletonId
          : undefined) ?? (approvalId ? state.approvalToSkeleton.get(approvalId) : undefined);
      const resolvedKind = approvalResolutionEdgeKind(data);
      const expired = isExpiredApprovalResolution(data);
      if (skel) {
        const extra = state.skeletonExtras.get(skel);
        if (extra) {
          if (expired) {
            if (!approvalId || !state.countedExpiredApprovals.has(approvalId)) {
              if (approvalId) state.countedExpiredApprovals.add(approvalId);
              extra.consecutiveExpiredApprovals += 1;
            }
          } else {
            extra.consecutiveExpiredApprovals = 0;
          }
        }
        channelRef = recordChannelEdge(state, "owner", skel, resolvedKind, event.seq);
        pulseCrypt = {
          from: "owner",
          to: skel,
          kind: resolvedKind,
          plotId: extra?.taskIds[0] ?? "staff",
          residentId: skel,
        };
      }
      break;
    }

    case "ask.raised": {
      const askId = str(data.askId);
      const skel = effectiveSkeletonId && state.skeletonExtras.has(effectiveSkeletonId)
        ? effectiveSkeletonId
        : undefined;
      if (askId && skel) {
        state.askToSkeleton.set(askId, skel);
      }
      if (skel) {
        channelRef = recordChannelEdge(state, skel, "owner", "ask", event.seq);
        const extra = state.skeletonExtras.get(skel);
        pulseCrypt = {
          from: skel,
          to: "owner",
          kind: "waiting",
          plotId: extra?.taskIds[0] ?? "staff",
          residentId: skel,
        };
      }
      break;
    }

    case "ask.answered": {
      const askId = str(data.askId);
      const skel =
        (effectiveSkeletonId && state.skeletonExtras.has(effectiveSkeletonId)
          ? effectiveSkeletonId
          : undefined) ?? (askId ? state.askToSkeleton.get(askId) : undefined);
      if (skel) {
        channelRef = recordChannelEdge(state, "owner", skel, "answer", event.seq);
        const extra = state.skeletonExtras.get(skel);
        pulseCrypt = {
          from: "owner",
          to: skel,
          kind: "answer",
          plotId: extra?.taskIds[0] ?? "staff",
          residentId: skel,
        };
      }
      break;
    }

    case "message.sent": {
      const fromNode = resolveChannelEndpoint(
        state,
        str(data.from) ?? str(event.actor),
        effectiveSkeletonId
      );
      const toNode = resolveChannelEndpoint(state, str(data.to), effectiveSkeletonId);
      if (fromNode === "warden" || toNode === "warden") {
        markWardenPresent(state);
      }
      if (fromNode && toNode) {
        const msgEdge: CryptEdge = {
          kind: "message",
          from: fromNode,
          to: toNode,
          seq: event.seq,
        };
        state.recentMessageEdges.push({
          appliedIndex: state.appliedCount - 1,
          edge: msgEdge,
        });
        channelRef = recordChannelEdge(state, fromNode, toNode, "message", event.seq);
        pulseCrypt = {
          from: fromNode,
          to: toNode,
          kind: "message",
          plotId:
            state.skeletonExtras.get(toNode)?.taskIds[0] ??
            state.skeletonExtras.get(fromNode)?.taskIds[0] ??
            null,
          residentId: state.skeletonExtras.has(toNode)
            ? toNode
            : state.skeletonExtras.has(fromNode)
            ? fromNode
            : null,
        };
      }

      const ccRaw = data.cc;
      const ccList = Array.isArray(ccRaw)
        ? ccRaw.map(str).filter((v): v is string => Boolean(v))
        : str(ccRaw)
        ? [str(ccRaw)!]
        : [];
      for (const ccItem of ccList) {
        const ccNode = resolveChannelEndpoint(state, ccItem, effectiveSkeletonId);
        if (fromNode && ccNode) {
          if (ccNode === "warden") markWardenPresent(state);
          const ccRef = recordChannelEdge(state, fromNode, ccNode, "cc", event.seq);
          if (!channelRef) {
            channelRef = ccRef;
            pulseCrypt = {
              from: fromNode,
              to: ccNode,
              kind: "cc",
              plotId: null,
              residentId: state.skeletonExtras.has(fromNode) ? fromNode : null,
            };
          }
        }
      }
      break;
    }

    default:
      break;
  }

  // Keep recentMessageEdges bounded to RECENT_EDGE_WINDOW applied events.
  const minIndex = state.appliedCount - RECENT_EDGE_WINDOW;
  if (state.recentMessageEdges.length > 0 && state.recentMessageEdges[0].appliedIndex < minIndex) {
    state.recentMessageEdges = state.recentMessageEdges.filter(
      (entry) => entry.appliedIndex >= minIndex
    );
  }

  if (actorLower === "warden" || kind.startsWith("warden.")) {
    markWardenPresent(state);
  }

  state.currentChannelEdge = channelRef;
  if (channelRef && pulseCrypt) {
    state.lastPulse = {
      seq: event.seq,
      kind: channelRef.kind,
      cryptKind: pulseCrypt.kind,
      from: channelRef.from,
      to: channelRef.to,
      channel: channelRef,
      crypt: pulseCrypt,
    };
  }
}

function isSkeletonStalled(extra: SkeletonExtra): boolean {
  return extra.stalled || extra.consecutiveExpiredApprovals >= 3;
}

function resolveResidentStatus(
  state: CryptFoldState,
  runSkeleton: RunSkeleton,
  extra: SkeletonExtra,
  hasNeedsYou: boolean
): { retired: boolean; mascotState: MascotState; taskId: string | null } {
  const rawState = runSkeleton.state.toLowerCase();
  const primaryTaskId =
    extra.taskIds[0] ?? (runSkeleton.taskIds.length > 0 ? runSkeleton.taskIds[0] : null);
  const taskState = primaryTaskId
    ? state.taskStateAtSeq.get(primaryTaskId)?.state ??
      state.runView.tasks.find((t) => t.taskId === primaryTaskId)?.state?.toLowerCase() ??
      null
    : null;

  const stalled = isSkeletonStalled(extra);
  const explicitTerminal =
    extra.explicitlyTerminated ||
    TERMINAL_SKELETON_STATES.has(rawState) ||
    state.runView.phase === "done";
  // A stalled Skeleton stays visible as stalled, except when its task was
  // skipped (superseded): that task never runs again, so the Skeleton retires.
  const taskTerminal =
    (!stalled || taskState === "skipped") &&
    primaryTaskId !== null &&
    taskState !== null &&
    TERMINAL_TASK_STATES.has(taskState);

  const retired = explicitTerminal || taskTerminal;

  let mascotState: MascotState = "idle";
  if (FAILED_SKELETON_STATES.has(rawState)) {
    mascotState = "failed";
  } else if (DONE_SKELETON_STATES.has(rawState)) {
    mascotState = "done";
  } else if (taskTerminal) {
    mascotState = taskState === "merged" ? "done" : "failed";
  } else if (stalled || hasNeedsYou) {
    mascotState = "idle";
  } else if (WORKING_SKELETON_STATES.has(rawState)) {
    mascotState = "working";
  }

  return { retired, mascotState, taskId: primaryTaskId };
}

function buildCurrentEventDetail(event: RunEvent | null): CurrentEventDetail | null {
  if (!event) return null;
  const data = asRecord(event.data);
  const ts = num(event.ts) ?? null;
  const actor = str(event.actor) ? redactText(str(event.actor)!) : null;
  const rawTarget =
    str(data.target) ??
    str(data.to) ??
    str(event.taskId) ??
    str(data.taskId) ??
    str(event.skeletonId) ??
    str(data.skeletonId) ??
    null;
  const target = rawTarget ? redactText(rawTarget) : null;
  const title = safeSummarize(event);

  const lines: string[] = [];
  const kind = event.kind;

  if (kind.startsWith("message.") || kind === "progress.report") {
    const from = str(data.from) ?? str(event.actor);
    const to = str(data.to);
    const ccRaw = data.cc;
    const ccList = Array.isArray(ccRaw)
      ? ccRaw.map(str).filter((v): v is string => Boolean(v))
      : str(ccRaw)
      ? [str(ccRaw)!]
      : [];
    const ccText = ccList.map((item) => redactText(item)).join(", ");
    if (from || to) {
      lines.push(
        `From: ${from ? redactText(from) : "Not reported"} -> To: ${to ? redactText(to) : "Not reported"}${
          ccText ? ` (cc: ${ccText})` : ""
        }`
      );
    }
    const msg = str(data.text) ?? str(data.summary) ?? str(data.message);
    if (msg) lines.push(redactText(msg));
  } else if (kind === "task.state" || kind === "task.merged") {
    const tId = str(event.taskId) ?? str(data.taskId);
    const taskState = str(data.state) ?? str(data.status);
    if (tId) lines.push(`Task: ${redactText(tId)}`);
    if (taskState) lines.push(`State: ${redactText(taskState)}`);
    const reason = str(data.reason);
    if (reason) lines.push(`Reason: ${redactText(reason)}`);
    const summary = str(data.summary);
    if (summary) lines.push(redactText(summary));
    const mergeResult = asRecord(data.mergeResult);
    const branch = str(mergeResult.branch);
    if (branch) lines.push(`Branch: ${redactText(branch)}`);
  } else if (kind.startsWith("command.")) {
    const argv = Array.isArray(data.argv)
      ? data.argv.map((p) => String(p)).join(" ")
      : str(data.commandLine) ?? str(data.command) ?? str(data.cmd);
    if (argv) lines.push(`Command: \`${redactText(argv)}\``);
    const cwd = str(data.cwd);
    if (cwd) lines.push(`Cwd: \`${redactText(cwd)}\``);
    const exitCode = num(data.exitCode);
    if (exitCode !== undefined) lines.push(`Exit code: ${exitCode}`);
    const status = str(data.status);
    if (status) lines.push(`Status: ${redactText(status)}`);
    const reason = str(data.reason);
    if (reason) lines.push(`Reason: ${redactText(reason)}`);
    const err = str(data.stderrTail) ?? str(data.errorExcerpt);
    if (err) lines.push(redactText(err));
  } else if (kind.startsWith("approval.")) {
    const approvalId = str(data.approvalId);
    if (approvalId) lines.push(`Approval: ${redactText(approvalId)}`);
    const argv = Array.isArray(data.argv)
      ? data.argv.map((p) => String(p)).join(" ")
      : str(data.commandLine) ?? str(data.command);
    if (argv) lines.push(`Command: \`${redactText(argv)}\``);
    const cwd = str(data.cwd);
    if (cwd) lines.push(`Cwd: \`${redactText(cwd)}\``);
    const expiresAt = num(data.expiresAt);
    if (expiresAt !== undefined) {
      const expiresDate = new Date(expiresAt);
      if (!Number.isNaN(expiresDate.getTime())) {
        lines.push(`Expires at: ${expiresDate.toISOString()}`);
      }
    }
    const decision = str(data.decision);
    if (decision) lines.push(`Decision: ${redactText(decision)}`);
    const reason = str(data.reason);
    if (reason) lines.push(`Reason: ${redactText(reason)}`);
  } else if (kind.startsWith("ask.")) {
    const question = str(data.question) ?? str(data.text) ?? str(data.prompt);
    if (question) lines.push(`Question: ${redactText(question)}`);
    const answer = str(data.answer);
    if (answer) lines.push(`Answer: ${redactText(answer)}`);
  } else if (kind === "gate.result" || kind === "verdict") {
    const tId = str(event.taskId) ?? str(data.taskId) ?? str(data.target);
    if (tId) lines.push(`Target: ${redactText(tId)}`);
    if (typeof data.ok === "boolean") lines.push(`Gate passed: ${data.ok}`);
    const verdict = str(data.verdict);
    if (verdict) lines.push(`Verdict: ${redactText(verdict)}`);
    if (Array.isArray(data.reasons) && data.reasons.length > 0) {
      lines.push(`Reasons: ${data.reasons.map((r) => redactText(String(r))).join("; ")}`);
    }
  } else if (kind.startsWith("skeleton.")) {
    const skel = str(event.skeletonId) ?? str(data.skeletonId);
    if (skel) lines.push(`Skeleton: ${redactText(skel)}`);
    const role = str(data.role) ?? str(data.agent);
    if (role) lines.push(`Role: ${redactText(role)}`);
    const modelId = str(data.modelId);
    if (modelId) lines.push(`Model: ${redactText(modelId)}`);
    const reason = str(data.reason) ?? str(data.error);
    if (reason) lines.push(`Reason: ${redactText(reason)}`);
    const text = str(data.text) ?? str(data.message) ?? str(data.content);
    if (text) lines.push(redactText(text));
    if (Array.isArray(data.lastArgv) && data.lastArgv.length > 0) {
      lines.push(`Last command: \`${redactText(data.lastArgv.map(String).join(" "))}\``);
    }
    const lastQuestion = str(data.lastQuestion);
    if (lastQuestion) lines.push(`Last question: ${redactText(lastQuestion)}`);
  } else if (kind.startsWith("pact.")) {
    const md = str(data.markdown);
    if (md) lines.push(redactText(md));
    if (Array.isArray(data.approvedTaskIds)) {
      lines.push(`Approved tasks: ${data.approvedTaskIds.map(String).join(", ")}`);
    }
  } else {
    const summary = str(data.summary) ?? str(data.reason) ?? str(data.message);
    if (summary) lines.push(redactText(summary));
  }

  const bodyMarkdown = lines.length > 0 ? lines.join("\n\n") : title;

  return {
    seq: event.seq,
    ts,
    actor,
    kind,
    target,
    title,
    bodyMarkdown,
  };
}

function necromancerMascotState(state: CryptFoldState, mergedTasks: number): MascotState {
  const phase = state.runView.phase;
  if (phase === "unknown" || phase === "queued") return "idle";
  if (phase === "done") {
    const outcome = state.runView.outcome?.toLowerCase() ?? null;
    if (
      outcome === "failed" ||
      outcome === "error" ||
      outcome === "killed" ||
      outcome === "cancelled" ||
      outcome === "not_resurrected"
    ) {
      return "failed";
    }
    if (outcome === "partial") {
      return mergedTasks > 0 ? "done" : "failed";
    }
    return "done";
  }
  if (state.runView.paused) return "idle";
  return "working";
}

function finalizeCryptMap(state: CryptFoldState): CryptMap {
  const pending = pendingApprovals(state.runView);
  const open = openAsks(state.runView);
  const needsYouSkeletonIds = new Set<string>();
  for (const a of pending) {
    if (a.skeletonId) needsYouSkeletonIds.add(a.skeletonId);
  }
  for (const a of open) {
    if (a.skeletonId) needsYouSkeletonIds.add(a.skeletonId);
  }

  const residents: Resident[] = [];
  const plotTaskIds = new Set<string>(state.taskOrder);
  const residentsByTask = new Map<string, Resident[]>();
  const staffResidents: Resident[] = [];
  const groups: RosterGroups = {
    active: [],
    needsYou: [],
    stalled: [],
    standingBy: [],
    retired: [],
  };

  for (const id of state.skeletonOrder) {
    const extra = state.skeletonExtras.get(id)!;
    const runSkeleton = state.runView.skeletons.find((s) => s.skeletonId === id);
    if (!runSkeleton) continue;

    const hasNeedsYou = needsYouSkeletonIds.has(id);
    const { retired, mascotState, taskId } = resolveResidentStatus(
      state,
      runSkeleton,
      extra,
      hasNeedsYou
    );
    const lastEv = extra.lastEvent;

    const resident: Resident = {
      id,
      skeletonId: extra.skeletonId,
      sessionId: extra.sessionId ?? runSkeleton.sessionId ?? null,
      role: extra.explicitRole,
      mascotState,
      retired,
      modelId: extra.raisedModelId,
      taskId,
      lastEventSeq: lastEv ? lastEv.seq : null,
      lastSummary: lastEv ? safeSummarize(lastEv) : null,
    };

    residents.push(resident);
    // A resident belongs to a task plot only when that task is in the current
    // Pact (plots are built from taskOrder); otherwise it lives on the staff plot.
    if (taskId && plotTaskIds.has(taskId) && state.taskMeta.has(taskId)) {
      const list = residentsByTask.get(taskId) ?? [];
      list.push(resident);
      residentsByTask.set(taskId, list);
    } else {
      staffResidents.push(resident);
    }

    const row: RosterRow = { ...resident };
    if (resident.retired) {
      groups.retired.push(row);
    } else if (isSkeletonStalled(extra)) {
      groups.stalled.push(row);
    } else if (hasNeedsYou) {
      groups.needsYou.push(row);
    } else if (resident.mascotState === "working") {
      groups.active.push(row);
    } else {
      groups.standingBy.push(row);
    }
  }

  const plots: CryptPlot[] = [];
  let mergedTasks = 0;

  for (const taskId of state.taskOrder) {
    const meta = state.taskMeta.get(taskId)!;
    const runTask = state.runView.tasks.find((t) => t.taskId === taskId);
    const recordedState =
      state.taskStateAtSeq.get(taskId)?.state ?? runTask?.state?.toLowerCase() ?? null;
    const plotResidents = residentsByTask.get(taskId) ?? [];

    const hasWaitingResident = plotResidents.some((r) => needsYouSkeletonIds.has(r.id));
    let status: PlotStatus = "pending";
    if (recordedState === "skipped") {
      status = "skipped";
    } else if (recordedState === "merged") {
      status = "merged";
      mergedTasks += 1;
    } else if (
      recordedState === "rejected" ||
      recordedState === "failed" ||
      recordedState === "abandoned"
    ) {
      status = "rejected";
    } else if (
      hasWaitingResident ||
      recordedState === "blocked" ||
      recordedState === "awaiting_approval" ||
      recordedState === "waiting" ||
      recordedState === "in_review"
    ) {
      status = "waiting";
    } else if (
      recordedState === "running" ||
      recordedState === "working" ||
      recordedState === "done" ||
      plotResidents.some((r) => r.mascotState === "working")
    ) {
      status = "running";
    }

    plots.push({
      id: taskId,
      kind: "task",
      taskId,
      title: meta.title,
      role: meta.role,
      state: recordedState,
      merged: status === "merged" ? 1 : 0,
      total: 1,
      residents: plotResidents,
      status,
      ...(status === "skipped" &&
      /^superseded\b/i.test(
        // The recorded state may come from the run view when no task.state
        // event set it; its reason then comes from the same place.
        state.taskStateAtSeq.get(taskId)?.reason ?? runTask?.reason ?? ""
      )
        ? { superseded: true }
        : {}),
      wardenBadge: state.wardenBadges.get(taskId) ?? null,
    });
  }

  if (staffResidents.length > 0) {
    const runFinished = state.runView.phase === "done";
    const staffWaiting = staffResidents.some((r) => needsYouSkeletonIds.has(r.id));
    const staffRunning =
      !runFinished && staffResidents.some((r) => r.mascotState === "working");
    // The Staff plot (planner) is done once its work finished or the run
    // finished, never "Pending" after the run is done (Requirement 26 / UI).
    const staffDone =
      runFinished ||
      (staffResidents.length > 0 && staffResidents.every((r) => r.retired));
    plots.push({
      id: "staff",
      kind: "staff",
      taskId: null,
      title: null,
      role: null,
      state: null,
      merged: 0,
      total: 0,
      residents: staffResidents,
      status: staffWaiting
        ? "waiting"
        : staffRunning
        ? "running"
        : staffDone
        ? "merged"
        : "pending",
      wardenBadge: null,
    });
  }

  const edges: CryptEdge[] = [];
  const minWindowIndex = state.appliedCount - RECENT_EDGE_WINDOW;
  for (const entry of state.recentMessageEdges) {
    if (entry.appliedIndex >= minWindowIndex) {
      edges.push(entry.edge);
    }
  }
  for (const a of pending) {
    if (a.skeletonId) {
      edges.push({ kind: "waiting", from: a.skeletonId, to: "owner", seq: a.seq });
    }
  }
  for (const a of open) {
    if (a.skeletonId) {
      edges.push({ kind: "waiting", from: a.skeletonId, to: "owner", seq: a.seq });
    }
  }
  for (const edge of state.persistentPlotEdges.values()) {
    edges.push(edge);
  }

  const phase = state.runView.phase === "unknown" ? null : state.runView.phase;
  const pinned: NecromancerRow = {
    id: "necromancer",
    role: "necromancer",
    taskId: null,
    mascotState: necromancerMascotState(state, mergedTasks),
    modelId: null,
    lastEventSeq: state.necromancerLastEvent ? state.necromancerLastEvent.seq : null,
    lastSummary: state.necromancerLastEvent ? safeSummarize(state.necromancerLastEvent) : null,
  };

  return {
    altar: {
      phase,
      mergedTasks,
      totalTasks: state.taskOrder.length,
      lastEventSeq: state.lastEventSeq,
    },
    plots,
    edges,
    roster: {
      pinned,
      groups,
    },
    current: buildCurrentEventDetail(state.currentRawEvent),
  };
}

function finalizeChannelGraph(state: CryptFoldState): ChannelGraph {
  const edges: ChannelEdge[] = state.channelEdgeOrder.map((key) => {
    const acc = state.channelEdges.get(key)!;
    return {
      from: acc.from,
      to: acc.to,
      kind: acc.kind,
      count: acc.count,
      firstSeq: acc.firstSeq,
      lastSeq: acc.lastSeq,
    };
  });

  const interactedSet = new Set<string>();
  for (const e of edges) {
    interactedSet.add(e.from);
    interactedSet.add(e.to);
  }

  const nodes: ChannelNode[] = [
    {
      id: "necromancer",
      role: "necromancer",
      taskId: null,
      label: "Necromancer",
      retired: state.runView.phase === "done",
      interacted: interactedSet.has("necromancer"),
    },
    {
      id: "owner",
      role: "owner",
      taskId: null,
      label: "You",
      retired: false,
      interacted: interactedSet.has("owner"),
    },
  ];

  const addedIds = new Set<string>(["necromancer", "owner"]);
  const pending = pendingApprovals(state.runView);
  const open = openAsks(state.runView);
  const needsYouIds = new Set<string>();
  for (const a of pending) {
    if (a.skeletonId) needsYouIds.add(a.skeletonId);
  }
  for (const a of open) {
    if (a.skeletonId) needsYouIds.add(a.skeletonId);
  }

  for (const id of state.channelNodeOrder) {
    if (addedIds.has(id)) continue;
    if (id === "warden") {
      addedIds.add("warden");
      nodes.push({
        id: "warden",
        role: "warden",
        taskId: null,
        label: "Warden",
        retired: false,
        interacted: interactedSet.has("warden"),
      });
      continue;
    }
    const extra = state.skeletonExtras.get(id);
    const runSkeleton = state.runView.skeletons.find((s) => s.skeletonId === id);
    if (!extra || !runSkeleton) continue;
    const { retired, taskId } = resolveResidentStatus(
      state,
      runSkeleton,
      extra,
      needsYouIds.has(id)
    );
    addedIds.add(id);
    nodes.push({
      id,
      role: extra.explicitRole,
      taskId,
      label: extra.explicitRole ?? id,
      retired,
      interacted: interactedSet.has(id),
    });
  }

  return {
    nodes,
    edges,
    current: state.currentChannelEdge ? { ...state.currentChannelEdge } : null,
  };
}

function foldEventsUpTo(events: readonly unknown[], cursor: number): CryptFoldState {
  const clamped = clampCursor(events.length, cursor);
  const state = createInitialCryptFoldState();
  for (let i = 0; i < clamped; i++) {
    stepCryptFold(state, events[i]);
  }
  return state;
}

function foldFromIndex(index: CryptMapIndex, cursor: number): CryptFoldState {
  const clamped = clampCursor(index.events.length, cursor);
  const checkpoints = index.checkpoints;
  let chosen = checkpoints[0];
  let lo = 0;
  let hi = checkpoints.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (checkpoints[mid].cursor <= clamped) {
      chosen = checkpoints[mid];
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  const state = cloneCryptFoldState(chosen.state);
  for (let i = chosen.cursor; i < clamped; i++) {
    stepCryptFold(state, index.events[i]);
  }
  return state;
}

export function createCryptMapIndex(
  events: readonly unknown[],
  checkpointEvery = 50
): CryptMapIndex {
  const step = Number.isFinite(checkpointEvery) && checkpointEvery >= 1
    ? Math.floor(checkpointEvery)
    : 50;
  const copy = events.slice();
  const checkpoints: Array<{ cursor: number; state: CryptFoldState }> = [];
  const state = createInitialCryptFoldState();

  for (let i = 0; i <= copy.length; i++) {
    if (i % step === 0) {
      checkpoints.push({ cursor: i, state: cloneCryptFoldState(state) });
    }
    if (i < copy.length) {
      stepCryptFold(state, copy[i]);
    }
  }

  return {
    events: copy,
    checkpointEvery: step,
    checkpoints,
  };
}

export function buildCryptMap(events: readonly unknown[], cursor: number): CryptMap {
  return finalizeCryptMap(foldEventsUpTo(events, cursor));
}

export function buildCryptMapAt(index: CryptMapIndex, cursor: number): CryptMap {
  return finalizeCryptMap(foldFromIndex(index, cursor));
}

export function buildChannelGraph(events: readonly unknown[], cursor: number): ChannelGraph {
  return finalizeChannelGraph(foldEventsUpTo(events, cursor));
}

export function buildChannelGraphAt(index: CryptMapIndex, cursor: number): ChannelGraph {
  return finalizeChannelGraph(foldFromIndex(index, cursor));
}

export function pulseFor(events: readonly unknown[], cursor: number): CryptPulse | null {
  return foldEventsUpTo(events, cursor).lastPulse;
}

export function pulseForAt(index: CryptMapIndex, cursor: number): CryptPulse | null {
  return foldFromIndex(index, cursor).lastPulse;
}
