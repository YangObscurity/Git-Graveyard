import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { HistoryList, describeRecordedFacts } from "@/components/HistoryList";
import { LegionRunHeader } from "@/components/LegionRunHeader";
import { LegionNecromancerChannel } from "@/components/LegionNecromancerChannel";
import { LegionDashboard } from "@/components/LegionDashboard";
import { formatOutcomeBannerText } from "@/components/ReliquaryView";
import { EventPanel } from "@/components/replay/EventPanel";
import { ReplayStage } from "@/components/replay/ReplayStage";
import { buildRunView, type RunEvent } from "@/lib/ui/run-model";
import {
  buildChannelGraph,
  buildCryptMap,
  createCryptMapIndex,
  buildCryptMapAt,
} from "@/lib/ui/crypt-map-model";
import { formatReplayReadout } from "@/lib/ui/replay-clock";
import { layoutCryptPlots, placeLabels } from "@/lib/ui/replay-layout";

function render(node: React.ReactElement): string {
  return renderToStaticMarkup(node);
}

describe("UI review consistency fixes", () => {
  it("describeRecordedFacts reads metadata.engineSha before report fallback", () => {
    const facts = describeRecordedFacts({
      runId: "r-sha",
      repository: "owner/repo",
      createdAt: 1700000000000,
      metadata: { engineSha: "deadbeef12345678" },
    });
    assert.equal(facts.engineVersion, "deadbeef12345678");
  });

  it("LegionRunHeader renders partial usage/caps and percentage-only Credits Meter cleanly", () => {
    const html = render(
      <LegionRunHeader
        runId="r-meters"
        phase="legion"
        toolCallsUsed={7}
        toolCallsCap={null}
        wallClockMinutes={4}
        wallClockCapMinutes={null}
        creditsUsed={null}
        budgetPercents={{ creditsPerRun: 50 }}
      />
    );
    assert.ok(html.includes("Tool Calls Meter"));
    assert.ok(html.includes(">7<"));
    assert.ok(html.includes("Wall Clock Meter"));
    assert.ok(html.includes(">4m<"));
    assert.ok(html.includes("Credits Meter"));
    assert.ok(html.includes("width:50%"));
    assert.ok(!html.includes("not reported<"));
    assert.ok(
      html.includes("Some budget caps or percentages were not reported for this run.")
    );
    assert.ok(!html.includes("Usage and cost were not tracked for this run."));
  });

  it("LegionNecromancerChannel includes pact.approved entries under Approvals filter", () => {
    const html = render(
      <LegionNecromancerChannel
        runDone={true}
        initialFilter="approvals"
        entries={[
          {
            id: "chan-1",
            seq: 1,
            ts: 1000,
            kind: "pact.approved",
            type: "decision",
            title: "Pact Approved",
            text: "Approved 2 tasks: T1, T2",
            actor: "user",
          },
        ]}
      />
    );
    assert.ok(html.includes("Approved 2 tasks: T1, T2"));
    assert.ok(!html.includes("No approvals were needed in this run."));
  });

  it("ReliquaryView never returns build-only when hasBuild is false and tests failed", () => {
    assert.equal(formatOutcomeBannerText("resurrected", true, false, false), "Partial");
    assert.equal(
      formatOutcomeBannerText("resurrected", true, false, true),
      "Resurrected (build only)"
    );
  });

  it("run-model attaches verdict to explicit or latest retried Skeleton and titles unknown verdicts neutrally", () => {
    const events: RunEvent[] = [
      { seq: 1, ts: 1000, kind: "skeleton.raised", skeletonId: "sk-old", taskId: "T1", data: { role: "bonesetter" } },
      { seq: 2, ts: 2000, kind: "skeleton.state", skeletonId: "sk-old", taskId: "T1", data: { state: "failed" } },
      { seq: 3, ts: 3000, kind: "skeleton.raised", skeletonId: "sk-new", taskId: "T1", data: { role: "bonesetter" } },
      {
        seq: 4,
        ts: 4000,
        kind: "verdict",
        taskId: "T1",
        data: { verdict: "approve", candidateSha256: "newsha123456" },
      },
      {
        seq: 5,
        ts: 5000,
        kind: "verdict",
        taskId: "T2",
        data: { verdict: "changes_requested" },
      },
      {
        seq: 6,
        ts: 6000,
        kind: "verdict",
        taskId: "T3",
        data: {},
      },
    ];
    const view = buildRunView(events);
    const oldSkel = view.skeletons.find((s) => s.skeletonId === "sk-old");
    const newSkel = view.skeletons.find((s) => s.skeletonId === "sk-new");
    assert.equal(oldSkel?.candidateSha256, undefined);
    assert.equal(newSkel?.candidateSha256, "newsha123456");
    assert.equal(newSkel?.verdict, "approve");

    const v2 = view.channel.find((c) => c.seq === 5);
    const v3 = view.channel.find((c) => c.seq === 6);
    assert.equal(v2?.title, "Warden Rejected");
    assert.equal(v3?.title, "Warden Verdict");
  });

  it("crypt-map-model keeps Staff done after run ends, recognizes approve_once/approve_pattern, skips duplicate seq, and guards out-of-range timestamps", () => {
    const events: RunEvent[] = [
      { seq: 1, ts: 1000, kind: "skeleton.raised", skeletonId: "sk-plan", data: { role: "planner" } },
      { seq: 2, ts: 2000, kind: "approval.requested", skeletonId: "sk-plan", data: { approvalId: "a1", expiresAt: 8640000000000001 } },
      { seq: 3, ts: 3000, kind: "approval.resolved", skeletonId: "sk-plan", data: { approvalId: "a1", decision: "approve_once" } },
      { seq: 4, ts: 4000, kind: "message.sent", actor: "necromancer", data: { to: "sk-plan", cc: ["warden", "owner"], text: "hi" } },
      { seq: 4, ts: 4000, kind: "message.sent", actor: "necromancer", data: { to: "sk-plan", cc: ["warden", "owner"], text: "hi" } },
      { seq: 5, ts: 5000, kind: "run.phase", data: { phase: "done", outcome: "resurrected" } },
      { seq: 6, ts: 6000, kind: "skeleton.state", skeletonId: "sk-plan", data: { state: "running" } },
    ];
    const index = createCryptMapIndex(events, 2);
    const mapAtApproval = buildCryptMapAt(index, 2);
    assert.ok(mapAtApproval.current);
    assert.ok(!mapAtApproval.current.bodyMarkdown.includes("Invalid"));

    const mapAtMsg = buildCryptMapAt(index, 4);
    assert.ok(mapAtMsg.current?.bodyMarkdown.includes("cc: warden, owner"));

    const graph = buildChannelGraph(events, events.length);
    const approvedEdge = graph.edges.find((e) => e.kind === "approved");
    assert.ok(approvedEdge);
    const msgEdge = graph.edges.find((e) => e.kind === "message" && e.to === "sk-plan");
    assert.equal(msgEdge?.count, 1, "duplicate seq 4 must not increment message count twice");

    const finalMap = buildCryptMap(events, events.length);
    const staffPlot = finalMap.plots.find((p) => p.kind === "staff");
    assert.equal(staffPlot?.status, "merged");
  });

  it("EventPanel and replay-clock handle out-of-range finite timestamps without throwing", () => {
    const html = render(
      <EventPanel
        current={{
          seq: 1,
          ts: 8640000000000001,
          actor: "necromancer",
          kind: "run.started",
          target: null,
          title: "Run started",
          bodyMarkdown: "Run started",
        }}
      />
    );
    assert.ok(html.includes("Not reported"));

    const readout = formatReplayReadout(
      [{ seq: 1, ts: 8640000000000001, kind: "run.started" }],
      1
    );
    assert.ok(readout.includes("Not reported"));
  });

  it("replay-layout keeps 15 task plots inside 1038px canvas and finds non-overlapping fallback label placement", () => {
    const plots = Array.from({ length: 15 }, (_, i) => ({
      id: `T${i + 1}`,
      kind: "task" as const,
      residents: [],
    }));
    const layout = layoutCryptPlots(plots, { width: 1038, minHeight: 480 });
    for (const placed of layout.plots) {
      assert.ok(
        placed.rect.x + placed.rect.width <= layout.width,
        `plot ${placed.plot.id} overflows canvas width (${placed.rect.x + placed.rect.width} > ${layout.width})`
      );
    }

    const obstacle = { x: 0, y: 0, width: 260, height: 260 };
    const [label] = placeLabels(
      [{ x: 20, y: 20 }],
      [{ width: 32, height: 20 }],
      [obstacle],
      { width: 600, height: 260 }
    );
    assert.ok(label.x >= obstacle.width, `expected label placed outside obstacle, got x=${label.x}`);
  });

  it("crypt-map separates gate.result from Warden verdicts and clears stale wardenBadges on rejection/retry", () => {
    const events = [
      { seq: 1, ts: 1000, kind: "pact.drafted", actor: "planner", data: { tasks: [{ id: "T1", title: "Fix", role: "bonesetter" }] } },
      { seq: 2, ts: 1100, kind: "pact.approved", actor: "user", data: { approvedTaskIds: ["T1"] } },
      { seq: 3, ts: 1200, kind: "skeleton.raised", actor: "supervisor", skeletonId: "sk-1", taskId: "T1", data: { role: "bonesetter", taskId: "T1" } },
      { seq: 4, ts: 1300, kind: "task.state", actor: "scheduler", taskId: "T1", data: { taskId: "T1", state: "running" } },
      { seq: 5, ts: 1400, kind: "gate.result", actor: "gate", taskId: "T1", data: { taskId: "T1", ok: true } },
      { seq: 6, ts: 1500, kind: "task.state", actor: "scheduler", taskId: "T1", data: { taskId: "T1", state: "rejected" } },
      { seq: 7, ts: 1600, kind: "verdict", actor: "warden", taskId: "T1", data: { taskId: "T1", verdict: "approve" } },
      { seq: 8, ts: 1700, kind: "task.state", actor: "scheduler", taskId: "T1", data: { taskId: "T1", state: "running" } },
    ];

    const atGate = buildCryptMap(events, 5);
    assert.equal(atGate.plots.find((p) => p.id === "T1")?.wardenBadge, null, "gate.result must not set wardenBadge");
    const graphAtGate = buildChannelGraph(events, 5);
    assert.equal(
      graphAtGate.edges.some((e) => e.kind === "verdict"),
      false,
      "gate.result must not fabricate a warden verdict channel edge"
    );

    const atVerdict = buildCryptMap(events, 7);
    assert.equal(atVerdict.plots.find((p) => p.id === "T1")?.wardenBadge?.ok, true);

    const atRetry = buildCryptMap(events, 8);
    assert.equal(atRetry.plots.find((p) => p.id === "T1")?.wardenBadge, null, "new attempt must clear prior wardenBadge");

    // Verify directly on live-gnomon-haiku55 recorded run (cursors 39..55)
    const gnomonPath = path.resolve(
      __dirname,
      "../../output/recorded-runs/live-gnomon-haiku55/events.ndjson"
    );
    if (fs.existsSync(gnomonPath)) {
      const gnomonEvents = fs
        .readFileSync(gnomonPath, "utf8")
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      const idx = createCryptMapIndex(gnomonEvents, 10);
      for (let c = 39; c <= Math.min(55, gnomonEvents.length); c++) {
        const m = buildCryptMapAt(idx, c);
        const t1 = m.plots.find((p) => p.id === "T1");
        assert.notEqual(
          t1?.wardenBadge?.ok,
          true,
          `cursor ${c} on live-gnomon-haiku55 must not show false Warden approved badge`
        );
      }
    }
  });

  it("crypt-map prunes disabled tasks on pact.approved and preserves pending tasks on Legion pact.revised deltas", () => {
    const events = [
      {
        seq: 1,
        ts: 1000,
        kind: "pact.drafted",
        actor: "planner",
        data: {
          tasks: [
            { id: "T1", title: "Task 1", role: "bonesetter" },
            { id: "T2", title: "Task 2", role: "soul-stitcher" },
            { id: "T3", title: "Disabled task", role: "soul-stitcher" },
          ],
        },
      },
      {
        seq: 2,
        ts: 1100,
        kind: "pact.approved",
        actor: "user",
        data: { approvedTaskIds: ["T1", "T2"], disabledTaskIds: ["T3"] },
      },
      { seq: 3, ts: 1200, kind: "task.state", actor: "scheduler", taskId: "T1", data: { taskId: "T1", state: "failed" } },
      {
        seq: 4,
        ts: 1300,
        kind: "pact.revised",
        actor: "planner",
        data: { tasks: [{ id: "T4", title: "Proposed replacement", role: "soul-stitcher" }] },
      },
      { seq: 5, ts: 1400, kind: "replan.skipped", actor: "necromancer", data: { reason: "user_skipped" } },
      {
        seq: 6,
        ts: 1500,
        kind: "pact.approved",
        actor: "auto-approver",
        data: { pactVersion: 2, approvedTaskIds: ["T1", "T2", "T4"], addedTaskIds: ["T4"] },
      },
    ];

    const afterApprove = buildCryptMap(events, 2);
    assert.deepEqual(
      afterApprove.plots.filter((p) => p.kind === "task").map((p) => p.id),
      ["T1", "T2"]
    );
    assert.equal(afterApprove.altar.totalTasks, 2);

    const afterSkippedReplan = buildCryptMap(events, 5);
    assert.deepEqual(
      afterSkippedReplan.plots.filter((p) => p.kind === "task").map((p) => p.id),
      ["T1", "T2"],
      "unapproved Legion pact.revised delta must neither drop pending T2 nor add skipped T4"
    );

    const afterReplanApprove = buildCryptMap(events, 6);
    assert.deepEqual(
      afterReplanApprove.plots.filter((p) => p.kind === "task").map((p) => p.id),
      ["T1", "T2", "T4"]
    );
    assert.equal(
      afterReplanApprove.plots.find((p) => p.id === "T4")?.title,
      "Proposed replacement"
    );
  });

  it("ReplayStage reflects controlled pacing and speed props and LegionDashboard hides stage while queued", () => {
    const stageHtml = render(
      <ReplayStage
        events={[{ seq: 1, ts: 1000, kind: "run.started", actor: "necromancer", data: {} }]}
        pacing="real"
        speed={4}
      />
    );
    assert.ok(stageHtml.includes('data-testid="timeline-pacing"'));
    assert.ok(stageHtml.includes('value="real" selected=""') || stageHtml.includes("Real"));
    assert.ok(stageHtml.includes('value="4" selected=""') || stageHtml.includes("4x"));

    const queuedHtml = render(
      <LegionDashboard
        runId="r-queued"
        initialEvents={[
          { seq: 1, ts: 1000, runId: "r-queued", kind: "run.queued", actor: "system", data: { queuePosition: 1 } } as any,
        ]}
      />
    );
    assert.equal(
      queuedHtml.includes('data-testid="legion-stage"'),
      false,
      "LegionDashboard must not render ReplayStage above the waiting-room card while queued"
    );
  });
});
