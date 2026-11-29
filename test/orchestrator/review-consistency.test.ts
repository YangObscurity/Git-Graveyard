import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";

import { ArtifactCollector } from "../../lib/lifecycle/artifact-collector";
import { evaluateReportOutcome, evaluateReportOutcomeWithDetails } from "../../lib/lifecycle/outcome-evaluator";
import { buildReportStepArtifacts } from "../../lib/lifecycle/report-step";
import { inspectPythonManifests, inspectRepositoryManifests } from "../../lib/exhume/script-detector";
import { Scheduler } from "../../lib/scheduler/scheduler";
import { extractAndParsePact, buildGrammarRetryPrompt } from "../../lib/pact/pact-planner";
import type { PactTask } from "../../lib/pact/pact-parser";
import { ApprovalManager } from "../../lib/gateway/approval-manager";
import { EventStore } from "../../lib/events/event-store";
import { RunStore } from "../../lib/runs/run-store";
import { listPublishedRuns } from "../../lib/history/published-runs";
import { UNATTENDED_PRESET_APPROVALS } from "../../scripts/run-live-resurrection";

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
    assert.deepEqual(fromToml.test.testCommand, ["python", "-m", "pytest"]);

    const fromObj = inspectRepositoryManifests({
      files: ["pyproject.toml", "tests/test_a.py"],
      pyprojectToml: {
        tool: { poetry: { name: "demo" } },
        project: { "optional-dependencies": { test: ["pytest>=8"] } },
      },
    });
    assert.deepEqual(fromObj.test.testCommand, ["python", "-m", "pytest"]);
    assert.equal(fromObj.python?.packageManager, "poetry");

    const mixedUnittest = inspectPythonManifests([
      { path: "requirements.txt", content: "requests==2.31.0\n" },
      { path: "tests/test_smoke.py" },
      { path: "tests/feature_test.py" },
    ]);
    assert.deepEqual(mixedUnittest.test.testCommand, [
      "python",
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
});
