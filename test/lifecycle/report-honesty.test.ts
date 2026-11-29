import { describe, it, beforeEach, afterEach } from "node:test";
import * as assert from "node:assert/strict";
import * as childProcess from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  buildReportStepArtifacts,
  buildVerifyResultArtifact,
} from "../../lib/lifecycle/report-step";
import { engineVersion } from "../../lib/engine/engine-version";
import {
  RunOrchestrator,
  resetRunOrchestrator,
  type ExhumeRunnerContext,
  type PlanRunnerContext,
} from "../../lib/orchestrator/run-orchestrator";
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
import { GitService } from "../../lib/git/git-service";
import { parsePact } from "../../lib/pact/pact-parser";
import { createDeathCertificate } from "../../lib/exhume/death-certificate";
import { buildVerdictRecord } from "../../lib/warden/warden-review";
import type {
  WorkerContext,
  WardenReviewContext,
} from "../../lib/scheduler/dispatcher";

interface RepoFixture {
  tmpDir: string;
  runsDir: string;
  gitDir: string;
  baseSha: string;
}

function createRepoFixture(
  runId: string,
  pkgJson: Record<string, unknown> | null
): RepoFixture {
  const tmpDir = fs.mkdtempSync(
    path.join(os.tmpdir(), `report-honesty-${runId}-`)
  );
  const runsDir = path.join(tmpDir, "runs");
  const gitDir = path.join(runsDir, runId, "git");
  fs.mkdirSync(gitDir, { recursive: true });

  const runGit = (args: string[]): string => {
    return childProcess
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
  };

  runGit(["init", "--initial-branch=main", "."]);
  runGit(["config", "user.name", "Test Runner"]);
  runGit(["config", "user.email", "runner@example.test"]);
  runGit(["config", "commit.gpgsign", "false"]);

  if (pkgJson !== null) {
    fs.writeFileSync(
      path.join(gitDir, "package.json"),
      JSON.stringify(pkgJson, null, 2),
      "utf8"
    );
  }
  fs.writeFileSync(path.join(gitDir, "index.js"), "exports.ok = true;\n", "utf8");
  fs.writeFileSync(path.join(gitDir, "test.js"), "process.exit(0);\n", "utf8");

  runGit(["add", "."]);
  runGit(["commit", "-m", "Initial commit"]);

  const baseSha = runGit(["rev-parse", "HEAD"]);
  runGit(["branch", `graveyard/${runId}`, baseSha]);

  return { tmpDir, runsDir, gitDir, baseSha };
}

describe("report-honesty", () => {
  const tmpDirs: string[] = [];
  const activeHosts: RuntimeHost[] = [];
  const activeOrchestrators: RunOrchestrator[] = [];

  function createEnv(
    fixture: RepoFixture,
    backend: any = { kind: "mock-non-container" }
  ) {
    const eventStore = new EventStore(path.join(fixture.tmpDir, "events.db"));
    const runStore = new RunStore(path.join(fixture.tmpDir, "runs.db"));
    const logStore = new LogStore({ dir: path.join(fixture.tmpDir, "logs") });
    const host = new RuntimeHost({
      skipReconcile: true,
      eventStore,
      runStore,
      logStore,
      backend,
      closeStoresOnShutdown: true,
    });
    activeHosts.push(host);
    const gitService = new GitService({ runsDir: fixture.runsDir });
    return { eventStore, runStore, logStore, host, gitService };
  }

  beforeEach(async () => {
    await resetRunOrchestrator();
    await resetRuntimeHost({ closeStores: true });
    resetDefaultEventStore();
    resetDefaultRunStore();
    resetDefaultLogStore();
  });

  afterEach(async () => {
    for (const orch of activeOrchestrators) {
      try {
        await orch.shutdown();
      } catch {}
    }
    activeOrchestrators.length = 0;

    for (const host of activeHosts) {
      try {
        await host.stop({ closeStores: true });
      } catch {}
    }
    activeHosts.length = 0;

    await resetRunOrchestrator();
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

  it("renders 'not recorded' rather than 'unknown' when repository metadata is absent", () => {
    const result = buildReportStepArtifacts({
      runId: "run-missing-meta",
      verifyResult: {
        ok: false,
        passed: false,
        installPassed: null,
        buildPassed: null,
        testsPassed: null,
      },
    });

    assert.ok(!result.report.markdown.includes("unknown"));
    assert.ok(result.report.markdown.includes("- **Repository:** not recorded"));
    assert.ok(result.report.markdown.includes("- **Base SHA:** `not recorded`"));
    assert.ok(
      result.report.markdown.includes("- **Integration Head:** `not recorded`")
    );
    assert.ok(
      result.report.markdown.includes("- **Engine Version:** `not recorded`")
    );
    assert.equal(result.report.data.owner, "not recorded");
    assert.equal(result.report.data.repo, "not recorded");
    assert.equal(result.report.data.baseSha, "not recorded");
    assert.equal(result.report.data.headSha, "not recorded");
    assert.equal(result.report.data.engineVersion, "not recorded");
  });

  it("never marks verify-result as passed when steps did not run (all null)", () => {
    const verify = buildVerifyResultArtifact("run-unrun", {
      installPassed: null,
      buildPassed: null,
      hasBuild: false,
      testsPassed: null,
      hasTests: true,
    });

    assert.equal(verify.ok, false);
    assert.equal(verify.passed, false);
  });

  it("renders 'not run (no build script)' in report when hasBuild is unknown and Death Certificate records no build script", () => {
    const cert = createDeathCertificate({
      runId: "run-no-build-cert",
      baseSha: "1111111111111111111111111111111111111111",
      install: { step: "install", status: "passed", command: "npm install" },
      build: {
        step: "build",
        status: "not run",
        reason: "no build script",
        command: "npm run build",
      },
      test: {
        step: "test",
        status: "failed",
        command: "npm test",
        exitCode: 1,
      },
      failures: [{ step: "test", class: "test_failed", message: "test failed" }],
    });

    const result = buildReportStepArtifacts({
      runId: "run-no-build-cert",
      owner: "acme",
      repo: "widget",
      baseSha: cert.baseSha,
      integrationHead: "2222222222222222222222222222222222222222",
      engineVersion,
      verifyResult: {
        passed: true,
        installPassed: true,
        buildPassed: true,
        testsPassed: true,
        hasTests: true,
      },
      deathCertificate: cert,
      tasks: [{ id: "T1", state: "merged" }],
    });

    assert.equal(cert.build.status, "not run");
    assert.equal(cert.build.reason, "no build script");
    assert.ok(
      result.report.markdown.includes("- Build: not run (no build script)")
    );
    assert.ok(!result.report.markdown.includes("- Build: passed"));
  });

  it("orchestrator report includes real owner/repo, baseSha, integrationHead, engineVersion and fallback final-check never reports install or build as passed", async () => {
    const runId = "run-honest-fallback";
    const fixture = createRepoFixture(runId, {
      name: "example-pkg",
      version: "1.0.0",
      scripts: {
        build: "node -e 'process.exit(0)'",
        test: "node test.js",
      },
    });
    tmpDirs.push(fixture.tmpDir);

    const { host, gitService, runStore } = createEnv(fixture);

    runStore.createRun({
      runId,
      url: "https://github.com/octocat/example-pkg.git",
      sha: fixture.baseSha,
      phase: "queued",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    const pactMarkdown = `
- [ ] T1. Fix feature
  - role: bonesetter
  - depends:
  - files: index.js
  - accept: node test.js
  - hard: no
  - rules: M1
`;

    let integrationHeadAfterMerge = "";

    const orchestrator = new RunOrchestrator({
      host,
      gitService,
      runsDir: fixture.runsDir,
      exhumeRunner: async (ctx: ExhumeRunnerContext) => ({
        healthy: false,
        deathCertificate: createDeathCertificate({
          runId: ctx.runId,
          baseSha: ctx.baseSha,
          repoUrl: ctx.repoUrl,
          install: { step: "install", status: "passed", command: "npm install" },
          build: { step: "build", status: "passed", command: "npm run build" },
          test: { step: "test", status: "failed", command: "npm test", exitCode: 1 },
          failures: [{ step: "test", class: "test_failed", message: "failed" }],
        }),
        rows: [],
        manifestInspection: {} as any,
        wallClockTimeoutHit: false,
      }),
      planRunner: async (ctx: PlanRunnerContext) => {
        const parsed = parsePact(pactMarkdown);
        return {
          ok: true as const,
          draftId: `pact-${ctx.runId}-v1`,
          sha256: "a".repeat(64),
          markdown: pactMarkdown,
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
        fs.writeFileSync(
          path.join(ctx.worktreeDir, "index.js"),
          "exports.ok = true; exports.fixed = true;\n",
          "utf8"
        );
        childProcess.execFileSync("git", ["add", "index.js"], {
          cwd: ctx.worktreeDir,
        });
        childProcess.execFileSync("git", ["commit", "-m", "Fix feature"], {
          cwd: ctx.worktreeDir,
        });
        return { ok: true, taskId: ctx.taskId, worktreeDir: ctx.worktreeDir };
      },
      wardenRunner: async (ctx: WardenReviewContext) => {
        integrationHeadAfterMerge = ctx.candidateSha;
        return buildVerdictRecord(ctx.candidateSha, {
          diff: ctx.diff,
          candidateSha256: ctx.candidateSha256,
          tree: ctx.candidateTree,
          install: { ok: true, ref: "cmd:install" },
          build: { ok: true, ref: "cmd:build" },
          accept: { ok: true, ref: "cmd:accept", exitCode: 0 },
          tests: { ok: true, ref: "cmd:tests" },
          noTestWeakening: true,
        });
      },
    });
    activeOrchestrators.push(orchestrator);

    const handle = orchestrator.startRun(runId);
    await handle.promise;

    const finalCheck = handle.finalCheckResult;
    assert.ok(finalCheck, "finalCheckResult must be populated");
    assert.equal(finalCheck.installPassed, null);
    assert.equal(finalCheck.buildPassed, null);
    assert.equal(finalCheck.testsPassed, null);
    assert.equal(finalCheck.hasBuild, true);
    assert.equal(finalCheck.hasTests, true);
    assert.equal(finalCheck.passed, false);
    assert.equal(finalCheck.ok, false);

    const reportPath = path.join(fixture.runsDir, runId, "artifacts", "report.md");
    const reportMd = fs.readFileSync(reportPath, "utf8");
    const realIntegrationHead = await gitService.getIntegrationHeadSha(
      runId,
      fixture.gitDir
    );
    assert.ok(integrationHeadAfterMerge.length === 40);

    assert.ok(reportMd.includes("- **Repository:** octocat/example-pkg"));
    assert.ok(reportMd.includes(`- **Base SHA:** \`${fixture.baseSha}\``));
    assert.ok(
      reportMd.includes(`- **Integration Head:** \`${realIntegrationHead}\``)
    );
    assert.ok(reportMd.includes(`- **Engine Version:** \`${engineVersion}\``));
    assert.ok(!reportMd.includes("unknown"));

    assert.ok(reportMd.includes("- Install: not run"));
    assert.ok(reportMd.includes("- Build: not run"));
    assert.ok(reportMd.includes("- Tests: not run"));
    assert.ok(!reportMd.includes("- Install: passed"));
    assert.ok(!reportMd.includes("- Build: passed"));
    assert.ok(!reportMd.includes("- Tests: passed"));
  });

  it("shows 'not run (no build script)' in both Death Certificate and report for a repository without a build script", async () => {
    const runId = "run-no-build-e2e";
    const fixture = createRepoFixture(runId, {
      name: "no-build-pkg",
      version: "1.0.0",
      scripts: {
        test: "node test.js",
      },
    });
    tmpDirs.push(fixture.tmpDir);

    const mockDockerBackend = {
      kind: "instabox-docker",
      async create() {
        return {
          id: "mock-box-1",
          async run() {
            return { exitCode: 0, stdoutTail: "ok", stderrTail: "" };
          },
          async destroy() {},
        };
      },
      async destroy() {},
    };

    const { host, gitService, runStore } = createEnv(fixture, mockDockerBackend);

    runStore.createRun({
      runId,
      url: "https://github.com/octocat/no-build-pkg",
      sha: fixture.baseSha,
      phase: "queued",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    const pactMarkdown = `
- [ ] T1. Fix test
  - role: bonesetter
  - depends:
  - files: index.js
  - accept: node test.js
  - hard: no
  - rules: M1
`;

    const orchestrator = new RunOrchestrator({
      host,
      gitService,
      runsDir: fixture.runsDir,
      exhumeRunner: async (ctx: ExhumeRunnerContext) => ({
        healthy: false,
        deathCertificate: createDeathCertificate({
          runId: ctx.runId,
          baseSha: ctx.baseSha,
          repoUrl: ctx.repoUrl,
          install: { step: "install", status: "passed", command: "npm install" },
          build: {
            step: "build",
            status: "not run",
            reason: "no build script",
            command: "npm run build",
          },
          test: { step: "test", status: "failed", command: "npm test", exitCode: 1 },
          failures: [{ step: "test", class: "test_failed", message: "failed" }],
        }),
        rows: [],
        manifestInspection: {} as any,
        wallClockTimeoutHit: false,
      }),
      planRunner: async (ctx: PlanRunnerContext) => {
        const parsed = parsePact(pactMarkdown);
        return {
          ok: true as const,
          draftId: `pact-${ctx.runId}-v1`,
          sha256: "b".repeat(64),
          markdown: pactMarkdown,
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
        fs.writeFileSync(
          path.join(ctx.worktreeDir, "index.js"),
          "exports.ok = true; exports.patched = true;\n",
          "utf8"
        );
        childProcess.execFileSync("git", ["add", "index.js"], {
          cwd: ctx.worktreeDir,
        });
        childProcess.execFileSync("git", ["commit", "-m", "Fix"], {
          cwd: ctx.worktreeDir,
        });
        return { ok: true, taskId: ctx.taskId, worktreeDir: ctx.worktreeDir };
      },
      wardenRunner: async (ctx: WardenReviewContext) =>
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
    activeOrchestrators.push(orchestrator);

    const handle = orchestrator.startRun(runId);
    const result = await handle.promise;
    assert.equal(result.outcome, "resurrected");

    const artifactsDir = path.join(fixture.runsDir, runId, "artifacts");
    const certJson = JSON.parse(
      fs.readFileSync(path.join(artifactsDir, "death-certificate.json"), "utf8")
    );
    const reportMd = fs.readFileSync(path.join(artifactsDir, "report.md"), "utf8");

    assert.equal(certJson.build.status, "not run");
    assert.equal(certJson.build.reason, "no build script");
    assert.ok(reportMd.includes("- **Repository:** octocat/no-build-pkg"));
    assert.ok(reportMd.includes(`- **Base SHA:** \`${fixture.baseSha}\``));
    assert.ok(reportMd.includes(`- **Engine Version:** \`${engineVersion}\``));
    assert.ok(reportMd.includes("- Build: not run (no build script)"));
    assert.ok(!reportMd.includes("- Build: passed"));
  });

  it("early exit report also records real owner/repo, baseSha, and engineVersion", async () => {
    const runId = "run-early-meta";
    const fixture = createRepoFixture(runId, {
      name: "healthy-pkg",
      version: "1.0.0",
      scripts: { test: "node test.js" },
    });
    tmpDirs.push(fixture.tmpDir);

    const { host, gitService, runStore } = createEnv(fixture);

    runStore.createRun({
      runId,
      url: "https://github.com/octocat/healthy-pkg",
      sha: fixture.baseSha,
      phase: "queued",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    const orchestrator = new RunOrchestrator({
      host,
      gitService,
      runsDir: fixture.runsDir,
      exhumeRunner: async (ctx: ExhumeRunnerContext) => ({
        healthy: true,
        outcome: "healthy_already" as const,
        earlyCompleted: true,
        deathCertificate: createDeathCertificate({
          runId: ctx.runId,
          baseSha: ctx.baseSha,
          repoUrl: ctx.repoUrl,
          install: { step: "install", status: "passed", command: "npm install" },
          build: {
            step: "build",
            status: "not run",
            reason: "no build script",
            command: "npm run build",
          },
          test: { step: "test", status: "passed", command: "npm test", exitCode: 0 },
          failures: [],
        }),
        rows: [],
        manifestInspection: {} as any,
        wallClockTimeoutHit: false,
      }),
    });
    activeOrchestrators.push(orchestrator);

    const handle = orchestrator.startRun(runId);
    const result = await handle.promise;
    assert.equal(result.outcome, "healthy_already");

    const reportMd = fs.readFileSync(
      path.join(fixture.runsDir, runId, "artifacts", "report.md"),
      "utf8"
    );
    assert.ok(reportMd.includes("- **Repository:** octocat/healthy-pkg"));
    assert.ok(reportMd.includes(`- **Base SHA:** \`${fixture.baseSha}\``));
    assert.ok(reportMd.includes(`- **Engine Version:** \`${engineVersion}\``));
    assert.ok(reportMd.includes("- Build: not run (no build script)"));
    assert.ok(!reportMd.includes("unknown"));
  });

  it("fallback final-check reports hasBuild: null and hasTests: null when package.json is absent", async () => {
    const runId = "run-no-pkg";
    const fixture = createRepoFixture(runId, null);
    tmpDirs.push(fixture.tmpDir);

    const { host, gitService, runStore } = createEnv(fixture);

    runStore.createRun({
      runId,
      url: "https://github.com/octocat/no-pkg",
      sha: fixture.baseSha,
      phase: "queued",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    const pactMarkdown = `
- [ ] T1. Fix file
  - role: bonesetter
  - depends:
  - files: index.js
  - accept: echo ok
  - hard: no
  - rules: M1
`;

    const orchestrator = new RunOrchestrator({
      host,
      gitService,
      runsDir: fixture.runsDir,
      exhumeRunner: async (ctx: ExhumeRunnerContext) => ({
        healthy: false,
        deathCertificate: createDeathCertificate({
          runId: ctx.runId,
          baseSha: ctx.baseSha,
          install: { step: "install", status: "not run", command: "(none)" },
          build: { step: "build", status: "not run", reason: "no build script", command: "(none)" },
          test: { step: "test", status: "failed", command: "echo fail", exitCode: 1 },
          failures: [{ step: "test", class: "test_failed", message: "failed" }],
        }),
        rows: [],
        manifestInspection: {} as any,
        wallClockTimeoutHit: false,
      }),
      planRunner: async (ctx: PlanRunnerContext) => {
        const parsed = parsePact(pactMarkdown);
        return {
          ok: true as const,
          draftId: `pact-${ctx.runId}-v1`,
          sha256: "c".repeat(64),
          markdown: pactMarkdown,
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
        fs.writeFileSync(
          path.join(ctx.worktreeDir, "index.js"),
          "exports.ok = true; exports.updated = true;\n",
          "utf8"
        );
        childProcess.execFileSync("git", ["add", "index.js"], {
          cwd: ctx.worktreeDir,
        });
        childProcess.execFileSync("git", ["commit", "-m", "Update"], {
          cwd: ctx.worktreeDir,
        });
        return { ok: true, taskId: ctx.taskId, worktreeDir: ctx.worktreeDir };
      },
      wardenRunner: async (ctx: WardenReviewContext) =>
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
    activeOrchestrators.push(orchestrator);

    const handle = orchestrator.startRun(runId);
    await handle.promise;

    const finalCheck = handle.finalCheckResult;
    assert.ok(finalCheck);
    assert.equal(finalCheck.installPassed, null);
    assert.equal(finalCheck.buildPassed, null);
    assert.equal(finalCheck.testsPassed, null);
    assert.equal(finalCheck.hasBuild, null);
    assert.equal(finalCheck.hasTests, null);
    assert.equal(finalCheck.passed, false);
    assert.equal(finalCheck.ok, false);
  });

  it("fallback final-check detects hasBuild: false and hasTests: true from package.json without claiming passed", async () => {
    const runId = "run-fallback-no-build";
    const fixture = createRepoFixture(runId, {
      name: "fallback-no-build",
      version: "1.0.0",
      scripts: { test: "node test.js" },
    });
    tmpDirs.push(fixture.tmpDir);

    const { host, gitService, runStore } = createEnv(fixture);

    runStore.createRun({
      runId,
      url: "https://github.com/octocat/fallback-no-build",
      sha: fixture.baseSha,
      phase: "queued",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    const pactMarkdown = `
- [ ] T1. Fix file
  - role: bonesetter
  - depends:
  - files: index.js
  - accept: node test.js
  - hard: no
  - rules: M1
`;

    const orchestrator = new RunOrchestrator({
      host,
      gitService,
      runsDir: fixture.runsDir,
      exhumeRunner: async (ctx: ExhumeRunnerContext) => ({
        healthy: false,
        deathCertificate: createDeathCertificate({
          runId: ctx.runId,
          baseSha: ctx.baseSha,
          install: { step: "install", status: "passed", command: "npm install" },
          build: {
            step: "build",
            status: "not run",
            reason: "no build script",
            command: "npm run build",
          },
          test: { step: "test", status: "failed", command: "npm test", exitCode: 1 },
          failures: [{ step: "test", class: "test_failed", message: "failed" }],
        }),
        rows: [],
        manifestInspection: {} as any,
        wallClockTimeoutHit: false,
      }),
      planRunner: async (ctx: PlanRunnerContext) => {
        const parsed = parsePact(pactMarkdown);
        return {
          ok: true as const,
          draftId: `pact-${ctx.runId}-v1`,
          sha256: "d".repeat(64),
          markdown: pactMarkdown,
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
        fs.writeFileSync(
          path.join(ctx.worktreeDir, "index.js"),
          "exports.ok = true; exports.patched = true;\n",
          "utf8"
        );
        childProcess.execFileSync("git", ["add", "index.js"], {
          cwd: ctx.worktreeDir,
        });
        childProcess.execFileSync("git", ["commit", "-m", "Patch"], {
          cwd: ctx.worktreeDir,
        });
        return { ok: true, taskId: ctx.taskId, worktreeDir: ctx.worktreeDir };
      },
      wardenRunner: async (ctx: WardenReviewContext) =>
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
    activeOrchestrators.push(orchestrator);

    const handle = orchestrator.startRun(runId);
    await handle.promise;

    const finalCheck = handle.finalCheckResult;
    assert.ok(finalCheck);
    assert.equal(finalCheck.installPassed, null);
    assert.equal(finalCheck.buildPassed, null);
    assert.equal(finalCheck.testsPassed, null);
    assert.equal(finalCheck.hasBuild, false);
    assert.equal(finalCheck.hasTests, true);
    assert.equal(finalCheck.passed, false);
    assert.equal(finalCheck.ok, false);

    const artifactsDir = path.join(fixture.runsDir, runId, "artifacts");
    const certJson = JSON.parse(
      fs.readFileSync(path.join(artifactsDir, "death-certificate.json"), "utf8")
    );
    const reportMd = fs.readFileSync(path.join(artifactsDir, "report.md"), "utf8");

    assert.equal(certJson.build.status, "not run");
    assert.equal(certJson.build.reason, "no build script");
    assert.ok(reportMd.includes("- Install: not run"));
    assert.ok(reportMd.includes("- Build: not run (no build script)"));
    assert.ok(reportMd.includes("- Tests: not run"));
    assert.ok(!reportMd.includes("- Install: passed"));
    assert.ok(!reportMd.includes("- Build: passed"));
  });
});
