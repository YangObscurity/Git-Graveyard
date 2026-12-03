import { describe, it, afterEach } from "node:test";
import * as assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { RunOrchestrator } from "../../lib/orchestrator/run-orchestrator";
import { RuntimeHost, resetRuntimeHost } from "../../lib/runtime/runtime-host";
import { RunStore } from "../../lib/runs/run-store";
import { EventStore } from "../../lib/events/event-store";
import { LogStore } from "../../lib/events/log-store";
import { GitService } from "../../lib/git/git-service";
import { BOX_COMMAND_ENV } from "../../lib/backend/box-env";
import { releaseRunNetworkPolicy } from "../../lib/backend/network-policy";
import type {
  ExecutionBackend,
  ExecRequest,
  ExecResult,
  Sandbox,
  SandboxSpec,
} from "../../lib/backend/types";

interface RecordedCall {
  argv: string[];
  env?: Record<string, string>;
}

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initGitRepoWithBranch(
  baseDir: string,
  runId: string,
  files: Record<string, string>
): { gitDir: string; runsDir: string; baseSha: string } {
  const runsDir = path.join(baseDir, "runs");
  const gitDir = path.join(runsDir, runId, "git");
  fs.mkdirSync(gitDir, { recursive: true });

  for (const [relPath, content] of Object.entries(files)) {
    const fullPath = path.join(gitDir, relPath);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, content, "utf-8");
  }

  const runGit = (args: string[]): string =>
    execFileSync("git", args, {
      cwd: gitDir,
      encoding: "utf-8",
      env: {
        PATH: process.env.PATH,
        LANG: "C.UTF-8",
        HOME: baseDir,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_TERMINAL_PROMPT: "0",
      } as unknown as NodeJS.ProcessEnv,
    }).trim();

  runGit(["init", "--initial-branch=main", "."]);
  runGit(["config", "user.name", "Test Runner"]);
  runGit(["config", "user.email", "runner@example.test"]);
  runGit(["add", "--all"]);
  runGit(["commit", "--allow-empty", "-m", "initial commit"]);
  const baseSha = runGit(["rev-parse", "HEAD"]);
  runGit(["branch", `graveyard/${runId}`, baseSha]);

  return { gitDir, runsDir, baseSha };
}

function createFakeSandboxBackend(
  recordedCalls: RecordedCall[],
  recordedSpecs: SandboxSpec[],
  exitCodeForArgv: (argv: string[]) => number
): ExecutionBackend {
  return {
    kind: "instabox-docker",
    async create(spec: SandboxSpec): Promise<Sandbox> {
      recordedSpecs.push(spec);
      return {
        id: spec.idempotencyKey,
        async exec() {
          throw new Error("not used");
        },
        async run(req: ExecRequest): Promise<ExecResult> {
          recordedCalls.push({ argv: [...req.argv], env: req.env });
          const exitCode = exitCodeForArgv(req.argv);
          return {
            logRef: `log-${recordedCalls.length}`,
            oomKilled: false,
            timedOut: false,
            exitCode,
            stdoutTail: exitCode === 0 ? "ok" : "",
            stderrTail: exitCode === 0 ? "" : `exit ${exitCode}`,
          };
        },
        async wait() {
          return { exitCode: 0 };
        },
        async stop() {},
        async destroy() {},
      };
    },
  };
}

describe("RunOrchestrator defaultFinalCheckRunner: Python & empty repos", () => {
  const createdTempDirs: string[] = [];
  const createdRunIds: string[] = [];
  const createdHosts: RuntimeHost[] = [];

  afterEach(async () => {
    for (const h of createdHosts.splice(0)) {
      try {
        await h.stop({ closeStores: true });
      } catch {}
    }
    for (const runId of createdRunIds.splice(0)) {
      try {
        releaseRunNetworkPolicy(runId);
      } catch {}
    }
    try {
      await resetRuntimeHost();
    } catch {}
    for (const dir of createdTempDirs.splice(0)) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {}
    }
  });

  function setupOrchestrator(
    baseDir: string,
    runsDir: string,
    runId: string,
    baseSha: string,
    backend: ExecutionBackend
  ) {
    const runStore = new RunStore({ path: ":memory:" });
    const eventStore = new EventStore({ path: ":memory:" });
    const logStore = new LogStore({ dir: path.join(baseDir, "logs") });
    const host = new RuntimeHost({
      runStore,
      eventStore,
      logStore,
      backend,
      skipReconcile: true,
    });
    createdHosts.push(host);
    createdRunIds.push(runId);

    runStore.createRun({
      runId,
      url: "https://github.com/example/py-repo",
      sha: baseSha,
      phase: "final_check",
    });

    const gitService = new GitService({ runsDir });
    const orchestrator = new RunOrchestrator({
      host,
      runsDir,
      gitService,
      boxImage: "python:3.12-bookworm@sha256:" + "a".repeat(64),
    });

    return { orchestrator, runStore, host };
  }

  it("runs pip install -r requirements.txt and detected pytest command with BOX_COMMAND_ENV", async () => {
    const tmp = makeTempDir("fc-py-pass-");
    createdTempDirs.push(tmp);
    const runId = "run-fc-py-pass";
    const { gitDir, runsDir, baseSha } = initGitRepoWithBranch(tmp, runId, {
      "requirements.txt": "requests==2.31.0\n",
      "requirements-dev.txt": "pytest>=7.0\n",
      "tests/test_app.py": "def test_ok():\n    assert True\n",
    });

    const calls: RecordedCall[] = [];
    const specs: SandboxSpec[] = [];
    const backend = createFakeSandboxBackend(calls, specs, () => 0);
    const { orchestrator, runStore } = setupOrchestrator(
      tmp,
      runsDir,
      runId,
      baseSha,
      backend
    );

    const res = await (orchestrator as any).defaultFinalCheckRunner({
      runId,
      runDir: path.join(runsDir, runId),
      gitDir,
      baseSha,
      backend,
      gitService: new GitService({ runsDir }),
    });

    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0].argv, [
      "pip",
      "install",
      "-r",
      "requirements.txt",
      "-r",
      "requirements-dev.txt",
    ]);
    assert.deepEqual(calls[1].argv, ["python3", "-m", "pytest"]);
    for (const call of calls) {
      assert.deepEqual(call.env, BOX_COMMAND_ENV);
    }
    assert.deepEqual(specs[0].env, BOX_COMMAND_ENV);

    assert.equal(res.passed, true);
    assert.equal(res.ok, true);
    assert.equal(res.installPassed, true);
    assert.equal(res.hasBuild, false);
    assert.equal(res.hasTests, true);
    assert.equal(res.testsPassed, true);

    const rows = (runStore.getRun(runId)?.metadata as any)?.beforeAfterRows;
    const buildRow = rows.find((r: any) => r.key === "build");
    assert.equal(buildRow.after.status, "not run (no build script)");
  });

  it("does not run tests and marks passed: false when install fails", async () => {
    const tmp = makeTempDir("fc-py-install-fail-");
    createdTempDirs.push(tmp);
    const runId = "run-fc-py-install-fail";
    const { gitDir, runsDir, baseSha } = initGitRepoWithBranch(tmp, runId, {
      "requirements.txt": "nonexistent-pkg==9.9.9\n",
      "tests/test_app.py": "import unittest\n",
    });

    const calls: RecordedCall[] = [];
    const specs: SandboxSpec[] = [];
    const backend = createFakeSandboxBackend(calls, specs, (argv) =>
      argv[0] === "pip" ? 1 : 0
    );
    const { orchestrator, runStore } = setupOrchestrator(
      tmp,
      runsDir,
      runId,
      baseSha,
      backend
    );

    const res = await (orchestrator as any).defaultFinalCheckRunner({
      runId,
      runDir: path.join(runsDir, runId),
      gitDir,
      baseSha,
      backend,
      gitService: new GitService({ runsDir }),
    });

    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].argv, ["pip", "install", "-r", "requirements.txt"]);
    assert.equal(res.passed, false);
    assert.equal(res.ok, false);
    assert.equal(res.installPassed, false);
    assert.equal(res.testsPassed, null);

    const rows = (runStore.getRun(runId)?.metadata as any)?.beforeAfterRows;
    const testsRow = rows.find((r: any) => r.key === "tests_repo");
    assert.equal(testsRow.after.status, "not run");
  });

  it("records no tests found and testsPassed: null when Python test runner returns exit code 5", async () => {
    const tmp = makeTempDir("fc-py-exit5-");
    createdTempDirs.push(tmp);
    const runId = "run-fc-py-exit5";
    const { gitDir, runsDir, baseSha } = initGitRepoWithBranch(tmp, runId, {
      "requirements.txt": "six==1.16.0\n",
      "tests/test_empty.py": "# no test cases\n",
    });

    const calls: RecordedCall[] = [];
    const specs: SandboxSpec[] = [];
    const backend = createFakeSandboxBackend(calls, specs, (argv) =>
      argv[0] === "python3" ? 5 : 0
    );
    const { orchestrator, runStore } = setupOrchestrator(
      tmp,
      runsDir,
      runId,
      baseSha,
      backend
    );

    const res = await (orchestrator as any).defaultFinalCheckRunner({
      runId,
      runDir: path.join(runsDir, runId),
      gitDir,
      baseSha,
      backend,
      gitService: new GitService({ runsDir }),
    });

    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1].argv, [
      "python3",
      "-m",
      "unittest",
      "discover",
      "-v",
    ]);
    assert.equal(res.hasTests, false);
    assert.equal(res.testsPassed, null);

    const rows = (runStore.getRun(runId)?.metadata as any)?.beforeAfterRows;
    const testsRow = rows.find((r: any) => r.key === "tests_repo");
    assert.equal(testsRow.after.status, "no tests found");
  });

  it("leaves install, build, and tests null with passed: false and no 'passed' cells for an empty tree", async () => {
    const tmp = makeTempDir("fc-empty-");
    createdTempDirs.push(tmp);
    const runId = "run-fc-empty";
    const { gitDir, runsDir, baseSha } = initGitRepoWithBranch(tmp, runId, {});

    const calls: RecordedCall[] = [];
    const specs: SandboxSpec[] = [];
    const backend = createFakeSandboxBackend(calls, specs, () => 0);
    const { orchestrator, runStore } = setupOrchestrator(
      tmp,
      runsDir,
      runId,
      baseSha,
      backend
    );

    const res = await (orchestrator as any).defaultFinalCheckRunner({
      runId,
      runDir: path.join(runsDir, runId),
      gitDir,
      baseSha,
      backend,
      gitService: new GitService({ runsDir }),
    });

    assert.equal(calls.length, 0);
    assert.equal(res.installPassed, null);
    assert.equal(res.buildPassed, null);
    assert.equal(res.testsPassed, null);
    assert.equal(res.hasBuild, null);
    assert.equal(res.hasTests, null);
    assert.equal(res.passed, false);
    assert.equal(res.ok, false);

    const rows = (runStore.getRun(runId)?.metadata as any)?.beforeAfterRows;
    assert.ok(Array.isArray(rows) && rows.length === 3);
    for (const row of rows) {
      assert.equal(row.after.status, "not run");
      assert.notEqual(row.after.status, "passed");
    }
  });
});
