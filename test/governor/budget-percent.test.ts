import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";

import { EventStore } from "../../lib/events/event-store";
import { BudgetGovernor } from "../../lib/governor/budget-governor";

function makeHarness(
  runId: string,
  options?: {
    caps?: ConstructorParameters<typeof BudgetGovernor>[0]["caps"];
    codeCeiling?: ConstructorParameters<typeof BudgetGovernor>[0]["codeCeiling"];
    warningPercent?: number;
    contextCancelMarginPercent?: number;
  }
) {
  let clock = 0;
  const db = new DatabaseSync(":memory:");
  const eventStore = new EventStore(db);
  const governor = new BudgetGovernor({
    runId,
    eventStore,
    caps: options?.caps,
    codeCeiling: options?.codeCeiling,
    warningPercent: options?.warningPercent,
    contextCancelMarginPercent: options?.contextCancelMarginPercent,
    now: () => clock,
  });
  return {
    db,
    eventStore,
    governor,
    advanceClock(ms: number) {
      clock += ms;
    },
  };
}

describe("BudgetGovernor: percentage telemetry on budget events", () => {
  it("emits one budget.update (change: usage) per 10% step with the rounded percentage", () => {
    const { db, eventStore, governor } = makeHarness("pct-steps", {
      caps: { toolCallsPerRun: 10 },
    });
    try {
      governor.beginTurn("s1");
      // 0% emits nothing
      governor.evaluate();
      assert.equal(eventStore.getEvents("pct-steps", { kind: "budget.update" }).length, 0);

      for (let i = 1; i <= 10; i += 1) {
        governor.recordToolCall("s1");
        governor.evaluate();
      }

      const updates = eventStore.getEvents("pct-steps", { kind: "budget.update" });
      assert.equal(updates.length, 10);
      assert.deepEqual(
        updates.map((event) => ({
          dimension: event.data.dimension,
          usage: event.data.usage,
          cap: event.data.cap,
          percent: event.data.percent,
          change: event.data.change,
        })),
        Array.from({ length: 10 }, (_, idx) => {
          const step = idx + 1;
          return {
            dimension: "toolCallsPerRun",
            usage: step,
            cap: 10,
            percent: step * 10,
            change: "usage",
          };
        })
      );

      // Exceeding further past 100% stays capped at 100 and emits no extra usage event.
      governor.recordToolCall("s1");
      governor.evaluate();
      assert.equal(eventStore.getEvents("pct-steps", { kind: "budget.update" }).length, 10);
    } finally {
      db.close();
    }
  });

  it("rounds percentage and caps at 100 without emitting duplicate events for the same step", () => {
    const { db, eventStore, governor, advanceClock } = makeHarness("pct-nodup", {
      caps: { toolCallsPerRun: 100, runWallClockMs: 300 },
    });
    try {
      governor.beginTurn("s1");
      // 9/100 = 9% -> below step 10
      for (let i = 0; i < 9; i += 1) {
        governor.recordToolCall("s1");
      }
      governor.evaluate();
      assert.equal(eventStore.getEvents("pct-nodup", { kind: "budget.update" }).length, 0);

      // 10/100 = 10% -> emits step 10 once
      governor.recordToolCall("s1");
      governor.evaluate();
      governor.evaluate();

      // 11..14/100 still in step 10 -> no duplicate
      for (let i = 0; i < 4; i += 1) {
        governor.recordToolCall("s1");
        governor.evaluate();
      }

      // 20/100 = 20% -> emits step 20
      for (let i = 0; i < 6; i += 1) {
        governor.recordToolCall("s1");
      }
      governor.evaluate();

      const toolUpdates = eventStore
        .getEvents("pct-nodup", { kind: "budget.update" })
        .filter((e) => e.data.dimension === "toolCallsPerRun");
      assert.deepEqual(
        toolUpdates.map((e) => e.data.percent),
        [10, 20]
      );

      // Independent dimension tracks its own 10% steps and rounds non-integer percentages.
      advanceClock(100); // 100/300 -> Math.round(33.33) = 33 (step 30)
      governor.evaluate();
      advanceClock(10); // 110/300 -> 37 (still step 30)
      governor.evaluate();
      advanceClock(90); // 200/300 -> Math.round(66.67) = 67 (step 60)
      governor.evaluate();
      advanceClock(200); // 400/300 -> clamped to 100 (step 100)
      governor.evaluate();

      const wallUpdates = eventStore
        .getEvents("pct-nodup", { kind: "budget.update" })
        .filter((e) => e.data.dimension === "runWallClockMs");
      assert.deepEqual(
        wallUpdates.map((e) => e.data.percent),
        [33, 67, 100]
      );
    } finally {
      db.close();
    }
  });

  it("does not re-emit a step when usage drops and returns to an already-emitted step", () => {
    const { db, eventStore, governor } = makeHarness("pct-drop", {
      caps: { contextPressurePercent: 100 },
    });
    try {
      governor.recordContextPressure(34);
      governor.evaluate();
      governor.recordContextPressure(15);
      governor.evaluate();
      governor.recordContextPressure(32);
      governor.evaluate();
      governor.recordContextPressure(40);
      governor.evaluate();

      const updates = eventStore.getEvents("pct-drop", { kind: "budget.update" });
      assert.deepEqual(
        updates.map((e) => e.data.percent),
        [34, 40]
      );
    } finally {
      db.close();
    }
  });

  it("includes percent and usage on cap_increase and cap_update events and tracks new steps", () => {
    const { db, eventStore, governor } = makeHarness("pct-cap-change", {
      caps: { toolCallsPerRun: 10 },
      codeCeiling: { toolCallsPerRun: 50 },
    });
    try {
      governor.beginTurn("s1");
      for (let i = 0; i < 8; i += 1) {
        governor.recordToolCall("s1");
      }
      governor.evaluate();

      const grant = governor.grantCapIncrease("toolCallsPerRun", 20, {
        actor: "owner",
        reason: "need more calls",
      });
      assert.equal(grant.ok, true);

      // Re-evaluating at 8/20 = 40% must not emit a duplicate usage event for step 40.
      governor.evaluate();

      // Reaching 10/20 = 50% emits a usage step under the raised cap.
      governor.recordToolCall("s1");
      governor.recordToolCall("s1");
      governor.evaluate();

      // Lowering cap via updateCaps to 16 (usage 10 -> 63%) emits cap_update with percent=63.
      governor.updateCaps({ toolCallsPerRun: 16 }, { actor: "orchestrator" });

      const updates = eventStore.getEvents("pct-cap-change", { kind: "budget.update" });
      const capIncrease = updates.find((e) => e.data.change === "cap_increase");
      assert.ok(capIncrease);
      assert.equal(capIncrease.data.usage, 8);
      assert.equal(capIncrease.data.percent, 40);
      assert.equal(capIncrease.data.previousCap, 10);
      assert.equal(capIncrease.data.newCap, 20);

      const capUpdate = updates.find((e) => e.data.change === "cap_update");
      assert.ok(capUpdate);
      assert.equal(capUpdate.data.usage, 10);
      assert.equal(capUpdate.data.percent, 63);
      assert.equal(capUpdate.data.previousCap, 20);
      assert.equal(capUpdate.data.newCap, 16);

      assert.deepEqual(
        updates
          .filter((e) => e.data.change === "usage")
          .map((e) => e.data.percent),
        [80, 50]
      );
    } finally {
      db.close();
    }
  });

  it("never emits a percent for unreported credits or when cap is 0", () => {
    const { db, eventStore, governor } = makeHarness("pct-unreported", {
      caps: { creditsPerRun: 100, creditsPerDay: 200, promptsPerSkeleton: 0 },
      codeCeiling: { creditsPerRun: 500 },
    });
    try {
      governor.evaluate();

      // Cap changes on unreported credits omit usage and percent.
      const grant = governor.grantCapIncrease("creditsPerRun", 150, { actor: "owner" });
      assert.equal(grant.ok, true);
      governor.updateCaps({ creditsPerRun: 120, promptsPerSkeleton: 0 }, { actor: "orchestrator" });

      const allEvents = eventStore.getEvents("pct-unreported");
      const creditUpdates = allEvents.filter(
        (e) =>
          e.kind === "budget.update" &&
          (e.data.dimension === "creditsPerRun" || e.data.dimension === "creditsPerDay")
      );
      assert.equal(creditUpdates.length, 2);
      for (const ev of creditUpdates) {
        assert.equal("percent" in ev.data, false);
        assert.equal("usage" in ev.data, false);
      }

      // Zero cap omits percent on budget.exceeded and emits no usage percentage event.
      const promptExceeded = allEvents.filter(
        (e) => e.kind === "budget.exceeded" && e.data.dimension === "promptsPerSkeleton"
      );
      assert.equal(promptExceeded.length, 1);
      assert.equal("percent" in promptExceeded[0].data, false);
      assert.equal(
        allEvents.some(
          (e) =>
            e.kind === "budget.update" &&
            e.data.dimension === "promptsPerSkeleton" &&
            e.data.change === "usage"
        ),
        false
      );

      // Once credits are reported, percent is tracked and run.done still ends cleanly.
      governor.recordCredits(60);
      governor.evaluate();
      const reportedUpdates = eventStore
        .getEvents("pct-unreported", { kind: "budget.update" })
        .filter((e) => e.data.dimension === "creditsPerRun" && e.data.change === "usage");
      assert.deepEqual(
        reportedUpdates.map((e) => e.data.percent),
        [50]
      );

      governor.recordCredits(60);
      governor.evaluate();
      const finalEvents = eventStore.getEvents("pct-unreported");
      const doneIdx = finalEvents.findIndex((e) => e.kind === "run.done");
      assert.ok(doneIdx >= 0);
      assert.equal(
        finalEvents.slice(doneIdx + 1).some((e) => e.kind === "budget.update" || e.kind === "budget.exceeded"),
        false
      );
      const creditExceeded = finalEvents.find(
        (e) => e.kind === "budget.exceeded" && e.data.dimension === "creditsPerRun"
      );
      assert.ok(creditExceeded);
      assert.equal(creditExceeded.data.percent, 100);
    } finally {
      db.close();
    }
  });

  it("preserves existing warning and exceeded behavior, fields, latches, and escalation", () => {
    const { db, eventStore, governor } = makeHarness("pct-warn-exceed", {
      caps: { toolCallsPerRun: 10, contextPressurePercent: 50 },
      codeCeiling: { toolCallsPerRun: 20, contextPressurePercent: 100 },
      warningPercent: 80,
      contextCancelMarginPercent: 10,
    });
    try {
      governor.beginTurn("s1");
      for (let i = 0; i < 8; i += 1) {
        governor.recordToolCall("s1");
      }
      governor.recordContextPressure(40);
      governor.evaluate();

      const warnings = eventStore.getEvents("pct-warn-exceed", { kind: "budget.warning" });
      assert.equal(warnings.length, 2);

      const toolWarn = warnings.find((e) => e.data.dimension === "toolCallsPerRun");
      assert.ok(toolWarn);
      assert.equal(toolWarn.data.usage, 8);
      assert.equal(toolWarn.data.cap, 10);
      assert.equal(toolWarn.data.warningPercent, 80);
      assert.equal(toolWarn.data.percent, 80);

      const ctxWarn = warnings.find((e) => e.data.dimension === "contextPressurePercent");
      assert.ok(ctxWarn);
      assert.equal(ctxWarn.data.usage, 40);
      assert.equal(ctxWarn.data.cap, 50);
      assert.equal(ctxWarn.data.warningPercent, 80);
      assert.equal(ctxWarn.data.action, "steer_wrap_up");
      assert.equal(ctxWarn.data.percent, 80);

      // Re-evaluating does not duplicate warning.
      governor.evaluate();
      assert.equal(eventStore.getEvents("pct-warn-exceed", { kind: "budget.warning" }).length, 2);

      // Crossing toolCallsPerRun cap latches exceed_budget and blocks dispatch.
      governor.recordToolCall("s1");
      governor.recordToolCall("s1");
      const gateBlocked = governor.canDispatchPrompt("s1");
      assert.equal(gateBlocked.allowed, false);

      // Context cap escalation from steer_wrap_up to cancel_turn still emits twice with percent=100.
      governor.recordContextPressure(52);
      governor.evaluate();
      governor.recordContextPressure(65);
      governor.evaluate();

      const exceeded = eventStore.getEvents("pct-warn-exceed", { kind: "budget.exceeded" });
      const toolExceeded = exceeded.filter((e) => e.data.dimension === "toolCallsPerRun");
      assert.equal(toolExceeded.length, 1);
      assert.equal(toolExceeded[0].data.usage, 10);
      assert.equal(toolExceeded[0].data.cap, 10);
      assert.equal(toolExceeded[0].data.ask, "exceed_budget");
      assert.equal(toolExceeded[0].data.percent, 100);

      const ctxExceeded = exceeded.filter((e) => e.data.dimension === "contextPressurePercent");
      assert.equal(ctxExceeded.length, 2);
      assert.deepEqual(
        ctxExceeded.map((e) => e.data.action),
        ["steer_wrap_up", "cancel_turn"]
      );
      for (const ev of ctxExceeded) {
        assert.equal(ev.data.ask, "exceed_budget");
        assert.equal(ev.data.percent, 100);
      }
    } finally {
      db.close();
    }
  });
});
