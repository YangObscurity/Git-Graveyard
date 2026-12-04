import { afterEach, beforeEach, describe, it } from "node:test";
import * as assert from "node:assert/strict";
import * as childProcess from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { ApprovalManager } from "../../lib/gateway/approval-manager";
import { CollaborationStore } from "../../lib/gateway/collaboration-tools";
import { GitService } from "../../lib/git/git-service";
import { TaskDispatcher, type WardenReviewContext } from "../../lib/scheduler/dispatcher";
import { Scheduler } from "../../lib/scheduler/scheduler";
import { EventStore, resetDefaultEventStore } from "../../lib/events/event-store";
import { resetDefaultLogStore } from "../../lib/events/log-store";
import { resetDefaultRunStore } from "../../lib/runs/run-store";
import { resetRuntimeHost } from "../../lib/runtime/runtime-host";
import { buildVerdictRecord } from "../../lib/warden/warden-review";

function createTestRepo(runId: string) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dispatcher-hitl-"));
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

function makeWardenApprove() {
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

describe("TaskDispatcher pending approval and ask wait/resume", () => {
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

  it("waits for pending Owner approval without tearing down supervisor and keeps queued ask unconsumed until answered", async () => {
    const runId = "run-hitl-approval-01";
    const { tmpDir, gitDir, baseSha } = createTestRepo(runId);
    tmpDirs.push(tmpDir);

    const eventStore = new EventStore(path.join(tmpDir, "events.db"));
    openStores.push(eventStore);

    const approvalManager = new ApprovalManager({
      defaultWaitMs: 30_000,
      onEmitEvent: async (evt: any) => {
        eventStore.append({ ...evt, runId } as never);
      },
    });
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
    });
    const gitService = new GitService({ runsDir: tmpDir });

    let factoryCalls = 0;
    let promptCalls = 0;
    let finished = false;
    let finishCalledBeforeResume = false;
    const promptTexts: string[] = [];
    let createdApprovalId = "";

    const dispatcher = new TaskDispatcher({
      runId,
      scheduler,
      gitService,
      eventStore,
      runDir: tmpDir,
      gitDir,
      baseSha,
      pollIntervalMs: 25,
      approvalManager,
      collaborationStore,
      supervisorFactory: (opts) => {
        factoryCalls += 1;
        return {
          skeletonId: opts.skeletonId,
          raise: async () => ({ status: "raised" }),
          dispatchTask: async () => {
            promptCalls += 1;
            const req = await approvalManager.requestApproval(
              runId,
              opts.skeletonId,
              ["apt-get", "install", "-y", "graphviz"],
              opts.cwd,
              30_000
            );
            createdApprovalId = req.approvalId;
            // Companion ask stays queued when approval wakes first; must remain deliverable afterward.
            collaborationStore.enqueueAsk({
              askId: "ask-sibling-1",
              question: "Also update range() in app.py?",
              skeletonId: opts.skeletonId,
              role: opts.role,
              runId,
              status: "queued",
              createdAt: Date.now(),
            });
            setTimeout(() => {
              assert.equal(
                finished,
                false,
                "supervisor must remain active while awaiting approval"
              );
              void approvalManager.resolveApproval(createdApprovalId, {
                decision: "approved",
                scope: "once",
                runId,
              });
            }, 60);
            return { stopReason: "end_turn" };
          },
          prompt: async (text: string) => {
            promptCalls += 1;
            promptTexts.push(text);
            if (finished) {
              finishCalledBeforeResume = true;
            }
            if (promptTexts.length === 1) {
              // Answer companion ask during resumed turn to verify it was not dropped.
              setTimeout(() => {
                assert.equal(finished, false);
                collaborationStore.answerAsk(
                  "ask-sibling-1",
                  "Yes, switch xrange to range",
                  "steer"
                );
              }, 50);
              return { stopReason: "end_turn" };
            }
            fs.writeFileSync(
              path.join(opts.cwd, "app.py"),
              "x = range(3)\n",
              "utf8"
            );
            collaborationStore.recordTaskResult({
              taskId: "T1",
              status: "completed",
              summary: "Applied edit after approval and ask guidance",
              refs: ["app.py:1"],
              skeletonId: opts.skeletonId,
              role: opts.role,
              runId,
              recordedAt: Date.now(),
            });
            return { stopReason: "end_turn" };
          },
          finish: async () => {
            finished = true;
          },
          cancel: async () => {
            finished = true;
          },
          on: () => {},
          off: () => {},
        } as never;
      },
      wardenRunner: makeWardenApprove(),
    });

    const result = await dispatcher.run();
    assert.equal(result.status, "completed");
    assert.equal(result.tasksMerged, 1);
    assert.equal(factoryCalls, 1, "must resume the single created supervisor instance");
    assert.equal(promptCalls, 3);
    assert.equal(finishCalledBeforeResume, false);
    assert.ok(promptTexts[0].includes(createdApprovalId));
    assert.ok(promptTexts[0].includes("APPROVED"));
    assert.ok(promptTexts[1].includes("ask-sibling-1"));
    assert.ok(promptTexts[1].includes("Yes, switch xrange to range"));
  });

  it("recovers asks already answered before dispatchTask returns (pre-snapshot race)", async () => {
    const runId = "run-hitl-presnap-01";
    const { tmpDir, gitDir, baseSha } = createTestRepo(runId);
    tmpDirs.push(tmpDir);

    const eventStore = new EventStore(path.join(tmpDir, "events.db"));
    openStores.push(eventStore);

    const approvalManager = new ApprovalManager({ defaultWaitMs: 30_000 });
    const collaborationStore = new CollaborationStore();
    const scheduler = new Scheduler({
      pact: [
        "- [ ] T1. Fix app.py",
        "  - role: soul-stitcher",
        "  - depends:",
        "  - files: app.py",
        "  - accept: node --version",
        "  - hard: no",
        "  - rules: M1",
      ].join("\n"),
      runId,
    });
    const gitService = new GitService({ runsDir: tmpDir });

    let factoryCalls = 0;
    let promptCalls = 0;
    let resumedWith = "";
    const dispatcher = new TaskDispatcher({
      runId,
      scheduler,
      gitService,
      eventStore,
      runDir: tmpDir,
      gitDir,
      baseSha,
      pollIntervalMs: 25,
      approvalManager,
      collaborationStore,
      supervisorFactory: (opts) => {
        factoryCalls += 1;
        return {
          skeletonId: opts.skeletonId,
          raise: async () => ({ status: "raised" }),
          dispatchTask: async () => {
            promptCalls += 1;
            collaborationStore.enqueueAsk({
              askId: "ask-presnap-1",
              question: "Should app.py keep range() compatibility?",
              skeletonId: opts.skeletonId,
              role: opts.role,
              runId,
              status: "queued",
              createdAt: Date.now(),
            });
            // Owner answers *before* dispatchTask resolves (race condition check).
            collaborationStore.answerAsk(
              "ask-presnap-1",
              "Yes, convert xrange to range",
              "steer"
            );
            return { stopReason: "end_turn" };
          },
          prompt: async (text: string) => {
            promptCalls += 1;
            resumedWith = text;
            fs.writeFileSync(
              path.join(opts.cwd, "app.py"),
              "x = list(range(3))\n",
              "utf8"
            );
            collaborationStore.recordTaskResult({
              taskId: "T1",
              status: "completed",
              summary: "Converted xrange",
              refs: ["app.py:1"],
              skeletonId: opts.skeletonId,
              role: opts.role,
              runId,
              recordedAt: Date.now(),
            });
            return { stopReason: "end_turn" };
          },
          finish: async () => {},
          cancel: async () => {},
          on: () => {},
          off: () => {},
        } as never;
      },
      wardenRunner: makeWardenApprove(),
    });

    const result = await dispatcher.run();
    assert.equal(result.status, "completed");
    assert.equal(result.tasksMerged, 1);
    assert.equal(factoryCalls, 1);
    assert.equal(promptCalls, 2);
    assert.ok(resumedWith.includes("ask-presnap-1"));
    assert.ok(resumedWith.includes("Yes, convert xrange to range"));
  });

  it("resumes same session with expiration notice when an approval expires past deadline", async () => {
    const runId = "run-hitl-expire-01";
    const { tmpDir, gitDir, baseSha } = createTestRepo(runId);
    tmpDirs.push(tmpDir);

    const eventStore = new EventStore(path.join(tmpDir, "events.db"));
    openStores.push(eventStore);

    const approvalManager = new ApprovalManager({ defaultWaitMs: 80 });
    const collaborationStore = new CollaborationStore();
    const scheduler = new Scheduler({
      pact: [
        "- [ ] T1. Fix app.py",
        "  - role: soul-stitcher",
        "  - depends:",
        "  - files: app.py",
        "  - accept: node --version",
        "  - hard: no",
        "  - rules: M1",
      ].join("\n"),
      runId,
    });
    const gitService = new GitService({ runsDir: tmpDir });

    let factoryCalls = 0;
    let promptCalls = 0;
    let resumedWith = "";
    const dispatcher = new TaskDispatcher({
      runId,
      scheduler,
      gitService,
      eventStore,
      runDir: tmpDir,
      gitDir,
      baseSha,
      pollIntervalMs: 25,
      approvalManager,
      collaborationStore,
      supervisorFactory: (opts) => {
        factoryCalls += 1;
        return {
          skeletonId: opts.skeletonId,
          raise: async () => ({ status: "raised" }),
          dispatchTask: async () => {
            promptCalls += 1;
            await approvalManager.requestApproval(
              runId,
              opts.skeletonId,
              ["apt-get", "install", "-y", "graphviz"],
              opts.cwd,
              60
            );
            return { stopReason: "end_turn" };
          },
          prompt: async (text: string) => {
            promptCalls += 1;
            resumedWith = text;
            fs.writeFileSync(
              path.join(opts.cwd, "app.py"),
              "x = list(range(3))\n",
              "utf8"
            );
            collaborationStore.recordTaskResult({
              taskId: "T1",
              status: "completed",
              summary: "Adapted after approval expiration",
              refs: ["app.py:1"],
              skeletonId: opts.skeletonId,
              role: opts.role,
              runId,
              recordedAt: Date.now(),
            });
            return { stopReason: "end_turn" };
          },
          finish: async () => {},
          cancel: async () => {},
          on: () => {},
          off: () => {},
        } as never;
      },
      wardenRunner: makeWardenApprove(),
    });

    const result = await dispatcher.run();
    assert.equal(result.status, "completed");
    assert.equal(result.tasksMerged, 1);
    assert.equal(factoryCalls, 1);
    assert.equal(promptCalls, 2);
    assert.ok(resumedWith.includes("DENIED") || resumedWith.includes("expired"));
  });

  it("stops cleanly while awaiting an unanswered approval/ask without hanging or merging", async () => {
    const runId = "run-hitl-stop-01";
    const { tmpDir, gitDir, baseSha } = createTestRepo(runId);
    tmpDirs.push(tmpDir);

    const eventStore = new EventStore(path.join(tmpDir, "events.db"));
    openStores.push(eventStore);

    const approvalManager = new ApprovalManager({ defaultWaitMs: 30_000 });
    const collaborationStore = new CollaborationStore();
    const scheduler = new Scheduler({
      pact: [
        "- [ ] T1. Fix app.py",
        "  - role: soul-stitcher",
        "  - depends:",
        "  - files: app.py",
        "  - accept: node --version",
        "  - hard: no",
        "  - rules: M1",
      ].join("\n"),
      runId,
    });
    const gitService = new GitService({ runsDir: tmpDir });

    let factoryCalls = 0;
    let promptCount = 0;
    const dispatcher = new TaskDispatcher({
      runId,
      scheduler,
      gitService,
      eventStore,
      runDir: tmpDir,
      gitDir,
      baseSha,
      pollIntervalMs: 25,
      approvalManager,
      collaborationStore,
      supervisorFactory: (opts) => {
        factoryCalls += 1;
        return {
          skeletonId: opts.skeletonId,
          raise: async () => ({ status: "raised" }),
          dispatchTask: async () => {
            promptCount += 1;
            collaborationStore.enqueueAsk({
              askId: "ask-unanswered-stop",
              question: "Waiting forever unless stopped",
              skeletonId: opts.skeletonId,
              role: opts.role,
              runId,
              status: "queued",
              createdAt: Date.now(),
            });
            setTimeout(() => {
              void dispatcher.stop("operator requested stop");
            }, 60);
            return { stopReason: "end_turn" };
          },
          prompt: async () => {
            promptCount += 1;
            return { stopReason: "end_turn" };
          },
          finish: async () => {},
          cancel: async () => {},
          on: () => {},
          off: () => {},
        } as never;
      },
      wardenRunner: makeWardenApprove(),
    });

    const result = await dispatcher.run();
    assert.equal(result.status, "stopped");
    assert.equal(result.tasksMerged, 0);
    assert.equal(factoryCalls, 1);
    assert.equal(promptCount, 1);
  });

  it("fails closed without invoking Warden when HITL continuation turns exhaust with a pending ask", async () => {
    const runId = "run-hitl-turn-limit-cap";
    const { tmpDir, gitDir, baseSha } = createTestRepo(runId);
    tmpDirs.push(tmpDir);
    const eventStore = new EventStore(":memory:");
    openStores.push(eventStore);

    const approvalManager = new ApprovalManager({ defaultWaitMs: 30_000 });
    const collaborationStore = new CollaborationStore();
    const emitted: Array<{ kind: string; data?: { state?: string; reason?: string } }> = [];
    const scheduler = new Scheduler({
      pact: [
        "- [ ] T1. Fix app.py",
        "  - role: soul-stitcher",
        "  - depends:",
        "  - files: app.py",
        "  - accept: node --version",
        "  - hard: no",
        "  - rules: M1",
      ].join("\n"),
      runId,
      maxAttempts: 1,
      emit: (ev) => {
        emitted.push(ev as any);
      },
    });
    const gitService = new GitService({ runsDir: tmpDir });

    let askSeq = 0;
    let promptCount = 0;
    let wardenCalls = 0;
    const queueAndAnswerAsk = (skeletonId: string, role: "soul-stitcher" | "bonesetter") => {
      askSeq += 1;
      const askId = `ask-cap-${askSeq}`;
      collaborationStore.enqueueAsk({
        askId,
        question: `Need step ${askSeq}`,
        skeletonId,
        role,
        runId,
        status: "queued",
        createdAt: Date.now(),
      });
      return askId;
    };

    const dispatcher = new TaskDispatcher({
      runId,
      scheduler,
      gitService,
      eventStore,
      runDir: tmpDir,
      gitDir,
      baseSha,
      pollIntervalMs: 15,
      stallThreshold: 1,
      approvalManager,
      collaborationStore,
      supervisorFactory: (opts) => ({
        skeletonId: opts.skeletonId,
        raise: async () => ({ status: "raised" }),
        dispatchTask: async () => {
          promptCount += 1;
          const id = queueAndAnswerAsk(opts.skeletonId, "soul-stitcher");
          collaborationStore.answerAsk(id, "proceed 1", "steer");
          return { stopReason: "end_turn" };
        },
        prompt: async () => {
          promptCount += 1;
          const id = queueAndAnswerAsk(opts.skeletonId, "soul-stitcher");
          if (promptCount <= 3) {
            collaborationStore.answerAsk(id, `proceed ${promptCount}`, "steer");
          }
          return { stopReason: "end_turn" };
        },
        finish: async () => {},
        cancel: async () => {},
        on: () => {},
        off: () => {},
      } as never),
      wardenRunner: async (ctx) => {
        wardenCalls += 1;
        return makeWardenApprove()(ctx);
      },
    });

    const result = await dispatcher.run();
    assert.equal(result.status, "completed");
    assert.equal(result.tasksFailed, 1);
    assert.equal(result.tasksMerged, 0);
    assert.equal(wardenCalls, 0);
    assert.equal(promptCount, 4);
    assert.equal(scheduler.getTask("T1")?.state, "failed");
    assert.equal(collaborationStore.getAsk("ask-cap-4")?.status, "queued");
    const failedEv = emitted.find(
      (ev) => ev.kind === "task.state" && ev.data?.state === "failed"
    );
    assert.ok(
      failedEv?.data?.reason?.includes(
        "Exceeded maximum HITL continuation turns"
      )
    );
  });

  it("ignores already-delivered asks during final HITL residual check", async () => {
    const runId = "run-hitl-delivered-ask-ok";
    const { tmpDir, gitDir, baseSha } = createTestRepo(runId);
    tmpDirs.push(tmpDir);
    const eventStore = new EventStore(":memory:");
    openStores.push(eventStore);

    const approvalManager = new ApprovalManager({ defaultWaitMs: 30_000 });
    const collaborationStore = new CollaborationStore();
    const scheduler = new Scheduler({
      pact: [
        "- [ ] T1. Fix app.py",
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

    let askSeq = 0;
    let promptCount = 0;
    let wardenCalls = 0;
    const dispatcher = new TaskDispatcher({
      runId,
      scheduler,
      gitService,
      eventStore,
      runDir: tmpDir,
      gitDir,
      baseSha,
      pollIntervalMs: 15,
      stallThreshold: 1,
      approvalManager,
      collaborationStore,
      supervisorFactory: (opts) => ({
        skeletonId: opts.skeletonId,
        raise: async () => ({ status: "raised" }),
        dispatchTask: async () => {
          promptCount += 1;
          askSeq += 1;
          const id = `ask-deliv-${askSeq}`;
          collaborationStore.enqueueAsk({
            askId: id,
            question: `Step ${askSeq}`,
            skeletonId: opts.skeletonId,
            role: opts.role,
            runId,
            status: "queued",
            createdAt: Date.now(),
          });
          collaborationStore.answerAsk(id, `ok ${askSeq}`, "steer");
          return { stopReason: "end_turn" };
        },
        prompt: async () => {
          promptCount += 1;
          askSeq += 1;
          const id = `ask-deliv-${askSeq}`;
          if (promptCount <= 3) {
            collaborationStore.enqueueAsk({
              askId: id,
              question: `Step ${askSeq}`,
              skeletonId: opts.skeletonId,
              role: opts.role,
              runId,
              status: "queued",
              createdAt: Date.now(),
            });
            collaborationStore.answerAsk(id, `ok ${askSeq}`, "steer");
          } else {
            // Final turn leaves an unconsumed delivered ask without a taskResult so the
            // post-loop residual check executes and must not mistake it for unresolved.
            collaborationStore.enqueueAsk({
              askId: id,
              question: "Delivered steer ask",
              skeletonId: opts.skeletonId,
              role: opts.role,
              runId,
              status: "delivered",
              createdAt: Date.now(),
            });
            fs.writeFileSync(path.join(opts.cwd, "app.py"), "x = range(3)\n", "utf8");
          }
          return { stopReason: "end_turn" };
        },
        finish: async () => {},
        cancel: async () => {},
        on: () => {},
        off: () => {},
      } as never),
      wardenRunner: async (ctx) => {
        wardenCalls += 1;
        return makeWardenApprove()(ctx);
      },
    });

    const result = await dispatcher.run();
    assert.equal(result.status, "completed");
    assert.equal(result.tasksMerged, 1);
    assert.equal(promptCount, 4);
    assert.equal(wardenCalls, 1);
  });

  it("ignores stale baseline taskResult from an earlier attempt with the same skeletonId", async () => {
    const runId = "run-hitl-baseline-result";
    const { tmpDir, gitDir, baseSha } = createTestRepo(runId);
    tmpDirs.push(tmpDir);
    const eventStore = new EventStore(":memory:");
    openStores.push(eventStore);

    const approvalManager = new ApprovalManager({ defaultWaitMs: 30_000 });
    const collaborationStore = new CollaborationStore();
    const scheduler = new Scheduler({
      pact: [
        "- [ ] T1. Fix app.py",
        "  - role: soul-stitcher",
        "  - depends:",
        "  - files: app.py",
        "  - accept: node --version",
        "  - hard: no",
        "  - rules: M1",
      ].join("\n"),
      runId,
    });
    const gitService = new GitService({ runsDir: tmpDir });

    let promptCalls = 0;
    let factoryCalls = 0;
    const dispatcher = new TaskDispatcher({
      runId,
      scheduler,
      gitService,
      eventStore,
      runDir: tmpDir,
      gitDir,
      baseSha,
      pollIntervalMs: 15,
      approvalManager,
      collaborationStore,
      supervisorFactory: (opts) => {
        factoryCalls += 1;
        if (factoryCalls === 1) {
          collaborationStore.recordTaskResult({
            taskId: "T1",
            status: "completed",
            summary: "Previous attempt before interrupt",
            refs: ["app.py:1"],
            skeletonId: opts.skeletonId,
            role: opts.role,
            runId,
            recordedAt: Date.now() - 10_000,
          });
        }
        return {
        skeletonId: opts.skeletonId,
        raise: async () => ({ status: "raised" }),
        dispatchTask: async () => {
          promptCalls += 1;
          collaborationStore.enqueueAsk({
            askId: "ask-after-reawaken",
            question: "Confirm new strategy?",
            skeletonId: opts.skeletonId,
            role: opts.role,
            runId,
            status: "queued",
            createdAt: Date.now(),
          });
          setTimeout(() => {
            collaborationStore.answerAsk("ask-after-reawaken", "Proceed", "steer");
          }, 40);
          return { stopReason: "end_turn" };
        },
        prompt: async () => {
          promptCalls += 1;
          fs.writeFileSync(path.join(opts.cwd, "app.py"), "x = range(3)\n", "utf8");
          collaborationStore.recordTaskResult({
            taskId: "T1",
            status: "completed",
            summary: "Completed after fresh ask",
            refs: ["app.py:1"],
            skeletonId: opts.skeletonId,
            role: opts.role,
            runId,
            recordedAt: Date.now(),
          });
          return { stopReason: "end_turn" };
        },
        finish: async () => {},
        cancel: async () => {},
        on: () => {},
        off: () => {},
        } as never;
      },
      wardenRunner: makeWardenApprove(),
    });

    const result = await dispatcher.run();
    assert.equal(result.status, "completed");
    assert.equal(result.tasksMerged, 1);
    assert.equal(promptCalls, 2);
  });
});
