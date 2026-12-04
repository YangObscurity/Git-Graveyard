import { afterEach, beforeEach, describe, it } from "node:test";
import * as assert from "node:assert/strict";
import * as childProcess from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { ApprovalManager } from "../../lib/gateway/approval-manager";
import { CollaborationStore } from "../../lib/gateway/collaboration-tools";
import { GitService } from "../../lib/git/git-service";
import { TaskDispatcher, buildTaskPrompt, type WardenReviewContext } from "../../lib/scheduler/dispatcher";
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

  it("fast-fails the task on attempt 1 when a worker reports a scope blocker without a task result", async () => {
    const runId = "run-scope-blocker-fail";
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
      maxAttempts: 3,
    });
    const gitService = new GitService({ runsDir: tmpDir });

    const blockerText =
      "test/pydot_unittest.py sets TEST_DIR = './' and must be edited";
    let wardenCalls = 0;
    let capturedWorktreeDir = "";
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
        capturedWorktreeDir = opts.cwd;
        return {
          skeletonId: opts.skeletonId,
          raise: async () => ({ status: "raised" }),
          dispatchTask: async () => {
            collaborationStore.recordBlocker({
              blockerId: `blk-${opts.skeletonId}`,
              text: blockerText,
              kind: "scope",
              skeletonId: opts.skeletonId,
              role: opts.role,
              runId,
              status: "reported",
              createdAt: Date.now(),
            } as never);
            return { stopReason: "end_turn" };
          },
          finish: async () => {},
          cancel: async () => {},
          on: () => {},
          off: () => {},
        } as never;
      },
      wardenRunner: async (ctx) => {
        wardenCalls += 1;
        return makeWardenApprove()(ctx);
      },
    });

    const result = await dispatcher.run();
    const task = scheduler.getTask("T1");
    assert.equal(result.tasksFailed, 1);
    assert.equal(result.tasksMerged, 0);
    assert.equal(task?.state, "failed");
    assert.equal(task?.attempts, 1);
    assert.equal(task?.maxAttempts, 3);
    assert.equal(wardenCalls, 0);
    assert.ok(task?.rejectionReason?.includes("Blocker reported (scope):"));
    assert.ok(task?.rejectionReason?.includes(blockerText));
    assert.ok(capturedWorktreeDir.length > 0);
    assert.equal(
      fs.existsSync(capturedWorktreeDir),
      false,
      "worktree must be cleaned up"
    );
  });

  it("fast-fails the task on attempt 1 when a worker reports an environment blocker without a task result", async () => {
    const runId = "run-env-blocker-fail";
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
      maxAttempts: 3,
    });
    const gitService = new GitService({ runsDir: tmpDir });

    const blockerText =
      "libfoo-dev is unavailable and apt-get install is denied for this non-root sandbox";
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
      approvalManager,
      collaborationStore,
      supervisorFactory: (opts) => ({
        skeletonId: opts.skeletonId,
        raise: async () => ({ status: "raised" }),
        dispatchTask: async () => {
          collaborationStore.recordBlocker({
            blockerId: `blk-${opts.skeletonId}`,
            text: blockerText,
            kind: "environment",
            skeletonId: opts.skeletonId,
            role: opts.role,
            runId,
            status: "reported",
            createdAt: Date.now(),
          } as never);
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
    const task = scheduler.getTask("T1");
    assert.equal(result.tasksFailed, 1);
    assert.equal(task?.state, "failed");
    assert.equal(task?.attempts, 1);
    assert.equal(wardenCalls, 0);
    assert.ok(
      task?.rejectionReason?.includes("Blocker reported (environment):")
    );
    assert.ok(task?.rejectionReason?.includes(blockerText));
  });

  it("still proceeds to Warden and merges when a scope blocker is accompanied by a task result", async () => {
    const runId = "run-scope-blocker-with-result";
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
      approvalManager,
      collaborationStore,
      supervisorFactory: (opts) => ({
        skeletonId: opts.skeletonId,
        raise: async () => ({ status: "raised" }),
        dispatchTask: async () => {
          collaborationStore.recordBlocker({
            blockerId: `blk-${opts.skeletonId}`,
            text: "Noted a related out-of-scope file but the fix landed in app.py",
            kind: "scope",
            skeletonId: opts.skeletonId,
            role: opts.role,
            runId,
            status: "reported",
            createdAt: Date.now(),
          } as never);
          fs.writeFileSync(path.join(opts.cwd, "app.py"), "x = range(3)\n", "utf8");
          collaborationStore.recordTaskResult({
            taskId: "T1",
            status: "completed",
            summary: "Fixed app.py in scope",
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
      } as never),
      wardenRunner: async (ctx) => {
        wardenCalls += 1;
        return makeWardenApprove()(ctx);
      },
    });

    const result = await dispatcher.run();
    assert.equal(result.tasksMerged, 1);
    assert.equal(result.tasksFailed, 0);
    assert.equal(wardenCalls, 1);
    assert.equal(scheduler.getTask("T1")?.state, "merged");
  });

  it("still fast-fails on attempt 1 when a stale other-Skeleton task result is recorded alongside this attempt's scope blocker", async () => {
    const runId = "run-scope-blocker-stale-result";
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
      maxAttempts: 3,
    });
    const gitService = new GitService({ runsDir: tmpDir });

    const blockerText =
      "test/pydot_unittest.py sets TEST_DIR = './' and must be edited";
    let wardenCalls = 0;
    let currentSkeletonId = "";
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
        currentSkeletonId = opts.skeletonId;
        return {
          skeletonId: opts.skeletonId,
          raise: async () => ({ status: "raised" }),
          dispatchTask: async () => {
            collaborationStore.recordBlocker({
              blockerId: `blk-${opts.skeletonId}`,
              text: blockerText,
              kind: "scope",
              skeletonId: opts.skeletonId,
              role: opts.role,
              runId,
              status: "reported",
              createdAt: Date.now(),
            } as never);
            // A late/stale report_task_result from a *previous* attempt's Skeleton
            // carries a different skeletonId, and getTaskResult is keyed by taskId,
            // so it must never be mistaken for this attempt's own result.
            collaborationStore.recordTaskResult({
              taskId: "T1",
              status: "completed",
              summary: "Stale result from a previous attempt's Skeleton",
              refs: ["app.py:1"],
              skeletonId: "skel-T1-0-stale",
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
      wardenRunner: async (ctx) => {
        wardenCalls += 1;
        return makeWardenApprove()(ctx);
      },
    });

    const result = await dispatcher.run();
    const task = scheduler.getTask("T1");
    assert.notEqual(currentSkeletonId, "skel-T1-0-stale");
    assert.equal(result.tasksFailed, 1);
    assert.equal(result.tasksMerged, 0);
    assert.equal(task?.state, "failed");
    assert.equal(task?.attempts, 1);
    assert.equal(task?.maxAttempts, 3);
    assert.equal(wardenCalls, 0);
    assert.ok(task?.rejectionReason?.includes("Blocker reported (scope):"));
    assert.ok(task?.rejectionReason?.includes(blockerText));
  });

  it("feeds a pre-Warden scope rejection into the retry prompt and lastAuditFailure", async () => {
    const runId = "run-scope-gate-retry";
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
      maxAttempts: 2,
    });
    const gitService = new GitService({ runsDir: tmpDir });

    let attemptSeq = 0;
    let wardenCalls = 0;
    const retryPrompts: string[] = [];
    let retryAuditFailure:
      | { reasons: string[]; output: string; source?: string }
      | undefined;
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
        attemptSeq += 1;
        const thisAttempt = attemptSeq;
        return {
          skeletonId: opts.skeletonId,
          raise: async () => ({ status: "raised" }),
          dispatchTask: async (args: { taskId: string; taskText: string }) => {
            if (thisAttempt === 1) {
              fs.mkdirSync(path.join(opts.cwd, "test"), { recursive: true });
              fs.writeFileSync(
                path.join(opts.cwd, "test", "pydot_unittest.py"),
                "TEST_DIR = './'\n",
                "utf8"
              );
            } else {
              retryPrompts.push(args.taskText);
              retryAuditFailure = (
                dispatcher as never as {
                  lastAuditFailure: Map<
                    string,
                    { reasons: string[]; output: string; source?: string }
                  >;
                }
              ).lastAuditFailure.get("T1");
              fs.writeFileSync(
                path.join(opts.cwd, "app.py"),
                "x = range(3)\n",
                "utf8"
              );
              collaborationStore.recordTaskResult({
                taskId: "T1",
                status: "completed",
                summary: "Fixed app.py after the scope guidance",
                refs: ["app.py:1"],
                skeletonId: opts.skeletonId,
                role: opts.role,
                runId,
                recordedAt: Date.now(),
              });
            }
            return { stopReason: "end_turn" };
          },
          finish: async () => {},
          cancel: async () => {},
          on: () => {},
          off: () => {},
        } as never;
      },
      wardenRunner: async (ctx) => {
        wardenCalls += 1;
        return makeWardenApprove()(ctx);
      },
    });

    const result = await dispatcher.run();
    assert.equal(result.tasksMerged, 1);
    assert.equal(wardenCalls, 1);
    assert.equal(retryPrompts.length, 1);
    assert.ok(
      retryPrompts[0].includes("rejected before Warden review"),
      "the retry prompt must name the pre-Warden rejection"
    );
    assert.ok(retryPrompts[0].includes("test/pydot_unittest.py"));
    assert.ok(retryPrompts[0].includes("report_blocker"));

    // The pre-Warden scope rejection is stored when the retry (Attempt 2) starts.
    assert.ok(retryAuditFailure);
    assert.equal(retryAuditFailure!.source, "gate");
    assert.ok(
      retryAuditFailure!.reasons.some((r) => r.includes("outside task scope")),
      `stored reasons must include the scope rejection: ${JSON.stringify(
        retryAuditFailure!.reasons
      )}`
    );

    // Attempt 2's custom `wardenRunner` approves, so the stale gate failure is cleared.
    const recorded = (
      dispatcher as never as {
        lastAuditFailure: Map<
          string,
          { reasons: string[]; output: string; source?: string }
        >;
      }
    ).lastAuditFailure.get("T1");
    assert.equal(recorded, undefined);
  });

  it("overwrites a stale pre-Warden gate rejection when a custom wardenRunner rejects a later attempt", async () => {
    const runId = "run-scope-warden-overwrite";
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
      maxAttempts: 3,
    });
    const gitService = new GitService({ runsDir: tmpDir });

    const wardenReason = "Warden check failed on Attempt 2";
    let attemptSeq = 0;
    let wardenCalls = 0;
    const attemptPrompts: string[] = [];
    const auditFailuresAtAttemptStart: Array<
      { source?: string; reasons: string[] } | undefined
    > = [];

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
        attemptSeq += 1;
        const thisAttempt = attemptSeq;
        return {
          skeletonId: opts.skeletonId,
          raise: async () => ({ status: "raised" }),
          dispatchTask: async (args: { taskId: string; taskText: string }) => {
            attemptPrompts.push(args.taskText);
            const recorded = (
              dispatcher as never as {
                lastAuditFailure: Map<
                  string,
                  { reasons: string[]; output: string; source?: string }
                >;
              }
            ).lastAuditFailure.get("T1");
            auditFailuresAtAttemptStart.push(
              recorded
                ? { source: recorded.source, reasons: [...recorded.reasons] }
                : undefined
            );
            if (thisAttempt === 1) {
              // Attempt 1 edits an out-of-scope file: the scope gate rejects the
              // candidate before Warden review and records a "gate" failure.
              fs.mkdirSync(path.join(opts.cwd, "test"), { recursive: true });
              fs.writeFileSync(
                path.join(opts.cwd, "test", "pydot_unittest.py"),
                "TEST_DIR = './'\n",
                "utf8"
              );
              return { stopReason: "end_turn" };
            }
            // Attempts 2 and 3 edit only the in-scope file and pass the scope gate.
            fs.writeFileSync(
              path.join(opts.cwd, "app.py"),
              "x = range(3)\n",
              "utf8"
            );
            collaborationStore.recordTaskResult({
              taskId: "T1",
              status: "completed",
              summary: `Fixed app.py on attempt ${thisAttempt}`,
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
      wardenRunner: async (ctx) => {
        wardenCalls += 1;
        if (wardenCalls === 1) {
          // The first Warden call is Attempt 2 (Attempt 1 was rejected pre-Warden).
          const rejected = buildVerdictRecord(ctx.candidateSha, {
            diff: ctx.diff,
            candidateSha256: ctx.candidateSha256,
            tree: ctx.candidateTree,
            install: { ok: false, ref: "cmd:install", reason: wardenReason },
            build: { ok: true, ref: "cmd:build" },
            accept: { ok: true, ref: "cmd:accept" },
            tests: { ok: true, ref: "cmd:tests" },
            noTestWeakening: true,
          });
          return {
            ...rejected,
            reasons: [{ text: wardenReason, refs: ["cmd:install"] }],
          };
        }
        return makeWardenApprove()(ctx);
      },
    });

    const result = await dispatcher.run();
    assert.equal(result.tasksMerged, 1);
    assert.equal(result.tasksFailed, 0);
    // Attempt 1 is rejected pre-Warden, Attempt 2 by the custom Warden, Attempt 3 merges.
    assert.equal(wardenCalls, 2);
    assert.equal(attemptSeq, 3);

    // Attempt 2's prompt names Attempt 1's pre-Warden scope rejection.
    assert.ok(
      attemptPrompts[1].includes("rejected before Warden review"),
      "attempt 2 prompt must name the pre-Warden rejection"
    );
    assert.ok(attemptPrompts[1].includes("test/pydot_unittest.py"));

    // Attempt 3's prompt must name Attempt 2's Warden rejection, not the stale gate one.
    assert.ok(
      attemptPrompts[2].includes("rejected by the Warden"),
      `attempt 3 prompt must name the Warden rejection: ${attemptPrompts[2]}`
    );
    assert.ok(attemptPrompts[2].includes(wardenReason));
    assert.ok(
      !attemptPrompts[2].includes("rejected before Warden review"),
      "attempt 3 prompt must not retain the stale pre-Warden gate rejection"
    );

    // At Attempt 3 start the stored failure was overwritten with the Warden rejection.
    assert.deepEqual(auditFailuresAtAttemptStart[2], {
      source: "warden",
      reasons: [wardenReason],
    });

    // A custom runner approval on Attempt 3 clears the failure entirely.
    const finalFailure = (
      dispatcher as never as {
        lastAuditFailure: Map<
          string,
          { reasons: string[]; output: string; source?: string }
        >;
      }
    ).lastAuditFailure.get("T1");
    assert.equal(finalFailure, undefined);
  });

  it("buildTaskPrompt carries the scope-gate guidance and the pre-Warden rejection wording", () => {
    const scopePrompt = buildTaskPrompt({
      task: {
        id: "T1",
        title: "Fix app.py",
        files: ["app.py"],
        accept: "node --version",
      },
      isPythonTask: false,
      lastAuditFailure: {
        reasons: [
          'Scope check rejected: Candidate modifies file outside task scope: "test/pydot_unittest.py"',
        ],
        output: "",
        source: "gate",
      },
    });
    assert.ok(scopePrompt.includes("SCOPE GATE:"));
    assert.ok(scopePrompt.includes("Files in scope"));
    assert.ok(scopePrompt.includes("NEVER call `ask`"));
    assert.ok(scopePrompt.includes('kind: "scope"'));
    assert.ok(scopePrompt.includes("report_blocker"));
    assert.ok(scopePrompt.includes("rejected before Warden review"));
    assert.ok(scopePrompt.includes("Scope check rejected"));

    const wardenPrompt = buildTaskPrompt({
      task: {
        id: "T1",
        title: "Fix app.py",
        files: ["app.py"],
        accept: "node --version",
      },
      isPythonTask: false,
      lastAuditFailure: {
        reasons: ["Repository tests still fail"],
        output: "boom",
        source: "warden",
      },
    });
    assert.ok(wardenPrompt.includes("rejected by the Warden"));
    assert.ok(!wardenPrompt.includes("rejected before Warden review"));
  });
});
