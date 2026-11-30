import { afterEach, describe, it } from "node:test";
import * as assert from "node:assert/strict";
import * as childProcess from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { POST as pactRoute } from "@/app/api/runs/[runId]/pact/route";
import { GateView } from "@/components/GateView";
import { LegionApprovalCard } from "@/components/LegionApprovalCard";
import { ReliquaryView } from "@/components/ReliquaryView";
import { Timeline } from "@/components/replay/Timeline";
import { REPLAY_STAGE_MULTI_TASK_EVENTS } from "@/lib/debug/ui-fixtures";
import { EventStore } from "@/lib/events/event-store";
import { LogStore } from "@/lib/events/log-store";
import { createDeathCertificate } from "@/lib/exhume/death-certificate";
import { GitService } from "@/lib/git/git-service";
import { listPublishedRuns } from "@/lib/history/published-runs";
import { RunOrchestrator } from "@/lib/orchestrator/run-orchestrator";
import { extractPactState } from "@/lib/pact/pact-mutation";
import { parsePact } from "@/lib/pact/pact-parser";
import { renderPact } from "@/lib/pact/pact-renderer";
import { PactService } from "@/lib/pact/pact-service";
import { RunStore } from "@/lib/runs/run-store";
import { RuntimeHost } from "@/lib/runtime/runtime-host";
import { TaskDispatcher } from "@/lib/scheduler/dispatcher";
import { Scheduler } from "@/lib/scheduler/scheduler";
import {
  buildVerdictRecord,
  checkNoTestWeakening,
  parseTestCountsFromOutput,
} from "@/lib/warden/warden-review";

const SAMPLE_PACT_V1 = `- [ ] T1. Fix dependency
  - role: bonesetter
  - depends:
  - files: setup.py
  - accept: npm test
  - hard: no
  - rules: M1
`;

const SAMPLE_PACT_V2 = `- [ ] T1. Fix dependency (v2)
  - role: bonesetter
  - depends:
  - files: setup.py, app.py
  - accept: npm test
  - hard: no
  - rules: M1
`;

const createdTmpDirs: string[] = [];

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  createdTmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  const g = globalThis as Record<string, unknown>;
  delete g.__runStore;
  delete g.__eventStore;
  delete g.__runOrchestrator;
  for (const dir of createdTmpDirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

function createPactHarness(
  runId: string,
  phase: "queued" | "exhume" | "plan" | "pact_review" | "legion" | "done" = "legion",
  options?: { approved?: boolean; isParked?: boolean }
) {
  const db = new DatabaseSync(":memory:");
  const runStore = new RunStore(db);
  const eventStore = new EventStore(db);
  const invite = runStore.createInviteCode({
    code: "hardening-invite",
    allowedRunCount: 5,
    caps: { maxMinutes: 30, maxParallel: 2 },
  });
  runStore.createRun({
    runId,
    url: "https://github.com/example/repo",
    sha: "a".repeat(40),
    phase,
    inviteCodeHash: invite.codeHash,
    caps: { maxMinutes: 30, maxParallel: 2 },
    metadata: options?.isParked ? { isParked: true } : undefined,
  });

  const parsed = parsePact(SAMPLE_PACT_V1);
  assert.ok(parsed.ok);
  const rendered = renderPact(parsed.tasks);

  eventStore.append({
    runId,
    kind: "pact.drafted",
    actor: "planner",
    data: {
      pactVersion: 1,
      tasks: parsed.tasks,
      markdown: rendered,
      refs: [],
    },
  });

  if (options?.approved) {
    eventStore.append({
      runId,
      kind: "pact.approved",
      actor: "user",
      data: {
        pactVersion: 1,
        approvedTaskIds: ["T1"],
        refs: [],
      },
    });
  }

  const handle = {
    pactDraft: {
      version: 1,
      tasks: parsed.tasks,
      markdown: rendered,
      sha256: "0".repeat(64),
    },
  };

  return { runStore, eventStore, handle, tasks: parsed.tasks };
}

function makePactRequest(
  runId: string,
  body: Record<string, unknown>,
  stores: { runStore: RunStore; eventStore: EventStore; orchestrator?: unknown }
) {
  const req = new Request(`http://test/api/runs/${runId}/pact`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-invite-code": "hardening-invite",
    },
    body: JSON.stringify(body),
  });
  if (stores.orchestrator !== undefined) {
    const g = globalThis as Record<string, unknown>;
    g.__runStore = stores.runStore;
    g.__eventStore = stores.eventStore;
    g.__runOrchestrator = stores.orchestrator;
  } else {
    (req as unknown as Record<string, unknown>).runStore = stores.runStore;
    (req as unknown as Record<string, unknown>).eventStore = stores.eventStore;
  }
  return req;
}

describe("Pact lifecycle hardening", () => {
  it("rejects edit and revise after approval and preserves handle.pactDraft", async () => {
    const runId = "run-post-approval-edit";
    const { runStore, eventStore, handle } = createPactHarness(runId, "legion", {
      approved: true,
    });
    const reviseCalls: string[] = [];
    const orchestrator = {
      getActiveRun: () => handle,
      revisePact: async (id: string) => {
        reviseCalls.push(id);
      },
    };

    const edited = SAMPLE_PACT_V1.replace("Fix dependency", "UNAPPROVED EDIT");
    const editRes = await pactRoute(
      makePactRequest(
        runId,
        { action: "edit", markdown: edited },
        { runStore, eventStore, orchestrator }
      ),
      { params: Promise.resolve({ runId }) }
    );
    assert.equal(editRes.status, 409);
    const editBody = (await editRes.json()) as { code?: string };
    assert.equal(editBody.code, "PACT_ALREADY_APPROVED");
    assert.equal(handle.pactDraft.version, 1);
    assert.ok(!handle.pactDraft.markdown.includes("UNAPPROVED EDIT"));

    const reviseRes = await pactRoute(
      makePactRequest(
        runId,
        { action: "revise", feedback: "add extra task" },
        { runStore, eventStore, orchestrator }
      ),
      { params: Promise.resolve({ runId }) }
    );
    assert.equal(reviseRes.status, 409);
    const reviseBody = (await reviseRes.json()) as { code?: string };
    assert.equal(reviseBody.code, "PACT_ALREADY_APPROVED");
    assert.equal(reviseCalls.length, 0);

    // extractPactState ignores any post-approval pact.drafted / pact.edited events
    eventStore.append({
      runId,
      kind: "pact.drafted",
      actor: "planner",
      data: {
        pactVersion: 2,
        tasks: parsePact(SAMPLE_PACT_V2).tasks,
        markdown: SAMPLE_PACT_V2,
        refs: [],
      },
    });
    const state = extractPactState(runId, eventStore);
    assert.equal(state.isApproved, true);
    assert.equal(state.latestVersion, 1);
    assert.equal(state.currentTasks[0].title, "Fix dependency");
  });

  it("rejects revise while run is queued or in exhume", async () => {
    const runId = "run-revise-queued";
    const { runStore, eventStore } = createPactHarness(runId, "queued", {
      approved: false,
    });
    const res = await pactRoute(
      makePactRequest(runId, { action: "revise", feedback: "too early" }, { runStore, eventStore }),
      { params: Promise.resolve({ runId }) }
    );
    assert.equal(res.status, 409);
    const body = (await res.json()) as { code?: string };
    assert.equal(body.code, "INVALID_RUN_PHASE");
  });

  it("rejects resume when run is not parked (both PactService and route)", async () => {
    const runId = "run-resume-active";
    const { runStore, eventStore, handle } = createPactHarness(runId, "legion", {
      approved: true,
      isParked: false,
    });

    const service = new PactService({ runStore, eventStore });
    const directRes = service.resumeRun(runId);
    assert.equal(directRes.ok, false);
    assert.equal(directRes.code, "RUN_NOT_PARKED");
    assert.equal(runStore.getRun(runId)?.phase, "legion");

    const enqueueCalls: string[] = [];
    const startCalls: string[] = [];
    const orchestrator = {
      getActiveRun: () => handle,
      enqueueRun: (id: string) => {
        enqueueCalls.push(id);
        return { queuePosition: 1, runId: id };
      },
      startRun: (id: string) => {
        startCalls.push(id);
        return handle;
      },
    };

    const routeRes = await pactRoute(
      makePactRequest(runId, { action: "resume" }, { runStore, eventStore, orchestrator }),
      { params: Promise.resolve({ runId }) }
    );
    assert.equal(routeRes.status, 409);
    const routeBody = (await routeRes.json()) as { code?: string };
    assert.equal(routeBody.code, "RUN_NOT_PARKED");
    assert.equal(runStore.getRun(runId)?.phase, "legion");
    assert.equal(enqueueCalls.length, 0);
    assert.equal(startCalls.length, 0);
    assert.equal(eventStore.getEvents(runId, { kinds: ["run.queued"] }).length, 0);
  });

  it("routes resume through admission control (enqueueRun and pause check)", async () => {
    const runId = "run-resume-parked";
    const { runStore, eventStore } = createPactHarness(runId, "pact_review", {
      approved: false,
      isParked: true,
    });

    const enqueueCalls: string[] = [];
    const startCalls: string[] = [];
    let paused = true;

    const orchestrator = {
      isAdmissionPaused: () => paused,
      isStopped: () => false,
      enqueueRun: (id: string) => {
        enqueueCalls.push(id);
        return { queuePosition: 2, runId: id };
      },
      startRun: (id: string) => {
        startCalls.push(id);
      },
    };

    // While admission is paused, resume returns 503 and leaves the run parked
    const pausedRes = await pactRoute(
      makePactRequest(runId, { action: "resume" }, { runStore, eventStore, orchestrator }),
      { params: Promise.resolve({ runId }) }
    );
    assert.equal(pausedRes.status, 503);
    assert.equal(runStore.getRun(runId)?.metadata?.isParked, true);
    assert.equal(enqueueCalls.length, 0);
    assert.equal(startCalls.length, 0);

    // Once unpaused, resume enqueues via enqueueRun (never calling startRun directly)
    paused = false;
    const okRes = await pactRoute(
      makePactRequest(runId, { action: "resume" }, { runStore, eventStore, orchestrator }),
      { params: Promise.resolve({ runId }) }
    );
    assert.equal(okRes.status, 200);
    const okBody = (await okRes.json()) as { ok?: boolean; queuePosition?: number };
    assert.equal(okBody.ok, true);
    assert.equal(okBody.queuePosition, 2);
    assert.deepEqual(enqueueCalls, [runId]);
    assert.equal(startCalls.length, 0);
  });

  it("rejects approve when requested pactVersion is stale", async () => {
    const runId = "run-stale-approve";
    const { runStore, eventStore } = createPactHarness(runId, "pact_review", {
      approved: false,
    });

    const parsedV2 = parsePact(SAMPLE_PACT_V2);
    assert.ok(parsedV2.ok);
    eventStore.append({
      runId,
      kind: "pact.edited",
      actor: "user",
      data: {
        pactVersion: 2,
        tasks: parsedV2.tasks,
        markdown: renderPact(parsedV2.tasks),
        refs: [],
      },
    });

    // Attempting to approve stale version 1 must fail with 409 PACT_VERSION_MISMATCH
    const staleRes = await pactRoute(
      makePactRequest(
        runId,
        {
          action: "approve",
          pactVersion: 1,
          approvedTaskIds: ["T1"],
          budget: { maxMinutes: 30, maxParallel: 2 },
        },
        { runStore, eventStore }
      ),
      { params: Promise.resolve({ runId }) }
    );
    assert.equal(staleRes.status, 409);
    const staleBody = (await staleRes.json()) as {
      code?: string;
      requestedVersion?: number;
      currentVersion?: number;
    };
    assert.equal(staleBody.code, "PACT_VERSION_MISMATCH");
    assert.equal(staleBody.requestedVersion, 1);
    assert.equal(staleBody.currentVersion, 2);

    // Approving current version 2 succeeds and records pactVersion 2
    let forwardedVersion: number | undefined;
    const orchestrator = {
      approvePact: async (_id: string, input: { pactVersion?: number }) => {
        forwardedVersion = input.pactVersion;
      },
    };
    const okRes = await pactRoute(
      makePactRequest(
        runId,
        {
          action: "approve",
          pactVersion: 2,
          approvedTaskIds: ["T1"],
          budget: { maxMinutes: 30, maxParallel: 2 },
        },
        { runStore, eventStore, orchestrator }
      ),
      { params: Promise.resolve({ runId }) }
    );
    assert.equal(okRes.status, 200);
    assert.equal(forwardedVersion, 2);
  });
});

function initPythonGitRepo(tmpDir: string, runId: string, files: Record<string, string>) {
  const runsDir = path.join(tmpDir, "runs");
  const runDir = path.join(runsDir, runId);
  const gitDir = path.join(runDir, "git");
  const worktreeDir = path.join(runDir, "worktrees", "T1");
  fs.mkdirSync(gitDir, { recursive: true });
  fs.mkdirSync(worktreeDir, { recursive: true });

  const gitEnv = {
    PATH: process.env.PATH,
    LANG: "C.UTF-8",
    HOME: tmpDir,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
  } as unknown as NodeJS.ProcessEnv;

  const runGit = (cwd: string, args: string[]) =>
    childProcess.execFileSync("git", args, { cwd, encoding: "utf8", env: gitEnv }).trim();

  runGit(gitDir, ["init", "--initial-branch=main", "."]);
  runGit(gitDir, ["config", "user.name", "Test"]);
  runGit(gitDir, ["config", "user.email", "test@example.test"]);

  for (const [rel, content] of Object.entries(files)) {
    for (const root of [gitDir, worktreeDir]) {
      const full = path.join(root, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, "utf8");
    }
  }

  runGit(gitDir, ["add", "."]);
  runGit(gitDir, ["-c", "commit.gpgsign=false", "commit", "-m", "initial"]);
  const baseSha = runGit(gitDir, ["rev-parse", "HEAD"]);
  runGit(gitDir, ["branch", `graveyard/${runId}`, baseSha]);
  return { runsDir, runDir, gitDir, worktreeDir, baseSha };
}

function makeFakeDockerBackend(
  responder: (argv: string[]) => { exitCode: number; stdoutTail?: string; stderrTail?: string }
) {
  return {
    kind: "instabox-docker" as const,
    create: async () => ({
      id: "box-1",
      containerId: "cid-1",
      run: async ({ argv }: { argv: string[] }) => {
        const r = responder(argv);
        return {
          exitCode: r.exitCode,
          stdoutTail: r.stdoutTail ?? "",
          stderrTail: r.stderrTail ?? "",
          logRef: "log-1",
        };
      },
      destroy: async () => {},
    }),
  };
}

describe("Warden honesty and pytest exit 5 hardening", () => {
  it("parses test counts and rejects increased failures in checkNoTestWeakening", () => {
    const parsed = parseTestCountsFromOutput("=== 2 failed, 3 passed, 1 skipped in 0.12s ===");
    assert.deepEqual(parsed, { total: 6, passed: 3, failed: 2, skipped: 1 });

    const regressed = checkNoTestWeakening(
      { total: 5, passed: 3, failed: 2, testFiles: ["tests/test_a.py"] },
      { total: 6, passed: 3, failed: 3, testFiles: ["tests/test_a.py"] }
    );
    assert.equal(regressed.ok, false);
    assert.match(regressed.reason ?? "", /failing tests increased/i);
  });

  it("does not claim tests succeeded on baseline-failing not-worse approvals and rejects weakened tests", async () => {
    const tmp = makeTmpDir("warden-m5-");
    const runId = "run-warden-m5";
    const { runsDir, runDir, gitDir, worktreeDir, baseSha } = initPythonGitRepo(tmp, runId, {
      "requirements.txt": "pytest>=7.0\n",
      "tests/test_app.py": "def test_one():\n    assert True\n\ndef test_two():\n    assert False\n",
    });

    const host = new RuntimeHost({
      skipReconcile: true,
      runStore: new RunStore(path.join(tmp, "runs.db")),
      eventStore: new EventStore(path.join(tmp, "events.db")),
      logStore: new LogStore({ dir: path.join(tmp, "logs") }),
      backend: makeFakeDockerBackend((argv) =>
        argv.includes("pytest")
          ? { exitCode: 1, stdoutTail: "=== 1 failed, 1 passed in 0.05s ===" }
          : { exitCode: 0 }
      ) as any,
      closeStoresOnShutdown: true,
    });

    const gitService = new GitService({ runsDir });
    const parsed = parsePact(SAMPLE_PACT_V1);
    const scheduler = new Scheduler({
      pact: SAMPLE_PACT_V1,
      tasks: parsed.tasks,
      runId,
      approvedTaskIds: ["T1"],
      pactApproved: true,
    });
    const dispatcher = new TaskDispatcher({
      runId,
      scheduler,
      gitService,
      host,
      runDir,
      gitDir,
      baseSha,
      baselineTestsPassed: false,
      baselineTestsStatus: "failed",
      baselineTestOutput: "=== 1 failed, 1 passed in 0.05s ===",
    });

    const candidate = {
      candidateSha: "b".repeat(40),
      candidateSha256: "c".repeat(64),
      diff: "diff --git a/setup.py b/setup.py\n",
      tree: "d".repeat(40),
    };
    const task = scheduler.getTasks()[0];

    const verdict = await (dispatcher as any).defaultWardenReview(
      task,
      candidate,
      "python -c ok",
      worktreeDir
    );
    assert.equal(verdict.approved, true);
    assert.equal((verdict.checks?.tests as any)?.status, "baseline_failing_not_worse");
    assert.equal((verdict.checks?.tests as any)?.observedExitCode, 1);
    const combinedText = verdict.reasons.map((r: any) => r.text).join(" ");
    assert.ok(
      !combinedText.includes("repository tests succeeded"),
      `approve reason must not falsely claim tests succeeded: ${combinedText}`
    );

    // Deleting a test file in candidate must be rejected by checkNoTestWeakening
    fs.unlinkSync(path.join(worktreeDir, "tests/test_app.py"));
    const weakened = await (dispatcher as any).defaultWardenReview(
      task,
      candidate,
      "python -c ok",
      worktreeDir
    );
    assert.equal(weakened.approved, false);
    assert.match(
      weakened.reasons.map((r: any) => r.text).join(" "),
      /Test weakening detected/i
    );

    await host.stop({ closeStores: true });
  });

  it("rejects pytest exit 5 in Warden when baseline had failing tests or test definitions exist", async () => {
    const tmp = makeTmpDir("warden-m6-");
    const runId = "run-warden-m6";
    const { runsDir, runDir, gitDir, worktreeDir, baseSha } = initPythonGitRepo(tmp, runId, {
      "requirements.txt": "pytest>=7.0\n",
      "tests/test_app.py": "def test_fail():\n    assert False\n",
    });

    const host = new RuntimeHost({
      skipReconcile: true,
      runStore: new RunStore(path.join(tmp, "runs.db")),
      eventStore: new EventStore(path.join(tmp, "events.db")),
      logStore: new LogStore({ dir: path.join(tmp, "logs") }),
      backend: makeFakeDockerBackend((argv) =>
        argv.includes("pytest") ? { exitCode: 5, stdoutTail: "collected 0 items" } : { exitCode: 0 }
      ) as any,
      closeStoresOnShutdown: true,
    });

    const gitService = new GitService({ runsDir });
    const parsed = parsePact(SAMPLE_PACT_V1);
    const scheduler = new Scheduler({
      pact: SAMPLE_PACT_V1,
      tasks: parsed.tasks,
      runId,
      approvedTaskIds: ["T1"],
      pactApproved: true,
    });
    const dispatcher = new TaskDispatcher({
      runId,
      scheduler,
      gitService,
      host,
      runDir,
      gitDir,
      baseSha,
      baselineTestsPassed: false,
      baselineTestsStatus: "failed",
    });

    const verdict = await (dispatcher as any).defaultWardenReview(
      scheduler.getTasks()[0],
      {
        candidateSha: "b".repeat(40),
        candidateSha256: "c".repeat(64),
        diff: "diff --git a/tests/test_app.py b/tests/test_app.py\n",
        tree: "d".repeat(40),
      },
      "python -c ok",
      worktreeDir
    );
    assert.equal(verdict.approved, false);
    assert.equal((verdict.checks?.tests as any)?.ok, false);
    assert.match(String((verdict.checks?.tests as any)?.reason), /pytest exit 5/i);

    await host.stop({ closeStores: true });
  });

  it("fails final check on pytest exit 5 when baseline had failing tests", async () => {
    const tmp = makeTmpDir("final-m6-");
    const runId = "run-final-m6";
    const { runsDir, gitDir, baseSha } = initPythonGitRepo(tmp, runId, {
      "requirements.txt": "pytest>=7.0\n",
      "tests/test_app.py": "def test_fail():\n    assert False\n",
    });

    const runStore = new RunStore(path.join(tmp, "runs.db"));
    const eventStore = new EventStore(path.join(tmp, "events.db"));
    const logStore = new LogStore({ dir: path.join(tmp, "logs") });
    const cert = createDeathCertificate({
      runId,
      baseSha,
      install: { step: "install", status: "passed", command: "pip install -r requirements.txt" },
      build: { step: "build", status: "not run", command: "(none)" },
      test: { step: "test", status: "failed", command: "python -m pytest", exitCode: 1 },
      failures: [{ step: "test", class: "test_failure", message: "1 failed" }],
    });
    runStore.createRun({
      runId,
      url: "https://github.com/example/pyrepo",
      sha: baseSha,
      phase: "final_check",
      metadata: {
        deathCertificate: cert,
        beforeRows: {
          install: cert.install,
          build: cert.build,
          test: cert.test,
        },
      },
    });

    const backend = makeFakeDockerBackend((argv) =>
      argv.includes("pytest") ? { exitCode: 5, stdoutTail: "collected 0 items" } : { exitCode: 0 }
    );
    const host = new RuntimeHost({
      skipReconcile: true,
      runStore,
      eventStore,
      logStore,
      backend: backend as any,
      closeStoresOnShutdown: true,
    });
    const gitService = new GitService({ runsDir });
    const orch = new RunOrchestrator({ host, gitService, runsDir });

    const finalRes = await (orch as any).defaultFinalCheckRunner({
      runId,
      gitDir,
      runDir: path.join(runsDir, runId),
      baseSha,
      gitService,
      backend,
    });

    assert.equal(finalRes.passed, false);
    assert.equal(finalRes.hasTests, true);
    assert.equal(finalRes.testsPassed, false);

    await orch.shutdown();
    await host.stop({ closeStores: true });
  });
});

describe("History owner-removal redaction", () => {
  it("omits report, models, metadata, and Kiro evidence for owner-removed runs", () => {
    const db = new DatabaseSync(":memory:");
    const runStore = new RunStore(db);
    const eventStore = new EventStore(db);

    runStore.createRun({
      runId: "run-removed-1",
      url: "https://github.com/owner/secret-repo",
      sha: "e".repeat(40),
      phase: "done",
      outcome: "resurrected",
      isRemoved: true,
      metadata: {
        report: "# Secret Report\nSensitive findings here",
        engineSha: "1234567",
      },
    });
    eventStore.append({
      runId: "run-removed-1",
      kind: "admin.publish",
      actor: "owner",
      data: { refs: [] },
    });
    eventStore.append({
      runId: "run-removed-1",
      kind: "skeleton.raised",
      actor: "builder",
      data: { role: "builder", modelId: "test-model-1" },
    });

    const plain = listPublishedRuns(runStore, eventStore);
    assert.equal(plain.length, 1);
    assert.equal(plain[0].isRemoved, true);
    assert.equal(plain[0].outcome, "Removed by the owner");
    assert.equal(plain[0].report, undefined);
    assert.equal(plain[0].models, undefined);
    assert.equal(plain[0].metadata, null);

    const withKiro = listPublishedRuns(runStore, eventStore, { fields: "kiro" });
    assert.equal(withKiro[0].report, undefined);
    assert.equal(withKiro[0].models, undefined);
    assert.deepEqual(withKiro[0].skeletons, []);
    assert.deepEqual(withKiro[0].events, []);
  });
});

describe("Docs, GateView, SealBadge, and Timeline honesty & accessibility", () => {
  it("keeps READMEs and pipeline.svg aligned with GG_MAX_REPLANS=2", () => {
    const repoRoot = process.cwd();
    const readmeEn = fs.readFileSync(path.join(repoRoot, "README.md"), "utf8");
    const readmeZh = fs.readFileSync(path.join(repoRoot, "README.zh-CN.md"), "utf8");
    const pipelineSvg = fs.readFileSync(
      path.join(repoRoot, "docs", "assets", "pipeline.svg"),
      "utf8"
    );

    assert.ok(!readmeEn.includes("one re-plan"));
    assert.ok(!readmeZh.includes("重新规划一次"));
    assert.ok(!pipelineSvg.includes("one re-plan"));
  });

  it("removes unrecorded 'dormant since 2015' claim from GateView suggestions", () => {
    const html = renderToStaticMarkup(<GateView />);
    assert.ok(html.includes("nlhepler/pydot"));
    assert.ok(!html.includes("dormant since 2015"));
    assert.ok(!html.includes("Dormant since 2015"));
  });

  it("uses shield (not check) seal for pending approval and partial Reliquary outcomes", () => {
    const pendingHtml = renderToStaticMarkup(
      <LegionApprovalCard
        approval={{
          approvalId: "appr-pending-1",
          command: "npm test",
          status: "pending",
        }}
      />
    );
    assert.ok(pendingHtml.includes('data-seal-badge="shield"'));
    assert.ok(!pendingHtml.includes('data-seal-badge="check"'));

    const approvedHtml = renderToStaticMarkup(
      <LegionApprovalCard
        approval={{
          approvalId: "appr-ok-1",
          command: "npm test",
          status: "resolved",
          resolution: "approve_once",
        }}
      />
    );
    assert.ok(approvedHtml.includes('data-seal-badge="check"'));

    const partialRelicHtml = renderToStaticMarkup(
      <ReliquaryView runId="run-partial-seal" outcome="partial" />
    );
    assert.ok(partialRelicHtml.includes('data-seal-badge="shield"'));
    assert.ok(!partialRelicHtml.includes('data-seal-badge="check"'));

    const resurrectedRelicHtml = renderToStaticMarkup(
      <ReliquaryView runId="run-risen-seal" outcome="resurrected" />
    );
    assert.ok(resurrectedRelicHtml.includes('data-seal-badge="check"'));
  });

  it("keeps elapsed time counter outside aria-live in Timeline", () => {
    const html = renderToStaticMarkup(
      <Timeline
        events={REPLAY_STAGE_MULTI_TASK_EVENTS}
        cursor={5}
        onCursorChange={() => {}}
        playing={true}
        onTogglePlay={() => {}}
        pacing="real"
        onPacingChange={() => {}}
        speed={1}
        onSpeedChange={() => {}}
      />
    );

    const readoutTag = html.match(/<div[^>]*data-testid="timeline-readout"[^>]*>/);
    assert.ok(readoutTag);
    assert.ok(!readoutTag[0].includes("aria-live"));

    const liveSpan = html.match(
      /<span[^>]*data-testid="timeline-status-announcement"[^>]*>([\s\S]*?)<\/span>/
    );
    assert.ok(liveSpan);
    assert.ok(liveSpan[0].includes('aria-live="polite"'));
    assert.ok(!/\(\+\d+[hm]/.test(liveSpan[1]), "aria-live region must not contain elapsed time");
  });
});
