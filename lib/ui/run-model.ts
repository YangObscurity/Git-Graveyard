// Shared run view-model for the UI.
//
// Every screen that shows a live or recorded run (Tomb exhume panel, Pact,
// Legion, nav) derives its state from the run's event log through this one
// reducer, so the screens cannot disagree about phase, queue position,
// approvals or commands.
//
// The field names read here are the ones the backend writes (see the emitters
// in lib/exhume, lib/lifecycle, lib/gateway, lib/supervisor, lib/orchestrator
// and app/api). Nothing in this module invents a value: a field that no event
// reported stays null or empty.

export interface RunEvent {
  seq: number;
  ts?: number;
  kind: string;
  actor?: string;
  data?: Record<string, unknown> | null;
  skeletonId?: string | null;
  taskId?: string | null;
  attempt?: number | null;
}

export type RunPhaseView =
  | "unknown"
  | "queued"
  | "exhume"
  | "plan"
  | "pact_review"
  | "legion"
  | "final_check"
  | "report"
  | "done";

const KNOWN_PHASES: readonly RunPhaseView[] = [
  "queued",
  "exhume",
  "plan",
  "pact_review",
  "legion",
  "final_check",
  "report",
  "done",
];

export interface RunCommand {
  id: string;
  seq: number;
  step?: string;
  command: string;
  status: "running" | "passed" | "failed" | string;
  skeletonId?: string;
  exitCode?: number | null;
  durationMs?: number;
  output?: string;
  errorExcerpt?: string;
  logRef?: string;
  timedOut?: boolean;
  oomKilled?: boolean;
  reason?: string;
  ruleId?: string;
}

export interface RunCertificateMeta {
  baseSha: string | null;
  healthy: boolean;
  primaryLanguage?: string | null;
  packageManager?: string | null;
  failureClasses: string[];
  sha256: string | null;
  /** Event timestamp of the certificate; null if the event carried none. */
  recordedAt: number | null;
}

export interface RunSkeleton {
  skeletonId: string;
  role: string;
  state: string;
  taskIds: string[];
  attempt: number;
  sessionId?: string | null;
  modelId?: string | null;
  startedAt?: number | null;
  endedAt?: number | null;
  currentToolCall: {
    tool: string;
    toolCallId?: string;
    startedAt: number;
    args?: unknown;
  } | null;
  toolCallsCount: number;
  /** True once a `skeleton.tool_call` event was recorded for this Skeleton. */
  toolCallsRecorded?: boolean;
  logs: string[];
  elapsedSeconds: number;
  credits: number | null;
  worktree: string;
  candidateSha256?: string | null;
  verdict?: string | null;
  /**
   * Recorded recovery outcome after a crash/respawn: "resumed" when the same
   * session was reattached, "restarted" when the Skeleton began again from its
   * last commit. Null until a recovery event reports one.
   */
  recoveryOutcome?: "resumed" | "restarted" | null;
  lastEvent: {
    seq?: number;
    kind?: string;
    ts?: number;
    actor?: string;
    data?: unknown;
  } | null;
}

export interface RunApproval {
  approvalId: string;
  seq: number;
  command: string;
  cwd?: string;
  riskClass?: string;
  reason?: string;
  skeletonId?: string;
  expiresAt?: number;
  candidateSha256?: string;
  grimoireSummary?: string;
  status: "pending" | "resolved";
  resolution?: string;
}

export interface RunAsk {
  askId: string;
  seq: number;
  question: string;
  options?: string[];
  skeletonId?: string;
  taskId?: string;
  /** Recorded ask kind (e.g. `push_confirm`), when the event reported one. */
  kind?: string;
  /** Recorded deadline timestamp in ms for the question, when one was reported. */
  expiresAt?: number;
  status: "open" | "answered";
  answer?: string;
}

export interface RunTask {
  taskId: string;
  state: string;
  attempt?: number;
  summary?: string;
  /** Task IDs this task depends on, when the run recorded them. */
  dependencies?: string[];
  /** Warden verdict for the task: "approve" | "reject" | a pending marker. */
  verdict?: string | null;
  /**
   * True when the task failed specifically because the HITL continuation cap was
   * reached; its open asks are the recorded explanation and stay visible.
   */
  hitlExhausted?: boolean;
  /** Reason recorded with the task's latest state (for example "Superseded by T4"). */
  reason?: string;
}

export interface RunChannelEntry {
  id: string;
  seq: number;
  ts: number;
  kind: string;
  type: "decision" | "ask" | "approval" | "message";
  title?: string;
  text: string;
  actor?: string;
  skeletonId?: string;
  refs?: string[];
  options?: string[];
  answered?: boolean;
  askId?: string;
  approvalId?: string;
  /** Task a verdict or approval refers to, when the event recorded one. */
  taskId?: string;
}

export interface RunArtifact {
  kind: string;
  path: string;
  sha256?: string;
  byteSize?: number;
}

export interface RunView {
  /** Sequence numbers already applied. Makes the reducer idempotent. */
  seen: ReadonlySet<number>;
  lastSeq: number;
  /** Timestamp of the latest event applied so far; null when no event carried ts. */
  lastEventTs: number | null;
  phase: RunPhaseView;
  outcome: string | null;
  outcomeReason: string | null;
  paused: boolean;
  queuePosition: number | null;
  /** Timestamp of the first event that showed the run had left the queue. */
  startedAt: number | null;
  endedAt: number | null;
  commands: RunCommand[];
  certificate: RunCertificateMeta | null;
  pact: { version: number | null; approved: boolean };
  /** Budget ceilings recorded with the approved Pact; null until approved. */
  caps: Record<string, unknown> | null;
  /** Budget percentages recorded by `budget.update` events (`data.percent`). */
  budgetPercents: Record<string, number>;
  /** Latest recorded `budget.update` percent, or null when none was recorded. */
  latestBudgetPercent: { dimension?: string; percent: number } | null;
  skeletons: RunSkeleton[];
  tasks: RunTask[];
  approvals: RunApproval[];
  asks: RunAsk[];
  channel: RunChannelEntry[];
  toolCalls: number;
  /** True once any `skeleton.tool_call` was recorded; false shows no fake zero. */
  toolCallsRecorded: boolean;
  latestToolCall: { tool: string; skeletonId?: string; args?: unknown } | null;
  recovering: boolean;
  error: string | null;
  finalCheck: {
    passed: boolean;
    installPassed?: boolean;
    buildPassed?: boolean;
    testsPassed?: boolean;
    hasTests?: boolean;
  } | null;
  artifacts: RunArtifact[];
}

const MAX_SKELETON_LOG_LINES = 50;

// Written by the skeleton action route when the user steers a Skeleton. They
// update an existing card; they never create one.
const USER_SKELETON_ACTIONS: ReadonlySet<string> = new Set([
  "skeleton.interrupted",
  "skeleton.reraised",
  "skeleton.laid_to_rest",
  "skeleton.instruction",
  "warden.focus_added",
]);

export function createRunView(): RunView {
  return {
    seen: new Set<number>(),
    lastSeq: 0,
    lastEventTs: null,
    phase: "unknown",
    outcome: null,
    outcomeReason: null,
    paused: false,
    queuePosition: null,
    startedAt: null,
    endedAt: null,
    commands: [],
    certificate: null,
    pact: { version: null, approved: false },
    caps: null,
    budgetPercents: {},
    latestBudgetPercent: null,
    skeletons: [],
    tasks: [],
    approvals: [],
    asks: [],
    channel: [],
    toolCalls: 0,
    toolCallsRecorded: false,
    latestToolCall: null,
    recovering: false,
    error: null,
    finalCheck: null,
    artifacts: [],
  };
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function strList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out = value.filter((v): v is string => typeof v === "string");
  return out.length > 0 ? out : undefined;
}

function asPhase(value: unknown): RunPhaseView | undefined {
  return typeof value === "string" &&
    (KNOWN_PHASES as readonly string[]).includes(value)
    ? (value as RunPhaseView)
    : undefined;
}

function commandLineOf(data: Record<string, unknown>): string | undefined {
  const line = str(data.commandLine) ?? str(data.command) ?? str(data.cmd);
  if (line) return line;
  const argv = Array.isArray(data.argv) ? data.argv : data.command;
  if (Array.isArray(argv) && argv.length > 0) {
    return argv.map((part) => String(part)).join(" ");
  }
  return undefined;
}

function answerText(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (value === undefined || value === null) return undefined;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/** Working copy: fresh containers, so applying events never mutates `view`. */
type Draft = Omit<RunView, "seen"> & { seen: Set<number> };

function toDraft(view: RunView): Draft {
  return {
    ...view,
    seen: new Set(view.seen),
    commands: view.commands.map((c) => ({ ...c })),
    pact: { ...view.pact },
    budgetPercents: { ...view.budgetPercents },
    latestBudgetPercent: view.latestBudgetPercent ? { ...view.latestBudgetPercent } : null,
    skeletons: view.skeletons.map((s) => ({ ...s })),
    tasks: view.tasks.map((t) => ({ ...t })),
    approvals: view.approvals.map((a) => ({ ...a })),
    asks: view.asks.map((a) => ({ ...a })),
    channel: view.channel.map((c) => ({ ...c })),
    artifacts: view.artifacts.slice(),
  };
}

function setPhase(
  draft: Draft,
  phase: RunPhaseView,
  ts: number | undefined,
  promoteStoppedOnSuccess = false
) {
  draft.phase = phase;
  if (phase !== "queued" && phase !== "unknown" && draft.startedAt === null) {
    draft.startedAt = ts ?? null;
  }
  if (phase === "done" && draft.endedAt === null) {
    draft.endedAt = ts ?? null;
  }
  if (phase === "done") {
    settleActiveSkeletons(draft, promoteStoppedOnSuccess, ts);
  }
}

/** Skeleton states that mean "still waiting or working"; failed and laid-to-rest states are kept. */
const ACTIVE_SKELETON_STATES = new Set([
  "starting",
  "running",
  "working",
  "auditing",
  "recovering",
  "awaiting_approval",
  "blocked",
]);

const TERMINAL_SKELETON_STATES = new Set([
  "completed",
  "done",
  "merged",
  "failed",
  "error",
  "stopped",
  "laid_to_rest",
  "abandoned",
  "rejected",
  "retired",
]);

/**
 * Task states that mean the task is genuinely over. `rejected` is deliberately
 * absent: a rejected task is retried, so asks raised by its still-live Skeleton
 * must stay actionable until the retry actually gives up.
 */
const TERMINAL_TASK_STATES = new Set([
  "merged",
  "failed",
  "abandoned",
  "skipped",
  "superseded",
]);

const SUCCESSFUL_RUN_OUTCOMES = new Set([
  "resurrected",
  "resurrected_build_only",
  "healthy_already",
]);

function hasAllTasksMerged(draft: Draft, skeleton: RunSkeleton): boolean {
  return (
    skeleton.taskIds.length > 0 &&
    skeleton.taskIds.every(
      (id) => draft.tasks.find((t) => t.taskId === id)?.state === "merged"
    )
  );
}

/**
 * A concluded run has no live Skeletons: settle still-active ones according
 * to the run outcome (completed on success, stopped on failure/cancellation).
 */
function settleActiveSkeletons(
  draft: Draft,
  promoteStoppedOnSuccess = false,
  ts?: number
) {
  const outcome = draft.outcome?.toLowerCase() ?? null;
  const succeeded = outcome !== null && SUCCESSFUL_RUN_OUTCOMES.has(outcome);
  const isPartial = outcome === "partial";
  for (const skeleton of draft.skeletons) {
    const state = skeleton.state.toLowerCase();
    const shouldComplete = succeeded || (isPartial && hasAllTasksMerged(draft, skeleton));
    const canPromoteStopped = promoteStoppedOnSuccess && state === "stopped" && shouldComplete;
    if (!ACTIVE_SKELETON_STATES.has(state) && !canPromoteStopped) continue;
    skeleton.state = shouldComplete ? "completed" : "stopped";
    skeleton.currentToolCall = null;
    if (skeleton.endedAt == null) {
      skeleton.endedAt = ts ?? draft.endedAt ?? skeleton.lastEvent?.ts ?? null;
    }
  }
}

/**
 * A `pact.drafted` event written by the Planner ends the Planner Skeleton that
 * produced it. Recorded live runs emit only `skeleton.raised` for the planner
 * (seq 17, 62, 108) and never a later event, so without this its card shows
 * "[RUN] running" for the whole run. The most recent still-active planner raised
 * before the draft is marked done at the draft's timestamp.
 */
function finishPlannerSkeleton(draft: Draft, ts: number | undefined) {
  for (let i = draft.skeletons.length - 1; i >= 0; i--) {
    const skeleton = draft.skeletons[i];
    if (skeleton.role.toLowerCase() !== "planner") continue;
    if (!ACTIVE_SKELETON_STATES.has(skeleton.state.toLowerCase())) continue;
    // Only a planner raised before this event (a re-plan draft must not close a
    // later planner that has not started yet).
    if (
      typeof ts === "number" &&
      typeof skeleton.startedAt === "number" &&
      skeleton.startedAt > ts
    ) {
      continue;
    }
    skeleton.state = "done";
    skeleton.currentToolCall = null;
    if (skeleton.endedAt == null) {
      skeleton.endedAt = ts ?? skeleton.lastEvent?.ts ?? null;
    }
    return;
  }
}

function setOutcome(draft: Draft, data: Record<string, unknown>) {
  const outcome = str(data.outcome);
  if (!outcome) return;
  draft.outcome = outcome;
  const reason = str(data.reason);
  if (reason) draft.outcomeReason = reason;
  if (outcome === "error") {
    draft.error =
      str(data.error) ??
      str(data.message) ??
      reason ??
      "The run ended with an error.";
  }
}

function upsertTask(
  draft: Draft,
  taskId: string,
  patch: Partial<Omit<RunTask, "taskId">>
) {
  const existing = draft.tasks.find((t) => t.taskId === taskId);
  if (existing) {
    Object.assign(existing, patch);
  } else {
    draft.tasks.push({ taskId, state: "pending", ...patch });
  }
}

function touchSkeleton(
  draft: Draft,
  skeletonId: string,
  event: RunEvent,
  data: Record<string, unknown>
): RunSkeleton {
  let skeleton = draft.skeletons.find((s) => s.skeletonId === skeletonId);
  const ts = num(event.ts);
  if (!skeleton) {
    skeleton = {
      skeletonId,
      role: str(data.role) ?? str(data.agent) ?? "skeleton",
      state: "starting",
      taskIds: [],
      attempt: 1,
      sessionId: str(data.sessionId) ?? null,
      modelId: str(data.modelId) ?? str(data.model) ?? null,
      startedAt: ts ?? null,
      endedAt: null,
      currentToolCall: null,
      toolCallsCount: 0,
      logs: [],
      elapsedSeconds: 0,
      credits: null,
      worktree: str(data.worktreeRoot) ?? str(data.worktree) ?? skeletonId,
      recoveryOutcome: null,
      lastEvent: null,
    };
    draft.skeletons.push(skeleton);
  } else if (skeleton.startedAt == null && ts !== undefined) {
    skeleton.startedAt = ts;
  }

  skeleton.lastEvent = {
    seq: event.seq,
    kind: event.kind,
    ts: event.ts,
    actor: event.actor,
    data: event.data ?? undefined,
  };

  const taskId = str(event.taskId) ?? str(data.taskId);
  if (taskId && !skeleton.taskIds.includes(taskId)) {
    skeleton.taskIds = [...skeleton.taskIds, taskId];
  }
  const attempt = num(event.attempt) ?? num(data.attempt);
  if (attempt !== undefined) skeleton.attempt = attempt;

  const candidate = str(data.candidateSha256);
  if (candidate) skeleton.candidateSha256 = candidate;
  const verdict = str(data.verdict);
  if (verdict) skeleton.verdict = verdict;

  return skeleton;
}

function applyOne(draft: Draft, event: RunEvent) {
  const kind = event.kind;
  const data: Record<string, unknown> =
    event.data && typeof event.data === "object" ? event.data : {};
  const ts = num(event.ts);
  const skeletonId = str(event.skeletonId) ?? str(data.skeletonId);

  switch (kind) {
    case "run.queued":
    case "run.queue_position": {
      const position = num(data.queuePosition) ?? num(data.position);
      if (position !== undefined) draft.queuePosition = position;
      // A late queue update must not pull a started run back into the queue.
      if (draft.phase === "unknown") setPhase(draft, "queued", ts);
      break;
    }

    case "run.started": {
      if (draft.phase === "unknown" || draft.phase === "queued") {
        setPhase(draft, "exhume", ts);
      }
      break;
    }

    case "run.phase": {
      const phase = asPhase(data.phase) ?? asPhase(data.to);
      const hadNoOutcome = draft.outcome === null;
      setOutcome(draft, data);
      if (phase) setPhase(draft, phase, ts, hadNoOutcome && draft.outcome !== null);
      break;
    }

    case "run.clock": {
      // Pause and resume are recorded as run.clock with an action.
      if (data.action === "pause") draft.paused = true;
      if (data.action === "resume") draft.paused = false;
      break;
    }

    case "run.done": {
      const hadNoOutcome = draft.outcome === null;
      setOutcome(draft, data);
      setPhase(draft, "done", ts, hadNoOutcome && draft.outcome !== null);
      draft.paused = false;
      break;
    }

    case "admin.kill": {
      draft.outcome = "killed";
      setPhase(draft, "done", ts);
      break;
    }

    case "system.worker_restart": {
      draft.recovering = true;
      break;
    }

    case "command.started": {
      const command = commandLineOf(data);
      if (!command) break;
      if (draft.phase === "unknown" || draft.phase === "queued") {
        setPhase(draft, "exhume", ts);
      }
      // logRef is unique per command run; the same start recorded twice is one row.
      const logRef = str(data.logRef);
      if (logRef && draft.commands.some((row) => row.logRef === logRef)) break;
      draft.commands.push({
        id: `cmd-${event.seq}`,
        seq: event.seq,
        step: str(data.step),
        command,
        status: "running",
        ...(skeletonId ? { skeletonId } : {}),
        ...(logRef ? { logRef } : {}),
      });
      break;
    }

    case "command.result": {
      const command = commandLineOf(data);
      if (!command) break;
      const step = str(data.step);
      const exitCode = num(data.exitCode);
      const reported = str(data.status);
      const status =
        reported ??
        (exitCode === undefined ? "failed" : exitCode === 0 ? "passed" : "failed");
      const result: Omit<RunCommand, "id" | "seq"> = {
        step,
        command,
        status,
        exitCode: exitCode ?? null,
        durationMs: num(data.durationMs),
        output: str(data.stdoutTail) ?? str(data.output) ?? str(data.stdout),
        errorExcerpt:
          str(data.stderrTail) ?? str(data.errorExcerpt) ?? str(data.stderr),
        logRef: str(data.logRef),
        timedOut: data.timedOut === true,
        oomKilled: data.oomKilled === true,
        reason: str(data.reason),
        ruleId: str(data.ruleId),
      };
      // Pair by logRef first: it identifies one command run. A second result for
      // a row that already finished is a duplicate record and is ignored.
      if (result.logRef) {
        const sameRun = draft.commands.find((row) => row.logRef === result.logRef);
        if (sameRun && sameRun.status !== "running") break;
        if (sameRun) {
          Object.assign(sameRun, result);
          break;
        }
      }
      // Otherwise pair with the most recent still-running row for the same command.
      let open: RunCommand | undefined;
      for (let i = draft.commands.length - 1; i >= 0; i--) {
        const row = draft.commands[i];
        if (row.status === "running" && row.command === command) {
          open = row;
          break;
        }
      }
      if (open) {
        Object.assign(open, result);
      } else {
        draft.commands.push({ id: `cmd-${event.seq}`, seq: event.seq, ...result });
      }
      break;
    }

    case "command.refused": {
      const command = commandLineOf(data) ?? "command";
      const reason = str(data.reason);
      draft.channel.push({
        id: `chan-${event.seq}`,
        seq: event.seq,
        ts: ts ?? 0,
        kind,
        type: "message",
        title: "Command refused",
        text: reason ? `${command} (${reason})` : command,
        actor: event.actor,
        skeletonId,
      });
      break;
    }

    case "exhume.certificate": {
      const primaryLanguage = str(data.primaryLanguage);
      const packageManager = str(data.packageManager);
      draft.certificate = {
        baseSha: str(data.baseSha) ?? null,
        healthy: data.healthy === true,
        ...(primaryLanguage !== undefined ? { primaryLanguage } : {}),
        ...(packageManager !== undefined ? { packageManager } : {}),
        failureClasses: strList(data.failureClasses) ?? [],
        sha256: str(data.sha256) ?? null,
        recordedAt: ts ?? null,
      };
      break;
    }

    case "pact.revision":
    case "pact.edited": {
      const version = num(data.pactVersion) ?? num(data.version);
      if (version !== undefined) draft.pact.version = version;
      break;
    }

    case "pact.approved": {
      const version = num(data.pactVersion);
      if (version !== undefined) draft.pact.version = version;
      draft.pact.approved = true;
      if (data.caps && typeof data.caps === "object") {
        draft.caps = data.caps as Record<string, unknown>;
      } else if (data.budget && typeof data.budget === "object") {
        draft.caps = data.budget as Record<string, unknown>;
      }
      // The Pact approval is a recorded approval: list it in the channel so a
      // finished run does not claim nothing was ever approved.
      const approvedTaskIds = strList(data.approvedTaskIds);
      draft.channel.push({
        id: `chan-${event.seq}`,
        seq: event.seq,
        ts: ts ?? 0,
        kind,
        type: "decision",
        title: "Pact Approved",
        text:
          approvedTaskIds && approvedTaskIds.length > 0
            ? `Pact approved: ${approvedTaskIds.join(", ")}`
            : "Pact approved",
        actor: event.actor ?? "Owner",
      });
      break;
    }

    case "pact.drafted":
    case "pact.revised": {
      // The Planner's draft/revision ends the Planner Skeleton that produced it
      // (see finishPlannerSkeleton). Other actors (e.g. the Necromancer) do not.
      if ((event.actor ?? "").toLowerCase() === "planner") {
        finishPlannerSkeleton(draft, ts);
      }
      break;
    }

    case "task.state": {
      const taskId = str(event.taskId) ?? str(data.taskId);
      if (!taskId) break;
      const state = str(data.state) ?? str(data.status) ?? "pending";
      const reason = str(data.reason);
      // A task that failed specifically on the HITL continuation cap keeps its
      // open asks visible as the explanation for the failure.
      const hitlExhausted =
        state.toLowerCase() === "failed" &&
        typeof reason === "string" &&
        reason.includes("Exceeded maximum HITL continuation turns");
      upsertTask(draft, taskId, {
        state,
        ...(num(event.attempt) !== undefined ? { attempt: num(event.attempt) } : {}),
        ...(str(data.summary) ? { summary: str(data.summary) } : {}),
        ...(strList(data.dependencies) ? { dependencies: strList(data.dependencies) } : {}),
        ...(str(data.verdict) ?? str(data.wardenVerdict)
          ? { verdict: str(data.verdict) ?? str(data.wardenVerdict) ?? null }
          : {}),
        ...(hitlExhausted ? { hitlExhausted: true } : {}),
        ...(reason ? { reason } : {}),
      });
      // A later state without a reason clears an older one.
      if (!reason) {
        const task = draft.tasks.find((t) => t.taskId === taskId);
        if (task) delete task.reason;
      }
      break;
    }

    case "task.merged": {
      const taskId = str(event.taskId) ?? str(data.taskId);
      if (!taskId) break;
      // A merged task was approved by the Warden: the merge only happens after
      // an approve verdict. Never leave the badge "pending" on a merged task.
      upsertTask(draft, taskId, {
        state: "merged",
        ...(num(event.attempt) !== undefined ? { attempt: num(event.attempt) } : {}),
        verdict: "approve",
      });
      break;
    }

    case "verdict": {
      const taskId = str(event.taskId) ?? str(data.taskId) ?? str(data.target);
      const verdict = str(data.verdict);
      if (taskId) {
        upsertTask(draft, taskId, verdict ? { verdict } : {});
      }
      // Prefer an explicit skeletonId on the verdict event; otherwise pick the
      // most recently raised Skeleton carrying the task so retried tasks update
      // the current attempt rather than a retired earlier Skeleton.
      const candidate = str(data.candidateSha256);
      let owner = skeletonId
        ? draft.skeletons.find((s) => s.skeletonId === skeletonId)
        : undefined;
      if (!owner && taskId) {
        for (let i = draft.skeletons.length - 1; i >= 0; i--) {
          if (draft.skeletons[i].taskIds.includes(taskId)) {
            owner = draft.skeletons[i];
            break;
          }
        }
      }
      if (owner) {
        if (candidate) owner.candidateSha256 = candidate;
        if (verdict) owner.verdict = verdict;
      }
      const verdictLower = verdict?.toLowerCase();
      const verdictTitle =
        verdictLower === "approve" || verdictLower === "approved"
          ? "Warden Approved"
          : verdictLower === "reject" ||
            verdictLower === "rejected" ||
            verdictLower === "changes_requested" ||
            verdictLower === "deny" ||
            verdictLower === "denied"
          ? "Warden Rejected"
          : "Warden Verdict";
      draft.channel.push({
        id: `chan-${event.seq}`,
        seq: event.seq,
        ts: ts ?? 0,
        kind,
        type: "decision",
        title: verdictTitle,
        text: taskId
          ? `${taskId}: ${verdict ?? "verdict recorded"}`
          : verdict ?? "Verdict recorded",
        actor: event.actor ?? "Warden",
        skeletonId: owner?.skeletonId,
        ...(taskId ? { taskId } : {}),
      });
      break;
    }

    case "approval.requested": {
      const approvalId = str(data.approvalId);
      if (!approvalId) break;
      const existing = draft.approvals.find((a) => a.approvalId === approvalId);
      if (existing?.status === "resolved") break;
      const approval: RunApproval = {
        approvalId,
        seq: event.seq,
        command: commandLineOf(data) ?? "(command not recorded)",
        cwd: str(data.cwd),
        riskClass: str(data.riskClass),
        reason: str(data.reason) ?? str(data.summary) ?? str(data.detail),
        skeletonId,
        expiresAt: num(data.expiresAt),
        candidateSha256: str(data.candidateSha256),
        grimoireSummary: str(data.grimoireSummary),
        status: "pending",
      };
      // approvalId is unique per request; a second record of the same request
      // refreshes the approval but must not add a second channel entry.
      draft.approvals = [
        ...draft.approvals.filter((a) => a.approvalId !== approvalId),
        approval,
      ];
      if (existing !== undefined) break;
      draft.channel.push({
        id: `chan-${event.seq}`,
        seq: event.seq,
        ts: ts ?? 0,
        kind,
        type: "approval",
        title: "Approval Requested",
        text: `Command needs approval: ${approval.command}`,
        actor: event.actor,
        skeletonId,
        approvalId,
      });
      break;
    }

    case "approval.resolved": {
      const approvalId = str(data.approvalId);
      if (!approvalId) break;
      const decision = str(data.decision) ?? "resolved";
      const approval = draft.approvals.find((a) => a.approvalId === approvalId);
      const alreadyResolved =
        (approval?.status === "resolved" && approval.resolution !== "denied (expired)") ||
        draft.channel.some(
          (c) => c.kind === "approval.resolved" && c.approvalId === approvalId
        );
      if (approval) {
        approval.status = "resolved";
        approval.resolution = decision;
      }
      if (alreadyResolved) break;
      draft.channel.push({
        id: `chan-${event.seq}`,
        seq: event.seq,
        ts: ts ?? 0,
        kind,
        type: "approval",
        title: "Approval Resolved",
        text: `${approval?.command ?? approvalId}: ${decision}`,
        actor: event.actor,
        skeletonId,
        approvalId,
      });
      break;
    }

    case "ask.raised": {
      const askId = str(data.askId);
      const question =
        str(data.question) ?? str(data.text) ?? str(data.prompt);
      if (!askId || !question) break;
      const options = strList(data.options);
      const askKind = str(data.kind);
      draft.asks = [
        ...draft.asks.filter((a) => a.askId !== askId),
        {
          askId,
          seq: event.seq,
          question,
          options,
          skeletonId,
          taskId: str(event.taskId) ?? str(data.taskId),
          ...(askKind ? { kind: askKind } : {}),
          expiresAt: num(data.expiresAt),
          status: "open",
        },
      ];
      draft.channel.push({
        id: `chan-${event.seq}`,
        seq: event.seq,
        ts: ts ?? 0,
        kind,
        type: "ask",
        title: "Question Asked",
        text: question,
        actor: event.actor,
        skeletonId,
        options,
        askId,
        answered: false,
      });
      break;
    }

    case "ask.answered": {
      const askId = str(data.askId);
      if (!askId) break;
      const answer = answerText(data.answer);
      const ask = draft.asks.find((a) => a.askId === askId);
      if (ask) {
        ask.status = "answered";
        ask.answer = answer;
      }
      for (const entry of draft.channel) {
        if (entry.askId === askId) entry.answered = true;
      }
      draft.channel.push({
        id: `chan-${event.seq}`,
        seq: event.seq,
        ts: ts ?? 0,
        kind,
        type: "ask",
        title: "Question Answered",
        text: answer ?? "(answer not recorded)",
        actor: event.actor,
        skeletonId,
        askId,
        answered: true,
      });
      break;
    }

    case "necromancer.decision": {
      const action =
        str(data.decision) ?? str(data.text) ?? str(data.action);
      if (!action) break;
      const reason = str(data.reason);
      draft.channel.push({
        id: `chan-${event.seq}`,
        seq: event.seq,
        ts: ts ?? 0,
        kind,
        type: "decision",
        title: "Necromancer Decision",
        text: reason && reason !== action ? `${action}: ${reason}` : action,
        actor: "Necromancer",
        refs: strList(data.refs),
      });
      break;
    }

    case "progress.report":
    case "message.sent":
    case "message.delivered": {
      const text =
        str(data.summary) ?? str(data.text) ?? str(data.message);
      if (!text) break;
      const status = kind === "progress.report" ? str(data.status) : undefined;
      draft.channel.push({
        id: `chan-${event.seq}`,
        seq: event.seq,
        ts: ts ?? 0,
        kind,
        type: "message",
        text: status ? `${status}: ${text}` : text,
        actor: str(data.sender) ?? event.actor,
        skeletonId,
      });
      break;
    }

    case "final_check.result": {
      draft.finalCheck = {
        passed: data.passed === true,
        installPassed:
          typeof data.installPassed === "boolean" ? data.installPassed : undefined,
        buildPassed:
          typeof data.buildPassed === "boolean" ? data.buildPassed : undefined,
        testsPassed:
          typeof data.testsPassed === "boolean" ? data.testsPassed : undefined,
        hasTests: typeof data.hasTests === "boolean" ? data.hasTests : undefined,
      };
      break;
    }

    case "budget.update": {
      const percent = num(data.percent);
      const dimension = str(data.dimension);
      if (percent !== undefined) {
        const clamped = Math.max(0, Math.min(100, percent));
        if (dimension) {
          draft.budgetPercents[dimension] = clamped;
        }
        draft.latestBudgetPercent = { dimension, percent: clamped };
      }
      break;
    }

    case "artifact.ready": {
      const path = str(data.path);
      if (!path) break;
      draft.artifacts.push({
        kind: str(data.kind) ?? "artifact",
        path,
        sha256: str(data.sha256),
        byteSize: num(data.byteSize),
      });
      break;
    }

    default:
      break;
  }

  // Skeleton cards. Only skeleton.* events create a card; other events that
  // name an existing skeleton (approvals, task state, gate results) keep its
  // last-event line, candidate hash and verdict current.
  const skeletonExists =
    skeletonId !== undefined &&
    draft.skeletons.some((s) => s.skeletonId === skeletonId);

  if (skeletonId && USER_SKELETON_ACTIONS.has(kind)) {
    if (skeletonExists) {
      const skeleton = touchSkeleton(draft, skeletonId, event, data);
      let note: string | null = null;
      if (kind === "skeleton.interrupted") {
        skeleton.currentToolCall = null;
        note = "Tool call interrupted by user.";
      } else if (kind === "skeleton.reraised") {
        skeleton.state = "running";
        skeleton.endedAt = null;
        note = "Skeleton re-raised by user.";
      } else if (kind === "skeleton.laid_to_rest") {
        skeleton.state = "laid_to_rest";
        skeleton.endedAt = skeleton.endedAt ?? ts ?? null;
        skeleton.currentToolCall = null;
        note = "Skeleton laid to rest by user.";
      } else if (kind === "skeleton.instruction") {
        const instruction = str(data.instruction);
        note = instruction ? `Instruction sent: ${instruction}` : "Instruction sent.";
      } else if (kind === "warden.focus_added") {
        const focus = str(data.focus);
        note = focus ? `Review focus added: ${focus}` : "Review focus added.";
      }
      if (note) {
        skeleton.logs = [...skeleton.logs, note].slice(-MAX_SKELETON_LOG_LINES);
      }
    }
  } else if (skeletonId && !kind.startsWith("skeleton.") && skeletonExists) {
    touchSkeleton(draft, skeletonId, event, data);
  } else if (skeletonId && kind.startsWith("skeleton.")) {
    const skeleton = touchSkeleton(draft, skeletonId, event, data);
    // The backend records a crash respawn only as skeleton.state "recovering"
    // (FailureRecoveryHandler); there is no dedicated "recovered" event. The
    // outcome is therefore derived from what the Skeleton does next.
    const wasRecovering = skeleton.state === "recovering";

    if (kind === "skeleton.raised") {
      skeleton.role = str(data.role) ?? str(data.agent) ?? skeleton.role;
      skeleton.state = "running";
      skeleton.endedAt = null;
      if (skeleton.startedAt == null && ts !== undefined) {
        skeleton.startedAt = ts;
      }
      const sessionId = str(data.sessionId);
      if (sessionId) skeleton.sessionId = sessionId;
      const modelId = str(data.modelId) ?? str(data.model);
      if (modelId) skeleton.modelId = modelId;
      const worktree = str(data.worktreeRoot) ?? str(data.worktree);
      if (worktree) skeleton.worktree = worktree;
      if (wasRecovering) {
        // A fresh session was raised for a recovering Skeleton: it starts again
        // from the last commit in its kept worktree.
        markRecovered(skeleton, "restarted");
      }
    } else if (kind === "skeleton.state") {
      const next = str(data.state) ?? str(data.status) ?? skeleton.state;
      skeleton.state = next;
      if (TERMINAL_SKELETON_STATES.has(next.toLowerCase())) {
        skeleton.endedAt = skeleton.endedAt ?? ts ?? null;
      } else if (ACTIVE_SKELETON_STATES.has(next.toLowerCase())) {
        skeleton.endedAt = null;
      }
      if (wasRecovering && isActiveSkeletonState(next)) {
        // The recovering session became active again without a new raise:
        // the same session was reattached.
        markRecovered(skeleton, "resumed");
      }
    } else if (kind === "skeleton.tool_call") {
      if (wasRecovering) markRecovered(skeleton, "resumed");
      const tool = str(data.tool) ?? str(data.name) ?? str(data.toolName) ?? "tool";
      skeleton.currentToolCall = {
        tool,
        toolCallId: str(data.toolCallId),
        startedAt: ts ?? 0,
        args: data.arguments,
      };
      skeleton.toolCallsCount += 1;
      skeleton.toolCallsRecorded = true;
      skeleton.state = "running";
      skeleton.endedAt = null;
      draft.toolCalls += 1;
      draft.toolCallsRecorded = true;
      draft.latestToolCall = { tool, skeletonId, args: data.arguments };
    } else if (kind === "skeleton.tool_result") {
      skeleton.currentToolCall = null;
    } else if (kind === "skeleton.log") {
      const text = str(data.text) ?? str(data.message) ?? str(data.content);
      if (text && text.trim().length > 0) {
        skeleton.logs = [...skeleton.logs, text].slice(-MAX_SKELETON_LOG_LINES);
      }
    } else if (kind === "skeleton.usage") {
      const credits = num(data.credits);
      if (credits !== undefined) skeleton.credits = credits;
    } else if (kind === "skeleton.failed") {
      skeleton.state = "failed";
      skeleton.endedAt = skeleton.endedAt ?? ts ?? null;
      skeleton.currentToolCall = null;
      const reason = str(data.reason) ?? str(data.error);
      if (reason) {
        skeleton.logs = [...skeleton.logs, `Failed: ${reason}`].slice(
          -MAX_SKELETON_LOG_LINES
        );
      }
    }

    // A run-level restart recovery ends once the Necromancer is driving a
    // Skeleton again. The backend emits no "recovery complete" event, so the
    // first recorded Skeleton activity after system.worker_restart clears it.
    if (
      draft.recovering &&
      (kind === "skeleton.raised" ||
        kind === "skeleton.tool_call" ||
        kind === "skeleton.log" ||
        (kind === "skeleton.state" && skeleton.state !== "recovering"))
    ) {
      draft.recovering = false;
    }
  }

  if (ts !== undefined) {
    draft.lastEventTs =
      draft.lastEventTs === null ? ts : Math.max(draft.lastEventTs, ts);
    // An approval past its recorded deadline is settled as expired/denied at the event time.
    for (const approval of draft.approvals) {
      if (
        approval.status === "pending" &&
        typeof approval.expiresAt === "number" &&
        ts >= approval.expiresAt
      ) {
        approval.status = "resolved";
        approval.resolution = "denied (expired)";
      }
    }
  }

  for (const skeleton of draft.skeletons) {
    const endTs = skeleton.endedAt ?? draft.lastEventTs ?? skeleton.lastEvent?.ts ?? null;
    if (typeof skeleton.startedAt === "number" && typeof endTs === "number") {
      skeleton.elapsedSeconds = Math.max(
        0,
        Math.floor((endTs - skeleton.startedAt) / 1000)
      );
    }
  }
}

const RESUMED_SKELETON_STATES = new Set(["starting", "running", "working", "auditing"]);

function isActiveSkeletonState(state: string | null | undefined): boolean {
  return typeof state === "string" && RESUMED_SKELETON_STATES.has(state);
}

function markRecovered(
  skeleton: { recoveryOutcome?: "resumed" | "restarted" | null; logs: string[] },
  outcome: "resumed" | "restarted"
): void {
  skeleton.recoveryOutcome = outcome;
  const note = recoveryOutcomeLabel(outcome);
  if (note) skeleton.logs = [...skeleton.logs, note].slice(-MAX_SKELETON_LOG_LINES);
}

function isRunEvent(value: unknown): value is RunEvent {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as RunEvent).seq === "number" &&
    typeof (value as RunEvent).kind === "string"
  );
}

/**
 * Creates a deep-copied snapshot of a RunView so callers building indexed
 * checkpoints can mutate a working draft in O(1) per event while keeping
 * snapshots isolated.
 */
export function cloneRunView(view: RunView): RunView {
  return toDraft(view);
}

/**
 * Applies a single event in place to a mutable RunView draft. Returns true
 * when the event was valid and had an unseen seq, or false when ignored.
 */
export function applyRunEventMutable(view: RunView, rawEvent: unknown): boolean {
  if (!isRunEvent(rawEvent)) return false;
  const draft = view as Draft;
  if (draft.seen.has(rawEvent.seq)) return false;
  draft.seen.add(rawEvent.seq);
  if (rawEvent.seq > draft.lastSeq) draft.lastSeq = rawEvent.seq;
  applyOne(draft, rawEvent);
  return true;
}

/**
 * Apply events to a view. Events are applied in seq order; an event whose seq
 * was already applied is skipped, so replaying the stored log and then a live
 * stream that starts from seq 1 gives the same view as applying each event
 * once.
 */
export function applyRunEvents(
  view: RunView,
  events: readonly unknown[]
): RunView {
  const fresh = events
    .filter(isRunEvent)
    .filter((e) => !view.seen.has(e.seq))
    .sort((a, b) => a.seq - b.seq);
  if (fresh.length === 0) return view;

  const draft = toDraft(view);
  for (const event of fresh) {
    if (draft.seen.has(event.seq)) continue;
    draft.seen.add(event.seq);
    if (event.seq > draft.lastSeq) draft.lastSeq = event.seq;
    applyOne(draft, event);
  }
  return draft;
}

export function buildRunView(events: readonly unknown[]): RunView {
  return applyRunEvents(createRunView(), events);
}

/**
 * True when the Skeleton/task an item points at is no longer live work, so the
 * item can no longer be answered and must not linger as a "Needs you" prompt.
 *
 * Missing references keep the item open: an orchestrator-level `push_confirm`
 * ask (no Skeleton) or an exhume-stage approval (no matching Skeleton/task in
 * the view) must stay visible. `rejected` skeletons/tasks are not terminal, so a
 * task being retried keeps its active asks.
 */
function isDeadWork(
  item: { skeletonId?: string; taskId?: string; kind?: string },
  skeletonsById: Map<string, RunSkeleton>,
  tasksById: Map<string, RunTask>
): boolean {
  // A run-owned `push_confirm` ask belongs to the run, not the Skeleton: it must
  // stay answerable even once its Skeleton reads terminal.
  if (item.kind === "push_confirm") return false;

  // A task that failed specifically on the HITL continuation cap keeps its open
  // asks visible: they are the recorded prompt that explains the failure (this
  // mirrors the dispatcher's exit-cleanup exclusion).
  const hitlExhausted =
    item.taskId !== undefined && tasksById.get(item.taskId)?.hitlExhausted === true;
  const skeletonHitlExhausted =
    item.skeletonId !== undefined &&
    (skeletonsById
      .get(item.skeletonId)
      ?.taskIds.some((id) => tasksById.get(id)?.hitlExhausted === true) ??
      false);
  if (hitlExhausted || skeletonHitlExhausted) return false;

  if (item.taskId) {
    const task = tasksById.get(item.taskId);
    if (task && TERMINAL_TASK_STATES.has(task.state.toLowerCase())) {
      return true;
    }
  }
  if (item.skeletonId) {
    const skeleton = skeletonsById.get(item.skeletonId);
    if (skeleton) {
      if (TERMINAL_SKELETON_STATES.has(skeleton.state.toLowerCase())) {
        return true;
      }
      // A Skeleton whose every referenced task is over can never run again, even
      // while its own state still reads as active. A Skeleton with no tasks (a
      // planner, or an orchestrator-level actor) is left open.
      if (
        skeleton.taskIds.length > 0 &&
        skeleton.taskIds.every((id) => tasksById.has(id)) &&
        skeleton.taskIds.every((id) =>
          TERMINAL_TASK_STATES.has(tasksById.get(id)!.state.toLowerCase())
        )
      ) {
        return true;
      }
    }
  }
  return false;
}

/** Nothing can be answered once the run has concluded, so nothing is pending. */
export function pendingApprovals(view: RunView): RunApproval[] {
  if (view.phase === "done") return [];
  const skeletonsById = new Map(view.skeletons.map((s) => [s.skeletonId, s] as const));
  const tasksById = new Map(view.tasks.map((t) => [t.taskId, t] as const));
  return view.approvals.filter(
    (a) => a.status === "pending" && !isDeadWork(a, skeletonsById, tasksById)
  );
}

export function openAsks(view: RunView): RunAsk[] {
  if (view.phase === "done") return [];
  const skeletonsById = new Map(view.skeletons.map((s) => [s.skeletonId, s] as const));
  const tasksById = new Map(view.tasks.map((t) => [t.taskId, t] as const));
  return view.asks.filter(
    (a) => a.status === "open" && !isDeadWork(a, skeletonsById, tasksById)
  );
}

/** Seconds since the run left the queue; 0 while queued or when unknown. */
export function elapsedSeconds(view: RunView, now: number): number {
  if (view.startedAt === null) return 0;
  const end = view.endedAt ?? now;
  return Math.max(0, Math.floor((end - view.startedAt) / 1000));
}

/**
 * Elapsed seconds for a Skeleton, from its recorded start event to its end
 * event or the supplied clock timestamp (`now`).
 */
export function skeletonElapsedSeconds(
  skeleton: Pick<RunSkeleton, "startedAt" | "endedAt" | "elapsedSeconds" | "lastEvent">,
  now?: number | null
): number {
  if (typeof skeleton.startedAt !== "number") {
    return Math.max(0, skeleton.elapsedSeconds || 0);
  }
  const end =
    skeleton.endedAt ??
    (typeof now === "number" ? now : skeleton.lastEvent?.ts ?? skeleton.startedAt);
  return Math.max(0, Math.floor((end - skeleton.startedAt) / 1000));
}

/** Most recent still-running command from `command.started`, or null. */
export function activeRunningCommand(view: RunView): RunCommand | null {
  for (let i = view.commands.length - 1; i >= 0; i--) {
    const cmd = view.commands[i];
    if (cmd.status === "running") return cmd;
  }
  return null;
}

export function mergedTaskCount(view: RunView): number {
  return view.tasks.filter((t) => t.state === "merged").length;
}

/**
 * Banner shown while the live stream is reconnecting. It names the last event
 * sequence the client has applied so the user knows nothing newer is on screen.
 */
export function reconnectBannerText(lastSeq: number): string {
  const safe = Number.isFinite(lastSeq) && lastSeq > 0 ? Math.floor(lastSeq) : 0;
  return `Reconnecting... showing events up to #${safe}`;
}

/**
 * Value the client sends to resume the stream after `lastSeq` (as the
 * `Last-Event-ID` header / `lastEventId` query param). Null before any event
 * has been received, so the server sends the whole log from the start.
 */
export function lastEventIdParam(lastSeq: number): string | null {
  return Number.isFinite(lastSeq) && lastSeq > 0 ? String(Math.floor(lastSeq)) : null;
}

/** Plain-English label for a recorded Skeleton recovery outcome. */
export function recoveryOutcomeLabel(
  outcome: "resumed" | "restarted" | null | undefined
): string | null {
  if (outcome === "resumed") return "Resumed the same session";
  if (outcome === "restarted") return "Restarted from its last commit";
  return null;
}

/** How many items (approvals + open questions) are waiting on the user. */
export function needsUserCount(view: RunView): number {
  return pendingApprovals(view).length + openAsks(view).length;
}
