// Bounded re-plan outcome: a task skipped because a superseding task merged is a
// resolved re-plan, not incomplete work, so it does not make the run partial.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  evaluateReportOutcome,
  evaluateReportOutcomeWithDetails,
  summarizeTaskStates,
} from "../../lib/lifecycle/outcome-evaluator";

describe("outcome evaluator: superseded tasks", () => {
  it("treats a skipped task superseded by a merged task as resolved (resurrected)", () => {
    const tasks = [
      { id: "T1", state: "merged" },
      { id: "T2", state: "skipped", reason: "Superseded by T3" },
      { id: "T3", state: "merged", supersedes: "T2" },
    ];

    const outcome = evaluateReportOutcome({
      tasks,
      buildPassed: true,
      testsPassed: true,
      hasTests: true,
      installPassed: true,
    });

    assert.equal(outcome, "resurrected");
  });

  it("still reports partial when the superseding task did not merge", () => {
    const tasks = [
      { id: "T1", state: "merged" },
      { id: "T2", state: "skipped", reason: "Superseded by T3" },
      { id: "T3", state: "failed" },
    ];

    const outcome = evaluateReportOutcome({
      tasks,
      buildPassed: true,
      testsPassed: true,
      hasTests: true,
      installPassed: true,
    });

    assert.equal(outcome, "partial");
  });

  it("counts superseded tasks separately in the summary and details", () => {
    const tasks = [
      { id: "T1", state: "merged" },
      { id: "T2", state: "skipped", reason: "Superseded by T3" },
      { id: "T3", state: "merged", supersedes: "T2" },
    ];

    const summary = summarizeTaskStates(tasks);
    assert.equal(summary.total, 3);
    assert.equal(summary.merged, 2);
    assert.equal(summary.skipped, 1);
    assert.equal(summary.superseded, 1);

    const details = evaluateReportOutcomeWithDetails({
      tasks,
      buildPassed: true,
      testsPassed: true,
      hasTests: true,
      installPassed: true,
    });
    assert.equal(details.outcome, "resurrected");
    assert.ok(details.evidence.includes("tasks.superseded:1"));
  });

  it("a skipped task with an ordinary reason is still incomplete (partial)", () => {
    const tasks = [
      { id: "T1", state: "merged" },
      { id: "T2", state: "skipped", reason: "Task turned off in Pact" },
    ];

    const outcome = evaluateReportOutcome({
      tasks,
      buildPassed: true,
      testsPassed: true,
      hasTests: true,
      installPassed: true,
    });

    assert.equal(outcome, "partial");
  });
});