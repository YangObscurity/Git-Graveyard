/**
 * WP-ENV-REPLAN: non-root sandbox command policy, Planner non-root guidance, and
 * unresolvable environment re-plan guards.
 *
 *  - `command-policy.json` auto-allows read-only version probes for `dot`,
 *    `pkg-config`, and `sqlite3` without opening the door to arbitrary flags.
 *  - `buildPlannerPrompt` tells the Planner that task containers are non-root and
 *    have no `sudo`/`apt-get` write access.
 *  - `buildReplanEvidence` carries `report_blocker` history from a superseded
 *    ancestor forward into a later re-plan.
 *  - `isUnresolvableEnvironmentBlocker` / `tryReplanBeforeComplete` stop burning
 *    the re-plan budget on an unresolvable OS / non-root wall, while never
 *    skipping legitimate first-attempt PyPI/npm/test failures.
 */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, it } from "node:test";

import { classifyCommand } from "../../lib/gateway/command-policy";
import { buildPlannerPrompt } from "../../lib/pact/pact-planner";
import { createDeathCertificate } from "../../lib/exhume/death-certificate";
import {
  isUnresolvableEnvironmentBlocker,
  RunOrchestrator,
  type StructuredBlockerReport,
} from "../../lib/orchestrator/run-orchestrator";
import { RuntimeHost, resetRuntimeHost } from "../../lib/runtime/runtime-host";
import { RunStore } from "../../lib/runs/run-store";
import { EventStore } from "../../lib/events/event-store";
import { LogStore } from "../../lib/events/log-store";
import { Scheduler } from "../../lib/scheduler/scheduler";
import type { PactTask } from "../../lib/pact/pact-parser";

const POLICY_PATH = path.join(
  __dirname,
  "..",
  "..",
  "lib",
  "gateway",
  "command-policy.json"
);

function makeTask(over: Partial<PactTask> & { id: string }): PactTask {
  return {
    title: over.id,
    role: "soul-stitcher",
    dependencies: [],
    depends: [],
    dependsOn: [],
    files: ["setup.py"],
    filesInScope: ["setup.py"],
    acceptanceCommand: "python3 -m unittest",
    accept: "python3 -m unittest",
    hard: false,
    hardFlag: false,
    hardRaw: "no",
    rules: ["M1"],
    ruleIds: ["M1"],
    line: 1,
    ...over,
  } as PactTask;
}

/** Builds a scheduler whose T1 failed first, then T3 (supersedes T1) failed too. */
function buildSupersedeLineage(): Scheduler {
  const scheduler = new Scheduler({
    tasks: [makeTask({ id: "T1" })],
    approvedTaskIds: ["T1"],
  });
  scheduler.dispatchTask("T1");
  scheduler.markInReview("T1");
  scheduler.rejectTask("T1", { reason: "failed acceptance", retry: false });
  scheduler.failTask("T1", "failed acceptance");

  scheduler.addTasks([makeTask({ id: "T3", supersedes: "T1" })]);
  scheduler.dispatchTask("T3");
  scheduler.markInReview("T3");
  scheduler.rejectTask("T3", { reason: "failed acceptance", retry: false });
  scheduler.failTask("T3", "failed acceptance");
  return scheduler;
}

interface OrchFixture {
  tmp: string;
  host: RuntimeHost;
  orch: RunOrchestrator;
  cleanup: () => Promise<void>;
}

const fixtures: OrchFixture[] = [];

async function makeFixture(): Promise<OrchFixture> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "env-blocker-replan-"));
  const host = new RuntimeHost({
    skipReconcile: true,
    runStore: new RunStore(path.join(tmp, "runs.db")),
    eventStore: new EventStore(path.join(tmp, "events.db")),
    logStore: new LogStore({ dir: path.join(tmp, "logs") }),
    closeStoresOnShutdown: true,
  });
  const orch = new RunOrchestrator({ host, runsDir: path.join(tmp, "runs") });
  const fixture: OrchFixture = {
    tmp,
    host,
    orch,
    cleanup: async () => {
      await orch.shutdown().catch(() => {});
      await host.stop({ closeStores: true }).catch(() => {});
      try {
        fs.rmSync(tmp, { recursive: true, force: true });
      } catch {}
      resetRuntimeHost();
    },
  };
  fixtures.push(fixture);
  return fixture;
}

afterEach(async () => {
  while (fixtures.length > 0) {
    const f = fixtures.pop();
    if (f) await f.cleanup();
  }
});

describe("WP-ENV-REPLAN: version-probe allow-list", () => {
  it("parses command-policy.json and keeps the read-only version flags intact", () => {
    const raw = fs.readFileSync(POLICY_PATH, "utf8");
    const parsed = JSON.parse(raw) as {
      allowedCommands: Array<{ id: string; binaries?: string[]; flags?: string[] }>;
    };
    const versionRule = parsed.allowedCommands.find((c) => c.id === "version-commands");
    assert.ok(versionRule, "version-commands rule must exist");
    for (const bin of ["dot", "pkg-config", "sqlite3"]) {
      assert.ok(
        versionRule!.binaries?.includes(bin),
        `version-commands.binaries must include ${bin}`
      );
    }
    assert.deepEqual(versionRule!.flags, ["-v", "--version", "-V"]);
  });

  it("auto-allows dot/pkg-config/sqlite3 version probes but not arbitrary flags", () => {
    const allowed: Array<[string[], string]> = [
      [["dot", "-V"], "version-commands"],
      [["dot", "--version"], "version-commands"],
      [["pkg-config", "--version"], "version-commands"],
      [["sqlite3", "--version"], "version-commands"],
    ];
    for (const [argv, rule] of allowed) {
      const res = classifyCommand(argv);
      assert.equal(
        res.classification,
        "allowed",
        `${argv.join(" ")} should be allowed, got ${res.classification}`
      );
      assert.equal(res.matchedRule, rule);
    }

    const dotWithFlag = classifyCommand(["dot", "-Tpng", "foo.dot"]);
    assert.equal(dotWithFlag.classification, "needs_approval");
    assert.notEqual(dotWithFlag.matchedRule, "version-commands");

    const sqliteWithScript = classifyCommand(["sqlite3", "--version", "db.sqlite"]);
    assert.notEqual(sqliteWithScript.classification, "allowed");
  });
});

describe("WP-ENV-REPLAN: Planner non-root sandbox guidance", () => {
  it("tells the Planner Skeleton the sandbox is non-root with no sudo/apt-get", () => {
    const dc = createDeathCertificate({
      runId: "run-non-root",
      baseSha: "a".repeat(40),
      primaryLanguage: "python",
      packageManager: "pip",
      install: { step: "install", command: "pip install -e .", status: "passed", exitCode: 0 },
      build: { step: "build", command: "build", status: "not run", reason: "no build script" },
      test: { step: "test", command: "python3 -m unittest", status: "failed", exitCode: 1 },
      rows: [],
    });
    const prompt = buildPlannerPrompt({
      runId: "run-non-root",
      deathCertificate: dc,
      repoPath: "/tmp/repo",
      baseSha: dc.baseSha,
    });

    assert.match(prompt, /non-root/i);
    assert.match(prompt, /uid != 0/);
    assert.match(prompt, /sudo/);
    assert.match(prompt, /apt-get install/);
    assert.match(prompt, /dpkg/);
    assert.match(prompt, /report_blocker/);
    assert.match(prompt, /category: "environment"/);
    // The existing requirements are untouched.
    assert.match(prompt, /## Requirements for the Pact \(tasks\.md\)/);
  });
});


describe("WP-ENV-REPLAN: buildReplanEvidence carries superseded blocker history", () => {
  it("carries a report_blocker recorded on superseded ancestor T1 into the T3 re-plan", async () => {
    const { host, orch } = await makeFixture();
    const runId = "run-carry-forward";
    const scheduler = buildSupersedeLineage();

    const blockerText = "needs system library libfoo-dev; apt-get install is unavailable";
    host.emitEvent({
      runId,
      kind: "skeleton.tool_result",
      actor: "soul-stitcher",
      skeletonId: "skel-T1-0-1",
      data: { tool: "report_blocker", text: blockerText, blockerKind: "environment" },
    });

    const ev = (orch as any).buildReplanEvidence(
      runId,
      scheduler,
      scheduler.getTask("T3")
    );
    assert.match(ev.prompt as string, /libfoo-dev/);
    assert.match(ev.prompt as string, /T1: /);
    // The revision prompt itself must not prescribe apt-get/dpkg/sudo.
    assert.match(ev.prompt as string, /non-root user/);
  });
});

describe("WP-ENV-REPLAN: isUnresolvableEnvironmentBlocker", () => {
  it("halts on repeated environment blockers across the supersede lineage", () => {
    const blockers: StructuredBlockerReport[] = [
      { taskId: "T3", category: "environment", text: "no libfoo" },
      { taskId: "T1", category: "environment", text: "no libfoo" },
    ];
    assert.equal(
      isUnresolvableEnvironmentBlocker({ taskId: "T3", chain: ["T1"], blockers }),
      true
    );
  });

  it("halts on an explicit non-root dpkg/apt-get privilege wall", () => {
    assert.equal(
      isUnresolvableEnvironmentBlocker({
        taskId: "T3",
        chain: ["T1"],
        blockers: [{ taskId: "T3", kind: "environment" }],
        rejectionReasons: [
          "E: Could not open lock file /var/lib/dpkg/lock-frontend - open (13: Permission denied)",
        ],
        output: "dpkg: error: requested operation requires superuser privilege",
      }),
      true
    );

    assert.equal(
      isUnresolvableEnvironmentBlocker({
        taskId: "T1",
        chain: [],
        blockers: [{ taskId: "T1", category: "environment" }],
        output:
          "Hard-blocked command: sudo\napt-get install -y graphviz # permission denied; are you root?",
      }),
      true
    );
  });

  it("never halts on first-attempt PyPI/npm/test failures with no environment wall", () => {
    assert.equal(
      isUnresolvableEnvironmentBlocker({
        taskId: "T1",
        chain: [],
        blockers: [],
        output: "ModuleNotFoundError: No module named 'pyparsing'",
      }),
      false
    );

    assert.equal(
      isUnresolvableEnvironmentBlocker({
        taskId: "T3",
        chain: ["T1"],
        blockers: [{ taskId: "T3", category: "environment" }],
        rejectionReasons: ["pytest is not installed: No module named pytest"],
        output: "FAILED tests/test_dot.py::test_parse - AssertionError",
      }),
      false
    );

    assert.equal(
      isUnresolvableEnvironmentBlocker({
        taskId: "T1",
        chain: [],
        blockers: [{ taskId: "T1", kind: "environment" }],
        output: "SyntaxError: invalid syntax",
      }),
      false
    );
  });
});


describe("WP-ENV-REPLAN: tryReplanBeforeComplete environment guard", () => {
  it("emits replan.skipped/unresolvable_environment_blocker and does not spend budget", async () => {
    const { host, orch } = await makeFixture();
    const runId = "run-env-wall";
    const scheduler = buildSupersedeLineage();

    host.collaborationStore.recordBlocker({
      blockerId: "blk-t1",
      text: "libfoo-dev unavailable; apt-get install denied for non-root user",
      kind: "environment",
      skeletonId: "skel-T1-0-1",
      role: "soul-stitcher",
      runId,
      status: "reported",
      createdAt: Date.now(),
    } as any);
    host.collaborationStore.recordBlocker({
      blockerId: "blk-t3",
      text: "libfoo-dev unavailable; apt-get install denied for non-root user",
      kind: "environment",
      skeletonId: "skel-T3-0-1",
      role: "soul-stitcher",
      runId,
      status: "reported",
      createdAt: Date.now(),
    } as any);

    let planRunnerCalls = 0;
    (orch as any).options.planRunner = async () => {
      planRunnerCalls += 1;
      return { tasks: [] };
    };
    (orch as any).replanBudgets.set(runId, 3);

    const handled = await (orch as any).tryReplanBeforeComplete(runId, {
      scheduler,
    } as any);

    assert.equal(handled, false);
    assert.equal(planRunnerCalls, 0, "futile re-plan must not call the Planner");
    assert.equal((orch as any).replanBudgets.get(runId), 3, "budget must be untouched");

    const skipped = host.eventStore.getEvents(runId, { kinds: ["replan.skipped"] });
    assert.equal(skipped.length, 1);
    const data = skipped[0].data as Record<string, unknown>;
    assert.equal(data.reason, "unresolvable_environment_blocker");
    assert.equal(data.taskId, "T3");
    assert.equal(typeof data.detail, "string");
    assert.ok((data.detail as string).length > 0);

    const started = host.eventStore.getEvents(runId, { kinds: ["replan.started"] });
    assert.equal(started.length, 0, "no re-plan should start for an unresolvable wall");
  });

  it("still allows a re-plan for a normal missing-PyPI-package failure", async () => {
    const { host, orch } = await makeFixture();
    const runId = "run-pypi-replan";
    const scheduler = buildSupersedeLineage();

    host.emitEvent({
      runId,
      kind: "verdict",
      actor: "warden",
      taskId: "T3",
      data: { reasons: ["ModuleNotFoundError: No module named 'pyparsing'"] },
    });

    // A Planner that throws proves the guard let the run reach the Planner.
    (orch as any).options.planRunner = async () => {
      throw new Error("planner invoked (expected in this non-regression test)");
    };
    (orch as any).replanBudgets.set(runId, 3);

    const handled = await (orch as any).tryReplanBeforeComplete(runId, {
      scheduler,
    } as any);

    assert.equal(handled, false);
    const skipped = host.eventStore.getEvents(runId, { kinds: ["replan.skipped"] });
    assert.ok(skipped.length >= 1);
    const reasons = skipped.map((e) => (e.data as Record<string, unknown>).reason);
    assert.ok(
      reasons.every((r) => r !== "unresolvable_environment_blocker"),
      `PyPI failures must not trigger the environment guard: ${JSON.stringify(reasons)}`
    );
    assert.ok(
      reasons.some(
        (r) => typeof r === "string" && (r as string).startsWith("planner_failed")
      ),
      "the run should fall through to the Planner and fail there"
    );
    const started = host.eventStore.getEvents(runId, { kinds: ["replan.started"] });
    assert.equal(started.length, 1, "a normal failure must still start a re-plan");
  });
});

