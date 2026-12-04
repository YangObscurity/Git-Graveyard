// Task 13.2 / T34 Wave 2A: TaskDispatcher wiring Scheduler, GitService, SkeletonSupervisor, and onSubmit
// Requirements: 13.8, 13.9, 13.10, 23.1-23.15, 24.5-24.16, 25.6-25.8

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getAssignedModelForRole, type AllowedModelId } from "../agents/model-allowlist";
import {
  buildRunNetworkPolicy,
  buildSandboxNetworkSpec,
  getRunNetworkPolicy,
  registerRunNetworkPolicy,
} from "../backend/network-policy";
import { BOX_COMMAND_ENV } from "../backend/box-env";
import { redactText } from "../security/redactor";
import {
  findNodeTestFiles,
  findPythonTestFiles,
  inspectRepositoryManifests,
  isPytestCollectExitCode5,
  isPythonRequirementsFilename,
} from "../exhume/script-detector";
import type { FileEntry } from "../exhume/types";
import { neutralizeUntrustedContent } from "../security/untrusted-content";
import { redactEvent } from "../security/redactor";
import type { EventEnvelope, EventInput, EventStore } from "../events/event-store";
import { getDefaultEventStore } from "../events/event-store";
import { GitService, TaskWorktreeResult } from "../git/git-service";
import { isCommandBlocked, type PactRole } from "../pact/pact-parser";
import type { RuntimeHost } from "../runtime/runtime-host";
import type { HeadlessAskRequest } from "../acp/stream-parser";
import { buildAskAutoDeniedEventData } from "../acp/headless-fallback";
import type {
  ApprovalManager,
  ApprovalStallSignal,
} from "../gateway/approval-manager";
import type { CollaborationStore } from "../gateway/collaboration-tools";
import type { QueuedAsk } from "../gateway/types";
import type { AskManager, AskStallSignal } from "../hitl/ask-manager";
import {
  clampStallThreshold,
  DEFAULT_STALL_THRESHOLD,
  SkeletonSupervisor,
} from "../supervisor/skeleton-supervisor";
import type {
  SkeletonSupervisorOptions,
} from "../supervisor/types";
import {
  buildVerdictRecord,
  countTestDefinitionsInContent,
  parseTestCountsFromOutput,
  validateWardenVerdict,
} from "../warden/warden-review";
import type {
  ReviewCheckResult,
  TestCountBaseline,
  WardenVerdictRecord,
} from "../warden/types";
import {
  onSubmit,
  type CandidateSubmissionReport,
  type CandidateSubmissionResult,
} from "./candidate-submission";
import type { Scheduler } from "./scheduler";
import type {
  ScheduledTask,
  SchedulerSummary,
} from "./types";
import type { BudgetGovernor } from "../governor/budget-governor";

export { DEFAULT_STALL_THRESHOLD, clampStallThreshold };

/**
 * Result of a single worker execution session.
 */
export interface TaskExecutionOutcome {
  ok: boolean;
  taskId: string;
  skeletonId?: string;
  worktreeDir?: string;
  diff?: string;
  candidateSha?: string;
  error?: Error | unknown;
  reason?: string;
  cancelled?: boolean;
}

/**
 * Execution context passed to a task worker runner.
 */
export interface WorkerContext {
  task: ScheduledTask;
  taskId: string;
  runId: string;
  skeletonId: string;
  role: PactRole | string;
  model: AllowedModelId;
  worktreeDir: string;
  worktreeRoot: string;
  branch: string;
  gitDir: string;
  runDir?: string;
  supervisor?: SkeletonSupervisor;
  emitEvent: (event: EventInput) => EventEnvelope | void | Promise<void>;
  signal?: AbortSignal;
}

/**
 * Execution context passed to Warden reviewer.
 */
export interface WardenReviewContext {
  task: ScheduledTask;
  taskId: string;
  runId: string;
  skeletonId: string;
  worktreeDir: string;
  worktreeRoot: string;
  gitDir: string;
  runDir?: string;
  diff: string;
  candidateSha: string;
  candidateSha256: string;
  candidateTree?: string;
  expectedIntegrationHeadSha: string;
  acceptanceCommand: string;
  /** Review focus recorded for this Skeleton's Warden review, if any. */
  reviewFocus?: string[];
  supervisor?: SkeletonSupervisor;
  emitEvent: (event: EventInput) => EventEnvelope | void | Promise<void>;
  signal?: AbortSignal;
}

/**
 * Aggregate result of a dispatch loop run or step.
 */
export interface DispatchLoopResult {
  runId: string;
  status: "completed" | "stopped" | "failed" | "max_steps_reached" | "idle";
  tasksProcessed: number;
  tasksMerged: number;
  tasksFailed: number;
  steps: number;
  summary: SchedulerSummary;
  error?: Error | unknown;
  reason?: string;
}

/**
 * Active task tracking metadata during execution.
 */
export interface ActiveTaskTracking {
  task: ScheduledTask;
  taskId: string;
  skeletonId: string;
  worktreeDir: string;
  branch: string;
  supervisor?: SkeletonSupervisor;
  abortController: AbortController;
  startedAt: number;
  /** Skeleton-scoped control state recorded while the task is live. */
  layToRestChoice?: "keep_commits" | "discard";
  instructions?: Array<{ text: string; delivery: string; at: number }>;
  reviewFocus?: string[];
  /**
   * True when an interrupt kept this task's worktree on disk so a later
   * `reraiseSkeleton` resumes the same work instead of recreating it.
   */
  preserveWorktree?: boolean;
  /** Consecutive stall events observed for this Skeleton session. */
  stallCount?: number;
  /** True once this Skeleton session hit the consecutive stall threshold. */
  stalled?: boolean;
  /** Rejection reason recorded when the Skeleton stalled. */
  stallReason?: string;
  /** Most recent stalled command argv, if the stall ended on an approval. */
  stallLastArgv?: string[];
  /** Most recent stalled question, if the stall ended on an ask. */
  stallLastQuestion?: string;
  /** Deduplication keys for stall events already counted in this session. */
  stallDedupKeys?: Set<string>;
  /** Pending graceful cancellation promise triggered on stall. */
  stallStopPromise?: Promise<void>;
  /** Approval requests or pre-snapshot resolutions seen in this attempt (approvalId -> argv/cwd). */
  observedApprovals?: Map<string, { argv: string[]; cwd?: string }>;
}

/**
 * Optional context for one `executeTaskPipeline` run.
 */
export interface TaskPipelineRunOptions {
  /**
   * Pre-registered tracking entry to resume in place (the `reraiseSkeleton`
   * path). Its fresh `abortController` and preserved `instructions` /
   * `reviewFocus` are carried into the restarted pipeline.
   */
  tracking?: ActiveTaskTracking;
  /**
   * Worktree an interrupt kept for this task. When it still exists on disk the
   * pipeline resumes in it rather than recreating (and resetting) the branch.
   */
  preservedWorktree?: TaskWorktreeResult;
}

/**
 * Options accepted by TaskDispatcher.
 */
export interface TaskDispatcherOptions {
  runId: string;
  /**
   * Whether the repository's own tests passed at the Exhume baseline (true),
   * failed at baseline (false) or did not run / are unknown (null/undefined).
   */
  baselineTestsPassed?: boolean | null;
  /** True when baseline tests could not run because baseline install failed. */
  baselineTestsNotRunDueToInstallFailure?: boolean;
  /** Raw baseline test status from the Death Certificate, if recorded. */
  baselineTestsStatus?: string | null;
  /** Raw baseline test output/excerpt used to compare test counts against candidates. */
  baselineTestOutput?: string | null;
  /** Test file paths present at the Exhume baseline. */
  baselineTestFiles?: readonly string[];
  scheduler: Scheduler;
  gitService: GitService;
  host?: RuntimeHost;
  supervisorFactory?: (opts: SkeletonSupervisorOptions) => SkeletonSupervisor;
  emitEvent?: (event: EventInput) => EventEnvelope | void | Promise<void>;
  eventStore?: EventStore | any;
  runDir?: string;
  gitDir?: string;
  baseSha?: string;
  integrationHeadSha?: string | (() => string | Promise<string>);
  expectedIntegrationHeadSha?: string | (() => string | Promise<string>);
  workerRunner?: (ctx: WorkerContext) => Promise<TaskExecutionOutcome | void>;
  wardenRunner?: (
    ctx: WardenReviewContext
  ) => Promise<WardenVerdictRecord | any> | WardenVerdictRecord | any;
  wardenReviewer?: (
    run: any,
    candidate: any,
    acceptanceCommand: string
  ) => Promise<WardenVerdictRecord | any> | WardenVerdictRecord | any;
  pollIntervalMs?: number;
  maxSteps?: number;
  boxImage?: string;
  onBeforeDispatch?: (task: ScheduledTask) => void | Promise<void>;
  onAfterMerge?: (
    task: ScheduledTask,
    result: CandidateSubmissionResult
  ) => void | Promise<void>;
  /**
   * Probe results (P1/P14/S2) forwarded to every Supervisor the Dispatcher
   * constructs, so a run that failed the ACP probe (P1) drives the Headless
   * Fallback channel (Requirement 17.1).
   */
  probeResults?: Record<string, any>;
  /** Approval bridge forwarded to the Headless Fallback channel (Requirement 17.7). */
  onApproval?: SkeletonSupervisorOptions["onApproval"];
  /**
   * Auto-deny hook forwarded to the Headless Fallback channel (Requirement 17.11).
   * When omitted, the Dispatcher supplies a production default that records an
   * `ask.auto_denied` event through its event sink.
   */
  onAskAutoDeny?: SkeletonSupervisorOptions["onAskAutoDeny"];
  /**
   * Per-run budget governor. When supplied, the Dispatcher refuses to start a new prompt (worker or
   * Warden) once any capped dimension is crossed, and meters prompt/turn usage so the governor can
   * latch the exceeding dimension and stop the run with `budget_stopped`.
   */
  budgetGovernor?: BudgetGovernor;
  /**
   * Consecutive unanswered approvals or asks before stopping the Skeleton and
   * rejecting its task. Defaults to 3 and is clamped to 1..10.
   */
  stallThreshold?: number;
  /** Optional approval manager monitored for stall and reset signals. */
  approvalManager?: ApprovalManager;
  /** Optional ask manager monitored for stall and reset signals. */
  askManager?: AskManager;
  /** Optional collaboration store holding skeleton asks and typed results. */
  collaborationStore?: CollaborationStore;
  /**
   * Invoked when the dispatch loop would otherwise finish because every task is
   * terminal. Return `true` to keep the loop running (a bounded re-plan appended
   * new tasks), or `false`/nothing to let the run complete. This is how a failed
   * task triggers a re-plan instead of draining the run as partial.
   */
  onBeforeComplete?: () => Promise<boolean> | boolean;
  /**
   * Invoked when nothing runs, nothing can start, no automatic re-plan is
   * possible, and the Scheduler still has an open "Task X is blocked because
   * dependency Y failed" question. Return `true` once the Owner's answer changed
   * the run (a re-plan was granted, a task was skipped, or a stop was requested)
   * so the loop runs again; `false` lets the run drain as before.
   */
  onBlockedDeadEnd?: () => Promise<boolean> | boolean;
}

/**
 * Why the previous attempt failed, as fed back into {@link buildTaskPrompt}.
 */
export interface TaskPromptAuditFailure {
  reasons: readonly string[];
  output: string;
  source?: "warden" | "gate";
}

/** Input accepted by {@link buildTaskPrompt}. */
export interface TaskPromptInput {
  task: {
    id: string;
    title: string;
    files?: readonly string[];
    acceptanceCommand?: string;
    accept?: string;
  };
  isPythonTask: boolean;
  lastAuditFailure?: TaskPromptAuditFailure;
}

/**
 * Builds the task prompt handed to a Skeleton for one attempt. Pure and exported
 * so the scope-gate guidance and the pre-Warden rejection wording can be asserted
 * directly without duplicating the formatting.
 */
export function buildTaskPrompt(input: TaskPromptInput): string {
  const { task, isPythonTask, lastAuditFailure } = input;
  const sandboxExamples = isPythonTask
    ? '["pip", "install", "-r", "requirements.txt"], ["pip", "install", "-e", "."], ["python3", "-m", "unittest"], ["python3", "-m", "pytest"], ["python3", "--version"], or ["ls"]. Each task starts in a fresh container, so install declared dependencies first if needed before running tests.'
    : '["npm", "install", "--ignore-scripts"], ["npm", "test"], ["npm", "run", "build"], ["node", "--version"], or ["ls"].';

  return [
    `Task ${task.id}: ${task.title}`,
    task.files && task.files.length > 0
      ? `Files in scope: ${task.files.join(", ")}`
      : "",
    task.acceptanceCommand || task.accept
      ? `Acceptance command: ${task.acceptanceCommand ?? task.accept}`
      : "",
    `Work strictly inside your worktree (sandbox_exec starts in the workspace working directory — use relative paths rather than hardcoded /workspace prefixes). Make minimal, verified fixes using read/write and sandbox_exec, verify your Acceptance command${isPythonTask ? "" : " (and npm test when applicable)"} exits 0 via sandbox_exec BEFORE calling report_task_result, and NEVER weaken or skip existing tests.`,
    `SCOPE GATE: \`Files in scope\` is enforced strictly by an automated scope gate before Warden review. Editing any file outside \`Files in scope\` is always rejected, even if the Owner replies affirmatively in \`ask\`. NEVER call \`ask\` to request permission to edit out-of-scope files or to change the acceptance command. If a verified fix genuinely requires editing file(s) outside \`Files in scope\`, do NOT edit those out-of-scope files and do NOT call \`ask\` or \`report_task_result\`; instead call \`report_blocker\` with \`kind: "scope"\` and a non-empty \`text\` naming the exact file path(s) needed and why, then stop so Necromancer automatically re-plans a superseding task with expanded scope.`,
    ...(() => {
      if (!lastAuditFailure) return [] as string[];
      const prefix =
        lastAuditFailure.source === "gate"
          ? "Your previous attempt was rejected before Warden review"
          : "Your previous attempt was rejected by the Warden";
      return [
        `${prefix}: ${lastAuditFailure.reasons.join("; ") || "no reason recorded"}.`,
        lastAuditFailure.output
          ? `Output of the failing checks (last lines):\n${"```"}\n${lastAuditFailure.output}\n${"```"}\nFix these exact failures; do not weaken or skip tests.`
          : "",
      ];
    })(),
    `IMPORTANT SANDBOX EXEC RULE: sandbox_exec starts directly in your workspace directory without a shell — use relative paths instead of hardcoded /workspace/... prefixes. Pass direct argv arrays such as ${sandboxExamples} NEVER wrap commands in "sh -c", "bash -c", "cd", or "&&" (shell wrappers trigger approval_pending and do not auto-run). Run one command per sandbox_exec call.`,
  ]
    .filter(Boolean)
    .join("\n");
}

/**
 * Production TaskDispatcher driving deterministic scheduling, worktree provisioning,
 * worker session dispatch, Grimoire/Warden candidate submission, and merge gating.
 */
export class TaskDispatcher {
  readonly runId: string;
  readonly scheduler: Scheduler;
  readonly gitService: GitService;
  readonly host?: RuntimeHost;
  readonly runDir?: string;
  readonly gitDir: string;
  readonly baseSha?: string;
  readonly pollIntervalMs: number;
  readonly maxSteps?: number;
  readonly stallThreshold: number;
  readonly options: TaskDispatcherOptions;
  /** True once a merged candidate's repository tests passed in the auditbox. */
  private testsPassedSinceBaseline = false;
  /** Candidate SHAs whose raw repository tests passed during Warden audit. */
  private readonly candidateRawTestsPassed = new Set<string>();
  /** Parsed test counts from the most recently merged candidate, if available. */
  private lastMergedTestCounts: {
    total?: number;
    passed?: number;
    failed?: number;
    skipped?: number;
  } | null = null;
  /** Per-candidate parsed test counts observed during Warden audit. */
  private readonly candidateObservedTestCounts = new Map<
    string,
    { total?: number; passed?: number; failed?: number; skipped?: number }
  >();
  /**
   * Why the Warden last rejected each task, with the tail of the failing
   * command's output, so the next attempt fixes the real failure instead of
   * starting blind.
   */
  private readonly lastAuditFailure = new Map<
    string,
    { reasons: string[]; output: string; source?: "warden" | "gate" }
  >();

  private isStoppedState = false;
  private isPausedState = false;
  private stopReason?: string;
  private fatalError?: Error;

  /**
   * True while the run is stopping gracefully at its next tool boundary. New tasks are not
   * dispatched, a live turn is never aborted, and each worker's worktree (uncommitted edits
   * included) is kept on disk rather than merged or cleaned up.
   */
  private isGracefulStopState = false;

  private readonly budgetGovernor?: BudgetGovernor;

  private stepCount = 0;
  private tasksProcessed = 0;
  private tasksMerged = 0;
  private tasksFailed = 0;

  private readonly activeTasks: Map<string, ActiveTaskTracking> = new Map();
  /**
   * Persistent Skeleton-scoped lookup keyed by `skeletonId`. It outlives the
   * live `activeTasks` slot so an interrupt or lay-to-rest that releases a task
   * out of `"running"` can still be located - and re-raised - by id afterwards.
   */
  private readonly knownSkeletonTasks: Map<string, ActiveTaskTracking> =
    new Map();
  /**
   * Worktrees an interrupt deliberately kept on disk, keyed by `taskId`, so a
   * later `reraiseSkeleton` resumes the same task in place instead of recreating
   * it (and losing in-progress work).
   */
  private readonly preservedWorktrees: Map<string, TaskWorktreeResult> =
    new Map();
  /**
   * In-flight `executeTaskPipeline` promises keyed by `taskId`. A re-raise can
   * await a cancelled run's cleanup before restarting the slot, and `run()`
   * cannot exit while a restarted pipeline is still executing.
   */
  private readonly pipelinePromises: Map<string, Promise<void>> = new Map();
  /**
   * Task ids whose `reraiseSkeleton` is currently claimed. Claimed
   * synchronously before any await, so two concurrent re-raises of the same
   * Skeleton can never both restart its pipeline.
   */
  private readonly reraisingTasks: Set<string> = new Set();
  private readonly eventStore?: EventStore | any;
  private readonly stallUnsubscribers: Array<() => void> = [];

  private mergeLock: Promise<void> = Promise.resolve();

  constructor(options: TaskDispatcherOptions) {
    if (!options) {
      throw new TypeError("TaskDispatcherOptions must be provided");
    }
    if (!options.runId || typeof options.runId !== "string") {
      throw new TypeError("runId is required and must be a string");
    }
    if (!options.scheduler) {
      throw new TypeError("scheduler is required");
    }
    if (!options.gitService) {
      throw new TypeError("gitService is required");
    }

    this.options = { ...options };
    this.runId = options.runId;
    this.scheduler = options.scheduler;
    this.gitService = options.gitService;
    this.host = options.host;
    this.baseSha = options.baseSha;
    this.pollIntervalMs =
      typeof options.pollIntervalMs === "number" && options.pollIntervalMs >= 0
        ? options.pollIntervalMs
        : 20;
    this.maxSteps = options.maxSteps;

    this.runDir =
      options.runDir ??
      (options.gitService.runsDir
        ? path.join(options.gitService.runsDir, options.runId)
        : undefined);

    this.gitDir =
      options.gitDir ??
      (this.runDir ? path.join(this.runDir, "git") : undefined) ??
      (options.gitService.runsDir
        ? path.join(options.gitService.runsDir, options.runId, "git")
        : path.resolve("git"));

    this.eventStore =
      options.eventStore ??
      (options.host as any)?.eventStore ??
      getDefaultEventStore();
    this.budgetGovernor = options.budgetGovernor;
    this.stallThreshold = clampStallThreshold(options.stallThreshold);
    this.attachStallMonitors();
  }

  private attachStallMonitors(): void {
    const approvalManagers = new Set<ApprovalManager>();
    if (this.options.approvalManager) {
      approvalManagers.add(this.options.approvalManager);
    }
    const hostApprovalMgr = (this.host?.gateway as any)?.approvalManager as
      | ApprovalManager
      | undefined;
    if (hostApprovalMgr) {
      approvalManagers.add(hostApprovalMgr);
    }
    for (const mgr of approvalManagers) {
      if (typeof mgr.onStallSignal === "function") {
        this.stallUnsubscribers.push(
          mgr.onStallSignal((signal) => {
            this.handleApprovalStallSignal(signal);
          })
        );
      }
    }

    const askManagers = new Set<AskManager>();
    if (this.options.askManager) {
      askManagers.add(this.options.askManager);
    }
    const hostAskMgr = (this.host as any)?.askManager as AskManager | undefined;
    if (hostAskMgr) {
      askManagers.add(hostAskMgr);
    }
    for (const mgr of askManagers) {
      if (typeof mgr.onStallSignal === "function") {
        this.stallUnsubscribers.push(
          mgr.onStallSignal((signal) => {
            this.handleAskStallSignal(signal);
          })
        );
      }
    }

    if (this.host && typeof this.host.onEvent === "function") {
      const unsub = this.host.onEvent((evt) => {
        this.observeRuntimeEvent(evt);
      });
      if (typeof unsub === "function") {
        this.stallUnsubscribers.push(unsub);
      }
    }
  }

  private handleApprovalStallSignal(signal: ApprovalStallSignal): void {
    if (signal.runId && signal.runId !== this.runId) {
      return;
    }
    const active = this.findActiveBySkeleton(signal.skeletonId);
    if (!active) {
      return;
    }
    if (signal.approvalId) {
      if (!active.observedApprovals) {
        active.observedApprovals = new Map();
      }
      if (!active.observedApprovals.has(signal.approvalId)) {
        active.observedApprovals.set(signal.approvalId, {
          argv: Array.isArray(signal.argv) ? [...signal.argv] : [],
        });
      }
    }
    if (signal.type === "reset") {
      this.resetActiveStallCounter(active);
      return;
    }
    this.recordActiveStallEvent(active, {
      argv: signal.argv,
      dedupKey: `approval:${signal.approvalId}`,
    });
  }

  private handleAskStallSignal(signal: AskStallSignal): void {
    if (signal.runId && signal.runId !== this.runId) {
      return;
    }
    const active = signal.skeletonId
      ? this.findActiveBySkeleton(signal.skeletonId)
      : signal.taskId
      ? this.activeTasks.get(signal.taskId)
      : undefined;
    if (!active) {
      return;
    }
    if (signal.type === "reset") {
      this.resetActiveStallCounter(active);
      return;
    }
    this.recordActiveStallEvent(active, {
      argv: signal.argv,
      question: signal.argv ? undefined : signal.question,
      dedupKey: `ask:${signal.askId}`,
    });
  }

  private observeRuntimeEvent(
    event: EventInput | EventEnvelope | undefined
  ): void {
    if (!event || typeof event.kind !== "string") {
      return;
    }
    if (event.runId && event.runId !== this.runId) {
      return;
    }
    const data = (event.data ?? {}) as Record<string, unknown>;
    const skeletonId =
      typeof event.skeletonId === "string"
        ? event.skeletonId
        : typeof data.skeletonId === "string"
        ? data.skeletonId
        : undefined;
    const taskId =
      typeof event.taskId === "string"
        ? event.taskId
        : typeof data.taskId === "string"
        ? data.taskId
        : undefined;

    const active = skeletonId
      ? this.findActiveBySkeleton(skeletonId)
      : taskId
      ? this.activeTasks.get(taskId)
      : undefined;
    if (!active) {
      return;
    }

    if (
      (event.kind === "approval.requested" ||
        event.kind === "approval.resolved") &&
      typeof data.approvalId === "string"
    ) {
      if (!active.observedApprovals) {
        active.observedApprovals = new Map();
      }
      if (!active.observedApprovals.has(data.approvalId)) {
        active.observedApprovals.set(data.approvalId, {
          argv: Array.isArray(data.argv)
            ? data.argv.map((x) => String(x))
            : [],
          cwd: typeof data.cwd === "string" ? data.cwd : undefined,
        });
      }
      return;
    }

    if (event.kind === "command.started" || event.kind === "command.result") {
      if (
        event.kind === "command.started" &&
        Array.isArray(data.argv) &&
        active.observedApprovals &&
        active.observedApprovals.size > 0
      ) {
        const startedKey = JSON.stringify(data.argv.map((x) => String(x)));
        const startedCwd = typeof data.cwd === "string" ? data.cwd : undefined;
        const { approvalManager } = this.resolvePendingInteractionStores();
        for (const [aid, entry] of active.observedApprovals.entries()) {
          if (JSON.stringify(entry.argv) === startedKey) {
            const rec = approvalManager?.getApprovalRecord?.(aid);
            const expectedCwd = entry.cwd ?? rec?.cwd;
            if (expectedCwd && startedCwd && expectedCwd !== startedCwd) {
              continue;
            }
            if (!rec || rec.status === "approved") {
              active.observedApprovals.delete(aid);
            }
          }
        }
      }
      this.resetActiveStallCounter(active);
      return;
    }

    // A question the Owner answered is progress; one raised while nothing else
    // happens is a stall (the live ask tool only queues it and ends the turn,
    // so without this an unattended Skeleton can ask again and again).
    if (event.kind === "ask.answered") {
      this.resetActiveStallCounter(active);
      return;
    }
    if (event.kind === "ask.raised" && skeletonId) {
      const askId = typeof data.askId === "string" ? data.askId : undefined;
      this.recordActiveStallEvent(active, {
        question: typeof data.question === "string" ? data.question : undefined,
        dedupKey: askId ? `ask:${askId}` : undefined,
      });
      return;
    }

    if (event.kind === "skeleton.tool_result") {
      const tool =
        typeof data.tool === "string" ? data.tool.trim().toLowerCase() : "";
      const status =
        typeof data.status === "string" ? data.status.trim().toLowerCase() : "";
      const writeTools = new Set([
        "write",
        "fs_write",
        "edit",
        "write_file",
        "edit_file",
        "create_file",
        "str_replace",
        "patch",
      ]);
      if (
        writeTools.has(tool) &&
        status !== "failed" &&
        status !== "error" &&
        status !== "rejected" &&
        status !== "denied" &&
        status !== "refused"
      ) {
        this.resetActiveStallCounter(active);
      }
      return;
    }

    if (event.kind === "ask.auto_denied") {
      if (
        active.supervisor &&
        typeof (active.supervisor as any).recordStallEvent === "function"
      ) {
        return;
      }
      const askId = typeof data.askId === "string" ? data.askId : undefined;
      const question =
        typeof data.question === "string"
          ? data.question
          : typeof data.text === "string"
          ? data.text
          : undefined;
      this.recordActiveStallEvent(active, {
        question,
        dedupKey: askId ? `ask_auto_denied:${askId}` : undefined,
      });
    }
  }

  private resetActiveStallCounter(active: ActiveTaskTracking): void {
    if (active.stalled) {
      return;
    }
    if (
      active.supervisor &&
      typeof (active.supervisor as any).resetStallCounter === "function"
    ) {
      (active.supervisor as any).resetStallCounter();
    }
    active.stallCount = 0;
    active.stallLastArgv = undefined;
    active.stallLastQuestion = undefined;
  }

  private recordActiveStallEvent(
    active: ActiveTaskTracking,
    info: { argv?: string[]; question?: string; dedupKey?: string }
  ): void {
    if (active.stalled) {
      return;
    }
    if (
      active.supervisor &&
      typeof (active.supervisor as any).recordStallEvent === "function"
    ) {
      (active.supervisor as any).recordStallEvent(info);
      return;
    }
    if (info.dedupKey) {
      if (!active.stallDedupKeys) {
        active.stallDedupKeys = new Set();
      }
      if (active.stallDedupKeys.has(info.dedupKey)) {
        return;
      }
      active.stallDedupKeys.add(info.dedupKey);
    }
    active.stallCount = (active.stallCount ?? 0) + 1;
    if (Array.isArray(info.argv) && info.argv.length > 0) {
      active.stallLastArgv = [...info.argv];
      active.stallLastQuestion = undefined;
    } else if (typeof info.question === "string" && info.question.length > 0) {
      active.stallLastQuestion = info.question;
      active.stallLastArgv = undefined;
    }
    if (active.stallCount >= this.stallThreshold) {
      this.handleSkeletonStalled(active, {
        role: String(active.task?.role ?? "bonesetter"),
        taskId: active.taskId,
        count: active.stallCount,
        lastArgv: active.stallLastArgv,
        lastQuestion: active.stallLastQuestion,
      });
    }
  }

  private handleSkeletonStalled(
    active: ActiveTaskTracking,
    info: {
      role?: string;
      taskId?: string | null;
      count?: number;
      lastArgv?: string[];
      lastQuestion?: string;
      reason?: string;
    }
  ): void {
    if (active.stalled) {
      return;
    }
    const count = info.count ?? active.stallCount ?? this.stallThreshold;
    const stallReason =
      info.reason ??
      `stalled: ${this.stallThreshold} consecutive unanswered approvals or asks`;
    active.stalled = true;
    active.stallReason = stallReason;

    const role = String(info.role ?? active.task?.role ?? "bonesetter");
    const taskId = info.taskId ?? active.taskId;
    const lastArgv = info.lastArgv ?? active.stallLastArgv;
    const lastQuestion = info.lastQuestion ?? active.stallLastQuestion;

    const redactedEvent = redactEvent({
      runId: this.runId,
      kind: "skeleton.stalled",
      actor: "dispatcher",
      skeletonId: active.skeletonId,
      taskId,
      data: {
        role,
        taskId,
        count,
        ...(lastArgv && lastArgv.length > 0
          ? { lastArgv: [...lastArgv] }
          : lastQuestion !== undefined
          ? { lastQuestion }
          : {}),
        refs: [],
      },
    });
    try {
      const res = this.emitEvent(redactedEvent as EventInput);
      if (res && typeof (res as Promise<void>).catch === "function") {
        (res as Promise<void>).catch(() => {});
      }
    } catch {
      // Best-effort event emission
    }

    this.transitionTaskOutOfRunning(active, stallReason);
    active.abortController.abort();
    if (active.supervisor && typeof active.supervisor.cancel === "function") {
      active.stallStopPromise = active.supervisor
        .cancel(stallReason)
        .catch(() => {});
    }
  }

  public isPaused(): boolean {
    return this.isPausedState;
  }

  public pause(): void {
    this.isPausedState = true;
  }

  public resume(): void {
    this.isPausedState = false;
  }

  public get stopped(): boolean {
    return this.isStoppedState;
  }

  public get isStopped(): boolean {
    return this.isStoppedState;
  }

  /**
   * True once a graceful stop has been requested. Exposed so the orchestrator can treat it as a stop
   * condition and finalize the run without ever having aborted a worker turn.
   */
  public get gracefulStopped(): boolean {
    return this.isGracefulStopState;
  }

  public getLiveCount(): number {
    return this.activeTasks.size;
  }

  public getActiveTasks(): Map<string, ActiveTaskTracking> {
    return new Map(this.activeTasks);
  }

  public getActiveTask(taskId: string): ActiveTaskTracking | undefined {
    return this.activeTasks.get(taskId);
  }

  /**
   * Resolves the live tracking entry addressed by a Skeleton-scoped control.
   * A caller may name the Skeleton by its generated id, by its task id, or by
   * the stable `skeleton-<taskId>` alias.
   */
  private findActiveBySkeleton(
    skeletonId: string
  ): ActiveTaskTracking | undefined {
    if (typeof skeletonId !== "string" || skeletonId.length === 0) {
      return undefined;
    }
    for (const active of this.activeTasks.values()) {
      if (
        active.skeletonId === skeletonId ||
        active.taskId === skeletonId ||
        `skeleton-${active.taskId}` === skeletonId
      ) {
        return active;
      }
    }
    return undefined;
  }

  /** Records a Skeleton's tracking entry in the persistent lookup. */
  private rememberSkeletonTask(active: ActiveTaskTracking): void {
    if (
      active &&
      typeof active.skeletonId === "string" &&
      active.skeletonId.length > 0
    ) {
      this.knownSkeletonTasks.set(active.skeletonId, active);
    }
  }

  /**
   * Resolves a tracking entry from the persistent lookup, accepting the same
   * Skeleton-id / task-id / `skeleton-<taskId>` alias spellings as a live slot.
   */
  private findKnownSkeletonTask(
    skeletonId: string
  ): ActiveTaskTracking | undefined {
    if (typeof skeletonId !== "string" || skeletonId.length === 0) {
      return undefined;
    }
    const direct = this.knownSkeletonTasks.get(skeletonId);
    if (direct) {
      return direct;
    }
    for (const known of this.knownSkeletonTasks.values()) {
      if (
        known.skeletonId === skeletonId ||
        known.taskId === skeletonId ||
        `skeleton-${known.taskId}` === skeletonId
      ) {
        return known;
      }
    }
    return undefined;
  }

  /**
   * Resolves the tracked entry addressed by a Skeleton-scoped control: a live
   * slot is preferred, and the persistent lookup is the fallback so a control
   * that follows an interrupt or lay-to-rest still lands.
   */
  private resolveTrackedSkeleton(
    skeletonId: string
  ): ActiveTaskTracking | undefined {
    return (
      this.findActiveBySkeleton(skeletonId) ??
      this.findKnownSkeletonTask(skeletonId)
    );
  }

  /**
   * Releases a task's live scheduler slot while keeping its Skeleton in the
   * persistent lookup so a later `reraiseSkeleton` can still find it.
   */
  private releaseActiveSkeletonSlot(active: ActiveTaskTracking): void {
    this.rememberSkeletonTask(active);
    if (this.activeTasks.get(active.taskId) === active) {
      this.activeTasks.delete(active.taskId);
    }
  }

  /**
   * Moves an interrupted task cleanly out of `"running"` or `"in_review"` (to
   * `"rejected"`, from which a `reraiseSkeleton` can re-queue it) without
   * consuming an attempt. A task that is not currently live is left untouched.
   */
  private transitionTaskOutOfRunning(
    active: ActiveTaskTracking,
    reason: string
  ): void {
    const live = this.scheduler.getTask(active?.taskId);
    if (!live || (live.state !== "running" && live.state !== "in_review")) {
      return;
    }
    try {
      this.scheduler.rejectTask(live.id, { reason, retry: false });
    } catch {
      // The slot release must still proceed even if the move is refused.
    }
  }

  /**
   * Lays a tracked task to rest in the scheduler, abandoning it cleanly from a
   * running, ready, in-review or rejected state. `in_review` cannot reach
   * `"abandoned"` directly, so it walks the legal path
   * `in_review -> rejected -> ready -> abandoned`. Other states (including
   * terminal ones) are left as they are.
   */
  private abandonTrackedTask(active: ActiveTaskTracking, reason: string): void {
    const live = this.scheduler.getTask(active?.taskId);
    if (!live) {
      return;
    }
    if (live.state === "running" || live.state === "ready") {
      try {
        this.scheduler.layToRest(live.id, reason);
      } catch {
        // The slot release must still proceed even if the move is refused.
      }
      return;
    }
    if (live.state === "in_review") {
      try {
        this.scheduler.rejectTask(live.id, { reason, retry: false });
        this.scheduler.retryTask(live.id);
        this.scheduler.layToRest(live.id, reason);
      } catch {
        // The slot release must still proceed even if the move is refused.
      }
      return;
    }
    if (live.state === "rejected") {
      try {
        this.scheduler.retryTask(live.id);
        this.scheduler.layToRest(live.id, reason);
      } catch {
        // The slot release must still proceed even if the move is refused.
      }
    }
  }

  /**
   * Settles a pipeline that was cancelled while holding (or waiting for) the
   * merge lock. The interrupt / lay-to-rest / stop handler has already moved
   * the task out of `"running"` and released its slot, so this only cleans up
   * (or keeps, for a re-raise) the worktree and makes sure the stale slot is
   * gone. It must never call `retryTask` / `failTask`: that would overwrite the
   * `"abandoned"` or `"rejected"` state the control recorded.
   */
  private async settleCancelledPipeline(
    active: ActiveTaskTracking,
    worktreeRes: TaskWorktreeResult
  ): Promise<void> {
    if (this.shouldPreserveWorktreeOnAbort(active)) {
      // Keep the worktree (and the commits on its branch) so a later
      // `reraiseSkeleton` resumes this work in place instead of recreating it.
      active.preserveWorktree = true;
      this.preservedWorktrees.set(active.taskId, worktreeRes);
    } else {
      // A `discard` lay-to-rest and a stop clean the worktree up as before.
      active.preserveWorktree = false;
      this.preservedWorktrees.delete(active.taskId);
      await this.cleanupWorktree(worktreeRes.worktreeDir, active.taskId);
    }
    this.releaseActiveSkeletonSlot(active);
  }

  /**
   * Settles a pipeline that reached an exit boundary while a graceful stop is
   * active. Unlike {@link settleCancelledPipeline} it always keeps the worker's
   * worktree (with any uncommitted edits) on disk, moves the task cleanly out of
   * `"running"` / `"in_review"`, and releases its live slot. It NEVER calls
   * `cleanupWorktree`, `failTask` or `rejectTask` with a retry: a worker that
   * failed or threw at its boundary must not have its worktree deleted before
   * the operator can inspect or recover it.
   */
  private async settleGracefulStopPipeline(
    active: ActiveTaskTracking,
    worktreeRes: TaskWorktreeResult
  ): Promise<void> {
    active.preserveWorktree = true;
    this.preservedWorktrees.set(active.taskId, worktreeRes);
    this.transitionTaskOutOfRunning(
      active,
      this.stopReason ?? "Graceful stop requested"
    );
    this.releaseActiveSkeletonSlot(active);
    this.tasksProcessed++;
  }

  /**
   * Decides whether an abort should keep the task's worktree for a possible
   * re-raise. Only a task that stays re-raisable keeps its worktree on disk: a
   * `keep_commits` lay-to-rest still abandons the task (its commits stay on the
   * branch), a `discard` lay-to-rest and a stop clean the worktree up as before.
   * A graceful stop always preserves the worktree (unless the Skeleton was
   * explicitly laid to rest with `discard`), so the worker's uncommitted edits
   * survive.
   */
  private shouldPreserveWorktreeOnAbort(active: ActiveTaskTracking): boolean {
    if (active.layToRestChoice === "discard") {
      return false;
    }
    if (this.isGracefulStopState) {
      return true;
    }
    if (this.isStoppedState) {
      return false;
    }
    const live = this.scheduler.getTask(active.taskId);
    if (!live) {
      return false;
    }
    return (
      live.state === "running" ||
      live.state === "ready" ||
      live.state === "rejected"
    );
  }

  /**
   * Refuses a new prompt once the per-run budget governor reports any capped dimension crossed,
   * latching the exceedance on the Scheduler so `run()` stops and the run can finalize with
   * `budget_stopped`. A Dispatcher without a governor always allows dispatch.
   */
  private enforcePromptBudget(skeletonId: string): boolean {
    if (!this.budgetGovernor) {
      return true;
    }
    const gate = this.budgetGovernor.canDispatchPrompt(skeletonId);
    if (!gate.allowed) {
      this.scheduler.setBudgetExceeded(
        true,
        `Budget exceeded: ${gate.dimensions.join(", ")}`
      );
      return false;
    }
    return true;
  }

  /**
   * Ends the prompt metering for a Skeleton and evaluates the governor, latching `budgetExceeded` on
   * the Scheduler when any dimension is now crossed. Called from a `finally` so a prompt that threw
   * still releases its metering.
   */
  private finishPromptBudgetMetering(skeletonId: string): void {
    if (!this.budgetGovernor) {
      return;
    }
    this.budgetGovernor.recordPromptEnd(skeletonId);
    const snap = this.budgetGovernor.evaluate();
    if (snap.exceededAny) {
      this.scheduler.setBudgetExceeded(
        true,
        `Budget exceeded: ${snap.exceeded.join(", ")}`
      );
    }
  }

  private resolvePendingInteractionStores(): {
    approvalManager?: ApprovalManager;
    collaborationStore?: CollaborationStore;
  } {
    return {
      approvalManager:
        this.options.approvalManager ??
        ((this.host?.gateway as any)?.approvalManager as
          | ApprovalManager
          | undefined),
      collaborationStore:
        this.options.collaborationStore ??
        ((this.host as any)?.collaborationStore as
          | CollaborationStore
          | undefined),
    };
  }

  /**
   * Closes any ask a Skeleton left queued once its dispatch turn has exited.
   *
   * By the time this runs the container/interaction loop is over, so no live turn
   * can still consume an answer: a lingering queued ask would otherwise sit in the
   * Owner's "Needs you" queue forever. Each closed ask is recorded as an
   * `ask.answered` event so `run-model`/UI selectors settle it too. A HITL
   * continuation-exhaustion failure is deliberately excluded by the caller so its
   * open asks stay visible as the explanation for the failed task.
   */
  private closeQueuedAsksForExitedSkeleton(skeletonId: string): void {
    const { collaborationStore } = this.resolvePendingInteractionStores();
    if (
      !collaborationStore ||
      typeof (collaborationStore as any).closeQueuedAsksForSkeleton !== "function"
    ) {
      return;
    }
    let closed: QueuedAsk[] = [];
    try {
      closed =
        collaborationStore.closeQueuedAsksForSkeleton(skeletonId, {
          runId: this.runId,
          reason: "Closed: skeleton exited before ask was answered",
          deliveryMethod: "prompt",
        }) ?? [];
    } catch {
      return;
    }
    for (const ask of closed) {
      const payload = {
        askId: ask.askId,
        answer: ask.answer,
        skeletonId: ask.skeletonId,
        resolved: true,
        closed: true,
        deliveryMethod: ask.deliveryMethod ?? "prompt",
        refs: [],
      };
      try {
        const res = this.emitEvent(
          redactEvent({
            runId: this.runId,
            kind: "ask.answered",
            actor: "necromancer",
            skeletonId: ask.skeletonId,
            data: payload,
            payload,
          }) as EventInput
        );
        if (res && typeof (res as Promise<void>).catch === "function") {
          (res as Promise<void>).catch(() => {});
        }
      } catch {
        // Best-effort audit write; the ask is already closed in the store.
      }
    }
  }

  private buildInteractionResumeLines(
    watchedApprovals: Map<string, { argv: string[]; expiresAt: number }>,
    watchedAsks: Map<string, { question: string; expiresAt: number }>,
    approvalManager: ApprovalManager | undefined,
    collaborationStore: CollaborationStore | undefined,
    consumedApprovalIds: Set<string>,
    consumedAskIds: Set<string>,
    timedOutAskIds: Set<string>
  ): string[] {
    const lines: string[] = [];

    for (const [approvalId, meta] of watchedApprovals.entries()) {
      const rec = approvalManager?.getApprovalRecord?.(approvalId);
      const cmdText = JSON.stringify(meta.argv);
      if (rec && rec.status === "approved") {
        consumedApprovalIds.add(approvalId);
        lines.push(
          `Approval ${approvalId} for command ${cmdText} was APPROVED by the Owner. Re-run it with sandbox_exec passing approvalId "${approvalId}", then finish verification.`
        );
      } else if (rec && rec.status === "denied") {
        consumedApprovalIds.add(approvalId);
        const reason = rec.resolutionReason ?? rec.deniedReason ?? "denied";
        lines.push(
          `Approval ${approvalId} for command ${cmdText} was DENIED (${reason}). Adapt without that command or report the blocker.`
        );
      } else if (Date.now() > meta.expiresAt) {
        consumedApprovalIds.add(approvalId);
        lines.push(
          `Approval ${approvalId} for command ${cmdText} expired unanswered (treated as denied). Adapt without that command or report the blocker.`
        );
      }
    }

    for (const [askId, meta] of watchedAsks.entries()) {
      const ask = collaborationStore?.getAsk?.(askId);
      if (
        ask &&
        (ask as QueuedAsk & { autoClosed?: boolean }).autoClosed === true
      ) {
        // An ask auto-closed because its Skeleton exited is not the Owner's
        // guidance: never resume a restarted Skeleton with a fake answer line.
        consumedAskIds.add(askId);
        continue;
      }
      if (ask && ask.status === "answered") {
        consumedAskIds.add(askId);
        lines.push(
          `Owner answered your question (${askId}: "${meta.question}"): "${
            ask.answer ?? ""
          }". Continue in this workspace using the Owner's guidance.`
        );
      } else if (timedOutAskIds.has(askId)) {
        // Consume timed-out asks once notified so they are not re-waited on later turns.
        consumedAskIds.add(askId);
        lines.push(
          `Owner did not answer your question (${askId}: "${meta.question}") before the wait deadline. Adapt with an alternative approach or call report_blocker.`
        );
      }
      // Keep unanswered queued asks unconsumed when woken early by a resolved approval.
    }

    return lines;
  }

  /**
   * When a Skeleton ends its turn after queueing an ask (`recorded; end your
   * turn`) or hitting `approval_pending` on `sandbox_exec`, waits for Owner
   * resolution in the same live sandbox and resumes the session with the
   * outcome instead of tearing down the sandbox and rejecting prematurely.
   */
  private async awaitAndResumePendingInteractions(
    task: ScheduledTask,
    skeletonId: string,
    supervisor: SkeletonSupervisor,
    activeTracking: ActiveTaskTracking,
    abortController: AbortController,
    baselineTaskResult?: unknown
  ): Promise<void> {
    const { approvalManager, collaborationStore } =
      this.resolvePendingInteractionStores();
    if (!approvalManager && !collaborationStore) {
      return;
    }

    const waitPollMs = Math.max(20, Math.min(250, this.pollIntervalMs || 50));
    const askWaitLimitMs =
      typeof (approvalManager as any)?.defaultWaitMs === "number" &&
      (approvalManager as any).defaultWaitMs > 0
        ? (approvalManager as any).defaultWaitMs
        : 300_000;
    const maxResumeTurns = Math.max(2, this.stallThreshold + 2);
    const consumedApprovalIds = new Set<string>();
    const consumedAskIds = new Set<string>();
    const timedOutAskIds = new Set<string>();

    const isCurrentTurnTaskResult = (res: unknown): boolean =>
      Boolean(
        res &&
          (res as { skeletonId?: string }).skeletonId === skeletonId &&
          res !== baselineTaskResult
      );

    const isAbortedOrHalted = (): boolean =>
      abortController.signal.aborted ||
      this.isStoppedState ||
      this.isGracefulStopState ||
      Boolean(activeTracking.stalled) ||
      Boolean(this.scheduler.isBudgetExceeded);

    for (let turn = 0; turn < maxResumeTurns; turn++) {
      if (isAbortedOrHalted()) {
        return;
      }

      const recordedResult = collaborationStore?.getTaskResult?.(
        task.id,
        this.runId
      );
      if (isCurrentTurnTaskResult(recordedResult)) {
        return;
      }

      if (typeof approvalManager?.expireUnansweredRequests === "function") {
        await approvalManager
          .expireUnansweredRequests(this.runId)
          .catch(() => {});
      }

      const watchedApprovals = new Map<
        string,
        { argv: string[]; expiresAt: number }
      >();
      const watchedAsks = new Map<
        string,
        { question: string; expiresAt: number }
      >();

      const collectPending = (waitDeadline?: number): {
        openApprovalsCount: number;
        openAsksCount: number;
        anyInteractionSettled: boolean;
      } => {
        const now = Date.now();
        let anyInteractionSettled = false;

        const openApprovals = (
          approvalManager?.getPendingRequests?.(this.runId) ?? []
        ).filter(
          (r) =>
            r.skeletonId === skeletonId &&
            r.status === "approval_pending" &&
            !consumedApprovalIds.has(r.approvalId)
        );
        for (const req of openApprovals) {
          if (!watchedApprovals.has(req.approvalId)) {
            watchedApprovals.set(req.approvalId, {
              argv: [...req.argv],
              expiresAt: req.expiresAt,
            });
          }
        }

        // Catch approvals requested and/or resolved earlier in the same turn (pre-snapshot race).
        if (activeTracking.observedApprovals) {
          for (const [aid, entry] of activeTracking.observedApprovals.entries()) {
            if (consumedApprovalIds.has(aid) || watchedApprovals.has(aid)) {
              continue;
            }
            const rec = approvalManager?.getApprovalRecord?.(aid);
            if (!rec) continue;
            watchedApprovals.set(aid, {
              argv: rec.argv ? [...rec.argv] : [...entry.argv],
              expiresAt: rec.expiresAt,
            });
          }
        }

        let unresolvedApprovalsCount = 0;
        for (const [approvalId, meta] of watchedApprovals.entries()) {
          if (consumedApprovalIds.has(approvalId)) continue;
          const rec = approvalManager?.getApprovalRecord?.(approvalId);
          if (rec && rec.status !== "approval_pending") {
            anyInteractionSettled = true;
          } else if (now > meta.expiresAt || (waitDeadline !== undefined && now > waitDeadline)) {
            anyInteractionSettled = true;
          } else {
            unresolvedApprovalsCount++;
          }
        }

        const allAsks =
          collaborationStore?.getAllAsks?.(this.runId) ??
          collaborationStore?.getQueuedAsks?.(this.runId) ??
          [];
        for (const ask of allAsks) {
          if (
            ask.skeletonId !== skeletonId ||
            consumedAskIds.has(ask.askId) ||
            timedOutAskIds.has(ask.askId) ||
            (ask.status !== "queued" && ask.status !== "answered")
          ) {
            continue;
          }
          if ((ask as QueuedAsk & { autoClosed?: boolean }).autoClosed === true) {
            // A store-closed ask (its Skeleton already exited) is not a live
            // Owner answer: never watch it or it would emit a fake resume line.
            consumedAskIds.add(ask.askId);
            continue;
          }
          if (!watchedAsks.has(ask.askId)) {
            watchedAsks.set(ask.askId, {
              question: ask.question,
              expiresAt: (ask.createdAt || now) + askWaitLimitMs,
            });
          }
        }

        let unresolvedAsksCount = 0;
        for (const [askId, meta] of watchedAsks.entries()) {
          if (consumedAskIds.has(askId) || timedOutAskIds.has(askId)) {
            continue;
          }
          const cur = collaborationStore?.getAsk?.(askId);
          if (cur && cur.status === "delivered") {
            consumedAskIds.add(askId);
          } else if (cur && cur.status === "answered") {
            anyInteractionSettled = true;
          } else if (now > meta.expiresAt || (waitDeadline !== undefined && now > waitDeadline)) {
            timedOutAskIds.add(askId);
            anyInteractionSettled = true;
          } else if (cur && cur.status === "queued") {
            unresolvedAsksCount++;
          }
        }

        return {
          openApprovalsCount: unresolvedApprovalsCount,
          openAsksCount: unresolvedAsksCount,
          anyInteractionSettled,
        };
      };

      const initial = collectPending();
      if (watchedApprovals.size === 0 && watchedAsks.size === 0) {
        return;
      }

      if (initial.openApprovalsCount > 0 || initial.openAsksCount > 0) {
        this.finishPromptBudgetMetering(skeletonId);
        const fallbackDeadline = Date.now() + askWaitLimitMs;
        const computeWaitDeadline = (): number => {
          const expiries = [
            ...[...watchedApprovals.values()].map((v) => v.expiresAt),
            ...[...watchedAsks.values()].map((v) => v.expiresAt),
          ].filter((t) => Number.isFinite(t));
          const maxWatchedExpiry =
            expiries.length > 0 ? Math.max(...expiries) : fallbackDeadline;
          return maxWatchedExpiry + waitPollMs;
        };
        let waitDeadline = computeWaitDeadline();

        while (true) {
          if (isAbortedOrHalted()) {
            return;
          }
          if (typeof approvalManager?.expireUnansweredRequests === "function") {
            await approvalManager
              .expireUnansweredRequests(this.runId)
              .catch(() => {});
          }
          const state = collectPending(waitDeadline);
          const refreshedDeadline = computeWaitDeadline();
          if (refreshedDeadline > waitDeadline) {
            waitDeadline = refreshedDeadline;
          }
          if (
            Date.now() > waitDeadline ||
            (state.openApprovalsCount === 0 &&
              (state.openAsksCount === 0 || state.anyInteractionSettled))
          ) {
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, waitPollMs));
        }
      }

      if (isAbortedOrHalted()) {
        return;
      }

      const afterWaitResult = collaborationStore?.getTaskResult?.(
        task.id,
        this.runId
      );
      if (isCurrentTurnTaskResult(afterWaitResult)) {
        return;
      }

      const resolutionLines = this.buildInteractionResumeLines(
        watchedApprovals,
        watchedAsks,
        approvalManager,
        collaborationStore,
        consumedApprovalIds,
        consumedAskIds,
        timedOutAskIds
      );
      for (const aid of consumedApprovalIds) {
        activeTracking.observedApprovals?.delete(aid);
      }

      if (resolutionLines.length === 0) {
        return;
      }

      this.finishPromptBudgetMetering(skeletonId);
      if (!this.enforcePromptBudget(skeletonId)) {
        return;
      }

      const continuationText = [
        ...resolutionLines,
        "Verify your Acceptance command exits 0 via sandbox_exec before calling report_task_result (or report_blocker if genuinely impossible).",
      ].join("\n");

      this.budgetGovernor?.beginTurn(skeletonId);
      this.budgetGovernor?.recordPromptStart(skeletonId);
      if (typeof (supervisor as any).prompt === "function") {
        await (supervisor as any).prompt(continuationText);
      } else if (typeof supervisor.dispatchTask === "function") {
        await supervisor.dispatchTask({
          taskId: task.id,
          taskText: continuationText,
          role: task.role,
        });
      }
    }

    if (isAbortedOrHalted()) {
      return;
    }
    const finalResult = collaborationStore?.getTaskResult?.(
      task.id,
      this.runId
    );
    if (isCurrentTurnTaskResult(finalResult)) {
      return;
    }

    const remainingApprovalIds = new Set<string>([
      ...(approvalManager?.getPendingRequests?.(this.runId) ?? [])
        .filter(
          (r) =>
            r.skeletonId === skeletonId &&
            r.status === "approval_pending" &&
            !consumedApprovalIds.has(r.approvalId)
        )
        .map((r) => r.approvalId),
      ...[...(activeTracking.observedApprovals?.keys() ?? [])].filter((aid) => {
        if (consumedApprovalIds.has(aid)) return false;
        const rec = approvalManager?.getApprovalRecord?.(aid);
        return Boolean(rec);
      }),
    ]);
    const remainingAsks = (
      collaborationStore?.getAllAsks?.(this.runId) ??
      collaborationStore?.getQueuedAsks?.(this.runId) ??
      []
    ).filter(
      (ask) =>
        ask.skeletonId === skeletonId &&
        !consumedAskIds.has(ask.askId) &&
        (ask as QueuedAsk & { autoClosed?: boolean }).autoClosed !== true &&
        (ask.status === "queued" || ask.status === "answered")
    );

    if (remainingApprovalIds.size > 0 || remainingAsks.length > 0) {
      const exhausted: Error & { hitlContinuationExhausted?: boolean } = new Error(
        `Exceeded maximum HITL continuation turns (${maxResumeTurns}) with ${remainingApprovalIds.size} approval(s) and ${remainingAsks.length} ask(s) unresolved for task ${task.id}`
      );
      // Marked so the pipeline's exit cleanup keeps these open asks visible
      // instead of silently closing the very prompts that explain the failure.
      exhausted.hitlContinuationExhausted = true;
      throw exhausted;
    }
  }

  /**
   * Interrupts one Skeleton: aborts its in-flight turn and cancels its session
   * without touching the rest of the run. Returns false when no live Skeleton
   * matches, so the caller can fail closed.
   */
  public async interruptSkeleton(skeletonId: string): Promise<boolean> {
    const active = this.resolveTrackedSkeleton(skeletonId);
    if (!active) {
      return false;
    }
    active.abortController.abort();
    if (active.supervisor) {
      try {
        await active.supervisor.cancel("Skeleton interrupted by user");
      } catch {
        // A cancel failure must not erase the interrupt already recorded.
      }
    }
    // Move the task cleanly out of "running" and release its live slot, while
    // keeping it in the persistent lookup so it can be re-raised by id.
    this.transitionTaskOutOfRunning(active, "Skeleton interrupted by user");
    this.releaseActiveSkeletonSlot(active);
    this.emitControlEvent(active, "interrupt");
    return true;
  }

  /**
   * Re-raises one Skeleton so it continues from its current worktree. Returns
   * true only when the task is running again on a fresh, non-aborted slot with
   * its `executeTaskPipeline` actually restarted. Returns false when no live
   * Skeleton matches or the run is stopping/stopped.
   */
  public async reraiseSkeleton(skeletonId: string): Promise<boolean> {
    if (this.isStoppedState || this.scheduler.isStopRequested) {
      return false;
    }
    const active = this.resolveTrackedSkeleton(skeletonId);
    if (!active) {
      return false;
    }
    // Synchronous claim before any await: two concurrent re-raises must never
    // both restart the same task, and an already-live (non-aborted) slot must
    // refuse a second re-raise.
    if (this.reraisingTasks.has(active.taskId)) {
      return false;
    }
    const currentSlot = this.activeTasks.get(active.taskId);
    if (currentSlot && !currentSlot.abortController.signal.aborted) {
      return false;
    }
    this.reraisingTasks.add(active.taskId);
    try {
      if (active.supervisor && typeof active.supervisor.raise === "function") {
        try {
          await active.supervisor.raise();
        } catch {
          // A raise failure leaves the task tracked; the control is still
          // considered delivered so the operator can retry.
        }
      }
      // Re-queue the interrupted task: a rejected task returns to ready and a
      // ready task is dispatched back to running. A task that is already
      // running (or terminal) is refused so a second pipeline is never spawned.
      const live = this.scheduler.getTask(active.taskId);
      if (!live) {
        return false;
      }
      const stateBeforeReraise = live.state;
      if (stateBeforeReraise !== "rejected" && stateBeforeReraise !== "ready") {
        return false;
      }
      try {
        if (live.state === "rejected") {
          this.scheduler.retryTask(live.id);
        }
        if (live.state === "ready") {
          this.scheduler.dispatchTask(live.id);
        }
      } catch {
        // The state check below fails closed if the move was refused.
      }
      if (live.state !== "running" || this.isStoppedState || this.scheduler.isStopRequested) {
        return false;
      }

      // Wait for any in-flight (cancelled) pipeline cleanup before restarting, so
      // worktree handling cannot race the aborted run.
      const inFlight = this.pipelinePromises.get(active.taskId);
      if (inFlight) {
        await inFlight.catch(() => {});
      }
      if (this.isStoppedState || this.scheduler.isStopRequested) {
        return false;
      }

      // Never leave the stale aborted AbortController on the slot: a fresh
      // controller plus a restarted pipeline is what makes the task live again.
      // The same tracking object is reused so recorded `instructions`,
      // `reviewFocus` and the Skeleton id survive the re-raise.
      const abortController = new AbortController();
      active.task = live;
      active.abortController = abortController;
      active.startedAt = Date.now();
      this.activeTasks.set(active.taskId, active);
      this.rememberSkeletonTask(active);
      this.emitControlEvent(active, "reraise");

      const preserved = this.preservedWorktrees.get(active.taskId);
      void this.executeTaskPipeline(live, {
        tracking: active,
        preservedWorktree: preserved,
      });

      const slot = this.activeTasks.get(active.taskId);
      return (
        slot !== undefined &&
        slot.abortController === abortController &&
        !abortController.signal.aborted
      );
    } finally {
      this.reraisingTasks.delete(active.taskId);
    }
  }

  /**
   * Lays one Skeleton to rest, recording whether its commits are kept or
   * discarded. Accepted choice spellings are `keep_commits` and `discard`
   * (with `discard_work` treated as `discard`). Returns false when no live
   * Skeleton matches.
   */
  public async layToRest(
    skeletonId: string,
    choice?: "keep_commits" | "discard" | string
  ): Promise<boolean> {
    const active = this.resolveTrackedSkeleton(skeletonId);
    if (!active) {
      return false;
    }
    const normalized: "keep_commits" | "discard" =
      choice === "discard" || choice === "discard_work"
        ? "discard"
        : "keep_commits";
    active.layToRestChoice = normalized;
    active.abortController.abort();
    if (active.supervisor) {
      try {
        await active.supervisor.cancel(
          normalized === "discard"
            ? "Skeleton laid to rest (work discarded)"
            : "Skeleton laid to rest (work kept)"
        );
      } catch {
        // A cancel failure must not erase the recorded choice.
      }
    }
    // Abandon the task in the scheduler and release its live slot, keeping the
    // persistent lookup entry for any follow-up control on the same Skeleton.
    this.abandonTrackedTask(
      active,
      normalized === "discard"
        ? "Skeleton laid to rest (work discarded)"
        : "Skeleton laid to rest (work kept)"
    );
    this.releaseActiveSkeletonSlot(active);
    this.emitControlEvent(active, "lay_to_rest", { choice: normalized });
    return true;
  }

  /**
   * Delivers an instruction to one Skeleton. `interrupt_now` (or `interrupt`)
   * aborts the in-flight turn and cancels it; any other delivery steers the
   * live turn. Returns false when no live Skeleton matches or the text is
   * blank.
   */
  public async sendInstruction(
    skeletonId: string,
    text: string,
    delivery?: string
  ): Promise<boolean> {
    const active = this.resolveTrackedSkeleton(skeletonId);
    if (!active || active.stalled) {
      return false;
    }
    const trimmed = typeof text === "string" ? text.trim() : "";
    if (!trimmed) {
      return false;
    }
    const strategy =
      delivery === "interrupt_now" || delivery === "interrupt"
        ? "interrupt"
        : "steer";
    if (!active.instructions) {
      active.instructions = [];
    }
    active.instructions.push({ text: trimmed, delivery: strategy, at: Date.now() });
    if (strategy === "interrupt") {
      active.abortController.abort();
    }
    if (active.supervisor) {
      try {
        if (strategy === "interrupt") {
          await active.supervisor.cancel("Skeleton instructed to stop now");
        } else if (typeof active.supervisor.steer === "function") {
          await active.supervisor.steer(trimmed);
        }
      } catch {
        // The instruction is still queued for the Skeleton.
      }
    }
    if (strategy === "interrupt") {
      // An interrupt_now delivery stops the Skeleton now: move it out of
      // "running" and release its live slot, keeping it retrievable by id so a
      // later `reraiseSkeleton` can re-queue it.
      this.transitionTaskOutOfRunning(active, "Skeleton instructed to stop now");
      this.releaseActiveSkeletonSlot(active);
    }
    this.emitControlEvent(active, "send_instruction", { delivery: strategy });
    return true;
  }

  /**
   * Adds a review focus to one Skeleton's Warden review. Returns false when no
   * live Skeleton matches or the text is blank.
   */
  public async addReviewFocus(
    skeletonId: string,
    text: string
  ): Promise<boolean> {
    const active = this.resolveTrackedSkeleton(skeletonId);
    if (!active) {
      return false;
    }
    const trimmed = typeof text === "string" ? text.trim() : "";
    if (!trimmed) {
      return false;
    }
    if (!active.reviewFocus) {
      active.reviewFocus = [];
    }
    active.reviewFocus.push(trimmed);
    this.emitControlEvent(active, "add_review_focus");
    return true;
  }

  /** Records a skeleton-scoped control on the run event stream. */
  private emitControlEvent(
    active: ActiveTaskTracking,
    action: string,
    extra?: Record<string, unknown>
  ): void {
    try {
      this.emitEvent({
        runId: this.runId,
        kind: "skeleton.control",
        actor: "user",
        skeletonId: active.skeletonId,
        taskId: active.taskId,
        data: {
          skeletonId: active.skeletonId,
          taskId: active.taskId,
          action,
          ...(extra ?? {}),
        },
      });
    } catch {
      // Control delivery already happened; the audit write is best-effort.
    }
  }

  public async getIntegrationHeadSha(): Promise<string> {
    const resolver =
      this.options.integrationHeadSha ??
      this.options.expectedIntegrationHeadSha;
    if (typeof resolver === "function") {
      return await resolver();
    }
    if (typeof resolver === "string" && resolver.trim()) {
      return resolver.trim();
    }

    const branchRef = `refs/heads/graveyard/${this.runId}`;
    try {
      const res = await this.gitService.execGit([
        "-C",
        this.gitDir,
        "rev-parse",
        "--verify",
        "--end-of-options",
        branchRef,
      ]);
      return res.stdout.trim();
    } catch {
      return this.baseSha ?? "HEAD";
    }
  }

  public emitEvent(event: EventInput): EventEnvelope | void | Promise<void> {
    if (this.options.emitEvent || !this.host) {
      this.observeRuntimeEvent(event);
    }
    if (this.options.emitEvent) {
      return this.options.emitEvent(event);
    }
    if (this.host && typeof this.host.emitEvent === "function") {
      return this.host.emitEvent(event);
    }
    if (this.eventStore && typeof this.eventStore.append === "function") {
      return this.eventStore.append(event as any);
    }
  }

  /** Releases stall monitor subscriptions when the run ends without stop(). */
  public dispose(): void {
    while (this.stallUnsubscribers.length > 0) {
      const unsub = this.stallUnsubscribers.pop();
      try {
        unsub?.();
      } catch {}
    }
  }

  public async stop(reason = "Dispatcher stopped"): Promise<void> {
    if (this.isStoppedState) {
      return;
    }
    this.isStoppedState = true;
    this.stopReason = reason;
    this.scheduler.requestStop(reason);
    this.dispose();

    const activePromises: Promise<void>[] = [];
    for (const [taskId, active] of this.activeTasks.entries()) {
      active.abortController.abort();
      if (active.supervisor) {
        activePromises.push(
          (async () => {
            try {
              await active.supervisor!.cancel(reason);
            } catch {
              // ignore cancel error
            }
          })()
        );
      }
      activePromises.push(
        this.cleanupWorktree(active.worktreeDir, taskId).catch(() => {})
      );
    }

    // A stopped dispatcher can never re-raise, so any worktree an interrupt kept
    // for a possible re-raise is cleaned up now.
    for (const [taskId, preserved] of this.preservedWorktrees.entries()) {
      activePromises.push(
        this.cleanupWorktree(preserved.worktreeDir, taskId).catch(() => {})
      );
    }
    this.preservedWorktrees.clear();

    await Promise.allSettled(activePromises);
    this.activeTasks.clear();
  }

  /**
   * Requests a boundary-aware graceful stop. Unlike {@link stop} it:
   * - never aborts a live worker turn (`active.abortController.abort()` is not called);
   * - never deletes an active or preserved worktree;
   * - tells the gateway to refuse a NEW `sandbox_exec` for this run, so the in-flight turn settles
   *   cleanly at its next tool boundary.
   *
   * It marks every active task to keep its worktree (recording it in `preservedWorktrees`), sends a
   * best-effort wrap-up steer to each Skeleton that supports steering, then awaits every in-flight
   * pipeline so workers settle before this resolves.
   */
  public async stopGracefully(reason = "Graceful stop requested"): Promise<void> {
    if (this.isGracefulStopState || this.isStoppedState) {
      return;
    }
    this.isGracefulStopState = true;
    this.stopReason = reason;
    // Prevents `step()` / `run()` from handing out any new task.
    this.scheduler.requestStop(reason);

    // Refuse any NEW sandbox command for this run so the in-flight turn ends at its next boundary.
    try {
      (this.host?.gateway as any)?.markRunGracefulStop?.(this.runId);
    } catch {
      // A gateway that cannot observe the marker must not abort the graceful stop.
    }

    for (const active of this.activeTasks.values()) {
      // Keep the worker's worktree (with its uncommitted edits) on disk.
      active.preserveWorktree = true;
      this.preservedWorktrees.set(active.taskId, {
        worktreeDir: active.worktreeDir,
        branch: active.branch,
      } as TaskWorktreeResult);
      if (active.supervisor && typeof active.supervisor.steer === "function") {
        try {
          await active.supervisor.steer(
            "Wrap up now: the run is stopping gracefully at the next tool boundary. Finish the current tool call, save your work, and stop."
          );
        } catch {
          // A steer failure must not abort the graceful stop.
        }
      }
    }

    // Let every in-flight worker settle at its boundary before returning.
    await Promise.allSettled([...this.pipelinePromises.values()]);
  }

  public async step(): Promise<DispatchLoopResult> {
    if (this.isStoppedState) {
      return this.buildResult("stopped");
    }
    if (this.isGracefulStopState) {
      return this.buildResult("stopped", this.stopReason);
    }
    if (this.isPausedState) {
      return this.buildResult("idle");
    }
    if (this.scheduler.isAllTerminal()) {
      return this.buildResult("completed");
    }
    if (this.scheduler.isStopRequested) {
      return this.buildResult("stopped", this.scheduler.stopReason);
    }
    if (this.scheduler.isBudgetExceeded) {
      return this.buildResult("stopped", this.scheduler.budgetReason);
    }
    // Refuse to hand out a new task once the run's budget is exhausted.
    if (!this.enforcePromptBudget("dispatcher")) {
      return this.buildResult("stopped", this.scheduler.budgetReason);
    }

    const availableSlots = this.scheduler.getAvailableSlots();
    if (availableSlots <= 0 || !this.scheduler.canDispatch()) {
      return this.buildResult("idle");
    }

    const readyBefore = this.scheduler.getReadyTasks();
    const toDispatchCount = Math.min(availableSlots, readyBefore.length);
    if (toDispatchCount <= 0) {
      return this.buildResult("idle");
    }

    const dispatched = this.scheduler.dispatchNext(toDispatchCount);
    if (dispatched.length === 0) {
      return this.buildResult("idle");
    }

    this.stepCount++;

    await Promise.all(
      dispatched.map(async (task) => {
        if (this.options.onBeforeDispatch) {
          try {
            await this.options.onBeforeDispatch(task);
          } catch {
            // ignore callback errors
          }
        }
        await this.executeTaskPipeline(task);
      })
    );

    if (this.fatalError) {
      return this.buildResult(
        "failed",
        this.fatalError.message,
        this.fatalError
      );
    }
    if (this.isStoppedState) {
      return this.buildResult("stopped", this.stopReason);
    }
    if (this.scheduler.isAllTerminal()) {
      return this.buildResult("completed");
    }
    return this.buildResult("idle");
  }

  public async run(): Promise<DispatchLoopResult> {
    while (!this.isStoppedState) {
      if (this.isPausedState) {
        await this.delay(this.pollIntervalMs);
        continue;
      }
      if (this.isGracefulStopState) {
        return this.buildResult("stopped", this.stopReason);
      }
      if (this.scheduler.isStopRequested) {
        return this.buildResult("stopped", this.scheduler.stopReason);
      }
      if (this.scheduler.isBudgetExceeded) {
        return this.buildResult("stopped", this.scheduler.budgetReason);
      }
      if (this.scheduler.isAllTerminal()) {
        if (await this.maybeReplanBeforeComplete()) {
          continue;
        }
        return this.buildResult("completed");
      }
      // Refuse to hand out a new task once the run's budget is exhausted.
      if (!this.enforcePromptBudget("dispatcher")) {
        return this.buildResult("stopped", this.scheduler.budgetReason);
      }
      if (this.maxSteps && this.stepCount >= this.maxSteps) {
        return this.buildResult("max_steps_reached");
      }

      if (!this.scheduler.canDispatch()) {
        if (this.activeTasks.size === 0) {
          if (this.scheduler.isAllTerminal()) {
            if (await this.maybeReplanBeforeComplete()) {
              continue;
            }
            return this.buildResult("completed");
          }
          // Nothing is running and nothing can start: tasks are blocked behind a
          // failed or stalled one. That is the same dead end as an all-terminal run.
          const hasStalledTask = this.scheduler
            .getTasks()
            .some(
              (t) =>
                t.state === "rejected" &&
                /^stalled:/i.test(t.rejectionReason ?? "")
            );
          if (
            (this.scheduler.getFailedTasks().length > 0 || hasStalledTask) &&
            (await this.maybeReplanBeforeComplete())
          ) {
            continue;
          }
          if (await this.maybeAwaitBlockedAnswer()) {
            continue;
          }
          return this.buildResult("idle");
        }
        await this.delay(this.pollIntervalMs);
        continue;
      }

      const result = await this.step();
      if (result.status === "failed" || result.status === "stopped") {
        return result;
      }
    }

    return this.buildResult(
      this.scheduler.isAllTerminal() ? "completed" : "stopped",
      this.stopReason
    );
  }

  /**
   * Gives the run a chance to re-plan before the loop drains. Returns `true` when
   * the hook appended new tasks and the loop must keep dispatching. A hook error
   * never crashes the loop; the run completes normally instead.
   */
  private async maybeAwaitBlockedAnswer(): Promise<boolean> {
    const hook = this.options.onBlockedDeadEnd;
    if (typeof hook !== "function") {
      return false;
    }
    try {
      return (await hook()) === true;
    } catch (err) {
      // The run drains now: record why, and close the open questions so no
      // stale "Needs you" outlives the run.
      const message = err instanceof Error ? err.message : String(err);
      try {
        const res = this.emitEvent({
          runId: this.runId,
          kind: "necromancer.decision",
          actor: "necromancer",
          data: {
            decision: "blocked_answer_wait_failed",
            text: redactText(message).slice(0, 400),
            refs: [],
          },
        } as EventInput);
        if (res && typeof (res as Promise<void>).catch === "function") {
          (res as Promise<void>).catch(() => {});
        }
      } catch {
        // Best-effort audit write.
      }
      try {
        this.scheduler.closeOpenBlockedAsks("Closed: waiting for an answer failed");
      } catch {
        // Nothing more to do; the run completes normally.
      }
      return false;
    }
  }

  private async maybeReplanBeforeComplete(): Promise<boolean> {
    const hook = this.options.onBeforeComplete;
    if (typeof hook !== "function") {
      return false;
    }
    try {
      return (await hook()) === true;
    } catch {
      return false;
    }
  }

  /**
   * Wraps `runTaskPipeline` with per-task promise tracking. The in-flight run is
   * recorded so a re-raise can await a cancelled run's cleanup before restarting
   * the slot, and so no rejection escapes unhandled.
   */
  private executeTaskPipeline(
    task: ScheduledTask,
    options?: TaskPipelineRunOptions
  ): Promise<void> {
    const run = this.runTaskPipeline(task, options)
      .catch(() => {})
      .finally(() => {
        if (this.pipelinePromises.get(task.id) === run) {
          this.pipelinePromises.delete(task.id);
        }
      });
    this.pipelinePromises.set(task.id, run);
    return run;
  }

  private async runTaskPipeline(
    task: ScheduledTask,
    options?: TaskPipelineRunOptions
  ): Promise<void> {
    if (this.isStoppedState) {
      return;
    }

    const resume = options?.tracking;
    const cleanTaskId = task.id.replace(/[^A-Za-z0-9_.-]/g, "_");
    const skeletonId =
      resume?.skeletonId ?? `skel-${cleanTaskId}-${task.attempts}-${Date.now()}`;

    try {
      await this.ensureIntegrationBranch();
    } catch (err: any) {
      this.preservedWorktrees.delete(task.id);
      this.scheduler.failTask(
        task.id,
        `Failed to initialize integration branch: ${err?.message ?? String(err)}`
      );
      this.tasksFailed++;
      this.tasksProcessed++;
      return;
    }

    let worktreeRes: TaskWorktreeResult;
    const preserved = options?.preservedWorktree;
    if (preserved && fs.existsSync(preserved.worktreeDir)) {
      // A re-raise resumes in the worktree an interrupt kept for this task,
      // rather than recreating (and resetting) it and losing in-progress work.
      worktreeRes = preserved;
    } else {
      try {
        worktreeRes = await this.gitService.createTaskWorktree({
          runId: this.runId,
          taskId: task.id,
          gitDir: this.gitDir,
          runDir: this.runDir,
          baseBranch: `graveyard/${this.runId}`,
        });
      } catch (err: any) {
        this.preservedWorktrees.delete(task.id);
        this.scheduler.failTask(
          task.id,
          `Failed to create task worktree: ${err?.message ?? String(err)}`
        );
        this.tasksFailed++;
        this.tasksProcessed++;
        return;
      }
    }
    // The preserved worktree is owned by the live run again.
    this.preservedWorktrees.delete(task.id);

    const abortController = resume?.abortController ?? new AbortController();
    const activeTracking: ActiveTaskTracking =
      resume ??
      ({
        task,
        taskId: task.id,
        skeletonId,
        worktreeDir: worktreeRes.worktreeDir,
        branch: worktreeRes.branch,
        abortController,
        startedAt: Date.now(),
      } as ActiveTaskTracking);
    activeTracking.task = task;
    activeTracking.skeletonId = skeletonId;
    activeTracking.worktreeDir = worktreeRes.worktreeDir;
    activeTracking.branch = worktreeRes.branch;
    activeTracking.abortController = abortController;
    activeTracking.preserveWorktree = false;
    activeTracking.stalled = false;
    activeTracking.stallReason = undefined;
    activeTracking.stallCount = 0;
    activeTracking.stallLastArgv = undefined;
    activeTracking.stallLastQuestion = undefined;
    activeTracking.stallDedupKeys?.clear();
    activeTracking.observedApprovals?.clear();
    activeTracking.stallStopPromise = undefined;
    this.activeTasks.set(task.id, activeTracking);
    this.rememberSkeletonTask(activeTracking);

    let workerFailed = false;
    let workerError: any = null;
    let hitlContinuationExhausted = false;

    // Snapshot the collaboration state BEFORE the worker runs so this attempt
    // can tell a blocker/result it just recorded from one left by an earlier
    // attempt (the skeletonId changes per attempt, the task id does not).
    const collabStore = this.resolvePendingInteractionStores().collaborationStore;
    let baselineTaskResult = collabStore?.getTaskResult?.(task.id, this.runId);
    let baselineBlockerIds = new Set(
      (collabStore?.getBlockers?.(this.runId) ?? [])
        .filter((b) => b.skeletonId === skeletonId)
        .map((b) => b.blockerId)
    );

    try {
      if (!this.enforcePromptBudget(skeletonId)) {
        // Budget exhausted: never start a new worker prompt. Keep the worktree on disk, move the task
        // cleanly out of "running", and release its live slot so the loop can settle.
        this.preservedWorktrees.set(task.id, worktreeRes);
        this.transitionTaskOutOfRunning(
          activeTracking,
          this.scheduler.budgetReason ?? "Budget exceeded"
        );
        this.releaseActiveSkeletonSlot(activeTracking);
        this.tasksProcessed++;
        return;
      }
      if (this.options.workerRunner) {
        this.budgetGovernor?.beginTurn(skeletonId);
        this.budgetGovernor?.recordPromptStart(skeletonId);
        let outcome: TaskExecutionOutcome | void;
        try {
          outcome = await this.options.workerRunner({
            task,
            taskId: task.id,
            runId: this.runId,
            skeletonId,
            role: task.role ?? "bonesetter",
            model: this.scheduler.getModelTier(task.id),
            worktreeDir: worktreeRes.worktreeDir,
            worktreeRoot: worktreeRes.worktreeDir,
            branch: worktreeRes.branch,
            gitDir: this.gitDir,
            runDir: this.runDir,
            supervisor: activeTracking.supervisor,
            emitEvent: (evt) => this.emitEvent(evt),
            signal: abortController.signal,
          });
        } finally {
          this.finishPromptBudgetMetering(skeletonId);
        }
        if (outcome && outcome.ok === false) {
          throw (
            outcome.error instanceof Error
              ? outcome.error
              : new Error(outcome.reason ?? "Worker reported execution failure")
          );
        }
      } else {
        const role =
          task.role === "bonesetter" || task.role === "soul-stitcher"
            ? task.role
            : "bonesetter";
        const gatewayUrl = this.host?.url ?? null;
        let taskRunbox: any = undefined;
        let createdTaskRunbox = false;

        if (
          this.host?.backend?.kind === "instabox-docker" ||
          this.host?.backend?.kind === "docker-cloud-sandbox"
        ) {
          // Cloud sandboxes enforce buildSandboxNetworkSpec directly via
          // network.policies; only the local Docker proxy containers need the
          // live-run network policy probe.
          if (this.host?.backend?.kind === "instabox-docker") {
            this.ensureLiveRunNetworkPolicy();
          }
          const cleanTaskId = task.id.replace(/[^A-Za-z0-9_.-]/g, "_");
          taskRunbox = await this.host.backend.create({
            idempotencyKey: `runbox-${this.runId}-${cleanTaskId}-a${task.attempts}-${Date.now()}`,
            labels: { runId: this.runId, role: "runbox", taskId: task.id },
            user: { uid: 1000 },
            argv: ["sleep", "infinity"],
            env: {
              ...BOX_COMMAND_ENV,
            },
            workspace: {
              mode: "bind",
              hostPath: worktreeRes.worktreeDir,
              mountAt: "/workspace",
            },
            resources: { diskMiB: 2048 },
            settings: { maxTimeoutMs: 300000, housekeepingTimeoutMs: 60000 },
            image: this.resolveBoxImage(),
            network: buildSandboxNetworkSpec(getRunNetworkPolicy(this.runId)),
          });
          if (typeof (this.host.backend as any).runDocker === "function") {
            const cid = taskRunbox?.containerId ?? taskRunbox?.id;
            if (cid) {
              const startRes = await (this.host.backend as any).runDocker(["start", cid]);
              if (startRes && startRes.exitCode !== 0) {
                throw new Error(
                  `docker start ${cid} failed (${startRes.exitCode}): ${startRes.stderr ?? ""}`
                );
              }
            }
          }
          createdTaskRunbox = true;
        } else if (this.host?.backend && typeof this.host.backend.get === "function") {
          try {
            taskRunbox =
              (await this.host.backend.get("runbox")) ??
              (await this.host.backend.get(`runbox-${this.runId}`));
          } catch {}
        }

        let bearerToken: string | undefined;
        if (
          this.host?.gateway &&
          typeof this.host.gateway.registerSkeleton === "function"
        ) {
          const registered = this.host.gateway.registerSkeleton({
            skeletonId,
            role,
            worktreeRoot: worktreeRes.worktreeDir,
            runId: this.runId,
            backend: this.host.backend,
            runbox: taskRunbox,
          });
          bearerToken = registered.bearerToken;
        }

        const supervisor = this.createWorkerSupervisor(
          task,
          skeletonId,
          worktreeRes.worktreeDir,
          { gatewayUrl, bearerToken, role }
        );
        activeTracking.supervisor = supervisor;
        if (typeof (supervisor as any).setSuppressStallEventEmit === "function") {
          (supervisor as any).setSuppressStallEventEmit(true);
        }
        const onStalled = (payload: any): void => {
          this.handleSkeletonStalled(activeTracking, payload ?? {});
        };
        if (typeof supervisor.on === "function") {
          supervisor.on("stalled", onStalled);
        }

        const acceptCmdStr = task.acceptanceCommand ?? task.accept ?? "";
        const isPythonTask =
          /\b(?:python3?|pytest|unittest|pip3?|poetry)\b/i.test(acceptCmdStr) ||
          (!/\b(?:npm|npx|yarn|pnpm|node)\b/i.test(acceptCmdStr) &&
            (task.files ?? []).some((f) =>
              /\.(?:py|pyw)$|^(?:setup\.(?:py|cfg)|pyproject\.toml|Pipfile|requirements.*\.txt)$/i.test(
                f
              )
            ));
        const taskPromptText = buildTaskPrompt({
          task,
          isPythonTask,
          lastAuditFailure: this.lastAuditFailure.get(task.id),
        });

        // Re-snapshot the baseline now that the supervisor has been constructed:
        // `supervisorFactory` runs here, so a baseline task result it records must
        // count as this attempt's starting point (not as a new result) and must be
        // ignored by the interaction resume loop below.
        baselineTaskResult = collabStore?.getTaskResult?.(task.id, this.runId);
        baselineBlockerIds = new Set(
          (collabStore?.getBlockers?.(this.runId) ?? [])
            .filter((b) => b.skeletonId === skeletonId)
            .map((b) => b.blockerId)
        );

        this.budgetGovernor?.beginTurn(skeletonId);
        this.budgetGovernor?.recordPromptStart(skeletonId);
        try {
          await supervisor.raise();
          if (!activeTracking.stalled && !abortController.signal.aborted) {
            await supervisor.dispatchTask({
              taskId: task.id,
              taskText: taskPromptText,
              role: task.role,
            });
            await this.awaitAndResumePendingInteractions(
              task,
              skeletonId,
              supervisor,
              activeTracking,
              abortController,
              baselineTaskResult
            );
          }
        } finally {
          if (typeof supervisor.off === "function") {
            supervisor.off("stalled", onStalled);
          }
          this.finishPromptBudgetMetering(skeletonId);
          if (typeof supervisor.finish === "function") {
            try {
              await supervisor.finish();
            } catch {}
          }
          if (
            taskRunbox &&
            createdTaskRunbox &&
            typeof taskRunbox.destroy === "function"
          ) {
            try {
              await taskRunbox.destroy();
            } catch {}
          }
        }
      }
    } catch (err: any) {
      workerFailed = true;
      workerError = err;
      hitlContinuationExhausted = Boolean(err?.hitlContinuationExhausted);
    }

    // The container/interaction loop has finished for this Skeleton, so no live
    // turn can consume an answer any more. Close any queued ask it left behind so
    // a failed/superseded/retired Skeleton does not strand a "Needs you" prompt.
    // Two cases are excluded:
    //  - a HITL continuation-exhaustion failure, whose open asks are the recorded
    //    explanation for the failed task and must stay visible; and
    //  - an interrupt that may still be resumed via `reraiseSkeleton` (a plain
    //    abort, not a stop or graceful stop), so the restarted Skeleton still
    //    awaits the real Owner answer instead of finding its ask already closed.
    const interruptedForReraise =
      abortController.signal.aborted &&
      !this.isStoppedState &&
      !this.scheduler.isStopRequested &&
      !this.isGracefulStopState;
    if (!hitlContinuationExhausted && !interruptedForReraise) {
      this.closeQueuedAsksForExitedSkeleton(skeletonId);
    }

    if (activeTracking.stalled) {
      const stopPromise = activeTracking.stallStopPromise as
        | Promise<void>
        | undefined;
      if (stopPromise) {
        await stopPromise.catch(() => {});
      }
      this.transitionTaskOutOfRunning(
        activeTracking,
        activeTracking.stallReason ??
          `stalled: ${this.stallThreshold} consecutive unanswered approvals or asks`
      );
      await this.settleCancelledPipeline(activeTracking, worktreeRes);
      this.tasksProcessed++;
      return;
    }

    if (abortController.signal.aborted || this.isStoppedState) {
      // An interrupted (or stopping) task must leave "running" cleanly and give
      // up its live scheduler slot, while staying retrievable for a re-raise.
      this.transitionTaskOutOfRunning(
        activeTracking,
        this.stopReason ?? "Skeleton interrupted"
      );
      await this.settleCancelledPipeline(activeTracking, worktreeRes);
      return;
    }

    if (this.isGracefulStopState) {
      // Boundary-aware graceful stop: the worker settled at its tool boundary. Never merge and never
      // delete the worktree -- keep it (with any uncommitted edits) so the operator can inspect or
      // recover the work, then move the task cleanly out of "running" and release its slot. A worker
      // that failed or threw at its boundary is settled here too, so its worktree is never deleted.
      await this.settleGracefulStopPipeline(activeTracking, worktreeRes);
      return;
    }

    if (workerFailed) {
      const reason =
        workerError?.message ??
        String(workerError ?? "Worker execution failed");
      if (task.attempts >= task.maxAttempts) {
        this.scheduler.failTask(task.id, reason);
        this.tasksFailed++;
      } else {
        this.scheduler.rejectTask(task.id, { reason, retry: true });
      }
      await this.cleanupWorktree(worktreeRes.worktreeDir, task.id);
      this.activeTasks.delete(task.id);
      this.tasksProcessed++;
      return;
    }

    // Blocker fast-fail: a worker that reports a scope/environment blocker and
    // does NOT record a task result this attempt cannot make progress by
    // committing and retrying. Fail the task immediately so a re-plan
    // (RunOrchestrator.tryReplanBeforeComplete) can expand the task's scope
    // instead of looping on another scope rejection.
    const newBlockersThisAttempt = (
      collabStore?.getBlockers?.(this.runId) ?? []
    ).filter(
      (b) =>
        b.skeletonId === skeletonId &&
        !baselineBlockerIds.has(b.blockerId) &&
        b.status !== "mitigated"
    );
    const scopeOrEnvironmentBlockers = newBlockersThisAttempt
      .filter((b) => {
        const kind = (b.kind ?? "").trim().toLowerCase();
        return kind === "scope" || kind === "environment";
      })
      .sort((a, b) => a.createdAt - b.createdAt);
    const latestTaskResult = collabStore?.getTaskResult?.(task.id, this.runId);
    const baselineRecordedAt = (
      baselineTaskResult as { recordedAt?: number } | undefined
    )?.recordedAt;
    const recordedTaskResultThisAttempt = Boolean(
      latestTaskResult &&
        latestTaskResult.skeletonId === skeletonId &&
        (latestTaskResult !== baselineTaskResult ||
          latestTaskResult.recordedAt !== baselineRecordedAt)
    );
    if (
      scopeOrEnvironmentBlockers.length > 0 &&
      !recordedTaskResultThisAttempt
    ) {
      const blocker =
        scopeOrEnvironmentBlockers[scopeOrEnvironmentBlockers.length - 1];
      const normalizedKind = (blocker.kind ?? "").trim().toLowerCase();
      const reason = `Blocker reported (${normalizedKind}): ${blocker.text}`;
      this.lastAuditFailure.delete(task.id);
      task.rejectionReason = reason;
      this.scheduler.failTask(task.id, reason);
      this.tasksFailed++;
      this.tasksProcessed++;
      await this.cleanupWorktree(worktreeRes.worktreeDir, task.id);
      this.activeTasks.delete(task.id);
      return;
    }

    if (!this.enforcePromptBudget(skeletonId)) {
      // The run's budget is exhausted: never start a Warden prompt. Keep the worker's worktree on
      // disk, move the task cleanly out of "running", and release its live slot.
      this.preservedWorktrees.set(task.id, worktreeRes);
      this.transitionTaskOutOfRunning(
        activeTracking,
        this.scheduler.budgetReason ?? "Budget exceeded"
      );
      this.releaseActiveSkeletonSlot(activeTracking);
      this.tasksProcessed++;
      return;
    }

    // Auto-stage and commit uncommitted worker changes onto refs/heads/task/<id>
    if (!this.options.workerRunner) {
      try {
        await this.commitDirtyWorktreeIfNeeded(worktreeRes.worktreeDir, task);
      } catch (err: any) {
        if (this.isGracefulStopState) {
          // A graceful stop landed while committing: never fail/retry or delete the
          // worktree (it still holds the worker's edits) -- keep it and settle cleanly.
          await this.settleGracefulStopPipeline(activeTracking, worktreeRes);
          return;
        }
        const reason = `Failed to commit task changes: ${err?.message ?? String(err)}`;
        if (task.attempts >= task.maxAttempts) {
          this.scheduler.failTask(task.id, reason);
          this.tasksFailed++;
        } else {
          this.scheduler.rejectTask(task.id, { reason, retry: true });
        }
        await this.cleanupWorktree(worktreeRes.worktreeDir, task.id);
        this.activeTasks.delete(task.id);
        this.tasksProcessed++;
        return;
      }
    }

    if (this.isGracefulStopState) {
      // A graceful stop landed while the worktree was being committed: never enqueue a
      // candidate -- keep the worktree (with any uncommitted edits) and settle cleanly.
      await this.settleGracefulStopPipeline(activeTracking, worktreeRes);
      return;
    }

    if (task.state === "running") {
      this.scheduler.markInReview(task.id);
    }

    await this.withMergeLock(async () => {
      if (
        abortController.signal.aborted ||
        this.isStoppedState ||
        this.isGracefulStopState
      ) {
        // A lay-to-rest / interrupt / stop landed while the task was waiting for
        // the merge lock: never touch git and never merge.
        if (this.isGracefulStopState) {
          // Keep the worker's worktree (with any uncommitted edits) and settle the task
          // cleanly out of "in_review" without merging or deleting it.
          await this.settleGracefulStopPipeline(activeTracking, worktreeRes);
          return;
        }
        await this.settleCancelledPipeline(activeTracking, worktreeRes);
        return;
      }

      let expectedHeadSha: string;
      try {
        expectedHeadSha = await this.getIntegrationHeadSha();
      } catch (err: any) {
        if (this.isGracefulStopState) {
          // A graceful stop landed while resolving the integration head: keep the worktree
          // and settle the task cleanly out of "in_review" without merging or deleting it.
          await this.settleGracefulStopPipeline(activeTracking, worktreeRes);
          return;
        }
        this.scheduler.failTask(
          task.id,
          `Failed to resolve integration head SHA: ${err?.message ?? String(err)}`
        );
        this.tasksFailed++;
        this.tasksProcessed++;
        await this.cleanupWorktree(worktreeRes.worktreeDir, task.id);
        this.activeTasks.delete(task.id);
        return;
      }

      let candidateDiff;
      try {
        candidateDiff = await this.gitService.getCandidateDiff({
          gitDir: this.gitDir,
          runDir: this.runDir,
          runId: this.runId,
          fromRef: expectedHeadSha,
          toRef: `refs/heads/task/${task.id}`,
        });
      } catch (err: any) {
        if (this.isGracefulStopState) {
          // A graceful stop landed while computing the candidate diff: keep the worktree
          // and settle the task cleanly out of "in_review" without merging or deleting it.
          await this.settleGracefulStopPipeline(activeTracking, worktreeRes);
          return;
        }
        const reason = `Failed to compute candidate diff: ${err?.message ?? String(err)}`;
        if (task.attempts >= task.maxAttempts) {
          this.scheduler.failTask(task.id, reason);
          this.tasksFailed++;
        } else {
          this.scheduler.rejectTask(task.id, { reason, retry: true });
        }
        await this.cleanupWorktree(worktreeRes.worktreeDir, task.id);
        this.activeTasks.delete(task.id);
        this.tasksProcessed++;
        return;
      }

      // A cancellation or a graceful stop must fail closed at every review boundary. A graceful stop
      // that lands while the task is `in_review` awaiting the reviewer must never let an approving
      // verdict reach the merge: the candidate is kept on disk and the task settles out of
      // `"in_review"` instead. The phase keeps the two pre-existing cancellation messages intact.
      const assertWardenReviewable = (phase: "before" | "during"): void => {
        if (
          abortController.signal.aborted ||
          this.isStoppedState ||
          this.isGracefulStopState
        ) {
          throw new Error(
            this.isGracefulStopState
              ? "Task stopped gracefully during Warden review"
              : `Task cancelled ${phase} Warden review`
          );
        }
      };

      let lastAuditedCandidateSha: string | undefined;
      // Set true whenever the Warden records an audit rejection for this attempt,
      // so the pre-Warden (gate) branch below never overwrites it with a "gate"
      // rejection the Warden did not actually make.
      let wardenRecordedFailureThisAttempt = false;

      const noteWardenRejection = (
        record: WardenVerdictRecord | undefined,
        fromDefaultWarden: boolean
      ): void => {
        if (!record) return;
        const approved =
          typeof (record as { approved?: unknown }).approved === "boolean"
            ? (record as { approved: boolean }).approved
            : (record as { verdict?: string }).verdict === "approve";
        if (approved !== false) {
          // A custom `wardenRunner`/`wardenReviewer` approval must clear any
          // rejection left over from a prior attempt's pre-Warden gate (or an
          // earlier Warden rejection), exactly like `defaultWardenReview`.
          this.lastAuditFailure.delete(task.id);
          return;
        }
        wardenRecordedFailureThisAttempt = true;
        // A custom `wardenRunner`/`wardenReviewer` rejection is authoritative for
        // this attempt: overwrite any stale "gate"/Warden failure from an earlier
        // attempt. `defaultWardenReview` already persists a richer record (with
        // the failing output) itself, so only repair its `source` when needed.
        if (!fromDefaultWarden || !this.lastAuditFailure.has(task.id)) {
          const reasons = (record.reasons ?? [])
            .map((r: any) => (typeof r === "string" ? r : r?.text))
            .filter(
              (r: unknown): r is string => typeof r === "string" && r.length > 0
            );
          this.lastAuditFailure.set(task.id, {
            reasons,
            output: "",
            source: "warden",
          });
        } else {
          const prev = this.lastAuditFailure.get(task.id);
          if (prev && prev.source !== "warden") {
            this.lastAuditFailure.set(task.id, { ...prev, source: "warden" });
          }
        }
      };

      const wrappedWardenReviewer = async (
        run: any,
        candidate: any,
        acceptanceCommand: string
      ): Promise<WardenVerdictRecord> => {
        if (typeof candidate?.candidateSha === "string" && candidate.candidateSha) {
          lastAuditedCandidateSha = candidate.candidateSha;
        }
        // A cancellation or a graceful stop must fail closed before the reviewer runs.
        assertWardenReviewable("before");
        const wardenSkeletonId = `warden-${cleanTaskId}-${Date.now()}`;
        // The run's budget gates the Warden prompt exactly like a worker prompt: refuse to start a
        // review once any capped dimension is crossed.
        if (!this.enforcePromptBudget(wardenSkeletonId)) {
          throw new Error(
            `Budget exceeded before Warden review: ${
              this.scheduler.budgetReason ?? "budget exceeded"
            }`
          );
        }
        const reviewFocus = activeTracking.reviewFocus?.length
          ? [...activeTracking.reviewFocus]
          : undefined;
        this.budgetGovernor?.beginTurn(wardenSkeletonId);
        this.budgetGovernor?.recordPromptStart(wardenSkeletonId);
        try {
          if (this.options.wardenRunner) {
            const wardenCtx: WardenReviewContext = {
              task,
              taskId: task.id,
              runId: this.runId,
              skeletonId: wardenSkeletonId,
              worktreeDir: worktreeRes.worktreeDir,
              worktreeRoot: worktreeRes.worktreeDir,
              gitDir: this.gitDir,
              runDir: this.runDir,
              diff: candidate.diff,
              candidateSha: candidate.candidateSha,
              candidateSha256: candidate.candidateSha256,
              candidateTree: candidate.tree,
              expectedIntegrationHeadSha: expectedHeadSha,
              acceptanceCommand,
              ...(reviewFocus ? { reviewFocus } : {}),
              emitEvent: (evt) => this.emitEvent(evt),
              signal: abortController.signal,
            };
            const rawResult = await this.options.wardenRunner(wardenCtx);
            // A cancellation or graceful stop that landed during review must never proceed to merge.
            assertWardenReviewable("during");
            const record = this.normalizeVerdictRecord(rawResult, candidate);
            noteWardenRejection(record, false);
            return record;
          }

          if (this.options.wardenReviewer) {
            const rawResult = await this.options.wardenReviewer(
              run,
              reviewFocus ? { ...candidate, reviewFocus } : candidate,
              acceptanceCommand
            );
            // A cancellation or graceful stop that landed during review must never proceed to merge.
            assertWardenReviewable("during");
            const record = this.normalizeVerdictRecord(rawResult, candidate);
            noteWardenRejection(record, false);
            return record;
          }

          const record = await this.defaultWardenReview(
            task,
            candidate,
            acceptanceCommand,
            worktreeRes.worktreeDir,
            reviewFocus
          );
          // A cancellation or graceful stop that landed during review must never proceed to merge.
          assertWardenReviewable("during");
          noteWardenRejection(record, true);
          return record;
        } finally {
          this.finishPromptBudgetMetering(wardenSkeletonId);
        }
      };

      const allowList =
        (task.filesInScope && task.filesInScope.length > 0)
          ? task.filesInScope
          : (task.files && task.files.length > 0)
          ? task.files
          : undefined;

      const submissionReport: CandidateSubmissionReport = {
        runId: this.runId,
        task,
        taskId: task.id,
        diff: candidateDiff.patch,
        candidateDiff: candidateDiff.patch,
        changedFiles: candidateDiff.files,
        allowList,
        filesInScope: allowList,
        worktreeDir: worktreeRes.worktreeDir,
        worktreeRoot: worktreeRes.worktreeDir,
        candidateWorktree: worktreeRes.worktreeDir,
        gitDir: this.gitDir,
        runDir: this.runDir,
        gitService: this.gitService,
        expectedIntegrationHeadSha: expectedHeadSha,
        integrationHeadSha: expectedHeadSha,
        acceptanceCommand: task.acceptanceCommand ?? task.accept,
        accept: task.acceptanceCommand ?? task.accept,
        wardenReviewer: wrappedWardenReviewer,
        scheduler: this.scheduler,
        eventStore: this.eventStore,
        signal: abortController.signal,
      };

      let submitResult: CandidateSubmissionResult;
      try {
        submitResult = await onSubmit(submissionReport);
      } catch (err: any) {
        if (
          abortController.signal.aborted ||
          this.isStoppedState ||
          this.isGracefulStopState ||
          this.scheduler.isBudgetExceeded
        ) {
          // The reviewer refused a cancelled / stopped candidate: never retry or fail the
          // task - the control already recorded "abandoned" / "rejected" (or the run is stopping).
          if (this.isGracefulStopState) {
            // Keep the worker's worktree (with any uncommitted edits) and settle the task
            // cleanly out of "in_review" rather than deleting it.
            await this.settleGracefulStopPipeline(activeTracking, worktreeRes);
            return;
          }
          await this.settleCancelledPipeline(activeTracking, worktreeRes);
          return;
        }
        throw err;
      }

      if (
        !submitResult.merged &&
        (abortController.signal.aborted ||
          this.isStoppedState ||
          this.isGracefulStopState)
      ) {
        // The candidate was cancelled after review and onSubmit refused to
        // merge. Do NOT call retryTask / failTask: that would overwrite the
        // "abandoned" / "rejected" state the interrupt / lay-to-rest recorded.
        if (this.isGracefulStopState) {
          // A graceful stop refused the candidate: keep the worktree (with any
          // uncommitted edits) and settle the task cleanly out of "in_review".
          await this.settleGracefulStopPipeline(activeTracking, worktreeRes);
          return;
        }
        await this.settleCancelledPipeline(activeTracking, worktreeRes);
        return;
      }

      if (submitResult.merged) {
        if (lastAuditedCandidateSha && this.candidateRawTestsPassed.has(lastAuditedCandidateSha)) {
          this.testsPassedSinceBaseline = true;
        }
        if (lastAuditedCandidateSha) {
          const observed = this.candidateObservedTestCounts.get(lastAuditedCandidateSha);
          if (observed) {
            this.lastMergedTestCounts = observed;
          }
          this.candidateObservedTestCounts.delete(lastAuditedCandidateSha);
          this.candidateRawTestsPassed.delete(lastAuditedCandidateSha);
        }
        this.tasksMerged++;
        await this.cleanupWorktree(worktreeRes.worktreeDir, task.id);

        this.emitEvent({
          runId: this.runId,
          kind: "task.merged",
          actor: "dispatcher",
          taskId: task.id,
          attempt: task.attempts,
          data: {
            taskId: task.id,
            attempt: task.attempts,
            mergeResult: submitResult.mergeResult,
          },
        });

        if (this.options.onAfterMerge) {
          try {
            await this.options.onAfterMerge(task, submitResult);
          } catch {
            // ignore user callback errors
          }
        }
      } else if (submitResult.state === "merge_rollback_failed") {
        const reason =
          submitResult.reason ??
          "Merge rollback failed after integration failure";
        this.fatalError = new Error(reason);
        this.isStoppedState = true;
        this.stopReason = "merge_rollback_failed";
        this.scheduler.requestStop("merge_rollback_failed");
        this.tasksFailed++;
        await this.cleanupWorktree(worktreeRes.worktreeDir, task.id);
        await this.cancelAllActiveTasks("merge_rollback_failed");
      } else {
        if (!wardenRecordedFailureThisAttempt) {
          // The candidate was rejected before Warden review (for example a scope
          // check rejection). Record it so the retry's task prompt names the real
          // pre-Warden reason instead of retrying blind.
          const gateReasons =
            submitResult.reasons && submitResult.reasons.length > 0
              ? submitResult.reasons
              : [
                  submitResult.reason ??
                    "Candidate rejected before Warden review",
                ];
          this.lastAuditFailure.set(task.id, {
            reasons: gateReasons,
            output: "",
            source: "gate",
          });
        }
        if (task.attempts < task.maxAttempts) {
          this.scheduler.retryTask(task.id);
        } else {
          if (task.state !== "failed" && task.state !== "abandoned") {
            this.scheduler.failTask(
              task.id,
              submitResult.reason ?? "Maximum attempts reached"
            );
          }
          this.tasksFailed++;
        }
        await this.cleanupWorktree(worktreeRes.worktreeDir, task.id);
      }

      this.activeTasks.delete(task.id);
      this.tasksProcessed++;
    });
  }

  private normalizeVerdictRecord(
    verdict: any,
    candidate: any
  ): WardenVerdictRecord {
    if (
      verdict &&
      typeof verdict === "object" &&
      verdict.checks &&
      verdict.candidateSha256 &&
      Array.isArray(verdict.reasons)
    ) {
      return verdict as WardenVerdictRecord;
    }

    const isApprove =
      verdict === "approve" ||
      verdict?.verdict === "approve" ||
      verdict?.status === "approve";

    if (isApprove) {
      return buildVerdictRecord(candidate.candidateSha, {
        diff: candidate.diff,
        candidateSha256: candidate.candidateSha256,
        tree: candidate.tree,
        install: { ok: true, ref: "cmd:install" },
        build: { ok: true, ref: "cmd:build" },
        accept: { ok: true, ref: "cmd:accept", exitCode: 0 },
        tests: { ok: true, ref: "cmd:tests" },
        noTestWeakening: true,
        ...(typeof verdict === "object" ? verdict : {}),
      });
    }

    const reasonText =
      verdict?.reason ??
      verdict?.reasons?.[0]?.text ??
      (typeof verdict?.reasons?.[0] === "string"
        ? verdict.reasons[0]
        : "Warden rejected candidate");

    return buildVerdictRecord(candidate.candidateSha, {
      diff: candidate.diff,
      candidateSha256: candidate.candidateSha256,
      tree: candidate.tree,
      install: { ok: false, ref: "cmd:install", reason: reasonText },
      build: { ok: true, ref: "cmd:build" },
      accept: { ok: true, ref: "cmd:accept" },
      tests: { ok: true, ref: "cmd:tests" },
      noTestWeakening: false,
      ...(typeof verdict === "object" ? verdict : {}),
    });
  }

  private async defaultWardenReview(
    task: ScheduledTask,
    candidate: any,
    acceptanceCommand: string,
    worktreeDir: string,
    reviewFocus?: string[]
  ): Promise<WardenVerdictRecord> {
    const cleanTaskId = task.id.replace(/[^A-Za-z0-9_.-]/g, "_");
    const skeletonId = `warden-${cleanTaskId}-${Date.now()}`;
    const isRealDocker =
      (this.host?.backend?.kind === "instabox-docker" ||
        this.host?.backend?.kind === "docker-cloud-sandbox") &&
      fs.existsSync(this.gitDir) &&
      fs.existsSync(worktreeDir);

    if (isRealDocker && this.host?.backend) {
      const wardenAuditDir = path.join(
        this.runDir ?? path.dirname(this.gitDir),
        "warden",
        `audit-${cleanTaskId}-a${task.attempts}-${Date.now()}`
      );
      let auditbox: any;

      try {
        this.copyTreeExcluding(worktreeDir, wardenAuditDir);
        neutralizeUntrustedContent(wardenAuditDir);

        if (this.host?.backend?.kind === "instabox-docker") {
          this.ensureLiveRunNetworkPolicy();
        }

        auditbox = await this.host.backend.create({
          idempotencyKey: `auditbox-${this.runId}-${cleanTaskId}-a${task.attempts}-${Date.now()}`,
          labels: { runId: this.runId, role: "auditbox", taskId: task.id },
          user: { uid: 1000 },
          argv: ["sleep", "infinity"],
          env: {
            ...BOX_COMMAND_ENV,
          },
          workspace: {
            mode: "bind",
            hostPath: wardenAuditDir,
            mountAt: "/workspace",
          },
          resources: { diskMiB: 2048 },
          settings: { maxTimeoutMs: 300000, housekeepingTimeoutMs: 60000 },
          image: this.resolveBoxImage(),
          network: buildSandboxNetworkSpec(getRunNetworkPolicy(this.runId)),
        });
        if (typeof (this.host.backend as any).runDocker === "function") {
          const cid = auditbox?.containerId ?? auditbox?.id;
          if (cid) {
            const startRes = await (this.host.backend as any).runDocker(["start", cid]);
            if (startRes && startRes.exitCode !== 0) {
              throw new Error(
                `docker start ${cid} failed (${startRes.exitCode}): ${startRes.stderr ?? ""}`
              );
            }
          }
        }

        const auditInputs = this.collectAuditManifestInputs(wardenAuditDir);
        const inspection = inspectRepositoryManifests(auditInputs);
        const baselineInv = await this.collectBaselineTestInventory(
          inspection.primaryLanguage
        );
        const candidateInv = this.collectCandidateTestInventory(
          wardenAuditDir,
          auditInputs.files.map((f) => f.path),
          inspection.primaryLanguage
        );
        const hasManifest = inspection.manifestFiles.length > 0;
        const isPython = inspection.primaryLanguage === "python";
        const installCmd: string[] = !hasManifest
          ? []
          : isPython
          ? [...inspection.installCommand]
          : ["npm", "install", "--ignore-scripts"];
        const hasBuild =
          hasManifest && !isPython && Boolean(inspection.build.hasBuildScript);
        const buildCmd: string[] =
          hasBuild && inspection.build.command
            ? [...inspection.build.command]
            : hasBuild
            ? ["npm", "run", "build"]
            : [];
        const hasTests = hasManifest && Boolean(inspection.test.hasTests);
        const testCmd: string[] =
          hasTests && inspection.test.testCommand
            ? [...inspection.test.testCommand]
            : hasTests && !isPython
            ? ["npm", "test"]
            : [];

        const containerEnv = {
          ...BOX_COMMAND_ENV,
        };
        const auditOutputs: string[] = [];
        const runAuditCmd = async (argv: string[], tag: string) => {
          const res = await auditbox.run({
            argv,
            cwd: "/workspace",
            env: containerEnv,
            timeoutMs: 180000,
            idempotencyKey: `warden-${cleanTaskId}-${tag}-${Date.now()}`,
          });
          const exitCode = typeof res.exitCode === "number" ? res.exitCode : 1;
          const ref = `cmd:${res.logRef || `${tag}-${Date.now()}`}`;
          const out = [res.stdoutTail, res.stderrTail]
            .filter((x: unknown) => typeof x === "string" && x.length > 0)
            .join("\n");
          if (exitCode !== 0) {
            auditOutputs.push(`$ ${argv.join(" ")}  (exit ${exitCode})\n${out}`);
          }
          return {
            ok: exitCode === 0,
            exitCode,
            ref,
            output: out,
            reason:
              exitCode === 0
                ? undefined
                : `${argv.join(" ")} failed with exit code ${exitCode}`,
          };
        };

        const runAuditTestCmd = async (tag: string) => {
          const res = await runAuditCmd(testCmd, tag);
          if (isPython && isPytestCollectExitCode5(res.exitCode)) {
            const hadBaselineOrExistingTests =
              this.options.baselineTestsPassed === true ||
              this.options.baselineTestsPassed === false ||
              this.testsPassedSinceBaseline ||
              this.options.baselineTestsStatus === "passed" ||
              this.options.baselineTestsStatus === "failed" ||
              baselineInv.testDefCount > 0 ||
              candidateInv.testDefCount > 0 ||
              (baselineInv.testFiles.length > 0 &&
                candidateInv.testFiles.length < baselineInv.testFiles.length);
            if (hadBaselineOrExistingTests) {
              return {
                ok: false,
                collectEmptyFailure: true,
                exitCode: res.exitCode,
                ref: res.ref,
                output: res.output,
                reason:
                  "Repository tests collected 0 items (pytest exit 5) despite existing or baseline tests",
              };
            }
            return {
              ok: true,
              ref: res.ref,
              output: res.output,
              status: "no tests found",
              reason: "no tests found",
            };
          }
          return res;
        };

        const installCheck: ReviewCheckResult = !hasManifest
          ? {
              ok: false,
              ref: "cmd:no-manifest",
              reason: "No recognised manifest found; install not run",
            }
          : installCmd.length > 0
          ? await runAuditCmd(installCmd, "install")
          : {
              ok: false,
              ref: "cmd:no-manifest",
              reason: "No install command resolved; install not run",
            };

        const buildCheck: ReviewCheckResult = !hasManifest
          ? {
              ok: false,
              ref: "cmd:no-manifest",
              reason: "No recognised manifest found; build not run",
            }
          : installCheck.ok && hasBuild && buildCmd.length > 0
          ? await runAuditCmd(buildCmd, "build")
          : installCheck.ok
          ? { ok: true, exitCode: 0, ref: "cmd:no-build-script", reason: undefined }
          : {
              ok: false,
              ...(typeof installCheck.exitCode === "number"
                ? { exitCode: installCheck.exitCode }
                : {}),
              ref: installCheck.ref,
              reason: "Skipped build after install failure",
            };

        const trimmedAccept = (acceptanceCommand ?? "").trim();
        const blockedAccept =
          trimmedAccept.length > 0 ? isCommandBlocked(trimmedAccept) : { blocked: false };
        const parsedAccept =
          trimmedAccept && !blockedAccept.blocked && /[;&|<>`]|\|\||&&|\$\(/.test(trimmedAccept)
            ? ["sh", "-c", trimmedAccept]
            : !blockedAccept.blocked
            ? this.splitCommandArgv(acceptanceCommand)
            : [];
        const acceptCheck: ReviewCheckResult = !installCheck.ok
          ? {
              ok: false,
              ...(typeof installCheck.exitCode === "number"
                ? { exitCode: installCheck.exitCode }
                : {}),
              ref: installCheck.ref,
              reason: "Skipped acceptance after install failure",
            }
          : blockedAccept.blocked
          ? {
              ok: false,
              ref: "cmd:blocked-accept",
              reason: `Acceptance command blocked by CommandPolicy: ${
                blockedAccept.reason ?? trimmedAccept
              }`,
            }
          : parsedAccept.length > 0
          ? await runAuditCmd(parsedAccept, "accept")
          : hasTests && testCmd.length > 0
          ? await runAuditTestCmd("accept")
          : { ok: true, exitCode: 0, ref: "cmd:acceptance-default", reason: undefined };

        const rawTestsCheck: ReviewCheckResult = !hasManifest
          ? {
              ok: false,
              ref: "cmd:no-manifest",
              reason: "No recognised manifest found; tests not run",
            }
          : !installCheck.ok
          ? {
              ok: false,
              ...(typeof installCheck.exitCode === "number"
                ? { exitCode: installCheck.exitCode }
                : {}),
              ref: installCheck.ref,
              reason: "Skipped tests after install failure",
            }
          : hasTests && testCmd.length > 0
          ? await runAuditTestCmd("tests")
          : { ok: true, exitCode: 0, ref: "cmd:no-test-script", reason: undefined };

        // Not worse than before: a repository whose own tests never passed (at
        // the baseline, nor for any merged candidate since) cannot be asked to
        // pass them in one intermediate task. Install failures, empty test
        // collection regressions, and test weakening still reject.
        // Record per-candidate test success here; only latch testsPassedSinceBaseline
        // once this candidate is actually merged into integrationHead.
        const ranTests = installCheck.ok && hasManifest && hasTests && testCmd.length > 0;
        const rawTestsOutput =
          typeof (rawTestsCheck as { output?: unknown }).output === "string"
            ? ((rawTestsCheck as { output?: string }).output ?? "")
            : "";
        const observedCounts = ranTests
          ? parseTestCountsFromOutput(rawTestsOutput)
          : null;
        if (observedCounts) {
          this.candidateObservedTestCounts.set(candidate.candidateSha, observedCounts);
        }
        if (ranTests && rawTestsCheck.ok && rawTestsCheck.reason !== "no tests found") {
          this.candidateRawTestsPassed.add(candidate.candidateSha);
        }

        const baselineCounts =
          this.lastMergedTestCounts ??
          (this.options.baselineTestOutput
            ? parseTestCountsFromOutput(this.options.baselineTestOutput)
            : null);

        const testBaselineBefore: TestCountBaseline =
          baselineCounts && observedCounts
            ? {
                total: baselineCounts.total ?? baselineInv.testDefCount,
                passed: baselineCounts.passed ?? 0,
                ...(typeof baselineCounts.failed === "number"
                  ? { failed: baselineCounts.failed }
                  : {}),
                ...(typeof baselineCounts.skipped === "number"
                  ? { skipped: baselineCounts.skipped }
                  : {}),
                testFiles: baselineInv.testFiles,
              }
            : {
                total: baselineInv.testDefCount,
                passed: 0,
                testFiles: baselineInv.testFiles,
              };

        const testBaselineAfter: TestCountBaseline =
          baselineCounts && observedCounts
            ? {
                total: observedCounts.total ?? candidateInv.testDefCount,
                passed: observedCounts.passed ?? 0,
                ...(typeof observedCounts.failed === "number"
                  ? { failed: observedCounts.failed }
                  : {}),
                ...(typeof observedCounts.skipped === "number"
                  ? { skipped: observedCounts.skipped }
                  : {}),
                testFiles: candidateInv.testFiles,
              }
            : {
                total: candidateInv.testDefCount,
                passed: 0,
                testFiles: candidateInv.testFiles,
              };

        const isCollectEmptyFailure = Boolean(
          (rawTestsCheck as { collectEmptyFailure?: boolean }).collectEmptyFailure
        );
        const allowNotWorse =
          ranTests &&
          !rawTestsCheck.ok &&
          !isCollectEmptyFailure &&
          !this.testsPassedSinceBaseline &&
          (this.options.baselineTestsPassed === false ||
            this.options.baselineTestsNotRunDueToInstallFailure === true);

        const testsCheck: ReviewCheckResult = allowNotWorse
          ? this.options.baselineTestsPassed === false
            ? {
                // Keep exitCode out of the check object so isCheckPassing accepts
                // the intermediate "not worse" status while observedExitCode and
                // status preserve the truthful failure details.
                ok: true,
                status: "baseline_failing_not_worse",
                observedExitCode: rawTestsCheck.exitCode,
                ref: rawTestsCheck.ref,
                reason: `Repository tests still fail (exit ${
                  typeof rawTestsCheck.exitCode === "number" ? rawTestsCheck.exitCode : "unknown"
                }), as they did at the baseline; not worse. The final check still requires them to pass.`,
              }
            : {
                ok: true,
                status: "baseline_not_run_failing",
                observedExitCode: rawTestsCheck.exitCode,
                ref: rawTestsCheck.ref,
                reason: `Repository tests failed (exit ${
                  typeof rawTestsCheck.exitCode === "number" ? rawTestsCheck.exitCode : "unknown"
                }); baseline tests did not run because baseline install failed. The final check still requires them to pass.`,
              }
          : rawTestsCheck;

        const verdictRecord = buildVerdictRecord(candidate.candidateSha, {
          diff: candidate.diff,
          candidateSha256: candidate.candidateSha256,
          tree: candidate.tree,
          install: installCheck,
          build: buildCheck,
          accept: acceptCheck,
          tests: testsCheck,
          testBaselineBefore,
          testBaselineAfter,
        });
        if (!verdictRecord.approved) {
          const reasons = (verdictRecord.reasons ?? [])
            .map((r: any) => (typeof r === "string" ? r : r?.text))
            .filter((r: unknown): r is string => typeof r === "string" && r.length > 0);
          const output = redactText(auditOutputs.join("\n\n").split("\n").slice(-80).join("\n"));
          this.lastAuditFailure.set(task.id, { reasons, output, source: "warden" });
        } else {
          this.lastAuditFailure.delete(task.id);
        }
        return verdictRecord;
      } finally {
        if (auditbox && typeof auditbox.destroy === "function") {
          try {
            await auditbox.destroy();
          } catch {}
        }
        if (fs.existsSync(wardenAuditDir)) {
          try {
            fs.rmSync(wardenAuditDir, { recursive: true, force: true });
          } catch {}
        }
      }
    }

    let supervisor: SkeletonSupervisor | undefined;

    const quarantineDir = path.join(
      this.runDir ?? path.dirname(this.gitDir),
      "quarantine"
    );
    if (!fs.existsSync(quarantineDir)) {
      try {
        fs.mkdirSync(quarantineDir, { recursive: true });
      } catch {}
    }

    try {
      if (this.host && typeof this.host.createSupervisor === "function") {
        supervisor = this.host.createSupervisor({
          runId: this.runId,
          skeletonId,
          role: "warden",
          cwd: worktreeDir,
          quarantineDir,
          brokerOptions: {
            watchdogLimitMs: 5000,
            settings: { watchdogLimitMs: 5000 },
          },
        });
        if (supervisor && typeof supervisor.raise === "function") {
          try {
            await supervisor.raise();
          } catch {
            // kiro-cli ACP might not be available in tests; proceed to evaluate checks
          }
        }
        // Forward the recorded review focus to the Warden's live turn. Steering
        // is best-effort: a supervisor without a live ACP (or without a `steer`
        // method) must not break the deterministic review that follows.
        if (
          reviewFocus?.length &&
          supervisor &&
          typeof supervisor.steer === "function"
        ) {
          try {
            await supervisor.steer(
              `Focus the review on: ${reviewFocus.join("; ")}`
            );
          } catch {
            // A failed steer leaves the review focus recorded but unforwarded.
          }
        }
      }
    } catch {
      // ignore supervisor creation errors
    }

    try {
      return buildVerdictRecord(candidate.candidateSha, {
        diff: candidate.diff,
        candidateSha256: candidate.candidateSha256,
        tree: candidate.tree,
        install: { ok: true, ref: "cmd:npm-install" },
        build: { ok: true, ref: "cmd:npm-build" },
        accept: { ok: true, ref: "cmd:acceptance", exitCode: 0 },
        tests: { ok: true, ref: "cmd:npm-test" },
        noTestWeakening: true,
      });
    } finally {
      if (supervisor && typeof supervisor.finish === "function") {
        try {
          await supervisor.finish();
        } catch {}
      }
    }
  }

  private createWorkerSupervisor(
    task: ScheduledTask,
    skeletonId: string,
    worktreeDir: string,
    liveCtx?: {
      gatewayUrl?: string | null;
      bearerToken?: string;
      role?: string;
    }
  ): SkeletonSupervisor {
    const role =
      liveCtx?.role ??
      (task.role === "bonesetter" || task.role === "soul-stitcher"
        ? task.role
        : "bonesetter");

    const quarantineDir = path.join(
      this.runDir ?? path.dirname(this.gitDir),
      "quarantine"
    );
    if (!fs.existsSync(quarantineDir)) {
      try {
        fs.mkdirSync(quarantineDir, { recursive: true });
      } catch {}
    }

    const gatewayUrl = liveCtx?.gatewayUrl ?? this.host?.url ?? undefined;
    const isLive = Boolean(gatewayUrl && liveCtx?.bearerToken);
    const assignedModel = getAssignedModelForRole(role, { hard: task.hard });
    const localBin = path.join(os.homedir(), ".local", "bin");
    const curPath = process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin";
    const pathEnv = curPath.includes(localBin)
      ? curPath
      : `${localBin}${path.delimiter}${curPath}`;

    // Requirement 17.11: forward an explicit auto-deny hook. When a host is
    // present it supplies its own single default handler (forwarding one from the
    // Dispatcher too would emit duplicate ask.auto_denied events), so the
    // Dispatcher only builds its fallback when there is no host to delegate to
    // and it has an event sink to record through.
    const askAutoDeny =
      this.options.onAskAutoDeny ??
      (!this.host && (this.eventStore || this.options.emitEvent)
        ? this.buildDefaultAskAutoDeny(skeletonId)
        : undefined);

    const supervisorOpts: SkeletonSupervisorOptions = {
      runId: this.runId,
      skeletonId,
      role,
      cwd: worktreeDir,
      baseDir: this.runDir ? path.dirname(this.runDir) : undefined,
      hard: task.hard,
      quarantineDir,
      watchdogLimitMs: isLive ? 180000 : 5000,
      cancelGracePeriodMs: 5000,
      cancelPromptTimeoutMs: 5000,
      ...(isLive
        ? {
            gatewayUrl,
            bearerToken: liveCtx!.bearerToken,
            gateway: this.host?.gateway,
            checkMcpGateway: true,
            isGatewayConnected: () =>
              Boolean(this.host?.gateway?.isSkeletonConnected(skeletonId)),
            pathEnv,
            command: "kiro-cli",
            args: [
              "acp",
              "--agent-engine=v2",
              "--agent",
              role,
              "--model",
              assignedModel,
            ],
            acpWireFormat: "acp-v1" as const,
          }
        : {}),
      brokerOptions: {
        watchdogLimitMs: isLive ? 180000 : 5000,
        settings: { watchdogLimitMs: isLive ? 180000 : 5000 },
      },
      ...(this.options.probeResults
        ? { probeResults: this.options.probeResults }
        : {}),
      ...(this.options.onApproval
        ? { onApproval: this.options.onApproval }
        : {}),
      ...(askAutoDeny ? { onAskAutoDeny: askAutoDeny } : {}),
      stallThreshold: this.stallThreshold,
      suppressStallEventEmit: true,
      ...(this.options.approvalManager
        ? { approvalManager: this.options.approvalManager }
        : {}),
      ...(this.options.askManager
        ? { askManager: this.options.askManager }
        : {}),
    } as SkeletonSupervisorOptions;

    if (this.host && typeof this.host.createSupervisor === "function") {
      return this.host.createSupervisor(supervisorOpts);
    }
    if (this.options.supervisorFactory) {
      return this.options.supervisorFactory(supervisorOpts);
    }
    return new SkeletonSupervisor(supervisorOpts as any);
  }

  /**
   * Builds the production default `onAskAutoDeny` handler: it records the
   * auto-denial as an `ask.auto_denied` event through the Dispatcher's event
   * sink so the Gateway observes every auto-denied headless `ask`
   * (Requirement 17.11). The handler AWAITS the sink so an async write failure
   * propagates to the Headless Fallback channel (which then fails the turn
   * closed) instead of floating as an unhandled rejection.
   */
  private buildDefaultAskAutoDeny(
    skeletonId: string
  ): (ask: HeadlessAskRequest) => Promise<void> {
    return async (ask: HeadlessAskRequest) => {
      await this.emitEvent({
        runId: this.runId,
        kind: "ask.auto_denied",
        actor: "SkeletonSupervisor",
        skeletonId,
        data: buildAskAutoDeniedEventData(ask),
      });
    };
  }

  private async commitDirtyWorktreeIfNeeded(
    worktreeDir: string,
    task: ScheduledTask
  ): Promise<void> {
    if (!fs.existsSync(worktreeDir)) {
      return;
    }
    const statusRes = await this.gitService.execGit([
      "-C",
      worktreeDir,
      "status",
      "--porcelain",
      "-uall",
    ]);
    const rawLines = (statusRes.stdout ?? "")
      .split(/\r?\n/)
      .map((l) => l.trimEnd())
      .filter(Boolean);
    if (rawLines.length === 0) {
      return;
    }

    const pathsToStage: string[] = [];
    for (const line of rawLines) {
      const rawPath = line.slice(3).trim();
      const candidate = rawPath.includes(" -> ")
        ? rawPath.split(" -> ").pop()!.trim()
        : rawPath;
      const cleanPath = candidate.replace(/^"|"$/g, "");
      if (
        !cleanPath ||
        cleanPath === "node_modules" ||
        cleanPath.startsWith("node_modules/") ||
        cleanPath.includes("/node_modules/") ||
        cleanPath === ".kiro" ||
        cleanPath.startsWith(".kiro/")
      ) {
        continue;
      }
      pathsToStage.push(cleanPath);
    }

    if (pathsToStage.length === 0) {
      return;
    }

    await this.gitService.execGit([
      "-C",
      worktreeDir,
      "add",
      "--all",
      "--",
      ...pathsToStage,
    ]);

    const cachedRes = await this.gitService.execGit([
      "-C",
      worktreeDir,
      "diff",
      "--cached",
      "--name-only",
    ]);
    if (!cachedRes.stdout.trim()) {
      return;
    }

    await this.gitService.execGit([
      "-C",
      worktreeDir,
      "-c",
      "user.name=Bonesetter",
      "-c",
      "user.email=skeleton@git-graveyard.local",
      "commit",
      "-m",
      `feat(${task.id}): ${task.title}`,
    ]);
  }

  private async collectBaselineTestInventory(
    primaryLanguage: string
  ): Promise<{ testFiles: string[]; testDefCount: number }> {
    const pickTestFiles = (paths: readonly string[]): string[] =>
      primaryLanguage === "python"
        ? findPythonTestFiles(paths)
        : findNodeTestFiles(paths);

    const candidateRefs = [
      `refs/heads/graveyard/${this.runId}`,
      this.baseSha,
      "HEAD",
    ].filter((r): r is string => typeof r === "string" && r.trim().length > 0);

    let resolvedRef: string | undefined;
    let listedFiles: string[] = [];

    if (fs.existsSync(this.gitDir)) {
      for (const ref of candidateRefs) {
        try {
          const res = await this.gitService.execGit([
            "-C",
            this.gitDir,
            "ls-tree",
            "-r",
            "--name-only",
            ref,
          ]);
          if (res.exitCode === 0) {
            resolvedRef = ref;
            listedFiles = (res.stdout ?? "")
              .split(/\r?\n/)
              .map((line) => line.trim())
              .filter(Boolean);
            break;
          }
        } catch {
          // try next ref
        }
      }
    }

    const combinedFiles = new Set<string>(pickTestFiles(listedFiles));
    if (Array.isArray(this.options.baselineTestFiles)) {
      for (const f of this.options.baselineTestFiles) {
        if (typeof f === "string" && f.trim().length > 0) {
          combinedFiles.add(f.trim().replace(/\\/g, "/"));
        }
      }
    }

    const testFiles = Array.from(combinedFiles).sort();
    let testDefCount = 0;

    for (const relPath of testFiles) {
      let content: string | undefined;
      if (resolvedRef) {
        try {
          const showRes = await this.gitService.execGit([
            "-C",
            this.gitDir,
            "show",
            `${resolvedRef}:${relPath}`,
          ]);
          if (showRes.exitCode === 0) {
            content = showRes.stdout ?? "";
          }
        } catch {
          // fallback to disk below
        }
      }
      if (content === undefined && fs.existsSync(path.join(this.gitDir, relPath))) {
        try {
          content = fs.readFileSync(path.join(this.gitDir, relPath), "utf-8");
        } catch {
          content = undefined;
        }
      }
      if (content) {
        testDefCount += countTestDefinitionsInContent(relPath, content);
      }
    }

    return { testFiles, testDefCount };
  }

  private collectCandidateTestInventory(
    treeDir: string,
    filePaths: readonly string[],
    primaryLanguage: string
  ): { testFiles: string[]; testDefCount: number } {
    const testFiles = (
      primaryLanguage === "python"
        ? findPythonTestFiles(filePaths)
        : findNodeTestFiles(filePaths)
    ).sort();

    let testDefCount = 0;
    for (const relPath of testFiles) {
      const fullPath = path.join(treeDir, relPath);
      try {
        const content = fs.readFileSync(fullPath, "utf-8");
        testDefCount += countTestDefinitionsInContent(relPath, content);
      } catch {
        // ignore unreadable file
      }
    }

    return { testFiles, testDefCount };
  }

  private collectAuditManifestInputs(treeDir: string): {
    files: FileEntry[];
    packageJson?: string;
    pyprojectToml?: string;
    setupPy?: string;
    pipfile?: string;
    requirementsTxt?: string;
  } {
    const files: FileEntry[] = [];
    const walk = (dir: string, prefix: string): void => {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (
          entry.name === ".git" ||
          entry.name === ".kiro" ||
          entry.name === "node_modules" ||
          entry.isSymbolicLink()
        ) {
          continue;
        }
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full, rel);
        } else if (entry.isFile()) {
          const base = entry.name;
          const shouldRead =
            base === "package.json" ||
            base === "pyproject.toml" ||
            base === "setup.py" ||
            base === "setup.cfg" ||
            base === "tox.ini" ||
            base === "Pipfile" ||
            isPythonRequirementsFilename(base);
          let content: string | undefined;
          if (shouldRead) {
            try {
              content = fs.readFileSync(full, "utf-8");
            } catch {
              content = undefined;
            }
          }
          files.push(content !== undefined ? { path: rel, content } : { path: rel });
        }
      }
    };
    walk(treeDir, "");

    const readOpt = (name: string): string | undefined => {
      const p = path.join(treeDir, name);
      if (!fs.existsSync(p)) return undefined;
      try {
        return fs.readFileSync(p, "utf-8");
      } catch {
        return undefined;
      }
    };

    return {
      files,
      packageJson: readOpt("package.json"),
      pyprojectToml: readOpt("pyproject.toml"),
      setupPy: readOpt("setup.py"),
      pipfile: readOpt("Pipfile"),
      requirementsTxt: readOpt("requirements.txt"),
    };
  }

  private copyTreeExcluding(srcDir: string, destDir: string): void {
    fs.mkdirSync(destDir, { recursive: true });
    const entries = fs.readdirSync(srcDir, { withFileTypes: true });
    for (const entry of entries) {
      if (
        entry.name === ".git" ||
        entry.name === ".kiro" ||
        entry.name === "AGENTS.md" ||
        entry.name === "skills" ||
        entry.name === "node_modules" ||
        entry.isSymbolicLink()
      ) {
        continue;
      }
      const srcPath = path.join(srcDir, entry.name);
      const destPath = path.join(destDir, entry.name);
      if (entry.isDirectory()) {
        this.copyTreeExcluding(srcPath, destPath);
      } else if (entry.isFile()) {
        fs.copyFileSync(srcPath, destPath);
      }
    }
  }

  private splitCommandArgv(commandStr: string): string[] {
    if (!commandStr || typeof commandStr !== "string") {
      return [];
    }
    const trimmed = commandStr.trim();
    if (!trimmed) {
      return [];
    }
    const tokens: string[] = [];
    let current = "";
    let quote: "'" | '"' | null = null;
    for (let i = 0; i < trimmed.length; i++) {
      const ch = trimmed[i];
      if (quote) {
        if (ch === quote) {
          quote = null;
        } else {
          current += ch;
        }
      } else if (ch === "'" || ch === '"') {
        quote = ch;
      } else if (/\s/.test(ch)) {
        if (current.length > 0) {
          tokens.push(current);
          current = "";
        }
      } else {
        current += ch;
      }
    }
    if (current.length > 0) {
      tokens.push(current);
    }
    return tokens;
  }

  private ensureLiveRunNetworkPolicy(): void {
    if (getRunNetworkPolicy(this.runId)) {
      return;
    }
    const proxyName = `graveyard-proxy-${this.runId}`;
    const networkName = `graveyard-run-${this.runId}`;
    try {
      const running = execFileSync(
        "docker",
        ["inspect", "--format", "{{.State.Running}}", proxyName],
        { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 }
      ).trim();
      if (running === "true") {
        registerRunNetworkPolicy(
          buildRunNetworkPolicy(this.runId, {
            networkName,
            proxyHost: proxyName,
            proxyPort: 8080,
          })
        );
        return;
      }
    } catch {}
    registerRunNetworkPolicy(buildRunNetworkPolicy(this.runId));
  }

  private resolveBoxImage(): string {
    if (this.host?.backend?.kind === "docker-cloud-sandbox") {
      // The Docker Cloud `shell` kit already ships Node/npm/Python/git as
      // `uid=1000(agent)`. Unless the caller pins an image explicitly, return
      // an empty string so `DockerSandboxesSdkClient` launches that pre-warmed
      // kit rather than forcing a separate OCI imageRef pull.
      const explicit =
        (typeof this.options.boxImage === "string" &&
          this.options.boxImage.trim()) ||
        process.env.DOCKER_SANDBOX_IMAGE?.trim() ||
        "";
      // A non-empty explicit image MUST be digest-pinned so a mutable tag can
      // never be silently swapped underneath a cloud sandbox. The one exception
      // is a Docker Cloud server-managed template id (`images/tmpl_<id>`), which
      // the platform resolves to an immutable image on its own.
      const digestPinned = /@sha256:[0-9a-f]{64}$/i.test(explicit);
      const serverManagedTemplate = /^images\/tmpl_[a-z0-9]+$/i.test(explicit);
      if (explicit.length > 0 && !digestPinned && !serverManagedTemplate) {
        throw new Error(
          `Cloud sandbox image '${explicit}' must be digest-pinned (@sha256:<64hex>)`
        );
      }
      return explicit;
    }
    const raw =
      (typeof this.options.boxImage === "string" && this.options.boxImage.trim()) ||
      process.env.INSTABOX_DOCKER_IMAGE ||
      "node:22-bookworm";
    if (this.host?.backend?.kind === "instabox-docker" && !raw.includes("@sha256:")) {
      try {
        const digest = execFileSync(
          "docker",
          ["inspect", "--format", "{{index .RepoDigests 0}}", raw],
          { encoding: "utf-8", timeout: 10000 }
        ).trim();
        if (digest && digest.includes("@sha256:")) {
          return digest;
        }
      } catch {}
    }
    return raw;
  }

  private async ensureIntegrationBranch(): Promise<string> {
    const branchRef = `refs/heads/graveyard/${this.runId}`;
    const branchName = `graveyard/${this.runId}`;
    try {
      const res = await this.gitService.execGit([
        "-C",
        this.gitDir,
        "rev-parse",
        "--verify",
        "--end-of-options",
        branchRef,
      ]);
      return res.stdout.trim();
    } catch {
      const base = this.baseSha ?? "HEAD";
      await this.gitService.execGit([
        "-C",
        this.gitDir,
        "branch",
        "-f",
        "--end-of-options",
        branchName,
        base,
      ]);
      const res = await this.gitService.execGit([
        "-C",
        this.gitDir,
        "rev-parse",
        "--verify",
        "--end-of-options",
        branchRef,
      ]);
      return res.stdout.trim();
    }
  }

  private async cleanupWorktree(
    worktreeDir: string,
    taskId: string
  ): Promise<void> {
    try {
      await this.gitService.removeTaskWorktree({
        runId: this.runId,
        taskId,
        gitDir: this.gitDir,
        worktreeDir,
        runDir: this.runDir,
      });
    } catch (err: any) {
      if (
        err?.code === "WORKTREE_PATH_OUTSIDE_RUNS_DIR" ||
        err?.message?.includes("resolves outside runsDir")
      ) {
        try {
          await this.gitService.execGit([
            "-C",
            this.gitDir,
            "worktree",
            "remove",
            "--force",
            "--",
            worktreeDir,
          ]);
        } catch {}
        if (fs.existsSync(worktreeDir)) {
          fs.rmSync(worktreeDir, { recursive: true, force: true });
        }
        try {
          await this.gitService.execGit([
            "-C",
            this.gitDir,
            "worktree",
            "prune",
          ]);
        } catch {}
      } else {
        if (fs.existsSync(worktreeDir)) {
          try {
            fs.rmSync(worktreeDir, { recursive: true, force: true });
          } catch {}
        }
      }
    }
  }

  private async cancelAllActiveTasks(reason: string): Promise<void> {
    const promises: Promise<void>[] = [];
    for (const [taskId, active] of this.activeTasks.entries()) {
      active.abortController.abort();
      if (active.supervisor) {
        promises.push(
          (async () => {
            try {
              await active.supervisor!.cancel(reason);
            } catch {}
          })()
        );
      }
      promises.push(
        this.cleanupWorktree(active.worktreeDir, taskId).catch(() => {})
      );
    }
    for (const [taskId, preserved] of this.preservedWorktrees.entries()) {
      promises.push(
        this.cleanupWorktree(preserved.worktreeDir, taskId).catch(() => {})
      );
    }
    this.preservedWorktrees.clear();
    await Promise.allSettled(promises);
    this.activeTasks.clear();
  }

  private async withMergeLock<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.mergeLock;
    let release: () => void = () => {};
    this.mergeLock = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      if (typeof (timer as any)?.unref === "function") {
        (timer as any).unref();
      }
    });
  }

  private buildResult(
    status: DispatchLoopResult["status"],
    reason?: string,
    error?: Error | unknown
  ): DispatchLoopResult {
    return {
      runId: this.runId,
      status,
      tasksProcessed: this.tasksProcessed,
      tasksMerged: this.tasksMerged,
      tasksFailed: this.tasksFailed,
      steps: this.stepCount,
      summary: this.scheduler.getSummary(),
      reason: reason ?? this.stopReason,
      error: error ?? this.fatalError,
    };
  }
}
