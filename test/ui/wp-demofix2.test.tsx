/**
 * WP-DEMOFIX2: contradictions a reviewer saw on the recorded run
 * `live-pyfin-replan5-haiku55` (1920x1080).
 *
 * Item 1  Reliquary: a repository with no build script is "not applicable",
 *         not a failure; the banner follows the recorded outcome.
 * Item 3  Tasks graph: a merged task is never "Warden: pending".
 * Item 4  Skeleton cards: recorded candidateSha256, no fake zero / not reported.
 * Item 6  Channel graph: retired nodes keep a readable label (no line-through).
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import {
  formatOutcomeBannerText,
  ReliquaryView,
} from "@/components/ReliquaryView";
import { TaskGraph, taskVerdictLabel, type TaskNode } from "@/components/TaskGraph";
import { LegionSkeletonCard, type SkeletonData } from "@/components/LegionSkeletonCard";
import { ChannelGraph } from "@/components/channels/ChannelGraph";
import { buildChannelGraph } from "@/lib/ui/crypt-map-model";
import { buildRunView, type RunEvent } from "@/lib/ui/run-model";

let seq = 0;
function ev(
  kind: string,
  data: Record<string, unknown> = {},
  extra: Partial<RunEvent> = {}
): RunEvent {
  seq += 1;
  return { seq, ts: 1_000_000 + seq * 1000, kind, actor: "test", data, ...extra };
}

// ---------------------------------------------------------------------------
// Item 1: Reliquary outcome banner
// ---------------------------------------------------------------------------

describe("WP-DEMOFIX2 item 1: Reliquary outcome with no build script", () => {
  it("shows Resurrected when the final check passed with hasBuild false", () => {
    // final_check.result: passed true, buildPassed true, hasBuild false, testsPassed true
    assert.equal(formatOutcomeBannerText("resurrected", true, true, false), "Resurrected");
  });

  it("does not downgrade to Partial when hasBuild is false", () => {
    assert.notEqual(formatOutcomeBannerText("resurrected", true, true, false), "Partial");
  });

  it("still downgrades when a build that exists actually failed", () => {
    assert.notEqual(formatOutcomeBannerText("resurrected", false, true, true), "Resurrected");
    assert.equal(formatOutcomeBannerText("resurrected", false, true, true), "Partial");
  });

  it("still downgrades when repository tests failed", () => {
    assert.notEqual(formatOutcomeBannerText("resurrected", true, false, false), "Resurrected");
  });

  it("shows Seal Verified instead of Not reported when hasBuild is false and tests passed", () => {
    seq = 0;
    const html = renderToStaticMarkup(
      <ReliquaryView
        runId="run-py-verified"
        outcome="resurrected"
        owner="opendoor-labs"
        repo="pyfin"
        initialEvents={[
          ev("final_check.result", {
            passed: true,
            installPassed: true,
            buildPassed: null,
            hasBuild: false,
            testsPassed: true,
            hasTests: true,
          }) as never,
          ev("run.done", { outcome: "resurrected" }) as never,
        ]}
      />
    );
    assert.ok(html.includes("Seal Verified"), "expected Seal Verified pill for Python repo");
    assert.ok(!html.includes(">Not reported<"), "expected no Not reported pill on verified Python run");
  });

  it("keeps Not reported when hasBuild is undefined and buildPassed is not reported", () => {
    seq = 0;
    const html = renderToStaticMarkup(
      <ReliquaryView
        runId="run-legacy-unreported"
        outcome="resurrected"
        owner="owner"
        repo="repo"
        initialEvents={[
          ev("final_check.result", {
            passed: true,
            testsPassed: true,
          }) as never,
          ev("run.done", { outcome: "resurrected" }) as never,
        ]}
      />
    );
    assert.ok(html.includes("Not reported"));
  });
});

// ---------------------------------------------------------------------------
// Item 3: Tasks graph Warden badge
// ---------------------------------------------------------------------------

describe("WP-DEMOFIX2 item 3: Tasks graph Warden badge", () => {
  it("derives approved for a merged task with no verdict event", () => {
    assert.equal(taskVerdictLabel(null, "merged"), "approved");
    assert.equal(taskVerdictLabel(undefined, "merged"), "approved");
  });

  it("uses the recorded verdict when present", () => {
    assert.equal(taskVerdictLabel("approve", "merged"), "approved");
    assert.equal(taskVerdictLabel("reject", "in_review"), "rejected");
  });

  it("never renders Warden pending for a merged task", () => {
    const tasks: TaskNode[] = [
      { taskId: "T1", state: "merged", attempt: 1, verdict: null, dependencies: [] },
      { taskId: "T2", state: "merged", attempt: 1, verdict: null, dependencies: ["T1"] },
    ];
    const html = renderToStaticMarkup(<TaskGraph tasks={tasks} />);
    assert.ok(html.includes("Warden: approved"));
    assert.ok(!html.includes("Warden: pending"));
  });

  it("records the verdict on the task from a verdict event", () => {
    seq = 0;
    const view = buildRunView([
      ev("skeleton.raised", { role: "bonesetter" }, { skeletonId: "sk-1", taskId: "T1" }),
      ev("verdict", { verdict: "approve", taskId: "T1", candidateSha256: "abc123" }, { taskId: "T1" }),
      ev("task.merged", { taskId: "T1" }, { taskId: "T1", attempt: 1 }),
    ]);
    const t1 = view.tasks.find((t) => t.taskId === "T1");
    assert.equal(t1?.verdict, "approve");
    assert.equal(t1?.state, "merged");
    assert.equal(view.skeletons[0]?.candidateSha256, "abc123");
  });
});

// ---------------------------------------------------------------------------
// Item 4: Skeleton cards
// ---------------------------------------------------------------------------

function skeleton(overrides: Partial<SkeletonData> = {}): SkeletonData {
  return {
    skeletonId: "sk-1",
    role: "bonesetter",
    state: "completed",
    taskIds: ["T1"],
    attempt: 1,
    currentToolCall: null,
    toolCallsCount: 0,
    logs: [],
    elapsedSeconds: 10,
    credits: null,
    worktree: "sk-1",
    lastEvent: null,
    ...overrides,
  };
}

function renderCard(s: SkeletonData, runDone = true): string {
  return renderToStaticMarkup(<LegionSkeletonCard skeleton={s} runDone={runDone} />);
}

describe("WP-DEMOFIX2 item 4: Skeleton card honesty", () => {
  it("shows the recorded candidateSha256 shortened, not pending", () => {
    const html = renderCard(
      skeleton({ candidateSha256: "1997703efb5669525148cbd45d4f8605749a609c1c398a8794489b787af23a16" })
    );
    assert.ok(html.includes("1997703efb56"));
    assert.ok(!html.includes(">pending<"));
  });

  it("hides CREDITS when not recorded", () => {
    const html = renderCard(skeleton({ credits: null }));
    assert.ok(!html.includes("CREDITS"));
    assert.ok(!html.includes("not reported"));
  });

  it("shows CREDITS when recorded", () => {
    const html = renderCard(skeleton({ credits: 12 }));
    assert.ok(html.includes("12 credits"));
  });

  it("hides TOOL CALLS when none were recorded (no fake zero)", () => {
    const html = renderCard(skeleton({ toolCallsCount: 0, toolCallsRecorded: false }));
    assert.ok(!html.includes("Tool Calls"));
  });

  it("shows TOOL CALLS when recorded", () => {
    const html = renderCard(skeleton({ toolCallsCount: 3, toolCallsRecorded: true }));
    assert.ok(html.includes("Tool Calls"));
  });

  it("hides Warden and candidateSha256 for the Planner", () => {
    const html = renderCard(
      skeleton({ role: "planner", taskIds: [], candidateSha256: null, verdict: null })
    );
    assert.ok(!html.includes("Warden:"));
    assert.ok(!html.includes("candidateSha256:"));
  });

  it("says No log lines recorded on a finished run with no logs", () => {
    const html = renderCard(skeleton({ logs: [] }), true);
    assert.ok(html.includes("No log lines recorded"));
    assert.ok(!html.includes("No logs yet"));
  });
});

// ---------------------------------------------------------------------------
// Item 6: Channel graph retired nodes
// ---------------------------------------------------------------------------

describe("WP-DEMOFIX2 item 6: retired channel nodes stay readable", () => {
  it("does not strike through a retired node label", () => {
    seq = 0;
    const events: RunEvent[] = [
      ev("skeleton.raised", { role: "bonesetter" }, { skeletonId: "sk-1", taskId: "T1" }),
      ev("task.merged", { taskId: "T1" }, { skeletonId: "sk-1", taskId: "T1" }),
      ev("run.phase", { phase: "done", outcome: "resurrected" }),
    ];
    const graph = buildChannelGraph(events, events.length);
    const html = renderToStaticMarkup(<ChannelGraph graph={graph} />);
    assert.ok(html.includes('data-retired="true"'));
    assert.ok(!html.includes("line-through"));
  });
});