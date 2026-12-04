// Bounded re-plan: Scheduler.addTasks validation, supersede-on-merge, and the
// end-to-end re-plan flow with a fake Planner/Warden.
import assert from "node:assert/strict";
import * as childProcess from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import { Scheduler } from "../../lib/scheduler/scheduler";
import { TaskDispatcher } from "../../lib/scheduler/dispatcher";
import type { PactTask } from "../../lib/pact/pact-parser";
import { parsePact } from "../../lib/pact/pact-parser";
import { GitService } from "../../lib/git/git-service";
import { buildVerdictRecord } from "../../lib/warden/warden-review";
import {
  RunOrchestrator,
  resetRunOrchestrator,
  type ExhumeRunnerContext,
  type PlanRunnerContext,
  type FinalCheckContext,
  type RunExecutionHandle,
} from "../../lib/orchestrator/run-orchestrator";
import { RuntimeHost, resetRuntimeHost } from "../../lib/runtime/runtime-host";
import { RunStore, resetDefaultRunStore } from "../../lib/runs/run-store";
import { EventStore, resetDefaultEventStore } from "../../lib/events/event-store";
import { LogStore, resetDefaultLogStore } from "../../lib/events/log-store";
import { createDeathCertificate } from "../../lib/exhume/death-certificate";
import type { WorkerContext, WardenReviewContext } from "../../lib/scheduler/dispatcher";

function makeTask(over: Partial<PactTask> & { id: string }): PactTask {
  return {
    title: over.id,
    role: "soul-stitcher",
    dependencies: [],
    depends: [],
    dependsOn: [],
    files: ["tests/test_x.py"],
    filesInScope: ["tests/test_x.py"],
    acceptanceCommand: "python -m unittest discover -s tests",
    accept: "python -m unittest discover -s tests",
    hard: false,
    hardFlag: false,
    hardRaw: "no",
    rules: ["M2"],
    ruleIds: ["M2"],
    line: 1,
    ...over,
  } as PactTask;
}

const APPROVE_T1 = {
  verdict: { verdict: "approve", candidateSha256: "a".repeat(64), checks: {} },
  candidateSha: "a".repeat(64),
  candidateSha256: "a".repeat(64),
  diff: "diff --git a/setup.py b/setup.py\n",
  gitMerge: {
    candidateSha: "a".repeat(64),
    integrationHeadSha: "b".repeat(64),
    ancestorVerified: true,
  },
} as any;

describe("Scheduler.addTasks: validation", () => {
  it("rejects a duplicate id, unknown dependency, path outside repo, and bad role", () => {
    const scheduler = new Scheduler({
      tasks: [makeTask({ id: "T1", role: "bonesetter", files: ["setup.py"] })],
      approvedTaskIds: ["T1"],
    });

    const result = scheduler.addTasks([
      makeTask({ id: "T1" }), // duplicate
      makeTask({ id: "T2", dependencies: ["T9"] }), // unknown dependency
      makeTask({ id: "T3", files: ["../escape.py"] }), // path outside repo
      makeTask({ id: "T4", role: "necromancer" as any }), // bad role
    ]);

    assert.equal(result.added.length, 0);
    assert.equal(result.rejected.length, 4);
    const reasons = result.rejected.map((r) => r.reason).join("\n");
    assert.match(reasons, /Duplicate task id 'T1'/);
    assert.match(reasons, /unknown task 'T9'/);
    assert.match(reasons, /outside the repository/);
    assert.match(reasons, /Invalid role/);
  });

  it("appends a valid task as ready when its dependency is already merged", () => {
    const scheduler = new Scheduler({
      tasks: [makeTask({ id: "T1", role: "bonesetter", files: ["setup.py"] })],
      approvedTaskIds: ["T1"],
    });
    scheduler.dispatchTask("T1");
    scheduler.markInReview("T1");
    (scheduler as any).applyMerged("T1", APPROVE_T1);
    assert.equal(scheduler.getTask("T1")!.state, "merged");

    const result = scheduler.addTasks([makeTask({ id: "T2", dependencies: ["T1"] })]);
    assert.equal(result.added.length, 1);
    assert.equal(result.rejected.length, 0);
    assert.equal(scheduler.getTask("T2")!.state, "ready");
    assert.ok(scheduler.getApprovedTaskIds()!.has("T2"));
  });

  it("moves a failed task to skipped 'Superseded by T3' once the superseding task merges", () => {
    const scheduler = new Scheduler({
      tasks: [makeTask({ id: "T1", role: "bonesetter", files: ["setup.py"] })],
      approvedTaskIds: ["T1"],
    });
    scheduler.dispatchTask("T1");
    scheduler.markInReview("T1");
    (scheduler as any).applyMerged("T1", APPROVE_T1);

    scheduler.addTasks([makeTask({ id: "T2", dependencies: ["T1"] })]);
    scheduler.failTask("T2", "boom");
    assert.equal(scheduler.getTask("T2")!.state, "failed");

    scheduler.addTasks([
      makeTask({ id: "T3", dependencies: ["T1"], supersedes: "T2" }),
    ]);
    scheduler.dispatchTask("T3");
    scheduler.markInReview("T3");
    (scheduler as any).applyMerged("T3", {
      verdict: { verdict: "approve", candidateSha256: "c".repeat(64), checks: {} },
      candidateSha: "c".repeat(64),
      candidateSha256: "c".repeat(64),
      diff: "diff --git a/tests/test_x.py b/tests/test_x.py\n",
      gitMerge: {
        candidateSha: "c".repeat(64),
        integrationHeadSha: "b".repeat(64),
        ancestorVerified: true,
      },
    } as any);

    assert.equal(scheduler.getTask("T2")!.state, "skipped");
    assert.equal(scheduler.getTask("T2")!.rejectionReason, "Superseded by T3");
  });

  it("unblocks a task blocked behind the replaced one, rewired to its replacement", () => {
    // pyfin attempt 9: T2 failed, T3 (depends on T2) blocked; T4 supersedes T2
    // and merged, but T3 stayed blocked and never ran.
    const scheduler = new Scheduler({
      tasks: [
        makeTask({ id: "T1", role: "bonesetter", files: ["requirements.txt"] }),
        makeTask({ id: "T2", role: "bonesetter", files: ["setup.py"], dependencies: ["T1"] }),
        makeTask({ id: "T3", dependencies: ["T1", "T2"] }),
      ],
      approvedTaskIds: ["T1", "T2", "T3"],
    });
    scheduler.dispatchTask("T1");
    scheduler.markInReview("T1");
    (scheduler as any).applyMerged("T1", APPROVE_T1);
    scheduler.failTask("T2", "boom");
    assert.equal(scheduler.getTask("T3")!.state, "blocked");

    scheduler.addTasks([
      makeTask({ id: "T4", role: "bonesetter", files: ["setup.py"], dependencies: ["T1"], supersedes: "T2" }),
    ]);
    scheduler.dispatchTask("T4");
    scheduler.markInReview("T4");
    (scheduler as any).applyMerged("T4", {
      ...APPROVE_T1,
      diff: "diff --git a/setup.py b/setup.py\n",
    });

    assert.equal(scheduler.getTask("T2")!.state, "skipped");
    assert.deepEqual(scheduler.getTask("T3")!.dependencies, ["T1", "T4"]);
    assert.equal(scheduler.getTask("T3")!.state, "ready");
  });

  it("waits until every replacement of a failed task has merged", () => {
    const scheduler = new Scheduler({
      tasks: [makeTask({ id: "T1", role: "bonesetter", files: ["setup.py"] })],
      approvedTaskIds: ["T1"],
    });
    scheduler.failTask("T1", "boom");
    scheduler.addTasks([
      makeTask({ id: "T2", files: ["setup.py"], supersedes: "T1" }),
      makeTask({ id: "T3", supersedes: "T1" }),
    ]);
    scheduler.dispatchTask("T2");
    scheduler.markInReview("T2");
    (scheduler as any).applyMerged("T2", APPROVE_T1);
    assert.equal(scheduler.getTask("T1")!.state, "failed");
  });
});

describe("TaskDispatcher: kill/stop never re-plans", () => {
  it("does not invoke onBeforeComplete when a stop is requested", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "replan-stop-"));
    try {
      const scheduler = new Scheduler({
        tasks: [makeTask({ id: "T1", role: "bonesetter", files: ["setup.py"] })],
        approvedTaskIds: ["T1"],
      });
      scheduler.failTask("T1", "boom");
      scheduler.requestStop("test stop");

      let hookCalled = false;
      const dispatcher = new TaskDispatcher({
        runId: "run-stop",
        scheduler,
        gitService: new GitService({ runsDir: tmpDir }),
        onBeforeComplete: () => {
          hookCalled = true;
          return true;
        },
      });

      const result = await dispatcher.run();
      assert.equal(result.status, "stopped");
      assert.equal(hookCalled, false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

interface TestRepoContext {
  tmpDir: string;
  gitDir: string;
  runId: string;
  baseSha: string;
  runsDir: string;
}

function createTestRepo(runId: string): TestRepoContext {
  const tmpDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "replan-flow-" + runId + "-")
  );
  const runsDir = path.join(tmpDir, "runs");
  const gitDir = path.join(runsDir, runId, "git");
  fs.mkdirSync(gitDir, { recursive: true });

  const runGit = (args: string[]): string =>
    childProcess
      .execFileSync("git", args, {
        cwd: gitDir,
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          LANG: "C.UTF-8",
          HOME: tmpDir,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_TERMINAL_PROMPT: "0",
        } as unknown as NodeJS.ProcessEnv,
      })
      .trim();

  runGit(["init", "--initial-branch=main", "."]);
  runGit(["config", "user.name", "Test Runner"]);
  runGit(["config", "user.email", "runner@example.test"]);
  fs.writeFileSync(
    path.join(gitDir, "package.json"),
    JSON.stringify({ name: "pyfin", version: "1.0.0", scripts: { test: "node test.js" } }, null, 2),
    "utf8"
  );
  fs.writeFileSync(path.join(gitDir, "test.js"), "process.exit(0);\n", "utf8");
  fs.writeFileSync(path.join(gitDir, "base.txt"), "base\n", "utf8");
  runGit(["add", "."]);
  runGit(["commit", "-m", "Initial commit"]);
  const baseSha = runGit(["rev-parse", "HEAD"]);
  runGit(["branch", `graveyard/${runId}`, baseSha]);

  return { tmpDir, gitDir, runId, baseSha, runsDir };
}

const INITIAL_PACT = `- [ ] T1. Pin numpy/scipy
  - role: bonesetter
  - depends:
  - files: setup.py
  - accept: python -m unittest discover -s tests
  - hard: no
  - rules: M1

- [ ] T2. Fix pyfin tests
  - role: soul-stitcher
  - depends: T1
  - files: setup.py
  - accept: python -m unittest discover -s tests
  - hard: no
  - rules: M2
`;

const REPLAN_PACT = `- [ ] T3. Rewrite deprecated assertions
  - role: soul-stitcher
  - depends: T1
  - files: tests/test_pyfin.py
  - accept: python -m unittest discover -s tests
  - hard: no
  - rules: M2
  - supersedes: T2
`;

const ASSERT_ERROR =
  "AttributeError: 'TestPyfin' object has no attribute 'assertEquals'";

const tmpDirs: string[] = [];
const activeHosts: RuntimeHost[] = [];
const activeOrchestrators: RunOrchestrator[] = [];
let runCounter = 0;

interface FlowOptions {
  maxReplans?: number;
  t3Fails?: boolean;
  /** Adds T4 (depends on T2) so T2's failure blocks a task and raises a question. */
  withDependent?: boolean;
  blockedAskWaitMs?: number;
  /** Answer given to the first blocked-task question, once it is raised. */
  ownerAnswer?: string;
  /** Adds T5 (no dependencies) that always fails, after T2 in Pact order. */
  withUnrelatedFailure?: boolean;
  /** Extra text appended to T2's failure reason (for example, a file its fix needs). */
  t2ReasonSuffix?: string;
}

const UNRELATED_FAILING_TASK = `
- [ ] T5. Unrelated cleanup
  - role: soul-stitcher
  - depends:
  - files: docs/t5.txt
  - accept: python -m unittest discover -s tests
  - hard: no
  - rules: M2
`;

const DEPENDENT_TASK = `
- [ ] T4. Document the fix
  - role: soul-stitcher
  - depends: T2
  - files: docs/t4.txt
  - accept: python -m unittest discover -s tests
  - hard: no
  - rules: M2
`;

interface FlowResult {
  events: Array<{ kind: string; data: any }>;
  outcome: string;
  handle: RunExecutionHandle;
  replanPrompts: string[];
  replanCount: number;
  scheduler: Scheduler | undefined;
}

async function runReplanFlow(opts: FlowOptions): Promise<FlowResult> {
  const runId = `run-replan-${runCounter++}`;
  const repoCtx = createTestRepo(runId);
  tmpDirs.push(repoCtx.tmpDir);

  const eventStore = new EventStore(path.join(repoCtx.tmpDir, "events.db"));
  const runStore = new RunStore(path.join(repoCtx.tmpDir, "runs.db"));
  const logStore = new LogStore({ dir: path.join(repoCtx.tmpDir, "logs") });
  const host = new RuntimeHost({
    skipReconcile: true,
    eventStore,
    runStore,
    logStore,
    closeStoresOnShutdown: true,
  });
  activeHosts.push(host);
  const gitService = new GitService({ runsDir: repoCtx.runsDir });

  runStore.createRun({
    runId,
    url: "https://github.com/git-graveyard/pyfin",
    sha: repoCtx.baseSha,
    phase: "queued",
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });

  const replanPrompts: string[] = [];
  let replanCount = 0;

  const exhumeRunner = async (ctx: ExhumeRunnerContext) => ({
    healthy: false,
    deathCertificate: createDeathCertificate({
      runId: ctx.runId,
      baseSha: ctx.baseSha,
      install: { step: "install", status: "passed", command: "pip install" },
      build: { step: "build", status: "passed", command: "python -m build" },
      test: { step: "test", status: "failed", command: "python -m unittest", exitCode: 1 },
      failures: [{ step: "test", class: "test_failure", message: "tests fail" }],
    }),
    rows: [],
    manifestInspection: {} as any,
    wallClockTimeoutHit: false,
  });

  const planRunner = async (ctx: PlanRunnerContext) => {
    if (ctx.isRevision) {
      replanCount++;
      replanPrompts.push(ctx.revisionPrompt ?? ctx.feedback ?? "");
      const parsed = parsePact(REPLAN_PACT, {
        allowSupersedes: true,
        existingTaskIds: ctx.coverageTasks?.map((t) => t.id),
      });
      return {
        ok: true as const,
        draftId: `pact-${ctx.runId}-v2`,
        sha256: "2".repeat(64),
        markdown: REPLAN_PACT,
        tasks: parsed.tasks,
        version: 2,
        coverage: {
          ok: true,
          covered: true,
          coveredFailures: [],
          uncoveredFailures: [],
          missingFailures: [],
        },
      };
    }
    const initialPact =
      (opts.withDependent ? INITIAL_PACT + DEPENDENT_TASK : INITIAL_PACT) +
      (opts.withUnrelatedFailure ? UNRELATED_FAILING_TASK : "");
    const parsed = parsePact(initialPact);
    return {
      ok: true as const,
      draftId: `pact-${ctx.runId}-v1`,
      sha256: "1".repeat(64),
      markdown: initialPact,
      tasks: parsed.tasks,
      version: 1,
      coverage: {
        ok: true,
        covered: true,
        coveredFailures: [],
        uncoveredFailures: [],
        missingFailures: [],
      },
    };
  };

  const workerRunner = async (ctx: WorkerContext) => {
    if (ctx.taskId === "T2") {
      const logRef = `log-t2-${ctx.taskId}-${Date.now()}`;
      logStore.storeCommandOutput({
        logRef,
        runId,
        merged: `${ASSERT_ERROR}\n  File "tests/test_pyfin.py", line 12\n    self.assertEquals(a, b)`,
        exitCode: 1,
      });
      await ctx.emitEvent({
        runId,
        kind: "command.result",
        actor: "soul-stitcher",
        taskId: ctx.taskId,
        data: { logRef, exitCode: 1, status: "failed", refs: [`cmd:${logRef}`] },
      });
      return {
        ok: false,
        taskId: ctx.taskId,
        reason: ASSERT_ERROR + (opts.t2ReasonSuffix ?? ""),
      };
    }
    if (ctx.taskId === "T5") {
      return { ok: false, taskId: ctx.taskId, reason: "unrelated failure" };
    }
    if (ctx.taskId === "T3" && opts.t3Fails) {
      return { ok: false, taskId: ctx.taskId, reason: "still failing" };
    }
    const rel =
      ctx.taskId === "T3"
        ? "tests/test_pyfin.py"
        : ctx.taskId === "T4"
        ? "docs/t4.txt"
        : "setup.py";
    const filePath = path.join(ctx.worktreeDir, rel);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const body =
      ctx.taskId === "T3"
        ? "import unittest\n\nclass TestPyfin(unittest.TestCase):\n    def test_ok(self):\n        self.assertEqual(1, 1)\n"
        : "VERSION = '1.0'\n";
    fs.writeFileSync(filePath, body, "utf8");
    childProcess.execFileSync("git", ["add", rel], { cwd: ctx.worktreeDir });
    childProcess.execFileSync(
      "git",
      ["-c", "commit.gpgsign=false", "commit", "-m", ctx.taskId],
      {
        cwd: ctx.worktreeDir,
      }
    );
    return { ok: true, taskId: ctx.taskId, worktreeDir: ctx.worktreeDir };
  };

  const wardenRunner = async (ctx: WardenReviewContext) =>
    buildVerdictRecord(ctx.candidateSha, {
      diff: ctx.diff,
      candidateSha256: ctx.candidateSha256,
      tree: ctx.candidateTree,
      install: { ok: true, ref: "cmd:install" },
      build: { ok: true, ref: "cmd:build" },
      accept: { ok: true, ref: "cmd:accept", exitCode: 0 },
      tests: { ok: true, ref: "cmd:tests" },
      noTestWeakening: true,
    });

  const finalCheckRunner = async (_ctx: FinalCheckContext) => ({
    ok: true,
    passed: true,
    installPassed: true,
    buildPassed: true,
    testsPassed: true,
    hasTests: true,
  });

  const orchestrator = new RunOrchestrator({
    host,
    gitService,
    runsDir: repoCtx.runsDir,
    exhumeRunner,
    planRunner,
    workerRunner,
    wardenRunner,
    finalCheckRunner,
    ...(opts.maxReplans !== undefined ? { maxReplans: opts.maxReplans } : {}),
    ...(opts.blockedAskWaitMs !== undefined ? { blockedAskWaitMs: opts.blockedAskWaitMs } : {}),
  });
  activeOrchestrators.push(orchestrator);

  const handle = orchestrator.startRun(runId);
  let answered = false;
  const answerer = opts.ownerAnswer
    ? setInterval(() => {
        const ask = handle.scheduler?.getOpenBlockedAsks()[0];
        if (!answered && ask) {
          answered = true;
          void orchestrator.answerAsk(runId, ask.askId, opts.ownerAnswer);
        }
      }, 20)
    : undefined;
  const finalResult = await handle.promise.finally(() => {
    if (answerer) clearInterval(answerer);
  });
  return {
    events: eventStore.getEvents(runId).map((e) => ({ kind: e.kind, data: e.data })),
    outcome: finalResult.outcome,
    handle,
    replanPrompts,
    replanCount,
    scheduler: handle.scheduler,
  };
}

describe("RunOrchestrator: bounded re-plan flow", () => {
  beforeEach(async () => {
    await resetRunOrchestrator();
    await resetRuntimeHost({ closeStores: true });
    resetDefaultEventStore();
    resetDefaultRunStore();
    resetDefaultLogStore();
  });

  afterEach(async () => {
    for (const orch of activeOrchestrators.splice(0)) {
      try {
        await orch.shutdown();
      } catch {
        // ignore
      }
    }
    for (const h of activeHosts.splice(0)) {
      try {
        await h.stop({ closeStores: true });
      } catch {
        // ignore
      }
    }
    await resetRunOrchestrator();
    await resetRuntimeHost({ closeStores: true });
    resetDefaultEventStore();
    resetDefaultRunStore();
    resetDefaultLogStore();
    for (const dir of tmpDirs.splice(0)) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  });

  it("re-plans from the failure evidence, merges the added task, and resurrects", async () => {
    const result = await runReplanFlow({});

    assert.equal(result.outcome, "resurrected");
    assert.equal(result.replanCount, 1);
    assert.equal(result.replanPrompts.length, 1);
    assert.match(result.replanPrompts[0], /AttributeError/);
    assert.match(result.replanPrompts[0], /assertEquals/);
    assert.match(result.replanPrompts[0], /supersedes: T2/);

    const t2 = result.scheduler!.getTask("T2")!;
    assert.equal(t2.state, "skipped");
    assert.equal(t2.rejectionReason, "Superseded by T3");
    assert.equal(result.scheduler!.getTask("T3")!.state, "merged");
  });

  it("adds a repository file the failed task's reason names to the replacement task's scope", async () => {
    const result = await runReplanFlow({
      t2ReasonSuffix: " The fix also needs setup.py, which is not in Files in scope.",
    });

    assert.equal(result.replanCount, 1);
    const t3 = result.scheduler!.getTask("T3")!;
    assert.ok(t3.files.includes("setup.py"), `T3 files: ${t3.files.join(", ")}`);
    assert.ok(t3.files.includes("tests/test_pyfin.py"));
    const widened = result.events.find(
      (e) => e.kind === "necromancer.decision" && e.data?.decision === "replan_scope_widened"
    );
    assert.ok(widened);
    assert.deepEqual(widened!.data.files, ["setup.py"]);
    assert.equal(result.outcome, "resurrected");
  });

  it("stays partial when maxReplans is 0 (re-plan disabled)", async () => {
    const result = await runReplanFlow({ maxReplans: 0 });

    assert.equal(result.outcome, "partial");
    assert.equal(result.replanCount, 0);
    assert.equal(result.scheduler!.getTask("T2")!.state, "failed");
  });

  it("an Owner 're-plan' answer to the blocked-task question re-plans and resurrects", async () => {
    const result = await runReplanFlow({
      maxReplans: 0,
      withDependent: true,
      blockedAskWaitMs: 20_000,
      ownerAnswer: "re-plan",
    });

    assert.equal(result.replanCount, 1);
    assert.equal(result.outcome, "resurrected");
    assert.equal(result.scheduler!.getTask("T3")!.state, "merged");
    assert.equal(result.scheduler!.getTask("T4")!.state, "merged");
    assert.deepEqual(result.scheduler!.getTask("T4")!.dependencies, ["T3"]);
    // Asked exactly once; never re-raised after the answer.
    const raised = result.events.filter(
      (e) => e.kind === "ask.raised" && e.data?.taskId === "T4"
    );
    assert.equal(raised.length, 1);
  });

  it("an Owner re-plan targets the dependency named in the question, not the latest failure", async () => {
    const result = await runReplanFlow({
      maxReplans: 0,
      withDependent: true,
      withUnrelatedFailure: true,
      blockedAskWaitMs: 20_000,
      ownerAnswer: "re-plan",
    });

    assert.equal(result.scheduler!.getTask("T5")!.state, "failed");
    const started = result.events.filter((e) => e.kind === "replan.started");
    assert.equal(started.length, 1);
    assert.equal(started[0].data?.taskId, "T2");
    assert.equal(result.scheduler!.getTask("T3")!.state, "merged");
    assert.equal(result.scheduler!.getTask("T4")!.state, "merged");
  });

  it("typed Owner guidance on the blocked-task question reaches the re-plan prompt", async () => {
    const result = await runReplanFlow({
      maxReplans: 0,
      withDependent: true,
      blockedAskWaitMs: 20_000,
      ownerAnswer: "rewrite the deprecated assertEquals calls",
    });

    assert.equal(result.replanCount, 1);
    assert.match(result.replanPrompts[0], /Owner guidance[\s\S]*rewrite the deprecated assertEquals/);
    assert.equal(result.outcome, "resurrected");
  });

  it("closes the blocked-task question instead of leaving it open when nobody answers", async () => {
    const result = await runReplanFlow({
      maxReplans: 0,
      withDependent: true,
      blockedAskWaitMs: 200,
    });

    assert.equal(result.replanCount, 0);
    assert.equal(result.outcome, "partial");
    const raised = result.events.find((e) => e.kind === "ask.raised" && e.data?.taskId === "T4");
    assert.ok(raised);
    const closed = result.events.find(
      (e) => e.kind === "ask.answered" && e.data?.askId === raised!.data.askId && e.data?.closed
    );
    assert.ok(closed, "the unanswered question must be closed with an event");
  });

  it("does not re-plan a second failure after the budget is used up", async () => {
    const result = await runReplanFlow({ t3Fails: true });

    // One re-plan only (budget 1); the second failure (T3) does not re-plan again.
    assert.equal(result.replanCount, 1);
    assert.equal(result.outcome, "partial");
    assert.equal(result.scheduler!.getTask("T3")!.state, "failed");
  });
});