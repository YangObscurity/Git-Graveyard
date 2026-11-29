/**
 * Pipeline error outcome: an unhandled error in executeRunPipeline must finalize
 * the run with outcome "error", write artifacts (with redacted reason), emit run.done once,
 * and resolve handle.promise instead of rejecting.
 */
import assert from "node:assert/strict";
import * as childProcess from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import { createDeathCertificate } from "../../lib/exhume/death-certificate";
import { EventStore, resetDefaultEventStore } from "../../lib/events/event-store";
import { LogStore, resetDefaultLogStore } from "../../lib/events/log-store";
import { GitService } from "../../lib/git/git-service";
import {
  RunOrchestrator,
  resetRunOrchestrator,
  type ExhumeRunnerContext,
  type FinalCheckContext,
  type PlanRunnerContext,
} from "../../lib/orchestrator/run-orchestrator";
import { parsePact } from "../../lib/pact/pact-parser";
import { PactPlannerGrammarError } from "../../lib/pact/pact-planner";
import { RunStore, resetDefaultRunStore } from "../../lib/runs/run-store";
import { RuntimeHost, resetRuntimeHost } from "../../lib/runtime/runtime-host";
import type { WorkerContext } from "../../lib/scheduler/dispatcher";
import { buildVerdictRecord } from "../../lib/warden/warden-review";

function createTestRepo(runId: string): {
  tmpDir: string;
  runsDir: string;
  gitDir: string;
  baseSha: string;
  cleanup: () => void;
} {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `gg-err-outcome-${runId}-`));
  const runsDir = path.join(tmpDir, "runs");
  const gitDir = path.join(runsDir, runId, "git");
  fs.mkdirSync(gitDir, { recursive: true });

  const runGit = (args: string[]): string =>
    childProcess
      .execFileSync("git", args, {
        cwd: gitDir,
        encoding: "utf-8",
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
  runGit(["config", "commit.gpgsign", "false"]);

  fs.writeFileSync(
    path.join(gitDir, "package.json"),
    JSON.stringify({ name: "sample", version: "1.0.0", scripts: { test: "node test.js" } }),
    "utf-8"
  );
  fs.writeFileSync(path.join(gitDir, "test.js"), "process.exit(1);\n", "utf-8");

  runGit(["add", "."]);
  runGit(["commit", "-m", "Initial commit"]);

  const baseSha = runGit(["rev-parse", "HEAD"]);
  runGit(["branch", `graveyard/${runId}`, baseSha]);

  return {
    tmpDir,
    runsDir,
    gitDir,
    baseSha,
    cleanup: () => {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        // best-effort cleanup
      }
    },
  };
}

function createExhumeRunner() {
  return async (ctx: ExhumeRunnerContext) => ({
    healthy: false,
    deathCertificate: createDeathCertificate({
      runId: ctx.runId,
      baseSha: ctx.baseSha,
      install: { step: "install", status: "passed", command: "npm install" },
      build: { step: "build", status: "passed", command: "npm run build" },
      test: { step: "test", status: "failed", command: "npm test", exitCode: 1 },
      failures: [{ step: "test", class: "assertion", message: "Test failed" }],
    }),
    rows: [],
    manifestInspection: {} as any,
    wallClockTimeoutHit: false,
  });
}

describe("RunOrchestrator: pipeline error outcome", () => {
  const cleanups: Array<() => void> = [];
  const hosts: RuntimeHost[] = [];
  const orchestrators: RunOrchestrator[] = [];

  beforeEach(async () => {
    await resetRunOrchestrator();
    await resetRuntimeHost({ closeStores: true });
    resetDefaultEventStore();
    resetDefaultRunStore();
    resetDefaultLogStore();
  });

  afterEach(async () => {
    for (const orch of orchestrators.splice(0)) {
      try {
        await orch.shutdown();
      } catch {}
    }
    for (const host of hosts.splice(0)) {
      try {
        await host.stop({ closeStores: true });
      } catch {}
    }
    for (const fn of cleanups.splice(0)) {
      fn();
    }
  });

  it("finalizes with outcome error, emits one run.done, writes report naming the redacted reason, and resolves handle.promise when planRunner throws", async () => {
    const runId = "run-plan-error-01";
    const repo = createTestRepo(runId);
    cleanups.push(repo.cleanup);

    const eventStore = new EventStore(path.join(repo.tmpDir, "events.db"));
    const runStore = new RunStore(path.join(repo.tmpDir, "runs.db"));
    const logStore = new LogStore({ dir: path.join(repo.tmpDir, "logs") });
    const host = new RuntimeHost({
      skipReconcile: true,
      eventStore,
      runStore,
      logStore,
      closeStoresOnShutdown: true,
    });
    hosts.push(host);

    const gitService = new GitService({ runsDir: repo.runsDir });

    runStore.createRun({
      runId,
      url: "https://github.com/git-graveyard/example-repo",
      sha: repo.baseSha,
      phase: "queued",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    const secretToken = "ghp_abcdefghijklmnopqrstuvwxyz123456";
    const failureReason =
      "Planner produced unparseable Pact: [line 3] Task T1 depends on missing task ID: 'T0'";

    const orchestrator = new RunOrchestrator({
      host,
      gitService,
      runsDir: repo.runsDir,
      autoApprovePact: true,
      exhumeRunner: createExhumeRunner(),
      planRunner: async () => {
        throw new PactPlannerGrammarError(`${failureReason} token=${secretToken}`);
      },
    });
    orchestrators.push(orchestrator);

    const handle = orchestrator.startRun(runId);
    const result = await handle.promise;

    assert.equal(result.outcome, "error");
    assert.equal(handle.getPhase(), "done");
    assert.equal(handle.finalizeResult?.outcome, "error");

    const storedRun = runStore.getRun(runId);
    assert.equal(storedRun?.phase, "done");
    assert.equal(storedRun?.outcome, "error");

    const events = eventStore.getEvents(runId);
    const doneEvents = events.filter((e) => e.kind === "run.done");
    assert.equal(doneEvents.length, 1, "exactly one run.done event must be emitted");
    assert.equal((doneEvents[0].data as Record<string, unknown>).outcome, "error");

    const reportMdPath = path.join(repo.runsDir, runId, "artifacts", "report.md");
    assert.ok(fs.existsSync(reportMdPath), "report.md must exist");
    const reportMd = fs.readFileSync(reportMdPath, "utf-8");
    assert.ok(reportMd.includes("- **Outcome:** error"));
    assert.ok(
      reportMd.includes(failureReason),
      "report.md must name the error reason"
    );
    assert.ok(
      !reportMd.includes(secretToken),
      "secret token in error reason must be redacted"
    );
  });

  it("does not finalize twice if an error occurs after the run already reached done", async () => {
    const runId = "run-already-done-02";
    const repo = createTestRepo(runId);
    cleanups.push(repo.cleanup);

    const eventStore = new EventStore(path.join(repo.tmpDir, "events.db"));
    const runStore = new RunStore(path.join(repo.tmpDir, "runs.db"));
    const logStore = new LogStore({ dir: path.join(repo.tmpDir, "logs") });
    const host = new RuntimeHost({
      skipReconcile: true,
      eventStore,
      runStore,
      logStore,
      closeStoresOnShutdown: true,
    });
    hosts.push(host);

    const gitService = new GitService({ runsDir: repo.runsDir });

    runStore.createRun({
      runId,
      url: "https://github.com/git-graveyard/example-repo",
      sha: repo.baseSha,
      phase: "queued",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    // Simulate a late failure in runStore.updateRun right when phase is set to "done"
    const origUpdateRun = runStore.updateRun.bind(runStore);
    runStore.updateRun = ((id: string, patch: any) => {
      if (patch?.phase === "done") {
        throw new Error("Transient store failure after finalizeRun");
      }
      return origUpdateRun(id, patch);
    }) as typeof runStore.updateRun;

    const orchestrator = new RunOrchestrator({
      host,
      gitService,
      runsDir: repo.runsDir,
      autoApprovePact: true,
      exhumeRunner: createExhumeRunner(),
      planRunner: async (ctx: PlanRunnerContext) => {
        const markdown =
          "- [ ] T1. Fix failing test\n" +
          "  - role: soul-stitcher\n" +
          "  - depends:\n" +
          "  - files: test.js\n" +
          "  - accept: npm test\n" +
          "  - hard: no\n" +
          "  - rules: M1\n";
        const parsed = parsePact(markdown);
        return {
          ok: true as const,
          draftId: `pact-${ctx.runId}-v1`,
          sha256: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
          markdown,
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
      },
      workerRunner: async (ctx: WorkerContext) => {
        fs.writeFileSync(path.join(ctx.worktreeDir, "test.js"), "process.exit(0);\n", "utf-8");
        childProcess.execFileSync("git", ["add", "test.js"], { cwd: ctx.worktreeDir });
        childProcess.execFileSync("git", ["commit", "-m", "Fix test"], { cwd: ctx.worktreeDir });
        return { ok: true, taskId: ctx.taskId, worktreeDir: ctx.worktreeDir };
      },
      wardenRunner: async (ctx) =>
        buildVerdictRecord(ctx.candidateSha, {
          diff: ctx.diff,
          candidateSha256: ctx.candidateSha256,
          tree: ctx.candidateTree,
          install: { ok: true, ref: "cmd:install" },
          build: { ok: true, ref: "cmd:build" },
          accept: { ok: true, ref: "cmd:accept", exitCode: 0 },
          tests: { ok: true, ref: "cmd:tests" },
          noTestWeakening: true,
        }),
      finalCheckRunner: async (_ctx: FinalCheckContext) => ({
        ok: true,
        passed: true,
        installPassed: true,
        buildPassed: true,
        testsPassed: true,
        hasTests: true,
      }),
    });
    orchestrators.push(orchestrator);

    const handle = orchestrator.startRun(runId);
    const result = await handle.promise;

    assert.equal(result.outcome, "resurrected");
    assert.equal(handle.getPhase(), "done");

    const doneEvents = eventStore.getEvents(runId, { kind: "run.done" });
    assert.equal(doneEvents.length, 1, "must not emit run.done twice");
    assert.equal((doneEvents[0].data as Record<string, unknown>).outcome, "resurrected");
  });
});
