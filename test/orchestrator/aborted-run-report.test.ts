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
  type PlanRunnerContext,
} from "../../lib/orchestrator/run-orchestrator";
import { parsePact } from "../../lib/pact/pact-parser";
import { RunStore, resetDefaultRunStore } from "../../lib/runs/run-store";
import { RuntimeHost, resetRuntimeHost } from "../../lib/runtime/runtime-host";
import type { WorkerContext } from "../../lib/scheduler/dispatcher";

function createTestRepo(runId: string): {
  tmpDir: string;
  runsDir: string;
  gitDir: string;
  baseSha: string;
  cleanup: () => void;
} {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `gg-abort-report-${runId}-`));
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

describe("RunOrchestrator: aborted and cancelled run reports", () => {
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

  it("reports task total 1 and non-zero run.done duration when cancelled during Legion with one rejected task", async () => {
    const runId = "run-cancelled-legion-1";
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

    const exhumeRunner = async (ctx: ExhumeRunnerContext) => ({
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

    const planRunner = async (ctx: PlanRunnerContext) => {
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
    };

    const workerRunner = async (ctx: WorkerContext) => {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 10_000);
        if (ctx.signal) {
          ctx.signal.addEventListener("abort", () => {
            clearTimeout(timer);
            const err = new Error("Aborted");
            err.name = "AbortError";
            reject(err);
          });
        }
      });
    };

    const orchestrator = new RunOrchestrator({
      host,
      gitService,
      runsDir: repo.runsDir,
      autoApprovePact: true,
      exhumeRunner,
      planRunner,
      workerRunner,
    });
    orchestrators.push(orchestrator);

    const handle = orchestrator.startRun(runId);

    // Wait until Legion is active with T1 running, then reject T1 via interrupt and cancel the run.
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearInterval(poll);
        clearTimeout(timeout);
      };
      const poll = setInterval(() => {
        if (
          handle.getPhase() === "legion" &&
          handle.dispatcher &&
          handle.dispatcher.getLiveCount() > 0
        ) {
          settled = true;
          cleanup();
          resolve();
        }
      }, 10);
      const timeout = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error(`Timed out waiting for Legion active task (phase=${handle.getPhase()})`));
      }, 10_000);
      void handle.promise.then(
        (res) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(new Error(`Run completed early before Legion active task (outcome=${res.outcome})`));
        },
        (err) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(err);
        }
      );
    });

    await new Promise((resolve) => setTimeout(resolve, 20));
    await handle.dispatcher!.interruptSkeleton("skeleton-T1");
    await orchestrator.stopRun(runId, "Cancelled during Legion");

    const finalResult = await handle.promise;
    assert.equal(finalResult.outcome, "cancelled");
    assert.equal(handle.getPhase(), "done");

    const reportMdPath = path.join(repo.runsDir, runId, "artifacts", "report.md");
    assert.ok(fs.existsSync(reportMdPath), "report.md must exist");

    const reportMd = fs.readFileSync(reportMdPath, "utf-8");
    assert.match(reportMd, /Tasks total: 1,/);

    const events = eventStore.getEvents(runId);
    const rejectedEvent = events.find(
      (e) =>
        e.kind === "task.state" &&
        e.taskId === "T1" &&
        ((e.data as Record<string, unknown>)?.to === "rejected" ||
          (e.data as Record<string, unknown>)?.state === "rejected")
    );
    assert.ok(rejectedEvent, "event log must contain T1 rejected task.state event");

    const runDone = events.find((e) => e.kind === "run.done");
    assert.ok(runDone, "run.done event must be recorded");
    const doneData = runDone.data as Record<string, unknown>;
    assert.ok(
      typeof doneData.durationMs === "number" && doneData.durationMs > 0,
      `expected run.done durationMs > 0, got ${String(doneData.durationMs)}`
    );
    assert.ok(
      typeof doneData.totalDurationMs === "number" && doneData.totalDurationMs > 0,
      `expected run.done totalDurationMs > 0, got ${String(doneData.totalDurationMs)}`
    );
    assert.ok(
      typeof doneData.duration === "number" && doneData.duration > 0,
      `expected run.done duration > 0, got ${String(doneData.duration)}`
    );
    assert.ok(finalResult.durationMs > 0, "finalResult.durationMs must be > 0");
  });
});
