// Regression tests for the pydot "Needs you" dead end (run-1796382319781-0d4c935e):
// - Warden rejected an import-unlock as a regression (failing 1 -> 3 of 23).
// - "Task T6 is blocked because dependency T5 became failed" stayed open while
//   nothing waited for the answer, and a "re-plan" answer could not re-plan.
// - `python3 -c "import ..."` smoke checks stopped for a human approval.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { EventEnvelope } from "../../lib/events/types";
import type { PactTask } from "../../lib/pact/pact-parser";
import { Scheduler } from "../../lib/scheduler/scheduler";
import {
  checkNoTestWeakening,
  isImportUnlockProgress,
} from "../../lib/warden/warden-review";
import {
  classifyCommand,
  isSafePythonSmokeCheck,
} from "../../lib/gateway/command-policy";
import {
  normalizeInlineAcceptCommands,
  rewriteInlineAcceptCommand,
} from "../../lib/pact/pact-planner";

function task(id: string, deps: string[], files: string[], accept = "npm test"): PactTask {
  return {
    id,
    title: `Task ${id}`,
    role: "soul-stitcher",
    dependencies: deps,
    depends: deps,
    dependsOn: deps,
    files,
    filesInScope: files,
    acceptanceCommand: accept,
    accept,
    hard: false,
    hardFlag: false,
    hardRaw: "no",
    rules: [],
    ruleIds: [],
    line: 1,
  } as PactTask;
}

describe("Warden: import-unlock progress is not a regression", () => {
  it("accepts a suite that went from dead-on-import to mostly passing (pydot T5)", () => {
    const before = { total: 1, passed: 0, failed: 1 };
    const after = { total: 23, passed: 20, failed: 3 };
    assert.equal(isImportUnlockProgress(before, after), true);
    assert.deepEqual(checkNoTestWeakening(before, after), { ok: true });
  });

  it("still rejects a real regression on a suite that already ran", () => {
    const res = checkNoTestWeakening(
      { total: 10, passed: 9, failed: 1 },
      { total: 12, passed: 10, failed: 2 }
    );
    assert.equal(res.ok, false);
    assert.match(String(res.reason), /failing tests increased from 1 to 2/);
  });

  it("still rejects when nothing new runs or nothing passes", () => {
    assert.equal(
      checkNoTestWeakening({ total: 1, passed: 0, failed: 1 }, { total: 1, passed: 0, failed: 2 }).ok,
      false
    );
    assert.equal(
      checkNoTestWeakening({ total: 1, passed: 0, failed: 1 }, { total: 5, passed: 0, failed: 5 }).ok,
      false
    );
  });
});

describe("Command policy: side-effect-free python -c smoke checks run unattended", () => {
  it("allows import / assert / print one-liners", () => {
    for (const code of [
      "import test.pydot_unittest",
      "import test.pydot_unittest, pydot; assert pydot.graph_from_dot_data('digraph G { a -> b }')",
      "from pydot import Dot; print(Dot)",
    ]) {
      assert.equal(isSafePythonSmokeCheck(code), true, code);
      assert.equal(classifyCommand(["python3", "-c", code]).classification, "allowed", code);
    }
  });

  it("keeps OS, process, file, network and dynamic code behind approval or blocked", () => {
    const cases: Array<[string, string]> = [
      ["import subprocess; subprocess.run(['ls'])", "needs_approval"],
      ["open('x','w').write('y')", "needs_approval"],
      ["__import__('os').system('id')", "needs_approval"],
      ["import os; print(os.environ)", "blocked"],
    ];
    for (const [code, expected] of cases) {
      assert.equal(isSafePythonSmokeCheck(code), false, code);
      assert.equal(classifyCommand(["python3", "-c", code]).classification, expected, code);
    }
  });
});

describe("Planner: inline accept commands that would stop for approval are rewritten", () => {
  it("keeps an allowlisted import smoke check", () => {
    assert.equal(
      rewriteInlineAcceptCommand('python3 -c "import test.pydot_unittest"', ["test/pydot_unittest.py"]),
      null
    );
  });

  it("rewrites an unsafe python -c to unittest over the task's test files", () => {
    assert.equal(
      rewriteInlineAcceptCommand(
        "python3 -c \"import subprocess; subprocess.run(['x'])\"",
        ["test/__init__.py", "test/pydot_unittest.py", "pydot/__init__.py"]
      ),
      "python3 -m unittest -v test/pydot_unittest.py"
    );
    assert.equal(rewriteInlineAcceptCommand("node -e \"require('x')\"", ["index.js"]), "npm test");
  });

  it("normalizes a parsed Pact and leaves allowed commands alone", () => {
    const parsed = {
      markdown: "",
      tasks: [
        task("T1", [], ["requirements.txt"], "pip install -r requirements.txt"),
        task("T2", [], ["lib/a.js"], "node -e \"console.log(1)\""),
      ],
    };
    const out = normalizeInlineAcceptCommands(parsed);
    assert.equal(out.tasks[0].accept, "pip install -r requirements.txt");
    assert.equal(out.tasks[1].accept, "npm test");
    assert.equal(out.tasks[1].acceptanceCommand, "npm test");
  });
});

describe("Scheduler: blocked-task asks are closed and acknowledged, not left dangling", () => {
  it("emits a close event when the blocked task is settled without an Owner answer", () => {
    const events: EventEnvelope[] = [];
    const scheduler = new Scheduler(
      [task("T1", [], ["a.py"]), task("T2", ["T1"], ["b.py"])],
      { emit: (evt) => void events.push(evt) }
    );
    scheduler.failTask("T1", "boom");
    const ask = scheduler.getOpenBlockedAsks()[0];
    assert.ok(ask);
    assert.ok(events.some((e) => e.kind === "ask.raised" && (e.data as any).askId === ask.askId));

    // The dependency is re-planned away (as a Necromancer supersede rewire does).
    scheduler.replanDependency("T2", []);
    const closed = events.find(
      (e) => e.kind === "ask.answered" && (e.data as any).askId === ask.askId
    );
    assert.ok(closed, "ask.answered close event must be emitted");
    assert.equal((closed!.data as any).closed, true);
    assert.equal(scheduler.getOpenBlockedAsks().length, 0);
  });

  it("acknowledging a re-plan keeps the task blocked and never re-raises the same question", () => {
    const events: EventEnvelope[] = [];
    const scheduler = new Scheduler(
      [
        task("T1", [], ["a.py"]),
        task("T2", ["T1"], ["b.py"]),
        task("T3", [], ["c.py"]),
      ],
      { emit: (evt) => void events.push(evt) }
    );
    scheduler.failTask("T1", "boom");
    const ask = scheduler.getOpenBlockedAsks().find((a) => a.taskId === "T2");
    assert.ok(ask);
    assert.equal(scheduler.isBlockedAskDependencyFailed(ask!.askId), true);

    scheduler.acknowledgeBlockedAsk(ask!.askId, "re-plan");
    assert.equal(scheduler.getTask("T2")?.state, "blocked");
    assert.equal(ask!.resolved, true);

    // Any later dependency evaluation (here: another task finishing) must not
    // raise "Task T2 is blocked because dependency T1 became failed" again.
    scheduler.failTask("T3", "unrelated");
    const raisedForT2 = events.filter(
      (e) => e.kind === "ask.raised" && (e.data as any).taskId === "T2"
    );
    assert.equal(raisedForT2.length, 1);
    assert.equal(scheduler.getOpenBlockedAsks().length, 0);
  });

  it("closeOpenBlockedAsks settles every open question with an event", () => {
    const events: EventEnvelope[] = [];
    const scheduler = new Scheduler(
      [task("T1", [], ["a.py"]), task("T2", ["T1"], ["b.py"])],
      { emit: (evt) => void events.push(evt) }
    );
    scheduler.failTask("T1", "boom");
    const closed = scheduler.closeOpenBlockedAsks("Closed: run finished");
    assert.equal(closed.length, 1);
    assert.equal(scheduler.getOpenBlockedAsks().length, 0);
    assert.ok(
      events.some((e) => e.kind === "ask.answered" && (e.data as any).askId === closed[0].askId)
    );
  });
});
