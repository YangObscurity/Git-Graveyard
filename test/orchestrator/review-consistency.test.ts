import assert from "node:assert/strict";
import * as childProcess from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";

import { ArtifactCollector } from "../../lib/lifecycle/artifact-collector";
import { evaluateReportOutcome, evaluateReportOutcomeWithDetails } from "../../lib/lifecycle/outcome-evaluator";
import { buildReportStepArtifacts } from "../../lib/lifecycle/report-step";
import {
  inspectPythonManifests,
  inspectRepositoryManifests,
  isPythonRequirementsFilename,
} from "../../lib/exhume/script-detector";
import { Scheduler } from "../../lib/scheduler/scheduler";
import { extractAndParsePact, buildGrammarRetryPrompt } from "../../lib/pact/pact-planner";
import { parsePact, type PactTask } from "../../lib/pact/pact-parser";
import { renderPact } from "../../lib/pact/pact-renderer";
import { extractPactState } from "../../lib/pact/pact-mutation";
import { ApprovalManager } from "../../lib/gateway/approval-manager";
import { EventStore } from "../../lib/events/event-store";
import { LogStore } from "../../lib/events/log-store";
import { RunStore, matchCommandPattern } from "../../lib/runs/run-store";
import { RuntimeHost } from "../../lib/runtime/runtime-host";
import { GitService } from "../../lib/git/git-service";
import { createDeathCertificate } from "../../lib/exhume/death-certificate";
import {
  RunOrchestrator,
  resolveWebAutoApproveReplans,
} from "../../lib/orchestrator/run-orchestrator";
import { buildCommandRulesSection } from "../../lib/supervisor/skeleton-env";
import { buildVerdictRecord } from "../../lib/warden/warden-review";
import { listPublishedRuns } from "../../lib/history/published-runs";
import { UNATTENDED_PRESET_APPROVALS } from "../../scripts/run-live-resurrection";
import { POST as pactRoute } from "../../app/api/runs/[runId]/pact/route";

function makeTask(over: Partial<PactTask> & { id: string }): PactTask {
  return {
    title: over.id,
    role: "soul-stitcher",
    dependencies: [],
    depends: [],
    dependsOn: [],
    files: ["src/a.py"],
    filesInScope: ["src/a.py"],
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

describe("Engine, lifecycle, scheduler, and script-detector review fixes", () => {
  it("ArtifactCollector skipEvents + collectEventsSnapshot emits events artifact.ready exactly once", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "art-once-"));
    try {
      const emitted: Array<Record<string, unknown>> = [];
      const collector = new ArtifactCollector({
        runId: "run-art-once",
        baseRunsDir: tmp,
        emit: (evt) => {
          emitted.push(evt as unknown as Record<string, unknown>);
        },
      });
      await collector.collectAll({
        patch: "",
        spec: { tasks: "" },
        report: { markdown: "# Run Report: run-art-once\n" },
        skipEvents: true,
      });
      await collector.collectEventsSnapshot([
        { seq: 1, ts: 1000, runId: "run-art-once", kind: "run.started", actor: "sys", data: {} } as any,
      ]);

      const eventsReady = emitted.filter(
        (e) => e.kind === "artifact.ready" && (e.data as any)?.kind === "events"
      );
      assert.equal(eventsReady.length, 1);
      assert.equal(await collector.verifyIntegrity("events"), true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("UNATTENDED_PRESET_APPROVALS excludes wildcard find * pattern", () => {
    assert.equal(
      UNATTENDED_PRESET_APPROVALS.some((p) => p.pattern.trim().startsWith("find")),
      false
    );
  });

  it("script-detector parses multiline pyproject dependencies with =, structured pyproject objects, and *_test.py unittest files", () => {
    const toml = `[project]
dependencies = [
  "pytest>=7",
]
`;
    const fromToml = inspectRepositoryManifests({
      files: ["pyproject.toml", "tests/test_a.py"],
      pyprojectToml: toml,
    });
    assert.deepEqual(fromToml.test.testCommand, ["python3", "-m", "pytest"]);

    const fromObj = inspectRepositoryManifests({
      files: ["pyproject.toml", "tests/test_a.py"],
      pyprojectToml: {
        tool: { poetry: { name: "demo" } },
        project: { "optional-dependencies": { test: ["pytest>=8"] } },
      },
    });
    assert.deepEqual(fromObj.test.testCommand, ["python3", "-m", "pytest"]);
    assert.equal(fromObj.python?.packageManager, "poetry");

    const mixedUnittest = inspectPythonManifests([
      { path: "requirements.txt", content: "requests==2.31.0\n" },
      { path: "tests/test_smoke.py" },
      { path: "tests/feature_test.py" },
    ]);
    assert.deepEqual(mixedUnittest.test.testCommand, [
      "python3",
      "-m",
      "unittest",
      "-v",
      "tests/test_smoke.py",
      "tests/feature_test.py",
    ]);
  });

  it("outcome-evaluator and report-step handle hasBuild=false + buildPassed=null and options.tasks accurately", () => {
    assert.equal(
      evaluateReportOutcome({
        installPassed: true,
        buildPassed: null,
        hasBuild: false,
        testsPassed: true,
        hasTests: true,
        tasks: [{ id: "T1", state: "merged" }],
      }),
      "resurrected"
    );
    assert.notEqual(
      evaluateReportOutcome({
        installPassed: true,
        buildPassed: null,
        hasBuild: false,
        testsPassed: null,
        hasTests: false,
        tasks: [{ id: "T1", state: "merged" }],
      }),
      "resurrected_build_only"
    );

    const details = evaluateReportOutcomeWithDetails(null, {
      installPassed: true,
      buildPassed: true,
      testsPassed: true,
      hasTests: true,
      tasks: [
        { id: "T1", state: "skipped", rejectionReason: "Superseded by T2" },
        { id: "T2", state: "merged", supersedes: "T1" },
      ],
    });
    assert.equal(details.outcome, "resurrected");
    assert.ok(details.evidence.includes("tasks.superseded:1"));

    const report = buildReportStepArtifacts({
      runId: "r-build-added",
      owner: "o",
      repo: "r",
      baseSha: "a".repeat(40),
      integrationHead: "b".repeat(40),
      outcome: "resurrected",
      verifyResult: {
        passed: true,
        installPassed: true,
        buildPassed: true,
        hasBuild: true,
        testsPassed: true,
        hasTests: true,
      },
      deathCertificate: { build: { status: "not run", reason: "no build script" } } as any,
    });
    assert.ok(report.report.markdown.includes("- Build: passed (cmd:build)"));
  });

  it("Scheduler supports batch forward dependencies, transitive supersede chains, and closes asks on superseded tasks", () => {
    const scheduler = new Scheduler({
      tasks: [makeTask({ id: "T1", role: "bonesetter", files: ["setup.py"] })],
      approvedTaskIds: ["T1"],
    });
    scheduler.failTask("T1", "failed 1");

    // Batch with forward dependency: T2 depends on T3 declared later in the same batch
    const batch = scheduler.addTasks([
      makeTask({ id: "T2", dependencies: ["T3"], supersedes: "T1" }),
      makeTask({ id: "T3", dependencies: [] }),
    ]);
    assert.equal(batch.rejected.length, 0);
    assert.equal(batch.added.length, 2);

    // Fail T2 (which tried to supersede T1), block T4 on T2, then supersede both T1 and T2 with T5
    scheduler.addTasks([makeTask({ id: "T4", dependencies: ["T2"] })]);
    const approveEvidence = (sha: string) =>
      ({
        verdict: { verdict: "approve", candidateSha256: sha, checks: {} },
        candidateSha: sha,
        candidateSha256: sha,
        diff: "diff --git a/src/a.py b/src/a.py\n",
        gitMerge: { candidateSha: sha, integrationHeadSha: "f".repeat(40), ancestorVerified: true },
      }) as any;
    scheduler.dispatchTask("T3");
    scheduler.markInReview("T3");
    (scheduler as any).applyMerged("T3", approveEvidence("3".repeat(64)));

    scheduler.failTask("T2", "failed 2");
    assert.equal(scheduler.getTask("T4")?.state, "blocked");
    const openAskForT4 = scheduler.getPendingAsks().find((a) => a.taskId === "T4");
    assert.ok(openAskForT4);

    scheduler.addTasks([makeTask({ id: "T5", supersedes: "T1, T2, T4" })]);
    scheduler.dispatchTask("T5");
    scheduler.markInReview("T5");
    (scheduler as any).applyMerged("T5", approveEvidence("5".repeat(64)));

    assert.equal(scheduler.getTask("T1")?.state, "skipped");
    assert.equal(scheduler.getTask("T2")?.state, "skipped");
    assert.equal(scheduler.getTask("T4")?.state, "skipped");
    assert.equal(scheduler.getPendingAsks().length, 0);
    assert.throws(() => scheduler.answerAsk(openAskForT4.askId, "stop"), /already resolved/);
  });

  it("pact-planner treats dependency-only edits as revised tasks and keeps revision constraints on grammar retry", () => {
    const origT2 = makeTask({ id: "T2", dependencies: ["T1"] });
    const parsed = extractAndParsePact(
      `- [ ] T2. T2\n  - role: soul-stitcher\n  - depends:\n  - files: src/a.py\n  - accept: python -m unittest discover -s tests\n  - hard: no\n  - rules: M2\n`,
      {
        allowSupersedes: true,
        existingTaskIds: ["T1", "T2"],
        allowedExternalDependencyIds: ["T1"],
        replaceableTasks: [origT2],
      }
    );
    assert.equal(parsed.tasks.length, 1);
    assert.equal(parsed.tasks[0].id, "T3");
    assert.equal(parsed.tasks[0].supersedes, "T2");

    const retryPrompt = buildGrammarRetryPrompt("missing role", {
      isRevision: true,
      allowSupersedes: true,
      existingTaskIds: ["T1", "T2"],
      allowedExternalDependencyIds: ["T1"],
    });
    assert.ok(retryPrompt.includes("ADDITIONAL tasks"));
    assert.ok(retryPrompt.includes("T1"));
    assert.ok(retryPrompt.includes("supersedes"));
  });

  it("ApprovalManager does not count expired already-approved grants as unanswered approval stalls", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "appr-grant-exp-"));
    try {
      const eventStore = new EventStore(path.join(tmp, "events.db"));
      const mgr = new ApprovalManager({
        eventStore,
        defaultWaitMs: 10,
      });
      const signals: string[] = [];
      mgr.onStallSignal((sig) => {
        signals.push(sig.type);
      });

      const req = await mgr.requestApproval("r-exp", "sk-1", ["curl", "https://example.test"], tmp);
      await mgr.resolveApproval(req.approvalId, { decision: "approved", resolvedBy: "owner", ttlMs: 10 });
      await new Promise((r) => setTimeout(r, 25));
      await mgr.expireUnansweredRequests("r-exp");

      assert.equal(signals.filter((s) => s === "expired_unanswered").length, 0);
      eventStore.close();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("listPublishedRuns does not attach a shared output/report.md belonging to another run", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pub-report-"));
    const prevCwd = process.cwd();
    try {
      fs.mkdirSync(path.join(tmp, "output"), { recursive: true });
      fs.writeFileSync(
        path.join(tmp, "output", "report.md"),
        "# Run Report: run-B\n\n- **Engine Version:** `bbbbbbbbbbbb`\n",
        "utf8"
      );
      process.chdir(tmp);

      const runStore = new RunStore(path.join(tmp, "runs.db"));
      const eventStore = new EventStore(path.join(tmp, "events.db"));
      runStore.createRun({
        runId: "run-A",
        url: "https://github.com/owner/repo",
        sha: "a".repeat(40),
        phase: "done",
        outcome: "resurrected",
        isPublished: true,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
      eventStore.append({
        runId: "run-A",
        kind: "admin.publish",
        actor: "admin",
        data: { published: true },
      });

      const listed = listPublishedRuns(runStore, eventStore);
      assert.equal(listed.length, 1);
      assert.equal(listed[0].report, undefined);

      runStore.close();
      eventStore.close();
    } finally {
      process.chdir(prevCwd);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("createLivePlannerSessionClient accepts supersedes and merged depends in re-plan mode without grammar-fix retry", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "live-replan-client-"));
    try {
      const host = new RuntimeHost({
        skipReconcile: true,
        runStore: new RunStore(path.join(tmp, "runs.db")),
        eventStore: new EventStore(path.join(tmp, "events.db")),
        logStore: new LogStore({ dir: path.join(tmp, "logs") }),
        closeStoresOnShutdown: true,
      });
      const orch = new RunOrchestrator({ host, runsDir: path.join(tmp, "runs") });
      const chunks: string[] = [];
      const dispatchCalls: string[] = [];
      const fakeSupervisor = {
        dispatchTask: async (args: { taskId: string }) => {
          dispatchCalls.push(args.taskId);
          chunks.push(
            "```markdown\n" +
              "- [ ] T3. Repair test aliases\n" +
              "  - role: soul-stitcher\n" +
              "  - depends: T1\n" +
              "  - files: tests/test_mod.py\n" +
              "  - accept: python -m unittest discover -s tests\n" +
              "  - hard: no\n" +
              "  - rules: M1\n" +
              "  - supersedes: `T2`, `T4`\n" +
              "```\n"
          );
        },
      };
      const client = (orch as any).createLivePlannerSessionClient(
        fakeSupervisor,
        tmp,
        chunks,
        undefined,
        { allowSupersedes: true, existingTaskIds: ["T1", "T2"], isReplan: true }
      );
      const out = await client.prompt("Re-plan prompt");
      assert.deepEqual(dispatchCalls, ["plan"], "valid re-plan must not trigger plan-fix-grammar retry");
      const parsed = parsePact(out, { allowSupersedes: true, existingTaskIds: ["T1", "T2"] });
      assert.equal(parsed.ok, true);
      assert.equal(parsed.tasks[0].supersedes, "T2, T4");
      assert.deepEqual(parsed.tasks[0].dependencies, ["T1"]);
      await orch.shutdown();
      await host.stop({ closeStores: true });
    } finally {
      try {
        fs.rmSync(tmp, { recursive: true, force: true });
      } catch {}
    }
  });

  it("Scheduler.stageSupersede resolves stalled rejected tasks and unblocks pending dependents", () => {
    const scheduler = new Scheduler({
      tasks: [
        makeTask({ id: "T1", role: "bonesetter", files: ["setup.py"] }),
        makeTask({ id: "T2", dependencies: ["T1"], files: ["src/a.py"] }),
      ],
      approvedTaskIds: ["T1", "T2"],
    });
    scheduler.dispatchTask("T1");
    scheduler.markInReview("T1");
    scheduler.rejectTask("T1", {
      reason: "stalled: 3 consecutive unanswered approvals or asks",
    });
    assert.equal(scheduler.getTask("T1")?.state, "rejected");
    assert.equal(scheduler.getTask("T2")?.state, "pending");

    const added = scheduler.addTasks([
      makeTask({ id: "T3", files: ["setup.py"], supersedes: "T1" }),
    ]);
    assert.equal(added.added.length, 1);
    scheduler.dispatchTask("T3");
    scheduler.markInReview("T3");
    (scheduler as any).applyMerged("T3", {
      verdict: { verdict: "approve", candidateSha256: "3".repeat(64), checks: {} },
      candidateSha: "3".repeat(64),
      candidateSha256: "3".repeat(64),
      diff: "diff --git a/setup.py b/setup.py\n",
      gitMerge: { candidateSha: "3".repeat(64), integrationHeadSha: "f".repeat(40), ancestorVerified: true },
    });

    assert.equal(scheduler.getTask("T1")?.state, "skipped");
    assert.equal(scheduler.getTask("T2")?.state, "ready");
    assert.deepEqual(scheduler.getTask("T2")?.dependencies, ["T3"]);
  });

  it("Scheduler.addTasks rejects empty files, invalid rules, and blocked accept commands", () => {
    const scheduler = new Scheduler({
      tasks: [makeTask({ id: "T1", files: ["setup.py"] })],
      approvedTaskIds: ["T1"],
    });
    const res = scheduler.addTasks([
      makeTask({ id: "T2", files: [], filesInScope: [] }),
      makeTask({ id: "T3", rules: ["M9" as any], ruleIds: ["M9" as any] }),
      makeTask({ id: "T4", accept: "sudo rm -rf /", acceptanceCommand: "sudo rm -rf /" }),
    ]);
    assert.equal(res.added.length, 0);
    assert.equal(res.rejected.length, 3);
    const reasons = res.rejected.map((r) => r.reason).join("\n");
    assert.match(reasons, /file in scope/i);
    assert.match(reasons, /invalid rule/i);
    assert.match(reasons, /blocked under CommandPolicy/i);
  });

  it("matchCommandPattern blocks bare executable widening (CWE-863) and UNATTENDED_PRESET_APPROVALS excludes node/npx/cat wildcards", () => {
    assert.equal(matchCommandPattern("node", ["node"]), true);
    assert.equal(matchCommandPattern("node", ["node", "-e", "process.exit(0)"]), false);
    assert.equal(matchCommandPattern("git", ["git", "commit", "-m", "x"]), false);
    assert.equal(matchCommandPattern("git status", ["git", "status", "--short"]), true);
    assert.equal(matchCommandPattern("git status", ["git", "statuses"]), false);

    const patterns = UNATTENDED_PRESET_APPROVALS.map((p) => p.pattern);
    for (const forbidden of ["node *", "npx *", "cat *", "find *", "ls *", "grep *"]) {
      assert.equal(patterns.includes(forbidden), false, `preset must not include ${forbidden}`);
    }
  });

  it("renderPact round-trips tasks with supersedes under default strict parsePact and preserves optional includeSupersedes", () => {
    const t = makeTask({ id: "T2", supersedes: "T1" });
    const defaultMd = renderPact([t]);
    assert.equal(defaultMd.includes("supersedes:"), false);
    assert.equal(parsePact(defaultMd).ok, true);

    const withSup = renderPact([t], { includeSupersedes: true });
    assert.ok(withSup.includes("- supersedes: T1"));
    assert.equal(parsePact(withSup, { allowSupersedes: true }).ok, true);
  });

  it("isPythonRequirementsFilename detects prefix and suffix requirements files across inspection", () => {
    assert.equal(isPythonRequirementsFilename("requirements.txt"), true);
    assert.equal(isPythonRequirementsFilename("requirements-dev.txt"), true);
    assert.equal(isPythonRequirementsFilename("dev-requirements.txt"), true);
    assert.equal(isPythonRequirementsFilename("test_requirements.txt"), true);
    assert.equal(isPythonRequirementsFilename("README.txt"), false);

    const repo = inspectRepositoryManifests({
      files: [
        { path: "dev-requirements.txt", content: "pytest>=8.0\n" },
        { path: "tests/test_app.py" },
      ],
    });
    assert.ok(repo.languages.includes("python"));
    assert.deepEqual(repo.python?.installCommand, ["pip", "install", "-r", "dev-requirements.txt"]);
    assert.deepEqual(repo.python?.test.testCommand, ["python3", "-m", "pytest"]);
  });

  it("buildCommandRulesSection omits write/report_task_result instructions for read-only roles and resolveWebAutoApproveReplans honors env", () => {
    const policyPath = path.resolve(__dirname, "../../lib/gateway/command-policy.json");
    const wardenRules = buildCommandRulesSection(policyPath, [
      "read",
      "sandbox_exec",
      "sandbox_log",
      "warden_verdict",
    ]);
    assert.ok(wardenRules);
    assert.ok(wardenRules.includes("Read-only role"));
    assert.ok(wardenRules.includes("warden_verdict"));
    assert.equal(wardenRules.includes("Create and change files only with the `write` tool"), false);

    assert.equal(resolveWebAutoApproveReplans(undefined), true);
    assert.equal(resolveWebAutoApproveReplans("false"), false);
    assert.equal(resolveWebAutoApproveReplans("0"), false);
    assert.equal(resolveWebAutoApproveReplans("no"), false);
    assert.equal(resolveWebAutoApproveReplans("true"), true);
  });

  it("web pact_review user edits are applied by Scheduler upon approval and pact stop persists early-exit artifacts", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pact-edit-stop-"));
    const runsDir = path.join(tmp, "runs");
    const setupRepo = (runId: string) => {
      const gitDir = path.join(runsDir, runId, "git");
      fs.mkdirSync(gitDir, { recursive: true });
      const runGit = (args: string[]) =>
        childProcess
          .execFileSync("git", args, {
            cwd: gitDir,
            encoding: "utf8",
            env: {
              PATH: process.env.PATH,
              HOME: tmp,
              GIT_CONFIG_NOSYSTEM: "1",
              GIT_TERMINAL_PROMPT: "0",
            } as unknown as NodeJS.ProcessEnv,
          })
          .trim();
      runGit(["init", "--initial-branch=main", "."]);
      runGit(["config", "user.name", "Test"]);
      runGit(["config", "user.email", "test@example.test"]);
      fs.writeFileSync(path.join(gitDir, "a.txt"), "v0\n", "utf8");
      runGit(["add", "."]);
      runGit(["-c", "commit.gpgsign=false", "commit", "-m", "init"]);
      const sha = runGit(["rev-parse", "HEAD"]);
      runGit(["branch", `graveyard/${runId}`, sha]);
      return sha;
    };

    try {
      const runStore = new RunStore(path.join(tmp, "runs.db"));
      const eventStore = new EventStore(path.join(tmp, "events.db"));
      const logStore = new LogStore({ dir: path.join(tmp, "logs") });
      const host = new RuntimeHost({
        skipReconcile: true,
        runStore,
        eventStore,
        logStore,
        closeStoresOnShutdown: true,
      });
      const gitService = new GitService({ runsDir });
      const invite = runStore.createInviteCode({
        code: "edit-stop-invite",
        allowedRunCount: 5,
        caps: { maxMinutes: 30, maxParallel: 2 },
      });

      // Part A: edit during pact_review is respected by Scheduler on approve
      const runEditId = "run-pact-edit-applied";
      const shaEdit = setupRepo(runEditId);
      runStore.createRun({
        runId: runEditId,
        url: "https://github.com/git-graveyard/demo",
        sha: shaEdit,
        phase: "queued",
        inviteCodeHash: invite.codeHash,
        caps: { maxMinutes: 30, maxParallel: 2 },
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });

      const v1Task = makeTask({ id: "T1", title: "Original v1", files: ["a.txt"], accept: "npm test" });
      const v2Task = makeTask({ id: "T1", title: "Edited v2", files: ["b.txt"], accept: "npm test" });
      const seenTitles: string[] = [];
      const orch = new RunOrchestrator({
        host,
        gitService,
        runsDir,
        autoApprovePact: false,
        exhumeRunner: async (ctx) => ({
          healthy: false,
          deathCertificate: createDeathCertificate({
            runId: ctx.runId,
            baseSha: ctx.baseSha,
            install: { step: "install", status: "passed", command: "npm install" },
            build: { step: "build", status: "not run", command: "", reason: "no build script" },
            test: { step: "test", status: "failed", command: "npm test", exitCode: 1 },
            failures: [{ step: "test", class: "test_failure", message: "fail" }],
          }),
          rows: [],
          manifestInspection: {} as any,
          wallClockTimeoutHit: false,
        }),
        planRunner: async (ctx) => {
          eventStore.append({
            runId: ctx.runId,
            kind: "pact.drafted",
            actor: "planner",
            data: { pactVersion: 1, tasks: [v1Task], markdown: renderPact([v1Task]), refs: [] },
          });
          return {
            ok: true as const,
            draftId: `pact-${ctx.runId}-v1`,
            sha256: "1".repeat(64),
            markdown: renderPact([v1Task]),
            tasks: [v1Task],
            version: 1,
            coverage: { ok: true, coveredFailures: [], uncoveredFailures: [] },
          };
        },
        workerRunner: async (ctx) => {
          seenTitles.push(ctx.task.title);
          const rel = ctx.task.files[0] ?? "b.txt";
          fs.writeFileSync(path.join(ctx.worktreeDir, rel), "edited\n", "utf8");
          childProcess.execFileSync("git", ["add", rel], { cwd: ctx.worktreeDir });
          childProcess.execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-m", "T1"], {
            cwd: ctx.worktreeDir,
          });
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
        finalCheckRunner: async () => ({
          ok: true,
          passed: true,
          installPassed: true,
          buildPassed: false,
          hasBuild: false,
          testsPassed: true,
          hasTests: true,
        }),
      });

      const editHandle = orch.startRun(runEditId);
      while (editHandle.getPhase() !== "pact_review") {
        await new Promise((r) => setTimeout(r, 15));
      }
      const editRes = await pactRoute(
        new Request(`http://test/api/runs/${runEditId}/pact`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-invite-code": "edit-stop-invite" },
          body: JSON.stringify({ action: "edit", tasks: [v2Task] }),
        }),
        { params: Promise.resolve({ runId: runEditId }) }
      );
      assert.equal(editRes.status, 200);
      assert.equal(extractPactState(runEditId, eventStore).latestVersion, 2);

      const approveRes = await pactRoute(
        new Request(`http://test/api/runs/${runEditId}/pact`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-invite-code": "edit-stop-invite" },
          body: JSON.stringify({
            action: "approve",
            approvedTaskIds: ["T1"],
            budget: { maxMinutes: 30, maxParallel: 2 },
          }),
        }),
        { params: Promise.resolve({ runId: runEditId }) }
      );
      assert.equal(approveRes.status, 200);
      const editFinal = await editHandle.promise;
      assert.equal(editFinal.outcome, "resurrected");
      assert.deepEqual(seenTitles, ["Edited v2"], "Scheduler must execute the user-edited v2 Pact task");

      // Part B: stop via POST /pact persists early-exit artifacts and transitions handle to done without duplicate run.done
      const runStopId = "run-pact-stop-artifacts";
      const shaStop = setupRepo(runStopId);
      runStore.createRun({
        runId: runStopId,
        url: "https://github.com/git-graveyard/demo",
        sha: shaStop,
        phase: "queued",
        inviteCodeHash: invite.codeHash,
        caps: { maxMinutes: 30, maxParallel: 2 },
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
      const stopHandle = orch.startRun(runStopId);
      while (stopHandle.getPhase() !== "pact_review") {
        await new Promise((r) => setTimeout(r, 15));
      }
      const stopRes = await pactRoute(
        new Request(`http://test/api/runs/${runStopId}/pact`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-invite-code": "edit-stop-invite" },
          body: JSON.stringify({ action: "stop", reason: "Stopped in test" }),
        }),
        { params: Promise.resolve({ runId: runStopId }) }
      );
      assert.equal(stopRes.status, 200);
      const stopFinal = await stopHandle.promise;
      assert.equal(stopFinal.outcome, "cancelled");
      assert.equal(stopHandle.getPhase(), "done");
      assert.ok(
        fs.existsSync(path.join(runsDir, runStopId, "artifacts", "report.md")),
        "early-exit report.md must be persisted on web pact stop"
      );
      const doneEvents = eventStore.getEvents(runStopId, { kinds: ["run.done"] });
      assert.equal(doneEvents.length, 1, "run.done must not be duplicated");

      await orch.shutdown();
      await host.stop({ closeStores: true });
    } finally {
      try {
        fs.rmSync(tmp, { recursive: true, force: true });
      } catch {}
    }
  });
});
