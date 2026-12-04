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
import { handleReportBlocker } from "../../lib/gateway/collaboration-tools";
import type { ToolExecutionContext } from "../../lib/gateway/types";
import {
  isEnvironmentBlocker,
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

/**
 * Builds a scheduler whose tasks are unrelated (no `supersedes`) and each failed
 * independently, in the order given. `getFailedTasks()` then returns them in that
 * order, so `pickReplanTarget` picks the last one first.
 */
function buildIndependentFailed(ids: readonly string[]): Scheduler {
  const scheduler = new Scheduler({
    tasks: ids.map((id) => makeTask({ id })),
    approvedTaskIds: [...ids],
  });
  for (const id of ids) {
    scheduler.dispatchTask(id);
    scheduler.markInReview(id);
    scheduler.rejectTask(id, { reason: "failed acceptance", retry: false });
    scheduler.failTask(id, "failed acceptance");
  }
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
    // `handleReportBlocker` requires `kind`; the prompt must never tell the
    // worker to use `category: "environment"` (which it rejects).
    assert.match(prompt, /kind: "environment"/);
    assert.match(prompt, /INVALID_BLOCKER_KIND/);
    assert.match(prompt, /category: "environment"/);
    // It must require a non-empty `text` alongside `kind: "environment"` and
    // explicitly forbid `category` (NEVER), not merely mention it.
    assert.match(prompt, /`text`/);
    assert.match(prompt, /NEVER `category: "environment"`/);
    // npm/pip/poetry are the allowed language-level package managers, and the
    // detected one (`pip` here) is preferred.
    assert.match(prompt, /`pip` \/ `npm` \/ `poetry`/);
    assert.match(prompt, /preferring the detected `pip`/);
    // The existing requirements are untouched.
    assert.match(prompt, /## Requirements for the Pact \(tasks\.md\)/);
  });

  it("prefers the poetry package manager when the Death Certificate detected it", () => {
    const dc = createDeathCertificate({
      runId: "run-poetry",
      baseSha: "b".repeat(40),
      primaryLanguage: "python",
      packageManager: "poetry",
      install: { step: "install", command: "poetry install", status: "passed", exitCode: 0 },
      build: { step: "build", command: "build", status: "not run", reason: "no build script" },
      test: { step: "test", command: "pytest", status: "failed", exitCode: 1 },
      rows: [],
    });
    const prompt = buildPlannerPrompt({
      runId: "run-poetry",
      deathCertificate: dc,
      repoPath: "/tmp/repo",
      baseSha: dc.baseSha,
    });
    assert.match(prompt, /`pip` \/ `npm` \/ `poetry`/);
    assert.match(prompt, /preferring the detected `poetry`/);
    assert.match(prompt, /kind: "environment"/);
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
    // It must require a non-empty `text` alongside `kind: "environment"` and
    // explicitly forbid `category` (NEVER).
    assert.match(ev.prompt as string, /`text`/);
    assert.match(ev.prompt as string, /kind: "environment"/);
    assert.match(ev.prompt as string, /NEVER `category: "environment"`/);
  });
});

describe("WP-ENV-REPLAN: isUnresolvableEnvironmentBlocker", () => {
  it("halts on repeated environment blockers across the supersede lineage", () => {
    const blockers: StructuredBlockerReport[] = [
      { taskId: "T3", kind: "environment", text: "no libfoo" },
      { taskId: "T1", kind: "environment", text: "no libfoo" },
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
        blockers: [{ taskId: "T1", kind: "environment" }],
        output:
          "Hard-blocked command: sudo\napt-get install -y graphviz # permission denied; are you root?",
      }),
      true
    );
  });

  it("halts on the gateway hard-block wording 'Blocked: command attempts sudo'", () => {
    // The gateway emits `Blocked: command attempts sudo or privilege escalation`
    // (not `Hard-blocked command: sudo`), so the privilege-wall pattern must
    // match both forms.
    assert.equal(
      isUnresolvableEnvironmentBlocker({
        taskId: "T1",
        chain: [],
        blockers: [{ taskId: "T1", kind: "environment" }],
        output: "Blocked: command attempts sudo or privilege escalation",
      }),
      true
    );
    assert.equal(
      isUnresolvableEnvironmentBlocker({
        taskId: "T3",
        chain: ["T1"],
        blockers: [{ taskId: "T3", kind: "environment" }],
        rejectionReasons: ["Blocked: command attempts sudo or privilege escalation"],
      }),
      true
    );
  });

  it("uses blocker report text as privilege-wall evidence with no output", () => {
    assert.equal(
      isUnresolvableEnvironmentBlocker({
        taskId: "T1",
        chain: [],
        blockers: [
          {
            taskId: "T1",
            kind: "environment",
            text: "Hard-blocked command: sudo apt-get install graphviz",
          },
        ],
      }),
      true
    );
  });

  it("does NOT halt when a privilege wall coexists with an actionable module gap", () => {
    // The `apt-get` lock error is a privilege wall, but the failure also carries
    // an actionable `No module named ...` gap the workers can still install; a
    // re-plan must remain possible.
    assert.equal(
      isUnresolvableEnvironmentBlocker({
        taskId: "T3",
        chain: ["T1"],
        blockers: [{ taskId: "T3", kind: "environment" }],
        rejectionReasons: [
          "E: Could not open lock file /var/lib/dpkg/lock-frontend - open (13: Permission denied)",
        ],
        output: "ModuleNotFoundError: No module named 'pyparsing'",
      }),
      false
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
        blockers: [{ taskId: "T3", kind: "environment" }],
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

  it("treats Node ESM `Cannot find package` as an actionable gap that exempts the wall", () => {
    // A non-root dpkg privilege wall coexists with a missing npm package the
    // workers can still `npm install`; a re-plan must remain possible.
    assert.equal(
      isUnresolvableEnvironmentBlocker({
        taskId: "T3",
        chain: ["T1"],
        blockers: [{ taskId: "T3", kind: "environment" }],
        rejectionReasons: [
          "E: Could not open lock file /var/lib/dpkg/lock-frontend - open (13: Permission denied)",
        ],
        output:
          "Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'kleur' imported from /app/index.js",
      }),
      false
    );
  });

  it("does not exempt the wall on a bare ERR_MODULE_NOT_FOUND local-file miss", () => {
    // A missing *relative local file* is a bare `ERR_MODULE_NOT_FOUND` with no
    // `Cannot find package`; it is not an npm package the workers can install, so
    // the environment wall must still be treated as unresolvable.
    assert.equal(
      isUnresolvableEnvironmentBlocker({
        taskId: "T3",
        chain: ["T1"],
        blockers: [{ taskId: "T3", kind: "environment" }],
        rejectionReasons: [
          "E: Could not open lock file /var/lib/dpkg/lock-frontend - open (13: Permission denied)",
        ],
        output:
          "Error [ERR_MODULE_NOT_FOUND]: unresolved local import './missing-local.js' from /app/index.js",
      }),
      true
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

describe("WP-ENV-REPLAN: tryReplanBeforeComplete does not starve fixable failures", () => {
  it("does not let an unrelated task's apt-get privilege text taint T3's lineage", async () => {
    const { host, orch } = await makeFixture();
    const runId = "run-unrelated-taint";
    const scheduler = buildIndependentFailed(["T2", "T3"]);

    // T2 (unrelated to T3) hit the non-root apt-get wall. Its text must never be
    // attributed to T3.
    host.collaborationStore.recordBlocker({
      blockerId: "blk-taint-t2",
      text: "apt-get install -y libbar: permission denied; are you root?",
      kind: "environment",
      skeletonId: "skel-T2-0-1",
      role: "soul-stitcher",
      runId,
      status: "reported",
      createdAt: Date.now(),
    } as any);
    // T3's own lineage has an environment blocker with NO privilege wall.
    host.collaborationStore.recordBlocker({
      blockerId: "blk-taint-t3",
      text: "missing OS library libfoo-dev for graphviz",
      kind: "environment",
      skeletonId: "skel-T3-0-1",
      role: "soul-stitcher",
      runId,
      status: "reported",
      createdAt: Date.now(),
    } as any);

    // A Planner that throws proves the guard let T3 reach the Planner.
    let planRunnerCalls = 0;
    (orch as any).options.planRunner = async () => {
      planRunnerCalls += 1;
      throw new Error("planner invoked for T3 (expected)");
    };
    (orch as any).replanBudgets.set(runId, 3);

    await (orch as any).tryReplanBeforeComplete(runId, { scheduler } as any);

    const started = host.eventStore.getEvents(runId, { kinds: ["replan.started"] });
    assert.equal(started.length, 1, "T3 must start a re-plan");
    assert.equal((started[0].data as Record<string, unknown>).taskId, "T3");
    assert.equal(planRunnerCalls, 1, "T3 must reach the Planner");

    const skips = host.eventStore.getEvents(runId, { kinds: ["replan.skipped"] });
    assert.ok(
      skips.every(
        (e) =>
          (e.data as Record<string, unknown>).reason !==
          "unresolvable_environment_blocker"
      ),
      `T2's unrelated privilege text must not skip T3: ${JSON.stringify(
        skips.map((e) => (e.data as Record<string, unknown>).reason)
      )}`
    );
  });

  it("skips an unresolvable T2 wall but still re-plans the fixable T1", async () => {
    const { host, orch } = await makeFixture();
    const runId = "run-starvation-fix";
    const scheduler = buildIndependentFailed(["T1", "T2"]);

    // T2 hits a hard non-root apt-get wall with no actionable package gap.
    host.collaborationStore.recordBlocker({
      blockerId: "blk-starve-t2",
      text: "apt-get install -y libbar: permission denied; are you root?",
      kind: "environment",
      skeletonId: "skel-T2-0-1",
      role: "soul-stitcher",
      runId,
      status: "reported",
      createdAt: Date.now(),
    } as any);
    // T1 failed on a normal, fixable test failure (no environment wall).
    host.emitEvent({
      runId,
      kind: "verdict",
      actor: "warden",
      taskId: "T1",
      data: { reasons: ["AssertionError: test_parse failed"] },
    });

    let planRunnerCalls = 0;
    (orch as any).options.planRunner = async () => {
      planRunnerCalls += 1;
      throw new Error("planner invoked for T1 (expected)");
    };
    (orch as any).replanBudgets.set(runId, 3);

    await (orch as any).tryReplanBeforeComplete(runId, { scheduler } as any);

    // T2 was skipped as an unresolvable wall.
    const wallSkips = host.eventStore
      .getEvents(runId, { kinds: ["replan.skipped"] })
      .filter(
        (e) =>
          (e.data as Record<string, unknown>).reason ===
          "unresolvable_environment_blocker"
      );
    assert.equal(wallSkips.length, 1, "T2 must be skipped as a wall");
    assert.equal((wallSkips[0].data as Record<string, unknown>).taskId, "T2");
    assert.equal(
      (orch as any).unresolvableEnvironmentSkips.has(runId),
      true,
      "the refusal must be recorded for the final check to consult"
    );

    // …but the run still re-planned the fixable T1 instead of starving it.
    const started = host.eventStore.getEvents(runId, { kinds: ["replan.started"] });
    assert.equal(started.length, 1, "T1 must start a re-plan despite T2's wall");
    assert.equal((started[0].data as Record<string, unknown>).taskId, "T1");
    assert.equal(planRunnerCalls, 1, "T1 must reach the Planner despite T2's wall");
  });
});

describe("WP-ENV-REPLAN: tryReplanAfterFinalCheck environment guard", () => {
  function finalCheckWithOutput(output: string): unknown {
    return {
      ok: false,
      passed: false,
      installPassed: true,
      buildPassed: true,
      hasBuild: true,
      testsPassed: false,
      hasTests: true,
      details: {
        beforeAfterRows: [
          {
            key: "tests",
            label: "Tests",
            after: {
              status: "failed",
              command: "python3 -m unittest",
              output,
              exitCode: 1,
            },
          },
        ],
      },
    };
  }

  it("skips when an unresolvable environment blocker persists into the final check", async () => {
    const { host, orch } = await makeFixture();
    const runId = "run-final-check-env-wall";
    const scheduler = buildSupersedeLineage();

    host.collaborationStore.recordBlocker({
      blockerId: "blk-fc-t3",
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

    const handled = await (orch as any).tryReplanAfterFinalCheck(
      runId,
      { scheduler } as any,
      finalCheckWithOutput("Blocked: command attempts sudo or privilege escalation")
    );

    assert.equal(handled, false);
    assert.equal(planRunnerCalls, 0, "an environment wall must not call the Planner");
    assert.equal(
      (orch as any).replanBudgets.get(runId),
      3,
      "budget must be untouched"
    );

    const skipped = host.eventStore.getEvents(runId, { kinds: ["replan.skipped"] });
    assert.equal(skipped.length, 1);
    const data = skipped[0].data as Record<string, unknown>;
    assert.equal(data.reason, "unresolvable_environment_blocker");
    assert.equal(data.trigger, "final_check");
    assert.equal(typeof data.detail, "string");

    const started = host.eventStore.getEvents(runId, { kinds: ["replan.started"] });
    assert.equal(started.length, 0, "no re-plan should start for an unresolvable wall");
  });

  it("still re-plans a fresh actionable failure during the final check", async () => {
    const { host, orch } = await makeFixture();
    const runId = "run-final-check-fresh-gap";
    const scheduler = buildSupersedeLineage();

    // The run carries an old environment-wall blocker, but the final check fails
    // on a brand-new actionable module gap the workers can still install.
    host.collaborationStore.recordBlocker({
      blockerId: "blk-fc-fresh",
      text: "apt-get install denied; are you root?",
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

    const handled = await (orch as any).tryReplanAfterFinalCheck(
      runId,
      { scheduler } as any,
      finalCheckWithOutput("ModuleNotFoundError: No module named 'newdep'")
    );

    assert.equal(handled, false);
    assert.equal(
      planRunnerCalls,
      1,
      "a fresh actionable failure must still reach the Planner"
    );

    const reasons = host.eventStore
      .getEvents(runId, { kinds: ["replan.skipped"] })
      .map((e) => (e.data as Record<string, unknown>).reason);
    assert.ok(
      reasons.every((r) => r !== "unresolvable_environment_blocker"),
      `a fresh package gap must not trigger the environment guard: ${JSON.stringify(reasons)}`
    );
    const started = host.eventStore.getEvents(runId, { kinds: ["replan.started"] });
    assert.equal(started.length, 1, "a fresh actionable failure must start a re-plan");
  });
  it("does not let a historical privilege blocker mask an unrelated final-check failure", async () => {
    const { host, orch } = await makeFixture();
    const runId = "run-final-check-historical-priv-mask";
    const scheduler = buildSupersedeLineage();

    // A historical/merged task recorded an `environment` blocker whose text
    // mentions `apt-get: permission denied`, but the run never recorded a
    // pre-complete refusal (`unresolvableEnvironmentSkips` stays empty).
    host.collaborationStore.recordBlocker({
      blockerId: "blk-hist-priv",
      text: "apt-get: permission denied while installing graphviz",
      kind: "environment",
      skeletonId: "skel-T1-0-1",
      role: "soul-stitcher",
      runId,
      status: "reported",
      createdAt: Date.now(),
    } as any);
    assert.equal(
      (orch as any).unresolvableEnvironmentSkips.has(runId),
      false,
      "no pre-complete refusal should be recorded for this run"
    );

    let planRunnerCalls = 0;
    (orch as any).options.planRunner = async () => {
      planRunnerCalls += 1;
      return { tasks: [] };
    };
    (orch as any).replanBudgets.set(runId, 3);

    // The final check fails purely on an unrelated assertion: neither
    // `ACTIONABLE_PACKAGE_GAP` nor `NON_ROOT_PRIVILEGE_WALL` is present.
    await (orch as any).tryReplanAfterFinalCheck(
      runId,
      { scheduler } as any,
      finalCheckWithOutput("AssertionError: 1 != 2")
    );

    assert.equal(
      planRunnerCalls,
      1,
      "the historical privilege blocker must not mask the unrelated assertion failure"
    );
    const skips = host.eventStore
      .getEvents(runId, { kinds: ["replan.skipped"] })
      .map((e) => (e.data as Record<string, unknown>).reason);
    assert.ok(
      skips.every((r) => r !== "unresolvable_environment_blocker"),
      `the historical privilege blocker must not emit an unresolvable skip: ${JSON.stringify(skips)}`
    );
  });

  it("still skips when the final check itself re-observes the privilege wall", async () => {
    for (const wallOutput of [
      "apt-get: Permission denied",
      "Blocked: command attempts sudo",
    ]) {
      const { host, orch } = await makeFixture();
      const runId = `run-final-check-own-wall-${wallOutput.includes("sudo") ? "sudo" : "apt"}`;
      const scheduler = buildSupersedeLineage();

      // The same historical `environment` blocker is present alongside a
      // final-check row that itself prints the privilege wall (and carries no
      // `ACTIONABLE_PACKAGE_GAP`).
      host.collaborationStore.recordBlocker({
        blockerId: "blk-own-wall",
        text: "apt-get: permission denied while installing graphviz",
        kind: "environment",
        skeletonId: "skel-T1-0-1",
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

      const handled = await (orch as any).tryReplanAfterFinalCheck(
        runId,
        { scheduler } as any,
        finalCheckWithOutput(wallOutput)
      );

      assert.equal(handled, false);
      assert.equal(
        planRunnerCalls,
        0,
        `an own privilege wall (${wallOutput}) must not call the Planner`
      );
      const wallSkips = host.eventStore
        .getEvents(runId, { kinds: ["replan.skipped"] })
        .filter(
          (e) =>
            (e.data as Record<string, unknown>).reason ===
            "unresolvable_environment_blocker"
        );
      assert.equal(wallSkips.length, 1, `(${wallOutput}) must skip as a wall`);
      assert.equal(
        (wallSkips[0].data as Record<string, unknown>).trigger,
        "final_check"
      );
    }
  });

});

describe("WP-ENV-REPLAN: tryReplanAfterFinalCheck honors the pre-complete refusal", () => {
  it("skips after tryReplanBeforeComplete already refused the same wall", async () => {
    const { host, orch } = await makeFixture();
    const runId = "run-before-after-env-wall";
    const scheduler = buildSupersedeLineage();

    host.collaborationStore.recordBlocker({
      blockerId: "blk-ba-t1",
      text: "libfoo-dev unavailable; apt-get install denied for non-root user",
      kind: "environment",
      skeletonId: "skel-T1-0-1",
      role: "soul-stitcher",
      runId,
      status: "reported",
      createdAt: Date.now(),
    } as any);
    host.collaborationStore.recordBlocker({
      blockerId: "blk-ba-t3",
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

    const before = await (orch as any).tryReplanBeforeComplete(runId, {
      scheduler,
    } as any);
    assert.equal(before, false);
    assert.equal(planRunnerCalls, 0, "the pre-complete guard must refuse the wall");

    // The final check would otherwise look re-plannable (no new failing rows),
    // but the run already refused the wall and must not bypass it here.
    const handled = await (orch as any).tryReplanAfterFinalCheck(
      runId,
      { scheduler } as any,
      {
        ok: false,
        passed: false,
        installPassed: true,
        buildPassed: true,
        testsPassed: false,
        hasTests: false,
        details: { beforeAfterRows: [] },
      }
    );
    assert.equal(handled, false);
    assert.equal(planRunnerCalls, 0, "the final check must not bypass the refusal");
    assert.equal((orch as any).replanBudgets.get(runId), 3, "budget must be untouched");

    const skipped = host.eventStore.getEvents(runId, { kinds: ["replan.skipped"] });
    const finalCheckSkips = skipped.filter(
      (e) => (e.data as Record<string, unknown>).trigger === "final_check"
    );
    assert.equal(finalCheckSkips.length, 1);
    assert.equal(
      (finalCheckSkips[0].data as Record<string, unknown>).reason,
      "unresolvable_environment_blocker"
    );
  });
  it("re-plans a fresh actionable final-check gap despite the pre-complete refusal (F1)", async () => {
    const { host, orch } = await makeFixture();
    const runId = "run-before-after-fresh-gap";
    const scheduler = buildSupersedeLineage();

    // Two `kind: environment` blockers on T1/T3 make the pre-complete guard
    // refuse the wall and record the refusal in `unresolvableEnvironmentSkips`.
    host.collaborationStore.recordBlocker({
      blockerId: "blk-f1-t1",
      text: "libfoo-dev unavailable; apt-get install denied for non-root user",
      kind: "environment",
      skeletonId: "skel-T1-0-1",
      role: "soul-stitcher",
      runId,
      status: "reported",
      createdAt: Date.now(),
    } as any);
    host.collaborationStore.recordBlocker({
      blockerId: "blk-f1-t3",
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

    const before = await (orch as any).tryReplanBeforeComplete(runId, {
      scheduler,
    } as any);
    assert.equal(before, false);
    assert.equal(planRunnerCalls, 0, "the pre-complete guard must refuse the wall");
    assert.equal(
      (orch as any).unresolvableEnvironmentSkips.has(runId),
      true,
      "the refusal must be recorded for the final check to consult"
    );

    // The final check now fails on a brand-new actionable module gap that the
    // workers can still install with pip; it is not the environment wall and
    // must reach the Planner.
    const handled = await (orch as any).tryReplanAfterFinalCheck(
      runId,
      { scheduler } as any,
      {
        ok: false,
        passed: false,
        installPassed: true,
        buildPassed: true,
        testsPassed: false,
        hasTests: true,
        details: {
          beforeAfterRows: [
            {
              key: "tests",
              label: "Tests",
              after: {
                status: "failed",
                command: "python3 -m unittest",
                output: "ModuleNotFoundError: No module named 'newdep'",
                exitCode: 1,
              },
            },
          ],
        },
      }
    );

    assert.equal(
      planRunnerCalls,
      1,
      "a fresh final-check gap must reach the Planner despite the earlier refusal"
    );
    assert.notEqual(handled, undefined);
    assert.equal(
      (orch as any).replanBudgets.get(runId),
      2,
      "the re-plan budget must be consumed when the final check re-plans"
    );
    const started = host.eventStore.getEvents(runId, { kinds: ["replan.started"] });
    assert.equal(started.length, 1, "a fresh actionable failure must start a re-plan");

    const finalCheckSkips = host.eventStore
      .getEvents(runId, { kinds: ["replan.skipped"] })
      .filter((e) => (e.data as Record<string, unknown>).trigger === "final_check");
    assert.ok(
      finalCheckSkips.every(
        (e) =>
          (e.data as Record<string, unknown>).reason !==
          "unresolvable_environment_blocker"
      ),
      `the final check must not emit an unresolvable_environment_blocker skip: ${JSON.stringify(
        finalCheckSkips.map((e) => (e.data as Record<string, unknown>).reason)
      )}`
    );
  });

});

describe("WP-ENV-REPLAN: real handleReportBlocker integration", () => {
  it("persists ReportedBlocker.kind and rejects a missing kind", async () => {
    const { host, orch } = await makeFixture();
    const runId = "run-real-blocker";
    const context: ToolExecutionContext = {
      skeletonId: "skel-T2-0-1",
      role: "Soul-stitcher",
      bearerToken: "tok-real-blocker",
      runId,
    };

    const res = await handleReportBlocker(
      {
        text: "libfoo-dev unavailable; apt-get install denied for non-root user",
        kind: "environment",
      },
      context,
      { collaborationStore: host.collaborationStore }
    );
    assert.equal((res as any).recorded, true);
    assert.equal((res as any).kind, "environment");

    // The store persists the real `ReportedBlocker.kind`, which both
    // `isEnvironmentBlocker` and `collectStructuredBlockers` read.
    const stored = host.collaborationStore.getBlockers(runId);
    assert.equal(stored.length, 1);
    assert.equal(stored[0].kind, "environment");
    assert.equal(isEnvironmentBlocker(stored[0]), true);

    const structured = (orch as any).collectStructuredBlockers(runId);
    assert.equal(structured.length, 1);
    assert.equal(structured[0].taskId, "T2");
    assert.equal(isEnvironmentBlocker(structured[0]), true);

    // A call that omits `kind` (the review finding) is refused with
    // INVALID_BLOCKER_KIND, so `category: "environment"` alone persists nothing.
    const refused: any = await handleReportBlocker(
      { text: "libfoo-dev unavailable", category: "environment" } as any,
      context,
      { collaborationStore: host.collaborationStore }
    );
    assert.equal(refused.status, "refused");
    assert.equal(refused.code, "INVALID_BLOCKER_KIND");
    assert.equal(host.collaborationStore.getBlockers(runId).length, 1);
  });
});

