import { describe, it, beforeEach, afterEach } from "node:test";
import * as assert from "node:assert/strict";
import * as childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import {
  TaskDispatcher,
  DEFAULT_STALL_THRESHOLD,
  clampStallThreshold,
  type WorkerContext,
} from "../../lib/scheduler/dispatcher";
import { Scheduler } from "../../lib/scheduler/scheduler";
import { GitService } from "../../lib/git/git-service";
import {
  RuntimeHost,
  resetRuntimeHost,
} from "../../lib/runtime/runtime-host";
import {
  EventStore,
  resetDefaultEventStore,
} from "../../lib/events/event-store";
import {
  RunStore,
  resetDefaultRunStore,
} from "../../lib/runs/run-store";
import {
  LogStore,
  resetDefaultLogStore,
} from "../../lib/events/log-store";
import { ApprovalManager } from "../../lib/gateway/approval-manager";
import { AskManager } from "../../lib/hitl/ask-manager";
import {
  SkeletonSupervisor,
} from "../../lib/supervisor/skeleton-supervisor";
import { CLAUDE_SONNET_5_5_MODEL_ID } from "../../lib/supervisor/model-allowlist";
import { buildVerdictRecord } from "../../lib/warden/warden-review";
import type { ChildProcessLike } from "../../lib/supervisor/types";

class MockAcpChild extends EventEmitter implements ChildProcessLike {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  pid = 5151;
  killed = false;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | string | null = null;
  signalsSent: string[] = [];

  kill(signal?: NodeJS.Signals | number | string): boolean {
    this.killed = true;
    const sig = String(signal ?? "SIGTERM");
    this.signalsSent.push(sig);
    this.signalCode = sig;
    if (this.exitCode === null) {
      this.exitCode = 0;
      setImmediate(() => {
        this.emit("exit", 0, sig);
        this.emit("close", 0);
      });
    }
    return true;
  }
}

class MockHeadlessChild extends EventEmitter implements ChildProcessLike {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  pid = 6161;
  killed = false;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | string | null = null;
  signalsSent: string[] = [];

  kill(signal?: NodeJS.Signals | number | string): boolean {
    this.killed = true;
    const sig = String(signal ?? "SIGTERM");
    this.signalsSent.push(sig);
    this.signalCode = sig;
    if (this.exitCode === null) {
      this.exitCode = null;
      setImmediate(() => {
        this.emit("close", null);
      });
    }
    return true;
  }
}

function createTestRepo(runId: string) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "stall-guard-test-"));
  const gitDir = path.join(tmpDir, "git");
  fs.mkdirSync(gitDir, { recursive: true });

  const runGit = (args: string[], cwd = gitDir): string =>
    childProcess
      .execFileSync("git", args, {
        cwd,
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
    JSON.stringify({ name: "stall-guard-test", version: "1.0.0" }, null, 2),
    "utf8"
  );
  fs.writeFileSync(path.join(gitDir, "README.md"), "hello\n", "utf8");
  runGit(["add", "."]);
  runGit(["commit", "-m", "Initial commit"]);

  const baseSha = runGit(["rev-parse", "HEAD"]);
  runGit(["branch", `graveyard/${runId}`, baseSha]);

  return { tmpDir, gitDir, baseSha };
}

function attachControllableAcpAgent(
  child: MockAcpChild,
  handlers: {
    onPrompt: (msg: { id: string | number; params: any }) => Promise<unknown> | unknown;
    onCancel?: () => void;
  }
) {
  let stdinBuffer = "";
  const pendingPrompts = new Map<string | number, boolean>();
  child.stdin.on("data", (chunk: Buffer | string) => {
    stdinBuffer += chunk.toString("utf8");
    let nl = stdinBuffer.indexOf("\n");
    while (nl !== -1) {
      const line = stdinBuffer.slice(0, nl).trim();
      stdinBuffer = stdinBuffer.slice(nl + 1);
      if (line.length > 0) {
        try {
          const msg = JSON.parse(line);
          void handleMessage(msg);
        } catch {
          // ignore malformed lines
        }
      }
      nl = stdinBuffer.indexOf("\n");
    }
  });

  async function handleMessage(msg: any): Promise<void> {
    if (!msg || typeof msg !== "object") return;
    const { id, method, params } = msg;
    if (method === "session/cancel") {
      handlers.onCancel?.();
      for (const promptId of pendingPrompts.keys()) {
        child.stdout.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: promptId,
            result: { status: "cancelled" },
          }) + "\n"
        );
      }
      pendingPrompts.clear();
      if (id !== undefined) {
        child.stdout.write(
          JSON.stringify({ jsonrpc: "2.0", id, result: { ok: true } }) + "\n"
        );
      }
      return;
    }
    if (id === undefined) return;
    if (method === "initialize") {
      child.stdout.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id,
          result: {
            agentCapabilities: { streaming: true },
            mcpCapabilities: { http: true },
          },
        }) + "\n"
      );
      return;
    }
    if (method === "session/new") {
      child.stdout.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id,
          result: {
            sessionId: "sess-stall-1",
            modeId: "bonesetter",
            configOptions: [{ id: "model", value: CLAUDE_SONNET_5_5_MODEL_ID }],
          },
        }) + "\n"
      );
      return;
    }
    if (method === "session/prompt") {
      pendingPrompts.set(id, true);
      try {
        const res = await handlers.onPrompt({ id, params });
        if (pendingPrompts.has(id)) {
          pendingPrompts.delete(id);
          child.stdout.write(
            JSON.stringify({ jsonrpc: "2.0", id, result: res }) + "\n"
          );
        }
      } catch (err: any) {
        if (pendingPrompts.has(id)) {
          pendingPrompts.delete(id);
          child.stdout.write(
            JSON.stringify({
              jsonrpc: "2.0",
              id,
              error: { code: -32000, message: err?.message ?? "prompt failed" },
            }) + "\n"
          );
        }
      }
      return;
    }
    child.stdout.write(
      JSON.stringify({ jsonrpc: "2.0", id, result: { ok: true } }) + "\n"
    );
  }
}

async function waitFor(
  predicate: () => boolean,
  what: string,
  timeoutMs = 3000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for: ${what}`);
    }
    await new Promise((r) => setTimeout(r, 15));
  }
}

describe("Stall guard for consecutive unanswered approvals and asks", () => {
  const tmpDirs: string[] = [];
  const activeHosts: RuntimeHost[] = [];

  beforeEach(async () => {
    await resetRuntimeHost({ closeStores: true });
    resetDefaultEventStore();
    resetDefaultRunStore();
    resetDefaultLogStore();
  });

  afterEach(async () => {
    for (const h of activeHosts) {
      try {
        await h.stop({ closeStores: true });
      } catch {}
    }
    activeHosts.length = 0;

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

  it("three expired approvals in a row -> Skeleton stopped, task rejected with stall reason, one skeleton.stalled, no further prompt sent", async () => {
    const runId = "run-stall-3-expired";
    const repoCtx = createTestRepo(runId);
    tmpDirs.push(repoCtx.tmpDir);

    const host = new RuntimeHost({
      skipReconcile: true,
      approvalWaitMs: 10,
      eventStore: new EventStore(path.join(repoCtx.tmpDir, "events.db")),
      runStore: new RunStore(path.join(repoCtx.tmpDir, "runs.db")),
      logStore: new LogStore({ dir: path.join(repoCtx.tmpDir, "logs") }),
      backend: {
        kind: "mock",
        runbox: {
          run: async () => ({
            exitCode: 0,
            stdoutTail: "ok",
            stderrTail: "",
            timedOut: false,
          }),
        },
      } as any,
      closeStoresOnShutdown: true,
    });
    activeHosts.push(host);
    const gitService = new GitService({ runsDir: repoCtx.tmpDir });

    const scheduler = new Scheduler({
      pact: `
- [ ] T1. Fix failing module
  - role: bonesetter
  - depends:
  - files: src/index.ts
  - accept: npm test
  - hard: no
  - rules: M1
`,
      runId,
    });

    let promptCount = 0;
    let cancelReceived = false;
    let capturedSupervisor: SkeletonSupervisor | undefined;
    let childRef: MockAcpChild | undefined;

    const origCreateSupervisor = host.createSupervisor.bind(host);
    host.createSupervisor = (opts) => {
      const child = new MockAcpChild();
      childRef = child;
      attachControllableAcpAgent(child, {
        onCancel: () => {
          cancelReceived = true;
        },
        onPrompt: async () => {
          promptCount += 1;
          const reg = host.gateway.getSkeletonById(opts.skeletonId);
          assert.ok(reg, "Skeleton must be registered on gateway");

          for (let i = 1; i <= 3; i++) {
            const res = (await host.gateway.handleToolCall(
              reg.bearerToken,
              "sandbox_exec",
              {
                argv: ["curl", `https://example.test/step-${i}`, "-o", "/data/home/secret-path"],
                approvalTtlMs: 5,
              }
            )) as { status: string; approvalId: string };
            assert.equal(res.status, "approval_pending");
            await new Promise((r) => setTimeout(r, 15));
            const expired = await host.gateway.approvalManager.expireUnansweredRequests(runId);
            assert.equal(expired.length, 1);
          }

          // Wait briefly for graceful cancellation to settle
          await waitFor(
            () => cancelReceived || (capturedSupervisor?.isStalled() ?? false),
            "stall cancellation"
          );
          return { status: "cancelled" };
        },
      });

      capturedSupervisor = origCreateSupervisor({
        ...opts,
        spawnFn: () => child,
      });
      return capturedSupervisor;
    };

    const dispatcher = new TaskDispatcher({
      runId,
      scheduler,
      gitService,
      host,
      runDir: repoCtx.tmpDir,
      gitDir: repoCtx.gitDir,
      baseSha: repoCtx.baseSha,
      pollIntervalMs: 10,
    });

    const loopResult = await dispatcher.run();

    assert.equal(loopResult.status, "idle");
    assert.equal(promptCount, 1, "No further prompt may be sent after stall");
    assert.ok(capturedSupervisor, "Supervisor should have been created");
    assert.equal(capturedSupervisor.isStalled(), true);
    assert.equal(capturedSupervisor.getState(), "terminated");
    assert.equal(cancelReceived, true, "Graceful cancel should have run");
    assert.ok(childRef?.signalsSent.includes("SIGTERM"));

    // Subsequent prompt/steer attempts must fail without sending a prompt
    await assert.rejects(() => capturedSupervisor!.prompt("retry please"));
    await assert.rejects(() => capturedSupervisor!.steer("continue"));
    assert.equal(promptCount, 1, "No extra prompt sent to agent");

    const task = scheduler.getTask("T1");
    assert.ok(task);
    assert.equal(task.state, "rejected");
    assert.equal(
      task.rejectionReason,
      "stalled: 3 consecutive unanswered approvals or asks"
    );

    const stalledEvents = host.eventStore.getEvents(runId, {
      kind: "skeleton.stalled",
    });
    assert.equal(stalledEvents.length, 1, "Exactly one skeleton.stalled event");
    const evt = stalledEvents[0];
    assert.equal(evt.taskId, "T1");
    assert.equal(evt.data.role, "bonesetter");
    assert.equal(evt.data.taskId, "T1");
    assert.equal(evt.data.count, 3);
    assert.ok(Array.isArray(evt.data.lastArgv));
    const joinedArgv = (evt.data.lastArgv as string[]).join(" ");
    assert.ok(!joinedArgv.includes("/data/home/secret-path"), "Host path must be redacted");
    assert.ok(joinedArgv.includes("[REDACTED]"));
  });

  it("also counts a still-pending approval request when the same Skeleton raises another one", async () => {
    const runId = "run-stall-pending-superseded";
    const repoCtx = createTestRepo(runId);
    tmpDirs.push(repoCtx.tmpDir);

    const host = new RuntimeHost({
      skipReconcile: true,
      approvalWaitMs: 60_000,
      eventStore: new EventStore(path.join(repoCtx.tmpDir, "events.db")),
      runStore: new RunStore(path.join(repoCtx.tmpDir, "runs.db")),
      logStore: new LogStore({ dir: path.join(repoCtx.tmpDir, "logs") }),
      closeStoresOnShutdown: true,
    });
    activeHosts.push(host);
    const gitService = new GitService({ runsDir: repoCtx.tmpDir });

    const scheduler = new Scheduler({
      pact: `
- [ ] T1. Pending loop
  - role: bonesetter
  - depends:
  - files: a.txt
  - accept: npm test
  - hard: no
  - rules: M1
`,
      runId,
    });

    const dispatcher = new TaskDispatcher({
      runId,
      scheduler,
      gitService,
      host,
      runDir: repoCtx.tmpDir,
      gitDir: repoCtx.gitDir,
      baseSha: repoCtx.baseSha,
      workerRunner: async (ctx: WorkerContext) => {
        const mgr = host.gateway.approvalManager;
        // Raise 1st (pending), 2nd (1st still pending -> 1), 3rd (2nd still pending -> 2),
        // 4th (3rd still pending -> 3 -> stall!).
        await mgr.requestApproval(runId, ctx.skeletonId, ["curl", "https://a.test"], ctx.worktreeDir);
        await mgr.requestApproval(runId, ctx.skeletonId, ["curl", "https://b.test"], ctx.worktreeDir);
        await mgr.requestApproval(runId, ctx.skeletonId, ["curl", "https://c.test"], ctx.worktreeDir);
        await mgr.requestApproval(runId, ctx.skeletonId, ["curl", "https://d.test"], ctx.worktreeDir);
      },
    });

    await dispatcher.step();

    const task = scheduler.getTask("T1");
    assert.equal(task?.state, "rejected");
    assert.equal(
      task?.rejectionReason,
      "stalled: 3 consecutive unanswered approvals or asks"
    );
    const stalledEvents = host.eventStore.getEvents(runId, {
      kind: "skeleton.stalled",
    });
    assert.equal(stalledEvents.length, 1);
    assert.deepEqual(stalledEvents[0].data.lastArgv, ["curl", "https://c.test"]);
  });

  it("two expired approvals, then an allowed command runs, then two more -> no stall", async () => {
    const runId = "run-stall-reset-cmd";
    const repoCtx = createTestRepo(runId);
    tmpDirs.push(repoCtx.tmpDir);

    const host = new RuntimeHost({
      skipReconcile: true,
      approvalWaitMs: 50,
      eventStore: new EventStore(path.join(repoCtx.tmpDir, "events.db")),
      runStore: new RunStore(path.join(repoCtx.tmpDir, "runs.db")),
      logStore: new LogStore({ dir: path.join(repoCtx.tmpDir, "logs") }),
      backend: {
        kind: "mock",
        runbox: {
          run: async () => ({
            exitCode: 0,
            stdoutTail: "v22.0.0",
            stderrTail: "",
            timedOut: false,
          }),
        },
      } as any,
      closeStoresOnShutdown: true,
    });
    activeHosts.push(host);
    const gitService = new GitService({ runsDir: repoCtx.tmpDir });

    const scheduler = new Scheduler({
      pact: `
- [ ] T1. Reset via allowed command
  - role: bonesetter
  - depends:
  - files: ok.txt
  - accept: node --version
  - hard: no
  - rules: M1
`,
      runId,
    });

    const dispatcher = new TaskDispatcher({
      runId,
      scheduler,
      gitService,
      host,
      runDir: repoCtx.tmpDir,
      gitDir: repoCtx.gitDir,
      baseSha: repoCtx.baseSha,
      workerRunner: async (ctx: WorkerContext) => {
        const reg = host.gateway.registerSkeleton({
          skeletonId: ctx.skeletonId,
          role: "Bonesetter",
          worktreeRoot: ctx.worktreeDir,
          runId,
        });

        const expireOne = async (argv: string[]) => {
          const res = (await host.gateway.handleToolCall(
            reg.bearerToken,
            "sandbox_exec",
            { argv, approvalTtlMs: 5 }
          )) as { status: string };
          assert.equal(res.status, "approval_pending");
          await new Promise((r) => setTimeout(r, 15));
          await host.gateway.approvalManager.expireUnansweredRequests(runId);
        };

        // 2 expired approvals
        await expireOne(["curl", "https://one.test"]);
        await expireOne(["curl", "https://two.test"]);

        // Allowed command actually runs -> resets counter
        const allowedRes = (await host.gateway.handleToolCall(
          reg.bearerToken,
          "sandbox_exec",
          { argv: ["node", "--version"] }
        )) as { status: string };
        assert.equal(allowedRes.status, "completed");

        // 2 more expired approvals -> still below threshold 3
        await expireOne(["curl", "https://three.test"]);
        await expireOne(["curl", "https://four.test"]);

        assert.equal(ctx.signal?.aborted, false, "Must not stall or abort");

        fs.writeFileSync(path.join(ctx.worktreeDir, "ok.txt"), "done\n", "utf8");
        childProcess.execFileSync("git", ["add", "ok.txt"], { cwd: ctx.worktreeDir });
        childProcess.execFileSync("git", ["commit", "-m", "done"], { cwd: ctx.worktreeDir });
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
    });

    const result = await dispatcher.step();
    assert.equal(result.status, "completed");
    assert.equal(scheduler.getTask("T1")?.state, "merged");
    assert.equal(
      host.eventStore.getEvents(runId, { kind: "skeleton.stalled" }).length,
      0
    );
  });

  it("a write by the Skeleton resets the stall counter", async () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "stall-write-reset-"));
    tmpDirs.push(tmpBase);
    const worktreeDir = path.join(tmpBase, "wt");
    const quarantineDir = path.join(tmpBase, "quarantine");
    fs.mkdirSync(worktreeDir, { recursive: true });
    fs.mkdirSync(quarantineDir, { recursive: true });

    const approvalManager = new ApprovalManager({ defaultWaitMs: 60_000 });
    const events: any[] = [];
    const child = new MockAcpChild();
    attachControllableAcpAgent(child, {
      onPrompt: async () => ({ status: "complete" }),
    });

    const supervisor = new SkeletonSupervisor({
      runId: "run-write-reset",
      skeletonId: "skel-write-reset",
      role: "bonesetter",
      cwd: worktreeDir,
      quarantineDir,
      watchdogLimitMs: 5000,
      cancelGracePeriodMs: 10,
      cancelPromptTimeoutMs: 50,
      spawnFn: () => child,
      approvalManager,
      onEvent: (evt) => {
        events.push(evt);
      },
    });
    await supervisor.raise();

    // Two explicit denials
    const r1 = await approvalManager.requestApproval("run-write-reset", "skel-write-reset", ["curl", "a"], worktreeDir);
    await approvalManager.denyRequest(r1.approvalId, "no");
    const r2 = await approvalManager.requestApproval("run-write-reset", "skel-write-reset", ["curl", "b"], worktreeDir);
    await approvalManager.denyRequest(r2.approvalId, "no");
    assert.equal(supervisor.getConsecutiveStallCount(), 2);

    // Skeleton executes a write tool update
    await (supervisor as any).handleUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "tc-w-1",
      tool: "write",
      arguments: { path: "index.ts", content: "export const x = 1;\n" },
    });
    await (supervisor as any).handleUpdate({
      sessionUpdate: "tool_result",
      toolCallId: "tc-w-1",
      status: "completed",
      result: { ok: true },
    });
    assert.equal(supervisor.getConsecutiveStallCount(), 0);

    // Two more denials -> still no stall
    const r3 = await approvalManager.requestApproval("run-write-reset", "skel-write-reset", ["curl", "c"], worktreeDir);
    await approvalManager.denyRequest(r3.approvalId, "no");
    const r4 = await approvalManager.requestApproval("run-write-reset", "skel-write-reset", ["curl", "d"], worktreeDir);
    await approvalManager.denyRequest(r4.approvalId, "no");
    assert.equal(supervisor.getConsecutiveStallCount(), 2);
    assert.equal(supervisor.isStalled(), false);
    assert.equal(events.filter((e) => e.kind === "skeleton.stalled").length, 0);

    await supervisor.finish();
  });

  it("three unanswered asks -> stall (AskManager deadline expiration)", async () => {
    const runId = "run-stall-3-asks";
    const repoCtx = createTestRepo(runId);
    tmpDirs.push(repoCtx.tmpDir);

    let clock = 1000;
    const eventStore = new EventStore(path.join(repoCtx.tmpDir, "events.db"));
    const askManager = new AskManager({
      eventStore,
      now: () => clock,
      approvalWaitMs: 100,
    });

    const host = new RuntimeHost({
      skipReconcile: true,
      eventStore,
      runStore: new RunStore(path.join(repoCtx.tmpDir, "runs.db")),
      logStore: new LogStore({ dir: path.join(repoCtx.tmpDir, "logs") }),
      closeStoresOnShutdown: true,
    });
    activeHosts.push(host);
    const gitService = new GitService({ runsDir: repoCtx.tmpDir });

    const scheduler = new Scheduler({
      pact: `
- [ ] T1. Ask loop task
  - role: soul-stitcher
  - depends:
  - files: src/app.ts
  - accept: npm test
  - hard: no
  - rules: M1
`,
      runId,
    });

    const dispatcher = new TaskDispatcher({
      runId,
      scheduler,
      gitService,
      host,
      askManager,
      runDir: repoCtx.tmpDir,
      gitDir: repoCtx.gitDir,
      baseSha: repoCtx.baseSha,
      workerRunner: async (ctx: WorkerContext) => {
        for (let i = 1; i <= 3; i++) {
          askManager.raiseAsk({
            runId,
            kind: "ambiguity",
            question: `Should I edit file ${i} with key sk_live_1234567890abcdefghijklmnopqrstuv?`,
            skeletonId: ctx.skeletonId,
            taskId: ctx.taskId,
          });
          clock += 200;
          const expired = askManager.expireAsks(clock);
          assert.equal(expired.length, 1);
        }
      },
    });

    const loopResult = await dispatcher.run();
    assert.equal(loopResult.status, "idle");

    const task = scheduler.getTask("T1");
    assert.equal(task?.state, "rejected");
    assert.equal(
      task?.rejectionReason,
      "stalled: 3 consecutive unanswered approvals or asks"
    );

    const stalledEvents = eventStore.getEvents(runId, {
      kind: "skeleton.stalled",
    });
    assert.equal(stalledEvents.length, 1);
    assert.equal(stalledEvents[0].data.role, "soul-stitcher");
    assert.equal(stalledEvents[0].data.taskId, "T1");
    assert.equal(stalledEvents[0].data.count, 3);
    assert.equal(typeof stalledEvents[0].data.lastQuestion, "string");
    assert.ok(
      !String(stalledEvents[0].data.lastQuestion).includes("sk_live_1234567890abcdefghijklmnopqrstuv"),
      "lastQuestion must be redacted"
    );
    assert.ok(String(stalledEvents[0].data.lastQuestion).includes("[REDACTED]"));
  });

  it("three auto-denied asks in headless mode -> stall and no further prompt sent", async () => {
    const runId = "run-stall-headless-asks";
    const repoCtx = createTestRepo(runId);
    tmpDirs.push(repoCtx.tmpDir);

    const eventStore = new EventStore(path.join(repoCtx.tmpDir, "events.db"));
    const gitService = new GitService({ runsDir: repoCtx.tmpDir });

    const scheduler = new Scheduler({
      pact: `
- [ ] T1. Headless ask loop
  - role: bonesetter
  - depends:
  - files: a.txt
  - accept: npm test
  - hard: no
  - rules: M1
`,
      runId,
    });

    let spawnCount = 0;
    let supervisorRef: SkeletonSupervisor | undefined;

    const dispatcher = new TaskDispatcher({
      runId,
      scheduler,
      gitService,
      eventStore,
      runDir: path.join(repoCtx.tmpDir, "run"),
      gitDir: repoCtx.gitDir,
      baseSha: repoCtx.baseSha,
      probeResults: { P1: { passed: false }, P14: { passed: true } },
      supervisorFactory: (opts) => {
        supervisorRef = new SkeletonSupervisor({
          ...opts,
          spawnFn: () => {
            spawnCount += 1;
            const child = new MockHeadlessChild();
            setImmediate(() => {
              child.stdout.write(
                JSON.stringify({
                  type: "session",
                  sessionId: "cli-stall-headless",
                  model: CLAUDE_SONNET_5_5_MODEL_ID,
                }) + "\n"
              );
              for (let i = 1; i <= 3; i++) {
                child.stdout.write(
                  JSON.stringify({
                    type: "ask_request",
                    askId: `h-ask-${i}`,
                    question: `Edit file attempt ${i}?`,
                    options: ["yes", "no"],
                  }) + "\n"
                );
              }
              child.stdout.end();
              setImmediate(() => {
                if (child.exitCode === null && !child.killed) {
                  child.exitCode = 0;
                  child.emit("close", 0);
                }
              });
            });
            return child;
          },
        });
        return supervisorRef;
      },
    });

    const result = await dispatcher.run();
    assert.equal(result.status, "idle");
    assert.equal(spawnCount, 1);
    assert.equal(supervisorRef?.isStalled(), true);
    await assert.rejects(() => supervisorRef!.prompt("next prompt"));
    assert.equal(spawnCount, 1);

    const task = scheduler.getTask("T1");
    assert.equal(task?.state, "rejected");
    assert.equal(
      task?.rejectionReason,
      "stalled: 3 consecutive unanswered approvals or asks"
    );

    const stalledEvents = eventStore.getEvents(runId, {
      kind: "skeleton.stalled",
    });
    assert.equal(stalledEvents.length, 1);
    assert.equal(stalledEvents[0].data.count, 3);
    assert.equal(stalledEvents[0].data.lastQuestion, "Edit file attempt 3?");
  });

  it("an Owner approval between denials resets the counter", async () => {
    const runId = "run-stall-owner-approval";
    const repoCtx = createTestRepo(runId);
    tmpDirs.push(repoCtx.tmpDir);

    const host = new RuntimeHost({
      skipReconcile: true,
      approvalWaitMs: 60_000,
      eventStore: new EventStore(path.join(repoCtx.tmpDir, "events.db")),
      runStore: new RunStore(path.join(repoCtx.tmpDir, "runs.db")),
      logStore: new LogStore({ dir: path.join(repoCtx.tmpDir, "logs") }),
      closeStoresOnShutdown: true,
    });
    activeHosts.push(host);
    const gitService = new GitService({ runsDir: repoCtx.tmpDir });

    const scheduler = new Scheduler({
      pact: `
- [ ] T1. Owner approval resets stall counter
  - role: bonesetter
  - depends:
  - files: f.txt
  - accept: npm test
  - hard: no
  - rules: M1
`,
      runId,
    });

    let stalledOn6th = false;

    const dispatcher = new TaskDispatcher({
      runId,
      scheduler,
      gitService,
      host,
      runDir: repoCtx.tmpDir,
      gitDir: repoCtx.gitDir,
      baseSha: repoCtx.baseSha,
      workerRunner: async (ctx: WorkerContext) => {
        const mgr = host.gateway.approvalManager;

        // 1. Explicit Owner denial -> count 1
        const r1 = await mgr.requestApproval(runId, ctx.skeletonId, ["curl", "1"], ctx.worktreeDir);
        await mgr.resolveApproval(r1.approvalId, { decision: "denied", reason: "nope" });

        // 2. Expired approval -> count 2
        const r2 = await mgr.requestApproval(runId, ctx.skeletonId, ["curl", "2"], ctx.worktreeDir, 5);
        await new Promise((r) => setTimeout(r, 15));
        await mgr.expireUnansweredRequests(runId);

        assert.equal(ctx.signal?.aborted, false);

        // 3. Owner approves in time -> resets counter to 0
        const r3 = await mgr.requestApproval(runId, ctx.skeletonId, ["curl", "3"], ctx.worktreeDir, 60_000);
        await mgr.resolveApproval(r3.approvalId, { decision: "approved", resolvedBy: "owner" });

        // 4 & 5. Two more denials -> count 2, still no stall
        const r4 = await mgr.requestApproval(runId, ctx.skeletonId, ["curl", "4"], ctx.worktreeDir);
        await mgr.denyRequest(r4.approvalId, "denied by owner");
        const r5 = await mgr.requestApproval(runId, ctx.skeletonId, ["curl", "5"], ctx.worktreeDir, 5);
        await new Promise((r) => setTimeout(r, 15));
        await mgr.expireUnansweredRequests(runId);

        assert.equal(ctx.signal?.aborted, false, "Counter reset should prevent stall at 2 denials after approval");
        assert.equal(
          host.eventStore.getEvents(runId, { kind: "skeleton.stalled" }).length,
          0
        );

        // 6. Third consecutive denial after approval -> stalls now
        const r6 = await mgr.requestApproval(runId, ctx.skeletonId, ["curl", "6"], ctx.worktreeDir);
        await mgr.denyRequest(r6.approvalId, "denied by owner again");
        stalledOn6th = Boolean(ctx.signal?.aborted);
      },
    });

    await dispatcher.step();

    assert.equal(stalledOn6th, true);
    assert.equal(scheduler.getTask("T1")?.state, "rejected");
    const stalledEvents = host.eventStore.getEvents(runId, {
      kind: "skeleton.stalled",
    });
    assert.equal(stalledEvents.length, 1);
    assert.deepEqual(stalledEvents[0].data.lastArgv, ["curl", "6"]);
  });

  it("the threshold option is clamped to 1..10", async () => {
    assert.equal(DEFAULT_STALL_THRESHOLD, 3);
    assert.equal(clampStallThreshold(undefined), 3);
    assert.equal(clampStallThreshold(NaN), 3);
    assert.equal(clampStallThreshold(0), 1);
    assert.equal(clampStallThreshold(-5), 1);
    assert.equal(clampStallThreshold(-Infinity), 1);
    assert.equal(clampStallThreshold(1), 1);
    assert.equal(clampStallThreshold(5), 5);
    assert.equal(clampStallThreshold(10), 10);
    assert.equal(clampStallThreshold(11), 10);
    assert.equal(clampStallThreshold(999), 10);
    assert.equal(clampStallThreshold(Infinity), 10);

    // Verify clamping behavior on SkeletonSupervisor and TaskDispatcher
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "stall-clamp-"));
    tmpDirs.push(tmpBase);
    const worktreeDir = path.join(tmpBase, "wt");
    const quarantineDir = path.join(tmpBase, "quarantine");
    fs.mkdirSync(worktreeDir, { recursive: true });
    fs.mkdirSync(quarantineDir, { recursive: true });

    const supLow = new SkeletonSupervisor({
      runId: "run-clamp",
      skeletonId: "skel-low",
      role: "bonesetter",
      cwd: worktreeDir,
      quarantineDir,
      watchdogLimitMs: 5000,
      cancelGracePeriodMs: 10,
      cancelPromptTimeoutMs: 50,
      stallThreshold: 0,
    });
    assert.equal(supLow.getStallThreshold(), 1);
    assert.equal(supLow.recordStallEvent({ question: "q1" }), true);
    assert.equal(supLow.isStalled(), true);
    await supLow.finish();

    const supHigh = new SkeletonSupervisor({
      runId: "run-clamp",
      skeletonId: "skel-high",
      role: "bonesetter",
      cwd: worktreeDir,
      quarantineDir,
      watchdogLimitMs: 5000,
      cancelGracePeriodMs: 10,
      cancelPromptTimeoutMs: 50,
      stallThreshold: 25,
    });
    assert.equal(supHigh.getStallThreshold(), 10);
    for (let i = 1; i <= 9; i++) {
      assert.equal(supHigh.recordStallEvent({ question: `q${i}` }), false);
      assert.equal(supHigh.isStalled(), false);
    }
    assert.equal(supHigh.recordStallEvent({ question: "q10" }), true);
    assert.equal(supHigh.isStalled(), true);
    await supHigh.finish();

    const repoCtx = createTestRepo("run-clamp-disp");
    tmpDirs.push(repoCtx.tmpDir);
    const gitService = new GitService({ runsDir: repoCtx.tmpDir });
    const scheduler = new Scheduler({
      pact: `
- [ ] T1. Clamp check
  - role: bonesetter
  - depends:
  - files: a.txt
  - accept: npm test
  - hard: no
  - rules: M1
`,
      runId: "run-clamp-disp",
    });

    const dispLow = new TaskDispatcher({
      runId: "run-clamp-disp",
      scheduler,
      gitService,
      stallThreshold: -2,
    });
    assert.equal(dispLow.stallThreshold, 1);

    const dispHigh = new TaskDispatcher({
      runId: "run-clamp-disp",
      scheduler,
      gitService,
      stallThreshold: 100,
    });
    assert.equal(dispHigh.stallThreshold, 10);
  });
});

describe("stall guard: live ask tool", () => {
  it("routes each ask raised by the active Skeleton to the stall counter and resets on an answer", () => {
    const runId = "run-live-ask";
    const scheduler = new Scheduler({
      pact: `
- [ ] T1. Live ask loop
  - role: bonesetter
  - depends:
  - files: a.txt
  - accept: npm test
  - hard: no
  - rules: M1
`,
      runId,
    });
    const dispatcher = new TaskDispatcher({
      runId,
      scheduler,
      gitService: new GitService({ runsDir: os.tmpdir() }),
      runDir: os.tmpdir(),
      gitDir: os.tmpdir(),
      baseSha: "HEAD",
      pollIntervalMs: 10,
    } as any);

    const recorded: any[] = [];
    let resets = 0;
    const fakeSupervisor = {
      recordStallEvent: (info: any) => recorded.push(info),
      resetStallCounter: () => {
        resets += 1;
      },
    };
    (dispatcher as any).activeTasks.set("T1", {
      task: { id: "T1" },
      taskId: "T1",
      skeletonId: "skel-live",
      worktreeDir: os.tmpdir(),
      branch: "b",
      supervisor: fakeSupervisor,
      abortController: new AbortController(),
      startedAt: Date.now(),
    });

    const ask = (askId: string) =>
      (dispatcher as any).observeRuntimeEvent({
        runId,
        kind: "ask.raised",
        actor: "bonesetter",
        skeletonId: "skel-live",
        data: { askId, question: `can I edit setup.py (${askId})?` },
      });

    ask("ask-1");
    ask("ask-2");
    ask("ask-3");
    assert.equal(recorded.length, 3);
    assert.deepEqual(
      recorded.map((r) => r.dedupKey),
      ["ask:ask-1", "ask:ask-2", "ask:ask-3"]
    );

    (dispatcher as any).observeRuntimeEvent({
      runId,
      kind: "ask.answered",
      actor: "owner",
      skeletonId: "skel-live",
      data: { askId: "ask-3" },
    });
    assert.equal(resets, 1);

    // An ask from another run or another Skeleton is ignored.
    (dispatcher as any).observeRuntimeEvent({
      runId: "other-run",
      kind: "ask.raised",
      skeletonId: "skel-live",
      data: { askId: "x" },
    });
    (dispatcher as any).observeRuntimeEvent({
      runId,
      kind: "ask.raised",
      skeletonId: "someone-else",
      data: { askId: "y" },
    });
    assert.equal(recorded.length, 3);
  });
});
