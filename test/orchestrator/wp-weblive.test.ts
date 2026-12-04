import { describe, it, beforeEach, afterEach } from "node:test";
import * as assert from "node:assert/strict";
import * as childProcess from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  InstaboxDockerBackend,
  requireHousekeepingTimeoutSettings,
} from "../../lib/backend/instabox-docker-backend";
import {
  buildRunNetworkPolicy,
  registerRunNetworkPolicy,
  releaseRunNetworkPolicy,
} from "../../lib/backend/network-policy";
import { EventStore, resetDefaultEventStore } from "../../lib/events/event-store";
import { LogStore, resetDefaultLogStore } from "../../lib/events/log-store";
import { createDeathCertificate } from "../../lib/exhume/death-certificate";
import { GitService } from "../../lib/git/git-service";
import {
  DEFAULT_WEB_MAX_REPLANS,
  RunOrchestrator,
  getRunOrchestrator,
  resetRunOrchestrator,
  resolveWebMaxReplans,
  type ExhumeRunnerContext,
  type FinalCheckContext,
  type PlanRunnerContext,
} from "../../lib/orchestrator/run-orchestrator";
import { parsePact } from "../../lib/pact/pact-parser";
import { renderPact } from "../../lib/pact/pact-renderer";
import { RunStore, resetDefaultRunStore } from "../../lib/runs/run-store";
import {
  DEFAULT_BACKEND_HOUSEKEEPING_TIMEOUT_MS,
  DEFAULT_BACKEND_MAX_TIMEOUT_MS,
  RuntimeHost,
  resetRuntimeHost,
} from "../../lib/runtime/runtime-host";
import type {
  WardenReviewContext,
  WorkerContext,
} from "../../lib/scheduler/dispatcher";
import { buildVerdictRecord } from "../../lib/warden/warden-review";
import {
  GET as getPactRoute,
  POST as pactRoute,
} from "../../app/api/runs/[runId]/pact/route";

interface TestRepoContext {
  tmpDir: string;
  runsDir: string;
  gitDir: string;
  baseSha: string;
  runId: string;
}

function createTestRepo(runId: string): TestRepoContext {
  const tmpDir = fs.mkdtempSync(
    path.join(os.tmpdir(), `wp-weblive-${runId}-`)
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
    JSON.stringify(
      { name: "demo", version: "1.0.0", scripts: { test: "node test.js" } },
      null,
      2
    ),
    "utf8"
  );
  fs.writeFileSync(path.join(gitDir, "test.js"), "process.exit(0);\n", "utf8");
  runGit(["add", "."]);
  runGit(["commit", "-m", "Initial commit"]);
  const baseSha = runGit(["rev-parse", "HEAD"]);
  runGit(["branch", `graveyard/${runId}`, baseSha]);

  return { tmpDir, runsDir, gitDir, baseSha, runId };
}

const SINGLE_TASK_PACT = `- [ ] T1. Fix dependency
  - role: bonesetter
  - depends:
  - files: setup.py
  - accept: npm test
  - hard: no
  - rules: M1
`;

const TWO_REPLAN_INITIAL_PACT = `- [ ] T1. Fix setup
  - role: bonesetter
  - depends:
  - files: a.txt
  - accept: npm test
  - hard: no
  - rules: M1

- [ ] T2. Fix module
  - role: soul-stitcher
  - depends:
  - files: b.txt
  - accept: npm test
  - hard: no
  - rules: M1
`;

const REPLAN_V2_PACT = `- [ ] T3. Replace T1
  - role: soul-stitcher
  - depends:
  - files: a.txt
  - accept: npm test
  - hard: no
  - rules: M1
  - supersedes: T1
`;

const REPLAN_V3_PACT = `- [ ] T4. Replace T2
  - role: soul-stitcher
  - depends:
  - files: b.txt
  - accept: npm test
  - hard: no
  - rules: M1
  - supersedes: T2
`;

function makeExhumeRunner(): (ctx: ExhumeRunnerContext) => Promise<any> {
  return async (ctx: ExhumeRunnerContext) => ({
    healthy: false,
    deathCertificate: createDeathCertificate({
      runId: ctx.runId,
      baseSha: ctx.baseSha,
      install: { step: "install", status: "passed", command: "npm install" },
      build: { step: "build", status: "passed", command: "npm run build" },
      test: { step: "test", status: "failed", command: "npm test", exitCode: 1 },
      failures: [{ step: "test", class: "test_failure", message: "tests fail" }],
    }),
    rows: [],
    manifestInspection: {} as any,
    wallClockTimeoutHit: false,
  });
}

function makeWardenRunner(): (ctx: WardenReviewContext) => Promise<any> {
  return async (ctx: WardenReviewContext) =>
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
}

function makeFinalCheckRunner(): (ctx: FinalCheckContext) => Promise<any> {
  return async () => ({
    ok: true,
    passed: true,
    installPassed: true,
    buildPassed: true,
    testsPassed: true,
    hasTests: true,
  });
}

async function waitForPhase(
  getPhase: () => string,
  target: string,
  timeoutMs = 5000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (getPhase() === target) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out waiting for phase '${target}' (last: '${getPhase()}')`);
}

describe("WP-WEBLIVE: web live-run backend timeouts, manual Pact approval, and re-plan budget", () => {
  const tmpDirs: string[] = [];
  const activeHosts: RuntimeHost[] = [];
  const activeOrchestrators: RunOrchestrator[] = [];
  const savedEnv = { ...process.env };

  beforeEach(async () => {
    await resetRunOrchestrator();
    await resetRuntimeHost({ closeStores: true });
    resetDefaultEventStore();
    resetDefaultRunStore();
    resetDefaultLogStore();
    delete process.env.GG_MAX_REPLANS;
    delete process.env.GG_BACKEND_MAX_TIMEOUT_MS;
    delete process.env.GG_BACKEND_HOUSEKEEPING_TIMEOUT_MS;
    delete process.env.BACKEND_MAX_TIMEOUT_MS;
    delete process.env.BACKEND_HOUSEKEEPING_TIMEOUT_MS;
  });

  afterEach(async () => {
    for (const orch of activeOrchestrators.splice(0)) {
      try {
        await orch.shutdown();
      } catch {}
    }
    for (const host of activeHosts.splice(0)) {
      try {
        await host.stop({ closeStores: true });
      } catch {}
    }
    await resetRunOrchestrator();
    await resetRuntimeHost({ closeStores: true });
    resetDefaultEventStore();
    resetDefaultRunStore();
    resetDefaultLogStore();
    for (const dir of tmpDirs.splice(0)) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {}
    }
    process.env = { ...savedEnv };
  });

  it("Item 1: RuntimeHost default options supply backend timeout settings accepted by sandbox creation", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "weblive-rh-"));
    tmpDirs.push(tmpDir);
    const runId = "run-weblive-timeout-01";
    const dockerCalls: Array<{ argv: string[]; timeoutMs?: number }> = [];

    const host = new RuntimeHost({
      skipReconcile: true,
      runStore: new RunStore(path.join(tmpDir, "runs.db")),
      eventStore: new EventStore(path.join(tmpDir, "events.db")),
      logStore: new LogStore({ dir: path.join(tmpDir, "logs") }),
      closeStoresOnShutdown: true,
    });
    activeHosts.push(host);

    assert.ok(host.backend instanceof InstaboxDockerBackend);
    const settings = host.backend.options.settings;
    assert.equal(settings?.maxTimeoutMs, DEFAULT_BACKEND_MAX_TIMEOUT_MS);
    assert.equal(
      settings?.housekeepingTimeoutMs,
      DEFAULT_BACKEND_HOUSEKEEPING_TIMEOUT_MS
    );
    assert.equal(
      requireHousekeepingTimeoutSettings(settings),
      DEFAULT_BACKEND_HOUSEKEEPING_TIMEOUT_MS
    );

    host.backend.runner = async (argv, callOpts) => {
      dockerCalls.push({ argv, timeoutMs: callOpts?.timeoutMs });
      if (argv[0] === "create") {
        return { exitCode: 0, stdout: "cid1234567890ab\n", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };

    registerRunNetworkPolicy(
      buildRunNetworkPolicy(runId, {
        networkName: `gg-net-${runId}`,
        proxyUrl: "http://127.0.0.1:8080",
      })
    );

    try {
      const sandbox = await host.backend.create({
        idempotencyKey: `idem-${runId}`,
        image: `node:22-bookworm@sha256:${"a".repeat(64)}`,
        labels: { "git-graveyard.run-id": runId },
        resources: { diskMiB: 2048 },
      });
      assert.equal(sandbox.containerId, "cid1234567890ab");
      const createCall = dockerCalls.find((c) => c.argv[0] === "create");
      assert.ok(createCall);
      assert.equal(createCall.timeoutMs, DEFAULT_BACKEND_HOUSEKEEPING_TIMEOUT_MS);
    } finally {
      releaseRunNetworkPolicy(runId);
    }
  });

  it("Item 1: RuntimeHost honors GG_BACKEND_MAX_TIMEOUT_MS and GG_BACKEND_HOUSEKEEPING_TIMEOUT_MS env overrides", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "weblive-rh-env-"));
    tmpDirs.push(tmpDir);
    process.env.GG_BACKEND_MAX_TIMEOUT_MS = "900000";
    process.env.GG_BACKEND_HOUSEKEEPING_TIMEOUT_MS = "45000";

    const host = new RuntimeHost({
      skipReconcile: true,
      runStore: new RunStore(path.join(tmpDir, "runs.db")),
      eventStore: new EventStore(path.join(tmpDir, "events.db")),
      logStore: new LogStore({ dir: path.join(tmpDir, "logs") }),
      closeStoresOnShutdown: true,
    });
    activeHosts.push(host);

    assert.ok(host.backend instanceof InstaboxDockerBackend);
    assert.equal(host.backend.options.settings?.maxTimeoutMs, 900000);
    assert.equal(host.backend.options.settings?.housekeepingTimeoutMs, 45000);
  });

  it("Item 2: getRunOrchestrator waits for human Pact approval (excluding wait from wall clock) and approves via Pact route", async () => {
    const runId = "run-weblive-manual-pact";
    const repoCtx = createTestRepo(runId);
    tmpDirs.push(repoCtx.tmpDir);

    const runStore = new RunStore(path.join(repoCtx.tmpDir, "runs.db"));
    const eventStore = new EventStore(path.join(repoCtx.tmpDir, "events.db"));
    const logStore = new LogStore({ dir: path.join(repoCtx.tmpDir, "logs") });
    const host = new RuntimeHost({
      skipReconcile: true,
      runStore,
      eventStore,
      logStore,
      closeStoresOnShutdown: true,
    });
    activeHosts.push(host);
    const gitService = new GitService({ runsDir: repoCtx.runsDir });

    const invite = runStore.createInviteCode({
      code: "weblive-test-invite",
      allowedRunCount: 5,
      caps: { maxMinutes: 30, maxParallel: 2 },
    });
    runStore.createRun({
      runId,
      url: "https://github.com/git-graveyard/demo",
      sha: repoCtx.baseSha,
      phase: "queued",
      inviteCodeHash: invite.codeHash,
      caps: { maxMinutes: 30, maxParallel: 2 },
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    const parsedInitial = parsePact(SINGLE_TASK_PACT);
    const planRunner = async (ctx: PlanRunnerContext) => {
      eventStore.append({
        runId: ctx.runId,
        kind: "pact.drafted",
        actor: "planner",
        data: {
          pactVersion: 1,
          tasks: parsedInitial.tasks,
          markdown: renderPact(parsedInitial.tasks),
          refs: [],
        },
      });
      return {
        ok: true as const,
        draftId: `pact-${ctx.runId}-v1`,
        sha256: "1".repeat(64),
        markdown: SINGLE_TASK_PACT,
        tasks: parsedInitial.tasks,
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
      const target = path.join(ctx.worktreeDir, "setup.py");
      fs.writeFileSync(target, "VERSION = '1.0'\n", "utf8");
      childProcess.execFileSync("git", ["add", "setup.py"], {
        cwd: ctx.worktreeDir,
      });
      childProcess.execFileSync(
        "git",
        ["-c", "commit.gpgsign=false", "commit", "-m", "T1"],
        {
          cwd: ctx.worktreeDir,
        }
      );
      return { ok: true, taskId: ctx.taskId, worktreeDir: ctx.worktreeDir };
    };

    const orchestrator = getRunOrchestrator({
      host,
      gitService,
      runsDir: repoCtx.runsDir,
      exhumeRunner: makeExhumeRunner(),
      planRunner,
      workerRunner,
      wardenRunner: makeWardenRunner(),
      finalCheckRunner: makeFinalCheckRunner(),
    });
    activeOrchestrators.push(orchestrator);

    const handle = orchestrator.startRun(runId);
    await waitForPhase(() => handle.getPhase(), "pact_review");

    // Must remain paused in pact_review with zero pact.approved events until approved
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(handle.getPhase(), "pact_review");
    const preApprovalEvents = eventStore.getEvents(runId, {
      kinds: ["pact.approved"],
    });
    assert.equal(preApprovalEvents.length, 0);

    // Approve through the web Pact API route (same path as "Seal & Approve Pact")
    const req = new Request(`http://test/api/runs/${runId}/pact`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-invite-code": "weblive-test-invite",
      },
      body: JSON.stringify({
        action: "approve",
        approvedTaskIds: ["T1"],
        budget: { maxMinutes: 30, maxParallel: 2 },
      }),
    });
    const res = await pactRoute(req, { params: Promise.resolve({ runId }) });
    assert.equal(res.status, 200);

    const finalResult = await handle.promise;
    assert.equal(finalResult.outcome, "resurrected");

    const approvedEvents = eventStore.getEvents(runId, {
      kinds: ["pact.approved"],
    });
    assert.equal(approvedEvents.length, 1);
    assert.equal(approvedEvents[0].actor, "user");
  });

  // Bounded: the keep-alive handle below would otherwise let a regression
  // that never parks hang the run until the CI job times out.
  it("Item 2: unattended pact_review parks cleanly when pactIdleLimitMs expires and supports resume", { timeout: 60_000 }, async (t) => {
    const runId = "run-weblive-pact-idle";
    const repoCtx = createTestRepo(runId);
    tmpDirs.push(repoCtx.tmpDir);

    const runStore = new RunStore(path.join(repoCtx.tmpDir, "runs.db"));
    const eventStore = new EventStore(path.join(repoCtx.tmpDir, "events.db"));
    const logStore = new LogStore({ dir: path.join(repoCtx.tmpDir, "logs") });
    const host = new RuntimeHost({
      skipReconcile: true,
      runStore,
      eventStore,
      logStore,
      closeStoresOnShutdown: true,
    });
    activeHosts.push(host);
    const gitService = new GitService({ runsDir: repoCtx.runsDir });

    const invite = runStore.createInviteCode({
      code: "weblive-park-invite",
      allowedRunCount: 5,
      caps: { maxMinutes: 30, maxParallel: 2 },
    });
    runStore.createRun({
      runId,
      url: "https://github.com/git-graveyard/demo",
      sha: repoCtx.baseSha,
      phase: "queued",
      inviteCodeHash: invite.codeHash,
      caps: { maxMinutes: 30, maxParallel: 2 },
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    const parsedInitial = parsePact(SINGLE_TASK_PACT);
    let planCalls = 0;
    const orchestrator = getRunOrchestrator({
      host,
      gitService,
      runsDir: repoCtx.runsDir,
      pactIdleLimitMs: 40,
      exhumeRunner: makeExhumeRunner(),
      planRunner: async (ctx) => {
        planCalls += 1;
        eventStore.append({
          runId: ctx.runId,
          kind: "pact.drafted",
          actor: "planner",
          data: {
            pactVersion: 1,
            tasks: parsedInitial.tasks,
            markdown: renderPact(parsedInitial.tasks),
            refs: [],
          },
        });
        return {
          ok: true as const,
          draftId: `pact-${ctx.runId}-v1`,
          sha256: "1".repeat(64),
          markdown: SINGLE_TASK_PACT,
          tasks: parsedInitial.tasks,
          version: 1,
          coverage: {
            ok: true,
            coveredFailures: [],
            uncoveredFailures: [],
          },
        };
      },
      workerRunner: async (ctx) => {
        const target = path.join(ctx.worktreeDir, "setup.py");
        fs.writeFileSync(target, "VERSION = '2.0'\n", "utf8");
        childProcess.execFileSync("git", ["add", "setup.py"], {
          cwd: ctx.worktreeDir,
        });
        childProcess.execFileSync(
          "git",
          ["-c", "commit.gpgsign=false", "commit", "-m", "T1"],
          { cwd: ctx.worktreeDir }
        );
        return { ok: true, taskId: ctx.taskId, worktreeDir: ctx.worktreeDir };
      },
      wardenRunner: makeWardenRunner(),
      finalCheckRunner: makeFinalCheckRunner(),
    });
    activeOrchestrators.push(orchestrator);

    // The Pact idle timer is unref'd by design, so nothing else keeps the
    // event loop alive while the run waits in pact_review. Without this
    // handle the test only passed when an unrelated live handle (e.g. a slow
    // Docker probe) happened to be pending.
    const keepAlive = setInterval(() => {}, 1000);
    t.after(() => clearInterval(keepAlive));

    const handle = orchestrator.startRun(runId);
    const result = await handle.promise;
    assert.equal((result as { outcome?: string }).outcome, "parked");
    assert.equal(runStore.getRun(runId)?.metadata?.isParked, true);
    assert.equal(orchestrator.getQueueSnapshot().active.length, 0);

    // GET /pact reports status="parked" so PactEditor renders Resume screen
    const getRes = await getPactRoute(
      new Request(`http://test/api/runs/${runId}/pact`, { method: "GET" }),
      { params: Promise.resolve({ runId }) }
    );
    assert.equal(getRes.status, 200);
    const getBody = (await getRes.json()) as { status?: string; phase?: string };
    assert.equal(getBody.status, "parked");
    assert.equal(getBody.phase, "parked");

    // Relax idle limit and resume via POST action="resume"
    (orchestrator as any).options.pactIdleLimitMs = 5000;
    const resumeRes = await pactRoute(
      new Request(`http://test/api/runs/${runId}/pact`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-invite-code": "weblive-park-invite",
        },
        body: JSON.stringify({ action: "resume" }),
      }),
      { params: Promise.resolve({ runId }) }
    );
    assert.equal(resumeRes.status, 200);
    const resumeBody = (await resumeRes.json()) as {
      ok?: boolean;
      status?: string;
      requiresReclone?: boolean;
      pactPreserved?: boolean;
    };
    assert.equal(resumeBody.ok, true);
    assert.equal(resumeBody.status, "resumed");
    assert.equal(resumeBody.requiresReclone, true);
    assert.equal(resumeBody.pactPreserved, true);

    // Wait for resumed run to re-enter pact_review without re-running Planner
    let resumedHandle = orchestrator.getActiveRun(runId);
    const waitStart = Date.now();
    while ((!resumedHandle || resumedHandle.getPhase() !== "pact_review") && Date.now() - waitStart < 5000) {
      await new Promise((r) => setTimeout(r, 15));
      resumedHandle = orchestrator.getActiveRun(runId);
    }
    assert.ok(resumedHandle);
    assert.equal(resumedHandle.getPhase(), "pact_review");
    assert.equal(planCalls, 1, "resuming a parked run must reuse its preserved Pact");

    // Approve and verify full resurrection
    const approveRes = await pactRoute(
      new Request(`http://test/api/runs/${runId}/pact`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-invite-code": "weblive-park-invite",
        },
        body: JSON.stringify({
          action: "approve",
          approvedTaskIds: ["T1"],
          budget: { maxMinutes: 30, maxParallel: 2 },
        }),
      }),
      { params: Promise.resolve({ runId }) }
    );
    assert.equal(approveRes.status, 200);
    const finalResult = await resumedHandle.promise;
    assert.equal(finalResult.outcome, "resurrected");
  });

  it("Item 2: CLI-style direct RunOrchestrator({ autoApprovePact: true }) remains auto-approved", async () => {
    const runId = "run-weblive-cli-auto";
    const repoCtx = createTestRepo(runId);
    tmpDirs.push(repoCtx.tmpDir);

    const runStore = new RunStore(path.join(repoCtx.tmpDir, "runs.db"));
    const eventStore = new EventStore(path.join(repoCtx.tmpDir, "events.db"));
    const logStore = new LogStore({ dir: path.join(repoCtx.tmpDir, "logs") });
    const host = new RuntimeHost({
      skipReconcile: true,
      runStore,
      eventStore,
      logStore,
      closeStoresOnShutdown: true,
    });
    activeHosts.push(host);
    const gitService = new GitService({ runsDir: repoCtx.runsDir });

    runStore.createRun({
      runId,
      url: "https://github.com/git-graveyard/demo",
      sha: repoCtx.baseSha,
      phase: "queued",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    const parsedInitial = parsePact(SINGLE_TASK_PACT);
    const orchestrator = new RunOrchestrator({
      host,
      gitService,
      runsDir: repoCtx.runsDir,
      autoApprovePact: true,
      exhumeRunner: makeExhumeRunner(),
      planRunner: async (ctx) => ({
        ok: true as const,
        draftId: `pact-${ctx.runId}-v1`,
        sha256: "1".repeat(64),
        markdown: SINGLE_TASK_PACT,
        tasks: parsedInitial.tasks,
        version: 1,
        coverage: {
          ok: true,
          covered: true,
          coveredFailures: [],
          uncoveredFailures: [],
          missingFailures: [],
        },
      }),
      workerRunner: async (ctx) => {
        fs.writeFileSync(path.join(ctx.worktreeDir, "setup.py"), "X = 1\n", "utf8");
        childProcess.execFileSync("git", ["add", "setup.py"], {
          cwd: ctx.worktreeDir,
        });
        childProcess.execFileSync("git", ["commit", "-m", "T1"], {
          cwd: ctx.worktreeDir,
        });
        return { ok: true, taskId: ctx.taskId, worktreeDir: ctx.worktreeDir };
      },
      wardenRunner: makeWardenRunner(),
      finalCheckRunner: makeFinalCheckRunner(),
    });
    activeOrchestrators.push(orchestrator);

    const result = await orchestrator.startRun(runId).promise;
    assert.equal(result.outcome, "resurrected");
    const approvedEvents = eventStore.getEvents(runId, {
      kinds: ["pact.approved"],
    });
    assert.equal(approvedEvents.length, 1);
    assert.equal(approvedEvents[0].actor, "auto-approver");
  });

  it("Item 3: resolveWebMaxReplans defaults to 2 and clamps GG_MAX_REPLANS to 0..3", () => {
    assert.equal(DEFAULT_WEB_MAX_REPLANS, 2);
    assert.equal(resolveWebMaxReplans(undefined), 2);
    assert.equal(resolveWebMaxReplans(""), 2);
    assert.equal(resolveWebMaxReplans("  "), 2);
    assert.equal(resolveWebMaxReplans("not-a-number"), 2);
    assert.equal(resolveWebMaxReplans("-5"), 0);
    assert.equal(resolveWebMaxReplans("0"), 0);
    assert.equal(resolveWebMaxReplans("1"), 1);
    assert.equal(resolveWebMaxReplans("2"), 2);
    assert.equal(resolveWebMaxReplans("3"), 3);
    assert.equal(resolveWebMaxReplans("9"), 3);
  });

  it("Item 2 & 3: web orchestrator defaults to 2 re-plans and auto-approves re-plan tasks after human initial approval", async () => {
    const runId = "run-weblive-two-replans";
    const repoCtx = createTestRepo(runId);
    tmpDirs.push(repoCtx.tmpDir);

    const runStore = new RunStore(path.join(repoCtx.tmpDir, "runs.db"));
    const eventStore = new EventStore(path.join(repoCtx.tmpDir, "events.db"));
    const logStore = new LogStore({ dir: path.join(repoCtx.tmpDir, "logs") });
    const host = new RuntimeHost({
      skipReconcile: true,
      runStore,
      eventStore,
      logStore,
      closeStoresOnShutdown: true,
    });
    activeHosts.push(host);
    const gitService = new GitService({ runsDir: repoCtx.runsDir });

    runStore.createRun({
      runId,
      url: "https://github.com/git-graveyard/demo",
      sha: repoCtx.baseSha,
      phase: "queued",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    let replanCalls = 0;
    const planRunner = async (ctx: PlanRunnerContext) => {
      if (ctx.isRevision) {
        replanCalls += 1;
        const md = replanCalls === 1 ? REPLAN_V2_PACT : REPLAN_V3_PACT;
        const parsed = parsePact(md, {
          allowSupersedes: true,
          existingTaskIds: ctx.coverageTasks?.map((t) => t.id),
        });
        return {
          ok: true as const,
          draftId: `pact-${ctx.runId}-v${replanCalls + 1}`,
          sha256: String(replanCalls + 1).repeat(64),
          markdown: md,
          tasks: parsed.tasks,
          version: replanCalls + 1,
          coverage: {
            ok: true,
            covered: true,
            coveredFailures: [],
            uncoveredFailures: [],
            missingFailures: [],
          },
        };
      }
      const parsed = parsePact(TWO_REPLAN_INITIAL_PACT);
      return {
        ok: true as const,
        draftId: `pact-${ctx.runId}-v1`,
        sha256: "1".repeat(64),
        markdown: TWO_REPLAN_INITIAL_PACT,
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
      if (ctx.taskId === "T1" || ctx.taskId === "T2") {
        return { ok: false, taskId: ctx.taskId, reason: `${ctx.taskId} failed` };
      }
      const rel = ctx.taskId === "T3" ? "a.txt" : "b.txt";
      fs.writeFileSync(path.join(ctx.worktreeDir, rel), `${ctx.taskId} fixed\n`, "utf8");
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

    const orchestrator = getRunOrchestrator({
      host,
      gitService,
      runsDir: repoCtx.runsDir,
      exhumeRunner: makeExhumeRunner(),
      planRunner,
      workerRunner,
      wardenRunner: makeWardenRunner(),
      finalCheckRunner: makeFinalCheckRunner(),
    });
    activeOrchestrators.push(orchestrator);

    const handle = orchestrator.startRun(runId);
    await waitForPhase(() => handle.getPhase(), "pact_review");
    await orchestrator.approvePact(runId, {
      approvedTaskIds: ["T1", "T2"],
      approvedBy: "user",
    });

    const result = await handle.promise;
    assert.equal(replanCalls, 2);
    assert.equal(result.outcome, "resurrected");
  });
});
