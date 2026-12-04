// Task 13.2: Deterministic Scheduler dependency evaluation and slot controller
// Requirements: 13.8, 13.9, 13.10, 23.1, 23.2, 23.3, 23.4, 23.5, 23.7, 23.8, 23.9, 23.10, 23.11, 23.12, 23.13, 23.14, 23.15

import {
  CLAUDE_OPUS_5_5_MODEL_ID,
  CLAUDE_SONNET_5_5_MODEL_ID,
  MODEL_TIER_OPUS,
  MODEL_TIER_SONNET,
  type AllowedModelId,
  type ModelTier,
} from "../agents/model-allowlist";
import type { EventEnvelope } from "../events/types";
import {
  parsePact,
  parsePactOrThrow,
  ALLOWED_ROLES,
  ALLOWED_RULES,
  isCommandBlocked,
  isPathOutsideRepo,
  type PactTask,
  type PactRole,
} from "../pact/pact-parser";
import {
  OPEN_TASK_STATES,
  TERMINAL_TASK_STATES,
  VALID_TASK_TRANSITIONS,
  type ConcurrencyCaps,
  type EmitFunction,
  type MergeTaskResult,
  type RejectTaskOptions,
  type ScheduledTask,
  type SchedulerAsk,
  type SchedulerOptions,
  type SchedulerSummary,
  type SlotStatus,
  type TaskMergeEvidence,
  type TaskState,
} from "./types";
import { checkMergeGate } from "../warden/merge-gate";
import { isVerifiedMerge, type VerifiedMerge } from "../git/git-service";
import { candidateSha256FromDiff } from "../merge/candidate-hash";

/**
 * Deterministic Scheduler dependency evaluator and slot controller.
 * Operates purely in memory without I/O, Git calls, or LLM / model invocations.
 */
export class Scheduler {
  private readonly _runId: string;
  private readonly _actor: string;
  private readonly _emit?: EmitFunction;
  private readonly _now: () => number;

  private _tasks: ScheduledTask[] = [];
  private _taskMap: Map<string, ScheduledTask> = new Map();
  private _asks: SchedulerAsk[] = [];
  private _confirmedBlockedAsks: Set<string> = new Set();
  private _inFlightBlockedAsks: Set<string> = new Set();
  private _blockedAskRetries: Map<string, number> = new Map();
  /**
   * `taskId|blockedByTaskId` pairs whose blocked ask the Owner already
   * acknowledged (for example "re-plan" while the dependency is still failed).
   * The same question is not raised again for that pair: the Owner answered it
   * and the orchestrator is acting on the answer.
   */
  private _acknowledgedBlockedPairs: Set<string> = new Set();

  private _approvedTaskIds?: Set<string>;
  private _pactApproved: boolean = true;
  private _pactVersion?: number;

  private _runParallelCap: number = 1;
  private _globalSkeletonLimit?: number;
  private _runningMax?: number;
  private _maxAttempts: number = 3;

  private _stopRequested: boolean = false;
  private _stopReason?: string;
  private _budgetExceeded: boolean = false;
  private _budgetReason?: string;

  private _inCompensationRollback: boolean = false;

  private _seq: number = 1;

  constructor(
    pactOrOptions?: string | PactTask[] | { tasks: PactTask[] } | SchedulerOptions,
    maybeOptions?: SchedulerOptions
  ) {
    let options: SchedulerOptions = {};

    if (typeof pactOrOptions === "string") {
      options = { pact: pactOrOptions, ...(maybeOptions ?? {}) };
    } else if (Array.isArray(pactOrOptions)) {
      options = { tasks: pactOrOptions, ...(maybeOptions ?? {}) };
    } else if (pactOrOptions && typeof pactOrOptions === "object") {
      if ("tasks" in pactOrOptions && Array.isArray((pactOrOptions as { tasks: unknown }).tasks)) {
        options = { ...(pactOrOptions as SchedulerOptions), ...(maybeOptions ?? {}) };
      } else {
        options = { ...(pactOrOptions as SchedulerOptions), ...(maybeOptions ?? {}) };
      }
    } else if (maybeOptions) {
      options = { ...maybeOptions };
    }

    this._runId = options.runId ?? `run-${Date.now()}`;
    this._actor = options.actor ?? "scheduler";
    this._emit = options.emit;
    this._now = options.now ?? Date.now;

    this._runParallelCap =
      typeof options.runParallelCap === "number" && options.runParallelCap >= 0
        ? options.runParallelCap
        : 1;
    this._globalSkeletonLimit = options.globalSkeletonLimit;
    this._runningMax = options.runningMax;
    this._maxAttempts =
      typeof options.maxAttempts === "number" && options.maxAttempts > 0
        ? options.maxAttempts
        : 3;

    if (options.pactApproved !== undefined) {
      this._pactApproved = options.pactApproved;
    } else if (options.approvedTaskIds !== undefined) {
      this._pactApproved = true;
    } else {
      this._pactApproved = true;
    }

    this._pactVersion = options.pactVersion;

    if (options.approvedTaskIds) {
      this._approvedTaskIds = new Set(options.approvedTaskIds);
    }

    // Load tasks
    let rawTasks: PactTask[] = [];
    if (typeof options.pact === "string") {
      rawTasks = parsePactOrThrow(options.pact);
    } else if (options.tasks && Array.isArray(options.tasks)) {
      rawTasks = options.tasks;
    } else if (
      options.pact &&
      typeof options.pact === "object" &&
      "tasks" in options.pact &&
      Array.isArray(options.pact.tasks)
    ) {
      rawTasks = options.pact.tasks;
    }

    this.initializeTasks(rawTasks);
  }

  // ---------------------------------------------------------------------------
  // Initialization & Dependency Graph Construction
  // ---------------------------------------------------------------------------

  private initializeTasks(rawTasks: PactTask[]): void {
    this._tasks = [];
    this._taskMap.clear();
    this._asks = [];
    this._confirmedBlockedAsks.clear();
    this._inFlightBlockedAsks.clear();
    this._blockedAskRetries.clear();
    this._acknowledgedBlockedPairs.clear();

    // First pass: create ScheduledTask instances preserving order
    for (let index = 0; index < rawTasks.length; index++) {
      const raw = rawTasks[index];
      const deps = Array.from(
        new Set(raw.dependencies ?? raw.depends ?? raw.dependsOn ?? [])
      );

      const isHard = Boolean(raw.hard || raw.hardFlag || raw.hardRaw === "yes");
      const modelTier: AllowedModelId = isHard
        ? CLAUDE_OPUS_5_5_MODEL_ID
        : CLAUDE_SONNET_5_5_MODEL_ID;
      const modelTierName: ModelTier = isHard
        ? MODEL_TIER_OPUS
        : MODEL_TIER_SONNET;

      // Requirement 23.7, 23.11: Turn off in Pact -> set to skipped
      let initialState: TaskState = "pending";
      if (this._approvedTaskIds && !this._approvedTaskIds.has(raw.id)) {
        initialState = "skipped";
      }

      const scheduledTask: ScheduledTask = {
        id: raw.id,
        title: raw.title,
        role: raw.role,
        state: initialState,
        dependencies: deps,
        dependents: [],
        files: raw.files ?? raw.filesInScope ?? [],
        filesInScope: raw.filesInScope ?? raw.files ?? [],
        acceptanceCommand: raw.acceptanceCommand ?? raw.accept ?? "",
        accept: raw.accept ?? raw.acceptanceCommand ?? "",
        hard: isHard,
        hardRaw: isHard ? "yes" : "no",
        rules: raw.rules ?? raw.ruleIds ?? [],
        ruleIds: raw.ruleIds ?? raw.rules ?? [],
        attempts: 0,
        maxAttempts: this._maxAttempts,
        order: index,
        line: raw.line ?? index + 1,
        modelTier,
        modelTierName,
        ...(raw.supersedes ? { supersedes: raw.supersedes } : {}),
        raw,
      };

      this._tasks.push(scheduledTask);
      this._taskMap.set(scheduledTask.id, scheduledTask);
    }

    // Second pass: wire reverse dependents
    for (const task of this._tasks) {
      for (const depId of task.dependencies) {
        const depTask = this._taskMap.get(depId);
        if (depTask && !depTask.dependents.includes(task.id)) {
          depTask.dependents.push(task.id);
        }
      }
    }

    // Evaluate initial dependency readiness
    this.evaluateAllDependencies();
  }

  // ---------------------------------------------------------------------------
  // Concurrency & Slot Controller (Requirement 23.5)
  // ---------------------------------------------------------------------------

  /**
   * Calculates the live Skeleton concurrency limit as the minimum of the run parallel cap,
   * global Skeleton limit, and ExecutionBackend runningMax.
   * Requirement 23.5.
   */
  public getEffectiveLimit(): number {
    const limits: number[] = [];

    if (
      typeof this._runParallelCap === "number" &&
      !Number.isNaN(this._runParallelCap) &&
      this._runParallelCap >= 0
    ) {
      limits.push(this._runParallelCap);
    }

    if (
      typeof this._globalSkeletonLimit === "number" &&
      !Number.isNaN(this._globalSkeletonLimit) &&
      this._globalSkeletonLimit >= 0
    ) {
      limits.push(this._globalSkeletonLimit);
    }

    if (
      typeof this._runningMax === "number" &&
      !Number.isNaN(this._runningMax) &&
      this._runningMax >= 0
    ) {
      limits.push(this._runningMax);
    }

    if (limits.length === 0) {
      return 1;
    }

    return Math.min(...limits);
  }

  public getConcurrencyLimit(): number {
    return this.getEffectiveLimit();
  }

  /**
   * Returns the count of live Skeletons (currently running tasks).
   */
  public getLiveSkeletonsCount(): number {
    return this.getRunningTasks().length;
  }

  /**
   * Returns available dispatch slots.
   */
  public getAvailableSlots(): number {
    const limit = this.getEffectiveLimit();
    const live = this.getLiveSkeletonsCount();
    return Math.max(0, limit - live);
  }

  public getSlotStatus(): SlotStatus {
    return {
      runParallelCap: this._runParallelCap,
      globalSkeletonLimit: this._globalSkeletonLimit ?? Infinity,
      runningMax: this._runningMax ?? Infinity,
      effectiveLimit: this.getEffectiveLimit(),
      liveCount: this.getLiveSkeletonsCount(),
      availableSlots: this.getAvailableSlots(),
    };
  }

  public setParallelCap(cap: number): void {
    if (typeof cap === "number" && cap >= 0) {
      this._runParallelCap = cap;
    }
  }

  public setRunParallelCap(cap: number): void {
    this.setParallelCap(cap);
  }

  public setGlobalSkeletonLimit(limit?: number): void {
    this._globalSkeletonLimit = limit;
  }

  public setRunningMax(max?: number): void {
    this._runningMax = max;
  }

  // ---------------------------------------------------------------------------
  // Stop & Budget Controls (Requirement 23.9)
  // ---------------------------------------------------------------------------

  public requestStop(reason = "User requested stop"): void {
    this._stopRequested = true;
    this._stopReason = reason;
  }

  public setBudgetExceeded(exceeded = true, reason = "Budget cap exceeded"): void {
    this._budgetExceeded = exceeded;
    this._budgetReason = reason;
  }

  public get isStopRequested(): boolean {
    return this._stopRequested;
  }

  public get stopReason(): string | undefined {
    return this._stopReason;
  }

  public get isBudgetExceeded(): boolean {
    return this._budgetExceeded;
  }

  public get budgetReason(): string | undefined {
    return this._budgetReason;
  }

  /**
   * Returns true when every task is in a terminal state (merged, failed, abandoned, skipped).
   * Requirement 23.9.
   */
  public isAllTerminal(): boolean {
    if (this._tasks.length === 0) {
      return true;
    }
    return this._tasks.every((task) =>
      (TERMINAL_TASK_STATES as readonly string[]).includes(task.state)
    );
  }

  // ---------------------------------------------------------------------------
  // Pact Approval & Task Inclusion (Requirements 13.8, 23.7, 23.11)
  // ---------------------------------------------------------------------------

  public get isPactApproved(): boolean {
    return this._pactApproved;
  }

  public approvePact(
    approvedTaskIds?: string[] | Set<string> | readonly string[],
    pactVersion?: number
  ): void {
    this._pactApproved = true;
    if (typeof pactVersion === "number") {
      this._pactVersion = pactVersion;
    }

    if (approvedTaskIds) {
      this._approvedTaskIds = new Set(approvedTaskIds);

      // Disable tasks not in approvedTaskIds
      for (const task of this._tasks) {
        if (!this._approvedTaskIds.has(task.id) && !this.isTerminalState(task.state)) {
          this.transitionTask(task, "skipped", {
            reason: "Not in approvedTaskIds of approved Pact",
          });
          this.handleDependencyTerminalFailure(task.id, "skipped");
        }
      }
    }

    this.evaluateAllDependencies();
  }

  public getApprovedTaskIds(): Set<string> | undefined {
    return this._approvedTaskIds ? new Set(this._approvedTaskIds) : undefined;
  }

  /**
   * Appends additional validated tasks (bounded re-plan). Each task must have a
   * unique id (not already present), only known dependencies (an existing task or
   * an earlier accepted task), files inside the repository, and an allowed role.
   * Accepted tasks are appended in `pending` (or `ready` when their dependencies
   * are already merged), the approved set is updated, and reverse dependents are
   * wired. Invalid tasks are rejected and reported with a reason.
   */
  public addTasks(
    tasks: readonly PactTask[]
  ): { added: ScheduledTask[]; rejected: Array<{ id: string; reason: string }> } {
    const added: ScheduledTask[] = [];
    const rejected: Array<{ id: string; reason: string }> = [];
    const existingIds = new Set<string>(this._taskMap.keys());
    const seenBatchIds = new Set<string>();

    interface ValidatedCandidate {
      id: string;
      raw: PactTask;
      role: PactRole;
      deps: string[];
    }
    const candidates: ValidatedCandidate[] = [];

    // Pass 1: validate individual task fields and uniqueness before checking
    // cross-task dependencies so valid forward dependencies in the same batch work.
    for (let i = 0; i < tasks.length; i++) {
      const raw = tasks[i];
      const id = typeof raw?.id === "string" ? raw.id.trim() : "";
      const reject = (reason: string): void => {
        rejected.push({ id: id || `#${i}`, reason });
      };

      if (!id) {
        reject("Task id is required");
        continue;
      }
      if (!/^T\d+$/.test(id)) {
        reject(`Invalid task id '${id}' (expected T<n>)`);
        continue;
      }
      if (existingIds.has(id) || seenBatchIds.has(id)) {
        reject(`Duplicate task id '${id}'`);
        continue;
      }

      const role = String(raw.role ?? "").trim() as PactRole;
      if (!ALLOWED_ROLES.includes(role)) {
        reject(`Invalid role '${String(raw.role)}' for ${id}`);
        continue;
      }

      const files = raw.files ?? raw.filesInScope ?? [];
      if (files.length === 0) {
        reject(`Task ${id} must list at least one file in scope`);
        continue;
      }
      const outside = files.find((filePath) => isPathOutsideRepo(filePath));
      if (outside) {
        reject(`Task ${id} lists file outside the repository: '${outside}'`);
        continue;
      }

      const rawRules = raw.rules ?? raw.ruleIds ?? [];
      const badRule = rawRules.find(
        (r) => !(ALLOWED_RULES as readonly string[]).includes(String(r).trim())
      );
      if (badRule !== undefined) {
        reject(`Task ${id} cites invalid rule '${String(badRule)}' (expected M1..M6)`);
        continue;
      }

      const acceptCmd = String(raw.acceptanceCommand ?? raw.accept ?? "").trim();
      if (!acceptCmd) {
        reject(`Task ${id} acceptance command is empty`);
        continue;
      }
      const blockedCheck = isCommandBlocked(acceptCmd);
      if (blockedCheck.blocked) {
        reject(
          `Task ${id} acceptance command is blocked under CommandPolicy: '${acceptCmd}'${
            blockedCheck.reason ? ` (${blockedCheck.reason})` : ""
          }`
        );
        continue;
      }

      const deps = Array.from(
        new Set(raw.dependencies ?? raw.depends ?? raw.dependsOn ?? [])
      );
      if (deps.includes(id)) {
        reject(`Task ${id} cannot depend on itself`);
        continue;
      }

      seenBatchIds.add(id);
      candidates.push({ id, raw, role, deps });
    }

    // Pass 2: iteratively prune candidates whose dependency is unknown or rejected.
    const surviving = new Map<string, ValidatedCandidate>(
      candidates.map((c) => [c.id, c])
    );
    let pruned = true;
    while (pruned) {
      pruned = false;
      for (const [id, cand] of [...surviving.entries()]) {
        const unknownDep = cand.deps.find(
          (depId) => !existingIds.has(depId) && !surviving.has(depId)
        );
        if (unknownDep) {
          surviving.delete(id);
          rejected.push({
            id,
            reason: `Task ${id} depends on unknown task '${unknownDep}'`,
          });
          pruned = true;
        }
      }
    }

    // Pass 3: reject any cycle members among surviving batch tasks (Kahn's algorithm).
    const inDegree = new Map<string, number>();
    const batchDependents = new Map<string, string[]>();
    for (const [id, cand] of surviving.entries()) {
      const batchDeps = cand.deps.filter((depId) => surviving.has(depId));
      inDegree.set(id, batchDeps.length);
      for (const depId of batchDeps) {
        const list = batchDependents.get(depId) ?? [];
        list.push(id);
        batchDependents.set(depId, list);
      }
    }
    const topoQueue: string[] = [];
    for (const [id, deg] of inDegree.entries()) {
      if (deg === 0) topoQueue.push(id);
    }
    const acyclicIds = new Set<string>();
    while (topoQueue.length > 0) {
      const current = topoQueue.shift()!;
      acyclicIds.add(current);
      for (const nextId of batchDependents.get(current) ?? []) {
        const nextDeg = (inDegree.get(nextId) ?? 1) - 1;
        inDegree.set(nextId, nextDeg);
        if (nextDeg === 0) topoQueue.push(nextId);
      }
    }
    for (const [id] of [...surviving.entries()]) {
      if (!acyclicIds.has(id)) {
        surviving.delete(id);
        rejected.push({
          id,
          reason: `Task ${id} participates in a dependency cycle`,
        });
      }
    }

    // Commit all surviving candidates in original declaration order.
    for (const cand of candidates) {
      if (!surviving.has(cand.id)) continue;
      const { id, raw, role, deps } = cand;
      const accept = raw.acceptanceCommand ?? raw.accept ?? "";
      const isHard = Boolean(raw.hard || raw.hardFlag || raw.hardRaw === "yes");
      const modelTier: AllowedModelId = isHard
        ? CLAUDE_OPUS_5_5_MODEL_ID
        : CLAUDE_SONNET_5_5_MODEL_ID;
      const modelTierName: ModelTier = isHard ? MODEL_TIER_OPUS : MODEL_TIER_SONNET;
      const order = this._tasks.length;

      const scheduled: ScheduledTask = {
        id,
        title: raw.title ?? id,
        role,
        state: "pending",
        dependencies: deps,
        dependents: [],
        files: raw.files ?? raw.filesInScope ?? [],
        filesInScope: raw.filesInScope ?? raw.files ?? [],
        acceptanceCommand: accept,
        accept: raw.accept ?? raw.acceptanceCommand ?? "",
        hard: isHard,
        hardRaw: isHard ? "yes" : "no",
        rules: raw.rules ?? raw.ruleIds ?? [],
        ruleIds: raw.ruleIds ?? raw.rules ?? [],
        attempts: 0,
        maxAttempts: this._maxAttempts,
        order,
        line: raw.line ?? order + 1,
        modelTier,
        modelTierName,
        ...(raw.supersedes ? { supersedes: raw.supersedes } : {}),
        raw,
      };

      this._tasks.push(scheduled);
      this._taskMap.set(scheduled.id, scheduled);
      added.push(scheduled);
    }

    if (added.length > 0) {
      if (this._approvedTaskIds) {
        for (const t of added) {
          this._approvedTaskIds.add(t.id);
        }
      }
      for (const t of added) {
        for (const depId of t.dependencies) {
          const dep = this._taskMap.get(depId);
          if (dep && !dep.dependents.includes(t.id)) {
            dep.dependents.push(t.id);
          }
        }
      }
      this.evaluateAllDependencies();
    }

    return { added, rejected };
  }

  private parseSupersedesIds(supersedes?: string): string[] {
    return String(supersedes ?? "")
      .split(/[\s,]+/)
      .map((id) => id.trim())
      .filter((id) => id.length > 0);
  }

  /**
   * When a task merges, any failed/blocked task it supersedes moves to `skipped`
   * with a "Superseded by <id>" reason, its open blocker asks are resolved, and
   * its blocked dependents are rewired to the merged replacements. State changes
   * are staged first and returned in `planned` so the caller emits all events and
   * rolls back atomically on emit failure.
   */
  private stageSupersede(
    mergedTaskId: string,
    planned: Array<{
      target: ScheduledTask;
      from: TaskState;
      to: TaskState;
      reason?: string;
    }>
  ): void {
    const merged = this._taskMap.get(mergedTaskId);
    if (!merged || !merged.supersedes) {
      return;
    }
    const reason = `Superseded by ${mergedTaskId}`;
    const ids = this.parseSupersedesIds(merged.supersedes);
    const mergedSupersedesSet = new Set(ids);

    // An intermediate replacement task (e.g. T2 replacing T1) that itself failed
    // and is superseded by a later replacement (e.g. T3 replacing T1 and T2)
    // must not permanently block T1 from resolving once T3 merges.
    const isTaskSupersededByMerged = (candidate: ScheduledTask): boolean => {
      if (candidate.state === "skipped") return true;
      if (
        (candidate.state === "failed" ||
          candidate.state === "blocked" ||
          candidate.state === "rejected" ||
          candidate.state === "ready" ||
          candidate.state === "pending") &&
        mergedSupersedesSet.has(candidate.id)
      ) {
        return true;
      }
      const nextReplacements = this._tasks.filter(
        (t) => t.id !== candidate.id && this.parseSupersedesIds(t.supersedes).includes(candidate.id)
      );
      return (
        nextReplacements.length > 0 &&
        nextReplacements.every((r) => r.state === "merged")
      );
    };

    for (const id of ids) {
      const target = this._taskMap.get(id);
      if (
        !target ||
        (target.state !== "failed" &&
          target.state !== "blocked" &&
          target.state !== "rejected" &&
          target.state !== "ready" &&
          target.state !== "pending")
      ) {
        continue;
      }
      const allReplacements = this._tasks.filter((t) =>
        this.parseSupersedesIds(t.supersedes).includes(id)
      );
      const activeReplacements = allReplacements.filter(
        (t) => t.state === "merged" || !isTaskSupersededByMerged(t)
      );
      if (
        activeReplacements.length === 0 ||
        activeReplacements.some((t) => t.state !== "merged")
      ) {
        continue;
      }

      const previous = target.state;
      target.previousState = previous;
      target.state = "skipped";
      target.rejectionReason = reason;
      target.blockedBy = undefined;
      this.resolveAsksForTask(target.id, reason);
      planned.push({
        target,
        from: previous,
        to: "skipped",
        reason,
      });

      // Tasks that were blocked or still pending on the replaced task now
      // depend on its merged replacements instead (Req 23.10).
      const replacementIds = activeReplacements.map((t) => t.id);
      for (const depId of [...target.dependents]) {
        const dep = this._taskMap.get(depId);
        if (
          !dep ||
          (dep.state !== "blocked" && dep.state !== "pending") ||
          ids.includes(depId)
        ) {
          continue;
        }
        const rewired = [...new Set(dep.dependencies.flatMap((d) => (d === id ? replacementIds : [d])))];
        for (const oldDepId of dep.dependencies) {
          const oldDep = this._taskMap.get(oldDepId);
          if (oldDep) {
            oldDep.dependents = oldDep.dependents.filter((x) => x !== depId);
          }
        }
        dep.dependencies = rewired;
        for (const newDepId of rewired) {
          const newDep = this._taskMap.get(newDepId);
          if (newDep && !newDep.dependents.includes(depId)) {
            newDep.dependents.push(depId);
          }
        }
        dep.blockedBy = undefined;
        this.resolveAsksForTask(depId, "re-plan");

        let hasFailedDep = false;
        let allMerged = true;
        for (const dId of rewired) {
          const dTask = this._taskMap.get(dId);
          if (
            dTask &&
            (dTask.state === "failed" ||
              dTask.state === "abandoned" ||
              dTask.state === "skipped")
          ) {
            hasFailedDep = true;
            dep.blockedBy = [dId];
            break;
          }
          if (!dTask || dTask.state !== "merged") {
            allMerged = false;
          }
        }
        const depPrev = dep.state;
        const depNext: TaskState = hasFailedDep
          ? "blocked"
          : allMerged
          ? "ready"
          : "pending";
        if (depNext !== depPrev) {
          dep.previousState = depPrev;
          dep.state = depNext;
          planned.push({
            target: dep,
            from: depPrev,
            to: depNext,
            reason: `Dependencies updated after ${id} superseded by ${mergedTaskId}`,
          });
        }
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Queue Queries & Ordering (Requirement 23.14)
  // ---------------------------------------------------------------------------

  public getTasks(): ScheduledTask[] {
    return [...this._tasks];
  }

  public getTask(taskId: string): ScheduledTask | undefined {
    return this._taskMap.get(taskId);
  }

  public getTasksByState(state: TaskState): ScheduledTask[] {
    return this._tasks.filter((t) => t.state === state);
  }

  /**
   * Returns ready tasks ordered strictly by their original position in tasks.md.
   * Requirement 23.14.
   */
  public getReadyTasks(): ScheduledTask[] {
    return this._tasks
      .filter((t) => t.state === "ready")
      .sort((a, b) => a.order - b.order);
  }

  public getRunningTasks(): ScheduledTask[] {
    return this._tasks.filter((t) => t.state === "running");
  }

  public getPendingTasks(): ScheduledTask[] {
    return this._tasks.filter((t) => t.state === "pending");
  }

  public getBlockedTasks(): ScheduledTask[] {
    return this._tasks.filter((t) => t.state === "blocked");
  }

  public getInReviewTasks(): ScheduledTask[] {
    return this._tasks.filter((t) => t.state === "in_review");
  }

  public getRejectedTasks(): ScheduledTask[] {
    return this._tasks.filter((t) => t.state === "rejected");
  }

  public getMergedTasks(): ScheduledTask[] {
    return this._tasks.filter((t) => t.state === "merged");
  }

  public getFailedTasks(): ScheduledTask[] {
    return this._tasks.filter((t) => t.state === "failed");
  }

  public getAbandonedTasks(): ScheduledTask[] {
    return this._tasks.filter((t) => t.state === "abandoned");
  }

  public getSkippedTasks(): ScheduledTask[] {
    return this._tasks.filter((t) => t.state === "skipped");
  }

  public getTerminalTasks(): ScheduledTask[] {
    return this._tasks.filter((t) =>
      (TERMINAL_TASK_STATES as readonly string[]).includes(t.state)
    );
  }

  public getOpenTasks(): ScheduledTask[] {
    return this._tasks.filter((t) =>
      (OPEN_TASK_STATES as readonly string[]).includes(t.state)
    );
  }

  // ---------------------------------------------------------------------------
  // Dispatching (Requirements 13.8, 23.5, 23.7, 23.8, 23.9, 23.14, 23.15)
  // ---------------------------------------------------------------------------

  /**
   * Checks whether new tasks can be dispatched.
   * Requirements: 13.8, 23.5, 23.9.
   */
  public canDispatch(): boolean {
    if (!this._pactApproved) {
      return false;
    }
    if (this._stopRequested) {
      return false;
    }
    if (this._budgetExceeded) {
      return false;
    }
    if (this.isAllTerminal()) {
      return false;
    }
    if (this.getAvailableSlots() <= 0) {
      return false;
    }
    return this.getReadyTasks().length > 0;
  }

  /**
   * Dispatches ready tasks in tasks.md priority order up to the available slots.
   * Pure deterministic decision without any model call (Requirement 23.8).
   * Requirements: 23.5, 23.7, 23.8, 23.9, 23.14, 23.15.
   */
  public dispatchNext(count?: number): ScheduledTask[] {
    if (!this.canDispatch()) {
      return [];
    }

    const availableSlots = this.getAvailableSlots();
    const limit = Math.min(
      typeof count === "number" && count > 0 ? count : availableSlots,
      availableSlots
    );

    if (limit <= 0) {
      return [];
    }

    const readyQueue = this.getReadyTasks();
    const toDispatch = readyQueue.slice(0, limit);
    const dispatched: ScheduledTask[] = [];

    for (const task of toDispatch) {
      // Requirement 23.7: only tasks in approvedTaskIds
      if (this._approvedTaskIds && !this._approvedTaskIds.has(task.id)) {
        continue;
      }

      task.attempts += 1;
      this.transitionTask(task, "running", { actor: this._actor });
      dispatched.push(task);
    }

    return dispatched;
  }

  /**
   * Dispatches a specific task by ID if ready and slots are available.
   */
  public dispatchTask(taskId: string): ScheduledTask | null {
    if (!this.canDispatch()) {
      return null;
    }

    const task = this._taskMap.get(taskId);
    if (!task || task.state !== "ready") {
      return null;
    }

    if (this._approvedTaskIds && !this._approvedTaskIds.has(task.id)) {
      return null;
    }

    task.attempts += 1;
    this.transitionTask(task, "running", { actor: this._actor });
    return task;
  }

  // ---------------------------------------------------------------------------
  // Task State Transitions & Lifecycle
  // ---------------------------------------------------------------------------

  public markInReview(taskId: string): ScheduledTask {
    const task = this.requireTask(taskId);
    this.transitionTask(task, "in_review", { actor: this._actor });
    return task;
  }

  public submitForReview(taskId: string): ScheduledTask {
    return this.markInReview(taskId);
  }

  /**
   * Checks whether a task is allowed to transition to merged without changing state.
   * Requirement 25.6, 25.7, 25.8 (B-3)
   */
  public canMergeTask(
    taskId: string,
    evidence?: TaskMergeEvidence
  ): { ok: boolean; reason?: string; reasons: string[]; task: ScheduledTask } {
    const task = this.requireTask(taskId);

    // Only tasks in in_review can merge (Requirement 25.6, 25.7)
    if (task.state !== "in_review") {
      const reason = `Task '${taskId}' is in state '${task.state}', but can only merge from 'in_review'`;
      return {
        ok: false,
        task,
        reasons: [reason],
        reason,
      };
    }

    // Evidence is required: verdict and gate result (Requirement 25.6, 25.7, 25.8)
    if (!evidence) {
      const reason = `Task '${taskId}' requires evidence (verdict and gate result) to merge`;
      return {
        ok: false,
        task,
        reasons: [reason],
        reason,
      };
    }

    // Call checkMergeGate from lib/warden/merge-gate.ts
    const gateCheck = checkMergeGate({
      ...(evidence as any),
      taskId: taskId ?? (evidence as any).taskId,
      runId:
        (evidence as any)?.runId ??
        (typeof this._runId === "string" && this._runId.trim() !== ""
          ? this._runId
          : undefined),
    });

    if (!gateCheck.ok) {
      // Task stays in_review and reasons are returned
      const reasons =
        gateCheck.reasons && gateCheck.reasons.length > 0
          ? [...gateCheck.reasons]
          : gateCheck.reason
          ? [gateCheck.reason]
          : ["Merge gate check failed"];
      return {
        ok: false,
        task,
        reasons,
        reason: reasons[0],
      };
    }

    return {
      ok: true,
      task,
      reasons: [],
    };
  }

  /**
   * Applies the merged state to a task and releases ready dependents.
   * Only called after merge transition check and git merge have succeeded.
   * Ordered state and events (B-3, N-A4): the merge state change and the
   * dependent state changes are all applied before any task.state event is
   * emitted, and the events are then emitted in order.
   * If releasing a dependency fails, every recorded state is rolled back, a
   * compensating task.state event back to in_review is appended, and the
   * merge fails. A rollback failure appends an event and fails the task.
   * Requirement 25.6, 25.7, 25.8 (B-3, N-4)
   */
  private applyMerged(
    taskId: string,
    evidence?: TaskMergeEvidence
  ): MergeTaskResult & ScheduledTask {
    const task = this.requireTask(taskId);

    // Atomicity: record states of the task and each dependent before any change (B-3, N-4)
    const originalTaskState = task.state;
    const originalTaskPreviousState = task.previousState;
    const recordedTaskSnapshots = new Map<
      string,
      {
        state: TaskState;
        previousState?: TaskState;
        rejectionReason?: string;
        blockedBy?: string[];
        dependencies: string[];
        dependents: string[];
      }
    >();

    for (const t of this._tasks) {
      recordedTaskSnapshots.set(t.id, {
        state: t.state,
        previousState: t.previousState,
        rejectionReason: t.rejectionReason,
        blockedBy: t.blockedBy ? [...t.blockedBy] : undefined,
        dependencies: [...t.dependencies],
        dependents: [...t.dependents],
      });
    }
    const recordedAskSnapshots = this._asks.map((a) => ({
      ask: a,
      resolved: a.resolved,
      resolution: a.resolution,
    }));

    // Ordered state and events: every state change is applied before any
    // task.state event is emitted, and the events are then emitted in order
    // (merged first, then released dependents and supersede updates). (B-3, N-A4)
    const planned: Array<{
      target: ScheduledTask;
      from: TaskState;
      to: TaskState;
      reason?: string;
    }> = [];

    let releaseError: unknown = undefined;
    try {
      // Phase 1: apply the merge state change first. The transition
      // (in_review -> merged) was already validated by canMergeTask. No event
      // is emitted yet.
      task.previousState = task.state;
      task.state = "merged";

      // Phase 2: compute the dependent releases, then apply them. Still no
      // event is emitted.
      for (const depTaskId of task.dependents) {
        const depTask = this._taskMap.get(depTaskId);
        if (depTask && depTask.state === "pending") {
          if (this.areAllDependenciesMerged(depTask)) {
            planned.push({
              target: depTask,
              from: depTask.state,
              to: "ready",
              reason: `All dependencies merged after ${taskId} merged`,
            });
          }
        }
      }

      for (const change of planned) {
        change.target.previousState = change.from;
        change.target.state = change.to;
      }

      // Phase 2b: stage supersede transitions and dependency rewrites inside
      // the same rollback scope as the merge itself.
      this.stageSupersede(task.id, planned);
    } catch (err) {
      releaseError = err;
    }

    if (releaseError !== undefined) {
      return this.compensateMergedFailure(
        task,
        originalTaskState,
        originalTaskPreviousState,
        recordedTaskSnapshots,
        recordedAskSnapshots,
        releaseError
      );
    }

    // Phase 3: emit the task.state events in order: merged for the task
    // first, then one event per released dependent / superseded target.
    let compensationInvoked = false;
    const doAsyncCompensation = (err: unknown) => {
      if (compensationInvoked || this._inCompensationRollback) {
        return;
      }
      compensationInvoked = true;
      this._inCompensationRollback = true;
      try {
        this.compensateMergedFailure(
          task,
          originalTaskState,
          originalTaskPreviousState,
          recordedTaskSnapshots,
          recordedAskSnapshots,
          err
        );
      } finally {
        this._inCompensationRollback = false;
      }
    };

    const pendingEmissions: Promise<void>[] = [];
    try {
      const p1 = this.emitTaskStateEvent(
        task,
        "merged",
        originalTaskState,
        {
          actor: this._actor,
        },
        doAsyncCompensation
      );
      if (p1) {
        pendingEmissions.push(p1);
      }
      for (const change of planned) {
        const p2 = this.emitTaskStateEvent(
          change.target,
          change.to,
          change.from,
          {
            actor: this._actor,
            reason: change.reason,
          },
          doAsyncCompensation
        );
        if (p2) {
          pendingEmissions.push(p2);
        }
      }
    } catch (err) {
      return this.compensateMergedFailure(
        task,
        originalTaskState,
        originalTaskPreviousState,
        recordedTaskSnapshots,
        recordedAskSnapshots,
        err
      );
    }

    let emissionPromise: Promise<void> | undefined;
    let emissionSettledPromise:
      | Promise<{ ok: boolean; error?: unknown }>
      | undefined;
    if (pendingEmissions.length > 0) {
      emissionPromise = Promise.all(pendingEmissions).then(() => undefined);
      emissionPromise.catch(() => {});
      emissionSettledPromise = emissionPromise.then(
        () => ({ ok: true as const }),
        (error: unknown) => ({ ok: false as const, error })
      );
    }

    return Object.assign(Object.create(task), task, {
      ok: true,
      merged: true,
      task,
      reasons: [],
      reason: undefined,
      emissionPromise,
      emissionSettledPromise,
    });
  }

  /**
   * Rolls back every recorded state after a failed merge apply, appends a
   * compensating task.state event back to in_review, and returns the failed
   * result for the task. If the rollback itself fails, an event is appended
   * and the task is failed. (B-3, N-4)
   */
  private compensateMergedFailure(
    task: ScheduledTask,
    originalTaskState: TaskState,
    originalTaskPreviousState: TaskState | undefined,
    recordedTaskSnapshots: Map<
      string,
      {
        state: TaskState;
        previousState?: TaskState;
        rejectionReason?: string;
        blockedBy?: string[];
        dependencies: string[];
        dependents: string[];
      }
    >,
    recordedAskSnapshots: Array<{
      ask: SchedulerAsk;
      resolved: boolean;
      resolution?: string;
    }>,
    err: unknown
  ): MergeTaskResult & ScheduledTask {
    const errMsg = err instanceof Error ? err.message : String(err);
    const stateAtFailure = task.state;

    try {
      // Rollback: restore every recorded task and ask state (including any
      // superseded targets and rewired dependencies).
      for (const [snapTaskId, saved] of recordedTaskSnapshots.entries()) {
        const snapTask = this._taskMap.get(snapTaskId);
        if (snapTask) {
          snapTask.state = saved.state;
          snapTask.previousState = saved.previousState;
          snapTask.rejectionReason = saved.rejectionReason;
          snapTask.blockedBy = saved.blockedBy ? [...saved.blockedBy] : undefined;
          snapTask.dependencies = [...saved.dependencies];
          snapTask.dependents = [...saved.dependents];
        }
      }
      for (const savedAsk of recordedAskSnapshots) {
        const reopened = savedAsk.ask.resolved && !savedAsk.resolved;
        savedAsk.ask.resolved = savedAsk.resolved;
        savedAsk.ask.resolution = savedAsk.resolution;
        if (reopened && savedAsk.ask.blockedByTaskId) {
          // A close event was already written for this ask; raise it again so
          // the run view shows the question that is open once more.
          const reTask = this._taskMap.get(savedAsk.ask.taskId);
          if (reTask) {
            this.raiseAskForBlockedTask(
              reTask,
              savedAsk.ask.blockedByTaskId,
              this._taskMap.get(savedAsk.ask.blockedByTaskId)?.state ?? "failed"
            );
          }
        }
      }
      task.state = originalTaskState;
      task.previousState = originalTaskPreviousState;

      // Append the compensating task.state event back to in_review.
      this.emitTaskStateEvent(task, originalTaskState, stateAtFailure, {
        actor: this._actor,
        reason: `Merge compensation: dependency release failed: ${errMsg}`,
      });
    } catch (rollbackErr) {
      // A rollback failure appends an event and fails the task.
      const rollbackMsg =
        rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr);
      try {
        this.emitTaskStateEvent(task, task.state, stateAtFailure, {
          actor: this._actor,
          reason: `Merge compensation rollback failed: ${rollbackMsg}`,
        });
      } catch {
        // Nothing further can be emitted; the task still fails below.
      }

      return Object.assign(Object.create(task), task, {
        ok: false,
        merged: false,
        task,
        reasons: [errMsg, rollbackMsg],
        reason: errMsg,
      });
    }

    return Object.assign(Object.create(task), task, {
      ok: false,
      merged: false,
      task,
      reasons: [errMsg],
      reason: errMsg,
    });
  }

  private applyMergedState = this.applyMerged;

  /**
   * Merges a task upon Warden approval, passing the merge gate, and valid git merge proof.
   * Requires evidence (verdict, gate result, and gitMerge proof).
   * Only tasks in 'in_review' can merge.
   * Evaluates pending dependents to ready when all dependencies are merged.
   * Atomic: restores states if releasing a dependent throws.
   * Requirements: 9.12, 23.2, 25.6, 25.7, 25.8 (B-3, N-4).
   */
  public mergeTask(
    taskId: string,
    evidence?: TaskMergeEvidence
  ): MergeTaskResult & ScheduledTask {
    const check = this.canMergeTask(taskId, evidence);
    const task = check.task;

    if (!check.ok) {
      return Object.assign(Object.create(task), task, {
        ok: false,
        merged: false,
        task,
        reasons: check.reasons,
        reason: check.reason,
      });
    }

    const gitMerge = evidence?.gitMerge;

    // N-A10: Must be a verified merge proof (isVerifiedMerge)
    if (!isVerifiedMerge(gitMerge)) {
      const reason = "git merge proof missing";
      return Object.assign(Object.create(task), task, {
        ok: false,
        merged: false,
        task,
        reasons: [reason],
        reason,
      });
    }

    // Cross-validate gitMerge.runId:
    // if this._runId is non-empty and gitMerge.runId !== this._runId, reject merge;
    // if typeof (evidence as any)?.runId === 'string' && (evidence as any).runId.trim() !== '' && gitMerge.runId !== (evidence as any).runId, reject merge.
    if (
      typeof this._runId === "string" &&
      this._runId.trim() !== "" &&
      gitMerge.runId !== this._runId
    ) {
      const reason = "git merge proof missing";
      return Object.assign(Object.create(task), task, {
        ok: false,
        merged: false,
        task,
        reasons: [reason],
        reason,
      });
    }

    const evidenceRunId = (evidence as any)?.runId;
    if (
      typeof evidenceRunId === "string" &&
      evidenceRunId.trim() !== "" &&
      gitMerge.runId !== evidenceRunId
    ) {
      const reason = "git merge proof missing";
      return Object.assign(Object.create(task), task, {
        ok: false,
        merged: false,
        task,
        reasons: [reason],
        reason,
      });
    }

    // Extract evidenceCandidateSha ONLY from evidence?.candidateSha ?? (evidence as any)?.candidate?.candidateSha
    // (REMOVE the fallback to evidence?.verdict?.candidateSha at lines 834-836),
    // and require non-empty gitMerge.candidateSha === evidenceCandidateSha.
    const evidenceCandidateSha =
      evidence?.candidateSha ??
      (typeof (evidence as any)?.candidate === "object" && (evidence as any)?.candidate !== null
        ? (evidence as any)?.candidate?.candidateSha
        : undefined);

    if (
      !gitMerge.candidateSha ||
      typeof gitMerge.candidateSha !== "string" ||
      gitMerge.candidateSha.trim() === "" ||
      !evidenceCandidateSha ||
      typeof evidenceCandidateSha !== "string" ||
      evidenceCandidateSha.trim() === "" ||
      gitMerge.candidateSha !== evidenceCandidateSha
    ) {
      const reason = "git merge proof missing";
      return Object.assign(Object.create(task), task, {
        ok: false,
        merged: false,
        task,
        reasons: [reason],
        reason,
      });
    }

    // Recompute expectedSha256 using candidateSha256FromDiff from (evidence as any)?.diff ?? (evidence as any)?.candidate?.diff
    // and require non-empty gitMerge.candidateSha256 === expectedSha256
    // (if raw diff is missing or does not match gitMerge.candidateSha256, reject merge).
    const rawDiff =
      typeof (evidence as any)?.diff === "string"
        ? (evidence as any).diff
        : typeof (evidence as any)?.candidate?.diff === "string"
          ? (evidence as any).candidate.diff
          : undefined;

    if (!rawDiff || typeof rawDiff !== "string" || rawDiff.trim() === "") {
      const reason = "git merge proof missing";
      return Object.assign(Object.create(task), task, {
        ok: false,
        merged: false,
        task,
        reasons: [reason],
        reason,
      });
    }

    const expectedSha256 = candidateSha256FromDiff(rawDiff);
    if (
      !gitMerge.candidateSha256 ||
      typeof gitMerge.candidateSha256 !== "string" ||
      gitMerge.candidateSha256.trim() === "" ||
      !expectedSha256 ||
      gitMerge.candidateSha256 !== expectedSha256
    ) {
      const reason = "git merge proof missing";
      return Object.assign(Object.create(task), task, {
        ok: false,
        merged: false,
        task,
        reasons: [reason],
        reason,
      });
    }

    return this.applyMerged(taskId, evidence);
  }

  private markMerged(
    taskId: string,
    evidence?: TaskMergeEvidence
  ): MergeTaskResult & ScheduledTask {
    return this.mergeTask(taskId, evidence);
  }

  /**
   * Rejects a Candidate upon Warden rejection.
   * Transitions task to failed if attempts reach maximum (Requirement 23.12),
   * or rejected / ready based on options.
   */
  public rejectTask(taskId: string, options?: RejectTaskOptions): ScheduledTask {
    const task = this.requireTask(taskId);
    task.rejectionReason = options?.reason;

    if (task.state === "running") {
      this.transitionTask(task, "in_review", {
        reason: options?.reason ?? "Submitted for review",
      });
    }

    if (task.state === "in_review") {
      this.transitionTask(task, "rejected", {
        reason: options?.reason ?? "Rejected by Warden",
      });
    } else if (task.state !== "rejected") {
      this.transitionTask(task, "rejected", {
        reason: options?.reason ?? "Rejected by Warden",
      });
    }

    if (task.attempts >= task.maxAttempts) {
      // Requirement 23.12: When task's Skeleton used all attempts, set to failed
      return this.failTask(taskId, options?.reason ?? "Maximum attempts reached");
    }

    if (options?.retry) {
      this.transitionTask(task, "ready", {
        reason: options?.reason ?? "Re-queued for retry",
      });
    }

    return task;
  }

  /**
   * Re-queues a rejected task back to ready.
   */
  public retryTask(taskId: string): ScheduledTask {
    const task = this.requireTask(taskId);
    if (task.state === "rejected") {
      this.transitionTask(task, "ready", { reason: "Retrying rejected task" });
    }
    return task;
  }

  /**
   * Marks a task failed. Transitions open dependents to blocked.
   * Requirements: 23.3, 23.4, 23.12.
   */
  public failTask(taskId: string, reason?: string): ScheduledTask {
    const task = this.requireTask(taskId);
    this.transitionTask(task, "failed", { reason });
    this.handleDependencyTerminalFailure(taskId, "failed", reason);
    return task;
  }

  public markFailed(taskId: string, reason?: string): ScheduledTask {
    return this.failTask(taskId, reason);
  }

  /**
   * Records an attempt and fails task if attempts reach maxAttempts.
   * Requirement 23.12.
   */
  public recordAttempt(taskId: string): ScheduledTask {
    const task = this.requireTask(taskId);
    task.attempts += 1;
    if (task.attempts >= task.maxAttempts) {
      return this.failTask(taskId, "Maximum attempts reached");
    }
    return task;
  }

  /**
   * Lays task's Skeleton to rest, setting task abandoned.
   * Transitions open dependents to blocked.
   * Requirements: 23.3, 23.4, 23.13.
   */
  public abandonTask(taskId: string, reason = "Skeleton laid to rest"): ScheduledTask {
    const task = this.requireTask(taskId);
    this.transitionTask(task, "abandoned", { reason });
    this.handleDependencyTerminalFailure(taskId, "abandoned", reason);
    return task;
  }

  public layToRest(taskId: string, reason = "Skeleton laid to rest"): ScheduledTask {
    return this.abandonTask(taskId, reason);
  }

  /**
   * Turns off / skips a task in the Pact.
   * Transitions open dependents to blocked.
   * Requirements: 23.3, 23.4, 23.11.
   */
  public skipTask(taskId: string, reason = "Task turned off in Pact"): ScheduledTask {
    const task = this.requireTask(taskId);
    this.transitionTask(task, "skipped", { reason });
    this.handleDependencyTerminalFailure(taskId, "skipped", reason);
    return task;
  }

  /**
   * Re-plans the dependency of a blocked task, setting the task ready.
   * Requirement 23.10.
   */
  public replanDependency(taskId: string, newDependencies?: string[]): ScheduledTask {
    const task = this.requireTask(taskId);

    if (newDependencies) {
      // Remove task from old dependencies' dependents
      for (const oldDepId of task.dependencies) {
        const oldDep = this._taskMap.get(oldDepId);
        if (oldDep) {
          oldDep.dependents = oldDep.dependents.filter((id) => id !== taskId);
        }
      }

      // Set new dependencies
      task.dependencies = [...newDependencies];

      // Add task to new dependencies' dependents
      for (const newDepId of task.dependencies) {
        const newDep = this._taskMap.get(newDepId);
        if (newDep && !newDep.dependents.includes(taskId)) {
          newDep.dependents.push(taskId);
        }
      }
    }

    // Clear blocked status
    task.blockedBy = undefined;
    this.resolveAsksForTask(taskId, "re-plan");

    // Check if new dependencies contain a failed dependency
    if (newDependencies && newDependencies.length > 0) {
      let hasFailedDep = false;
      let allMerged = true;

      for (const depId of task.dependencies) {
        const depTask = this._taskMap.get(depId);
        if (
          depTask &&
          (depTask.state === "failed" ||
            depTask.state === "abandoned" ||
            depTask.state === "skipped")
        ) {
          hasFailedDep = true;
          task.blockedBy = [depId];
          break;
        }
        if (!depTask || depTask.state !== "merged") {
          allMerged = false;
        }
      }

      if (hasFailedDep) {
        this.transitionTask(task, "blocked", {
          reason: "Re-planned dependency is in failed/abandoned/skipped state",
        });
        return task;
      }

      if (!allMerged) {
        this.transitionTask(task, "pending", {
          reason: "Re-planned dependency is pending",
        });
        return task;
      }
    }

    // Requirement 23.10: WHEN the user re-plans the dependency of a blocked task,
    // THE Scheduler SHALL set the task ready.
    this.transitionTask(task, "ready", { reason: "Dependency re-planned" });
    return task;
  }

  public unblockTask(taskId: string): ScheduledTask {
    return this.replanDependency(taskId);
  }

  // ---------------------------------------------------------------------------
  // Dependency Evaluation Engine (Requirements 23.1, 23.2, 23.3, 23.4)
  // ---------------------------------------------------------------------------

  private areAllDependenciesMerged(task: ScheduledTask): boolean {
    if (task.dependencies.length === 0) {
      return true;
    }
    return task.dependencies.every((depId) => {
      const depTask = this._taskMap.get(depId);
      return depTask !== undefined && depTask.state === "merged";
    });
  }

  private hasFailedOrSkippedDependency(task: ScheduledTask): string | null {
    for (const depId of task.dependencies) {
      const dep = this._taskMap.get(depId);
      if (
        dep &&
        (dep.state === "failed" ||
          dep.state === "abandoned" ||
          dep.state === "skipped")
      ) {
        return depId;
      }
    }
    return null;
  }

  /**
   * When a dependency becomes failed, abandoned, or skipped,
   * transition open dependent tasks to blocked and raise a user ask.
   * Requirements: 23.3, 23.4.
   */
  private handleDependencyTerminalFailure(
    terminalTaskId: string,
    state: TaskState,
    reason?: string
  ): void {
    const termTask = this._taskMap.get(terminalTaskId);
    if (!termTask) return;

    for (const depTaskId of termTask.dependents) {
      const depTask = this._taskMap.get(depTaskId);
      if (!depTask) continue;

      // Only open tasks transition to blocked (Requirement 23.3)
      if (this.isOpenState(depTask.state)) {
        depTask.blockedBy = depTask.blockedBy ?? [];
        if (!depTask.blockedBy.includes(terminalTaskId)) {
          depTask.blockedBy.push(terminalTaskId);
        }

        this.transitionTask(depTask, "blocked", {
          reason: `Dependency ${terminalTaskId} became ${state}${
            reason ? `: ${reason}` : ""
          }`,
        });

        // Requirement 23.4: WHEN a task becomes blocked, THE Necromancer SHALL ask the user how to proceed.
        this.raiseAskForBlockedTask(depTask, terminalTaskId, state);
      }
    }
  }

  private evaluateAllDependencies(): void {
    for (const task of this._tasks) {
      if (
        this.isTerminalState(task.state) ||
        task.state === "running" ||
        task.state === "in_review" ||
        task.state === "rejected"
      ) {
        continue;
      }

      const failingDepId = this.hasFailedOrSkippedDependency(task);
      if (failingDepId) {
        task.blockedBy = [failingDepId];
        this.transitionTask(task, "blocked", {
          reason: `Dependency ${failingDepId} is failed, abandoned, or skipped`,
        });
        if (!this.hasOpenBlockedAsk(task.id, failingDepId)) {
          const depState = this._taskMap.get(failingDepId)?.state ?? "failed";
          this.raiseAskForBlockedTask(task, failingDepId, depState);
        }
      } else if (this.areAllDependenciesMerged(task)) {
        this.transitionTask(task, "ready", {
          reason: "All dependencies merged",
        });
      } else {
        this.transitionTask(task, "pending", {
          reason: "Waiting for dependencies to merge",
        });
      }
    }
  }

  // ---------------------------------------------------------------------------
  // User Asks (Requirement 23.4)
  // ---------------------------------------------------------------------------

  private hasOpenBlockedAsk(taskId: string, blockedByTaskId: string): boolean {
    if (this._acknowledgedBlockedPairs.has(`${taskId}|${blockedByTaskId}`)) {
      return true;
    }
    return this._asks.some(
      (a) =>
        !a.resolved &&
        a.taskId === taskId &&
        a.blockedByTaskId === blockedByTaskId &&
        (this._confirmedBlockedAsks.has(a.askId) ||
          this._inFlightBlockedAsks.has(a.askId))
    );
  }

  private scheduleBlockedAskRetry(
    taskId: string,
    blockedByTaskId: string,
    askId: string
  ): void {
    const prev = this._blockedAskRetries.get(askId) ?? 0;
    if (prev >= 2) {
      return;
    }
    this._blockedAskRetries.set(askId, prev + 1);
    const timer = setTimeout(() => {
      const task = this._taskMap.get(taskId);
      const ask = this._asks.find((a) => a.askId === askId);
      if (
        !task ||
        task.state !== "blocked" ||
        !ask ||
        ask.resolved ||
        this._confirmedBlockedAsks.has(askId) ||
        this._inFlightBlockedAsks.has(askId)
      ) {
        return;
      }
      const depState = this._taskMap.get(blockedByTaskId)?.state ?? "failed";
      this.raiseAskForBlockedTask(task, blockedByTaskId, depState);
    }, 25);
    if (typeof (timer as any).unref === "function") {
      (timer as any).unref();
    }
  }

  private raiseAskForBlockedTask(
    task: ScheduledTask,
    blockedByTaskId: string,
    depState: TaskState = "failed"
  ): SchedulerAsk {
    const existing = this._asks.find(
      (a) =>
        !a.resolved &&
        a.taskId === task.id &&
        a.blockedByTaskId === blockedByTaskId
    );
    if (existing && this.hasOpenBlockedAsk(task.id, blockedByTaskId)) {
      return existing;
    }
    const askId = existing?.askId ?? `ask-blocked-${task.id}-${this.nextSeq()}`;
    const question =
      existing?.question ??
      `Task ${task.id} is blocked because dependency ${blockedByTaskId} became ${depState}. How to proceed?`;
    const options = existing?.options ?? ["re-plan", "skip", "stop"];

    const ask: SchedulerAsk = existing ?? {
      askId,
      taskId: task.id,
      blockedByTaskId,
      question,
      options,
      ts: this._now(),
      resolved: false,
    };

    if (!existing) {
      this._asks.push(ask);
    }

    if (this._emit) {
      const envelope: EventEnvelope = {
        runId: this._runId,
        seq: this.nextSeq(),
        ts: this._now(),
        kind: "ask.raised",
        actor: this._actor,
        taskId: task.id,
        data: {
          askId,
          taskId: task.id,
          blockedByTaskId,
          question,
          options,
          refs: [],
        },
      };
      this._inFlightBlockedAsks.add(askId);
      try {
        const res = this._emit(envelope);
        if (res && typeof (res as any).then === "function") {
          (res as Promise<unknown>).then(
            () => {
              this._inFlightBlockedAsks.delete(askId);
              this._confirmedBlockedAsks.add(askId);
            },
            () => {
              this._inFlightBlockedAsks.delete(askId);
              this._confirmedBlockedAsks.delete(askId);
              this.scheduleBlockedAskRetry(task.id, blockedByTaskId, askId);
            }
          );
        } else {
          this._inFlightBlockedAsks.delete(askId);
          this._confirmedBlockedAsks.add(askId);
        }
      } catch {
        // Synchronous throw leaves ask unconfirmed so evaluateAllDependencies can retry.
        this._inFlightBlockedAsks.delete(askId);
        this._confirmedBlockedAsks.delete(askId);
      }
    } else {
      this._confirmedBlockedAsks.add(askId);
    }

    return ask;
  }

  private resolveAsksForTask(taskId: string, resolution: string): void {
    for (const ask of this._asks) {
      if (ask.taskId === taskId && !ask.resolved) {
        ask.resolved = true;
        ask.resolution = resolution;
        this.emitAskClosed(ask, resolution);
      }
    }
  }

  /**
   * Records that an ask the Scheduler raised was settled without an Owner
   * answer (its task was re-planned, superseded or skipped). Without this event
   * the run view keeps the stale question open as "Needs you" for the rest of
   * the run, although answering it can no longer change anything.
   */
  private emitAskClosed(ask: SchedulerAsk, resolution: string): void {
    const wasRaised =
      this._confirmedBlockedAsks.has(ask.askId) ||
      this._inFlightBlockedAsks.has(ask.askId);
    this._confirmedBlockedAsks.delete(ask.askId);
    this._inFlightBlockedAsks.delete(ask.askId);
    if (!this._emit || !wasRaised) {
      return;
    }
    const envelope: EventEnvelope = {
      runId: this._runId,
      seq: this.nextSeq(),
      ts: this._now(),
      kind: "ask.answered",
      actor: this._actor,
      taskId: ask.taskId,
      data: {
        askId: ask.askId,
        taskId: ask.taskId,
        answer: resolution,
        resolved: true,
        closed: true,
        auto: true,
        refs: [],
      },
    };
    this.writeAskClosedEvent(envelope, 0);
  }

  /**
   * Writes an ask-close event, retrying a failed write twice: without it the run
   * view keeps showing a question that is already resolved in memory.
   */
  private writeAskClosedEvent(envelope: EventEnvelope, attempt: number): void {
    const retry = (): void => {
      if (attempt >= 2) return;
      const timer = setTimeout(() => this.writeAskClosedEvent(envelope, attempt + 1), 25);
      if (typeof (timer as any).unref === "function") {
        (timer as any).unref();
      }
    };
    try {
      const res = this._emit?.(envelope);
      if (res && typeof (res as Promise<unknown>).then === "function") {
        (res as Promise<unknown>).then(undefined, retry);
      }
    } catch {
      retry();
    }
  }

  /**
   * Settles a blocked-task ask the Owner answered without changing any task
   * state, and keeps the same question from being raised again for that
   * task/dependency pair. Used when the answer ("re-plan" while the dependency
   * is still failed) is carried out by the orchestrator's Necromancer re-plan,
   * which supersedes the failed dependency and rewires the blocked task itself.
   */
  public acknowledgeBlockedAsk(askId: string, resolution: string): SchedulerAsk {
    const ask = this._asks.find((a) => a.askId === askId);
    if (!ask) {
      throw new Error(`Ask not found: ${askId}`);
    }
    if (ask.resolved) {
      throw new Error(`Ask already resolved: ${askId}`);
    }
    ask.resolved = true;
    ask.resolution = resolution;
    this._confirmedBlockedAsks.delete(askId);
    this._inFlightBlockedAsks.delete(askId);
    if (ask.blockedByTaskId) {
      this._acknowledgedBlockedPairs.add(`${ask.taskId}|${ask.blockedByTaskId}`);
    }
    return ask;
  }

  /** Unresolved asks the Scheduler raised for tasks blocked behind a failed dependency. */
  public getOpenBlockedAsks(): SchedulerAsk[] {
    return this._asks.filter(
      (a) => !a.resolved && typeof a.blockedByTaskId === "string"
    );
  }

  /**
   * Closes every open blocked-task ask (the run is about to drain and nothing
   * waits on the answer any more), emitting a close event for each.
   */
  public closeOpenBlockedAsks(resolution: string): SchedulerAsk[] {
    const closed: SchedulerAsk[] = [];
    for (const ask of this.getOpenBlockedAsks()) {
      ask.resolved = true;
      ask.resolution = resolution;
      this.emitAskClosed(ask, resolution);
      closed.push(ask);
    }
    return closed;
  }

  /**
   * True when the dependency a blocked ask names is still failed, abandoned or
   * skipped and the asking task still depends on it.
   */
  public isBlockedAskDependencyFailed(askId: string): boolean {
    const ask = this._asks.find((a) => a.askId === askId);
    if (!ask || !ask.blockedByTaskId) return false;
    const dep = this._taskMap.get(ask.blockedByTaskId);
    const task = this._taskMap.get(ask.taskId);
    return (
      dep !== undefined &&
      task !== undefined &&
      (dep.state === "failed" || dep.state === "abandoned" || dep.state === "skipped") &&
      task.dependencies.includes(ask.blockedByTaskId)
    );
  }

  public getAsks(): SchedulerAsk[] {
    return [...this._asks];
  }

  public getPendingAsks(): SchedulerAsk[] {
    return this._asks.filter((a) => !a.resolved);
  }

  /**
   * Responds to an ask raised for a blocked task.
   * Options: "re-plan" (unblock task to ready), "skip" (skip task), "stop" (halt run).
   */
  public answerAsk(askId: string, answer: "re-plan" | "skip" | "stop"): void {
    const ask = this._asks.find((a) => a.askId === askId);
    if (!ask) {
      throw new Error(`Ask not found: ${askId}`);
    }
    if (ask.resolved) {
      throw new Error(`Ask already resolved: ${askId}`);
    }

    ask.resolved = true;
    ask.resolution = answer;

    if (answer === "re-plan") {
      this.replanDependency(ask.taskId);
    } else if (answer === "skip") {
      this.skipTask(ask.taskId, "User elected to skip blocked task");
    } else if (answer === "stop") {
      this.requestStop("User requested stop in response to blocked task ask");
    }
  }

  // ---------------------------------------------------------------------------
  // Model Tier Helpers (Requirement 23.15)
  // ---------------------------------------------------------------------------

  /**
   * Returns assigned model tier ID per Requirement 23.15:
   * Claude Opus 5.5 if task marked hard: yes, Sonnet 5.5 otherwise.
   */
  public getModelTier(taskId: string): AllowedModelId {
    const task = this.requireTask(taskId);
    return task.modelTier;
  }

  public getModelTierName(taskId: string): ModelTier {
    const task = this.requireTask(taskId);
    return task.modelTierName;
  }

  // ---------------------------------------------------------------------------
  // Summary & Utilities
  // ---------------------------------------------------------------------------

  public getSummary(): SchedulerSummary {
    const counts: Record<TaskState, number> = {
      pending: 0,
      ready: 0,
      running: 0,
      in_review: 0,
      rejected: 0,
      merged: 0,
      failed: 0,
      abandoned: 0,
      skipped: 0,
      blocked: 0,
    };

    for (const t of this._tasks) {
      counts[t.state] = (counts[t.state] ?? 0) + 1;
    }

    return {
      total: this._tasks.length,
      pending: counts.pending,
      ready: counts.ready,
      running: counts.running,
      inReview: counts.in_review,
      rejected: counts.rejected,
      merged: counts.merged,
      failed: counts.failed,
      abandoned: counts.abandoned,
      skipped: counts.skipped,
      blocked: counts.blocked,
      allTerminal: this.isAllTerminal(),
      stopRequested: this._stopRequested,
      budgetExceeded: this._budgetExceeded,
      liveCount: this.getLiveSkeletonsCount(),
      availableSlots: this.getAvailableSlots(),
      concurrencyLimit: this.getEffectiveLimit(),
    };
  }

  private isTerminalState(state: TaskState): boolean {
    return (TERMINAL_TASK_STATES as readonly string[]).includes(state);
  }

  private isOpenState(state: TaskState): boolean {
    return (OPEN_TASK_STATES as readonly string[]).includes(state);
  }

  private requireTask(taskId: string): ScheduledTask {
    const task = this._taskMap.get(taskId);
    if (!task) {
      throw new Error(`Task '${taskId}' not found in scheduler`);
    }
    return task;
  }

  private nextSeq(): number {
    return this._seq++;
  }

  private transitionTask(
    task: ScheduledTask,
    newState: TaskState,
    metadata?: { reason?: string; actor?: string }
  ): void {
    if (task.state === newState) {
      return;
    }

    const previousState = task.state;

    // Transition whitelist from design.md state machine
    const allowed = VALID_TASK_TRANSITIONS[previousState];
    if (!allowed || !allowed.includes(newState)) {
      throw new Error(
        `Invalid task state transition from '${previousState}' to '${newState}'`
      );
    }

    task.previousState = previousState;
    task.state = newState;

    this.emitTaskStateEvent(task, newState, previousState, metadata);
  }

  /**
   * Emits a task.state event envelope for the given task. Used by
   * transitionTask and by the ordered apply/compensate paths in applyMerged.
   */
  private emitTaskStateEvent(
    task: ScheduledTask,
    state: TaskState,
    previousState: TaskState | undefined,
    metadata?: { reason?: string; actor?: string },
    onAsyncReject?: (err: unknown) => void
  ): Promise<void> | undefined {
    if (!this._emit) {
      return undefined;
    }

    const envelope: EventEnvelope = {
      runId: this._runId,
      seq: this.nextSeq(),
      ts: this._now(),
      kind: "task.state",
      actor: metadata?.actor ?? this._actor,
      taskId: task.id,
      attempt: task.attempts,
      data: {
        taskId: task.id,
        state,
        previousState,
        reason: metadata?.reason,
        refs: [],
      },
    };
    try {
      const res = this._emit(envelope);
      if (res && typeof (res as any).then === "function") {
        const p = Promise.resolve(res).then(
          () => undefined,
          (err: unknown) => {
            if (onAsyncReject) {
              try {
                onAsyncReject(err);
              } catch {
                // Ignore secondary rejection error
              }
            }
            throw err;
          }
        );
        p.catch(() => {});
        return p;
      }
      return undefined;
    } catch (err) {
      throw err;
    }
  }
}
