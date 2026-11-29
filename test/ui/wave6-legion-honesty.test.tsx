import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import PactPage from "@/app/runs/[runId]/pact/page";
import RelicPage from "@/app/runs/[runId]/relic/page";
import { LegionApprovalCard } from "@/components/LegionApprovalCard";
import { LegionDashboard } from "@/components/LegionDashboard";
import { LegionRunHeader } from "@/components/LegionRunHeader";
import { LegionSkeletonCard } from "@/components/LegionSkeletonCard";
import { buildRunView, pendingApprovals, type RunEvent } from "@/lib/ui/run-model";

const RECORDED_EVENTS_PATH = path.resolve(
  __dirname,
  "../../output/recorded-runs/live-gulp-plumber-t40/events.ndjson"
);

function loadRecordedEvents(): RunEvent[] {
  return fs
    .readFileSync(RECORDED_EVENTS_PATH, "utf-8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as RunEvent);
}

function render(el: React.ReactElement): string {
  return renderToStaticMarkup(el);
}

describe("Wave 6 Legion & Run Header honesty fixes", () => {
  it("I-02: settles approvals past expiresAt against event time, disables buttons, and warns 15s before expiry", () => {
    const recordedAtSeq53 = loadRecordedEvents().filter((e) => e.seq <= 53);
    const viewAt53 = buildRunView(recordedAtSeq53);

    assert.equal(viewAt53.approvals.length, 4);
    assert.equal(pendingApprovals(viewAt53).length, 3);
    const expiredModelApproval = viewAt53.approvals.find(
      (a) => a.approvalId === "appr-60abf37e42579f8f"
    );
    assert.equal(expiredModelApproval?.status, "resolved");
    assert.equal(expiredModelApproval?.resolution, "denied (expired)");

    // Replay card judged against event time (even if expiresAt is far in the future of Date.now())
    const futureFromWallClock = Date.now() + 86_400_000;
    const expiredCardHtml = render(
      <LegionApprovalCard
        approval={{
          approvalId: "appr-expired-1",
          command: "cat package.json",
          expiresAt: futureFromWallClock,
          status: "pending",
        }}
        referenceTimeMs={futureFromWallClock + 1_000}
      />
    );
    assert.ok(expiredCardHtml.includes("Expired"));
    assert.ok(expiredCardHtml.includes("Seal Denied"));
    assert.ok(expiredCardHtml.includes('data-testid="approval-expired-notice"'));
    const buttonMatches = expiredCardHtml.match(/<button\b[^>]*>/g) ?? [];
    assert.equal(buttonMatches.length, 4);
    for (const btn of buttonMatches) {
      assert.ok(btn.includes('disabled=""'), `Expected disabled button, got: ${btn}`);
    }

    // 15-second advance warning (Req 46.12)
    const warningCardHtml = render(
      <LegionApprovalCard
        approval={{
          approvalId: "appr-soon-1",
          command: "npm test",
          expiresAt: futureFromWallClock,
          status: "pending",
        }}
        referenceTimeMs={futureFromWallClock - 12_000}
      />
    );
    assert.ok(warningCardHtml.includes('data-testid="approval-expiry-warning"'));
    assert.ok(warningCardHtml.includes("Approval expires in 12 seconds."));
  });

  it("I-03: computes each Skeleton's elapsed time from recorded start/end or latest event time", () => {
    const events: RunEvent[] = [
      { seq: 1, ts: 1_794_933_920_000, kind: "run.phase", data: { phase: "legion" } },
      {
        seq: 2,
        ts: 1_794_933_985_100,
        kind: "skeleton.raised",
        skeletonId: "skel-1",
        data: { role: "soul-stitcher", sessionId: "sess-1", modelId: "claude-opus-5.5" },
      },
      {
        seq: 3,
        ts: 1_794_934_063_436,
        kind: "verdict",
        skeletonId: "skel-1",
        data: { verdict: "approve" },
      },
    ];
    const view = buildRunView(events);
    assert.equal(view.skeletons[0].elapsedSeconds, 78);

    const html = render(<LegionDashboard runId="run-elapsed" initialEvents={events} />);
    assert.ok(html.includes("01:18"));
    assert.ok(!html.includes("Elapsed Time</span><span class=\"text-bone mt-0.5 block tabular-nums\">00:00"));
  });

  it("I-04: shows Not reported instead of invented defaults on LegionApprovalCard and LegionSkeletonCard", () => {
    const html = render(
      <LegionApprovalCard
        approval={{
          approvalId: "appr-minimal",
          command: "cat package.json",
          status: "pending",
        }}
      />
    );
    assert.ok(!html.includes("/workspace"));
    assert.ok(!html.includes("needs_approval"));
    assert.ok(!html.includes("No explicit reason stated"));
    assert.ok(!html.includes("Unknown skeleton"));
    assert.ok(!html.includes("No expiration deadline"));
    assert.ok(html.includes("Not reported"));

    const skelHtml = render(
      <LegionSkeletonCard
        skeleton={{
          skeletonId: "sk-min",
          role: "bonesetter",
          state: "running",
          taskIds: [],
          attempt: 1,
          currentToolCall: null,
          toolCallsCount: 0,
          logs: [],
          elapsedSeconds: 5,
          credits: null,
          worktree: "",
          lastEvent: null,
        }}
      />
    );
    assert.ok(skelHtml.includes("Not reported"));
  });

  it("I-05: drives the Now line from an unfinished command.started event when present", () => {
    const runningEvents: RunEvent[] = [
      { seq: 1, ts: 1_794_933_980_000, kind: "run.phase", data: { phase: "legion" } },
      {
        seq: 2,
        ts: 1_794_933_985_000,
        kind: "skeleton.raised",
        skeletonId: "skel-T1",
        data: { role: "soul-stitcher" },
      },
      {
        seq: 3,
        ts: 1_794_933_988_000,
        kind: "command.started",
        skeletonId: "skel-T1",
        data: { argv: ["npm", "test"], logRef: "log-1" },
      },
    ];
    const runningHtml = render(
      <LegionDashboard runId="run-now-cmd" initialEvents={runningEvents} />
    );
    assert.ok(runningHtml.includes("Now: skel-T1: running npm test"));
    assert.ok(!runningHtml.includes("Now: Waiting for next tool call"));

    const finishedHtml = render(
      <LegionDashboard
        runId="run-now-cmd"
        initialEvents={[
          ...runningEvents,
          {
            seq: 4,
            ts: 1_794_933_990_000,
            kind: "command.result",
            skeletonId: "skel-T1",
            data: { argv: ["npm", "test"], logRef: "log-1", exitCode: 0 },
          },
        ]}
      />
    );
    assert.ok(finishedHtml.includes("Now: Waiting for next tool call"));
  });

  it("I-06: mounts the shared Run Header on both PactPage and RelicPage above their views", async () => {
    const pactEl = await PactPage({
      params: Promise.resolve({ runId: "run-shared-header" }),
      searchParams: Promise.resolve({}),
    });
    const pactHtml = render(pactEl);
    assert.ok(pactHtml.includes('data-ui-element="legion-header"'));
    assert.ok(pactHtml.includes("[Now]"));
    assert.ok(pactHtml.includes("[You]"));
    assert.ok(pactHtml.includes("Run Clock"));
    assert.ok(pactHtml.includes("You can leave this page. The run keeps going."));
    assert.ok(
      pactHtml.indexOf('data-ui-element="legion-header"') <
        pactHtml.indexOf('data-ui-element="pact-editor"')
    );

    const relicEl = await RelicPage({
      params: Promise.resolve({ runId: "run-shared-header" }),
    });
    const relicHtml = render(relicEl);
    assert.ok(relicHtml.includes('data-ui-element="legion-header"'));
    assert.ok(relicHtml.includes("[Now]"));
    assert.ok(relicHtml.includes("[You]"));
    assert.ok(relicHtml.includes("Run Clock"));
    assert.ok(
      relicHtml.indexOf('data-ui-element="legion-header"') <
        relicHtml.indexOf("Loading relics for run run-shared-header")
    );
  });

  it("I-08: reads sessionId and modelId from skeleton.raised and shows them in a kiro-panel chip (or Not reported)", () => {
    const withMeta = buildRunView([
      {
        seq: 1,
        ts: 1_794_933_985_100,
        kind: "skeleton.raised",
        skeletonId: "skel-meta",
        data: {
          role: "soul-stitcher",
          sessionId: "22886db8-4627-4084-a85d-66bf202cf0de",
          modelId: "claude-opus-5.5",
        },
      },
    ]);
    assert.equal(
      withMeta.skeletons[0].sessionId,
      "22886db8-4627-4084-a85d-66bf202cf0de"
    );
    assert.equal(withMeta.skeletons[0].modelId, "claude-opus-5.5");

    const cardWithMeta = render(<LegionSkeletonCard skeleton={withMeta.skeletons[0]} />);
    assert.ok(cardWithMeta.includes("kiro-panel"));
    assert.ok(cardWithMeta.includes("kiro-cli session"));
    assert.ok(cardWithMeta.includes("22886db8-4627-4084-a85d-66bf202cf0de"));
    assert.ok(cardWithMeta.includes("claude-opus-5.5"));

    const withoutMeta = buildRunView([
      {
        seq: 1,
        ts: 1_794_933_985_100,
        kind: "skeleton.raised",
        skeletonId: "skel-no-meta",
        data: { role: "bonesetter" },
      },
    ]);
    const cardWithoutMeta = render(
      <LegionSkeletonCard skeleton={withoutMeta.skeletons[0]} />
    );
    assert.ok(cardWithoutMeta.includes("kiro-panel"));
    assert.ok(cardWithoutMeta.includes("kiro-cli session"));
    assert.match(
      cardWithoutMeta,
      /data-testid="skeleton-session-id-skel-no-meta"[^>]*>Not reported</
    );
    assert.match(
      cardWithoutMeta,
      /data-testid="skeleton-model-id-skel-no-meta"[^>]*>Not reported</
    );
  });

  it("I-09: reads budget bar percentages strictly from budget.update.percent and shows Not reported otherwise", () => {
    // Even with used & cap present, no percentage is computed in the UI without budget.update.percent
    const noEventHtml = render(
      <LegionRunHeader
        runId="run-budget-none"
        phase="legion"
        toolCallsUsed={40}
        toolCallsCap={80}
        wallClockMinutes={15}
        wallClockCapMinutes={30}
        creditsUsed={5}
        creditsCap={10}
      />
    );
    // With used & cap present but no budget.update.percent, the header shows
    // no invented percentage and no "Not reported" meter grid, and explains
    // that only some budget caps/percentages were unreported.
    assert.ok(!noEventHtml.includes("Not reported"));
    assert.ok(
      noEventHtml.includes(
        "Some budget caps or percentages were not reported for this run."
      )
    );
    assert.ok(!noEventHtml.includes("Usage and cost were not tracked for this run."));
    assert.ok(!noEventHtml.includes("width:50%"));

    // When no usage, caps, or percentages exist at all, the quiet fallback note applies.
    const emptyUsageHtml = render(
      <LegionRunHeader runId="run-budget-empty" phase="legion" />
    );
    assert.ok(
      emptyUsageHtml.includes("Usage and cost were not tracked for this run.")
    );

    // Recorded budget.update.percent drives the budget bars
    const events: RunEvent[] = [
      { seq: 1, ts: 1_000, kind: "run.phase", data: { phase: "legion" } },
      {
        seq: 2,
        ts: 2_000,
        kind: "budget.update",
        data: { dimension: "toolCallsPerRun", percent: 45 },
      },
      {
        seq: 3,
        ts: 3_000,
        kind: "budget.update",
        data: { dimension: "runWallClockMs", percent: 25 },
      },
    ];
    const withEventHtml = render(
      <LegionDashboard runId="run-budget-yes" initialEvents={events} />
    );
    assert.ok(withEventHtml.includes("45%"));
    assert.ok(withEventHtml.includes("width:45%"));
    assert.ok(withEventHtml.includes("25%"));
    assert.ok(withEventHtml.includes("width:25%"));
  });
});
