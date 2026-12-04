/**
 * Stale-ask cleanup at the Scheduler boundary:
 *  - `CollaborationStore.closeQueuedAsksForSkeleton` closes exactly the queued
 *    asks of one exited Skeleton and leaves everything else alone.
 *  - a failed/terminated task dispatch closes the queued asks its Skeleton left
 *    behind and records an `ask.answered` event so the UI settles too.
 */
import { afterEach, beforeEach, describe, it } from "node:test";
import * as assert from "node:assert/strict";
import * as childProcess from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { CollaborationStore } from "../../lib/gateway/collaboration-tools";
import type { QueuedAsk } from "../../lib/gateway";
import { GitService } from "../../lib/git/git-service";
import { TaskDispatcher } from "../../lib/scheduler/dispatcher";
import { Scheduler } from "../../lib/scheduler/scheduler";
import { EventStore, resetDefaultEventStore } from "../../lib/events/event-store";
import { resetDefaultLogStore } from "../../lib/events/log-store";
import { resetDefaultRunStore } from "../../lib/runs/run-store";
import { resetRuntimeHost } from "../../lib/runtime/runtime-host";

function queuedAsk(overrides: Partial<QueuedAsk> & { kind?: string }): QueuedAsk {
  return {
    askId: "ask",
    question: "q",
    skeletonId: "sk-a",
    role: "soul-stitcher",
    runId: "run-1",
    status: "queued",
    createdAt: 1,
    ...overrides,
  } as QueuedAsk;
}

describe("CollaborationStore.closeQueuedAsksForSkeleton", () => {
  it("closes only the exited Skeleton's queued asks, skipping push_confirm, other skeletons, other runs and answered asks", () => {
    const store = new CollaborationStore();
    store.enqueueAsk(queuedAsk({ askId: "a-1", skeletonId: "sk-a", runId: "run-1" }));
    store.enqueueAsk(queuedAsk({ askId: "a-2", skeletonId: "sk-a", runId: "run-1" }));
    store.enqueueAsk(
      queuedAsk({ askId: "a-push", skeletonId: "sk-a", runId: "run-1", kind: "push_confirm" } as any)
    );
    store.enqueueAsk(queuedAsk({ askId: "b-1", skeletonId: "sk-b", runId: "run-1" }));
    store.enqueueAsk(queuedAsk({ askId: "c-1", skeletonId: "sk-a", runId: "run-2" }));
    store.enqueueAsk(queuedAsk({ askId: "a-done", skeletonId: "sk-a", runId: "run-1" }));
    store.answerAsk("a-done", "already answered", "steer");

    const closed = store.closeQueuedAsksForSkeleton("sk-a", {
      runId: "run-1",
      reason: "skeleton exited",
    });

    assert.deepEqual(
      closed.map((a) => a.askId).sort(),
      ["a-1", "a-2"]
    );
    for (const id of ["a-1", "a-2"]) {
      const ask = store.getAsk(id);
      assert.equal(ask?.status, "answered");
      assert.equal(ask?.answer, "skeleton exited");
      assert.equal(ask?.deliveryMethod, "prompt");
    }
    assert.equal(store.getAsk("a-push")?.status, "queued");
    assert.equal(store.getAsk("b-1")?.status, "queued");
    assert.equal(store.getAsk("c-1")?.status, "queued");
    assert.equal(store.getAsk("a-done")?.status, "answered");
    assert.equal(store.getQueuedAsks("run-1").length, 2);
  });

  it("defaults the close reason and delivery method, and returns the closed records", () => {
    const store = new CollaborationStore();
    store.enqueueAsk(queuedAsk({ askId: "d-1", skeletonId: "sk-d", runId: "run-1" }));

    const closed = store.closeQueuedAsksForSkeleton("sk-d");

    assert.equal(closed.length, 1);
    assert.equal(closed[0].askId, "d-1");
    assert.equal(closed[0].skeletonId, "sk-d");
    assert.equal(closed[0].runId, "run-1");
    assert.equal(closed[0].status, "answered");
    assert.equal(closed[0].deliveryMethod, "prompt");
    assert.ok(closed[0].answer && closed[0].answer.includes("Closed"));
    assert.equal(store.getAsk("d-1")?.status, "answered");
  });

  it("flags every store-closed ask with autoClosed = true and never touches push_confirm", () => {
    const store = new CollaborationStore();
    store.enqueueAsk(queuedAsk({ askId: "close-1", skeletonId: "sk-x", runId: "run-1" }));
    store.enqueueAsk(
      queuedAsk({
        askId: "close-push",
        skeletonId: "sk-x",
        runId: "run-1",
        kind: "push_confirm",
      } as any)
    );

    const closed = store.closeQueuedAsksForSkeleton("sk-x", { runId: "run-1" });

    assert.deepEqual(closed.map((a) => a.askId), ["close-1"]);
    assert.equal((closed[0] as QueuedAsk & { autoClosed?: boolean }).autoClosed, true);
    assert.equal(
      (store.getAsk("close-1") as QueuedAsk & { autoClosed?: boolean })?.autoClosed,
      true
    );
    // A run-owned push_confirm ask is never auto-closed.
    assert.equal(store.getAsk("close-push")?.status, "queued");
    assert.equal(
      (store.getAsk("close-push") as QueuedAsk & { autoClosed?: boolean })?.autoClosed,
      undefined
    );
  });

  it("is a no-op when the Skeleton has no queued asks", () => {
    const store = new CollaborationStore();
    assert.deepEqual(store.closeQueuedAsksForSkeleton("sk-none"), []);
  });
});

function createTestRepo(runId: string) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dispatcher-ask-cleanup-"));
  const gitDir = path.join(tmpDir, "git");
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
  fs.writeFileSync(path.join(gitDir, "app.py"), "x = xrange(3)\n", "utf8");
  runGit(["add", "."]);
  runGit(["commit", "-m", "Initial commit"]);

  const baseSha = runGit(["rev-parse", "HEAD"]);
  runGit(["branch", `graveyard/${runId}`, baseSha]);

  return { tmpDir, gitDir, baseSha };
}

describe("TaskDispatcher closes queued asks when a failed dispatch exits", () => {
  const tmpDirs: string[] = [];
  const openStores: EventStore[] = [];

  beforeEach(async () => {
    await resetRuntimeHost({ closeStores: true });
    resetDefaultEventStore();
    resetDefaultRunStore();
    resetDefaultLogStore();
  });

  afterEach(async () => {
    for (const s of openStores) {
      try {
        s.close();
      } catch {}
    }
    openStores.length = 0;
    await resetRuntimeHost({ closeStores: true });
    resetDefaultEventStore();
    resetDefaultRunStore();
    resetDefaultLogStore();
    for (const dir of tmpDirs) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {}
    }
    tmpDirs.length = 0;
  });

  it("closes a lingering queued ask and emits ask.answered when the worker fails", async () => {
    const runId = "run-ask-cleanup-01";
    const { tmpDir, gitDir, baseSha } = createTestRepo(runId);
    tmpDirs.push(tmpDir);

    const eventStore = new EventStore(path.join(tmpDir, "events.db"));
    openStores.push(eventStore);

    const collaborationStore = new CollaborationStore();
    const scheduler = new Scheduler({
      pact: [
        "- [ ] T1. Fix xrange in app.py",
        "  - role: soul-stitcher",
        "  - depends:",
        "  - files: app.py",
        "  - accept: node --version",
        "  - hard: no",
        "  - rules: M1",
      ].join("\n"),
      runId,
      maxAttempts: 1,
    });
    const gitService = new GitService({ runsDir: tmpDir });

    const emitted: Array<{ kind: string; skeletonId?: string; data?: Record<string, unknown> }> = [];

    const dispatcher = new TaskDispatcher({
      runId,
      scheduler,
      gitService,
      eventStore,
      runDir: tmpDir,
      gitDir,
      baseSha,
      pollIntervalMs: 15,
      collaborationStore,
      emitEvent: (evt: any) => {
        emitted.push(evt);
      },
      workerRunner: async (ctx) => {
        // A worker that leaves a question queued and then dies exactly as an
        // aborted/terminated Skeleton would.
        collaborationStore.enqueueAsk({
          askId: "ask-stale-1",
          question: "Should the migration keep xrange compatibility?",
          skeletonId: ctx.skeletonId,
          role: ctx.role,
          runId,
          status: "queued",
          createdAt: Date.now(),
        });
        return {
          ok: false,
          taskId: ctx.taskId,
          skeletonId: ctx.skeletonId,
          reason: "container exited unexpectedly",
        };
      },
    });

    const result = await dispatcher.run();

    assert.equal(result.status, "completed");
    assert.equal(result.tasksFailed, 1);
    assert.equal(result.tasksMerged, 0);
    assert.equal(scheduler.getTask("T1")?.state, "failed");

    // The Skeleton exited, so its queued ask is closed rather than left "Needs you".
    assert.equal(collaborationStore.getAsk("ask-stale-1")?.status, "answered");

    const answered = emitted.find(
      (e) => e.kind === "ask.answered" && e.data?.askId === "ask-stale-1"
    );
    assert.ok(answered, "cleanup must record an ask.answered event");
    assert.equal(answered?.data?.resolved, true);
    assert.equal(answered?.data?.closed, true);
    assert.ok(typeof answered?.skeletonId === "string" && answered.skeletonId.length > 0);
  });
});

async function waitFor(
  predicate: () => boolean,
  what: string,
  timeoutMs = 5000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for: ${what}`);
    }
    await new Promise((r) => setTimeout(r, 15));
  }
}

describe("dispatcher resume lines ignore auto-closed asks", () => {
  it("never reports a store-closed ask as an Owner answer", () => {
    const store = new CollaborationStore();
    store.enqueueAsk(queuedAsk({ askId: "auto-1", skeletonId: "sk-a", runId: "run-1" }));
    // Close auto-1 the way a Skeleton exit does (status answered plus the flag).
    store.closeQueuedAsksForSkeleton("sk-a", {
      runId: "run-1",
      reason: "skeleton exited",
    });
    // A second ask the Owner really answers.
    store.enqueueAsk(queuedAsk({ askId: "real-1", skeletonId: "sk-a", runId: "run-1" }));
    store.answerAsk("real-1", "proceed", "steer");

    const watchedAsks = new Map<string, { question: string; expiresAt: number }>([
      ["auto-1", { question: "auto?", expiresAt: Date.now() + 60_000 }],
      ["real-1", { question: "real?", expiresAt: Date.now() + 60_000 }],
    ]);

    const lines: string[] = (TaskDispatcher.prototype as any).buildInteractionResumeLines(
      new Map(),
      watchedAsks,
      undefined,
      store,
      new Set<string>(),
      new Set<string>(),
      new Set<string>()
    );

    assert.equal(lines.length, 1, "only the real Owner answer resumes the Skeleton");
    assert.ok(lines[0].includes("Owner answered your question (real-1"));
    assert.ok(!lines.some((line) => line.includes("auto-1")));
  });
});

describe("TaskDispatcher leaves a queued ask untouched across an interrupt", () => {
  const tmpDirs: string[] = [];
  const openStores: EventStore[] = [];

  beforeEach(async () => {
    await resetRuntimeHost({ closeStores: true });
    resetDefaultEventStore();
    resetDefaultRunStore();
    resetDefaultLogStore();
  });

  afterEach(async () => {
    for (const s of openStores) {
      try {
        s.close();
      } catch {}
    }
    openStores.length = 0;
    await resetRuntimeHost({ closeStores: true });
    resetDefaultEventStore();
    resetDefaultRunStore();
    resetDefaultLogStore();
    for (const dir of tmpDirs) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {}
    }
    tmpDirs.length = 0;
  });

  it("keeps the ask queued and emits no ask.answered (a re-raise still awaits the Owner)", async () => {
    const runId = "run-ask-cleanup-interrupt";
    const { tmpDir, gitDir, baseSha } = createTestRepo(runId);
    tmpDirs.push(tmpDir);

    const eventStore = new EventStore(path.join(tmpDir, "events.db"));
    openStores.push(eventStore);

    const collaborationStore = new CollaborationStore();
    const scheduler = new Scheduler({
      pact: [
        "- [ ] T1. Fix xrange in app.py",
        "  - role: soul-stitcher",
        "  - depends:",
        "  - files: app.py",
        "  - accept: node --version",
        "  - hard: no",
        "  - rules: M1",
      ].join("\n"),
      runId,
      maxAttempts: 1,
    });
    const gitService = new GitService({ runsDir: tmpDir });

    const emitted: Array<{
      kind: string;
      skeletonId?: string;
      data?: Record<string, unknown>;
    }> = [];
    let workerStarted = false;

    const dispatcher = new TaskDispatcher({
      runId,
      scheduler,
      gitService,
      eventStore,
      runDir: tmpDir,
      gitDir,
      baseSha,
      pollIntervalMs: 5,
      collaborationStore,
      emitEvent: (evt: any) => {
        emitted.push(evt);
      },
      workerRunner: async (ctx) => {
        collaborationStore.enqueueAsk({
          askId: "ask-interrupt-1",
          question: "Keep going with the migration?",
          skeletonId: ctx.skeletonId,
          role: ctx.role,
          runId,
          status: "queued",
          createdAt: Date.now(),
        });
        workerStarted = true;
        if (ctx.signal && !ctx.signal.aborted) {
          await new Promise<void>((resolve) => {
            ctx.signal!.addEventListener("abort", () => resolve(), { once: true });
          });
        }
        throw new Error("interrupted by the ask-cleanup regression test");
      },
    });

    const stepPromise = dispatcher.step();
    await waitFor(() => workerStarted, "the worker to raise its ask");
    const skeletonId = dispatcher.getActiveTask("T1")?.skeletonId;
    assert.ok(skeletonId, "the running task exposes its Skeleton id");

    assert.equal(await dispatcher.interruptSkeleton(skeletonId!), true);
    await stepPromise;

    // The interrupt may be re-raised, so the queued ask is left queued for the
    // restarted Skeleton to consume the real Owner answer.
    assert.equal(collaborationStore.getAsk("ask-interrupt-1")?.status, "queued");
    assert.equal(
      (collaborationStore.getAsk("ask-interrupt-1") as QueuedAsk & { autoClosed?: boolean })
        ?.autoClosed,
      undefined
    );
    assert.equal(
      emitted.find(
        (e) => e.kind === "ask.answered" && e.data?.askId === "ask-interrupt-1"
      ),
      undefined,
      "an interrupt must not record an ask.answered for a queued ask"
    );
  });
});

