import { describe, it, afterEach } from "node:test";
import * as assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { TaskDispatcher } from "../../lib/scheduler/dispatcher";
import { Scheduler } from "../../lib/scheduler/scheduler";
import { GitService } from "../../lib/git/git-service";
import { RuntimeHost, resetRuntimeHost } from "../../lib/runtime/runtime-host";
import { RunStore } from "../../lib/runs/run-store";
import { EventStore } from "../../lib/events/event-store";
import { LogStore } from "../../lib/events/log-store";
import { BOX_COMMAND_ENV } from "../../lib/backend/box-env";
import { releaseRunNetworkPolicy } from "../../lib/backend/network-policy";
import { candidateSha256FromDiff } from "../../lib/merge/candidate-hash";
import { parsePact } from "../../lib/pact/pact-parser";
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

function initGitRepoAndWorktree(
  baseDir: string,
  runId: string,
  files: Record<string, string>
): { gitDir: string; runsDir: string; runDir: string; worktreeDir: string; baseSha: string } {
  const runsDir = path.join(baseDir, "runs");
  const runDir = path.join(runsDir, runId);
  const gitDir = path.join(runDir, "git");
  const worktreeDir = path.join(runDir, "worktree");
  fs.mkdirSync(gitDir, { recursive: true });
  fs.mkdirSync(worktreeDir, { recursive: true });

  for (const [relPath, content] of Object.entries(files)) {
    for (const root of [gitDir, worktreeDir]) {
      const fullPath = path.join(root, relPath);
      fs.mkdirSync(path.dirname(fullPath), { recursive: true });
      fs.writeFileSync(fullPath, content, "utf-8");
    }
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

  return { gitDir, runsDir, runDir, worktreeDir, baseSha };
}

function createFakeAuditBackend(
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

function makeCandidate() {
  const diff = [
    "diff --git a/app.py b/app.py",
    "--- a/app.py",
    "+++ b/app.py",
    "@@ -1 +1 @@",
    "-x = 1",
    "+x = 2",
    "",
  ].join("\n");
  return {
    candidateSha: "a".repeat(40),
    candidateSha256: candidateSha256FromDiff(diff),
    diff,
    tree: "b".repeat(40),
  };
}

describe("TaskDispatcher defaultWardenReview: Python & Node auditbox detection", () => {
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

  function createDispatcher(
    baseDir: string,
    runsDir: string,
    runDir: string,
    gitDir: string,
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
      phase: "legion",
    });

    const pactText = `
- [ ] T1. Fix package
  - role: bonesetter
  - depends:
  - files: requirements.txt
  - accept: python -c ok
  - hard: no
  - rules: M1
`;
    const parsed = parsePact(pactText);
    assert.equal(parsed.ok, true);
    const pactTasks = parsed.ok ? parsed.tasks : [];
    const scheduler = new Scheduler({
      pact: pactText,
      runId,
      approvedTaskIds: ["T1"],
      pactApproved: true,
      runParallelCap: 1,
    });

    const gitService = new GitService({ runsDir });
    const dispatcher = new TaskDispatcher({
      runId,
      scheduler,
      gitService,
      host,
      runDir,
      gitDir,
      baseSha,
    });

    return { dispatcher, task: pactTasks[0] };
  }

  it("runs pip install -r requirements.txt and unittest with BOX_COMMAND_ENV for Python repos", async () => {
    const tmp = makeTempDir("warden-py-unittest-");
    createdTempDirs.push(tmp);
    const runId = "run-warden-py-unittest";
    const { gitDir, runsDir, runDir, worktreeDir, baseSha } = initGitRepoAndWorktree(
      tmp,
      runId,
      {
        "requirements.txt": "requests==2.31.0\n",
        "app.py": "def add(a, b):\n    return a + b\n",
        "tests/test_app.py": "import unittest\n",
      }
    );

    const calls: RecordedCall[] = [];
    const specs: SandboxSpec[] = [];
    const backend = createFakeAuditBackend(calls, specs, () => 0);
    const { dispatcher, task } = createDispatcher(
      tmp,
      runsDir,
      runDir,
      gitDir,
      runId,
      baseSha,
      backend
    );

    const verdict = await (dispatcher as any).defaultWardenReview(
      task,
      makeCandidate(),
      "python -c ok",
      worktreeDir
    );

    assert.equal(verdict.verdict, "approve");
    assert.equal(verdict.approved, true);
    assert.deepEqual(
      calls.map((c) => c.argv),
      [
        ["pip", "install", "-r", "requirements.txt"],
        ["python", "-c", "ok"],
        ["python3", "-m", "unittest", "discover", "-v"],
      ]
    );
    assert.equal(specs.length, 1);
    assert.deepEqual(specs[0].env, BOX_COMMAND_ENV);
    for (const call of calls) {
      assert.deepEqual(call.env, BOX_COMMAND_ENV);
    }
    assert.equal((verdict.checks?.build as any)?.ref, "cmd:no-build-script");
  });

  it("runs python -m pytest when pytest is declared in manifests", async () => {
    const tmp = makeTempDir("warden-py-pytest-");
    createdTempDirs.push(tmp);
    const runId = "run-warden-py-pytest";
    const { gitDir, runsDir, runDir, worktreeDir, baseSha } = initGitRepoAndWorktree(
      tmp,
      runId,
      {
        "requirements.txt": "pytest>=7.0\n",
        "tests/test_app.py": "def test_ok():\n    assert True\n",
      }
    );

    const calls: RecordedCall[] = [];
    const specs: SandboxSpec[] = [];
    const backend = createFakeAuditBackend(calls, specs, () => 0);
    const { dispatcher, task } = createDispatcher(
      tmp,
      runsDir,
      runDir,
      gitDir,
      runId,
      baseSha,
      backend
    );

    const verdict = await (dispatcher as any).defaultWardenReview(
      task,
      makeCandidate(),
      "python -c ok",
      worktreeDir
    );

    assert.equal(verdict.verdict, "approve");
    assert.deepEqual(
      calls.map((c) => c.argv),
      [
        ["pip", "install", "-r", "requirements.txt"],
        ["python", "-c", "ok"],
        ["python3", "-m", "pytest"],
      ]
    );
    for (const call of calls) {
      assert.deepEqual(call.env, BOX_COMMAND_ENV);
    }
  });

  it("rejects the candidate when repository tests regress (they passed at the baseline) even if the acceptance command passes", async () => {
    const tmp = makeTempDir("warden-py-test-fail-");
    createdTempDirs.push(tmp);
    const runId = "run-warden-py-test-fail";
    const { gitDir, runsDir, runDir, worktreeDir, baseSha } = initGitRepoAndWorktree(
      tmp,
      runId,
      {
        "requirements.txt": "pytest>=7.0\n",
        "tests/test_app.py": "def test_fail():\n    assert False\n",
      }
    );

    const calls: RecordedCall[] = [];
    const specs: SandboxSpec[] = [];
    const backend = createFakeAuditBackend(calls, specs, (argv) =>
      argv.includes("pytest") ? 1 : 0
    );
    const { dispatcher, task } = createDispatcher(
      tmp,
      runsDir,
      runDir,
      gitDir,
      runId,
      baseSha,
      backend
    );
    (dispatcher as any).options.baselineTestsPassed = true;

    const verdict = await (dispatcher as any).defaultWardenReview(
      task,
      makeCandidate(),
      "python -c ok",
      worktreeDir
    );

    assert.equal(verdict.verdict, "reject");
    assert.equal(verdict.approved, false);
    assert.equal((verdict.checks?.accept as any)?.ok, true);
    assert.equal((verdict.checks?.tests as any)?.ok, false);
  });

  it("does not reject on tests that failed at the baseline and never passed since (not worse); acceptance decides", async () => {
    const tmp = makeTempDir("warden-py-not-worse-");
    createdTempDirs.push(tmp);
    const runId = "run-warden-py-not-worse";
    const { gitDir, runsDir, runDir, worktreeDir, baseSha } = initGitRepoAndWorktree(
      tmp,
      runId,
      {
        "requirements.txt": "pytest>=7.0\n",
        "tests/test_app.py": "def test_fail():\n    assert False\n",
      }
    );
    const calls: RecordedCall[] = [];
    const specs: SandboxSpec[] = [];
    const backend = createFakeAuditBackend(calls, specs, (argv) =>
      argv.includes("pytest") ? 1 : 0
    );
    const { dispatcher, task } = createDispatcher(
      tmp,
      runsDir,
      runDir,
      gitDir,
      runId,
      baseSha,
      backend
    );
    (dispatcher as any).options.baselineTestsPassed = false;

    const verdict = await (dispatcher as any).defaultWardenReview(
      task,
      makeCandidate(),
      "python -c ok",
      worktreeDir
    );
    const tests = verdict.checks?.tests as any;
    assert.equal(tests?.ok, true);
    assert.match(String(tests?.reason), /still fail \(exit 1\), as they did at the baseline; not worse/);
    assert.equal((verdict.checks?.accept as any)?.ok, true);
    assert.equal(verdict.approved, true);

    // Once tests have passed for some candidate, a later failure is a regression.
    (dispatcher as any).testsPassedSinceBaseline = true;
    const later = await (dispatcher as any).defaultWardenReview(
      task,
      makeCandidate(),
      "python -c ok",
      worktreeDir
    );
    assert.equal((later.checks?.tests as any)?.ok, false);
    assert.equal(later.approved, false);
  });

  it("treats exit code 5 as no tests found and decides the audit by acceptance", async () => {
    const tmp = makeTempDir("warden-py-exit5-");
    createdTempDirs.push(tmp);
    const runIdPass = "run-warden-py-exit5-pass";
    const repoPass = initGitRepoAndWorktree(tmp, runIdPass, {
      "requirements.txt": "six==1.16.0\n",
      "tests/test_empty.py": "# empty\n",
    });

    const callsPass: RecordedCall[] = [];
    const specsPass: SandboxSpec[] = [];
    const backendPass = createFakeAuditBackend(callsPass, specsPass, (argv) =>
      argv.includes("unittest") ? 5 : 0
    );
    const dPass = createDispatcher(
      tmp,
      repoPass.runsDir,
      repoPass.runDir,
      repoPass.gitDir,
      runIdPass,
      repoPass.baseSha,
      backendPass
    );

    const verdictPass = await (dPass.dispatcher as any).defaultWardenReview(
      dPass.task,
      makeCandidate(),
      "python -c ok",
      repoPass.worktreeDir
    );

    assert.equal(verdictPass.verdict, "approve");
    assert.equal(verdictPass.approved, true);
    assert.equal((verdictPass.checks?.tests as any)?.status, "no tests found");

    const runIdFail = "run-warden-py-exit5-fail";
    const repoFail = initGitRepoAndWorktree(tmp, runIdFail, {
      "requirements.txt": "six==1.16.0\n",
      "tests/test_empty.py": "# empty\n",
    });

    const callsFail: RecordedCall[] = [];
    const specsFail: SandboxSpec[] = [];
    const backendFail = createFakeAuditBackend(callsFail, specsFail, (argv) =>
      argv.includes("unittest") ? 5 : argv.includes("fail-accept") ? 1 : 0
    );
    const dFail = createDispatcher(
      tmp,
      repoFail.runsDir,
      repoFail.runDir,
      repoFail.gitDir,
      runIdFail,
      repoFail.baseSha,
      backendFail
    );

    const verdictFail = await (dFail.dispatcher as any).defaultWardenReview(
      dFail.task,
      makeCandidate(),
      "python -c fail-accept",
      repoFail.worktreeDir
    );

    assert.equal(verdictFail.verdict, "reject");
    assert.equal(verdictFail.approved, false);
  });

  it("does not run install/build/tests and rejects when no manifest is recognised", async () => {
    const tmp = makeTempDir("warden-no-manifest-");
    createdTempDirs.push(tmp);
    const runId = "run-warden-no-manifest";
    const { gitDir, runsDir, runDir, worktreeDir, baseSha } = initGitRepoAndWorktree(
      tmp,
      runId,
      {
        "app.py": "print('hello')\n",
        "tests/test_app.py": "def test_ok():\n    assert True\n",
      }
    );

    const calls: RecordedCall[] = [];
    const specs: SandboxSpec[] = [];
    const backend = createFakeAuditBackend(calls, specs, () => 0);
    const { dispatcher, task } = createDispatcher(
      tmp,
      runsDir,
      runDir,
      gitDir,
      runId,
      baseSha,
      backend
    );

    const verdict = await (dispatcher as any).defaultWardenReview(
      task,
      makeCandidate(),
      "python -c ok",
      worktreeDir
    );

    assert.equal(calls.length, 0);
    assert.equal(verdict.verdict, "reject");
    assert.equal(verdict.approved, false);
    assert.equal((verdict.checks?.install as any)?.ok, false);
    assert.equal((verdict.checks?.build as any)?.ok, false);
    assert.equal((verdict.checks?.tests as any)?.ok, false);
  });

  it("keeps the same npm commands for a Node tree with BOX_COMMAND_ENV", async () => {
    const tmp = makeTempDir("warden-node-");
    createdTempDirs.push(tmp);
    const runId = "run-warden-node";
    const { gitDir, runsDir, runDir, worktreeDir, baseSha } = initGitRepoAndWorktree(
      tmp,
      runId,
      {
        "package.json": JSON.stringify(
          {
            name: "node-pkg",
            version: "1.0.0",
            scripts: {
              build: "tsc",
              test: "node --test",
            },
          },
          null,
          2
        ),
        "package-lock.json": JSON.stringify({ name: "node-pkg", lockfileVersion: 3 }),
        "index.js": "module.exports = 1;\n",
      }
    );

    const calls: RecordedCall[] = [];
    const specs: SandboxSpec[] = [];
    const backend = createFakeAuditBackend(calls, specs, () => 0);
    const { dispatcher, task } = createDispatcher(
      tmp,
      runsDir,
      runDir,
      gitDir,
      runId,
      baseSha,
      backend
    );

    const verdict = await (dispatcher as any).defaultWardenReview(
      task,
      makeCandidate(),
      "node -e process.exit(0)",
      worktreeDir
    );

    assert.equal(verdict.verdict, "approve");
    assert.equal(verdict.approved, true);
    assert.deepEqual(
      calls.map((c) => c.argv),
      [
        ["npm", "install", "--ignore-scripts"],
        ["npm", "run", "build"],
        ["node", "-e", "process.exit(0)"],
        ["npm", "test"],
      ]
    );
    assert.deepEqual(specs[0].env, BOX_COMMAND_ENV);
    for (const call of calls) {
      assert.deepEqual(call.env, BOX_COMMAND_ENV);
    }
  });
});
