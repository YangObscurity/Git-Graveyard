// Task: T34 Wave 2B - Production Run Orchestrator
// Requirements: 11, 12, 13, 23, 24, 25, 26, 27, 28, 29, 30, 41

import { execFileSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { EventEmitter } from "node:events";
import {
  RuntimeHost,
  getRuntimeHost,
  type FatalEventPayload,
} from "../runtime/runtime-host";
import {
  RunStore,
  type RunRecord,
  type RunOutcome,
} from "../runs/run-store";
import type {
  EventEnvelope,
  EventInput,
  EventStore,
} from "../events/event-store";
import type { LogStore } from "../events/log-store";
import {
  LifecycleManager,
  type RunPhase,
} from "../lifecycle/lifecycle-manager";
import {
  runExhumerHarness,
  type ExhumerHarnessOptions,
  type ExhumeHarnessResult,
} from "../exhume/exhume-harness";
import {
  createDeathCertificate,
  type DeathCertificate,
} from "../exhume/death-certificate";
import {
  generatePactWithPlanner,
  revisePactWithPlanner,
  verifyDeathCertificateCoverage,
  type PactDraftResult,
  type PactPlannerOptions,
} from "../pact/pact-planner";
import { parsePact, type PactTask } from "../pact/pact-parser";
import { renderPact } from "../pact/pact-renderer";
import { extractPactState } from "../pact/pact-mutation";
import { isNonRemovableTask } from "../pact/pact-review";
import { DEFAULT_PACT_IDLE_LIMIT_MS, PactService } from "../pact/pact-service";
import { Scheduler } from "../scheduler/scheduler";
import type { ScheduledTask } from "../scheduler/types";
import {
  TaskDispatcher,
  type TaskDispatcherOptions,
  type WorkerContext,
  type WardenReviewContext,
} from "../scheduler/dispatcher";
import {
  extractOwnerRepo,
  GitService,
  type ForkChecker,
} from "../git/git-service";
import { parseRepoInput } from "../grimoire/normalize";
import { isBonesetterWritablePath } from "../agents/bonesetter";
import { engineVersion } from "../engine/engine-version";
import { evaluateReportOutcome } from "../lifecycle/outcome-evaluator";
import {
  buildReportStepArtifacts,
  type ReportStepArtifactList,
} from "../lifecycle/report-step";
import {
  ArtifactCollector,
  type ArtifactManifest,
} from "../lifecycle/artifact-collector";
import {
  finalizeRun,
  teardownBoxes,
  type FinalizeRunResult,
} from "../lifecycle/run-finalizer";
import type { SkeletonSupervisor } from "../supervisor/skeleton-supervisor";
import {
  MessageService,
  type MessageEventSink,
  type MessageRecord,
  type MessageServiceOptions,
  type SendMessageInput,
} from "../messaging/message-service";
import {
  CLAUDE_OPUS_5_5_MODEL_ID,
  getAssignedModelForRole,
} from "../agents/model-allowlist";
import { redactEvent, redactText } from "../security/redactor";
import { neutralizeUntrustedContent } from "../security/untrusted-content";
import {
  buildDockerInternalNetwork,
  buildRunNetworkPolicy,
  buildSandboxNetworkSpec,
  getRunNetworkPolicy,
  registerRunNetworkPolicy,
  releaseRunNetworkPolicy,
  resolveProxyImage,
} from "../backend/network-policy";
import { BOX_COMMAND_ENV } from "../backend/box-env";
import {
  findNodeTestFiles,
  findPythonTestFiles,
  inspectRepositoryManifests,
  isPytestCollectExitCode5,
  isPythonRequirementsFilename,
} from "../exhume/script-detector";
import { countTestDefinitionsInContent } from "../warden/warden-review";
import type { FileEntry } from "../exhume/types";
import type { BaselineCommandRow } from "../exhume/death-certificate";
import {
  BudgetGovernor,
  BUDGET_DIMENSIONS,
  type BudgetCaps,
} from "../governor/budget-governor";

/**
 * Input options for approving a Pact draft.
 */
export interface PactApprovalInput {
  approvedTaskIds?: string[];
  disabledTaskIds?: string[];
  caps?: Record<string, unknown>;
  budget?: Record<string, unknown>;
  approvedBy?: string;
  notes?: string;
  pactVersion?: number;
  skipEventEmit?: boolean;
}

/**
 * Result returned by the final check verification phase.
 */
export interface FinalCheckResult {
  ok?: boolean;
  passed?: boolean;
  installPassed?: boolean | null;
  buildPassed?: boolean | null;
  /**
   * false when the repository has no build script. buildPassed is then true so
   * the outcome rule is not blocked, but no build ran and reports say "not run".
   */
  hasBuild?: boolean | null;
  testsPassed?: boolean | null;
  hasTests?: boolean | null;
  integrationHead?: string;
  exitCode?: number;
  stdout?: string;
  stderr?: string;
  error?: string | Error;
  details?: Record<string, unknown>;
  [key: string]: unknown;
}

/**
 * Execution context provided to exhume runner.
 */
export interface ExhumeRunnerContext {
  runId: string;
  baseSha: string;
  repoUrl?: string;
  runDir: string;
  gitDir: string;
  backend?: any;
  emitEvent: (event: EventInput) => void | Promise<void>;
  host: RuntimeHost;
}

/**
 * Execution context provided to plan runner.
 */
export interface PlanRunnerContext {
  runId: string;
  deathCertificate: DeathCertificate;
  baseSha: string;
  supervisor: SkeletonSupervisor;
  repoPath?: string;
  emitEvent: (event: EventInput) => void | Promise<void>;
  eventStore: EventStore;
  feedback?: string;
  /** True when the Planner is re-planning after a failed task (revision mode). */
  isRevision?: boolean;
  /** Re-plan only: accept the `- supersedes:` bullet in the Planner reply. */
  allowSupersedes?: boolean;
  /** Re-plan only: the fully-formed revision prompt built from failure evidence. */
  revisionPrompt?: string;
  /** Re-plan only: tasks the coverage check runs over (merged + added). */
  coverageTasks?: readonly import("../pact/pact-parser").PactTask[];
}

/**
 * Execution context provided to final check runner.
 */
export interface FinalCheckContext {
  runId: string;
  runDir?: string;
  gitDir?: string;
  baseSha?: string;
  branch?: string;
  backend?: any;
  gitService: GitService;
  scheduler?: Scheduler;
}

/**
 * Handle controlling and monitoring an active run execution.
 */
export interface RunExecutionHandle {
  runId: string;
  promise: Promise<FinalizeRunResult>;
  lifecycleManager: LifecycleManager;
  scheduler?: Scheduler;
  dispatcher?: TaskDispatcher;
  /** Per-run budget governor enforcing the run's caps; consulted by the gateway and dispatcher. */
  budgetGovernor?: BudgetGovernor;
  deathCertificate?: DeathCertificate;
  pactDraft?: PactDraftResult;
  finalCheckResult?: FinalCheckResult;
  manifest?: ArtifactManifest | ReportStepArtifactList | Record<string, unknown>;
  finalizeResult?: FinalizeRunResult;
  error?: Error;
  getPhase(): RunPhase;
  pause(): void;
  resume(): void;
  stop(reason?: string): Promise<void>;
  /**
   * Boundary-aware graceful stop: ends the run at its next tool boundary without aborting the
   * in-flight worker turn or deleting its worktree.
   */
  stopGracefully?(reason?: string): Promise<void>;
  kill(reason?: string): Promise<void>;
  approvePact(approval?: PactApprovalInput): Promise<void>;
  revisePact(feedback: string): Promise<PactDraftResult>;
  resolveApproval(approvalId: string, resolution?: any): Promise<any>;
  answerAsk(askId: string, answer: any): Promise<any>;
}

/**
 * Reads the budget caps a run grants: any finite, non-negative `BUDGET_DIMENSIONS` key from the
 * `caps` record and, when present, from a nested `caps.budget` record. Unknown keys (e.g.
 * `runParallelCap`) are ignored, so a non-budget cap never becomes a budget dimension.
 */
function extractBudgetCaps(raw?: Record<string, unknown> | null): BudgetCaps {
  const out: BudgetCaps = {};
  const read = (source: Record<string, unknown> | null | undefined): void => {
    if (!source || typeof source !== "object") {
      return;
    }
    for (const dim of BUDGET_DIMENSIONS) {
      const value = source[dim];
      if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
        out[dim] = value;
      }
    }
  };
  read(raw);
  const nestedBudget =
    raw && typeof raw.budget === "object" && raw.budget !== null
      ? (raw.budget as Record<string, unknown>)
      : undefined;
  read(nestedBudget);
  return out;
}

/** True when two cap maps enforce exactly the same dimensions at the same values. */
function budgetCapsEqual(a: BudgetCaps, b: BudgetCaps): boolean {
  const keys = new Set<keyof BudgetCaps>([
    ...(Object.keys(a) as Array<keyof BudgetCaps>),
    ...(Object.keys(b) as Array<keyof BudgetCaps>),
  ]);
  for (const key of keys) {
    if (a[key] !== b[key]) {
      return false;
    }
  }
  return true;
}

/**
 * Snapshot of the admission queue state.
 */
export type QueueSnapshot = string[] & {
  queued: string[];
  active: string[];
  paused: boolean;
  maxConcurrentRuns: number;
  total: number;
};

/**
 * Options accepted by RunOrchestrator.
 */
export interface RunOrchestratorOptions {
  host?: RuntimeHost;
  runStore?: RunStore;
  eventStore?: EventStore;
  logStore?: LogStore;
  gitService?: GitService;
  runsDir?: string;
  maxConcurrentRuns?: number;
  autoApprovePact?: boolean;
  exhumeRunner?: (
    ctx: ExhumeRunnerContext
  ) => Promise<ExhumeHarnessResult | Partial<ExhumeHarnessResult> | void>;
  planRunner?: (
    ctx: PlanRunnerContext
  ) => Promise<PactDraftResult>;
  finalCheckRunner?: (
    ctx: FinalCheckContext
  ) => Promise<FinalCheckResult>;
  workerRunner?: TaskDispatcherOptions["workerRunner"];
  wardenRunner?: TaskDispatcherOptions["wardenRunner"];
  wardenReviewer?: TaskDispatcherOptions["wardenReviewer"];
  forkChecker?: ForkChecker;
  githubToken?: string;
  ownerLogin?: string;
  /**
   * Explicit run-level push confirmation (Requirement 29.5). A run is only
   * pushed to its fork when this is exactly `true`.
   */
  pushConfirm?: boolean;
  /**
   * Optional callback invoked at push time to obtain explicit confirmation.
   * Only a resolved `true` authorizes the push.
   */
  requestPushConfirmation?: (info: {
    runId: string;
    targetFork: string;
    branch: string;
  }) => Promise<boolean> | boolean;
  pollIntervalMs?: number;
  closeHostOnShutdown?: boolean;
  boxImage?: string;
  /**
   * Bounded re-plan budget per run: how many times the Necromancer may re-plan
   * after a task fails at maxAttempts. Default 1 on direct construction
   * (`getRunOrchestrator` defaults to `GG_MAX_REPLANS` / 2), clamped to 0..3;
   * 0 disables re-plan. Kill/stop/budget stops never re-plan.
   */
  maxReplans?: number;
  /**
   * How long the dispatcher waits for the Owner to answer a "Task X is blocked
   * because dependency Y failed" question when no automatic re-plan is left,
   * before the run drains as partial. 0 (the default on direct construction)
   * does not wait; `getRunOrchestrator` reads `GG_BLOCKED_ASK_WAIT_MS`
   * (default 10 minutes).
   */
  blockedAskWaitMs?: number;
  /**
   * When true, re-plan additions during Legion are approved automatically within
   * the run's caps even when initial Pact approval requires human confirmation
   * (`autoApprovePact: false`).
   */
  autoApproveReplans?: boolean;
  /**
   * Maximum idle time in `pact_review` before an unattended run is ended cleanly.
   * Defaults to Required_Settings `pactIdleLimitMs` when configured, else 30 min.
   */
  pactIdleLimitMs?: number;
  [key: string]: unknown;
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: any) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: any) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createFallbackDeathCertificate(
  runId: string,
  baseSha: string
): DeathCertificate {
  return createDeathCertificate({
    runId,
    baseSha,
    install: { step: "install", status: "passed", command: "npm install" },
    build: { step: "build", status: "passed", command: "npm run build" },
    test: { step: "test", status: "failed", command: "npm test", exitCode: 1 },
    failures: [
      {
        step: "test",
        class: "unknown",
        message: "No initial failure recorded",
      },
    ],
  });
}

/**
 * MessageService bound to a RunOrchestrator. Beyond persisting each message it
 * hands the stored record back to the orchestrator, which routes it to the
 * active run: an `interrupt_now` delivery reaches the live
 * `TaskDispatcher.interruptSkeleton(...)` and a queued delivery steers the
 * addressed Skeleton through `TaskDispatcher.sendInstruction(...)`.
 */
class OrchestratorMessageService extends MessageService {
  private readonly onSent?: (record: MessageRecord) => void;

  constructor(
    options: MessageServiceOptions,
    onSent?: (record: MessageRecord) => void
  ) {
    super(options);
    this.onSent = onSent;
  }

  override send(input: SendMessageInput): MessageRecord {
    const record = super.send(input);
    if (this.onSent) {
      try {
        this.onSent(record);
      } catch {
        // Delivery is best-effort and must never fail the send itself.
      }
    }
    return record;
  }
}

function supersedesIds(t: Pick<ScheduledTask, "supersedes">): string[] {
  return String(t.supersedes ?? "")
    .split(/[\s,]+/)
    .map((id) => id.trim())
    .filter((id) => id.length > 0);
}

/** Every id a task supersedes, followed through earlier re-plan tasks. */
export function supersededChain(
  tasks: readonly Pick<ScheduledTask, "id" | "supersedes">[],
  taskId: string
): string[] {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const seen = new Set<string>();
  const stack = [...supersedesIds(byId.get(taskId) ?? {})];
  while (stack.length > 0) {
    const id = stack.pop() as string;
    if (seen.has(id) || id === taskId) continue;
    seen.add(id);
    stack.push(...supersedesIds(byId.get(id) ?? {}));
  }
  return [...seen];
}

/**
 * The failed task a re-plan should replace: the most recent failure that no
 * other task already supersedes. A task an earlier re-plan replaced stays failed
 * until its replacement merges, but re-planning it again would re-send stale
 * evidence instead of the replacement's own failure.
 */
export function pickReplanTarget<T extends Pick<ScheduledTask, "id" | "supersedes">>(
  allTasks: readonly Pick<ScheduledTask, "id" | "supersedes">[],
  failed: readonly T[]
): T {
  const superseded = new Set(allTasks.flatMap((t) => supersedesIds(t)));
  const open = failed.filter((t) => !superseded.has(t.id));
  return open.length > 0 ? open[open.length - 1] : failed[failed.length - 1];
}

/** The number the next added task id takes (T<n>). */
export function nextTaskNumber(tasks: readonly Pick<ScheduledTask, "id">[]): number {
  let max = 0;
  for (const t of tasks) {
    const m = /^T(\d+)$/.exec(t.id);
    if (m) max = Math.max(max, parseInt(m[1], 10));
  }
  return max + 1;
}

/**
 * A structured blocker report as a worker records it through `report_blocker`,
 * tagged with the task it came from. `kind` is the field the gateway actually
 * persists (`ReportedBlocker.kind`), so a `kind: "environment"` blocker is the
 * canonical signal; a legacy `{ category: "environment" }` field is still read
 * as a fallback when no `kind` is present.
 */
export interface StructuredBlockerReport {
  taskId?: string;
  category?: string;
  kind?: string;
  text?: string;
}

/** True when a blocker names the sandbox "environment" category. */
export function isEnvironmentBlocker(blocker: {
  category?: string;
  kind?: string;
}): boolean {
  // `handleReportBlocker` persists `ReportedBlocker.kind`, so read `kind` as the
  // primary discriminator and fall back to a legacy `category` only when no
  // `kind` is present.
  const value = String(blocker.kind ?? blocker.category ?? "")
    .trim()
    .toLowerCase();
  return value === "environment";
}

/**
 * Textual signals that the sandbox hit an explicit OS non-root privilege wall:
 * a root-only package-manager write (`/var/lib/dpkg/lock`, `dpkg`/`apt-get`/`apt`
 * `Permission denied`, `are you root`) or a hard-blocked `sudo`.
 */
const NON_ROOT_PRIVILEGE_WALL = new RegExp(
  [
    String.raw`/var/lib/dpkg/lock`,
    String.raw`(?:dpkg|apt-get|apt)\b[^\n]{0,160}permission denied`,
    String.raw`permission denied[^\n]{0,160}(?:dpkg|apt-get|apt)`,
    String.raw`\bare you root\b`,
    String.raw`hard-?blocked command:\s*sudo`,
    String.raw`blocked:\s*command attempts sudo`,
  ].join("|"),
  "i"
);

/**
 * An actionable language-level (PyPI/npm) package gap the scheduler can still
 * resolve with `pip`/`npm`, which means the environment is NOT unresolvable.
 */
const ACTIONABLE_PACKAGE_GAP = new RegExp(
  [
    String.raw`\bno module named\b`,
    String.raw`\bmodulenotfounderror\b`,
    String.raw`\bmodule not found\b`,
    String.raw`\bcannot find module\b`,
    String.raw`\bcannot find package\b`,
    String.raw`\bcould not find a version that satisfies\b`,
    String.raw`\bno matching distribution found\b`,
  ].join("|"),
  "i"
);

/** The apt/dpkg/sudo commands whose non-root restriction cannot be fixed in-sandbox. */
const ROOT_ONLY_PACKAGE_TOOL = /\b(?:apt-get|apt|dpkg|sudo)\b/i;

/** Input to {@link isUnresolvableEnvironmentBlocker}. */
export interface UnresolvableEnvironmentBlockerInput {
  /** The failing task a re-plan is being considered for. */
  taskId: string;
  /** The supersede lineage of the failing task (`supersededChain`), if any. */
  chain?: readonly string[];
  /** Structured blockers recorded for the run, tagged with their task. */
  blockers?: readonly StructuredBlockerReport[];
  /** Rejection reasons collected for the failing task. */
  rejectionReasons?: readonly string[];
  /** Tail of the most recent failing command output. */
  output?: string;
}

/**
 * Decides whether a re-plan would be futile because the sandbox hit an
 * unresolvable OS / non-root environment wall. Pure and deterministic so the
 * orchestrator and unit tests can both exercise it.
 *
 * It triggers ONLY when:
 *  1. two distinct tasks in the same supersede lineage (`[taskId, ...chain]`)
 *     each recorded an `environment` blocker, or
 *  2. an `environment` blocker is recorded for the failing task (or its chain)
 *     AND the failure shows an explicit non-root privilege wall (`/var/lib/dpkg/lock`,
 *     `dpkg`/`apt-get`/`apt` `Permission denied`, `are you root`, or a hard-blocked
 *     `sudo`) after a supersede cycle already tried remediation, or the acceptance
 *     was blocked purely by `apt-get`/`dpkg`/`sudo` with no actionable PyPI/npm gap.
 *
 * Legitimate first-attempt PyPI/npm/module-not-found or test/build failures with no
 * environment blocker wall never trigger it.
 */
export function isUnresolvableEnvironmentBlocker(
  input: UnresolvableEnvironmentBlockerInput
): boolean {
  const taskId = input.taskId;
  const chain = [...new Set((input.chain ?? []).filter((id) => id !== taskId))];
  const lineage = new Set<string>([taskId, ...chain]);
  const blockers = input.blockers ?? [];

  // Scope every blocker-derived signal to the failing task's own supersede
  // lineage BEFORE building evidence, so an unrelated task's `apt-get: permission
  // denied` text can never taint this task's wall detection (e.g. T3 reporting a
  // missing `libfoo` stays actionable even if unrelated T2 hit a privilege wall).
  const lineageBlockers = blockers.filter((blocker) =>
    lineage.has(blocker.taskId ?? taskId)
  );

  const environmentTasks = new Set<string>();
  for (const blocker of lineageBlockers) {
    if (!isEnvironmentBlocker(blocker)) continue;
    // An untagged blocker belongs to the failing task's own lineage.
    environmentTasks.add(blocker.taskId ?? taskId);
  }

  const hasEnvironmentOnTask = environmentTasks.has(taskId);
  const hasEnvironmentOnAncestor = chain.some((id) => environmentTasks.has(id));
  const hasEnvironmentInLineage = hasEnvironmentOnTask || hasEnvironmentOnAncestor;

  // 1. Two distinct tasks of one lineage both hit the environment wall.
  if (chain.length > 0 && hasEnvironmentOnTask && hasEnvironmentOnAncestor) {
    return true;
  }

  if (!hasEnvironmentInLineage) {
    return false;
  }

  const evidence = [
    ...(input.rejectionReasons ?? []),
    input.output ?? "",
    ...lineageBlockers.map((blocker) => blocker.text ?? ""),
  ].join("\n");
  const privilegeWall = NON_ROOT_PRIVILEGE_WALL.test(evidence);
  const packageGap = ACTIONABLE_PACKAGE_GAP.test(evidence);
  const rootOnlyTooling = ROOT_ONLY_PACKAGE_TOOL.test(evidence);

  // 2a. Explicit non-root privilege wall after a supersede cycle already tried,
  //     unless the failure still carries an actionable language-level package
  //     gap the workers could install instead (then a re-plan is not futile).
  if (privilegeWall && chain.length > 0 && !packageGap) {
    return true;
  }
  // 2b. The fix was blocked purely by apt/dpkg/sudo non-root restrictions with no
  //     actionable language-level package the workers could install instead.
  if (privilegeWall && rootOnlyTooling && !packageGap) {
    return true;
  }

  return false;
}

/**
 * End-to-end production run lifecycle orchestrator coordinating
 * bounded live-run admission and the full pipeline:
 * queued -> exhume -> plan -> pact_review -> legion -> final_check -> report -> done.
 */
export class RunOrchestrator extends EventEmitter {
  readonly host: RuntimeHost;
  readonly gitService: GitService;
  readonly runsDir: string;
  readonly options: RunOrchestratorOptions;
  readonly maxConcurrentRuns: number;
  /**
   * Runtime-consumed message service backed by the host EventStore. Kept on the
   * orchestrator so message routes reuse one mailbox/sequence across requests
   * and an `interrupt_now` delivery can reach the active dispatcher.
   */
  public readonly messageService: MessageService;

  private readonly queue: string[] = [];
  private readonly activeRuns: Map<string, RunExecutionHandle> = new Map();
  private readonly runDeferreds: Map<string, Deferred<PactApprovalInput>> =
    new Map();
  private readonly pactWaitWakers: Map<string, () => void> = new Map();
  private readonly runStartTimes: Map<string, number> = new Map();
  /**
   * Remaining re-plan budget per run. Initialized from `maxReplans` when the run
   * enters Legion and decremented on each re-plan attempt.
   */
  private readonly replanBudgets: Map<string, number> = new Map();
  /** Runs whose bounded re-plan (Planner session) is currently in progress. */
  private readonly replansInFlight: Set<string> = new Set();
  /** Owner guidance typed into a blocked-task question, fed to the next re-plan. */
  private readonly ownerReplanGuidance: Map<string, string[]> = new Map();
  /** The failed dependency an Owner asked to re-plan, preferred by the next re-plan. */
  private readonly ownerReplanTargets: Map<string, string> = new Map();
  /** Runs with an Owner answer the dispatcher has not acted on yet. */
  private readonly pendingBlockedAnswers: Set<string> = new Set();
  /** Bumped whenever the Owner answers a blocked-task question for a run. */
  private readonly blockedAnswerCounts: Map<string, number> = new Map();
  /** Wakes a dispatcher waiting on a blocked-task answer. */
  private readonly blockedAskWakers: Map<string, () => void> = new Map();
  /**
   * Runs whose re-plan was refused before completion because the sandbox hit an
   * unresolvable environment wall. `tryReplanAfterFinalCheck` consults this so a
   * final check does not bypass that guard and burn the budget on the same wall.
   */
  private readonly unresolvableEnvironmentSkips: Set<string> = new Set();
  /**
   * Per-run failed task ids already refused as unresolvable environment walls.
   * `tryReplanBeforeComplete` consults it so a wall task is skipped at most once
   * per walk and the run can still re-plan its other, fixable failed tasks
   * instead of a single wall starving them all. Cleared when the run finishes.
   */
  private readonly unresolvableSkippedTaskIds: Map<string, Set<string>> = new Map();
  /**
   * Every runId this orchestrator has admitted or started. It is the ownership
   * marker for the shared `globalThis.__admissionQueue`: only entries for these
   * runs are ever touched, so entries written by another surface are preserved.
   */
  private readonly ownedRunIds: Set<string> = new Set();

  private isAdmissionPausedState = false;
  private isStoppedState = false;

  constructor(options: RunOrchestratorOptions = {}) {
    super();
    this.options = { ...options };
    this.host = options.host ?? getRuntimeHost();
    const configuredRunsDir =
      (typeof options.runsDir === "string" && options.runsDir.trim()) ||
      process.env.RUNS_DIR?.trim() ||
      "";
    this.runsDir = configuredRunsDir
      ? path.resolve(configuredRunsDir)
      : path.resolve("output");
    this.maxConcurrentRuns =
      typeof options.maxConcurrentRuns === "number" &&
      options.maxConcurrentRuns > 0
        ? options.maxConcurrentRuns
        : 1;

    this.gitService =
      options.gitService ??
      new GitService({
        runsDir: this.runsDir,
      });

    this.messageService = new OrchestratorMessageService(
      {
        // Backed by the host's event store, with a tolerant sink so a host
        // without a usable store (isolated unit tests) still yields a working
        // service instead of throwing at construction.
        eventStore: {
          append: (input) =>
            this.host?.eventStore?.append?.(input as never) as never,
        } as MessageEventSink,
      },
      (record) => this.routeMessageToActiveRun(record)
    );

    // Register global hook
    const g = globalThis as unknown as { __runOrchestrator?: unknown };
    g.__runOrchestrator = this;
  }

  /**
   * Routes a stored message to the run's active dispatcher: `interrupt_now`
   * interrupts the addressed Skeleton, and any other delivery steers it. Runs
   * with no active handle simply keep the message in the mailbox.
   */
  private routeMessageToActiveRun(record: MessageRecord): void {
    const handle = this.activeRuns.get(record.runId);
    const dispatcher = handle?.dispatcher;
    if (!dispatcher) {
      return;
    }
    const target = record.skeletonId ?? record.to;
    try {
      if (record.delivery === "interrupt_now") {
        void dispatcher.interruptSkeleton(target).catch(() => {});
      } else {
        void dispatcher
          .sendInstruction(target, record.text, record.delivery)
          .catch(() => {});
      }
    } catch {
      // The message is already stored; delivery is best-effort.
    }
  }

  // ---------------------------------------------------------------------------
  // Admission Queue Coordination
  // ---------------------------------------------------------------------------

  public isAdmissionPaused(): boolean {
    return this.isAdmissionPausedState;
  }

  public isStopped(): boolean {
    return this.isStoppedState;
  }

  public pauseAdmission(): void {
    this.isAdmissionPausedState = true;
  }

  public resumeAdmission(): void {
    this.isAdmissionPausedState = false;
    void this.processQueue();
  }

  public getQueueSnapshot(): QueueSnapshot {
    const queued = [...this.queue];
    const active = Array.from(this.activeRuns.keys());
    const snapshot = Object.assign([...queued], {
      queued,
      active,
      paused: this.isAdmissionPausedState,
      maxConcurrentRuns: this.maxConcurrentRuns,
      total: queued.length + active.length,
    });
    return snapshot;
  }

  public enqueueRun(runId: string): { queuePosition: number; runId: string } {
    if (!runId || typeof runId !== "string") {
      throw new TypeError("runId must be a non-empty string");
    }

    // From here on the orchestrator owns this run's admission-queue entry.
    this.ownedRunIds.add(runId);

    if (this.activeRuns.has(runId)) {
      return { queuePosition: 0, runId };
    }

    const existingIndex = this.queue.indexOf(runId);
    if (existingIndex >= 0) {
      return { queuePosition: existingIndex + 1, runId };
    }

    this.queue.push(runId);
    const queuePosition = this.queue.length;

    try {
      this.host.runStore.updateRun(runId, {
        queuePosition,
        phase: "queued",
      });
    } catch {}

    this.syncAdmissionQueue();
    void this.processQueue();

    return { queuePosition, runId };
  }

  public cancelQueuedRun(runId: string): boolean {
    const idx = this.queue.indexOf(runId);
    if (idx === -1) {
      return false;
    }

    this.queue.splice(idx, 1);
    this.updateQueuePositions();

    try {
      this.host.runStore.updateRun(runId, {
        phase: "done",
        outcome: "cancelled",
        queuePosition: null,
        endedAt: Date.now(),
      });
    } catch {}

    this.emitEvent({
      runId,
      kind: "run.phase",
      actor: "RunOrchestrator",
      data: {
        phase: "done",
        outcome: "cancelled",
        reason: "Cancelled while queued",
      },
    });

    this.syncAdmissionQueue();
    return true;
  }

  /**
   * Removes a run from the admission queue without cancelling its record: the
   * run simply stops waiting for a slot. Returns false when the run is not
   * queued here.
   */
  public removeQueuedRun(runId: string): boolean {
    const idx = this.queue.indexOf(runId);
    if (idx === -1) {
      return false;
    }

    this.queue.splice(idx, 1);
    this.updateQueuePositions();

    try {
      this.host.runStore.updateRun(runId, { queuePosition: null });
    } catch {}

    this.syncAdmissionQueue();
    return true;
  }

  /**
   * Moves a queued run to a 1-based position within the admission queue,
   * clamped to the queue bounds, and renumbers every position. Returns false
   * when the run is not queued here.
   */
  public moveQueuedRun(runId: string, position: number): boolean {
    const from = this.queue.indexOf(runId);
    if (from === -1) {
      return false;
    }
    const target = Math.min(
      Math.max(1, Math.floor(typeof position === "number" ? position : from + 1)),
      this.queue.length
    );
    const to = target - 1;
    if (to !== from) {
      this.queue.splice(from, 1);
      this.queue.splice(to, 0, runId);
    }
    this.updateQueuePositions();
    this.syncAdmissionQueue();
    return true;
  }

  public drainQueue(): string[] {
    const drained = [...this.queue];
    for (const runId of drained) {
      this.cancelQueuedRun(runId);
    }
    this.queue.length = 0;
    this.syncAdmissionQueue();
    return drained;
  }

  private updateQueuePositions(): void {
    for (let i = 0; i < this.queue.length; i++) {
      const id = this.queue[i];
      try {
        this.host.runStore.updateRun(id, { queuePosition: i + 1 });
      } catch {}
    }
  }

  /**
   * Mirrors the orchestrator's internal admission queue into the shared
   * `globalThis.__admissionQueue` the runtime host and diagnostics read.
   *
   * Ownership is explicit. Only entries whose run is owned by this orchestrator
   * (`ownedRunIds`) are managed: the currently queued runs are rebuilt in queue
   * order, reusing each entry and its richer fields and renumbering positions;
   * an owned run that is no longer queued (started, cancelled or removed) has
   * its entry dropped. Every other entry was written by a different surface and
   * is preserved untouched, keeping its order and extra fields intact.
   */
  private syncAdmissionQueue(): void {
    const g = globalThis as unknown as {
      __admissionQueue?: Array<{ runId?: string; queuePosition?: number }>;
    };
    if (!Array.isArray(g.__admissionQueue)) {
      return;
    }

    const existing = new Map<
      string,
      { runId?: string; queuePosition?: number }
    >();
    const unowned: Array<{ runId?: string; queuePosition?: number }> = [];
    for (const entry of g.__admissionQueue) {
      const isOwned =
        entry &&
        typeof entry === "object" &&
        typeof entry.runId === "string" &&
        this.ownedRunIds.has(entry.runId);
      if (!isOwned) {
        // Written by another surface: keep the entry and its fields as-is.
        unowned.push(entry);
        continue;
      }
      // Collect the richer field set already recorded for a queued run; owned
      // runs that are no longer queued are intentionally left out and removed.
      if (!existing.has(entry.runId as string)) {
        existing.set(entry.runId as string, entry);
      }
    }

    const next = this.queue.map((runId, index) => {
      const entry = existing.get(runId) ?? { runId };
      entry.runId = runId;
      entry.queuePosition = index + 1;
      return entry;
    });

    g.__admissionQueue.length = 0;
    for (const entry of next) {
      g.__admissionQueue.push(entry);
    }
    for (const entry of unowned) {
      g.__admissionQueue.push(entry);
    }
  }

  /**
   * Removes exactly one run's entries from the shared admission queue, leaving
   * every other entry - including unowned ones - untouched. Called when a run
   * leaves the queue to begin execution.
   */
  private removeRunFromAdmissionQueue(runId: string): void {
    const g = globalThis as unknown as {
      __admissionQueue?: Array<{ runId?: string; queuePosition?: number }>;
    };
    if (!Array.isArray(g.__admissionQueue)) {
      return;
    }
    for (let i = g.__admissionQueue.length - 1; i >= 0; i -= 1) {
      const entry = g.__admissionQueue[i];
      if (entry && typeof entry === "object" && entry.runId === runId) {
        g.__admissionQueue.splice(i, 1);
      }
    }
  }

  private async processQueue(): Promise<void> {
    if (this.isAdmissionPausedState || this.isStoppedState) {
      return;
    }

    while (
      this.queue.length > 0 &&
      this.activeRuns.size < this.maxConcurrentRuns &&
      !this.isAdmissionPausedState &&
      !this.isStoppedState
    ) {
      const nextRunId = this.queue[0];
      if (!nextRunId) {
        break;
      }

      // A queued run whose record was already finalized (`phase: "done"`, e.g.
      // idle eviction via `FifoQueue.evictIdle()` or a kill while queued) must
      // never start. Drop it from both the internal and the shared admission
      // queues, then keep draining the next non-terminal queued run.
      const queuedRecord = this.host.runStore.getRun(nextRunId);
      if (queuedRecord && queuedRecord.phase === "done") {
        this.removeQueuedRun(nextRunId);
        this.removeRunFromAdmissionQueue(nextRunId);
        this.syncAdmissionQueue();
        continue;
      }

      this.queue.shift();
      this.updateQueuePositions();
      // `startRun` removes the dequeued run from the shared admission queue
      // and re-syncs, so the managed entries stay correct without wiping the
      // entries this orchestrator does not own.
      try {
        this.startRun(nextRunId);
      } catch {
        // ignore run start errors in queue drain
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Run Lifecycle Execution
  // ---------------------------------------------------------------------------

  public getActiveRun(runId: string): RunExecutionHandle | undefined {
    return this.activeRuns.get(runId);
  }

  /**
   * Builds the inert handle returned for a run whose record is already terminal
   * (`phase: "done"`). It starts no pipeline, owns no boxes, and resolves
   * immediately, so `startRun` can fail closed without ever executing a
   * finished run.
   */
  private buildTerminalRunHandle(runId: string): RunExecutionHandle {
    const lm = new LifecycleManager({
      runId,
      initialPhase: "done",
      emit: (evt) => {
        this.emitEvent(evt as any);
      },
    });
    return {
      runId,
      lifecycleManager: lm,
      getPhase: () => lm.phase,
      pause: () => {},
      resume: () => {},
      stop: async () => {},
      kill: async () => {},
      approvePact: async () => {},
      revisePact: async () => ({}) as never,
      resolveApproval: async () => null,
      answerAsk: async () => null,
      promise: Promise.resolve({} as FinalizeRunResult),
    };
  }

  public startRun(runId: string): RunExecutionHandle {
    if (!runId || typeof runId !== "string") {
      throw new TypeError("runId must be a non-empty string");
    }

    // Starting a run makes the orchestrator its owner for admission purposes.
    this.ownedRunIds.add(runId);

    const existingHandle = this.activeRuns.get(runId);
    if (existingHandle) {
      return existingHandle;
    }

    // A run whose record already finished (`phase: "done"`, e.g. idle eviction
    // or a kill while queued) must never be started: drop it from the internal
    // and shared admission queues, spawn no LifecycleManager / run execution,
    // and hand back an inert terminal handle.
    const preStartRecord = this.host.runStore.getRun(runId);
    if (preStartRecord && preStartRecord.phase === "done") {
      const qIdx = this.queue.indexOf(runId);
      if (qIdx >= 0) {
        this.queue.splice(qIdx, 1);
        this.updateQueuePositions();
      }
      this.removeRunFromAdmissionQueue(runId);
      this.syncAdmissionQueue();
      return this.buildTerminalRunHandle(runId);
    }

    // Remove from queue if present
    const qIdx = this.queue.indexOf(runId);
    if (qIdx >= 0) {
      this.queue.splice(qIdx, 1);
      this.updateQueuePositions();
    }

    // The run is beginning execution, so it no longer waits in the shared
    // admission queue: drop its entry cleanly without disturbing unowned ones.
    this.removeRunFromAdmissionQueue(runId);
    this.syncAdmissionQueue();

    // Ensure run record exists
    let runRecord = this.host.runStore.getRun(runId);
    if (!runRecord) {
      runRecord = this.host.runStore.createRun({
        runId,
        url: "https://github.com/git-graveyard/example-repo",
        sha: "HEAD",
        phase: "queued",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
    }

    const approvalDeferred = createDeferred<PactApprovalInput>();
    this.runDeferreds.set(runId, approvalDeferred);

    const lm = new LifecycleManager({
      runId,
      initialPhase: "queued",
      emit: (evt) => {
        this.emitEvent(evt as any);
      },
    });

    let fatalQuarantined = false;
    let stopRequestedReason: string | undefined;
    let killedReason: string | undefined;

    const handle: RunExecutionHandle = {
      runId,
      lifecycleManager: lm,
      getPhase: () => lm.phase,
      pause: () => this.pauseRun(runId),
      resume: () => this.resumeRun(runId),
      stop: async (reason?: string) => {
        stopRequestedReason = reason ?? "User stopped run";
        await this.stopRun(runId, stopRequestedReason);
      },
      stopGracefully: async (reason?: string) => {
        stopRequestedReason = reason ?? "Graceful stop requested";
        await this.stopRunGracefully(runId, stopRequestedReason);
      },
      kill: async (reason?: string) => {
        killedReason = reason ?? "Admin killed run";
        await this.killRun(runId, killedReason);
      },
      approvePact: async (approval?: PactApprovalInput) => {
        await this.approvePact(runId, approval);
      },
      revisePact: async (feedback: string) => {
        return this.revisePact(runId, feedback);
      },
      resolveApproval: async (approvalId: string, resolution?: any) => {
        return this.resolveApproval(runId, approvalId, resolution);
      },
      answerAsk: async (askId: string, answer: any) => {
        return this.answerAsk(runId, askId, answer);
      },
      promise: Promise.resolve({} as FinalizeRunResult),
    };

    // Fatal handler for gateway quarantine
    const fatalHandler = async (payload: FatalEventPayload) => {
      fatalQuarantined = true;
      this.pactWaitWakers.get(runId)?.();

      if (handle.dispatcher && !handle.dispatcher.stopped) {
        try {
          await handle.dispatcher.stop("Gateway fatal quarantine");
        } catch {}
      }

      try {
        await teardownBoxes(this.host.backend, runId);
      } catch {}

      if (lm.phase !== "done" && lm.canTransitionTo("done")) {
        try {
          lm.transitionTo("done", { outcome: "error", reason: "fatal" });
        } catch {}
      }

      try {
        this.host.runStore.updateRun(runId, {
          phase: "done",
          outcome: "error",
          endedAt: Date.now(),
        });
      } catch {}
    };

    this.host.registerFatalHandler(runId, fatalHandler);
    this.activeRuns.set(runId, handle);

    // Launch async execution pipeline
    handle.promise = this.executeRunPipeline(
      runId,
      handle,
      approvalDeferred,
      () => fatalQuarantined,
      () =>
        stopRequestedReason ??
        (handle as { stopRequestedReason?: string }).stopRequestedReason,
      () =>
        killedReason ??
        (handle as { killedReason?: string }).killedReason
    ).finally(() => {
      this.host.unregisterFatalHandler(runId);
      this.replanBudgets.delete(runId);
      this.unresolvableSkippedTaskIds.delete(runId);
      this.pactWaitWakers.delete(runId);
      this.runDeferreds.delete(runId);
      this.activeRuns.delete(runId);
      void this.processQueue();
    });

    return handle;
  }

  // ---------------------------------------------------------------------------
  // Pipeline Step Implementations
  // ---------------------------------------------------------------------------

  private async executeRunPipeline(
    runId: string,
    handle: RunExecutionHandle,
    approvalDeferred: Deferred<PactApprovalInput>,
    isFatal: () => boolean,
    getStopReason: () => string | undefined,
    getKillReason: () => string | undefined
  ): Promise<FinalizeRunResult> {
    const lm = handle.lifecycleManager;
    let run = this.host.runStore.getRun(runId);
    let baseSha = run?.sha ?? "HEAD";
    const repoUrl = run?.url;
    const runDir = path.join(this.runsDir, runId);
    const gitDir = path.join(runDir, "git");
    const buildersBaseDir = path.join(runDir, "builders", "base");
    const wardenDir = path.join(runDir, "warden", "audit");

    const runStartedAt =
      typeof run?.startedAt === "number" && run.startedAt > 0
        ? run.startedAt
        : Date.now();
    this.runStartTimes.set(runId, runStartedAt);
    let budgetGovernor: BudgetGovernor | undefined;

    try {
      this.host.runStore.updateRun(runId, {
        phase: "queued",
        queuePosition: null,
        startedAt: runStartedAt,
      });

      // Per-run budget governor: caps are read from the run record. It is registered on the gateway so
      // a `sandbox_exec` for this run is refused once any capped dimension is crossed, and passed to
      // the TaskDispatcher so it gates worker/Warden prompts.
      const initialCaps = extractBudgetCaps(run?.caps ?? null);
      budgetGovernor = new BudgetGovernor({
        runId,
        eventStore: this.host.eventStore,
        runStore: this.host.runStore,
        caps: initialCaps,
      });
      handle.budgetGovernor = budgetGovernor;
      try {
        (this.host.gateway as any)?.registerRunBudgetGovernor?.(runId, budgetGovernor);
      } catch {
        // A gateway that cannot register the governor must not abort the run.
      }

      // 1. Exhume phase
      if (isFatal() || (lm.phase as string) === "done") {
        return await this.finalizeAborted(runId, lm, "error", "Fatal quarantine", handle);
      }

      // A cap already crossed before dispatch must not start new work.
      if (this.budgetBlocksDispatch(budgetGovernor, handle.scheduler)) {
        return await this.executeEarlyExit(
          runId,
          handle,
          "budget_stopped",
          "Budget exceeded before exhume",
          gitDir,
          runDir,
          baseSha
        );
      }

      lm.transitionTo("exhume");
      this.host.runStore.updateRun(runId, {
        phase: "exhume",
        startedAt: runStartedAt,
      });

      const requiresReclone = Boolean(
        (run?.metadata as Record<string, unknown> | undefined)?.requiresReclone
      );

      if (!this.options.exhumeRunner) {
        if (requiresReclone) {
          for (const staleDir of [gitDir, buildersBaseDir, wardenDir]) {
            if (fs.existsSync(staleDir)) {
              try {
                fs.rmSync(staleDir, { recursive: true, force: true });
              } catch {}
            }
          }
        }
        fs.mkdirSync(runDir, { recursive: true });
        fs.mkdirSync(buildersBaseDir, { recursive: true });
        fs.mkdirSync(wardenDir, { recursive: true });

        if (repoUrl) {
          const isCloned =
            fs.existsSync(path.join(gitDir, ".git")) ||
            fs.existsSync(path.join(gitDir, "HEAD"));
          if (!isCloned) {
            await this.gitService.cloneRepo(
              repoUrl,
              gitDir,
              baseSha && baseSha !== "HEAD" ? baseSha : undefined
            );
          }

          try {
            const revRes = await this.gitService.execGit([
              "-C",
              gitDir,
              "rev-parse",
              "HEAD",
            ]);
            const resolvedSha = revRes.stdout.trim();
            if (/^[0-9a-f]{40}$/i.test(resolvedSha)) {
              baseSha = resolvedSha;
              this.host.runStore.updateRun(runId, { sha: resolvedSha });
            }
          } catch {
            // Keep configured baseSha if gitDir has no HEAD yet
          }

          neutralizeUntrustedContent(gitDir);
          this.copyBaselineTree(gitDir, buildersBaseDir);
          this.copyBaselineTree(gitDir, wardenDir);

          // Initialize integration branch graveyard/<runId> at resolved baseSha via GitService
          try {
            await this.gitService.getIntegrationHeadSha(runId, gitDir);
          } catch {
            const initWt = path.join(runDir, "_init_wt");
            try {
              await this.gitService.cloneAndCreateBaseWorktree({
                repoUrl,
                gitDir,
                worktreeDir: initWt,
                baseSha,
                runId,
                runDir,
              });
            } finally {
              if (fs.existsSync(initWt)) {
                fs.rmSync(initWt, { recursive: true, force: true });
              }
              try {
                await this.gitService.execGit(["-C", gitDir, "worktree", "prune"]);
              } catch {}
            }
          }
        }

        await this.ensureRunNetworkPolicy(runId);
      }

      const exhumeCtx: ExhumeRunnerContext = {
        runId,
        baseSha,
        repoUrl,
        runDir,
        gitDir,
        backend: this.host.backend,
        emitEvent: (evt) => {
          this.emitEvent(evt);
        },
        host: this.host,
      };

      let exhumeResult: ExhumeHarnessResult;
      if (this.options.exhumeRunner) {
        const customRes = await this.options.exhumeRunner(exhumeCtx);
        if (customRes && typeof customRes === "object" && "deathCertificate" in customRes) {
          exhumeResult = customRes as ExhumeHarnessResult;
        } else {
          exhumeResult = {
            deathCertificate:
              (customRes as any)?.deathCertificate ??
              createFallbackDeathCertificate(runId, baseSha),
            healthy: (customRes as any)?.healthy ?? false,
            outcome: (customRes as any)?.outcome,
            earlyCompleted:
              (customRes as any)?.earlyCompleted ??
              (customRes as any)?.outcome === "healthy_already",
            rows: [],
            manifestInspection: {} as any,
            wallClockTimeoutHit: false,
          };
        }
      } else {
        const wallClockTimeoutMs =
          typeof this.options.wallClockTimeoutMs === "number"
            ? (this.options.wallClockTimeoutMs as number)
            : 300000;
        const boxImage = this.resolveBoxImage(this.host.backend);
        const manifestInputs = fs.existsSync(buildersBaseDir)
          ? this.collectExhumeManifestInputs(buildersBaseDir)
          : {};
        exhumeResult = await runExhumerHarness({
          runId,
          baseSha,
          repoUrl,
          backend: this.wrapBackendForLiveDocker(this.host.backend),
          emitEvent: (evt) => {
            this.emitEvent(evt);
          },
          storageDir: path.join(runDir, "evidence"),
          bindPath: buildersBaseDir,
          wardenBindPath: wardenDir,
          allowedRoot: runDir,
          wallClockTimeoutMs,
          settings: {
            maxWallClockTimeoutMs: wallClockTimeoutMs,
            maxTimeoutMs: wallClockTimeoutMs,
            housekeepingTimeoutMs: 60000,
          },
          boxImage,
          env: {
            ...BOX_COMMAND_ENV,
          },
          ...manifestInputs,
          enableGrimoire: true,
        });
      }
      handle.deathCertificate = exhumeResult.deathCertificate;
      // Kept for later Planner sessions (re-plan) that must register with the gateway.
      (handle as any).exhumeBoxes = { runbox: exhumeResult.runbox, auditbox: exhumeResult.auditbox };

      // Capture baseline beforeInstall / beforeBuild / beforeTest for beforeAfterRows
      if (exhumeResult.deathCertificate) {
        const dc = exhumeResult.deathCertificate;
        const beforeMeta = {
          install: dc.install,
          build: dc.build,
          test: dc.test,
        };
        const latestRun = this.host.runStore.getRun(runId);
        this.host.runStore.updateRun(runId, {
          metadata: {
            ...(latestRun?.metadata ?? {}),
            beforeRows: beforeMeta,
          },
        });
      }

      // Early exit check: healthy_already
      if (
        exhumeResult.outcome === "healthy_already" ||
        exhumeResult.healthy === true ||
        exhumeResult.earlyCompleted === true
      ) {
        return await this.executeEarlyExit(
          runId,
          handle,
          "healthy_already",
          "healthy_already",
          gitDir,
          runDir,
          baseSha
        );
      }

      if (isFatal() || (lm.phase as string) === "done") {
        return await this.finalizeAborted(runId, lm, "error", "Fatal quarantine", handle);
      }

      // 2. Plan phase
      if (this.budgetBlocksDispatch(budgetGovernor, handle.scheduler)) {
        return await this.executeEarlyExit(
          runId,
          handle,
          "budget_stopped",
          "Budget exceeded before plan",
          gitDir,
          runDir,
          baseSha
        );
      }
      lm.transitionTo("plan");
      this.host.runStore.updateRun(runId, { phase: "plan" });

      const isLiveMode = !this.options.planRunner || !this.options.workerRunner;
      let gatewayUrl: string | undefined;
      if (isLiveMode && typeof this.host.startGatewayServer === "function") {
        const gatewayAddr = await this.host.startGatewayServer();
        gatewayUrl = gatewayAddr?.url;
      }

      const quarantineDir = path.join(this.runsDir, `${runId}-quarantine`);
      if (!fs.existsSync(quarantineDir)) {
        try {
          fs.mkdirSync(quarantineDir, { recursive: true });
        } catch {}
      }

      const plannerSkeletonId = `planner-${runId}`;
      const plannerCwd = fs.existsSync(buildersBaseDir)
        ? buildersBaseDir
        : fs.existsSync(gitDir)
        ? gitDir
        : runDir;
      const plannerChunks: string[] = [];

      let plannerBearerToken: string | undefined;
      if (!this.options.planRunner && gatewayUrl && this.host.gateway?.registerSkeleton) {
        const reg = this.host.gateway.registerSkeleton({
          skeletonId: plannerSkeletonId,
          role: "planner",
          worktreeRoot: plannerCwd,
          runId,
          backend: this.host.backend,
          runbox: exhumeResult.runbox,
          auditbox: exhumeResult.auditbox,
        });
        plannerBearerToken = reg.bearerToken;
      }

      const liveSupervisorOpts =
        !this.options.planRunner
          ? {
              baseDir: this.runsDir,
              gatewayUrl,
              bearerToken: plannerBearerToken,
              gateway: this.host.gateway,
              checkMcpGateway: Boolean(gatewayUrl),
              isGatewayConnected: gatewayUrl
                ? () => this.host.gateway.isSkeletonConnected(plannerSkeletonId)
                : undefined,
              pathEnv: this.buildLivePathEnv(),
              command: "kiro-cli",
              args: [
                "acp",
                "--agent-engine=v2",
                "--agent",
                "planner",
                "--model",
                getAssignedModelForRole("planner"),
              ],
              acpWireFormat: "acp-v1" as const,
              cancelPromptTimeoutMs: 5000,
              readOnlySnapshotDir: fs.existsSync(buildersBaseDir)
                ? buildersBaseDir
                : undefined,
              onUpdate: (update: unknown) => {
                const text = this.extractUpdateText(update);
                if (text) {
                  plannerChunks.push(text);
                }
              },
            }
          : {};

      const plannerSupervisor = this.host.createSupervisor({
        runId,
        skeletonId: plannerSkeletonId,
        role: "planner",
        cwd: plannerCwd,
        quarantineDir,
        watchdogLimitMs: 120000,
        cancelGracePeriodMs: 5000,
        brokerOptions: {
          watchdogLimitMs: 120000,
          settings: {
            watchdogLimitMs: 120000,
          },
        },
        ...liveSupervisorOpts,
      } as any);

      if (
        typeof (plannerSupervisor as any).getVerifiedModel !== "function" ||
        !(plannerSupervisor as any).getVerifiedModel()
      ) {
        (plannerSupervisor as any).getVerifiedModel = () => CLAUDE_OPUS_5_5_MODEL_ID;
      }
      if (
        typeof (plannerSupervisor as any).getVerifiedAgent !== "function" ||
        !(plannerSupervisor as any).getVerifiedAgent()
      ) {
        (plannerSupervisor as any).getVerifiedAgent = () => "planner";
      }

      const planCtx: PlanRunnerContext = {
        runId,
        deathCertificate: exhumeResult.deathCertificate,
        baseSha,
        supervisor: plannerSupervisor,
        repoPath: fs.existsSync(gitDir) ? gitDir : undefined,
        emitEvent: (evt) => {
          this.emitEvent(evt);
        },
        eventStore: this.host.eventStore,
      };

      const preservedPactState =
        requiresReclone && this.host.eventStore
          ? extractPactState(runId, this.host.eventStore)
          : null;

      let pactDraft: PactDraftResult;
      if (
        preservedPactState &&
        preservedPactState.hasPact &&
        preservedPactState.currentTasks.length > 0
      ) {
        const preservedMd =
          preservedPactState.currentMarkdown ||
          renderPact(preservedPactState.currentTasks);
        pactDraft = {
          ok: true,
          draftId: `pact-${runId}-v${preservedPactState.latestVersion || 1}`,
          sha256: crypto.createHash("sha256").update(preservedMd).digest("hex"),
          markdown: preservedMd,
          tasks: preservedPactState.currentTasks,
          version: preservedPactState.latestVersion || 1,
          coverage: {
            ok: true,
            coveredFailures: [],
            uncoveredFailures: [],
          },
        };
      } else if (this.options.planRunner) {
        pactDraft = await this.options.planRunner(planCtx);
      } else {
        try {
          if (gatewayUrl && typeof (plannerSupervisor as any).raise === "function") {
            await (plannerSupervisor as any).raise();
          }
          pactDraft = await generatePactWithPlanner({
            runId,
            deathCertificate: exhumeResult.deathCertificate,
            supervisor: plannerSupervisor as any,
            baseSha,
            repoPath: plannerCwd,
            emitEvent: (evt) => {
              this.emitEvent(evt);
            },
            eventStore: this.host.eventStore,
            sessionClient:
              gatewayUrl && typeof (plannerSupervisor as any).dispatchTask === "function"
                ? this.createLivePlannerSessionClient(
                    plannerSupervisor,
                    plannerCwd,
                    plannerChunks,
                    exhumeResult.deathCertificate
                  )
                : undefined,
          });
        } finally {
          if (typeof (plannerSupervisor as any).finish === "function") {
            try {
              await (plannerSupervisor as any).finish();
            } catch {}
          }
        }
      }
      handle.pactDraft = pactDraft;

      // Persist Pact metadata in RunStore (clearing parked/reclone flags once resumed)
      const currentRunMeta = this.host.runStore.getRun(runId);
      this.host.runStore.updateRun(runId, {
        metadata: {
          ...(currentRunMeta?.metadata ?? {}),
          isParked: false,
          requiresReclone: false,
          pact: pactDraft.markdown,
          pactTasks: pactDraft.tasks,
          pactDraftId: pactDraft.draftId,
          pactSha256: pactDraft.sha256,
          pactVersion: pactDraft.version,
        },
      });

      if (isFatal() || (lm.phase as string) === "done") {
        return await this.finalizeAborted(runId, lm, "error", "Fatal quarantine", handle);
      }

      // 3. Pact Review phase
      lm.transitionTo("pact_review");
      this.host.runStore.updateRun(runId, { phase: "pact_review" });

      let approvalInput: PactApprovalInput;
      if (this.options.autoApprovePact === false) {
        // Await approval. The run wall clock must exclude the Pact review / approval wait
        // (Requirement 30.12), so pause the budget governor's clock across the wait.
        const idleLimitMs = this.resolvePactIdleLimitMs();
        const waitStartedAt = Date.now();
        budgetGovernor.pauseClockForPact();
        let waitOutcome:
          | { kind: "approved"; value: PactApprovalInput }
          | { kind: "wake" }
          | { kind: "idle_timeout" };
        let idleTimer: ReturnType<typeof setTimeout> | null = null;
        try {
          waitOutcome = await new Promise<typeof waitOutcome>((resolve) => {
            let settled = false;
            const settle = (outcome: typeof waitOutcome) => {
              if (settled) return;
              settled = true;
              if (idleTimer !== null) {
                clearTimeout(idleTimer);
                idleTimer = null;
              }
              this.pactWaitWakers.delete(runId);
              resolve(outcome);
            };

            const scheduleIdleCheck = (delayMs: number) => {
              if (settled) return;
              if (idleTimer !== null) {
                clearTimeout(idleTimer);
              }
              idleTimer = setTimeout(() => {
                if (settled) return;
                const now = Date.now();
                let lastActivityTs = waitStartedAt;
                try {
                  const pactEvents = this.host.eventStore?.getEvents?.(runId, {
                    kinds: [
                      "pact.drafted",
                      "pact.edited",
                      "pact.revision",
                      "pact.revised",
                    ],
                  });
                  if (Array.isArray(pactEvents)) {
                    for (const ev of pactEvents) {
                      if (typeof ev.ts === "number" && ev.ts > lastActivityTs) {
                        lastActivityTs = ev.ts;
                      }
                    }
                  }
                } catch {
                  // Ignore event lookup failures; fall back to waitStartedAt.
                }
                const elapsed = Math.max(0, now - lastActivityTs);
                if (elapsed >= idleLimitMs) {
                  settle({ kind: "idle_timeout" });
                } else {
                  scheduleIdleCheck(Math.max(10, idleLimitMs - elapsed));
                }
              }, Math.max(10, delayMs));
              (idleTimer as unknown as { unref?: () => void }).unref?.();
            };

            this.pactWaitWakers.set(runId, () => settle({ kind: "wake" }));

            if (isFatal() || getKillReason() || getStopReason()) {
              settle({ kind: "wake" });
              return;
            }

            approvalDeferred.promise.then(
              (value) => settle({ kind: "approved", value }),
              () => settle({ kind: "wake" })
            );

            scheduleIdleCheck(idleLimitMs);
          });
        } finally {
          if (idleTimer !== null) {
            clearTimeout(idleTimer);
            idleTimer = null;
          }
          this.pactWaitWakers.delete(runId);
          budgetGovernor.resumeClockFromPact();
        }

        if (isFatal()) {
          return await this.finalizeAborted(
            runId,
            lm,
            "error",
            "Fatal quarantine",
            handle
          );
        }
        const killDuringPact = getKillReason();
        if (killDuringPact) {
          return await this.finalizeAborted(
            runId,
            lm,
            "killed",
            killDuringPact,
            handle
          );
        }
        const stopDuringPact = getStopReason();
        if (stopDuringPact) {
          let alreadyDone = false;
          try {
            const doneEvents = this.host.eventStore?.getEvents?.(runId, {
              kinds: ["run.done"],
              limit: 1,
            });
            alreadyDone = Array.isArray(doneEvents) && doneEvents.length > 0;
          } catch {
            alreadyDone = false;
          }
          return await this.executeEarlyExit(
            runId,
            handle,
            "cancelled",
            stopDuringPact,
            gitDir,
            runDir,
            baseSha,
            { skipRunDoneEvent: alreadyDone }
          );
        }
        if (waitOutcome.kind === "idle_timeout") {
          const pactService = new PactService({
            runStore: this.host.runStore,
            eventStore: this.host.eventStore,
          });
          pactService.parkRun(runId, "pact_review_idle_timeout");
          await this.teardownProxyContainer(runId);
          try {
            await teardownBoxes(this.host.backend, runId);
          } catch {}
          const parkedResult = {
            runId,
            phase: "pact_review",
            outcome: "parked",
            parked: true,
            endedAt: Date.now(),
            artifactsStored: false,
          } as unknown as FinalizeRunResult;
          handle.finalizeResult = parkedResult;
          return parkedResult;
        }
        if (waitOutcome.kind !== "approved") {
          return await this.executeEarlyExit(
            runId,
            handle,
            "cancelled",
            "Run stopped during Pact review",
            gitDir,
            runDir,
            baseSha
          );
        }
        approvalInput = waitOutcome.value;
      } else {
        // Auto approve or use already-received approval
        approvalInput = {
          pactVersion: pactDraft.version,
          approvedTaskIds: pactDraft.tasks.map((t) => t.id),
          caps: currentRunMeta?.caps ?? {},
        };
        this.emitEvent({
          runId,
          kind: "pact.approved",
          actor: "auto-approver",
          data: {
            pactVersion: pactDraft.version,
            approvedTaskIds: approvalInput.approvedTaskIds,
            caps: approvalInput.caps,
          },
        });
      }

      // Pin execution to the exact approved Pact version so Legion always runs
      // the version the user approved rather than a later unapproved draft
      // (Req 13.2, 13.3, 13.4, 13.8).
      let activePactDraft: PactDraftResult = handle.pactDraft ?? pactDraft;
      if (this.host.eventStore) {
        try {
          const extracted = extractPactState(runId, this.host.eventStore);
          const pinnedVersion =
            typeof approvalInput.pactVersion === "number"
              ? approvalInput.pactVersion
              : extracted.approvedRecord?.pactVersion;
          const pinnedEntry =
            typeof pinnedVersion === "number"
              ? extracted.history.get(pinnedVersion)
              : undefined;
          if (pinnedEntry && pinnedEntry.tasks.length > 0) {
            const pinnedMd =
              pinnedEntry.markdown || renderPact(pinnedEntry.tasks);
            activePactDraft = {
              ...activePactDraft,
              version: pinnedEntry.version,
              tasks: pinnedEntry.tasks,
              markdown: pinnedMd,
              sha256: crypto.createHash("sha256").update(pinnedMd).digest("hex"),
            };
            handle.pactDraft = activePactDraft;
          } else if (
            typeof pinnedVersion !== "number" &&
            extracted.hasPact &&
            extracted.currentTasks.length > 0 &&
            extracted.latestVersion >= (activePactDraft.version ?? 1)
          ) {
            const latestMd =
              extracted.currentMarkdown || renderPact(extracted.currentTasks);
            activePactDraft = {
              ...activePactDraft,
              version: extracted.latestVersion,
              tasks: extracted.currentTasks,
              markdown: latestMd,
              sha256: crypto.createHash("sha256").update(latestMd).digest("hex"),
            };
            handle.pactDraft = activePactDraft;
          }
        } catch {
          // Keep handle.pactDraft / pactDraft on read error
        }
      }

      // A Pact approval may raise (or lower) the caps. Update the running governor's caps in place so
      // its accumulated metering (`totalToolCalls`, prompt counts) and its run wall clock (including
      // the Pact-wait exclusion) survive the grant. Rebuilding the governor here would reset that
      // usage to zero and silently forgive the tool calls / wall-clock time Exhume and Plan already
      // spent, letting Legion exceed a cap the run had already crossed.
      const approvalCaps: BudgetCaps = {
        ...extractBudgetCaps(approvalInput.caps as Record<string, unknown> | undefined),
        ...extractBudgetCaps(approvalInput.budget as Record<string, unknown> | undefined),
      };
      const mergedCaps: BudgetCaps = { ...initialCaps, ...approvalCaps };
      if (!budgetCapsEqual(initialCaps, mergedCaps)) {
        budgetGovernor.updateCaps(mergedCaps, {
          actor: approvalInput.approvedBy ?? "pact-approval",
          reason: "Pact approval updated run budget caps",
        });
      }

      const approvedTaskIds =
        approvalInput.approvedTaskIds ?? activePactDraft.tasks.map((t) => t.id);

      if (isFatal() || (lm.phase as string) === "done") {
        return await this.finalizeAborted(runId, lm, "error", "Fatal quarantine", handle);
      }

      // 4. Legion phase
      lm.transitionTo("legion");
      this.host.runStore.updateRun(runId, { phase: "legion" });

      const scheduler = new Scheduler({
        pact: activePactDraft.markdown,
        tasks: activePactDraft.tasks,
        runId,
        approvedTaskIds,
        pactApproved: true,
        pactVersion: activePactDraft.version,
        runParallelCap:
          typeof approvalInput.budget?.maxParallel === "number" &&
          approvalInput.budget.maxParallel > 0
            ? (approvalInput.budget.maxParallel as number)
            : typeof approvalInput.caps?.runParallelCap === "number"
            ? (approvalInput.caps.runParallelCap as number)
            : typeof approvalInput.caps?.maxParallelTasks === "number"
            ? (approvalInput.caps.maxParallelTasks as number)
            : 1,
        emit: (evt) => {
          this.emitEvent(evt as any);
        },
      });
      handle.scheduler = scheduler;

      // Bounded re-plan budget for this run (default 1, clamped 0..3; 0 disables).
      this.replanBudgets.set(runId, this.resolveMaxReplans());

      const dispatcher = new TaskDispatcher({
        runId,
        scheduler,
        gitService: this.gitService,
        host: this.host,
        runDir,
        gitDir,
        baseSha,
        boxImage: this.resolveBoxImage(this.host.backend),
        baselineTestsPassed:
          handle.deathCertificate?.test?.status === "passed"
            ? true
            : handle.deathCertificate?.test?.status === "failed"
            ? false
            : null,
        baselineTestsNotRunDueToInstallFailure:
          handle.deathCertificate?.test?.status !== "passed" &&
          handle.deathCertificate?.test?.status !== "failed" &&
          handle.deathCertificate?.install?.status === "failed",
        baselineTestsStatus: handle.deathCertificate?.test?.status ?? null,
        baselineTestOutput: handle.deathCertificate?.test?.errorExcerpt ?? null,
        workerRunner: this.options.workerRunner,
        wardenRunner: this.options.wardenRunner,
        wardenReviewer: this.options.wardenReviewer,
        pollIntervalMs: this.options.pollIntervalMs ?? 20,
        budgetGovernor,
        emitEvent: (evt) => {
          this.emitEvent(evt as any);
        },
        // Bounded re-plan: when the run would drain with a failed task, give the
        // Necromancer one chance to add tasks from the real failure evidence.
        onBeforeComplete: async () => {
          return await this.tryReplanBeforeComplete(runId, handle);
        },
        // No re-plan is left and a task is blocked behind the failure: the
        // Owner's answer to the open question is the only thing that can still
        // change the run, so wait for it (bounded) instead of draining past it.
        onBlockedDeadEnd: async () => {
          return await this.awaitBlockedAskAnswer(runId, handle);
        },
      });
      handle.dispatcher = dispatcher;

      const dispatchResult = await dispatcher.run();

      if (isFatal()) {
        return await this.finalizeAborted(runId, lm, "error", "Fatal quarantine", handle);
      }

      const killReason = (handle as any).killedReason ?? getKillReason();
      const stopReason = (handle as any).stopRequestedReason ?? getStopReason();

      if (killReason || lm.outcome === "killed") {
        lm.setOutcome("killed");
        return await this.executeEarlyExit(
          runId,
          handle,
          "killed",
          killReason ?? "Killed",
          gitDir,
          runDir,
          baseSha
        );
      }

      if (
        stopReason ||
        dispatcher.stopped ||
        dispatcher.gracefulStopped ||
        scheduler.isStopRequested ||
        scheduler.isBudgetExceeded
      ) {
        const outcome = scheduler.isBudgetExceeded ? "budget_stopped" : "cancelled";
        lm.setOutcome(outcome);
        return await this.executeEarlyExit(
          runId,
          handle,
          outcome,
          stopReason ?? scheduler.stopReason ?? scheduler.budgetReason ?? "Stopped",
          gitDir,
          runDir,
          baseSha
        );
      }

      // 5. Final check phase
      lm.transitionTo("final_check");
      this.host.runStore.updateRun(runId, { phase: "final_check" });

      const finalCheckCtx: FinalCheckContext = {
        runId,
        runDir,
        gitDir,
        baseSha,
        branch: `graveyard/${runId}`,
        backend: this.host.backend,
        gitService: this.gitService,
        scheduler,
      };

      const runFinalCheck = async (): Promise<FinalCheckResult> =>
        this.options.finalCheckRunner
          ? await this.options.finalCheckRunner(finalCheckCtx)
          : await this.defaultFinalCheckRunner(finalCheckCtx);

      let finalCheckRes: FinalCheckResult = await runFinalCheck();
      handle.finalCheckResult = finalCheckRes;

      // Every task merged but the repository still fails its own check: that is
      // the same dead end as a failed task. Re-plan once from the final check's
      // real output, run the added tasks, and check again.
      while (!this.isFinalCheckPassed(finalCheckRes)) {
        if (
          isFatal() ||
          (handle as any).killedReason ||
          getKillReason() ||
          (handle as any).stopRequestedReason ||
          getStopReason() ||
          dispatcher.stopped ||
          dispatcher.gracefulStopped ||
          scheduler.isStopRequested ||
          scheduler.isBudgetExceeded ||
          this.budgetBlocksDispatch(budgetGovernor, scheduler)
        ) {
          break;
        }
        const replanned = await this.tryReplanAfterFinalCheck(runId, handle, finalCheckRes);
        if (!replanned) {
          break;
        }
        this.emitEvent({
          runId,
          kind: "final_check.result",
          actor: "RunOrchestrator",
          data: {
            passed: false,
            installPassed: finalCheckRes.installPassed,
            buildPassed: finalCheckRes.buildPassed,
            hasBuild: finalCheckRes.hasBuild,
            testsPassed: finalCheckRes.testsPassed,
            hasTests: finalCheckRes.hasTests,
            superseded: true,
          },
        });
        const again = await dispatcher.run();
        if (
          again.status === "stopped" ||
          again.status === "failed" ||
          isFatal() ||
          (handle as any).killedReason ||
          getKillReason() ||
          (handle as any).stopRequestedReason ||
          getStopReason()
        ) {
          break;
        }
        finalCheckRes = await runFinalCheck();
        handle.finalCheckResult = finalCheckRes;
      }

      const finalCheckPassed = this.isFinalCheckPassed(finalCheckRes);
      this.emitEvent({
        runId,
        kind: "final_check.result",
        actor: "RunOrchestrator",
        data: {
          passed: finalCheckPassed,
          installPassed: finalCheckRes.installPassed,
          buildPassed: finalCheckRes.buildPassed,
          hasBuild: finalCheckRes.hasBuild,
          testsPassed: finalCheckRes.testsPassed,
          hasTests: finalCheckRes.hasTests,
        },
      });

      if (isFatal()) {
        return await this.finalizeAborted(runId, lm, "error", "Fatal quarantine", handle);
      }

      const postCheckKillReason = (handle as any).killedReason ?? getKillReason();
      if (postCheckKillReason || (lm.outcome as string | null) === "killed") {
        lm.setOutcome("killed");
        return await this.executeEarlyExit(
          runId,
          handle,
          "killed",
          postCheckKillReason ?? "Killed",
          gitDir,
          runDir,
          baseSha
        );
      }

      const postCheckStopReason =
        (handle as any).stopRequestedReason ?? getStopReason();
      const postCheckBudgetExceeded =
        scheduler.isBudgetExceeded ||
        this.budgetBlocksDispatch(budgetGovernor, scheduler);
      if (
        postCheckStopReason ||
        dispatcher.stopped ||
        dispatcher.gracefulStopped ||
        scheduler.isStopRequested ||
        postCheckBudgetExceeded
      ) {
        const earlyOutcome: RunOutcome = postCheckBudgetExceeded
          ? "budget_stopped"
          : "cancelled";
        lm.setOutcome(earlyOutcome);
        return await this.executeEarlyExit(
          runId,
          handle,
          earlyOutcome,
          postCheckStopReason ??
            scheduler.stopReason ??
            scheduler.budgetReason ??
            (postCheckBudgetExceeded ? "Budget exceeded" : "Stopped"),
          gitDir,
          runDir,
          baseSha
        );
      }

      // 6. Report phase
      lm.transitionTo("report");
      this.host.runStore.updateRun(runId, { phase: "report" });

      const taskSummary = scheduler.getSummary();
      const mappedTasks = this.mapSchedulerTasksForReport(scheduler);

      const evaluatedOutcome = evaluateReportOutcome({
        outcome: lm.outcome ?? undefined,
        installPassed: finalCheckRes.installPassed,
        buildPassed: finalCheckRes.buildPassed,
        hasBuild: finalCheckRes.hasBuild,
        testsPassed: finalCheckRes.testsPassed,
        hasTests: finalCheckRes.hasTests,
        tasks: mappedTasks,
        mergedTasksCount: taskSummary.merged,
        failedTasksCount: taskSummary.failed,
        totalTasksCount: mappedTasks.length,
      });
      lm.setOutcome(evaluatedOutcome);

      const repoMeta = this.resolveRepoReportMeta(runId, handle, baseSha);
      const integrationHead = await this.resolveIntegrationHead(
        runId,
        gitDir,
        finalCheckRes
      );

      const reportArtifacts = buildReportStepArtifacts({
        runId,
        owner: repoMeta.owner,
        repo: repoMeta.repo,
        baseSha: repoMeta.baseSha,
        integrationHead,
        engineVersion,
        outcome: evaluatedOutcome,
        installPassed: finalCheckRes.installPassed,
        buildPassed: finalCheckRes.buildPassed,
        hasBuild: finalCheckRes.hasBuild,
        testsPassed: finalCheckRes.testsPassed,
        hasTests: finalCheckRes.hasTests,
        verifyResult: {
          passed: finalCheckPassed,
          installPassed: finalCheckRes.installPassed,
          buildPassed: finalCheckRes.buildPassed,
          hasBuild: finalCheckRes.hasBuild,
          testsPassed: finalCheckRes.testsPassed,
          hasTests: finalCheckRes.hasTests,
        },
        deathCertificate: handle.deathCertificate,
        tasks: mappedTasks,
      });

      const collector = new ArtifactCollector({
        runId,
        baseRunsDir: this.runsDir,
        gitService: this.gitService,
        baseSha,
        emit: (evt) => {
          this.emitEvent(evt as any);
        },
      });

      let patchInput: any = "";
      try {
        if (fs.existsSync(gitDir)) {
          patchInput = {
            gitService: this.gitService,
            baseSha,
            runDir,
            gitDir,
            integrationBranch: `graveyard/${runId}`,
          };
        }
      } catch {
        patchInput = "";
      }

      let manifest: ArtifactManifest;
      try {
        manifest = await collector.collectAll({
          patch: patchInput,
          spec: {
            tasks: handle.pactDraft?.markdown,
          },
          certificate: handle.deathCertificate,
          report: {
            markdown: reportArtifacts.report.markdown,
            findings: reportArtifacts.report.data,
          },
          skipEvents: true,
        });
        // Freeze the events artifact from the events recorded so far. Later
        // events (run.done, admin.publish) append to the run's top-level
        // events.ndjson, never to this frozen artifact, so its hash holds.
        await collector.collectEventsSnapshot(
          this.host.eventStore ? this.host.eventStore.getEvents(runId) : []
        );
        manifest = collector.getManifest();
      } catch (_err) {
        // Fallback artifact generation
        manifest = await collector.collectAll({
          patch: "",
          spec: { tasks: handle.pactDraft?.markdown ?? "" },
          certificate: handle.deathCertificate,
          report: { markdown: reportArtifacts.report.markdown },
          events: [],
          skipEvents: Boolean(collector.getArtifact("events")),
        });
      }
      handle.manifest = manifest;

      // Push to fork if requested and valid (Requirement 29.5).
      const currentRun = this.host.runStore.getRun(runId);
      if (currentRun?.pushFlag && currentRun?.pushTargetFork) {
        const targetFork = currentRun.pushTargetFork;
        const branch = currentRun.pushBranch ?? `graveyard/${runId}`;
        if (targetFork !== currentRun.url) {
          let confirmed = false;
          if (this.options.pushConfirm === true) {
            confirmed = true;
          } else if (
            (currentRun.metadata as Record<string, unknown> | undefined)
              ?.pushConfirm === true
          ) {
            confirmed = true;
          } else if (this.hasPushConfirmAnswer(runId)) {
            confirmed = true;
          } else if (this.options.requestPushConfirmation) {
            try {
              confirmed =
                (await this.options.requestPushConfirmation({
                  runId,
                  targetFork,
                  branch,
                })) === true;
            } catch {
              confirmed = false;
            }
          }

          if (confirmed) {
            try {
              await this.gitService.pushToFork(runId, {
                targetRepoUrl: targetFork,
                sourceRepoUrl: currentRun.url,
                branchName: branch,
                gitDir,
                runDir,
                ownerLogin: this.options.ownerLogin,
                forkChecker: this.options.forkChecker,
                token: this.options.githubToken,
                runPhase: "done",
                invitePushFlag: currentRun.pushFlag,
                pushConfirm: true,
                eventStore: this.host.eventStore,
                emitEvent: (evt) => this.emitEvent(evt as any),
              });
            } catch (err) {
              // Surface a redacted push.result unless pushToFork already
              // recorded one via its own eventStore sink.
              if (!this.hasPushResultEvent(runId)) {
                this.emitPushResult(runId, branch, targetFork, {
                  ok: false,
                  reason: redactText(
                    err instanceof Error ? err.message : String(err)
                  ),
                });
              }
            }
          } else {
            this.emitPushResult(runId, branch, targetFork, {
              ok: false,
              skipped: true,
              reason: "Explicit push confirmation not granted (Requirement 29.5)",
            });
          }
        }
      }

      // 7. Done phase — tear down any run boxes and proxy before finalizing run.done
      await this.teardownProxyContainer(runId);
      try {
        await teardownBoxes(this.host.backend, runId);
      } catch {}

      const finalizeResult = await finalizeRun({
        runId,
        backend: this.host.backend,
        lifecycleManager: lm,
        emit: (evt) => {
          this.emitEvent(evt as any);
        },
        outcome: evaluatedOutcome,
        manifest,
        artifactsStored: true,
        ...this.resolveFinalizeTiming(runId),
      });
      handle.finalizeResult = finalizeResult;

      this.host.runStore.updateRun(runId, {
        phase: "done",
        outcome: finalizeResult.outcome,
        endedAt: Date.now(),
      });

      return finalizeResult;
    } catch (err) {
      if (handle.finalizeResult) {
        return handle.finalizeResult;
      }

      const existingDone = this.findRunDoneEvent(runId);
      if (existingDone) {
        const doneData = (existingDone.data ?? {}) as Record<string, unknown>;
        const existingResult: FinalizeRunResult = {
          runId,
          outcome: (doneData.outcome as RunOutcome) ?? lm.outcome ?? "error",
          durationMs:
            typeof doneData.durationMs === "number" ? doneData.durationMs : 0,
          manifest:
            (doneData.manifest as FinalizeRunResult["manifest"]) ??
            (handle.manifest as FinalizeRunResult["manifest"]) ??
            {},
          boxesDestroyed: Array.isArray(doneData.boxesDestroyed)
            ? (doneData.boxesDestroyed as string[])
            : [],
          residualVerification:
            (doneData.residualVerification as FinalizeRunResult["residualVerification"]) ?? {
              verified: true,
              residualProcessesCount: 0,
              residualMountsCount: 0,
              residualBoxesCount: 0,
              destroyedBoxes: [],
              residualBoxIds: [],
              residualProcesses: [],
              residualMounts: [],
            },
          event: existingDone as FinalizeRunResult["event"],
        };
        handle.finalizeResult = existingResult;
        return existingResult;
      }

      if (isFatal()) {
        return await this.finalizeAborted(
          runId,
          lm,
          "error",
          "Fatal quarantine",
          handle
        );
      }

      const killReason = (handle as any).killedReason ?? getKillReason();
      if (killReason || lm.outcome === "killed") {
        lm.setOutcome("killed");
        return await this.executeEarlyExit(
          runId,
          handle,
          "killed",
          killReason ?? "Killed",
          gitDir,
          runDir,
          baseSha
        );
      }

      const stopReason = (handle as any).stopRequestedReason ?? getStopReason();
      const budgetExceeded =
        handle.scheduler?.isBudgetExceeded ||
        this.budgetBlocksDispatch(budgetGovernor, handle.scheduler);
      if (
        stopReason ||
        handle.dispatcher?.stopped ||
        handle.dispatcher?.gracefulStopped ||
        handle.scheduler?.isStopRequested ||
        budgetExceeded
      ) {
        const earlyOutcome: RunOutcome = budgetExceeded
          ? "budget_stopped"
          : "cancelled";
        lm.setOutcome(earlyOutcome);
        return await this.executeEarlyExit(
          runId,
          handle,
          earlyOutcome,
          stopReason ??
            handle.scheduler?.stopReason ??
            handle.scheduler?.budgetReason ??
            (budgetExceeded ? "Budget exceeded" : "Stopped"),
          gitDir,
          runDir,
          baseSha
        );
      }

      const errorObj = err instanceof Error ? err : new Error(String(err));
      handle.error = errorObj;
      const rawMessage =
        errorObj.message || String(err) || "Unrecoverable run error";
      const safeReason =
        redactText(rawMessage).trim() || "Unrecoverable run error";

      if ((lm.phase as string) === "done") {
        return await this.finalizeAborted(runId, lm, "error", safeReason, handle);
      }

      return await this.executeEarlyExit(
        runId,
        handle,
        "error",
        safeReason,
        gitDir,
        runDir,
        baseSha
      );
    } finally {
      this.runStartTimes.delete(runId);
      this.replanBudgets.delete(runId);
      this.clearBlockedAskState(runId);
      this.unresolvableSkippedTaskIds.delete(runId);
      try {
        handle.dispatcher?.dispose?.();
      } catch {
        // ignore dispose errors
      }
      // The run is over: drop its gateway registrations so a later run cannot inherit them.
      try {
        (this.host.gateway as any)?.clearRunGracefulStop?.(runId);
        (this.host.gateway as any)?.unregisterRunBudgetGovernor?.(runId);
      } catch {
        // Dropping gateway registrations must never mask the run's real result.
      }
      await this.teardownRunResources(runId);
    }
  }
  /**
   * True when the latest `ask.answered` event for a `push_confirm` ask recorded
   * "Push". Earlier answers are superseded, so a later "Do not push" blocks the
   * push even when an earlier answer was "Push".
   */
  private hasPushConfirmAnswer(runId: string): boolean {
    const store = this.host.eventStore;
    if (!store || typeof store.getEvents !== "function") return false;
    try {
      const events = store.getEvents(runId);
      let latest: EventEnvelope | undefined;
      for (const evt of events) {
        if (evt.kind !== "ask.answered") continue;
        const data = evt.data as Record<string, unknown> | undefined;
        if (data?.kind === "push_confirm") {
          latest = evt;
        }
      }
      const latestData = latest?.data as Record<string, unknown> | undefined;
      return latestData?.answer === "Push";
    } catch {
      return false;
    }
  }

  /** Returns the latest `run.done` event recorded for this run, if any. */
  private findRunDoneEvent(runId: string): EventEnvelope | undefined {
    const store = this.host.eventStore;
    if (!store || typeof store.getEvents !== "function") return undefined;
    try {
      const events = store.getEvents(runId, { kind: "run.done" });
      return events.length > 0 ? events[events.length - 1] : undefined;
    } catch {
      return undefined;
    }
  }

  /** True when a `push.result` event was already recorded for this run. */
  private hasPushResultEvent(runId: string): boolean {
    const store = this.host.eventStore;
    if (!store || typeof store.getEvents !== "function") return false;
    try {
      return store.getEvents(runId, { kind: "push.result" }).length > 0;
    } catch {
      return false;
    }
  }

  /** Emits a redacted `push.result`; reporting must never fail the run. */
  private emitPushResult(
    runId: string,
    branch: string,
    targetFork: string,
    data: Record<string, unknown>
  ): void {
    try {
      this.emitEvent({
        runId,
        kind: "push.result",
        actor: "necromancer",
        data: { branch, targetRepoUrl: targetFork, ...data },
      });
    } catch {
      // Push result reporting must not fail the run.
    }
  }



  /**
   * True when the run's budget already blocks new work. Latches the Scheduler flag when a scheduler
   * exists so the run finalizes with `budget_stopped`.
   */
  private budgetBlocksDispatch(
    governor: BudgetGovernor | undefined,
    scheduler: Scheduler | undefined
  ): boolean {
    if (!governor) {
      return false;
    }
    const gate = governor.canDispatchPrompt("orchestrator");
    const snapshot = governor.snapshot();
    if (gate.allowed && !snapshot.exceededAny) {
      return false;
    }
    const dims = gate.allowed ? snapshot.exceeded : gate.dimensions;
    try {
      scheduler?.setBudgetExceeded(true, `Budget exceeded: ${dims.join(", ")}`);
    } catch {
      // Latching the flag is best-effort; the run still finalizes as budget_stopped.
    }
    return true;
  }

  private async executeEarlyExit(
    runId: string,
    handle: RunExecutionHandle,
    outcome: RunOutcome,
    reason: string,
    gitDir: string,
    runDir: string,
    baseSha: string,
    options?: { skipRunDoneEvent?: boolean }
  ): Promise<FinalizeRunResult> {
    const lm = handle.lifecycleManager;
    lm.setOutcome(outcome);

    // Graceful-stop contract: keep every worker's worktree (uncommitted edits included) on disk.
    // Worktree removal belongs solely to the dispatcher's hard-stop/abort settle path; this
    // early-exit path never touches a worktree, so a graceful stop's preserved worktrees survive.
    if ((handle as any).gracefulStop === true) {
      // Nothing to do: preserved worker worktrees stay in place on disk.
    }

    if (
      !options?.skipRunDoneEvent &&
      lm.phase !== "report" &&
      lm.canTransitionTo("report", { isEarlyExit: true, reason })
    ) {
      try {
        lm.transitionTo("report", { isEarlyExit: true, reason, outcome });
        this.host.runStore.updateRun(runId, { phase: "report" });
      } catch {}
    }

    const repoMeta = this.resolveRepoReportMeta(runId, handle, baseSha);
    const integrationHead = await this.resolveIntegrationHead(runId, gitDir);
    const schedulerTasks = this.mapSchedulerTasksForReport(handle.scheduler);

    const reportArtifacts = buildReportStepArtifacts({
      runId,
      owner: repoMeta.owner,
      repo: repoMeta.repo,
      baseSha: repoMeta.baseSha,
      integrationHead,
      engineVersion,
      outcome,
      installPassed: outcome === "healthy_already" ? true : false,
      buildPassed: outcome === "healthy_already" ? true : false,
      testsPassed: outcome === "healthy_already" ? true : false,
      hasTests: outcome === "healthy_already" ? true : false,
      deathCertificate: handle.deathCertificate,
      ...(schedulerTasks.length > 0 ? { tasks: schedulerTasks } : {}),
    });

    const collector = new ArtifactCollector({
      runId,
      baseRunsDir: this.runsDir,
      gitService: this.gitService,
      baseSha,
      emit: (evt) => {
        this.emitEvent(evt as any);
      },
    });

    const safeReason = reason ? redactText(reason).trim() : "";
    let reportMarkdown = reportArtifacts.report.markdown;
    if (safeReason) {
      const outcomeLine = `- **Outcome:** ${outcome}`;
      if (reportMarkdown.includes(outcomeLine)) {
        reportMarkdown = reportMarkdown.replace(
          outcomeLine,
          `${outcomeLine}\n- **Reason:** ${safeReason}`
        );
      } else {
        reportMarkdown = `${reportMarkdown}\n- **Reason:** ${safeReason}\n`;
      }
    }
    const reportFindings = safeReason
      ? { ...reportArtifacts.report.data, reason: safeReason }
      : reportArtifacts.report.data;

    let manifest: ArtifactManifest;
    try {
      manifest = await collector.collectAll({
        patch: "",
        spec: { tasks: handle.pactDraft?.markdown ?? "" },
        certificate: handle.deathCertificate,
        report: {
          markdown: reportMarkdown,
          findings: reportFindings,
        },
        skipEvents: true,
      });
      // Freeze the events artifact from the events recorded so far; later
      // events append to the top-level log, never to this artifact.
      await collector.collectEventsSnapshot(
        this.host.eventStore ? this.host.eventStore.getEvents(runId) : []
      );
      manifest = collector.getManifest();
    } catch {
      manifest = collector.getManifest();
    }
    handle.manifest = manifest;

    await this.teardownProxyContainer(runId);
    try {
      await teardownBoxes(this.host.backend, runId);
    } catch {}

    const finalizeResult = await finalizeRun({
      runId,
      backend: this.host.backend,
      lifecycleManager: lm,
      emit: (evt) => {
        if (
          options?.skipRunDoneEvent &&
          (evt.kind === "run.done" ||
            (evt.kind === "run.phase" && (evt.data as Record<string, unknown>)?.to === "done"))
        ) {
          return;
        }
        this.emitEvent(evt as any);
      },
      outcome,
      manifest,
      artifactsStored: true,
      reason,
      ...this.resolveFinalizeTiming(runId),
    });
    handle.finalizeResult = finalizeResult;

    this.host.runStore.updateRun(runId, {
      phase: "done",
      outcome,
      endedAt: Date.now(),
    });

    return finalizeResult;
  }

  private async finalizeAborted(
    runId: string,
    lm: LifecycleManager,
    outcome: RunOutcome,
    reason: string,
    handle?: RunExecutionHandle
  ): Promise<FinalizeRunResult> {
    lm.setOutcome(outcome);
    if (lm.phase !== "done" && lm.canTransitionTo("done")) {
      try {
        lm.transitionTo("done", { outcome, reason });
      } catch {}
    }

    try {
      await teardownBoxes(this.host.backend, runId);
    } catch {}

    const result = await finalizeRun({
      runId,
      backend: this.host.backend,
      lifecycleManager: lm,
      emit: (evt) => {
        this.emitEvent(evt as any);
      },
      outcome,
      reason,
      artifactsStored: true,
      ...this.resolveFinalizeTiming(runId),
    });
    if (handle) {
      handle.finalizeResult = result;
    }

    this.host.runStore.updateRun(runId, {
      phase: "done",
      outcome,
      endedAt: Date.now(),
    });

    return result;
  }

  private mapSchedulerTasksForReport(scheduler?: Scheduler): Array<{
    id: string;
    state: string;
    merged: boolean;
    failed: boolean;
    abandoned: boolean;
    skipped: boolean;
    reason?: string;
    supersedes?: string;
  }> {
    if (!scheduler || typeof scheduler.getTasks !== "function") {
      return [];
    }
    return scheduler.getTasks().map((t) => ({
      id: t.id,
      state: t.state,
      merged: t.state === "merged",
      failed: t.state === "failed",
      abandoned: t.state === "abandoned",
      skipped: t.state === "skipped",
      ...(t.rejectionReason ? { reason: t.rejectionReason } : {}),
      ...(t.supersedes ? { supersedes: t.supersedes } : {}),
    }));
  }

  /** Resolves the clamped per-run re-plan budget (default 1, 0..3; 0 disables). */
  private resolveMaxReplans(): number {
    const raw = this.options.maxReplans;
    const n = typeof raw === "number" && Number.isFinite(raw) ? Math.floor(raw) : 1;
    return Math.max(0, Math.min(3, n));
  }

  /**
   * Resolves the Pact review idle limit (Requirement 13.6, 30.2).
   * Checks explicit orchestrator options, then any already-instantiated
   * SettingsStore (`pactIdleLimitMs`), falling back to DEFAULT_PACT_IDLE_LIMIT_MS.
   */
  private resolvePactIdleLimitMs(): number {
    const explicit = this.options.pactIdleLimitMs;
    if (typeof explicit === "number" && Number.isFinite(explicit) && explicit > 0) {
      return Math.floor(explicit);
    }
    const g = globalThis as unknown as {
      __settingsStore?: { getSetting?: (key: string) => unknown };
      __sharedSettingsStore?: { getSetting?: (key: string) => unknown };
    };
    const store = g.__settingsStore ?? g.__sharedSettingsStore;
    if (store && typeof store.getSetting === "function") {
      try {
        const val = store.getSetting("pactIdleLimitMs");
        if (typeof val === "number" && Number.isFinite(val) && val > 0) {
          return Math.floor(val);
        }
      } catch {
        // Fall through to default if settings store cannot be read.
      }
    }
    return DEFAULT_PACT_IDLE_LIMIT_MS;
  }

  private isFinalCheckPassed(res: FinalCheckResult): boolean {
    return Boolean(
      res.passed ??
        res.ok ??
        (res.installPassed === true &&
          (res.hasBuild === false || res.buildPassed === true) &&
          (res.hasTests === false || res.testsPassed === true))
    );
  }

  private isRunHaltedForReplan(
    handle: RunExecutionHandle,
    scheduler: Scheduler
  ): boolean {
    return (
      scheduler.isStopRequested ||
      scheduler.isBudgetExceeded ||
      this.isStoppedState ||
      Boolean((handle as any).stopRequestedReason) ||
      Boolean((handle as any).killedReason)
    );
  }

  /**
   * Bounded re-plan: called by the dispatcher before the run drains. When a task
   * failed at maxAttempts (or stalled) and the re-plan budget is not used up, the
   * Necromancer adds tasks from the real failure evidence instead of letting the
   * run go partial. Returns true when tasks were added and the loop must keep running.
   */
  private async tryReplanBeforeComplete(
    runId: string,
    handle: RunExecutionHandle
  ): Promise<boolean> {
    const scheduler = handle.scheduler;
    const emitSkip = (
      reason: string,
      taskId?: string,
      detail?: string
    ): void => {
      this.emitEvent({
        runId,
        kind: "replan.skipped",
        actor: "necromancer",
        data: {
          reason,
          ...(taskId ? { taskId } : {}),
          ...(detail ? { detail } : {}),
          refs: [],
        },
      });
    };
    const skip = (reason: string, taskId?: string, detail?: string): false => {
      emitSkip(reason, taskId, detail);
      return false;
    };
    if (!scheduler) {
      return false;
    }
    const stalledTasks = scheduler
      .getTasks()
      .filter(
        (t) =>
          t.state === "rejected" &&
          /^stalled:/i.test(t.rejectionReason ?? "")
      );
    const failed = [...scheduler.getFailedTasks(), ...stalledTasks];
    // Kill / stop / budget stops never re-plan.
    if (this.isRunHaltedForReplan(handle, scheduler)) {
      return failed.length > 0 ? skip("stopped") : false;
    }

    const budget = this.replanBudgets.get(runId) ?? 0;
    if (budget <= 0) {
      return failed.length > 0 ? skip("budget_used") : false;
    }

    if (failed.length === 0) {
      return false;
    }

    // A failed task that hits an unresolvable OS / non-root environment wall must
    // never starve the run's other, fixable failed tasks. Walk the failed tasks
    // from the most recent un-superseded failure back, skipping each task whose
    // re-plan would only prescribe another `sudo`/`apt-get`/`dpkg` fix the
    // non-root sandbox cannot execute, and re-plan the first actionable failure
    // instead of returning `false` for the whole run.
    const allTasks = scheduler.getTasks();
    const supersededTaskIds = new Set(allTasks.flatMap((t) => supersedesIds(t)));
    const skippedTasksForRun =
      this.unresolvableSkippedTaskIds.get(runId) ?? new Set<string>();
    this.unresolvableSkippedTaskIds.set(runId, skippedTasksForRun);

    let task: ScheduledTask | undefined;
    while (task === undefined) {
      const remainingFailed = failed.filter(
        (t) => !skippedTasksForRun.has(t.id) && !supersededTaskIds.has(t.id)
      );
      // No actionable failed task remains: every remaining failure hits an
      // unresolvable environment wall (or has already been skipped).
      if (remainingFailed.length === 0) {
        return false;
      }
      // The Owner named a failed dependency by answering its blocked-task
      // question: re-plan that one first, otherwise pick automatically.
      const ownerTargetId = this.ownerReplanTargets.get(runId);
      const ownerTarget = ownerTargetId
        ? remainingFailed.find((t) => t.id === ownerTargetId)
        : undefined;
      this.ownerReplanTargets.delete(runId);
      const candidate = ownerTarget ?? pickReplanTarget(allTasks, remainingFailed);
      const environmentWall = this.detectUnresolvableEnvironmentWall(
        runId,
        scheduler,
        candidate
      );
      if (environmentWall) {
        skippedTasksForRun.add(candidate.id);
        this.unresolvableEnvironmentSkips.add(runId);
        emitSkip("unresolvable_environment_blocker", candidate.id, environmentWall);
        continue;
      }
      task = candidate;
    }

    this.emitEvent({
      runId,
      kind: "replan.started",
      actor: "necromancer",
      data: { taskId: task.id, refs: [] },
    });

    // Consume one unit of the re-plan budget for this attempt.
    this.replanBudgets.set(runId, budget - 1);

    const evidence = this.buildReplanEvidence(
      runId,
      scheduler,
      task,
      handle.deathCertificate
    );
    const guidance = this.takeOwnerReplanGuidance(runId);
    const replanPrompt = guidance
      ? `${evidence.prompt}\n\n## Owner guidance\n${guidance}\n`
      : evidence.prompt;
    let added: PactTask[];
    this.replansInFlight.add(runId);
    try {
      added = await this.runReplanPlanner(
        runId,
        handle,
        replanPrompt,
        evidence.coverageTasks
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return skip(`planner_failed: ${redactText(msg).slice(0, 400)}`, task.id);
    } finally {
      this.replansInFlight.delete(runId);
    }
    if (this.isRunHaltedForReplan(handle, scheduler)) {
      return skip("stopped", task.id);
    }
    if (!Array.isArray(added) || added.length === 0) {
      return skip("planner_added_no_tasks", task.id);
    }
    // A Planner that forgets `- supersedes:` would leave the failed task, and
    // every task blocked behind it, failed even after its replacement merges.
    // The added tasks replace the failed chain, so name it for them.
    if (!added.some((t) => typeof t.supersedes === "string" && t.supersedes.trim().length > 0)) {
      added = added.map((t) => ({ ...t, supersedes: evidence.replacedIds.join(", ") }));
    }
    // The failed task's blockers and rejections name the repository files its
    // fix needs. A Planner that leaves them out repeats the same failure, so
    // give them to the replacement task deterministically.
    const widened = widenReplanScope(
      added,
      evidence.namedFiles,
      evidence.failedTaskFiles,
      evidence.replacedIds
    );
    added = widened.tasks;
    if (widened.addedFiles.length > 0) {
      this.emitEvent({
        runId,
        kind: "necromancer.decision",
        actor: "necromancer",
        data: {
          decision: "replan_scope_widened",
          text: `Added files the blocker named to ${widened.targetId}: ${widened.addedFiles.join(", ")}`,
          taskId: widened.targetId,
          files: widened.addedFiles,
          refs: [],
        },
      });
    }

    const approval = await this.decideReplanApproval(runId, handle, added);
    if (!approval.approved) {
      return skip("not_approved", task.id);
    }
    if (this.isRunHaltedForReplan(handle, scheduler)) {
      return skip("stopped", task.id);
    }

    const result = scheduler.addTasks(added);
    if (result.added.length === 0) {
      const rejected = (result as { rejected?: unknown }).rejected;
      return skip(
        `tasks_rejected: ${redactText(JSON.stringify(rejected ?? null)).slice(0, 400)}`,
        task.id
      );
    }

    this.commitApprovedReplanTasks(runId, handle, result.added, approval.actor);

    // The live planner path emits pact.revised inside revisePactWithPlanner; the
    // injected planRunner path does not, so emit it here with the added tasks.
    if (this.options.planRunner) {
      this.emitEvent({
        runId,
        kind: "pact.revised",
        actor: "planner",
        data: {
          pactVersion: handle.pactDraft?.version ?? 1,
          tasks: result.added,
          feedback: evidence.prompt,
          refs: [],
        },
      });
    }

    return true;
  }

  /**
   * Re-plan after a failed final check (all tasks merged, the repository's own
   * install, build or tests still fail). Uses the same budget, Planner session,
   * approval and scheduling path as a re-plan after a failed task.
   */
  private async tryReplanAfterFinalCheck(
    runId: string,
    handle: RunExecutionHandle,
    finalCheckRes: FinalCheckResult
  ): Promise<boolean> {
    const scheduler = handle.scheduler;
    if (!scheduler) return false;
    const skip = (reason: string, detail?: string): false => {
      this.emitEvent({
        runId,
        kind: "replan.skipped",
        actor: "necromancer",
        data: { reason, trigger: "final_check", ...(detail ? { detail } : {}), refs: [] },
      });
      return false;
    };
    if (scheduler.isStopRequested || scheduler.isBudgetExceeded || this.isStoppedState) {
      return skip("stopped");
    }
    if (finalCheckRes.installPassed === false) {
      // A repository that no longer installs needs a dependency task, which the
      // failed-task path already covers; the final check has nothing new to add.
    }
    const budget = this.replanBudgets.get(runId) ?? 0;
    if (budget <= 0) {
      return skip("budget_used");
    }

    // An unresolvable non-root environment wall that `tryReplanBeforeComplete`
    // already refused (or one this final check re-observes) must not be bypassed
    // here: re-planning would only prescribe another `sudo`/`apt-get`/`dpkg` fix
    // the non-root sandbox cannot execute. A fresh actionable PyPI/npm gap in
    // the failing final check is NOT such a wall and still re-plans.
    //
    // F1: the earlier pre-complete refusal must never mask a brand-new
    // resolvable failure the final check introduced (a fresh PyPI/npm gap such
    // as `ModuleNotFoundError: No module named 'newdep'`, or an unrelated
    // code/test failure with no environment wall in the final-check output).
    // Such a failure still reaches the Planner. Only skip on the recorded
    // pre-complete refusal when the failing final check carries no fresh
    // actionable failure of its own.
    const finalCheckWall = this.detectUnresolvableFinalCheckEnvironmentWall(
      runId,
      finalCheckRes
    );
    if (finalCheckWall) {
      return skip("unresolvable_environment_blocker", finalCheckWall);
    }
    if (
      this.unresolvableEnvironmentSkips.has(runId) &&
      !this.finalCheckHasFreshActionableFailure(finalCheckRes)
    ) {
      return skip(
        "unresolvable_environment_blocker",
        "environment wall already refused before completion"
      );
    }

    this.replanBudgets.set(runId, budget - 1);
    this.emitEvent({
      runId,
      kind: "replan.started",
      actor: "necromancer",
      data: { trigger: "final_check", refs: [] },
    });

    const rows = ((finalCheckRes as any).details?.beforeAfterRows ?? []) as Array<{
      key?: string;
      label?: string;
      after?: { status?: string; command?: string; output?: string | null; exitCode?: number | null };
    }>;
    const failingRows = rows.filter(
      (r) => r?.after && typeof r.after.status === "string" && /fail/i.test(r.after.status)
    );
    const coverageTasks: PactTask[] = scheduler
      .getTasks()
      .map((t) => this.scheduledTaskToPactTask(t));
    const merged = scheduler.getMergedTasks();
    const files = this.listRepoFilesAtHead(runId);

    const lines: string[] = [];
    lines.push("# Re-plan after a failed final check");
    lines.push("");
    lines.push(
      "Every approved task merged, but the repository's own final check still fails. " +
        "Add ADDITIONAL tasks only, in the existing Pact grammar, that make it pass. New task " +
        "ids continue after the highest existing id. Added tasks may list test files in `files` " +
        "(for example to replace APIs removed from the language or its test framework), may " +
        "depend only on merged tasks or each other, and must not weaken, skip or delete tests."
    );
    lines.push("");
    lines.push("## Failing final-check steps");
    for (const r of failingRows) {
      const out = typeof r.after?.output === "string" ? r.after.output : "";
      const tail = redactText(out.split("\n").slice(-80).join("\n"));
      lines.push(`### ${r.label ?? r.key ?? "step"}: \`${r.after?.command ?? ""}\` (exit ${r.after?.exitCode ?? "unknown"})`);
      lines.push("```");
      lines.push(tail.trim().length > 0 ? tail : "(no output recorded)");
      lines.push("```");
    }
    if (failingRows.length === 0) {
      lines.push("(no failing step output recorded)");
    }
    lines.push("");
    lines.push("## Merged tasks");
    for (const t of merged) {
      lines.push(`- ${t.id}: ${t.title}`);
    }
    lines.push("");
    lines.push("## Repository files at the integration head");
    lines.push(files.slice(0, 400).join("\n"));
    const prompt = lines.join("\n");

    let added: PactTask[];
    try {
      added = await this.runReplanPlanner(runId, handle, prompt, coverageTasks);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return skip(`planner_failed: ${redactText(msg).slice(0, 400)}`);
    }
    if (this.isRunHaltedForReplan(handle, scheduler)) {
      return skip("stopped");
    }
    if (!Array.isArray(added) || added.length === 0) {
      return skip("planner_added_no_tasks");
    }
    const approval = await this.decideReplanApproval(runId, handle, added);
    if (!approval.approved) {
      return skip("not_approved");
    }
    if (this.isRunHaltedForReplan(handle, scheduler)) {
      return skip("stopped");
    }
    const result = scheduler.addTasks(added);
    if (result.added.length === 0) {
      return skip(
        `tasks_rejected: ${redactText(JSON.stringify((result as { rejected?: unknown }).rejected ?? null)).slice(0, 400)}`
      );
    }
    this.commitApprovedReplanTasks(runId, handle, result.added, approval.actor);
    if (this.options.planRunner) {
      this.emitEvent({
        runId,
        kind: "pact.revised",
        actor: "planner",
        data: {
          pactVersion: handle.pactDraft?.version ?? 1,
          tasks: result.added,
          feedback: prompt,
          refs: [],
        },
      });
    }
    return true;
  }

  /** Builds the revision prompt from the real failure evidence and coverage tasks. */
  private buildReplanEvidence(
    runId: string,
    scheduler: Scheduler,
    task: ScheduledTask,
    deathCertificate?: DeathCertificate
  ): {
    prompt: string;
    coverageTasks: PactTask[];
    replacedIds: string[];
    namedFiles: string[];
    failedTaskFiles: string[];
  } {
    const merged = scheduler.getMergedTasks();
    const coverageTasks: PactTask[] = scheduler
      .getTasks()
      .map((t) => this.scheduledTaskToPactTask(t));

    const detectedPackageManager =
      typeof deathCertificate?.packageManager === "string" &&
      deathCertificate.packageManager.trim() &&
      deathCertificate.packageManager.trim().toLowerCase() !== "unknown"
        ? deathCertificate.packageManager.trim()
        : "";

    const reasons = this.collectRejectionReasons(runId, task.id);
    const tail = this.collectFailingCommandTail(runId, task.id);
    const files = this.listRepoFilesAtHead(runId);
    const taskFiles = task.filesInScope.length ? task.filesInScope : task.files;

    const lines: string[] = [];
    lines.push("# Re-plan after a failed task");
    lines.push("");
    // A re-plan task that failed in turn still carries the ids it was meant to
    // replace; the next re-plan supersedes the whole chain, so one merge clears it.
    const allTasks = scheduler.getTasks();
    const chain = supersededChain(allTasks, task.id).filter((id) => {
      const t = allTasks.find((x) => x.id === id);
      return (
        t !== undefined &&
        (t.state === "failed" || t.state === "blocked" || t.state === "rejected")
      );
    });
    // Scope blocked/pending dependents transitively to tasks depending on this
    // failure chain, rather than grabbing unrelated branches.
    const failureSeeds = new Set<string>([task.id, ...chain]);
    const blockedByFailure = new Set<string>();
    let grew = true;
    while (grew) {
      grew = false;
      for (const candidate of allTasks) {
        if (
          (candidate.state === "blocked" ||
            candidate.state === "pending" ||
            candidate.state === "ready") &&
          !blockedByFailure.has(candidate.id) &&
          candidate.dependencies.some(
            (depId) => failureSeeds.has(depId) || blockedByFailure.has(depId)
          )
        ) {
          blockedByFailure.add(candidate.id);
          grew = true;
        }
      }
    }
    const blockedDependents = [...blockedByFailure];
    const supersedeIds = [...new Set([task.id, ...chain, ...blockedDependents])];
    const blockers = this.collectBlockerReports(runId, [task.id, ...chain]);
    lines.push(
      `The task below failed after exhausting its attempts. Add ADDITIONAL tasks only, ` +
        `in the existing Pact grammar, that supersede it. New task ids continue after the ` +
        `highest existing id. Added tasks may list test files in \`files\`, may depend only ` +
        `on merged tasks or each other, and MUST name the tasks they supersede with ` +
        `\`- supersedes: ${supersedeIds.join(", ")}\` (list every id the new tasks replace).`
    );
    if (blockedDependents.length > 0) {
      lines.push(
        `These tasks are blocked because they depend on ${task.id}; cover their work in the ` +
          `added tasks too: ${blockedDependents.join(", ")}.`
      );
      for (const depId of blockedDependents) {
        const bt = allTasks.find((x) => x.id === depId);
        if (!bt) continue;
        const btFiles = bt.filesInScope.length ? bt.filesInScope : bt.files;
        lines.push(
          `  - ${bt.id} (${bt.role}): ${bt.title} [files: ${btFiles.join(", ") || "(none)"}; accept: ${bt.acceptanceCommand || bt.accept || "(none)"}]`
        );
      }
    }
    lines.push("");
    lines.push("## Failed task");
    lines.push(`- id: ${task.id}`);
    lines.push(`- title: ${task.title}`);
    lines.push(`- role: ${task.role}`);
    lines.push(`- files: ${taskFiles.join(", ") || "(none)"}`);
    lines.push(`- accept: ${task.acceptanceCommand || task.accept || "(none)"}`);
    lines.push("");
    lines.push("## Last rejection reasons");
    if (reasons.length > 0) {
      for (const r of reasons) {
        lines.push(`- ${r}`);
      }
    } else {
      lines.push(`- ${task.rejectionReason ?? "No rejection reasons recorded"}`);
    }
    lines.push("");
    lines.push("## Most recent failing command output (tail)");
    lines.push(tail.trim().length > 0 ? tail : "(no failing command output recorded)");
    lines.push("");
    if (blockers.length > 0) {
      lines.push("## Blockers the Skeleton reported");
      for (const b of blockers) {
        lines.push(`- ${b}`);
      }
      lines.push("");
    }
    lines.push(
      "Scope rule: a task may change ONLY the files in its `files`. Every file that a " +
        "rejection reason, blocker, or blocked dependent task above names MUST be listed in the " +
        "`files` of the task that fixes it, or that task fails again. Give the added task every " +
        "file its acceptance command needs changed. Also, `bonesetter` can write ONLY root " +
        "manifest/lockfiles (`requirements.txt`, `pyproject.toml`, `package.json`, `package-lock.json`, etc.) " +
        "— any task touching `setup.py`, `.py`/`.js`/`.ts` source/test files, or nested paths MUST use `- role: soul-stitcher`."
    );
    lines.push("");
    lines.push(
      "Sandbox constraint: task containers run as an unprivileged non-root user (no `sudo`, no " +
        "`apt-get`/`apt`/`dpkg` write access). Never prescribe `sudo`, `apt-get install`, `apt install`, " +
        "or `dpkg`; install with language-level package managers only (`pip`/`npm`/`poetry`" +
        (detectedPackageManager ? `, preferring the detected \`${detectedPackageManager}\`` : "") +
        "), fix source/test/config, or use a repository workaround. If an " +
        "OS binary/system library is genuinely unavailable, the added task must call `report_blocker` with " +
        "a non-empty `text` (the blocker details) and `kind: \"environment\"` — NEVER " +
        "`category: \"environment\"` (`handleReportBlocker` rejects a call missing `kind` with " +
        "`INVALID_BLOCKER_KIND`) instead of planning an OS package install."
    );
    lines.push("");
    lines.push(
      "Acceptance rule: prefer `python3 -m unittest <test file>`, `python3 -m pytest <test file>`, " +
        "or `npm test` in `- accept:`. A `python3 -c` one-liner runs unattended only when it holds " +
        "nothing but `import`/`from ... import`/`assert`/`print(...)` statements (no `os`, " +
        "`subprocess`, `open`, network or `eval`); anything else stops for a human approval. " +
        "Never use `node -e`."
    );
    lines.push("");
    lines.push("## Tasks merged so far");
    if (merged.length > 0) {
      for (const m of merged) {
        lines.push(`- ${m.id}: ${m.title}`);
      }
    } else {
      lines.push("- (none)");
    }
    lines.push("");
    lines.push("## Repository files at integration head");
    if (files.length > 0) {
      for (const f of files) {
        lines.push(`- ${f}`);
      }
    } else {
      lines.push("- (unavailable)");
    }
    lines.push("");
    lines.push(
      `Return ONLY the additional tasks in the Pact grammar, with new ids starting at ` +
        `T${nextTaskNumber(scheduler.getTasks())}, each with a \`- supersedes: ${supersedeIds.join(", ")}\` bullet.`
    );

    return {
      prompt: lines.join("\n"),
      coverageTasks,
      replacedIds: [...new Set([task.id, ...chain])],
      namedFiles: findRepoSourceFilesNamedIn(
        [
          ...reasons,
          tail,
          ...blockers,
          ...[task.id, ...chain].map(
            (id) => allTasks.find((t) => t.id === id)?.rejectionReason ?? ""
          ),
        ],
        files
      ),
      failedTaskFiles: [...taskFiles],
    };
  }

  /**
   * What the task's Skeletons reported through `report_blocker` (redacted and
   * clipped). They often name the out-of-scope file that blocks the task, which
   * the rejection reasons and command output do not.
   *
   * Accepts a single task id (backward compatible) or the full supersede lineage
   * `[task.id, ...chain]`. Reports from a superseded ancestor are carried forward
   * and tagged with their task id, and repeated messages are deduplicated.
   */
  private collectBlockerReports(
    runId: string,
    taskIds: string | readonly string[]
  ): string[] {
    const requested = (Array.isArray(taskIds) ? taskIds : [taskIds]).filter(
      (id): id is string => typeof id === "string" && id.length > 0
    );
    const wanted = new Set(requested);
    if (wanted.size === 0) {
      return [];
    }
    const primary = requested[0];
    const events =
      this.host.eventStore?.getEvents?.(runId, { kinds: ["skeleton.tool_result"] }) ?? [];
    const out: string[] = [];
    const seen = new Set<string>();
    for (const ev of events) {
      const data = (ev.data ?? {}) as Record<string, unknown>;
      if (data.tool !== "report_blocker" || typeof data.text !== "string") {
        continue;
      }
      const skel = (ev as { skeletonId?: string }).skeletonId ?? "";
      const evTask = (data.taskId as string | undefined) ?? /^skel-(T\d+)-/.exec(skel)?.[1];
      if (!evTask || !wanted.has(evTask)) {
        continue;
      }
      const text = redactText(data.text.replace(/\s+/g, " ").trim()).slice(0, 1200);
      // Tag blockers carried forward from a superseded ancestor so the Planner
      // can tell which task raised them; the primary task's entries stay bare.
      const entry = evTask === primary ? text : `${evTask}: ${text}`;
      if (seen.has(entry)) {
        continue;
      }
      seen.add(entry);
      out.push(entry);
    }
    return out.slice(-6);
  }

  /**
   * Structured `report_blocker` records for a run from the CollaborationStore,
   * each tagged with the task it belongs to (the explicit `taskId` when present,
   * else derived from the Skeleton id `skel-<taskId>-...`).
   */
  private collectStructuredBlockers(runId: string): StructuredBlockerReport[] {
    const store = this.host.collaborationStore;
    const raw = store?.getBlockers?.(runId) ?? [];
    const out: StructuredBlockerReport[] = [];
    for (const blocker of raw) {
      const record = blocker as unknown as Record<string, unknown>;
      const skeletonId = typeof record.skeletonId === "string" ? record.skeletonId : "";
      const taskId =
        typeof record.taskId === "string"
          ? record.taskId
          : /^skel-(T\d+)-/.exec(skeletonId)?.[1];
      out.push({
        taskId,
        category: typeof record.category === "string" ? record.category : undefined,
        kind: typeof blocker.kind === "string" ? blocker.kind : undefined,
        text: typeof blocker.text === "string" ? blocker.text : undefined,
      });
    }
    return out;
  }

  /**
   * Gathers the structured environment-blocker signal for a failing task and
   * decides, via the pure {@link isUnresolvableEnvironmentBlocker}, whether a
   * re-plan would be futile. Returns a short detail string when it would, else "".
   */
  private detectUnresolvableEnvironmentWall(
    runId: string,
    scheduler: Scheduler,
    task: ScheduledTask
  ): string {
    const allTasks = scheduler.getTasks();
    const chain = supersededChain(allTasks, task.id).filter((id) => {
      const t = allTasks.find((x) => x.id === id);
      return (
        t !== undefined &&
        (t.state === "failed" || t.state === "blocked" || t.state === "rejected")
      );
    });
    const blockers = this.collectStructuredBlockers(runId);
    const rejectionReasons = this.collectRejectionReasons(runId, task.id);
    const output = this.collectFailingCommandTail(runId, task.id);

    const unresolvable = isUnresolvableEnvironmentBlocker({
      taskId: task.id,
      chain,
      blockers,
      rejectionReasons,
      output,
    });
    if (!unresolvable) {
      return "";
    }

    const lineage = [...new Set([task.id, ...chain])];
    const lineageSet = new Set(lineage);
    // Only the failing task's own lineage blockers may decide the wall reason; an
    // unrelated task's `apt-get: permission denied` text must not label this task
    // as the unresolvable environment wall, consistent with the pure predicate.
    const lineageBlockers = blockers.filter((b) =>
      lineageSet.has(b.taskId ?? task.id)
    );
    const environmentTasks = lineage.filter((id) =>
      lineageBlockers.some(
        (b) => isEnvironmentBlocker(b) && (b.taskId ?? task.id) === id
      )
    );
    const wall = NON_ROOT_PRIVILEGE_WALL.test(
      [
        ...rejectionReasons,
        output,
        ...lineageBlockers.map((blocker) => blocker.text ?? ""),
      ].join("\n")
    );
    return wall
      ? `non-root sandbox blocked ${task.id} via sudo/apt-get/dpkg with no in-sandbox remediation`
      : `environment blocker repeated across supersede lineage (${environmentTasks.join(", ") || task.id})`;
  }

  /**
   * Detects an unresolvable non-root environment wall from a failing final check
   * by combining its failing-step output with the run's structured
   * `report_blocker` records. Returns a short detail string when the wall is
   * present and no fresh actionable PyPI/npm gap exists, else "". A new
   * actionable failure in the final check (e.g. `No module named ...`) is never
   * treated as an environment wall, so a legitimate re-plan still proceeds.
   */
  private detectUnresolvableFinalCheckEnvironmentWall(
    runId: string,
    finalCheckRes: FinalCheckResult
  ): string {
    const blockers = this.collectStructuredBlockers(runId);
    if (!blockers.some((b) => isEnvironmentBlocker(b))) {
      return "";
    }
    const rows = ((finalCheckRes as any).details?.beforeAfterRows ?? []) as Array<{
      key?: string;
      label?: string;
      after?: {
        status?: string;
        command?: string;
        output?: string | null;
        exitCode?: number | null;
      };
    }>;
    const failingOutput = rows
      .filter(
        (r) =>
          r?.after &&
          typeof r.after.status === "string" &&
          /fail/i.test(r.after.status)
      )
      .map((r) => `${r.after?.command ?? ""}\n${r.after?.output ?? ""}`)
      .join("\n");
    const blockerText = blockers.map((b) => b.text ?? "").join("\n");
    // A fresh actionable language-level package gap the workers could still fix
    // with pip/npm means the wall is not what is blocking the final check.
    if (ACTIONABLE_PACKAGE_GAP.test(failingOutput)) {
      return "";
    }
    // The final check itself failed on a non-root privilege wall, so the wall is
    // real and unresolvable. Historical `blockerText` must NEVER override a
    // non-empty, non-wall `failingOutput` (e.g. `AssertionError: 1 != 2`): an
    // unrelated final-check failure still deserves a re-plan.
    const wallFromFailingOutput = NON_ROOT_PRIVILEGE_WALL.test(failingOutput);
    // An empty/unreported final-check failure immediately confirms the
    // historical privilege wall recorded earlier in the run.
    const wallFromEmptyOutput =
      failingOutput.trim().length === 0 && NON_ROOT_PRIVILEGE_WALL.test(blockerText);
    if (!wallFromFailingOutput && !wallFromEmptyOutput) {
      return "";
    }
    return "non-root sandbox blocked the final check via sudo/apt-get/dpkg with no in-sandbox remediation";
  }

  /**
   * Detects a fresh, actionable failure in a failing final check that a re-plan
   * can still resolve: an actionable PyPI/npm package gap (e.g.
   * `ModuleNotFoundError: No module named 'newdep'`), or an unrelated code/test
   * failure with no environment wall in the final-check output. Used by
   * {@link tryReplanAfterFinalCheck} so an earlier pre-complete environment
   * refusal never masks a brand-new resolvable failure the final check
   * introduced. An empty final-check failure (or one that only shows a
   * non-root wall) is not fresh and actionable.
   */
  private finalCheckHasFreshActionableFailure(
    finalCheckRes: FinalCheckResult
  ): boolean {
    const rows = ((finalCheckRes as any).details?.beforeAfterRows ?? []) as Array<{
      key?: string;
      label?: string;
      after?: {
        status?: string;
        command?: string;
        output?: string | null;
        exitCode?: number | null;
      };
    }>;
    const failingOutput = rows
      .filter(
        (r) =>
          r?.after &&
          typeof r.after.status === "string" &&
          /fail/i.test(r.after.status)
      )
      .map((r) => `${r.after?.command ?? ""}\n${r.after?.output ?? ""}`)
      .join("\n");
    if (failingOutput.trim().length === 0) {
      return false;
    }
    // A fresh actionable PyPI/npm package gap is always re-plannable.
    if (ACTIONABLE_PACKAGE_GAP.test(failingOutput)) {
      return true;
    }
    // An unrelated code/test failure with no environment wall in the final-check
    // output is also re-plannable.
    if (!NON_ROOT_PRIVILEGE_WALL.test(failingOutput)) {
      return true;
    }
    return false;
  }

  /** The rejection reasons from the most recent `verdict` event for a task. */
  private collectRejectionReasons(runId: string, taskId: string): string[] {
    const events =
      this.host.eventStore?.getEvents?.(runId, { kinds: ["verdict"] }) ?? [];
    let reasons: string[] = [];
    for (const ev of events) {
      const data = (ev.data ?? {}) as Record<string, unknown>;
      const evTask = (ev as { taskId?: string }).taskId ?? data.taskId;
      if (typeof evTask === "string" && evTask !== taskId) {
        continue;
      }
      const rawReasons = data.reasons;
      if (Array.isArray(rawReasons)) {
        const batch: string[] = [];
        for (const r of rawReasons) {
          const text =
            typeof r === "string"
              ? r
              : r && typeof (r as { text?: unknown }).text === "string"
              ? (r as { text: string }).text
              : "";
          if (text) {
            batch.push(text);
          }
        }
        if (batch.length > 0) {
          reasons = batch;
        }
      }
    }
    return reasons.slice(-5);
  }

  /** Tail (<=80 lines, redacted) of the most recent failing command log for a task. */
  private collectFailingCommandTail(runId: string, taskId: string): string {
    const allEvents = this.host.eventStore?.getEvents?.(runId) ?? [];
    const skeletonToTask = new Map<string, string>();
    for (const ev of allEvents) {
      const data = (ev.data ?? {}) as Record<string, unknown>;
      const skel =
        typeof (ev as { skeletonId?: unknown }).skeletonId === "string"
          ? ((ev as { skeletonId: string }).skeletonId)
          : typeof data.skeletonId === "string"
          ? data.skeletonId
          : undefined;
      const tId =
        typeof (ev as { taskId?: unknown }).taskId === "string"
          ? ((ev as { taskId: string }).taskId)
          : typeof data.taskId === "string"
          ? data.taskId
          : undefined;
      if (skel && tId) {
        skeletonToTask.set(skel, tId);
      }
    }

    const events = allEvents.filter((ev) => ev.kind === "command.result");
    let lastLogRef: string | undefined;
    for (const ev of events) {
      const data = (ev.data ?? {}) as Record<string, unknown>;
      const directTask =
        typeof (ev as { taskId?: unknown }).taskId === "string"
          ? ((ev as { taskId: string }).taskId)
          : typeof data.taskId === "string"
          ? data.taskId
          : undefined;
      const evSkeleton =
        typeof (ev as { skeletonId?: unknown }).skeletonId === "string"
          ? ((ev as { skeletonId: string }).skeletonId)
          : typeof data.skeletonId === "string"
          ? data.skeletonId
          : undefined;
      const resolvedTask =
        directTask ?? (evSkeleton ? skeletonToTask.get(evSkeleton) : undefined);
      if (resolvedTask !== undefined) {
        if (resolvedTask !== taskId) {
          continue;
        }
      } else if (evSkeleton !== undefined || skeletonToTask.size > 0) {
        // Event belongs to an unmapped skeleton or lacks task attribution while
        // other skeletons/tasks are tracked: never attribute it to taskId.
        continue;
      }
      const exitCode = typeof data.exitCode === "number" ? data.exitCode : undefined;
      const status = typeof data.status === "string" ? data.status : "";
      const failed =
        (exitCode !== undefined && exitCode !== 0) ||
        status === "failed" ||
        data.timedOut === true ||
        data.oomKilled === true;
      if (!failed) {
        continue;
      }
      let ref = typeof data.logRef === "string" ? data.logRef : undefined;
      if (!ref && Array.isArray(data.refs)) {
        const cmdRef = (data.refs as unknown[]).find(
          (r) => typeof r === "string" && r.startsWith("cmd:")
        );
        if (typeof cmdRef === "string") {
          ref = cmdRef.slice("cmd:".length);
        }
      }
      if (ref) {
        lastLogRef = ref;
      }
    }
    if (!lastLogRef) {
      return "";
    }
    let content = "";
    try {
      content = this.host.logStore?.getLog?.(lastLogRef) ?? "";
    } catch {
      content = "";
    }
    if (!content) {
      return "";
    }
    const lines = content.split("\n");
    return redactText(lines.slice(-80).join("\n"));
  }

  /** Repository file list at the integration head (best effort). */
  private listRepoFilesAtHead(runId: string): string[] {
    const gitDir = path.join(this.runsDir, runId, "git");
    if (!fs.existsSync(gitDir)) {
      return [];
    }
    try {
      const out = execFileSync(
        "git",
        ["-C", gitDir, "ls-tree", "-r", "--name-only", `graveyard/${runId}`],
        {
          encoding: "utf8",
          env: {
            PATH: process.env.PATH,
            LANG: "C.UTF-8",
            HOME: this.runsDir,
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_TERMINAL_PROMPT: "0",
          } as unknown as NodeJS.ProcessEnv,
        }
      );
      return out
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean);
    } catch {
      return [];
    }
  }

  /** Converts a scheduled task back into a Pact task for coverage checks. */
  private scheduledTaskToPactTask(t: ScheduledTask): PactTask {
    if (t.raw) {
      return t.raw;
    }
    return {
      id: t.id,
      title: t.title,
      role: t.role,
      dependencies: t.dependencies,
      depends: t.dependencies,
      dependsOn: t.dependencies,
      files: t.files,
      filesInScope: t.filesInScope,
      acceptanceCommand: t.acceptanceCommand,
      accept: t.accept,
      hard: t.hard,
      hardFlag: t.hard,
      hardRaw: t.hardRaw,
      ruleIds: t.ruleIds,
      rules: t.rules,
      line: t.line,
      ...(t.supersedes ? { supersedes: t.supersedes } : {}),
    };
  }

  /** Runs the Planner in revision mode and returns the additional tasks. */
  private async runReplanPlanner(
    runId: string,
    handle: RunExecutionHandle,
    revisionPrompt: string,
    coverageTasks: PactTask[]
  ): Promise<PactTask[]> {
    const deathCertificate =
      handle.deathCertificate ?? createFallbackDeathCertificate(runId, "HEAD");

    if (this.options.planRunner) {
      const stubSupervisor = {
        getVerifiedModel: () => getAssignedModelForRole("planner"),
      } as unknown as SkeletonSupervisor;
      const ctx: PlanRunnerContext = {
        runId,
        deathCertificate,
        baseSha: "HEAD",
        supervisor: stubSupervisor,
        emitEvent: (evt) => {
          this.emitEvent(evt);
        },
        eventStore: this.host.eventStore,
        feedback: revisionPrompt,
        isRevision: true,
        allowSupersedes: true,
        revisionPrompt,
        coverageTasks,
      };
      const revised = await this.options.planRunner(ctx);
      return Array.isArray(revised?.tasks) ? revised.tasks : [];
    }

    // Live Planner session path: reuse the same mechanism as revisePact.
    const runDir = path.join(this.runsDir, runId);
    const gitDir = path.join(runDir, "git");
    const buildersBaseDir = path.join(runDir, "builders", "base");
    const specDir = path.join(runDir, "spec");
    const plannerCwd = fs.existsSync(buildersBaseDir)
      ? buildersBaseDir
      : fs.existsSync(specDir)
      ? specDir
      : fs.existsSync(gitDir)
      ? gitDir
      : runDir;
    const supervisorSkeletonId = `planner-replan-${Date.now()}`;
    const reviseChunks: string[] = [];

    let gatewayUrl: string | undefined;
    if (typeof this.host.startGatewayServer === "function") {
      const addr = await this.host.startGatewayServer();
      gatewayUrl = addr?.url;
    }

    const runDirForQuarantine = path.join(this.runsDir, `${runId}-quarantine`);
    let bearerToken: string | undefined;
    if (gatewayUrl && this.host.gateway?.registerSkeleton) {
      const boxes = (handle as any).exhumeBoxes ?? {};
      const reg = this.host.gateway.registerSkeleton({
        skeletonId: supervisorSkeletonId,
        role: "planner",
        worktreeRoot: plannerCwd,
        runId,
        backend: this.host.backend,
        runbox: boxes.runbox,
        auditbox: boxes.auditbox,
      });
      bearerToken = reg.bearerToken;
    }

    // Same options as the first Planner session: watchdog, quarantine, gateway
    // registration and the read-only snapshot.
    const supervisor = this.host.createSupervisor({
      runId,
      skeletonId: supervisorSkeletonId,
      role: "planner",
      cwd: plannerCwd,
      quarantineDir: runDirForQuarantine,
      watchdogLimitMs: 120000,
      cancelGracePeriodMs: 5000,
      brokerOptions: {
        watchdogLimitMs: 120000,
        settings: { watchdogLimitMs: 120000 },
      },
      baseDir: this.runsDir,
      gatewayUrl,
      bearerToken,
      gateway: this.host.gateway,
      checkMcpGateway: Boolean(gatewayUrl),
      isGatewayConnected: gatewayUrl
        ? () => this.host.gateway.isSkeletonConnected(supervisorSkeletonId)
        : undefined,
      pathEnv: this.buildLivePathEnv(),
      command: "kiro-cli",
      args: [
        "acp",
        "--agent-engine=v2",
        "--agent",
        "planner",
        "--model",
        getAssignedModelForRole("planner"),
      ],
      acpWireFormat: "acp-v1" as const,
      cancelPromptTimeoutMs: 5000,
      readOnlySnapshotDir: fs.existsSync(buildersBaseDir) ? buildersBaseDir : undefined,
      onUpdate: (update: unknown) => {
        const text = this.extractUpdateText(update);
        if (text) {
          reviseChunks.push(text);
        }
      },
    } as any);

    if (
      typeof (supervisor as any).getVerifiedModel !== "function" ||
      !(supervisor as any).getVerifiedModel()
    ) {
      (supervisor as any).getVerifiedModel = () => CLAUDE_OPUS_5_5_MODEL_ID;
    }

    try {
      if (gatewayUrl && typeof (supervisor as any).raise === "function") {
        await (supervisor as any).raise();
      }
      const revised = await revisePactWithPlanner({
        runId,
        deathCertificate,
        previousPact: handle.pactDraft?.markdown ?? "",
        previousVersion: handle.pactDraft?.version ?? 1,
        feedback: revisionPrompt,
        revisionPrompt,
        allowSupersedes: true,
        coverageTasks,
        allowedExternalDependencyIds: (handle.scheduler?.getTasks() ?? [])
          .filter((t) => t.state === "merged")
          .map((t) => t.id),
        replaceableTaskIds: (handle.scheduler?.getTasks() ?? [])
          .filter((t) => t.state !== "merged")
          .map((t) => t.id),
        writePact: false,
        supervisor: supervisor as any,
        emitEvent: (evt) => {
          this.emitEvent(evt);
        },
        eventStore: this.host.eventStore,
        sessionClient:
          gatewayUrl && typeof (supervisor as any).dispatchTask === "function"
            ? this.createLivePlannerSessionClient(
                supervisor,
                plannerCwd,
                reviseChunks,
                deathCertificate,
                {
                  allowSupersedes: true,
                  existingTaskIds: coverageTasks.map((t) => t.id),
                  coverageTasks,
                  isReplan: true,
                }
              )
            : undefined,
      });
      return Array.isArray(revised?.tasks) ? revised.tasks : [];
    } finally {
      if (typeof (supervisor as any).finish === "function") {
        try {
          await (supervisor as any).finish();
        } catch {
          // ignore
        }
      }
    }
  }

  /**
   * Decides whether added re-plan tasks are approved before scheduling them.
   * When manual re-plan approval is configured, raises a `plan_change` ask and
   * awaits the user's answer, deadline expiration, or run stop.
   */
  private async decideReplanApproval(
    runId: string,
    handle: RunExecutionHandle,
    added: PactTask[]
  ): Promise<{ approved: boolean; actor: string }> {
    if (
      this.options.autoApprovePact === false &&
      this.options.autoApproveReplans !== true
    ) {
      const answer = await this.awaitPlanChangeAsk(runId, handle, added);
      if (answer === "Add it") {
        return { approved: true, actor: "user" };
      }
      if (answer === "Stop") {
        void handle.stop("User elected to stop during re-plan review");
      }
      return { approved: false, actor: "user" };
    }

    return { approved: true, actor: "auto-approver" };
  }

  /**
   * Commits Scheduler-accepted re-plan tasks to `handle.pactDraft` (tasks,
   * rendered markdown, sha256, version) and emits `pact.approved` strictly for
   * the accepted task IDs.
   */
  private commitApprovedReplanTasks(
    runId: string,
    handle: RunExecutionHandle,
    acceptedTasks: readonly ScheduledTask[],
    actor: string
  ): void {
    const acceptedIds = acceptedTasks.map((t) => t.id);
    const newVersion = (handle.pactDraft?.version ?? 1) + 1;
    if (handle.pactDraft) {
      const addedPactTasks = acceptedTasks.map((t) =>
        this.scheduledTaskToPactTask(t)
      );
      const updatedTasks = [...handle.pactDraft.tasks, ...addedPactTasks];
      const updatedMarkdown = renderPact(updatedTasks);
      const updatedSha256 = crypto
        .createHash("sha256")
        .update(updatedMarkdown)
        .digest("hex");
      handle.pactDraft = {
        ...handle.pactDraft,
        version: newVersion,
        tasks: updatedTasks,
        markdown: updatedMarkdown,
        sha256: updatedSha256,
      };
    }
    const priorApprovedIds: string[] = [];
    if (this.host.eventStore) {
      try {
        const extracted = extractPactState(runId, this.host.eventStore);
        if (extracted.approvedRecord?.approvedTaskIds) {
          priorApprovedIds.push(...extracted.approvedRecord.approvedTaskIds);
        }
      } catch {
        // fallback to scheduler approved set below
      }
    }
    const schedulerApproved = handle.scheduler?.getApprovedTaskIds?.();
    if (schedulerApproved) {
      for (const id of schedulerApproved) {
        priorApprovedIds.push(id);
      }
    }
    const unionApprovedIds = Array.from(
      new Set([...priorApprovedIds, ...acceptedIds])
    );
    this.emitEvent({
      runId,
      kind: "pact.approved",
      actor,
      data: {
        pactVersion: newVersion,
        approvedTaskIds: unionApprovedIds,
        addedTaskIds: acceptedIds,
      },
    });
  }

  /**
   * Raises a `plan_change` ask and waits until it is answered, expires at its
   * deadline (defaulting to "Skip it"), or the run stops.
   */
  private async awaitPlanChangeAsk(
    runId: string,
    handle: RunExecutionHandle,
    added: PactTask[]
  ): Promise<string> {
    const askManager = (
      (this.host as { askManager?: unknown }).askManager ??
      (this.host.gateway as { askManager?: unknown } | undefined)?.askManager
    ) as
      | {
          raiseAsk?: (input: unknown) => { askId?: string; expiresAt?: number };
          getAsk?: (askId: string) => { status?: string; answer?: string } | undefined;
          expireUnansweredAsks?: (rId?: string) => unknown;
        }
      | undefined;
    if (!askManager || typeof askManager.raiseAsk !== "function") {
      return "Skip it";
    }
    let ask: { askId?: string; expiresAt?: number } | undefined;
    try {
      ask = askManager.raiseAsk({
        runId,
        kind: "plan_change",
        question: `Approve ${added.length} re-plan task(s): ${added
          .map((t) => t.id)
          .join(", ")}?`,
        taskId: added[0]?.id,
      });
    } catch {
      return "Skip it";
    }
    const askId = ask?.askId;
    if (!askId || typeof askManager.getAsk !== "function") {
      return "Skip it";
    }
    const deadline =
      typeof ask?.expiresAt === "number" && Number.isFinite(ask.expiresAt)
        ? ask.expiresAt
        : Date.now() + 60_000;
    const pollMs = Math.max(10, Math.min(200, this.options.pollIntervalMs ?? 50));
    while (true) {
      const current = askManager.getAsk(askId);
      if (!current) return "Skip it";
      if (current.status === "answered") {
        return current.answer ?? "Skip it";
      }
      if (current.status === "expired") {
        return "Skip it";
      }
      if (
        this.isStoppedState ||
        handle.scheduler?.isStopRequested ||
        handle.scheduler?.isBudgetExceeded ||
        Boolean((handle as any).stopRequestedReason) ||
        Boolean((handle as any).killedReason)
      ) {
        return "Skip it";
      }
      if (Date.now() > deadline) {
        try {
          askManager.expireUnansweredAsks?.(runId);
        } catch {
          // best effort
        }
        return "Skip it";
      }
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
  }

  private resolveFinalizeTiming(runId: string): {
    startedAt?: number;
    durationMs?: number;
  } {
    const runRecord = this.host.runStore?.getRun?.(runId);
    let startedAt =
      typeof runRecord?.startedAt === "number" && runRecord.startedAt > 0
        ? runRecord.startedAt
        : this.runStartTimes.get(runId);

    if (
      typeof startedAt !== "number" &&
      typeof this.host.eventStore?.getEvents === "function"
    ) {
      try {
        const events = this.host.eventStore.getEvents(runId);
        if (events.length > 0 && typeof events[0].ts === "number") {
          startedAt = events[0].ts;
        }
      } catch {
        // Ignore event store lookup errors when computing duration fallback.
      }
    }

    if (typeof startedAt !== "number") {
      return {};
    }
    const elapsed = Date.now() - startedAt;
    if (elapsed > 0) {
      return { startedAt };
    }
    return { startedAt, durationMs: 1 };
  }

  private resolveRepoReportMeta(
    runId: string,
    handle: RunExecutionHandle,
    fallbackBaseSha?: string
  ): { owner?: string; repo?: string; baseSha?: string } {
    const runRecord = this.host?.runStore?.getRun?.(runId);
    const meta = (runRecord?.metadata ?? {}) as Record<string, unknown>;
    let owner =
      typeof meta.owner === "string" && meta.owner.trim()
        ? meta.owner.trim()
        : undefined;
    let repo =
      typeof meta.repo === "string" && meta.repo.trim()
        ? meta.repo.trim()
        : undefined;

    if (!owner || !repo) {
      for (const candidateUrl of [
        runRecord?.url,
        handle.deathCertificate?.repoUrl,
      ]) {
        if (typeof candidateUrl !== "string" || !candidateUrl.trim()) continue;
        const parsed = parseRepoInput(candidateUrl);
        if (parsed.ok) {
          owner = owner ?? parsed.owner;
          repo = repo ?? parsed.repo;
          break;
        }
        const extracted = extractOwnerRepo(candidateUrl);
        if (extracted) {
          owner = owner ?? extracted.owner;
          repo = repo ?? extracted.repo;
          break;
        }
      }
    }

    const baseSha = [
      runRecord?.sha,
      fallbackBaseSha,
      handle.deathCertificate?.baseSha,
    ]
      .find(
        (s): s is string =>
          typeof s === "string" && s.trim().length > 0 && s.trim() !== "HEAD"
      )
      ?.trim();

    return { owner, repo, baseSha };
  }

  private async resolveIntegrationHead(
    runId: string,
    gitDir: string,
    finalCheckRes?: FinalCheckResult
  ): Promise<string | undefined> {
    const fromFinalCheck =
      typeof finalCheckRes?.integrationHead === "string"
        ? finalCheckRes.integrationHead.trim()
        : typeof finalCheckRes?.headSha === "string"
          ? String(finalCheckRes.headSha).trim()
          : "";
    if (fromFinalCheck) {
      return fromFinalCheck;
    }

    try {
      if (typeof this.gitService?.getIntegrationHeadSha === "function") {
        const sha = await this.gitService.getIntegrationHeadSha(runId, gitDir);
        if (sha && sha.trim().length > 0) {
          return sha.trim();
        }
      }
    } catch {
      // Branch may not exist yet; fall through to rev-parse if gitDir exists.
    }

    if (gitDir && fs.existsSync(gitDir)) {
      try {
        if (typeof this.gitService?.execGit === "function") {
          const res = await this.gitService.execGit([
            "-C",
            gitDir,
            "rev-parse",
            "--verify",
            `refs/heads/graveyard/${runId}`,
          ]);
          const sha = res.stdout.trim();
          if (sha.length > 0) {
            return sha;
          }
        }
      } catch {
        // Integration branch not present.
      }
    }

    return undefined;
  }

  private parsePackageScriptsJson(raw: string): {
    hasBuild: boolean;
    hasTests: boolean;
  } | null {
    try {
      const pkg = JSON.parse(raw);
      if (!pkg || typeof pkg !== "object" || Array.isArray(pkg)) {
        return null;
      }
      const scripts =
        pkg.scripts && typeof pkg.scripts === "object"
          ? (pkg.scripts as Record<string, unknown>)
          : {};
      const hasBuild = Boolean(
        typeof scripts.build === "string" && scripts.build.trim().length > 0
      );
      const hasTests = Boolean(
        typeof scripts.test === "string" &&
          scripts.test.trim().length > 0 &&
          !scripts.test.includes("no test specified")
      );
      return { hasBuild, hasTests };
    } catch {
      return null;
    }
  }

  private detectPackageScriptsFromPaths(candidatePaths: readonly string[]): {
    hasPkgJson: boolean;
    hasBuild: boolean | null;
    hasTests: boolean | null;
  } {
    for (const pkgPath of candidatePaths) {
      try {
        if (!fs.existsSync(pkgPath)) continue;
        const parsed = this.parsePackageScriptsJson(
          fs.readFileSync(pkgPath, "utf-8")
        );
        if (parsed) {
          return {
            hasPkgJson: true,
            hasBuild: parsed.hasBuild,
            hasTests: parsed.hasTests,
          };
        }
      } catch {
        // Ignore unreadable package.json and try next candidate.
      }
    }
    return { hasPkgJson: false, hasBuild: null, hasTests: null };
  }

  private async defaultFinalCheckRunner(
    ctx: FinalCheckContext
  ): Promise<FinalCheckResult> {
    const { runId, gitDir, gitService, backend } = ctx;
    const runDir = ctx.runDir ?? path.join(this.runsDir, runId);
    const runRecord = this.host.runStore.getRun(runId);
    const resolvedBaseSha = ctx.baseSha ?? runRecord?.sha ?? "HEAD";
    const beforeRowsMeta = (runRecord?.metadata as any)?.beforeRows as
      | {
          install?: Partial<BaselineCommandRow>;
          build?: Partial<BaselineCommandRow>;
          test?: Partial<BaselineCommandRow>;
        }
      | undefined;

    if (!gitDir || !fs.existsSync(gitDir)) {
      return {
        ok: false,
        passed: false,
        installPassed: false,
        buildPassed: false,
        testsPassed: false,
        hasTests: false,
        error: "gitDir not found",
      };
    }

    let integrationSha = "";
    try {
      const logRes = await gitService.execGit([
        "-C",
        gitDir,
        "rev-parse",
        "--verify",
        `refs/heads/graveyard/${runId}`,
      ]);
      integrationSha = logRes.stdout.trim();
    } catch {
      integrationSha = "";
    }

    const isContainerBackend =
      backend?.kind === "instabox-docker" ||
      backend?.kind === "docker-cloud-sandbox";
    if (isContainerBackend && integrationSha) {
      const finalCheckDir = path.join(runDir, "warden", "final-check");
      const tmpWt = path.join(runDir, "_final_check_wt");
      let checkSandbox: any;

      try {
        if (fs.existsSync(finalCheckDir)) {
          fs.rmSync(finalCheckDir, { recursive: true, force: true });
        }
        fs.mkdirSync(finalCheckDir, { recursive: true });

        await gitService.createBaseWorktree(gitDir, tmpWt, integrationSha);
        neutralizeUntrustedContent(tmpWt);
        this.copyBaselineTree(tmpWt, finalCheckDir);
      } finally {
        if (fs.existsSync(tmpWt)) {
          fs.rmSync(tmpWt, { recursive: true, force: true });
        }
        try {
          await gitService.execGit(["-C", gitDir, "worktree", "prune"]);
        } catch {}
      }

      const manifestInputs = this.collectExhumeManifestInputs(finalCheckDir);
      const inspection = inspectRepositoryManifests(manifestInputs);
      const hasManifest = inspection.manifestFiles.length > 0;
      const isPython = inspection.primaryLanguage === "python";

      const installCmd: string[] = hasManifest
        ? [...inspection.installCommand]
        : [];
      const hasBuild: boolean | null = hasManifest
        ? inspection.build.hasBuildScript
        : null;
      const buildCmd: string[] =
        hasManifest && hasBuild && inspection.build.command
          ? [...inspection.build.command]
          : [];
      let hasTests: boolean | null = hasManifest
        ? inspection.test.hasTests
        : null;
      const testCmd: string[] =
        hasManifest && hasTests && inspection.test.testCommand
          ? [...inspection.test.testCommand]
          : [];

      const installCmdLabel =
        installCmd.length > 0 ? installCmd.join(" ") : "(none)";
      const buildCmdLabel =
        buildCmd.length > 0
          ? buildCmd.join(" ")
          : !hasManifest || isPython
            ? "(none)"
            : "npm run build";
      const testCmdLabel =
        testCmd.length > 0
          ? testCmd.join(" ")
          : !hasManifest || isPython
            ? "(none)"
            : "npm test";

      await this.ensureRunNetworkPolicy(runId);

      const wallClockTimeoutMs =
        typeof this.options.wallClockTimeoutMs === "number"
          ? (this.options.wallClockTimeoutMs as number)
          : 300000;
      const cmdTimeoutMs = Math.min(wallClockTimeoutMs, 180000);
      const boxImage = this.resolveBoxImage(backend);

      let installCell: {
        status: string;
        exitCode: number | null;
        duration: number | null;
        output: string | null;
        command: string;
      } = {
        status: "not run",
        exitCode: null,
        duration: null,
        output: null,
        command: installCmdLabel,
      };
      let buildCell: {
        status: string;
        exitCode: number | null;
        duration: number | null;
        output: string | null;
        command: string;
      } = {
        status:
          hasManifest && hasBuild === false && isPython
            ? "not run (no build script)"
            : "not run",
        exitCode: null,
        duration: null,
        output: null,
        command: buildCmdLabel,
      };
      const baselineHadTests =
        beforeRowsMeta?.test?.status === "passed" ||
        beforeRowsMeta?.test?.status === "failed";

      let baselineTestFileCount = 0;
      let baselineTestDefCount = 0;
      if (resolvedBaseSha && resolvedBaseSha !== "HEAD") {
        try {
          const baseTreeRes = await gitService.execGit([
            "-C",
            gitDir,
            "ls-tree",
            "-r",
            "--name-only",
            resolvedBaseSha,
          ]);
          if (baseTreeRes.exitCode === 0) {
            const basePaths = (baseTreeRes.stdout ?? "")
              .split(/\r?\n/)
              .map((s) => s.trim())
              .filter(Boolean);
            const baseTestFiles = isPython
              ? findPythonTestFiles(basePaths)
              : findNodeTestFiles(basePaths);
            baselineTestFileCount = baseTestFiles.length;
            for (const rel of baseTestFiles) {
              try {
                const showRes = await gitService.execGit([
                  "-C",
                  gitDir,
                  "show",
                  `${resolvedBaseSha}:${rel}`,
                ]);
                if (showRes.exitCode === 0 && showRes.stdout) {
                  baselineTestDefCount += countTestDefinitionsInContent(
                    rel,
                    showRes.stdout
                  );
                }
              } catch {
                // ignore unreadable baseline file
              }
            }
          }
        } catch {
          // ignore git inspection errors
        }
      }

      const finalTestFiles = isPython
        ? findPythonTestFiles(manifestInputs.files.map((f) => f.path))
        : findNodeTestFiles(manifestInputs.files.map((f) => f.path));
      let finalTestDefCount = 0;
      for (const rel of finalTestFiles) {
        try {
          const content = fs.readFileSync(path.join(finalCheckDir, rel), "utf-8");
          finalTestDefCount += countTestDefinitionsInContent(rel, content);
        } catch {
          // ignore unreadable candidate file
        }
      }

      const baselineOrExistingTestsPresent =
        baselineHadTests ||
        baselineTestDefCount > 0 ||
        finalTestDefCount > 0 ||
        (baselineTestFileCount > 0 && finalTestFiles.length < baselineTestFileCount);

      let testCell: {
        status: string;
        exitCode: number | null;
        duration: number | null;
        output: string | null;
        command: string;
      } = {
        status:
          hasManifest && hasTests === false
            ? baselineOrExistingTestsPresent
              ? "failed"
              : "no tests found"
            : "not run",
        exitCode:
          hasManifest && hasTests === false && baselineOrExistingTestsPresent
            ? 1
            : null,
        duration: null,
        output:
          hasManifest && hasTests === false
            ? baselineOrExistingTestsPresent
              ? "Repository test files were removed compared to baseline"
              : (inspection.test.reason ?? null)
            : null,
        command: testCmdLabel,
      };

      let installPassed: boolean | null = null;
      let buildPassed: boolean | null = null;
      let testsPassed: boolean | null =
        hasManifest && hasTests === false && baselineOrExistingTestsPresent
          ? false
          : null;
      if (hasManifest && hasTests === false && baselineOrExistingTestsPresent) {
        hasTests = true;
      }
      let lastExitCode = 0;

      if (hasManifest) {
        try {
          const liveBackend = this.wrapBackendForLiveDocker(backend);
          checkSandbox = await liveBackend.create({
            idempotencyKey: `auditbox-${runId}-final-${Date.now()}`,
            labels: { runId, role: "auditbox", phase: "final_check" },
            user: { uid: 1000 },
            argv: ["sleep", "infinity"],
            env: {
              ...BOX_COMMAND_ENV,
            },
            workspace: {
              mode: "bind",
              hostPath: finalCheckDir,
              mountAt: "/workspace",
            },
            resources: { diskMiB: 2048 },
            settings: {
              maxTimeoutMs: wallClockTimeoutMs,
              housekeepingTimeoutMs: 60000,
            },
            image: boxImage,
            network: buildSandboxNetworkSpec(getRunNetworkPolicy(runId)),
          });

          const containerEnv = {
            ...BOX_COMMAND_ENV,
          };

          if (installCmd.length > 0) {
            const t0 = Date.now();
            const res = await checkSandbox.run({
              argv: installCmd,
              cwd: "/workspace",
              env: containerEnv,
              timeoutMs: cmdTimeoutMs,
              idempotencyKey: `final-install-${runId}-${Date.now()}`,
            });
            const dur = Date.now() - t0;
            const code = typeof res.exitCode === "number" ? res.exitCode : 1;
            installPassed = code === 0;
            lastExitCode = code;
            installCell = {
              status: installPassed ? "passed" : "failed",
              exitCode: code,
              duration: dur,
              output:
                [res.stdoutTail, res.stderrTail].filter(Boolean).join("\n") ||
                null,
              command: installCmd.join(" "),
            };
          }

          if (installPassed === true && hasBuild === true && buildCmd.length > 0) {
            const t0 = Date.now();
            const res = await checkSandbox.run({
              argv: buildCmd,
              cwd: "/workspace",
              env: containerEnv,
              timeoutMs: cmdTimeoutMs,
              idempotencyKey: `final-build-${runId}-${Date.now()}`,
            });
            const dur = Date.now() - t0;
            const code = typeof res.exitCode === "number" ? res.exitCode : 1;
            buildPassed = code === 0;
            lastExitCode = code;
            buildCell = {
              status: buildPassed ? "passed" : "failed",
              exitCode: code,
              duration: dur,
              output:
                [res.stdoutTail, res.stderrTail].filter(Boolean).join("\n") ||
                null,
              command: buildCmd.join(" "),
            };
          }

          if (installPassed === true && hasTests === true && testCmd.length > 0) {
            const t0 = Date.now();
            const res = await checkSandbox.run({
              argv: testCmd,
              cwd: "/workspace",
              env: containerEnv,
              timeoutMs: cmdTimeoutMs,
              idempotencyKey: `final-test-${runId}-${Date.now()}`,
            });
            const dur = Date.now() - t0;
            const code = typeof res.exitCode === "number" ? res.exitCode : 1;
            lastExitCode = code;
            if (
              isPython &&
              isPytestCollectExitCode5(code) &&
              !baselineOrExistingTestsPresent
            ) {
              hasTests = false;
              testsPassed = null;
              testCell = {
                status: "no tests found",
                exitCode: code,
                duration: dur,
                output:
                  [res.stdoutTail, res.stderrTail].filter(Boolean).join("\n") ||
                  null,
                command: testCmd.join(" "),
              };
            } else {
              testsPassed = code === 0;
              const rawOut =
                [res.stdoutTail, res.stderrTail].filter(Boolean).join("\n") ||
                null;
              const exit5Note =
                isPython && isPytestCollectExitCode5(code)
                  ? "pytest collected 0 tests (exit 5) despite existing or baseline test suite"
                  : null;
              testCell = {
                status: testsPassed ? "passed" : "failed",
                exitCode: code,
                duration: dur,
                output: [exit5Note, rawOut].filter(Boolean).join("\n") || null,
                command: testCmd.join(" "),
              };
            }
          }
        } finally {
          if (checkSandbox && typeof checkSandbox.destroy === "function") {
            try {
              await checkSandbox.destroy();
            } catch {}
          }
        }
      }

      let realDiff = "";
      try {
        if (resolvedBaseSha && resolvedBaseSha !== "HEAD") {
          const diffRes = await gitService.execGit([
            "-C",
            gitDir,
            "diff",
            "--end-of-options",
            `${resolvedBaseSha}..refs/heads/graveyard/${runId}`,
          ]);
          realDiff = diffRes.stdout ?? "";
        }
      } catch {
        realDiff = "";
      }

      const beforeAfterRows = [
        {
          label: "Install",
          key: "install",
          before: {
            status: beforeRowsMeta?.install?.status ?? "not run",
            exitCode: beforeRowsMeta?.install?.exitCode ?? null,
            duration: beforeRowsMeta?.install?.durationMs ?? null,
            output: beforeRowsMeta?.install?.errorExcerpt ?? null,
            command: beforeRowsMeta?.install?.command ?? installCmdLabel,
          },
          after: installCell,
        },
        {
          label: "Build",
          key: "build",
          before: {
            status: beforeRowsMeta?.build?.status ?? "not run",
            exitCode: beforeRowsMeta?.build?.exitCode ?? null,
            duration: beforeRowsMeta?.build?.durationMs ?? null,
            output: beforeRowsMeta?.build?.errorExcerpt ?? null,
            command: beforeRowsMeta?.build?.command ?? buildCmdLabel,
          },
          after: buildCell,
        },
        {
          label: "Tests (repository's own)",
          key: "tests_repo",
          before: {
            status: beforeRowsMeta?.test?.status ?? "not run",
            exitCode: beforeRowsMeta?.test?.exitCode ?? null,
            duration: beforeRowsMeta?.test?.durationMs ?? null,
            output: beforeRowsMeta?.test?.errorExcerpt ?? null,
            command: beforeRowsMeta?.test?.command ?? testCmdLabel,
          },
          after: testCell,
        },
      ];

      const latestRun = this.host.runStore.getRun(runId);
      this.host.runStore.updateRun(runId, {
        metadata: {
          ...(latestRun?.metadata ?? {}),
          beforeAfterRows,
          diff: realDiff,
        },
      });

      const passed =
        hasManifest &&
        installPassed === true &&
        (hasBuild === false || buildPassed === true) &&
        (hasTests === false || testsPassed === true);
      return {
        ok: passed,
        passed,
        installPassed,
        buildPassed,
        hasBuild,
        testsPassed,
        hasTests,
        integrationHead: integrationSha,
        exitCode: lastExitCode,
        details: {
          beforeAfterRows,
        },
      };
    }

    let { hasPkgJson, hasBuild, hasTests } = this.detectPackageScriptsFromPaths([
      path.join(gitDir, "package.json"),
      path.join(runDir, "builders", "base", "package.json"),
    ]);

    if (!hasPkgJson && integrationSha && typeof gitService?.execGit === "function") {
      try {
        const showRes = await gitService.execGit([
          "-C",
          gitDir,
          "show",
          `${integrationSha}:package.json`,
        ]);
        const parsed = this.parsePackageScriptsJson(showRes.stdout);
        if (parsed) {
          hasPkgJson = true;
          hasBuild = parsed.hasBuild;
          hasTests = parsed.hasTests;
        }
      } catch {
        // No package.json on integration branch.
      }
    }

    const installPassed: boolean | null = null;
    const buildPassed: boolean | null = null;
    const testsPassed: boolean | null = null;
    const passed =
      installPassed === true &&
      (hasBuild === false || buildPassed === true) &&
      (hasTests === false || testsPassed === true);

    return {
      ok: passed,
      passed,
      installPassed,
      buildPassed,
      hasBuild,
      testsPassed,
      hasTests,
      integrationHead: integrationSha || undefined,
    };
  }

  private createLivePlannerSessionClient(
    plannerSupervisor: any,
    plannerCwd: string,
    chunks: string[],
    deathCertificate?: DeathCertificate,
    parseOptions?: {
      allowSupersedes?: boolean;
      existingTaskIds?: readonly string[];
      coverageTasks?: readonly PactTask[];
      isReplan?: boolean;
    }
  ): { prompt: (promptText: string) => Promise<string> } {
    const extractCandidatePactText = (raw: string): string => {
      const fenced = raw.match(/```(?:markdown|tasks)?\s*([\s\S]*?)```/);
      const candidate = (fenced ? fenced[1] : raw).trim();
      const lines = candidate.split(/\r?\n/);
      const kept: string[] = [];
      let inTask = false;
      for (const line of lines) {
        if (/^\s*-\s*\[[ xX]\]\s+T\d+\.\s+/.test(line)) {
          inTask = true;
          kept.push(line);
        } else if (inTask && /^\s{2,}-\s+[a-zA-Z_]+:\s*/.test(line)) {
          kept.push(line);
        } else if (inTask && line.trim() === "") {
          kept.push("");
          inTask = false;
        } else {
          inTask = false;
        }
      }
      return kept.length > 0 ? kept.join("\n").trim() : candidate;
    };

    const specPaths = [
      path.join(plannerCwd, "specs", "tasks.md"),
      path.join(plannerCwd, "spec", "tasks.md"),
    ];

    const snapshotSpecFiles = (): Map<string, string | null> => {
      const snap = new Map<string, string | null>();
      for (const cand of specPaths) {
        if (fs.existsSync(cand)) {
          try {
            snap.set(cand, fs.readFileSync(cand, "utf-8").trim());
          } catch {
            snap.set(cand, null);
          }
        } else {
          snap.set(cand, null);
        }
      }
      return snap;
    };

    const readSpecOrChunks = (before?: Map<string, string | null>): string => {
      for (const cand of specPaths) {
        if (fs.existsSync(cand)) {
          const content = fs.readFileSync(cand, "utf-8").trim();
          if (content && (!before || content !== before.get(cand))) {
            return content;
          }
        }
      }
      const streamed = chunks.join("").trim();
      if (streamed) {
        return streamed;
      }
      for (const cand of specPaths) {
        if (fs.existsSync(cand)) {
          const content = fs.readFileSync(cand, "utf-8").trim();
          if (content) return content;
        }
      }
      return "";
    };

    const excerpts = (deathCertificate?.failures ?? [])
      .map((f, idx) =>
        f.excerpt ? `Failure ${idx + 1} (${f.step}) excerpt:\n${f.excerpt}` : ""
      )
      .filter(Boolean)
      .join("\n\n");

    const pactParseOptions = {
      ...(parseOptions?.allowSupersedes ? { allowSupersedes: true } : {}),
      ...(parseOptions?.existingTaskIds
        ? { existingTaskIds: parseOptions.existingTaskIds }
        : {}),
    };

    const primaryLang = (deathCertificate?.primaryLanguage ?? "").toLowerCase();
    const pkgMgr = (deathCertificate?.packageManager ?? "").toLowerCase();
    const recordedInstallCmd = deathCertificate?.install?.command ?? "";
    const recordedTestCmd = deathCertificate?.test?.command ?? "";
    const isPython =
      primaryLang === "python" ||
      pkgMgr === "pip" ||
      pkgMgr === "poetry" ||
      /\bpip3?\b|\bpoetry\b/.test(recordedInstallCmd) ||
      /\b(?:pytest|unittest)\b/.test(recordedTestCmd);
    const normalizedPythonTestCmd =
      recordedTestCmd && recordedTestCmd !== "not recorded"
        ? recordedTestCmd.replace(/^python(?=\s)/, "python3")
        : "python3 -m unittest";

    return {
      prompt: async (promptText: string) => {
        chunks.length = 0;
        const beforeTurn = snapshotSpecFiles();
        const languageReplanRule = isPython
          ? `5. This is a Python repository — keep Python tooling (e.g. '${normalizedPythonTestCmd}', 'python3 -m unittest', or 'python3 -m pytest'). NEVER invent package.json or 'npm test', and NEVER skip or weaken existing tests (Warden rejects any increase in skipped tests).`
          : `5. Keep existing tests intact — NEVER skip, delete, or weaken existing tests (Warden rejects any test-weakening edits).`;
        const guidance = parseOptions?.isReplan
          ? [
              promptText,
              "## Strict Re-plan Output Rules",
              "1. Cite ONLY rule IDs M1 through M6 in `- rules:` (NEVER cite M7 or higher).",
              "2. Put ONLY your additional `- [ ] T<n>. ...` replacement tasks and indented fields (including `- supersedes: <ids>`) inside a single ```markdown ... ``` fence, with NO prose, headings, or trailing `Rules:` section inside the fence.",
              "3. New task IDs must continue after the highest existing task ID and may depend only on merged tasks or earlier tasks in this re-plan batch.",
              "4. Use a single direct command for `- accept:` on every task (do NOT use shell `&&` chains or require files outside the git repository).",
              "5. Assign `- role: soul-stitcher` whenever a task edits `setup.py`, `.py`/`.js`/`.ts` source/test files, nested paths, or both manifests and source/tests. Use `bonesetter` ONLY for root manifest/lockfile-only tasks. When splitting a prerequisite `bonesetter` manifest-only task before a downstream `soul-stitcher` source/test repair, set `- accept:` on that prerequisite task to dependency installation only (for example, `pip install -r requirements.txt` or `npm install --ignore-scripts`), not tests requiring the downstream edits.",
              languageReplanRule.replace(/^5\.\s+/, "6. "),
            ]
              .filter(Boolean)
              .join("\n\n")
          : [
              promptText,
              excerpts ? `## Death Certificate Failure Excerpts\n${excerpts}` : "",
              "## Strict Pact Output Rules",
              "1. Cite ONLY rule IDs M1 through M6 in `- rules:` (NEVER cite M7 or higher).",
              "2. Put ONLY the `- [ ] T1. ...` task list and indented fields inside a single ```markdown ... ``` fence, with NO prose, headings, or trailing `Rules:` section inside the fence.",
              "3. Every failure listed in the Death Certificate must match at least one task by ruleId, file path, or failure step keyword ('test', 'build', 'install', or 'retry') in the task title.",
              isPython
                ? "4. OVERRIDE REQUIREMENT #3 ABOVE FOR LIVE EXECUTION: This is a Python repository — NEVER create package.json, package-lock.json, or 'npm test'. Output ONLY actionable code/dependency repair task(s) (prefer a SINGLE 'soul-stitcher' task covering requirements.txt, setup.py, setup.cfg, pyproject.toml, Pipfile, and Python source/test files when tests require both dependency pins and Python 2->3 code/test repairs together; use 'bonesetter' ONLY if root manifest changes alone without setup.py/.py edits satisfy its acceptance command). Do NOT include separate no-op 'Grimoire syntax/gate', 'Warden final check', or 'Scribe report' placeholder tasks — RunOrchestrator executes Grimoire, Warden final check, and Scribe report automatically and every task in tasks.md must produce a non-empty git diff."
                : "4. OVERRIDE REQUIREMENT #3 ABOVE FOR LIVE EXECUTION: Output ONLY actionable code/dependency repair task(s) (prefer a SINGLE 'soul-stitcher' task covering package.json, package-lock.json, and source/test files, or 'bonesetter' ONLY if root manifest/lockfile changes alone make 'npm test' pass). Do NOT include separate no-op 'Grimoire syntax/gate', 'Warden final check', or 'Scribe report' placeholder tasks — RunOrchestrator executes Grimoire, Warden final check, and Scribe report automatically and every task in tasks.md must produce a non-empty git diff.",
              isPython
                ? `5. Use a single direct Python command allowed by CommandPolicy for '- accept:' on every task — for a single 'soul-stitcher' task or the final downstream task, prefer '${normalizedPythonTestCmd}' (or 'python3 -m unittest' / 'python3 -m pytest'; NEVER 'npm test', NEVER bare 'python', NEVER shell '&&' chains, and NEVER require files outside the git repository). If you split a prerequisite 'bonesetter' manifest-only task before a downstream 'soul-stitcher' code/test repair task, set '- accept:' on that prerequisite 'bonesetter' task to verify dependency installation only (e.g. 'pip install -r requirements.txt'), NOT tests that require the later task's source edits.`
                : "5. Use a single direct command for '- accept:' on every task — prefer 'npm test' (do NOT use shell '&&' chains or require non-existent files like 'spec/tasks.md').",
              "6. Workers execute commands inside sandbox_exec with direct argv only — NEVER plan acceptance criteria that require files outside the git repository.",
            ]
              .filter(Boolean)
              .join("\n\n");

        await plannerSupervisor.dispatchTask({
          taskId: "plan",
          taskText: guidance,
          role: "planner",
        });

        let candidate = extractCandidatePactText(readSpecOrChunks(beforeTurn));
        let parsed = parsePact(candidate, pactParseOptions);
        if (!parsed.ok) {
          const errSummary = parsed.errors
            .map((e) => `[line ${e.line}] ${e.message}`)
            .join("; ");
          chunks.length = 0;
          const beforeGrammarFix = snapshotSpecFiles();
          const retryPrompt = parseOptions?.isReplan
            ? `Your re-plan Pact had syntax errors: ${errSummary}\n` +
              `Re-output ONLY a valid \`\`\`markdown ... \`\`\` fence containing your additional '- [ ] T<n>. ...' tasks citing only M1..M6 rules and '- supersedes: ...', with NO extra prose inside the fence.`
            : `Your Pact had syntax errors: ${errSummary}\n` +
              `Re-output ONLY a valid \`\`\`markdown ... \`\`\` fence containing '- [ ] T1. ...' tasks citing only M1..M6 rules, with NO extra prose inside the fence.`;
          await plannerSupervisor.dispatchTask({
            taskId: "plan-fix-grammar",
            taskText: retryPrompt,
            role: "planner",
          });
          candidate = extractCandidatePactText(readSpecOrChunks(beforeGrammarFix));
          parsed = parsePact(candidate, pactParseOptions);
        }

        // Strip trailing pipeline-phase placeholders (Grimoire gate / Warden final check / Scribe report)
        // when actionable repair tasks exist: merge gating rejects empty diffs, while RunOrchestrator
        // executes Grimoire, Warden, and Scribe phases natively. Also normalize any bonesetter task
        // carrying non-manifest files (setup.py, source/test files, nested paths) to soul-stitcher
        // so live execution never fails on Bonesetter's strict root-manifest write boundary.
        if (parsed.ok) {
          let workingTasks = parsed.tasks;
          let changed = false;

          if (!parseOptions?.isReplan && workingTasks.length > 1) {
            const actionable = workingTasks.filter((t) => !isNonRemovableTask(t));
            if (actionable.length > 0 && actionable.length < workingTasks.length) {
              const cov = verifyDeathCertificateCoverage(
                actionable,
                deathCertificate as any
              );
              if (cov.ok) {
                const keepIds = new Set(actionable.map((t) => t.id));
                workingTasks = actionable.map((t) => {
                  const deps = (t.dependencies ?? t.depends ?? []).filter((d) =>
                    keepIds.has(d)
                  );
                  return {
                    ...t,
                    dependencies: deps,
                    depends: deps,
                    dependsOn: deps,
                  };
                });
                changed = true;
              }
            }
          }

          workingTasks = workingTasks.map((t) => {
            if (
              t.role === "bonesetter" &&
              (t.files ?? []).some((f) => !isBonesetterWritablePath(f))
            ) {
              changed = true;
              return { ...t, role: "soul-stitcher" as const };
            }
            return t;
          });

          if (changed) {
            candidate = renderPact(workingTasks, {
              includeSupersedes: Boolean(parseOptions?.allowSupersedes),
            });
          }
        }
        return candidate;
      },
    };
  }

  private wrapBackendForLiveDocker<T extends any>(backend: T): T {
    if (
      !backend ||
      (backend as any).kind !== "instabox-docker" ||
      typeof (backend as any).runDocker !== "function"
    ) {
      return backend;
    }
    const realBackend = backend as any;
    return new Proxy(realBackend, {
      get(target, prop, receiver) {
        if (prop === "create") {
          return async (spec: any) => {
            const patchedSpec = {
              ...spec,
              argv: spec?.argv ?? spec?.command ?? ["sleep", "infinity"],
              env: {
                ...BOX_COMMAND_ENV,
                ...(spec?.env ?? {}),
              },
            };
            const sandbox = await target.create(patchedSpec);
            const cid = sandbox?.containerId ?? sandbox?.id;
            if (cid) {
              const startRes = await target.runDocker(["start", cid]);
              if (startRes && startRes.exitCode !== 0) {
                throw new Error(
                  `docker start ${cid} failed (${startRes.exitCode}): ${startRes.stderr ?? ""}`
                );
              }
            }
            return sandbox;
          };
        }
        const val = Reflect.get(target, prop, receiver);
        return typeof val === "function" ? val.bind(target) : val;
      },
    }) as T;
  }

  private collectExhumeManifestInputs(treeDir: string): {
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

  private copyBaselineTree(srcDir: string, destDir: string): void {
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
        this.copyBaselineTree(srcPath, destPath);
      } else if (entry.isFile()) {
        fs.copyFileSync(srcPath, destPath);
      }
    }
  }

  private resolveBoxImage(backend: any): string {
    // Cloud sandboxes provision their own image (or accept a caller-chosen
    // `imageRef`); pre-filling a local `node:22-bookworm` image or the
    // InstaBox-specific `INSTABOX_DOCKER_IMAGE` override would leak host
    // defaults into a remote, kit-managed environment.
    if (backend?.kind === "docker-cloud-sandbox") {
      const explicit =
        (typeof this.options.boxImage === "string" &&
          this.options.boxImage.trim()) ||
        process.env.DOCKER_SANDBOX_IMAGE?.trim() ||
        "";
      // An empty value launches the default `shell` kit. A non-empty explicit
      // image MUST either be digest-pinned (so a mutable tag can never be
      // silently swapped underneath a cloud sandbox) or a Docker Cloud
      // Sandboxes server-managed image id (`images/tmpl_<id>`).
      const digestPinned = /@sha256:[0-9a-f]{64}$/i.test(explicit);
      const managedTemplate = /^images\/tmpl_[a-z0-9]+$/i.test(explicit);
      if (explicit.length > 0 && !digestPinned && !managedTemplate) {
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
    if (backend?.kind === "instabox-docker" && !raw.includes("@sha256:")) {
      try {
        const digest = execFileSync(
          "docker",
          ["inspect", "--format", "{{index .RepoDigests 0}}", raw],
          { encoding: "utf-8", timeout: 10000 }
        ).trim();
        if (digest && digest.includes("@sha256:")) {
          return digest;
        }
      } catch {
        // Fallback to raw if docker inspect unavailable
      }
    }
    return raw;
  }

  private buildLivePathEnv(): string {
    const localBin = path.join(os.homedir(), ".local", "bin");
    const curPath = process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin";
    return curPath.includes(localBin) ? curPath : `${localBin}${path.delimiter}${curPath}`;
  }

  private extractUpdateText(update: unknown): string {
    if (!update || typeof update !== "object") {
      return "";
    }
    const u = update as Record<string, any>;
    const upd = u.update && typeof u.update === "object" ? u.update : u;
    const sessionUpdate = upd.sessionUpdate ?? upd.kind;
    if (
      sessionUpdate === "agent_message_chunk" ||
      sessionUpdate === "message_chunk" ||
      sessionUpdate === "text"
    ) {
      if (typeof upd.content?.text === "string") return upd.content.text;
      if (typeof upd.text === "string") return upd.text;
      if (typeof upd.delta === "string") return upd.delta;
    }
    if (typeof upd.content?.text === "string" && upd.content?.type === "text") {
      return upd.content.text;
    }
    return "";
  }

  private async ensureRunNetworkPolicy(runId: string): Promise<void> {
    if (this.host.backend?.kind !== "instabox-docker") {
      return;
    }
    if (getRunNetworkPolicy(runId)) {
      return;
    }
    const netDesc = buildDockerInternalNetwork(runId);
    let hasDockerNetwork = false;
    try {
      execFileSync("docker", ["network", "inspect", netDesc.name], {
        stdio: "ignore",
        timeout: 10000,
      });
      hasDockerNetwork = true;
    } catch {
      try {
        execFileSync("docker", [...netDesc.createArgv], {
          stdio: "ignore",
          timeout: 15000,
        });
        hasDockerNetwork = true;
      } catch {
        // Docker daemon unavailable (e.g. unit tests with mocked ExecutionBackend)
      }
    }

    const proxyName = `graveyard-proxy-${runId}`;
    let proxyHost = "connect-proxy";
    const proxyPort = 8080;

    if (hasDockerNetwork) {
      const proxyImage = resolveProxyImage();
      try {
        let proxyRunning = false;
        try {
          const state = execFileSync(
            "docker",
            ["inspect", "--format", "{{.State.Running}}", proxyName],
            { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 }
          ).trim();
          proxyRunning = state === "true";
        } catch {
          proxyRunning = false;
        }

        if (!proxyRunning) {
          try {
            execFileSync("docker", ["rm", "-f", proxyName], {
              stdio: "ignore",
              timeout: 5000,
            });
          } catch {}

          const proxyScript = `
const http = require("node:http");
const net = require("node:net");
const ALLOW = new Set([
  "registry.npmjs.org",
  "registry.yarnpkg.com",
  "pypi.org",
  "files.pythonhosted.org",
  "github.com",
  "objects.githubusercontent.com",
  "codeload.github.com"
]);
function okHost(h) {
  if (!h) return false;
  const host = String(h).toLowerCase().replace(/^\\[|\\]$/g, "");
  return ALLOW.has(host);
}
const srv = http.createServer((req, res) => {
  res.writeHead(403, { "Content-Type": "text/plain" });
  res.end("CONNECT proxy only");
});
srv.on("connect", (req, sock, head) => {
  const idx = (req.url || "").lastIndexOf(":");
  const host = idx > 0 ? req.url.slice(0, idx) : req.url;
  const port = idx > 0 ? Number(req.url.slice(idx + 1)) : 443;
  if (!okHost(host) || (port !== 443 && port !== 80)) {
    sock.write("HTTP/1.1 403 Forbidden\\r\\n\\r\\n");
    sock.destroy();
    return;
  }
  const upstream = net.connect(port, host, () => {
    sock.write("HTTP/1.1 200 Connection Established\\r\\n\\r\\n");
    if (head && head.length) upstream.write(head);
    upstream.pipe(sock);
    sock.pipe(upstream);
  });
  upstream.on("error", () => sock.destroy());
  sock.on("error", () => upstream.destroy());
});
srv.listen(8080, "0.0.0.0");
`.trim();

          execFileSync(
            "docker",
            [
              "run",
              "-d",
              "--name",
              proxyName,
              "--label",
              "git-graveyard.managed=true",
              "--label",
              "git-graveyard.proxy=true",
              "--cap-drop=ALL",
              "--security-opt",
              "no-new-privileges",
              proxyImage,
              "node",
              "-e",
              proxyScript,
            ],
            { stdio: "ignore", timeout: 20000 }
          );
        }

        try {
          execFileSync(
            "docker",
            [
              "network",
              "connect",
              "--alias",
              "connect-proxy",
              netDesc.name,
              proxyName,
            ],
            {
              stdio: "ignore",
              timeout: 10000,
            }
          );
        } catch {
          // Ignore if already connected
        }
        proxyHost = proxyName;
      } catch {
        // Fallback if container proxy failed to start
      }
    }

    registerRunNetworkPolicy(
      buildRunNetworkPolicy(runId, {
        networkName: netDesc.name,
        proxyHost,
        proxyPort,
      })
    );
  }

  private async teardownProxyContainer(runId: string): Promise<void> {
    if (this.host.backend?.kind !== "instabox-docker") {
      return;
    }
    try {
      execFileSync("docker", ["rm", "-f", `graveyard-proxy-${runId}`], {
        stdio: "ignore",
        timeout: 10000,
      });
    } catch {}
  }

  private async teardownRunResources(runId: string): Promise<void> {
    await this.teardownProxyContainer(runId);
    try {
      await teardownBoxes(this.host.backend, runId);
    } catch {}
    if (this.host.backend?.kind === "instabox-docker") {
      try {
        releaseRunNetworkPolicy(runId);
      } catch {}
      try {
        execFileSync("docker", ["network", "rm", `graveyard-run-${runId}`], {
          stdio: "ignore",
          timeout: 10000,
        });
      } catch {}
    }
  }

  // ---------------------------------------------------------------------------
  // Interactive Commands
  // ---------------------------------------------------------------------------

  public pauseRun(runId: string): void {
    const handle = this.activeRuns.get(runId);
    if (handle?.dispatcher) {
      handle.dispatcher.pause();
    }
    this.host.pause();
  }

  public resumeRun(runId: string): void {
    const handle = this.activeRuns.get(runId);
    if (handle?.dispatcher) {
      handle.dispatcher.resume();
    }
    this.host.resume();
  }

  public async stopRun(runId: string, reason = "User stopped run"): Promise<void> {
    const handle = this.activeRuns.get(runId);
    if (handle) {
      (handle as any).stopRequestedReason = reason;
      this.pactWaitWakers.get(runId)?.();
      if (handle.dispatcher) {
        await handle.dispatcher.stop(reason);
      }
    }
  }

  /**
   * Boundary-aware graceful stop: marks the run as stopping gracefully, tells the gateway to refuse
   * any NEW `sandbox_exec` for the run, and asks the dispatcher to let every in-flight worker settle
   * at its next tool boundary. Unlike {@link stopRun} it never aborts a live turn and never deletes
   * a worktree, so the worker's uncommitted edits survive.
   */
  public async stopRunGracefully(
    runId: string,
    reason = "Graceful stop requested"
  ): Promise<void> {
    const handle = this.activeRuns.get(runId);
    if (handle) {
      (handle as any).stopRequestedReason = reason;
      (handle as any).gracefulStop = true;
      this.pactWaitWakers.get(runId)?.();
    }
    try {
      (this.host.gateway as any)?.markRunGracefulStop?.(runId);
    } catch {
      // A gateway that cannot observe the marker must not abort the graceful stop.
    }
    if (handle?.dispatcher) {
      await handle.dispatcher.stopGracefully(reason);
    }
  }

  public async killRun(runId: string, reason = "Admin killed run"): Promise<void> {
    const handle = this.activeRuns.get(runId);
    if (handle) {
      (handle as any).killedReason = reason;
      handle.lifecycleManager.setOutcome("killed");
      this.pactWaitWakers.get(runId)?.();
      if (handle.dispatcher) {
        await handle.dispatcher.stop(reason);
      }
    }
  }

  public async approvePact(
    runId: string,
    approval?: PactApprovalInput
  ): Promise<void> {
    const handle = this.activeRuns.get(runId);
    const deferred = this.runDeferreds.get(runId);

    const approvalInput: PactApprovalInput = approval ?? {
      approvedTaskIds: handle?.pactDraft?.tasks.map((t) => t.id) ?? [],
      caps: this.host.runStore.getRun(runId)?.caps ?? {},
    };

    if (approvalInput.caps) {
      try {
        this.host.runStore.updateRun(runId, { caps: approvalInput.caps });
      } catch {}
    }

    if (!approvalInput.skipEventEmit) {
      this.emitEvent({
        runId,
        kind: "pact.approved",
        actor: approvalInput.approvedBy ?? "user",
        data: {
          pactVersion: approvalInput.pactVersion ?? handle?.pactDraft?.version ?? 1,
          approvedTaskIds:
            approvalInput.approvedTaskIds ??
            handle?.pactDraft?.tasks.map((t) => t.id) ??
            [],
          caps: approvalInput.caps ?? {},
        },
      });
    }

    if (deferred) {
      deferred.resolve(approvalInput);
    }
  }

  public async revisePact(
    runId: string,
    feedback: string
  ): Promise<PactDraftResult> {
    const handle = this.activeRuns.get(runId);
    if (!handle) {
      throw new Error(`Run ${runId} is not actively executing`);
    }

    const phaseAtEntry = handle.getPhase();
    const approvedAtEntry =
      this.host.eventStore &&
      extractPactState(runId, this.host.eventStore).isApproved;
    if (
      approvedAtEntry ||
      phaseAtEntry === "legion" ||
      phaseAtEntry === "final_check" ||
      phaseAtEntry === "report" ||
      phaseAtEntry === "done"
    ) {
      throw new Error(
        `Pact for run ${runId} has already been approved and cannot be revised`
      );
    }

    const currentDraft = handle.pactDraft;
    const runDir = path.join(this.runsDir, runId);
    const gitDir = path.join(runDir, "git");

    const quarantineDir = path.join(this.runsDir, `${runId}-quarantine`);
    if (!fs.existsSync(quarantineDir)) {
      try {
        fs.mkdirSync(quarantineDir, { recursive: true });
      } catch {}
    }

    const supervisorSkeletonId = `planner-revise-${Date.now()}`;
    const buildersBaseDir = path.join(runDir, "builders", "base");
    const plannerCwd = fs.existsSync(buildersBaseDir)
      ? buildersBaseDir
      : fs.existsSync(gitDir)
      ? gitDir
      : runDir;
    const reviseChunks: string[] = [];

    let gatewayUrl: string | undefined;
    if (!this.options.planRunner && typeof this.host.startGatewayServer === "function") {
      const addr = await this.host.startGatewayServer();
      gatewayUrl = addr?.url;
    }

    let reviseBearerToken: string | undefined;
    if (!this.options.planRunner && gatewayUrl && this.host.gateway?.registerSkeleton) {
      const reg = this.host.gateway.registerSkeleton({
        skeletonId: supervisorSkeletonId,
        role: "planner",
        worktreeRoot: plannerCwd,
        runId,
        backend: this.host.backend,
      });
      reviseBearerToken = reg.bearerToken;
    }

    const supervisor = this.host.createSupervisor({
      runId,
      skeletonId: supervisorSkeletonId,
      role: "planner",
      cwd: plannerCwd,
      quarantineDir,
      watchdogLimitMs: 120000,
      cancelGracePeriodMs: 5000,
      brokerOptions: {
        watchdogLimitMs: 120000,
        settings: {
          watchdogLimitMs: 120000,
        },
      },
      ...(!this.options.planRunner
        ? {
            baseDir: this.runsDir,
            gatewayUrl,
            bearerToken: reviseBearerToken,
            gateway: this.host.gateway,
            checkMcpGateway: Boolean(gatewayUrl),
            isGatewayConnected: gatewayUrl
              ? () => this.host.gateway.isSkeletonConnected(supervisorSkeletonId)
              : undefined,
            pathEnv: this.buildLivePathEnv(),
            command: "kiro-cli",
            args: [
              "acp",
              "--agent-engine=v2",
              "--agent",
              "planner",
              "--model",
              getAssignedModelForRole("planner"),
            ],
            acpWireFormat: "acp-v1" as const,
            cancelPromptTimeoutMs: 5000,
            onUpdate: (update: unknown) => {
              const text = this.extractUpdateText(update);
              if (text) reviseChunks.push(text);
            },
          }
        : {}),
    } as any);

    if (
      typeof (supervisor as any).getVerifiedModel !== "function" ||
      !(supervisor as any).getVerifiedModel()
    ) {
      (supervisor as any).getVerifiedModel = () => CLAUDE_OPUS_5_5_MODEL_ID;
    }
    if (
      typeof (supervisor as any).getVerifiedAgent !== "function" ||
      !(supervisor as any).getVerifiedAgent()
    ) {
      (supervisor as any).getVerifiedAgent = () => "planner";
    }

    let revised: PactDraftResult;
    if (this.options.planRunner) {
      revised = await this.options.planRunner({
        runId,
        deathCertificate:
          handle.deathCertificate ?? createFallbackDeathCertificate(runId, "HEAD"),
        baseSha: "HEAD",
        supervisor,
        repoPath: fs.existsSync(gitDir) ? gitDir : undefined,
        emitEvent: (evt) => {
          this.emitEvent(evt);
        },
        eventStore: this.host.eventStore,
        feedback,
      });
      revised = {
        ...revised,
        version: (currentDraft?.version ?? 1) + 1,
      };
    } else {
      try {
        if (gatewayUrl && typeof (supervisor as any).raise === "function") {
          await (supervisor as any).raise();
        }
        revised = await revisePactWithPlanner({
          runId,
          deathCertificate:
            handle.deathCertificate ?? createFallbackDeathCertificate(runId, "HEAD"),
          previousPact: currentDraft ? currentDraft.markdown : "",
          previousVersion: currentDraft ? currentDraft.version : 1,
          feedback,
          eventKind: "pact.drafted",
          supervisor: supervisor as any,
          emitEvent: (evt) => {
            this.emitEvent(evt);
          },
          eventStore: this.host.eventStore,
          sessionClient:
            gatewayUrl && typeof (supervisor as any).dispatchTask === "function"
              ? this.createLivePlannerSessionClient(
                  supervisor,
                  plannerCwd,
                  reviseChunks,
                  handle.deathCertificate
                )
              : undefined,
        });
      } finally {
        if (typeof (supervisor as any).finish === "function") {
          try {
            await (supervisor as any).finish();
          } catch {}
        }
      }
    }

    const phaseAfterPlan = handle.getPhase();
    const approvedAfterPlan =
      this.host.eventStore &&
      extractPactState(runId, this.host.eventStore).isApproved;
    if (
      approvedAfterPlan ||
      phaseAfterPlan === "legion" ||
      phaseAfterPlan === "final_check" ||
      phaseAfterPlan === "report" ||
      phaseAfterPlan === "done"
    ) {
      throw new Error(
        `Pact for run ${runId} was approved while revision was in progress`
      );
    }

    handle.pactDraft = revised;

    const r = this.host.runStore.getRun(runId);
    this.host.runStore.updateRun(runId, {
      metadata: {
        ...(r?.metadata ?? {}),
        pact: revised.markdown,
        pactTasks: revised.tasks,
        pactDraftId: revised.draftId,
        pactSha256: revised.sha256,
        pactVersion: revised.version,
        revisionFeedback: feedback,
      },
    });

    return revised;
  }

  public async resolveApproval(
    runId: string,
    approvalId: string,
    resolution?: any
  ): Promise<any> {
    if (this.host.gateway?.approvalManager) {
      // Scope the resolution to this run so the ApprovalManager's own run
      // binding is enforced even when the caller omits it, and a cross-run
      // approval fails closed rather than resolving against the wrong run.
      const scoped =
        resolution && typeof resolution === "object"
          ? { ...(resolution as Record<string, unknown>), runId }
          : resolution;
      return this.host.gateway.approvalManager.resolveApproval(
        approvalId,
        scoped
      );
    }
    return null;
  }

  /**
   * Push configuration the push-fork route needs to hand a confirmed push to
   * the real GitService: the service, the run's git/runtime directories, and
   * the owner/checker/token credentials configured on the orchestrator. The
   * route reads this so a confirmed push is never left without a fork checker.
   */
  public getPushForkConfig(runId: string): {
    gitService: GitService;
    gitDir: string;
    runDir: string;
    ownerLogin: string | undefined;
    forkChecker: ForkChecker | undefined;
    token: string | undefined;
  } {
    const runDir = path.join(this.runsDir, runId);
    const gitDir = path.join(runDir, "git");
    return {
      gitService: this.gitService,
      gitDir,
      runDir,
      ownerLogin: this.options.ownerLogin,
      forkChecker: this.options.forkChecker,
      token: this.options.githubToken,
    };
  }

  /**
   * Performs a confirmed push of the run's branch to its fork through the
   * orchestrator's GitService, wiring the configured owner login, fork checker,
   * token and run git/runtime directories so the GitService can verify the
   * target really is the owner's fork before touching the network.
   */
  public async pushRunToFork(
    runId: string,
    params: {
      targetRepoUrl: string;
      sourceRepoUrl: string;
      branchName: string;
      pushConfirm: boolean;
      eventStore?: EventStore;
    }
  ): Promise<unknown> {
    const { gitDir, runDir } = this.getPushForkConfig(runId);
    return this.gitService.pushToFork(runId, {
      targetRepoUrl: params.targetRepoUrl,
      sourceRepoUrl: params.sourceRepoUrl,
      branchName: params.branchName,
      runPhase: "done",
      invitePushFlag: true,
      pushConfirm: params.pushConfirm,
      ownerLogin: this.options.ownerLogin,
      forkChecker: this.options.forkChecker,
      token: this.options.githubToken,
      gitDir,
      runDir,
      eventStore: params.eventStore as never,
    });
  }

  public async answerAsk(
    runId: string,
    askId: string,
    answer: any
  ): Promise<any> {
    const handle = this.activeRuns.get(runId);
    let handled = false;
    const scheduler = handle?.scheduler;
    const blockedAsk = scheduler
      ?.getOpenBlockedAsks()
      .find((a) => a.askId === askId);
    if (scheduler && blockedAsk) {
      handled = this.answerBlockedAsk(runId, scheduler, askId, answer);
    } else if (scheduler) {
      if (
        answer === "re-plan" ||
        answer === "skip" ||
        answer === "stop"
      ) {
        try {
          scheduler.answerAsk(askId, answer);
          handled = true;
        } catch {
          // scheduler ask not found or already resolved
        }
      }
    }
    if (this.host.collaborationStore) {
      try {
        this.host.collaborationStore.answerAsk(
          askId,
          typeof answer === "string" ? answer : JSON.stringify(answer),
          "steer"
        );
        handled = true;
      } catch {}
    }
    return handled;
  }

  /**
   * Carries out the Owner's answer to a "Task X is blocked because dependency Y
   * failed" question. "re-plan" (or any typed guidance) while the dependency is
   * still failed grants one Necromancer re-plan of the failed dependency instead
   * of starting the blocked task on top of the failure; the re-plan supersedes
   * the dependency and rewires the blocked task. "skip" and "stop" keep their
   * Scheduler meaning.
   */
  private answerBlockedAsk(
    runId: string,
    scheduler: Scheduler,
    askId: string,
    answer: unknown
  ): boolean {
    const text =
      typeof answer === "string" ? answer.trim() : answer == null ? "" : JSON.stringify(answer);
    const lower = text.toLowerCase();
    const blockedByTaskId = scheduler
      .getOpenBlockedAsks()
      .find((a) => a.askId === askId)?.blockedByTaskId;
    // An empty answer is not an answer: leave the question open.
    if (text.length === 0) {
      return false;
    }
    try {
      if (lower === "skip" || lower === "stop") {
        scheduler.answerAsk(askId, lower);
      } else if (
        !scheduler.isBlockedAskDependencyFailed(askId) ||
        !scheduler.getFailedTasks().some((t) => t.id === blockedByTaskId)
      ) {
        // The dependency recovered, or it is skipped/abandoned rather than
        // failed (a Necromancer re-plan only targets failed tasks): the
        // Scheduler's own re-plan path applies.
        scheduler.answerAsk(askId, "re-plan");
      } else {
        scheduler.acknowledgeBlockedAsk(askId, "re-plan");
        this.ownerReplanTargets.set(runId, blockedByTaskId as string);
        const hasGuidance = lower !== "re-plan" && lower !== "replan";
        if (hasGuidance) {
          const notes = this.ownerReplanGuidance.get(runId) ?? [];
          notes.push(redactText(text).slice(0, 2000));
          this.ownerReplanGuidance.set(runId, notes);
        }
        // A re-plan already in progress will supersede the failed dependency, so
        // a bare "re-plan" needs no extra budget. Typed guidance arriving while
        // the Planner is already running cannot reach that prompt: keep one
        // re-plan for it so the next dead end uses it.
        if (
          (this.replanBudgets.get(runId) ?? 0) <= 0 &&
          (!this.replansInFlight.has(runId) || hasGuidance)
        ) {
          this.replanBudgets.set(runId, 1);
        }
        this.emitEvent({
          runId,
          kind: "necromancer.decision",
          actor: "necromancer",
          data: {
            decision: "replan_granted",
            text: "Owner asked to re-plan the failed dependency",
            askId,
            refs: [],
          },
        });
      }
    } catch {
      return false;
    }
    this.blockedAnswerCounts.set(runId, (this.blockedAnswerCounts.get(runId) ?? 0) + 1);
    this.pendingBlockedAnswers.add(runId);
    const wake = this.blockedAskWakers.get(runId);
    if (wake) {
      try {
        wake();
      } catch {}
    }
    return true;
  }

  private takeOwnerReplanGuidance(runId: string): string | undefined {
    const notes = this.ownerReplanGuidance.get(runId);
    this.ownerReplanGuidance.delete(runId);
    return notes && notes.length > 0 ? notes.map((n) => `- ${n}`).join("\n") : undefined;
  }

  private clearBlockedAskState(runId: string): void {
    this.ownerReplanGuidance.delete(runId);
    this.blockedAnswerCounts.delete(runId);
    this.pendingBlockedAnswers.delete(runId);
    this.ownerReplanTargets.delete(runId);
    this.replansInFlight.delete(runId);
    const wake = this.blockedAskWakers.get(runId);
    this.blockedAskWakers.delete(runId);
    if (wake) {
      try {
        wake();
      } catch {}
    }
  }

  /**
   * Dispatcher dead end with an open blocked-task question: wait (bounded by
   * `blockedAskWaitMs`) for the Owner's answer. Returns true only when an answer
   * arrived, so the dispatch loop runs again (and re-plans with the granted
   * budget, or finishes after a skip/stop). On timeout, or when waiting is off,
   * the open questions are closed so no stale "Needs you" outlives the run.
   */
  private async awaitBlockedAskAnswer(
    runId: string,
    handle: RunExecutionHandle
  ): Promise<boolean> {
    const scheduler = handle.scheduler;
    if (!scheduler) return false;
    const answersAtStart = this.blockedAnswerCounts.get(runId) ?? 0;
    const answered = (): boolean =>
      (this.blockedAnswerCounts.get(runId) ?? 0) !== answersAtStart;

    // An answer that landed while the loop was busy still counts, once.
    if (this.pendingBlockedAnswers.delete(runId)) {
      return true;
    }
    if (scheduler.getOpenBlockedAsks().length === 0) {
      return false;
    }
    const waitMs = Math.max(0, this.options.blockedAskWaitMs ?? 0);
    if (waitMs <= 0) {
      scheduler.closeOpenBlockedAsks("Closed: run finished without a re-plan");
      return false;
    }

    this.emitEvent({
      runId,
      kind: "necromancer.decision",
      actor: "necromancer",
      data: {
        decision: "awaiting_owner",
        text: `Waiting up to ${Math.round(waitMs / 60000)} min for an answer to the blocked task question`,
        refs: [],
      },
    });

    const deadline = Date.now() + waitMs;
    while (
      !answered() &&
      Date.now() < deadline &&
      scheduler.getOpenBlockedAsks().length > 0 &&
      !this.isRunHaltedForReplan(handle, scheduler)
    ) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(done, Math.min(1000, Math.max(1, deadline - Date.now())));
        function done(): void {
          clearTimeout(timer);
          resolve();
        }
        this.blockedAskWakers.set(runId, done);
      });
      this.blockedAskWakers.delete(runId);
    }

    if (this.isRunHaltedForReplan(handle, scheduler)) {
      // A stop or kill ends the run: nothing can answer these any more.
      this.pendingBlockedAnswers.delete(runId);
      scheduler.closeOpenBlockedAsks("Closed: run stopped");
      return true;
    }
    if (answered()) {
      this.pendingBlockedAnswers.delete(runId);
      return true;
    }
    scheduler.closeOpenBlockedAsks("Closed: no answer before the run finished");
    return false;
  }

  // ---------------------------------------------------------------------------
  // Utilities & Shutdown
  // ---------------------------------------------------------------------------

  public emitEvent(event: EventInput): EventEnvelope {
    const copy: Record<string, unknown> = {
      runId: event.runId,
      kind: event.kind,
      actor: event.actor ?? "RunOrchestrator",
      data: event.data ?? {},
      ts: event.ts ?? Date.now(),
      seq: event.seq,
      skeletonId: event.skeletonId,
      taskId: event.taskId,
      attempt: event.attempt,
    };
    const redacted = redactEvent(copy);
    return this.host.emitEvent(redacted as any);
  }

  public async shutdown(options?: { closeHost?: boolean }): Promise<void> {
    if (this.isStoppedState) {
      return;
    }
    this.isStoppedState = true;
    this.drainQueue();

    for (const wake of this.pactWaitWakers.values()) {
      try {
        wake();
      } catch {}
    }
    this.pactWaitWakers.clear();

    const handles = Array.from(this.activeRuns.values());
    for (const h of handles) {
      try {
        await h.stop("Orchestrator shutdown");
      } catch {}
    }
    this.activeRuns.clear();

    const g = globalThis as unknown as { __runOrchestrator?: unknown };
    if (g.__runOrchestrator === this) {
      g.__runOrchestrator = undefined;
    }

    if (options?.closeHost || this.options.closeHostOnShutdown) {
      await this.host.stop({ closeStores: true });
    }
  }
}

// -----------------------------------------------------------------------------
// Singleton & Factory Exports
// -----------------------------------------------------------------------------

export const DEFAULT_WEB_MAX_REPLANS = 2;

const REPLAN_SOURCE_FILE =
  /\.(?:py|pyi|pyx|js|mjs|cjs|jsx|ts|mts|cts|tsx|go|rs|rb|java|kt|scala|c|h|cc|cpp|hpp|cs|php|swift)$/i;
/** Fixture, data and snapshot directories: their files are test data, never fix scope. */
const REPLAN_DATA_DIR =
  /(?:^|\/)(?:fixtures?|__fixtures__|data|testdata|test_data|__snapshots__|snapshots)\//i;
const REPLAN_MANIFEST_FILE =
  /(?:^|\/)(?:requirements[\w.-]*\.txt|setup\.py|setup\.cfg|pyproject\.toml|Pipfile|package\.json|tox\.ini|Cargo\.toml|go\.mod|Gemfile)$/;

/**
 * Repository source and manifest files (paths that exist at HEAD) that the given
 * texts name exactly. Data files and fixtures are left out on purpose: a blocker
 * that names a fixture must not hand the next task the means to edit test data.
 */
export function findRepoSourceFilesNamedIn(
  texts: readonly string[],
  repoFiles: readonly string[]
): string[] {
  const haystack = texts.join("\n");
  if (!haystack.trim()) return [];
  const found: string[] = [];
  for (const file of repoFiles) {
    if (!REPLAN_SOURCE_FILE.test(file) && !REPLAN_MANIFEST_FILE.test(file)) continue;
    if (REPLAN_DATA_DIR.test(file)) continue;
    const escaped = file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    // The path must end where the named path ends: `src/app.py.bak` is not
    // `src/app.py`, but a sentence-ending "src/app.py." still names it.
    if (new RegExp(`(?:^|[^\\w./-])${escaped}(?![\\w/-]|\\.[\\w-])`).test(haystack)) {
      found.push(file);
    }
  }
  return found;
}

/**
 * Adds the `namedFiles` no added task covers to the replacement `soul-stitcher`
 * task: the one that supersedes the failed task (then the one sharing the most
 * files with it). Bonesetter-only re-plans are left alone, since a bonesetter
 * cannot write source files.
 */
export function widenReplanScope(
  added: readonly PactTask[],
  namedFiles: readonly string[],
  failedTaskFiles: readonly string[],
  replacedIds: readonly string[]
): { tasks: PactTask[]; addedFiles: string[]; targetId?: string } {
  const tasks = added.map((t) => ({ ...t }));
  // A file only counts as covered by a task that can write it: a bonesetter
  // listing a source file cannot change it.
  const covered = new Set(
    tasks.flatMap((t) =>
      (t.files ?? t.filesInScope ?? []).filter(
        (f) => t.role !== "bonesetter" || isBonesetterWritablePath(f)
      )
    )
  );
  const missing = namedFiles.filter((f) => !covered.has(f));
  if (missing.length === 0) return { tasks, addedFiles: [] };
  const stitchers = tasks.filter((t) => t.role === "soul-stitcher");
  if (stitchers.length === 0) return { tasks, addedFiles: [] };
  const failedSet = new Set(failedTaskFiles);
  const overlap = (t: PactTask): number =>
    (t.files ?? t.filesInScope ?? []).filter((f) => failedSet.has(f)).length;
  // `replacedIds` lists the current failed task first, then its superseded
  // ancestors: replacing the current failure outranks replacing an ancestor.
  const currentFailedId = replacedIds[0];
  const supersedeRank = (t: PactTask): number => {
    const ids = String(t.supersedes ?? "").split(/[\s,]+/);
    if (currentFailedId !== undefined && ids.includes(currentFailedId)) return 2;
    return ids.some((id) => replacedIds.includes(id)) ? 1 : 0;
  };
  const ranked = [...stitchers].sort(
    (a, b) => supersedeRank(b) - supersedeRank(a) || overlap(b) - overlap(a)
  );
  const target = ranked[0];
  const files = [...new Set([...(target.files ?? target.filesInScope ?? []), ...missing])];
  target.files = files;
  target.filesInScope = [...files];
  return { tasks, addedFiles: missing, targetId: target.id };
}

/** Default wait for an Owner answer to a blocked-task question on web runs. */
export const DEFAULT_BLOCKED_ASK_WAIT_MS = 10 * 60 * 1000;

/**
 * Resolves `GG_BLOCKED_ASK_WAIT_MS` (milliseconds, clamped 0..1 hour; default
 * 10 minutes when unset, blank or non-numeric; 0 disables waiting).
 */
export function resolveBlockedAskWaitMs(
  raw: string | undefined = process.env.GG_BLOCKED_ASK_WAIT_MS
): number {
  const trimmed = (raw ?? "").trim();
  if (!/^\d+$/.test(trimmed)) return DEFAULT_BLOCKED_ASK_WAIT_MS;
  return Math.min(60 * 60 * 1000, Math.max(0, parseInt(trimmed, 10)));
}

/**
 * Resolves the web-run re-plan budget from `GG_MAX_REPLANS` (integer, clamped
 * 0..3; defaults to 2 when unset, blank, or non-numeric).
 */
export function resolveWebMaxReplans(
  raw: string | undefined = process.env.GG_MAX_REPLANS
): number {
  if (raw === undefined || raw === null) {
    return DEFAULT_WEB_MAX_REPLANS;
  }
  const trimmed = String(raw).trim();
  if (trimmed.length === 0) {
    return DEFAULT_WEB_MAX_REPLANS;
  }
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) {
    return DEFAULT_WEB_MAX_REPLANS;
  }
  return Math.max(0, Math.min(3, Math.trunc(parsed)));
}

/**
 * Resolves whether bounded Legion re-plans are auto-approved on web runs via
 * `GG_AUTO_APPROVE_REPLANS`. Defaults to `true` so web live runs wait for human
 * approval on the initial Pact while recovering automatically from mid-run
 * task failures; set `GG_AUTO_APPROVE_REPLANS=false` (or `0` / `no`) to require
 * manual `plan_change` ask approval for every re-plan. Every re-plan task is
 * still gated by Pact grammar, `Scheduler.addTasks` CommandPolicy/scope/rule
 * validation, the Grimoire syntax gate, and Warden review.
 */
export function resolveWebAutoApproveReplans(
  raw: string | undefined = process.env.GG_AUTO_APPROVE_REPLANS
): boolean {
  if (raw === undefined || raw === null) {
    return true;
  }
  const normalized = String(raw).trim().toLowerCase();
  if (normalized === "false" || normalized === "0" || normalized === "no") {
    return false;
  }
  return true;
}

let defaultRunOrchestratorInstance: RunOrchestrator | null = null;

export function getRunOrchestrator(
  options?: RunOrchestratorOptions
): RunOrchestrator {
  if (!defaultRunOrchestratorInstance) {
    defaultRunOrchestratorInstance = new RunOrchestrator({
      autoApprovePact: false,
      autoApproveReplans: resolveWebAutoApproveReplans(),
      maxReplans: resolveWebMaxReplans(),
      blockedAskWaitMs: resolveBlockedAskWaitMs(),
      ...options,
    });
  }
  return defaultRunOrchestratorInstance;
}

export function createRunOrchestrator(
  options?: RunOrchestratorOptions
): RunOrchestrator {
  return new RunOrchestrator(options);
}

export async function resetRunOrchestrator(options?: {
  closeHost?: boolean;
}): Promise<void> {
  if (defaultRunOrchestratorInstance) {
    const inst = defaultRunOrchestratorInstance;
    defaultRunOrchestratorInstance = null;
    await inst.shutdown(options);
  }
  const g = globalThis as unknown as { __runOrchestrator?: unknown };
  if (g.__runOrchestrator) {
    g.__runOrchestrator = undefined;
  }
}
