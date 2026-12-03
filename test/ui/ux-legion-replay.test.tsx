/**
 * UX Legion, TaskGraph & Replay interaction coverage.
 *
 * Uses React SSR (renderToStaticMarkup) plus pure state/DOM-helper tests and
 * stylesheet/source contract checks to verify every interaction, transition,
 * focus hook, and accessibility redline across Legion and Replay components.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import {
  LegionRunHeader,
  budgetScaleX,
  shouldIgnitePendingActions,
  scrollToNeedsYouSlot,
} from "@/components/LegionRunHeader";
import {
  LegionDashboard,
  extractSkeletonRaisedSeqMap,
  isSkeletonNewlyRaised,
} from "@/components/LegionDashboard";
import {
  LegionSkeletonCard,
  resolveSkeletonMotionClasses,
} from "@/components/LegionSkeletonCard";
import {
  LayToRestModal,
  LAY_TO_REST_CLOSE_MS,
  layToRestBackdropCloses,
  getFocusableElements,
  focusFirstElement,
} from "@/components/LayToRestModal";
import {
  LegionApprovalCard,
  computeRemainingRatio,
} from "@/components/LegionApprovalCard";
import {
  LegionAskCard,
  computeAskRemainingRatio,
} from "@/components/LegionAskCard";
import {
  LegionRunControls,
  pendingControlActionLabel,
} from "@/components/LegionRunControls";
import {
  LegionNecromancerChannel,
  isNewlyAppendedChannelEntry,
} from "@/components/LegionNecromancerChannel";
import {
  TaskGraph,
  computeTaskRelations,
  type TaskNode,
} from "@/components/TaskGraph";
import { TaskTable, isTaskRowActivationKey } from "@/components/TaskTable";
import {
  ReplayPlayer,
  buildReplayTimeline,
  resolveEventSeekPlaybackIndex,
  resolveScrollBehavior,
} from "@/components/ReplayPlayer";
import {
  ReplayStage,
  resolveFocusedSkeletonId,
  togglePinnedSkeletonId,
} from "@/components/replay/ReplayStage";
import { GlossProvider, GlossedTerm } from "@/components/GlossedTerm";
import {
  Timeline,
  computeTimelineProgressRatio,
} from "@/components/replay/Timeline";
import { EventPanel } from "@/components/replay/EventPanel";
import { CryptMap, resolvePlotClickTargetId } from "@/components/crypt-map/CryptMap";
import { ChannelGraph } from "@/components/channels/ChannelGraph";
import { Roster } from "@/components/roster/Roster";
import {
  buildCryptMap,
  buildChannelGraph,
  type ChannelGraph as ChannelGraphModel,
  type CurrentEventDetail,
} from "@/lib/ui/crypt-map-model";
import { REPLAY_STAGE_MULTI_TASK_EVENTS } from "@/lib/debug/ui-fixtures";
import type { EventEnvelope } from "@/lib/events/types";
import type { RunEvent } from "@/lib/ui/run-model";
import { buildRunView } from "@/lib/ui/run-model";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../.."
);

function render(el: React.ReactElement): string {
  return renderToStaticMarkup(el);
}

function readSource(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");
}

// ---------------------------------------------------------------------------
// 1. LegionRunHeader: scaleX meters, M11 ignition, Needs-you smooth scroll
// ---------------------------------------------------------------------------

describe("LegionRunHeader: GPU scaleX meters, ignition, and scrollIntoView", () => {
  it("clamps budgetScaleX to [0, 1] and renders .crypt-meter__fill with scaleX", () => {
    assert.equal(budgetScaleX(-10), 0);
    assert.equal(budgetScaleX(45), 0.45);
    assert.equal(budgetScaleX(150), 1);
    assert.equal(budgetScaleX(Number.NaN), 0);

    const html = render(
      <LegionRunHeader
        runId="run-ux3-hdr"
        phase="legion"
        budgetPercent={45}
        pendingActionsCount={1}
        pendingActionDescription="Approval required: npm test"
      />
    );
    assert.ok(html.includes("crypt-meter__fill"));
    assert.ok(html.includes("scaleX(0.45)"));
    assert.ok(html.includes('data-needs="true"'));
    assert.ok(html.includes('data-testid="legion-header-needs-you-btn"'));
    assert.ok(html.includes("crypt-candle"));
  });

  it("ignites only when pendingActionsCount increases into positive counts", () => {
    assert.equal(shouldIgnitePendingActions(0, 0), false);
    assert.equal(shouldIgnitePendingActions(0, 1), true);
    assert.equal(shouldIgnitePendingActions(1, 2), true);
    assert.equal(shouldIgnitePendingActions(2, 2), false);
    assert.equal(shouldIgnitePendingActions(2, 1), false);
  });

  it("scrolls to #needs-you-slot with 'auto' under reduced motion and 'smooth' otherwise", () => {
    const calls: Array<{ behavior: string; block: string }> = [];
    let focused = false;
    const prevDocument = (globalThis as { document?: unknown }).document;
    (globalThis as { document?: unknown }).document = {
      getElementById: (id: string) =>
        id === "needs-you-slot"
          ? {
              scrollIntoView: (opts: { behavior: string; block: string }) => {
                calls.push(opts);
              },
              focus: () => {
                focused = true;
              },
            }
          : null,
    };

    try {
      assert.equal(scrollToNeedsYouSlot(true), true);
      assert.equal(scrollToNeedsYouSlot(false), true);
      assert.deepEqual(calls, [
        { behavior: "auto", block: "start" },
        { behavior: "smooth", block: "start" },
      ]);
      assert.equal(focused, true);
    } finally {
      (globalThis as { document?: unknown }).document = prevDocument;
    }
  });
});

// ---------------------------------------------------------------------------
// 2. LegionDashboard & LegionSkeletonCard: mountLastSeq gating & lifecycle
// ---------------------------------------------------------------------------

describe("LegionDashboard: mountLastSeq gating, Graph/Table toggle, and notices", () => {
  it("extracts skeleton.raised seqs and gates M6 strictly to seq > mountLastSeq in live mode", () => {
    const events: RunEvent[] = [
      { seq: 2, ts: 1000, kind: "skeleton.raised", skeletonId: "sk-1", data: { role: "planner" } },
      { seq: 9, ts: 2000, kind: "skeleton.raised", skeletonId: "sk-2", data: { role: "bonesetter" } },
    ];
    const map = extractSkeletonRaisedSeqMap(events);
    assert.equal(map.get("sk-1"), 2);
    assert.equal(map.get("sk-2"), 9);

    // Initial snapshot baseline at seq 5: only sk-2 (seq 9 > 5) is newly raised
    assert.equal(isSkeletonNewlyRaised("sk-1", map, 5, false), false);
    assert.equal(isSkeletonNewlyRaised("sk-2", map, 5, false), true);
    // Static replay or missing baseline never animates
    assert.equal(isSkeletonNewlyRaised("sk-2", map, 5, true), false);
    assert.equal(isSkeletonNewlyRaised("sk-2", map, null, false), false);
  });

  it("never triggers is-raising on initial static/replay LegionDashboard render and wires tab panel + Link", () => {
    const events: RunEvent[] = [
      { seq: 1, ts: 1000, kind: "run.phase", data: { phase: "legion" } },
      {
        seq: 2,
        ts: 2000,
        kind: "task.state",
        data: { taskId: "T1", state: "running", dependencies: [] },
      },
      {
        seq: 3,
        ts: 3000,
        kind: "skeleton.raised",
        skeletonId: "sk-1",
        data: { role: "soul-stitcher", taskIds: ["T1"] },
      },
      {
        seq: 4,
        ts: 4000,
        kind: "approval.requested",
        skeletonId: "sk-1",
        data: { approvalId: "ap-1", argv: ["npm", "test"] },
      },
    ];
    const html = render(<LegionDashboard runId="run-dash" initialEvents={events} />);
    assert.ok(!html.includes("is-raising"), "Initial/static render must not play M6 raise");
    assert.ok(!html.includes("crypt-skel__rim"), "Initial/static render must not render rim flash");
    assert.ok(html.includes("crypt-tab-panel"));
    assert.ok(html.includes('data-testid="task-view-graph"'));
    assert.ok(html.includes('data-testid="task-view-table"'));
    assert.ok(html.includes("crypt-enter"));
    assert.ok(readSource("components/LegionDashboard.tsx").includes('transitionTypes={["ritual-forward"]}'));
  });
});

describe("LegionSkeletonCard: motion lifecycle, collapse panels, and focus hooks", () => {
  const baseSkeleton = {
    skeletonId: "sk-life-1",
    role: "soul-stitcher",
    state: "running",
    taskIds: ["T1"],
    attempt: 1,
    currentToolCall: { tool: "sandbox_exec", toolCallId: "tc-1", startedAt: 1000 },
    toolCallsCount: 1,
    logs: ["M1 rule check in src/index.js:12"],
    elapsedSeconds: 5,
    credits: null,
    worktree: "wt-1",
    lastEvent: { seq: 3, kind: "skeleton.tool_call", ts: 1000 },
  };

  it("computes lifecycle motion classes cleanly", () => {
    assert.equal(
      resolveSkeletonMotionClasses({
        isNewlyRaised: true,
        isLaidToRest: false,
        isResting: false,
        isCompleted: false,
        isClosing: false,
      }),
      "is-raising"
    );
    assert.equal(
      resolveSkeletonMotionClasses({
        isNewlyRaised: true,
        isLaidToRest: true,
        isResting: true,
        isCompleted: false,
        isClosing: false,
      }),
      "is-resting is-rested"
    );
    assert.equal(
      resolveSkeletonMotionClasses({
        isNewlyRaised: false,
        isLaidToRest: false,
        isResting: false,
        isCompleted: true,
        isClosing: true,
      }),
      "is-complete is-closing"
    );
  });

  it("renders is-raising + rim, is-resting + is-rested, is-complete, selected highlight, and collapse aria-expanded", () => {
    const raisingHtml = render(
      <LegionSkeletonCard skeleton={baseSkeleton} isNewlyRaised isSelectedTask />
    );
    assert.ok(raisingHtml.includes("is-raising"));
    assert.ok(raisingHtml.includes("crypt-skel__rim"));
    assert.ok(raisingHtml.includes('data-selected-task="true"'));

    const restedHtml = render(
      <LegionSkeletonCard
        skeleton={{ ...baseSkeleton, state: "laid_to_rest", currentToolCall: null }}
        isResting
      />
    );
    assert.ok(restedHtml.includes("is-resting"));
    assert.ok(restedHtml.includes("is-rested"));

    const completeHtml = render(
      <LegionSkeletonCard
        skeleton={{ ...baseSkeleton, state: "completed", currentToolCall: null }}
      />
    );
    assert.ok(completeHtml.includes("is-complete"));

    // Log collapse is visible by default; composer & interrupt start collapsed with inert
    assert.ok(raisingHtml.includes('data-testid="skeleton-log-toggle-sk-life-1"'));
    assert.ok(raisingHtml.includes('aria-expanded="true"'));
    assert.ok(raisingHtml.includes('data-open="true"'));
    assert.ok(raisingHtml.includes('aria-expanded="false"'));
    assert.ok(raisingHtml.includes('data-open="false"'));
    assert.ok(raisingHtml.includes("crypt-collapse"));
    assert.ok(raisingHtml.includes('id="skeleton-composer-input-sk-life-1"'));

    // Ensure outer .crypt-collapse and .crypt-collapse__inner carry zero padding/margin/border classes
    const skelSrc = readSource("components/LegionSkeletonCard.tsx");
    assert.ok(!/className="[^"]*crypt-collapse\s+(?:p-|pt-|pb-|mt-|mb-|border)/.test(skelSrc));
    assert.ok(!/className="[^"]*crypt-collapse__inner\s+(?:p-|pt-|pb-|mt-|mb-|border)/.test(skelSrc));
    assert.ok(skelSrc.includes("cancelAnimationFrame"));
  });
});

// ---------------------------------------------------------------------------
// 3. LayToRestModal, ApprovalCard, AskCard, RunControls, NecromancerChannel
// ---------------------------------------------------------------------------

describe("LayToRestModal, ApprovalCard, AskCard, RunControls & Channel", () => {
  it("renders LayToRestModal with .crypt-modal-scrim, .crypt-modal-panel, and backdrop/focus helpers", () => {
    const html = render(
      <LayToRestModal
        skeletonId="sk-1"
        role="soul-stitcher"
        onKeep={() => {}}
        onDiscard={() => {}}
        onCancel={() => {}}
      />
    );
    assert.ok(html.includes("crypt-modal-scrim"));
    assert.ok(html.includes("crypt-modal-panel"));
    assert.ok(html.includes('role="dialog"'));
    assert.ok(html.includes('aria-modal="true"'));

    const target = {} as EventTarget;
    assert.equal(layToRestBackdropCloses(target, target), true);
    assert.equal(layToRestBackdropCloses(target, {} as EventTarget), false);

    let focused = false;
    const btn = {
      hasAttribute: () => false,
      getAttribute: () => null,
      focus: () => {
        focused = true;
      },
    } as unknown as HTMLElement;
    const container = {
      querySelectorAll: () => [btn],
    } as unknown as HTMLElement;
    assert.equal(getFocusableElements(container).length, 1);
    focusFirstElement(container);
    assert.equal(focused, true);
  });

  it("renders GPU remaining-time bar outside aria-live on LegionApprovalCard and conditionally on LegionAskCard", () => {
    assert.equal(computeRemainingRatio(30_000, 60_000), 0.5);
    assert.equal(computeRemainingRatio(-100, 60_000), 0);
    assert.equal(computeRemainingRatio(null), null);
    assert.equal(computeAskRemainingRatio(15_000, 60_000), 0.25);

    const now = 1_700_000_000_000;
    const apprHtml = render(
      <LegionApprovalCard
        approval={{
          approvalId: "ap-bar",
          command: "npm test",
          expiresAt: now + 10_000,
          status: "pending",
        }}
        referenceTimeMs={now}
        submitting
      />
    );
    assert.ok(apprHtml.includes('data-testid="approval-remaining-bar"'));
    assert.ok(apprHtml.includes("crypt-meter__fill"));
    assert.ok(apprHtml.includes("scaleX("));
    assert.ok(apprHtml.includes('data-ui-state="submitting"'));
    assert.ok(apprHtml.includes("crypt-enter"));
    // Req 46.8: ticking countdown warning & bar must NEVER sit inside role="alert" or aria-live;
    // discrete threshold messages live separately in approval-expiry-live without ticking seconds.
    assert.ok(!/data-testid="approval-expiry-warning"[^>]*role="alert"/.test(apprHtml));
    assert.ok(!/data-testid="approval-expiry-warning"[^>]*aria-live/.test(apprHtml));
    assert.ok(!/data-testid="approval-remaining-bar"[^>]*aria-live/.test(apprHtml));
    assert.ok(apprHtml.includes('data-testid="approval-expiry-live"'));
    assert.ok(
      apprHtml.includes("Approval expires in 15 seconds or less. Answer before the deadline.")
    );
    assert.ok(!/data-testid="approval-expiry-live"[^>]*>[^<]*10 seconds/.test(apprHtml));

    const askWithoutDeadlineHtml = render(
      <LegionAskCard ask={{ askId: "ask-1", question: "Proceed?" }} />
    );
    assert.ok(!askWithoutDeadlineHtml.includes('data-testid="ask-remaining-bar"'));

    const askWithDeadlineHtml = render(
      <LegionAskCard
        ask={{ askId: "ask-2", question: "Proceed?", expiresAt: now + 10_000 }}
        referenceTimeMs={now}
      />
    );
    assert.ok(askWithDeadlineHtml.includes('data-testid="ask-remaining-bar"'));
    assert.ok(askWithDeadlineHtml.includes('data-testid="ask-expiry-warning"'));
    assert.ok(!/data-testid="ask-expiry-warning"[^>]*role="alert"/.test(askWithDeadlineHtml));
    assert.ok(!/data-testid="ask-expiry-warning"[^>]*aria-live/.test(askWithDeadlineHtml));
    assert.ok(askWithDeadlineHtml.includes('data-testid="ask-expiry-live"'));
    assert.ok(!/data-testid="ask-expiry-live"[^>]*>[^<]*10 seconds/.test(askWithDeadlineHtml));
  });

  it("exposes RunControls pending labels and NecromancerChannel baselineSeq gating", () => {
    assert.equal(pendingControlActionLabel("pause"), "Pausing...");
    assert.equal(pendingControlActionLabel("kill"), "Killing...");
    assert.equal(pendingControlActionLabel(null), null);

    const controlsHtml = render(
      <LegionRunControls runId="run-ctrl" isPaused={false} phase="legion" />
    );
    assert.ok(controlsHtml.includes('data-ui-element="legion-controls"'));

    assert.equal(isNewlyAppendedChannelEntry(5, 3), true);
    assert.equal(isNewlyAppendedChannelEntry(3, 3), false);
    assert.equal(isNewlyAppendedChannelEntry(5, null), false);

    const channelHtml = render(
      <LegionNecromancerChannel
        baselineSeq={5}
        entries={[
          { id: "c1", seq: 4, ts: 1000, kind: "ask.raised", type: "ask", text: "Old" },
          { id: "c2", seq: 8, ts: 2000, kind: "necromancer.decision", type: "decision", text: "New" },
        ]}
      />
    );
    assert.ok(channelHtml.includes('data-new-entry="true"'));
    assert.ok(channelHtml.includes("crypt-enter"));
  });
});

// ---------------------------------------------------------------------------
// 4. TaskGraph & TaskTable
// ---------------------------------------------------------------------------

describe("TaskGraph & TaskTable: dependency highlight and keyboard activation", () => {
  const tasks: TaskNode[] = [
    { taskId: "T1", state: "merged", attempt: 1, verdict: "approve", dependencies: [] },
    { taskId: "T2", state: "running", attempt: 1, verdict: null, dependencies: ["T1"] },
    { taskId: "T3", state: "pending", dependencies: ["T2"] },
    { taskId: "T4", state: "pending", dependencies: [] },
  ];

  it("computes direct upstream and downstream relations accurately", () => {
    const rel = computeTaskRelations(tasks, "T2");
    assert.equal(rel.activeId, "T2");
    assert.equal(rel.upstreamIds.has("T1"), true);
    assert.equal(rel.downstreamIds.has("T3"), true);
    assert.equal(rel.connectedIds.has("T4"), false);
  });

  it("renders TaskGraph relation and edge highlight/dim attributes cleanly", () => {
    const html = render(<TaskGraph tasks={tasks} selectedTaskId="T2" />);
    assert.ok(html.includes('data-testid="task-graph-node-T2"'));
    assert.ok(html.includes('data-relation="active"'));
    assert.ok(html.includes('data-relation="upstream"'));
    assert.ok(html.includes('data-relation="downstream"'));
    assert.ok(html.includes('data-relation="unrelated"'));
    assert.ok(html.includes('data-edge-state="highlighted"'));
    assert.ok(html.includes('data-edge-direction="upstream"'));
    assert.ok(html.includes('data-edge-direction="downstream"'));
    assert.ok(html.includes("crypt-card-interactive"));
  });

  it("gives each TaskTable row exactly one Tab stop (the native button) with zero duplicate row tabindex", () => {
    assert.equal(isTaskRowActivationKey("Enter"), true);
    assert.equal(isTaskRowActivationKey(" "), true);
    assert.equal(isTaskRowActivationKey("Spacebar"), true);
    assert.equal(isTaskRowActivationKey("Escape"), false);

    const html = render(<TaskTable tasks={tasks} selectedTaskId="T2" />);
    assert.ok(html.includes('data-testid="task-table-row-T2"'));
    assert.ok(html.includes('aria-selected="true"'));

    // Each row is a single Tab stop: the native button in cell 1. The <tr> itself
    // carries no tabIndex and no keydown handler (it keeps its mouse onClick).
    const rowMatch = html.match(/<tr[^>]*data-testid="task-table-row-T2"[^>]*>/);
    assert.ok(rowMatch, "row renders");
    assert.ok(
      !/\btabindex=|\btabIndex=/.test(rowMatch![0]),
      "task table row must not carry tabIndex"
    );
    assert.equal(
      (html.match(/tabindex="0"/g) ?? []).length,
      0,
      "no duplicate row tab stops anywhere in the table"
    );
    assert.ok(
      /<button[^>]*data-testid="task-table-select-T2"/.test(html),
      "the native select button in cell 1 is the row's Tab stop"
    );
    assert.equal(
      (html.match(/data-testid="task-table-select-T2"/g) ?? []).length,
      1
    );
  });
});

// ---------------------------------------------------------------------------
// 5. ReplayPlayer, ReplayStage, CryptMap, ChannelGraph, Roster, Timeline, EventPanel
// ---------------------------------------------------------------------------

describe("ReplayPlayer: interactive event seeking, seq order, and Req 46.17 scroll behavior", () => {
  const sampleEvents: EventEnvelope[] = [
    { runId: "r1", seq: 1, ts: 1000, kind: "run.phase", actor: "necromancer", data: { phase: "legion", refs: [] } },
    { runId: "r1", seq: 3, ts: 2000, kind: "skeleton.raised", actor: "necromancer", data: { role: "bonesetter", refs: [] } },
    { runId: "r1", seq: 4, ts: 3000, kind: "run.done", actor: "necromancer", data: { outcome: "resurrected", refs: [] } },
  ];

  it("resolves seek playbackIndex accurately across gaps and honors reduced-motion scrollIntoView", () => {
    const timeline = buildReplayTimeline(sampleEvents, 1);
    // Timeline has: event(1), gap(2..2), event(3), event(4) -> 1-based playbackIndex: 1, 3, 4
    assert.equal(resolveEventSeekPlaybackIndex(timeline, 1), 1);
    assert.equal(resolveEventSeekPlaybackIndex(timeline, 3), 3);
    assert.equal(resolveEventSeekPlaybackIndex(timeline, 4), 4);
    assert.equal(resolveEventSeekPlaybackIndex(timeline, 99), null);

    assert.equal(resolveScrollBehavior(true), "auto");
    assert.equal(resolveScrollBehavior(false), "smooth");
  });

  it("renders event jump buttons in ascending seq order with GPU scrubber and transition Link", () => {
    const html = render(<ReplayPlayer runId="r1" initialEvents={sampleEvents} />);
    const logIdx = html.indexOf("Event log");
    const pos1 = html.indexOf('data-testid="replay-event-1"', logIdx);
    const pos3 = html.indexOf('data-testid="replay-event-3"', logIdx);
    const pos4 = html.indexOf('data-testid="replay-event-4"', logIdx);
    assert.ok(pos1 > -1 && pos1 < pos3 && pos3 < pos4);
    assert.ok(html.includes('data-testid="event-jump-1"'));
    assert.ok(html.includes('data-testid="event-jump-4"'));
    assert.ok(html.includes('aria-current="step"'));
    // WCAG 2.5.3 label-content-name-mismatch: aria-label must start with exact visible button text
    assert.ok(html.includes('aria-label="Jump here — event 1"'));
    assert.ok(html.includes('aria-label="At cursor — event 4"'));
    assert.ok(html.includes("crypt-meter__fill"));
    assert.ok(readSource("components/ReplayPlayer.tsx").includes('transitionTypes={["ritual-forward"]}'));
    assert.ok(html.includes("peer-focus-visible:outline-2"));
    assert.ok(html.includes("crypt-btn-ghost"));
  });
});

describe("ReplayPlayer: sticky bottom transport bar and bounded Event log (WP-UXD-F)", () => {
  const sampleEvents: EventEnvelope[] = [
    { runId: "r1", seq: 1, ts: 1000, kind: "run.phase", actor: "necromancer", data: { phase: "legion", refs: [] } },
    { runId: "r1", seq: 3, ts: 2000, kind: "skeleton.raised", actor: "necromancer", data: { role: "bonesetter", refs: [] } },
    { runId: "r1", seq: 4, ts: 3000, kind: "run.done", actor: "necromancer", data: { outcome: "resurrected", refs: [] } },
  ];

  it("renders the sticky bottom transport bar and bounded, scrollable Event log on the shared max-w-7xl grid", () => {
    const html = render(<ReplayPlayer runId="r1" initialEvents={sampleEvents} />);

    const barIdx = html.indexOf('data-testid="replay-transport-bar"');
    const scrubIdx = html.indexOf("Timeline Scrubber");
    const logIdx = html.indexOf("Event log");
    assert.ok(barIdx > -1, "the sticky transport bar renders");
    assert.ok(scrubIdx > -1, "the Timeline Scrubber renders");
    assert.ok(logIdx > -1, "the Event log renders");
    assert.ok(barIdx < scrubIdx, "the scrubber sits inside the sticky transport bar");

    assert.ok(html.includes("mx-auto w-full max-w-7xl px-4 sm:px-6 lg:px-8"));
    assert.ok(!html.includes("max-w-[1600px]"));
    assert.ok(!html.includes("max-w-6xl"));
    assert.ok(html.includes("sticky bottom-0"));

    assert.ok(html.includes('data-testid="replay-event-count"'));
    assert.ok(html.includes('data-testid="replay-event-log"'));
    assert.ok(html.includes('data-testid="replay-log-fade"'));
    assert.ok(html.includes("overflow-y-auto space-y-2.5 pt-2.5 pb-8 pr-1"));
    assert.ok(
      html.includes(
        "flex flex-wrap items-center justify-between gap-2 pb-2.5 border-b border-[var(--border-hairline)] shrink-0"
      )
    );

    // Pacing stays reachable in the transport bar.
    assert.ok(html.includes('data-testid="replay-pacing-even"'));
    assert.ok(html.includes('data-testid="replay-pacing-real"'));
  });

  it("hides the duplicate Timeline inside ReplayStage so only the sticky transport bar remains", () => {
    const html = render(<ReplayPlayer runId="r1" initialEvents={sampleEvents} />);
    assert.ok(!html.includes('data-testid="replay-timeline"'));
    assert.equal((html.match(/aria-label="Replay timeline scrubber"/g) ?? []).length, 1);
  });

  it("keeps replay-ended-state before Event log", () => {
    const html = render(<ReplayPlayer runId="r1" initialEvents={sampleEvents} />);
    const endedIdx = html.indexOf('data-testid="replay-ended-state"');
    const logIdx = html.indexOf("Event log");
    assert.ok(endedIdx > -1 && logIdx > -1);
    assert.ok(endedIdx < logIdx, "replay-ended-state appears above Event log");
  });

  it("wires hideTimeline/hideEventPanel and keeps the bounded event log with bottom clearance (source contract)", () => {
    const src = readSource("components/ReplayPlayer.tsx");
    assert.ok(src.includes("hideTimeline"));
    assert.ok(src.includes("hideEventPanel"));
    assert.ok(src.includes("overflow-y-auto space-y-2.5 pt-2.5 pb-8 pr-1"));
    assert.ok(src.includes("sticky bottom-0"));
  });
});

describe("LegionDashboard live wiring (WP-UI-POLISH-B)", () => {
  it("hides the inline Timeline only when live and lifts the workspace into afterPanesSlot (source contract)", () => {
    const src = readSource("components/LegionDashboard.tsx");
    assert.ok(src.includes("hideTimeline={!isReplayOrStatic}"));
    assert.ok(src.includes("afterPanesSlot={interactiveWorkspace}"));
    assert.ok(src.includes("timelineToggle="));
    assert.ok(src.includes("timelineSlot="));
  });

  it("renders the header timeline toggle collapsed by default when a timeline is supplied", () => {
    const html = render(
      <LegionRunHeader
        runId="run-live-hdr"
        phase="legion"
        timelineToggle={{ open: false, onToggle: () => {} }}
        timelineSlot={<span data-testid="timeline-slot-body">TIMELINE-BODY</span>}
      />
    );
    assert.ok(
      /data-testid="legion-header-timeline-toggle"[^>]*aria-expanded="false"/.test(html)
    );
    assert.ok(!html.includes("timeline-slot-body"), "the collapsed slot body stays hidden");
  });

  it("drives live stage playback with nextDelayMs and never remounts the workspace when the run concludes (source contract)", () => {
    const src = readSource("components/LegionDashboard.tsx");
    assert.ok(
      src.includes("nextDelayMs"),
      "the live stage playback timer uses the shared replay clock"
    );
    assert.ok(
      src.includes("setStageCursor((prev) => Math.min(latestLen, prev + 1))"),
      "the live play timer advances the stage cursor from the live stream ref"
    );
    assert.ok(
      !src.includes('key={isDone ? "done" : "live"}'),
      "concluding a live run must not remount the workspace through a stage key"
    );
  });

  it("keeps ReplayStage fully controlled across live and done and reads the live stream through a ref (source contract)", () => {
    const src = readSource("components/LegionDashboard.tsx");

    // The stage is always controlled: it is never handed `undefined` on isDone,
    // so finishing a run never jumps back to a stale internal cursor.
    assert.ok(src.includes("isFollowingLive={!isReplayOrStatic ? isFollowingLive : false}"));
    assert.ok(
      src.includes(
        "onIsFollowingLiveChange={!isReplayOrStatic ? setIsFollowingLive : undefined}"
      ),
      "Timeline actions notify the parent while the stage is live"
    );
    assert.ok(src.includes("cursor={effectiveStageCursor}"), "cursor is always controlled");
    assert.ok(src.includes("onCursorChange={handleStageCursorChange}"));
    assert.ok(src.includes("playing={stagePlaying}"));
    assert.ok(src.includes("pacing={stagePacing}"));
    assert.ok(src.includes("speed={stageSpeed}"));
    assert.ok(
      !src.includes("cursor={!isReplayOrStatic ? effectiveStageCursor : undefined}"),
      "the stage must stay controlled when the run concludes"
    );

    // The playback effect reads the current stream through a ref so an arriving
    // SSE event never resets an in-flight playback step, keeping streamEvents out
    // of the effect's dependency array.
    assert.ok(src.includes("const streamEventsRef = useRef(streamEvents);"));
    assert.ok(src.includes("streamEventsRef.current = streamEvents;"));
    assert.ok(
      src.includes("const eventsNow = streamEventsRef.current;"),
      "the playback timer reads the current stream through the ref"
    );
    assert.ok(
      src.includes("}, [stagePlaying, effectiveStageCursor, stagePacing, stageSpeed]);"),
      "streamEvents is not in the playback effect's dependency array"
    );
  });
});

describe("ReplayStage, CryptMap, ChannelGraph & Roster: click-to-pin & Escape clear", () => {
  it("resolves hover-over-pin focus precedence and togglePinnedSkeletonId", () => {
    assert.equal(resolveFocusedSkeletonId("skel-A", "skel-B"), "skel-A");
    assert.equal(resolveFocusedSkeletonId(null, "skel-B"), "skel-B");
    assert.equal(resolveFocusedSkeletonId(null, null), null);

    assert.equal(togglePinnedSkeletonId(null, "skel-A"), "skel-A");
    assert.equal(togglePinnedSkeletonId("skel-A", "skel-A"), null);
    assert.equal(togglePinnedSkeletonId("skel-A", "skel-B"), "skel-B");
    assert.equal(togglePinnedSkeletonId("skel-A", null), "skel-A");
  });

  it("resolves plot click targets and renders pinned state across ReplayStage, CryptMap, ChannelGraph & Roster", () => {
    const plotTarget = resolvePlotClickTargetId(
      {
        residents: [
          { id: "sk-old", skeletonId: "sk-old", sessionId: null, modelId: null, taskId: "T1", lastEventSeq: 1, lastSummary: null, role: "bonesetter", mascotState: "idle", retired: true },
          { id: "sk-act", skeletonId: "sk-act", sessionId: null, modelId: null, taskId: "T1", lastEventSeq: 2, lastSummary: null, role: "bonesetter", mascotState: "working", retired: false },
        ],
      },
      null
    );
    assert.equal(plotTarget, "sk-act");
    assert.equal(
      resolvePlotClickTargetId(
        {
          residents: [
            { id: "sk-old", skeletonId: "sk-old", sessionId: null, modelId: null, taskId: "T1", lastEventSeq: 1, lastSummary: null, role: "bonesetter", mascotState: "idle", retired: true },
          ],
        },
        "sk-old"
      ),
      "sk-old"
    );

    const html = render(
      <ReplayStage
        events={REPLAY_STAGE_MULTI_TASK_EVENTS}
        defaultPinnedSkeletonId="skel-T1-01"
        autoplayIntro={false}
      />
    );
    assert.ok(html.includes('data-pinned-skeleton="skel-T1-01"'));
    assert.ok(html.includes('data-testid="replay-stage-pin-indicator"'));
    assert.ok(html.includes("Pinned: skel-T1-01"));
    assert.ok(html.includes('data-testid="replay-stage-clear-pin"'));
    assert.ok(html.includes('data-pinned="true"'));
    assert.ok(html.includes('data-highlighted="true"'));
    assert.ok(html.includes('data-testid="roster-pinned-badge-skel-T1-01"'));

    // WCAG AA contrast check: ChannelGraph dimmed nodes keep opacity="1" and Roster rows do not apply opacity-70
    const map = buildCryptMap(
      REPLAY_STAGE_MULTI_TASK_EVENTS,
      REPLAY_STAGE_MULTI_TASK_EVENTS.length
    );
    const graph = buildChannelGraph(
      REPLAY_STAGE_MULTI_TASK_EVENTS,
      REPLAY_STAGE_MULTI_TASK_EVENTS.length
    );
    const channelHtml = render(
      <ChannelGraph graph={graph} pinnedSkeletonId="skel-T1-01" />
    );
    assert.ok(channelHtml.includes('data-node-id="skel-T1-01"'));
    assert.ok(channelHtml.includes('fill="#d9d2c5"'));

    const rosterHtml = render(
      <Roster roster={map.roster} pinnedSkeletonId="skel-T1-01" />
    );
    assert.ok(!rosterHtml.includes("opacity-70 rounded") && !/data-testid="roster-row-[^"]+"[^>]*opacity-70/.test(rosterHtml));

    // CryptMap shows "Needs you" when waiting/owner edges exist, omits it when
    // waitingCount === 0 and no owner edges exist, and exposes Altar pin button.
    const cryptWaitingHtml = render(<CryptMap map={map} />);
    assert.ok(cryptWaitingHtml.includes('data-testid="crypt-needs-you-marker"'));
    assert.ok(cryptWaitingHtml.includes('data-testid="crypt-altar-pin-btn"'));
    assert.ok(cryptWaitingHtml.includes('aria-label="Pin Altar (Necromancer)"'));
    assert.ok(!/data-testid="crypt-altar-slot"[^>]*role="button"/.test(cryptWaitingHtml));
    assert.ok(channelHtml.includes("crypt-btn-ghost"));

    const mapWithoutOwner = {
      ...map,
      edges: map.edges.filter((e) => e.from !== "owner" && e.to !== "owner"),
    };
    const cryptIdleHtml = render(<CryptMap map={mapWithoutOwner} />);
    assert.ok(
      !cryptIdleHtml.includes('data-testid="crypt-needs-you-marker"'),
      "CryptMap omits Needs you pill when waitingCount is 0 and no owner edges exist"
    );

    const cryptPinnedHtml = render(<CryptMap map={map} pinnedSkeletonId="necromancer" />);
    assert.ok(cryptPinnedHtml.includes('aria-label="Unpin Altar (Necromancer)"'));
  });

  it("renders EventPanel .crypt-enter (omitted under reducedMotion) and Timeline GPU meter", () => {
    assert.equal(computeTimelineProgressRatio(0, 10), 0);
    assert.equal(computeTimelineProgressRatio(5, 10), 0.5);
    assert.equal(computeTimelineProgressRatio(20, 10), 1);

    const map = buildCryptMap(REPLAY_STAGE_MULTI_TASK_EVENTS, 5);
    const eventEnterHtml = render(<EventPanel current={map.current} reducedMotion={false} />);
    const eventReducedHtml = render(<EventPanel current={map.current} reducedMotion={true} />);
    assert.ok(eventEnterHtml.includes("crypt-enter"));
    assert.ok(!eventReducedHtml.includes("crypt-enter"));

    const timelineHtml = render(
      <Timeline
        events={REPLAY_STAGE_MULTI_TASK_EVENTS}
        cursor={5}
        onCursorChange={() => {}}
        playing={false}
        onTogglePlay={() => {}}
        pacing="even"
        onPacingChange={() => {}}
        speed={1}
        onSpeedChange={() => {}}
        live={true}
      />
    );
    assert.ok(timelineHtml.includes("crypt-meter__fill"));
    assert.ok(timelineHtml.includes("scaleX("));
    assert.ok(timelineHtml.includes('aria-label="Live — jump to live tail"'));
  });

  it("keeps WCAG 2.5.3 aria-label aligned when ChannelGraph node labels truncate (>22 chars)", () => {
    const longGraph: ChannelGraphModel = {
      nodes: [
        {
          id: "necromancer",
          role: "necromancer",
          taskId: null,
          label: "Necromancer",
          retired: false,
          interacted: true,
        },
        {
          id: "skel-long-task",
          role: "soul-stitcher",
          taskId: "task-01",
          label: "soul-stitcher",
          retired: false,
          interacted: false,
        },
        {
          id: "skel-unengaged-very-long-id-01",
          role: null,
          taskId: null,
          label: "skel-unengaged-very-long-id-01",
          retired: true,
          interacted: false,
        },
      ],
      edges: [],
      current: null,
    };
    const html = render(
      <ChannelGraph graph={longGraph} pinnedSkeletonId="skel-long-task" />
    );
    assert.ok(
      html.includes(
        'aria-label="soul-stitcher (task-0… — soul-stitcher (task-01) (no edges yet) (pinned)"'
      )
    );
    assert.ok(
      html.includes(
        'aria-label="skel-unengaged-very-l… — skel-unengaged-very-long-id-01 (retired) (no edges yet)"'
      )
    );

    // Mirror axe-core curateTokens (strip balanced parentheticals, split word tokens)
    const stripBalancedParens = (s: string) => {
      let prev = s;
      let cur = s.replace(/\([^()]*\)/g, "");
      while (cur !== prev) {
        prev = cur;
        cur = cur.replace(/\([^()]*\)/g, "");
      }
      return cur
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, " ")
        .trim()
        .split(/\s+/)
        .filter(Boolean);
    };
    const nodeRe =
      /data-testid="(channel-node-[^"]+)"[\s\S]*?aria-label="([^"]+)"[\s\S]*?<text[^>]*>([^<]+)<\/text>/g;
    let m: RegExpExecArray | null;
    let count = 0;
    while ((m = nodeRe.exec(html)) !== null) {
      count += 1;
      const acc = m[2];
      const vis = m[3];
      assert.ok(
        acc.toLowerCase().includes(vis.toLowerCase()),
        `${m[1]} visible label ${JSON.stringify(vis)} must be contained in ${JSON.stringify(acc)}`
      );
      const visTokens = stripBalancedParens(vis);
      const accTokens = stripBalancedParens(acc);
      const matched = visTokens.every(
        (tok, idx) => accTokens[idx] === tok
      );
      assert.ok(
        matched,
        `${m[1]} axe-curated tokens ${JSON.stringify(visTokens)} must lead ${JSON.stringify(accTokens)}`
      );
    }
    assert.ok(count >= 3);
  });
});

// ---------------------------------------------------------------------------
// 5b. PR #74 review fixes: expiry, header badge, map pin, channel dimming, replay
// ---------------------------------------------------------------------------

describe("PR #74 review fixes", () => {
  it("stores ask.raised expiresAt and drives the remaining-time bar from it", () => {
    const view = buildRunView([
      {
        seq: 1,
        ts: 1_000,
        kind: "ask.raised",
        data: { askId: "ask-x", question: "Proceed?", expiresAt: 1_700_000_010_000 },
      },
    ]);
    assert.equal(view.asks[0].expiresAt, 1_700_000_010_000);

    const html = render(
      <LegionAskCard
        ask={view.asks[0]}
        expiresAt={view.asks[0].expiresAt}
        referenceTimeMs={1_700_000_000_000}
      />
    );
    assert.ok(html.includes('data-testid="ask-remaining-bar"'));
    assert.ok(html.includes('data-testid="ask-expiry-live"'));

    // The window baseline is render-derived state, never a ref mutated in render.
    const askSrc = readSource("components/LegionAskCard.tsx");
    assert.ok(!askSrc.includes("windowMsRef"));
    assert.ok(askSrc.includes("setWindowState"));
  });

  it("derives the approval colour window without a render-time ref mutation and uses the <=15s wording", () => {
    const apprSrc = readSource("components/LegionApprovalCard.tsx");
    assert.ok(!apprSrc.includes("windowMsRef"));
    assert.ok(apprSrc.includes("setWindowState"));
    assert.ok(apprSrc.includes("15 seconds or less"));
    assert.ok(!apprSrc.includes("under 15 seconds"));
  });

  it("renders a non-interactive Needs-you status badge for follow-only headers, never a dead button", () => {
    const followHtml = render(
      <LegionRunHeader
        runId="run-follow"
        phase="pact_review"
        followRun
        pendingActionsCount={2}
        pendingActionDescription="Approval required: npm test"
      />
    );
    assert.ok(followHtml.includes('data-testid="legion-header-needs-you-status"'));
    assert.ok(followHtml.includes('role="status"'));
    assert.ok(!followHtml.includes('data-testid="legion-header-needs-you-btn"'));

    const dashHtml = render(
      <LegionRunHeader
        runId="run-dash"
        phase="legion"
        pendingActionsCount={1}
        pendingActionDescription="Approval required: npm test"
      />
    );
    assert.ok(dashHtml.includes('data-testid="legion-header-needs-you-btn"'));
    assert.ok(!dashHtml.includes('data-testid="legion-header-needs-you-status"'));
  });

  it("keeps a state-invariant aria-label on residents and expresses pin state only via aria-pressed", () => {
    const map = buildCryptMap(
      REPLAY_STAGE_MULTI_TASK_EVENTS,
      REPLAY_STAGE_MULTI_TASK_EVENTS.length
    );
    const html = render(<CryptMap map={map} pinnedSkeletonId="skel-T1-01" />);
    const pinnedResident =
      /data-testid="crypt-resident-skel-T1-01"[^>]*aria-pressed="true"[^>]*aria-label="([^"]*)"/.exec(
        html
      );
    assert.ok(pinnedResident, "pinned resident exposes aria-pressed");
    assert.equal(
      pinnedResident![1],
      "bonesetter (skel-T1-01) · retired",
      "the accessible name is the tooltip, never a Pin/Unpin toggle label"
    );
    assert.ok(
      !/data-testid="crypt-resident-[^"]*"[^>]*aria-label="(?:Pin|Unpin) /.test(html),
      "no resident advertises a Pin/Unpin prefix"
    );
    assert.ok(!/data-testid="crypt-plot-slot-[^"]*"[^>]*role="button"/.test(html));
    assert.ok(!/data-testid="crypt-plot-slot-[^"]*"[^>]*tabindex=/i.test(html));

    // The same resident, now unpinned: aria-pressed flips but the label must not.
    const unpinned = render(<CryptMap map={map} />);
    const unpinnedResident =
      /data-testid="crypt-resident-skel-T1-01"[^>]*aria-pressed="false"[^>]*aria-label="([^"]*)"/.exec(
        unpinned
      );
    assert.ok(unpinnedResident, "unpinned resident exposes aria-pressed");
    assert.equal(
      unpinnedResident![1],
      pinnedResident![1],
      "aria-label stays state-invariant across pin/unpin"
    );
    assert.ok(!/data-testid="crypt-resident-[^"]*"[^>]*aria-label="(?:Pin|Unpin) /.test(unpinned));
    assert.ok(readSource("components/crypt-map/CryptMap.tsx").includes("if (e.repeat) return;"));
  });

  it("keeps a caller className on a repeat GlossedTerm without adding a second gloss <abbr>", () => {
    const html = render(
      <GlossProvider>
        <GlossedTerm term="Grimoire" />
        <GlossedTerm term="Grimoire" className="font-bold" />
      </GlossProvider>
    );
    assert.equal(
      (html.match(/<abbr/g) ?? []).length,
      1,
      "only the first appearance renders the gloss abbr"
    );
    assert.match(
      html,
      /<span class="[^"]*font-bold[^"]*">Grimoire<\/span>/,
      "the repeat occurrence keeps the caller className"
    );
  });

  it("does not dim every ChannelGraph edge when the pinned node is hidden by Hide retired", () => {
    const graph: ChannelGraphModel = {
      nodes: [
        { id: "necromancer", role: "necromancer", taskId: null, label: "Necromancer", retired: false, interacted: true },
        { id: "owner", role: "owner", taskId: null, label: "You", retired: false, interacted: true },
        { id: "sk-new", role: "bonesetter", taskId: "T1", label: "bonesetter", retired: false, interacted: true },
        { id: "sk-old", role: "bonesetter", taskId: "T2", label: "bonesetter", retired: true, interacted: true },
      ],
      edges: [
        { from: "necromancer", to: "sk-new", kind: "dispatch", count: 1, firstSeq: 1, lastSeq: 1 },
        { from: "sk-new", to: "owner", kind: "message", count: 1, firstSeq: 2, lastSeq: 2 },
        { from: "necromancer", to: "owner", kind: "message", count: 1, firstSeq: 3, lastSeq: 3 },
      ],
      current: null,
    };

    // Pin a retired node that Hide retired removes: nothing may dim to black.
    const hiddenHtml = render(
      <ChannelGraph graph={graph} hideRetired={true} pinnedSkeletonId="sk-old" />
    );
    assert.ok((hiddenHtml.match(/data-focused="true"/g) ?? []).length >= 1);
    assert.equal((hiddenHtml.match(/data-focused="false"/g) ?? []).length, 0);

    // Pinning a visible node still dims the edges that do not touch it.
    const visibleHtml = render(
      <ChannelGraph graph={graph} hideRetired={true} pinnedSkeletonId="sk-new" />
    );
    assert.ok((visibleHtml.match(/data-focused="false"/g) ?? []).length >= 1);
  });

  it("ignores a stale TaskGraph hover, drops the duplicate ReplayStage Escape root handler, and confines ReplayPlayer auto-scroll", () => {
    assert.ok(
      readSource("components/TaskGraph.tsx").includes(
        "tasks.some((t) => t.taskId === hoveredTaskId)"
      )
    );

    const stageSrc = readSource("components/replay/ReplayStage.tsx");
    assert.ok(!/onKeyDown=\{\(e\) => \{[\s\S]{0,120}?Escape/.test(stageSrc));
    assert.ok(stageSrc.includes("stageRef.current?.focus()"));

    const stageHtml = render(<ReplayStage events={REPLAY_STAGE_MULTI_TASK_EVENTS} />);
    assert.ok(
      /data-testid="replay-stage"[^>]*tabindex="-1"/.test(stageHtml) ||
        /tabindex="-1"[^>]*data-testid="replay-stage"/.test(stageHtml)
    );

    const playerSrc = readSource("components/ReplayPlayer.tsx");
    assert.ok(playerSrc.includes("scrollRowIntoLogContainer"));
    assert.ok(playerSrc.includes("eventLogRef"));
    assert.ok(!playerSrc.includes(".scrollIntoView("));
  });

  it("labels collapsed log announcements as paused and wires Escape + focus fallback (source contract)", () => {
    const skelSrc = readSource("components/LegionSkeletonCard.tsx");
    assert.ok(skelSrc.includes("Log announcements: Paused (collapsed)"));
    assert.ok(skelSrc.includes("reclaimFocusFromInterrupt"));
    assert.ok(skelSrc.includes("titleId = `skeleton-card-title-"));
    assert.ok(skelSrc.includes('data-testid={`skeleton-composer-${skeleton.skeletonId}`}'));

    const modalSrc = readSource("components/LayToRestModal.tsx");
    assert.ok(modalSrc.includes("pendingActionRef"));
    assert.ok(modalSrc.includes("if (pending) pending();"));
  });
});


// ---------------------------------------------------------------------------
// 6. Static Redline Audit across all 17 owned UI files
// ---------------------------------------------------------------------------

describe("UX3 owned components: static privacy, typography, and motion redlines", () => {
  const OWNED_COMPONENT_FILES = [
    "components/LegionRunHeader.tsx",
    "components/LegionDashboard.tsx",
    "components/LegionSkeletonCard.tsx",
    "components/LegionApprovalCard.tsx",
    "components/LegionAskCard.tsx",
    "components/LegionRunControls.tsx",
    "components/LegionNecromancerChannel.tsx",
    "components/LayToRestModal.tsx",
    "components/TaskGraph.tsx",
    "components/TaskTable.tsx",
    "components/ReplayPlayer.tsx",
    "components/replay/ReplayStage.tsx",
    "components/replay/Timeline.tsx",
    "components/replay/EventPanel.tsx",
    "components/roster/Roster.tsx",
    "components/crypt-map/CryptMap.tsx",
    "components/channels/ChannelGraph.tsx",
  ];

  it("contains zero purple text, zero stale reveal classes, and zero <12px font sizes", () => {
    const purpleText = /\btext-(?:violet|purple)-\d+|text-\[var\(--(?:spectral-violet|kiro-purple)[^)]*\)\]/;
    const smallSvgFont = /fontSize=(?:\{\s*)?["']?(\d+)/g;

    for (const file of OWNED_COMPONENT_FILES) {
      const src = readSource(file);
      assert.ok(!purpleText.test(src), `Purple text class found in ${file}`);
      assert.ok(!src.includes("crypt-reveal"), `Unexpected crypt-reveal in ${file}`);
      for (const m of src.matchAll(smallSvgFont)) {
        assert.ok(
          Number(m[1]) >= 12,
          `SVG fontSize < 12px (${m[0]}) found in ${file}`
        );
      }
    }

    // LegionDashboard keys the live/done ReplayStage, passes referenceTimeMs into
    // LegionAskCard, and keeps the kept-event-log link a plain <a> (full nav).
    const dashSrc = readSource("components/LegionDashboard.tsx");
    assert.ok(dashSrc.includes("live={!isReplayOrStatic}"));
    assert.ok(dashSrc.includes("referenceTimeMs={referenceTimeMs}"));
    assert.ok(dashSrc.includes("href={routes.eventLog(runId)}"));
    assert.ok(!/<a\s+href=\{routes\.(?!eventLog)/.test(dashSrc));
  });
});

// ---------------------------------------------------------------------------
// 7. Mounted React 19 createRoot + React.act DOM Behavioral Tests
// ---------------------------------------------------------------------------

function createMinimalDomEnv() {
  type Listener = (ev: FakeEvent) => void;
  interface FakeEvent {
    type: string;
    key?: string;
    shiftKey: boolean;
    repeat: boolean;
    target: unknown;
    currentTarget: unknown;
    defaultPrevented: boolean;
    propagationStopped: boolean;
    preventDefault(): void;
    stopPropagation(): void;
  }

  class FakeNode {
    nodeType: number;
    ownerDocument: FakeDocument;
    parentNode: FakeElement | null = null;
    childNodes: FakeNode[] = [];
    constructor(nodeType: number, doc: FakeDocument) {
      this.nodeType = nodeType;
      this.ownerDocument = doc;
    }
  }

  class FakeText extends FakeNode {
    data: string;
    constructor(text: string, doc: FakeDocument) {
      super(3, doc);
      this.data = text;
    }
    get textContent(): string {
      return this.data;
    }
    set textContent(v: string) {
      this.data = String(v);
    }
    set nodeValue(v: string) {
      this.data = String(v);
    }
    get nodeValue(): string {
      return this.data;
    }
  }

  class FakeElement extends FakeNode {
    tagName: string;
    nodeName: string;
    localName: string;
    namespaceURI = "http://www.w3.org/1999/xhtml";
    style: Record<string, string> = {};
    attributes = new Map<string, string>();
    listeners = new Map<string, Set<Listener>>();
    disabled = false;
    tabIndex = -1;
    inert = false;
    constructor(tag: string, doc: FakeDocument) {
      super(1, doc);
      this.localName = tag.toLowerCase();
      this.tagName = tag.toUpperCase();
      this.nodeName = this.tagName;
    }
    get id(): string {
      return this.attributes.get("id") ?? "";
    }
    set id(v: string) {
      this.setAttribute("id", v);
    }
    get className(): string {
      return this.attributes.get("class") ?? "";
    }
    set className(v: string) {
      this.setAttribute("class", v);
    }
    selected = false;
    defaultSelected = false;
    get options(): FakeElement[] {
      const opts: FakeElement[] = [];
      const walk = (node: FakeElement) => {
        for (const child of node.childNodes) {
          if (child instanceof FakeElement) {
            if (child.localName === "option") opts.push(child);
            walk(child);
          }
        }
      };
      walk(this);
      return opts;
    }
    set textContent(v: string) {
      this.childNodes = v ? [new FakeText(String(v), this.ownerDocument)] : [];
      if (this.childNodes[0]) this.childNodes[0].parentNode = this;
    }
    get textContent(): string {
      return this.childNodes
        .map((c) => ("textContent" in c ? (c as { textContent: string }).textContent : ""))
        .join("");
    }
    appendChild<T extends FakeNode>(child: T): T {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    }
    insertBefore<T extends FakeNode>(child: T, ref: FakeNode | null): T {
      if (!ref) return this.appendChild(child);
      if (child.parentNode) child.parentNode.removeChild(child);
      const idx = this.childNodes.indexOf(ref);
      if (idx < 0) return this.appendChild(child);
      child.parentNode = this;
      this.childNodes.splice(idx, 0, child);
      return child;
    }
    removeChild<T extends FakeNode>(child: T): T {
      const idx = this.childNodes.indexOf(child);
      if (idx >= 0) {
        this.childNodes.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    }
    setAttribute(name: string, value: string): void {
      const str = String(value);
      this.attributes.set(name, str);
      if (name === "disabled") this.disabled = true;
      if (name === "tabindex") this.tabIndex = Number(str);
      if (name === "inert") this.inert = true;
    }
    getAttribute(name: string): string | null {
      return this.attributes.get(name) ?? null;
    }
    removeAttribute(name: string): void {
      this.attributes.delete(name);
      if (name === "disabled") this.disabled = false;
      if (name === "inert") this.inert = false;
    }
    hasAttribute(name: string): boolean {
      return this.attributes.has(name);
    }
    addEventListener(type: string, fn: Listener): void {
      let set = this.listeners.get(type);
      if (!set) {
        set = new Set();
        this.listeners.set(type, set);
      }
      set.add(fn);
    }
    removeEventListener(type: string, fn: Listener): void {
      this.listeners.get(type)?.delete(fn);
    }
    dispatchEvent(ev: FakeEvent): boolean {
      let cur: FakeElement | null = this;
      while (cur) {
        ev.currentTarget = cur;
        const set = cur.listeners.get(ev.type);
        if (set) {
          for (const fn of [...set]) fn(ev);
        }
        if (ev.propagationStopped) break;
        cur = cur.parentNode;
      }
      return !ev.defaultPrevented;
    }
    focus(): void {
      this.ownerDocument.activeElement = this;
    }
    get value(): string {
      return this.attributes.get("value") ?? "";
    }
    set value(v: string) {
      this.attributes.set("value", String(v));
    }
    get defaultValue(): string {
      return this.attributes.get("value") ?? "";
    }
    set defaultValue(v: string) {
      if (!this.attributes.has("value")) this.attributes.set("value", String(v));
    }
    getElementById(id: string): FakeElement | null {
      for (const child of this.childNodes) {
        if (child instanceof FakeElement) {
          if (child.id === id) return child;
          const found = child.getElementById(id);
          if (found) return found;
        }
      }
      return null;
    }
    querySelectorAll(selector: string): FakeElement[] {
      const results: FakeElement[] = [];
      const walk = (node: FakeElement) => {
        for (const child of node.childNodes) {
          if (child instanceof FakeElement) {
            if (selector.includes("button")) {
              const tag = child.localName;
              const isControl =
                ((tag === "button" || tag === "input" || tag === "select" || tag === "textarea") &&
                  !child.disabled) ||
                (tag === "a" && child.hasAttribute("href")) ||
                (child.hasAttribute("tabindex") && child.getAttribute("tabindex") !== "-1");
              if (isControl && child.getAttribute("aria-hidden") !== "true") {
                results.push(child);
              }
            }
            walk(child);
          }
        }
      };
      walk(this);
      return results;
    }
    findByTestId(testId: string): FakeElement | null {
      for (const child of this.childNodes) {
        if (child instanceof FakeElement) {
          if (child.getAttribute("data-testid") === testId) return child;
          const found = child.findByTestId(testId);
          if (found) return found;
        }
      }
      return null;
    }
    findButtonByText(text: string, opts?: { excludeDisabled?: boolean }): FakeElement | null {
      for (const child of this.childNodes) {
        if (child instanceof FakeElement) {
          if (
            child.localName === "button" &&
            child.textContent.trim() === text &&
            (!opts?.excludeDisabled || !child.disabled)
          ) {
            return child;
          }
          const found = child.findButtonByText(text, opts);
          if (found) return found;
        }
      }
      return null;
    }
    findByAttribute(name: string, value: string): FakeElement | null {
      for (const child of this.childNodes) {
        if (child instanceof FakeElement) {
          if (child.getAttribute(name) === value) return child;
          const found = child.findByAttribute(name, value);
          if (found) return found;
        }
      }
      return null;
    }
  }

  class FakeDocument {
    nodeType = 9;
    activeElement: FakeElement | null = null;
    body: FakeElement;
    documentElement: FakeElement;
    defaultView: unknown = null;
    oninput = null;
    onchange = null;
    onsubmit = null;
    listeners = new Map<string, Set<Listener>>();
    constructor() {
      this.documentElement = new FakeElement("html", this);
      this.body = new FakeElement("body", this);
      this.documentElement.appendChild(this.body);
      this.activeElement = this.body;
    }
    createElement(tag: string): FakeElement {
      return new FakeElement(tag, this);
    }
    createElementNS(_ns: string, tag: string): FakeElement {
      return new FakeElement(tag, this);
    }
    createTextNode(text: string): FakeText {
      return new FakeText(text, this);
    }
    createComment(_text: string): FakeNode {
      return new FakeNode(8, this);
    }
    addEventListener(type: string, fn: Listener): void {
      let set = this.listeners.get(type);
      if (!set) {
        set = new Set();
        this.listeners.set(type, set);
      }
      set.add(fn);
    }
    removeEventListener(type: string, fn: Listener): void {
      this.listeners.get(type)?.delete(fn);
    }
    getElementById(id: string): FakeElement | null {
      return this.documentElement.getElementById(id);
    }
    querySelector(_selector: string): FakeElement | null {
      // No modal is open in these harnesses; the Escape guard can look up a
      // dialog without crashing.
      return null;
    }
  }

  const doc = new FakeDocument();
  const winListeners = new Map<string, Set<Listener>>();
  const win = {
    document: doc,
    HTMLIFrameElement: class {},
    HTMLElement: FakeElement,
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    addEventListener(type: string, fn: Listener) {
      let set = winListeners.get(type);
      if (!set) {
        set = new Set();
        winListeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type: string, fn: Listener) {
      winListeners.get(type)?.delete(fn);
    },
    dispatchEvent(ev: FakeEvent) {
      ev.currentTarget = win;
      for (const fn of [...(winListeners.get(ev.type) ?? [])]) fn(ev);
      return !ev.defaultPrevented;
    },
  };
  doc.defaultView = win;

  function makeEvent(
    type: string,
    target: unknown,
    opts: { key?: string; shiftKey?: boolean; repeat?: boolean } = {}
  ): FakeEvent {
    return {
      type,
      key: opts.key,
      shiftKey: opts.shiftKey ?? false,
      repeat: opts.repeat ?? false,
      target,
      currentTarget: target,
      defaultPrevented: false,
      propagationStopped: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {
        this.propagationStopped = true;
      },
    };
  }

  return { doc, win, makeEvent, FakeElement };
}

async function withMountedEnv(
  fn: (ctx: {
    doc: ReturnType<typeof createMinimalDomEnv>["doc"];
    win: ReturnType<typeof createMinimalDomEnv>["win"];
    makeEvent: ReturnType<typeof createMinimalDomEnv>["makeEvent"];
    container: ReturnType<ReturnType<typeof createMinimalDomEnv>["doc"]["createElement"]>;
    createRoot: typeof import("react-dom/client").createRoot;
    flushRafs: () => Promise<void>;
  }) => Promise<void>
) {
  const { doc, win, makeEvent, FakeElement } = createMinimalDomEnv();
  const prevWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const prevDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  const prevHtmlElement = Object.getOwnPropertyDescriptor(globalThis, "HTMLElement");
  const prevActEnv = Object.getOwnPropertyDescriptor(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  const prevRaf = Object.getOwnPropertyDescriptor(globalThis, "requestAnimationFrame");
  const prevCancelRaf = Object.getOwnPropertyDescriptor(globalThis, "cancelAnimationFrame");

  let nextRafId = 1;
  const rafQueue = new Map<number, () => void>();
  const flushRafs = async () => {
    await React.act(async () => {
      const pending = [...rafQueue.entries()];
      rafQueue.clear();
      for (const [, cb] of pending) cb();
    });
  };

  Object.defineProperty(globalThis, "window", { configurable: true, value: win });
  Object.defineProperty(globalThis, "document", { configurable: true, value: doc });
  Object.defineProperty(globalThis, "HTMLElement", { configurable: true, value: FakeElement });
  Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", {
    configurable: true,
    value: true,
  });
  Object.defineProperty(globalThis, "requestAnimationFrame", {
    configurable: true,
    value: (cb: () => void) => {
      const id = nextRafId++;
      rafQueue.set(id, cb);
      return id;
    },
  });
  Object.defineProperty(globalThis, "cancelAnimationFrame", {
    configurable: true,
    value: (id: number) => {
      rafQueue.delete(id);
    },
  });

  const { createRoot } = await import("react-dom/client");
  const container = doc.createElement("div");
  doc.body.appendChild(container);

  try {
    await fn({ doc, win, makeEvent, container, createRoot, flushRafs });
  } finally {
    rafQueue.clear();
    const restore = (key: string, desc: PropertyDescriptor | undefined) => {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete (globalThis as Record<string, unknown>)[key];
    };
    restore("window", prevWindow);
    restore("document", prevDocument);
    restore("HTMLElement", prevHtmlElement);
    restore("IS_REACT_ACT_ENVIRONMENT", prevActEnv);
    restore("requestAnimationFrame", prevRaf);
    restore("cancelAnimationFrame", prevCancelRaf);
  }
}

describe("Mounted React 19 DOM behavior (createRoot + React.act)", () => {
  it("Req 46.8: LegionApprovalCard ticking warning stays outside aria-live while approval-expiry-live stays static across ticks", async () => {
    await withMountedEnv(async ({ container, createRoot }) => {
      const root = createRoot(container as unknown as HTMLElement);
      const base = 1_700_000_000_000;
      try {
        await React.act(async () => {
          root.render(
            <LegionApprovalCard
              approval={{ approvalId: "ap-live", command: "npm test", expiresAt: base + 12_000, status: "pending" }}
              referenceTimeMs={base}
            />
          );
        });
        const warn1 = container.findByTestId("approval-expiry-warning");
        const live1 = container.findByTestId("approval-expiry-live");
        assert.ok(warn1?.textContent.includes("12 seconds"));
        assert.equal(warn1?.getAttribute("role"), null);
        assert.equal(warn1?.getAttribute("aria-live"), null);
        assert.equal(live1?.getAttribute("aria-live"), "polite");
        const liveMsg1 = live1?.textContent;
        assert.ok(liveMsg1 && !liveMsg1.includes("12"));

        await React.act(async () => {
          root.render(
            <LegionApprovalCard
              approval={{ approvalId: "ap-live", command: "npm test", expiresAt: base + 12_000, status: "pending" }}
              referenceTimeMs={base + 2_000}
            />
          );
        });
        const warn2 = container.findByTestId("approval-expiry-warning");
        const live2 = container.findByTestId("approval-expiry-live");
        assert.ok(warn2?.textContent.includes("10 seconds"));
        assert.equal(live2?.textContent, liveMsg1);
      } finally {
        await React.act(async () => {
          root.unmount();
        });
      }
    });
  });

  it("LayToRestModal plays .is-closing on Cancel/Escape and restores focus to kept Lay to rest button", async () => {
    await withMountedEnv(async ({ doc, makeEvent, container, createRoot }) => {
      const root = createRoot(container as unknown as HTMLElement);
      const skel = {
        skeletonId: "sk-dom-1",
        role: "soul-stitcher",
        state: "running",
        taskIds: ["T1"],
        attempt: 1,
        currentToolCall: { tool: "sandbox_exec", toolCallId: "tc-1", startedAt: 1000 },
        toolCallsCount: 1,
        logs: [],
        elapsedSeconds: 5,
        credits: null,
        worktree: "wt-1",
        lastEvent: null,
      };
      try {
        await React.act(async () => {
          root.render(<LegionSkeletonCard skeleton={skel} />);
        });
        const layBtn = container.findButtonByText("Lay to rest");
        assert.ok(layBtn);
        layBtn.focus();
        assert.equal(doc.activeElement, layBtn);

        await React.act(async () => {
          layBtn.dispatchEvent(makeEvent("click", layBtn));
        });
        // Action button remains mounted while modal opens and takes focus
        assert.ok(container.findButtonByText("Lay to rest"), "Action bar stays mounted");
        const scrim = container.findByTestId("lay-to-rest-scrim");
        const modal = container.findByTestId("lay-to-rest-modal");
        assert.ok(scrim && modal);
        assert.notEqual(doc.activeElement, layBtn);

        // Click Cancel -> triggers .is-closing immediately, unmounts after LAY_TO_REST_CLOSE_MS, restores focus
        const cancelBtn = container.findByTestId("lay-to-rest-cancel")!;
        await React.act(async () => {
          cancelBtn.dispatchEvent(makeEvent("click", cancelBtn));
        });
        assert.ok(scrim.className.includes("is-closing"));
        assert.ok(modal.className.includes("is-closing"));

        await React.act(async () => {
          await new Promise((r) => setTimeout(r, LAY_TO_REST_CLOSE_MS + 40));
        });
        assert.equal(container.findByTestId("lay-to-rest-modal"), null);
        assert.equal(doc.activeElement, layBtn);
      } finally {
        await React.act(async () => {
          root.unmount();
        });
      }
    });
  });

  it("LayToRestModal plays .is-closing on Keep & Discard, blocks double-clicks, and fires callbacks after 240ms", async () => {
    await withMountedEnv(async ({ doc, makeEvent, container, createRoot }) => {
      const root = createRoot(container as unknown as HTMLElement);
      const keepCalls: number[] = [];
      const discardCalls: number[] = [];
      try {
        await React.act(async () => {
          root.render(
            <LayToRestModal
              skeletonId="sk-dom-keep"
              role="soul-stitcher"
              onKeep={() => keepCalls.push(1)}
              onDiscard={() => discardCalls.push(1)}
              onCancel={() => {}}
            />
          );
        });

        const scrim = container.findByTestId("lay-to-rest-scrim")!;
        const modal = container.findByTestId("lay-to-rest-modal")!;
        const keepBtn = container.findByTestId("lay-to-rest-keep")!;
        const discardBtn = container.findByTestId("lay-to-rest-discard")!;
        const cancelBtn = container.findByTestId("lay-to-rest-cancel")!;
        assert.ok(scrim && modal && keepBtn && discardBtn && cancelBtn);
        assert.equal(keepBtn.disabled, false);
        assert.equal(cancelBtn.disabled, false);

        // Clicking Keep applies .is-closing immediately and disables every action.
        await React.act(async () => {
          keepBtn.dispatchEvent(makeEvent("click", keepBtn));
        });
        assert.ok(scrim.className.includes("is-closing"), "scrim enters .is-closing on Keep");
        assert.ok(modal.className.includes("is-closing"), "panel enters .is-closing on Keep");
        assert.equal(keepBtn.disabled, true, "Keep disabled while closing");
        assert.equal(discardBtn.disabled, true, "Discard disabled while closing");
        assert.equal(cancelBtn.disabled, true, "Cancel disabled while closing");

        // Double-clicks during the exit animation must not fire a second callback.
        await React.act(async () => {
          keepBtn.dispatchEvent(makeEvent("click", keepBtn));
          discardBtn.dispatchEvent(makeEvent("click", discardBtn));
        });
        assert.equal(keepCalls.length, 0, "onKeep waits for the exit animation");
        assert.equal(discardCalls.length, 0, "a second click is ignored while closing");

        await React.act(async () => {
          await new Promise((r) => setTimeout(r, LAY_TO_REST_CLOSE_MS + 40));
        });
        assert.equal(keepCalls.length, 1, "onKeep fires exactly once after the animation");
        assert.equal(discardCalls.length, 0, "the discarded path never fires");
      } finally {
        await React.act(async () => {
          root.unmount();
        });
      }
    });
  });

  it("LayToRestModal fires Keep/Discard immediately under reduced motion without .is-closing", async () => {
    await withMountedEnv(async ({ doc, makeEvent, container, createRoot }) => {
      const root = createRoot(container as unknown as HTMLElement);
      const discardCalls: number[] = [];
      try {
        doc.documentElement.setAttribute("data-ui-reduced-motion", "true");
        await React.act(async () => {
          root.render(
            <LayToRestModal
              skeletonId="sk-dom-discard"
              onKeep={() => {}}
              onDiscard={() => discardCalls.push(1)}
              onCancel={() => {}}
            />
          );
        });
        const discardBtn = container.findByTestId("lay-to-rest-discard")!;
        await React.act(async () => {
          discardBtn.dispatchEvent(makeEvent("click", discardBtn));
        });
        assert.equal(discardCalls.length, 1, "onDiscard fires immediately under reduced motion");
        assert.ok(
          !container.findByTestId("lay-to-rest-scrim")?.className.includes("is-closing"),
          "reduced motion skips the exit animation"
        );
      } finally {
        await React.act(async () => {
          root.unmount();
        });
      }
    });
  });

  it("LegionSkeletonCard composer submit restores focus and opening Interrupt closes composer", async () => {
    await withMountedEnv(async ({ doc, makeEvent, container, createRoot, flushRafs }) => {
      const root = createRoot(container as unknown as HTMLElement);
      const sent: string[] = [];
      const skel = {
        skeletonId: "sk-dom-2",
        role: "soul-stitcher",
        state: "running",
        taskIds: ["T1"],
        attempt: 1,
        currentToolCall: { tool: "sandbox_exec", toolCallId: "tc-1", startedAt: 1000 },
        toolCallsCount: 1,
        logs: [],
        elapsedSeconds: 5,
        credits: null,
        worktree: "wt-1",
        lastEvent: null,
      };
      try {
        await React.act(async () => {
          root.render(
            <LegionSkeletonCard
              skeleton={skel}
              onSendInstruction={(_id, text) => sent.push(text ?? "")}
            />
          );
        });
        const sendBtn = container.findByAttribute(
          "aria-controls",
          "skeleton-composer-collapse-sk-dom-2"
        )!;
        assert.ok(sendBtn);
        await React.act(async () => {
          sendBtn.dispatchEvent(makeEvent("click", sendBtn));
        });
        await flushRafs();
        const textarea = doc.getElementById("skeleton-composer-input-sk-dom-2")!;
        assert.equal(doc.activeElement, textarea);

        // Opening Interrupt mutually excludes Composer
        const interruptBtn = container.findByAttribute(
          "aria-controls",
          "skeleton-interrupt-collapse-sk-dom-2"
        )!;
        await React.act(async () => {
          interruptBtn.dispatchEvent(makeEvent("click", interruptBtn));
        });
        await flushRafs();
        assert.equal(sendBtn.getAttribute("aria-expanded"), "false");
        assert.equal(interruptBtn.getAttribute("aria-expanded"), "true");

        // Re-open Composer, submit -> closes composer and restores focus to sendBtn
        await React.act(async () => {
          sendBtn.dispatchEvent(makeEvent("click", sendBtn));
        });
        await flushRafs();
        assert.equal(interruptBtn.getAttribute("aria-expanded"), "false");
        const form = container.findByTestId("skeleton-composer-sk-dom-2")!;
        const protoSet = Object.getOwnPropertyDescriptor(
          Object.getPrototypeOf(textarea),
          "value"
        )?.set;
        await React.act(async () => {
          protoSet?.call(textarea, "Run npm test");
          textarea.dispatchEvent(makeEvent("input", textarea));
          textarea.dispatchEvent(makeEvent("change", textarea));
        });
        await React.act(async () => {
          form.dispatchEvent(makeEvent("submit", form));
        });
        assert.equal(sendBtn.getAttribute("aria-expanded"), "false");
        assert.equal(doc.activeElement, sendBtn);
        assert.deepEqual(sent, ["Run npm test"]);
      } finally {
        await React.act(async () => {
          root.unmount();
        });
      }
    });
  });

  it("LegionRunHeader preserves Needs-you button identity across pendingActionsCount increments", async () => {
    await withMountedEnv(async ({ doc, container, createRoot }) => {
      const root = createRoot(container as unknown as HTMLElement);
      try {
        await React.act(async () => {
          root.render(
            <LegionRunHeader
              runId="run-keep-btn"
              phase="legion"
              pendingActionsCount={1}
              pendingActionDescription="Approval required: npm test"
            />
          );
        });
        const btnBefore = container.findByTestId("legion-header-needs-you-btn")!;
        assert.ok(btnBefore);
        btnBefore.focus();
        assert.equal(doc.activeElement, btnBefore);

        await React.act(async () => {
          root.render(
            <LegionRunHeader
              runId="run-keep-btn"
              phase="legion"
              pendingActionsCount={2}
              pendingActionDescription="Approval required: npm test"
            />
          );
        });
        const btnAfter = container.findByTestId("legion-header-needs-you-btn")!;
        assert.equal(btnAfter, btnBefore, "Needs-you button DOM node must not remount");
        assert.equal(doc.activeElement, btnBefore);
      } finally {
        await React.act(async () => {
          root.unmount();
        });
      }
    });
  });
  it("LegionRunControls restores focus to the Stop run button after Confirm stop", async () => {
    await withMountedEnv(async ({ doc, makeEvent, container, createRoot, flushRafs }) => {
      const root = createRoot(container as unknown as HTMLElement);
      try {
        await React.act(async () => {
          root.render(
            <LegionRunControls
              runId="run-stop-focus"
              isPaused={false}
              phase="legion"
              onStop={() => {}}
            />
          );
        });
        const stopBtn = container.findButtonByText("Stop run");
        assert.ok(stopBtn, "Stop run button renders initially");
        stopBtn.focus();
        assert.equal(doc.activeElement, stopBtn, "Stop run button can hold focus");

        await React.act(async () => {
          stopBtn.dispatchEvent(makeEvent("click", stopBtn));
        });
        const confirmBtn = container.findButtonByText("Confirm stop");
        assert.ok(confirmBtn, "Confirm stop button appears inside the confirmation strip");

        await React.act(async () => {
          confirmBtn.dispatchEvent(makeEvent("click", confirmBtn));
        });
        await flushRafs();

        const stopBtnAfter = container.findButtonByText("Stop run");
        assert.ok(stopBtnAfter, "Stop run button re-renders after confirming");
        assert.equal(
          doc.activeElement,
          stopBtnAfter,
          "Focus returns to the Stop run button instead of dropping to document.body"
        );
      } finally {
        await React.act(async () => {
          root.unmount();
        });
      }
    });
  });

  it("LegionRunControls holds Stop focus armed across an async onStop and restores it when the promise resolves", async () => {
    await withMountedEnv(async ({ doc, makeEvent, container, createRoot, flushRafs }) => {
      const root = createRoot(container as unknown as HTMLElement);
      let resolveStop: (() => void) | null = null;
      const onStop = () =>
        new Promise<void>((resolve) => {
          resolveStop = resolve;
        });
      try {
        await React.act(async () => {
          root.render(
            <LegionRunControls
              runId="run-stop-async"
              isPaused={false}
              phase="legion"
              onStop={onStop}
            />
          );
        });

        const stopBtn = container.findButtonByText("Stop run");
        assert.ok(stopBtn, "Stop run button renders initially");
        stopBtn.focus();
        assert.equal(doc.activeElement, stopBtn, "Stop run button can hold focus");

        await React.act(async () => {
          stopBtn.dispatchEvent(makeEvent("click", stopBtn));
        });
        const confirmBtn = container.findButtonByText("Confirm stop");
        assert.ok(confirmBtn, "Confirm stop button appears inside the confirmation strip");

        await React.act(async () => {
          confirmBtn.dispatchEvent(makeEvent("click", confirmBtn));
        });
        await flushRafs();

        // While the async onStop is still pending the Stop button renders the
        // busy "Stopping..." label and is disabled, so focus must stay armed
        // rather than being forced onto a disabled button (or document.body).
        const stoppingBtn = container.findButtonByText("Stopping...");
        assert.ok(stoppingBtn, "Stop button shows the pending Stopping... label");
        assert.equal(
          stoppingBtn.disabled,
          true,
          "Stop button is disabled while the async onStop is in flight"
        );
        assert.notEqual(
          doc.activeElement,
          stoppingBtn,
          "a disabled Stop button must not receive focus mid-flight"
        );

        // Resolve the async onStop: focus must now return cleanly to the Stop button.
        await React.act(async () => {
          resolveStop?.();
          await Promise.resolve();
          await Promise.resolve();
        });
        await flushRafs();

        const stopBtnAfter = container.findButtonByText("Stop run");
        assert.ok(stopBtnAfter, "Stop run button re-renders once the action resolves");
        assert.equal(stopBtnAfter.disabled, false, "Stop button is re-enabled after resolving");
        assert.equal(
          doc.activeElement,
          stopBtnAfter,
          "Focus returns cleanly to the Stop run button once the async onStop promise resolves"
        );
      } finally {
        await React.act(async () => {
          root.unmount();
        });
      }
    });
  });

  it("LegionRunHeader never leaves the flame stuck igniting once pending actions resolve", async () => {
    await withMountedEnv(async ({ container, createRoot }) => {
      const root = createRoot(container as unknown as HTMLElement);
      try {
        await React.act(async () => {
          root.render(
            <LegionRunHeader runId="run-flame" phase="legion" pendingActionsCount={0} />
          );
        });
        await React.act(async () => {
          root.render(
            <LegionRunHeader
              runId="run-flame"
              phase="legion"
              pendingActionsCount={1}
              pendingActionDescription="Approval required: npm test"
            />
          );
        });
        const needs = container.findByAttribute("data-needs", "true")!;
        assert.ok(needs);
        assert.equal(needs.getAttribute("data-igniting"), "true");

        // Resolve the pending action before the 600ms flash would elapse.
        await React.act(async () => {
          root.render(
            <LegionRunHeader runId="run-flame" phase="legion" pendingActionsCount={0} />
          );
        });
        const resolved = container.findByAttribute("data-needs", "false")!;
        assert.equal(
          resolved.getAttribute("data-igniting"),
          "false",
          "flame must clear the moment nothing needs the user"
        );
      } finally {
        await React.act(async () => {
          root.unmount();
        });
      }
    });
  });

  it("LegionRunControls keeps Kill enabled + Pause focusable while Stop is pending, and force-kill overrides it", async () => {
    await withMountedEnv(async ({ makeEvent, container, createRoot, flushRafs }) => {
      const root = createRoot(container as unknown as HTMLElement);
      let resolveStop: (() => void) | null = null;
      const killed: number[] = [];
      try {
        await React.act(async () => {
          root.render(
            <LegionRunControls
              runId="run-kill"
              isPaused={false}
              phase="legion"
              isAdmin
              onStop={() =>
                new Promise<void>((resolve) => {
                  resolveStop = resolve;
                })
              }
              onKill={() => {
                killed.push(1);
              }}
            />
          );
        });

        const stopBtn = container.findButtonByText("Stop run")!;
        await React.act(async () => {
          stopBtn.dispatchEvent(makeEvent("click", stopBtn));
        });
        const confirmStop = container.findButtonByText("Confirm stop")!;
        await React.act(async () => {
          confirmStop.dispatchEvent(makeEvent("click", confirmStop));
        });
        await flushRafs();

        const killBtn = container.findButtonByText("Kill");
        assert.ok(killBtn, "Kill button is present for an admin");
        assert.equal(killBtn!.disabled, false, "Kill stays enabled while Stop is pending");

        const pauseBtn = container.findButtonByText("Pause run");
        assert.ok(pauseBtn, "Pause button is present");
        assert.equal(pauseBtn!.disabled, false, "Pause stays focusable while an action is pending");
        assert.equal(pauseBtn!.getAttribute("aria-disabled"), "true");

        await React.act(async () => {
          killBtn!.dispatchEvent(makeEvent("click", killBtn!));
        });
        const confirmKill = container.findButtonByText("Confirm kill")!;
        assert.ok(confirmKill);
        await React.act(async () => {
          confirmKill.dispatchEvent(makeEvent("click", confirmKill));
        });
        assert.deepEqual(killed, [1], "force-Kill fires even while Stop is hung");
        void resolveStop;
      } finally {
        await React.act(async () => {
          root.unmount();
        });
      }
    });
  });

  it("ReplayStage exposes a focusable stage container and drops the duplicate root Escape handler", () => {
    const stageHtml = render(<ReplayStage events={REPLAY_STAGE_MULTI_TASK_EVENTS} />);
    assert.ok(
      /data-testid="replay-stage"[^>]*tabindex="-1"/.test(stageHtml) ||
        /tabindex="-1"[^>]*data-testid="replay-stage"/.test(stageHtml)
    );
    const stageSrc = readSource("components/replay/ReplayStage.tsx");
    assert.ok(!/onKeyDown=\{\(e\) => \{[\s\S]{0,120}?Escape/.test(stageSrc));
    assert.ok(stageSrc.includes("stageRef.current?.focus()"));
    // The single window Escape listener keeps its defaultPrevented + dialog guard.
    assert.ok(stageSrc.includes("e.defaultPrevented"));
    assert.ok(stageSrc.includes('document.querySelector(\'[role="dialog"]\')'));
  });

  it("swallows auto-repeat Enter/Space on the focused altar pin button so it cannot synthesize repeated clicks", async () => {
    await withMountedEnv(async ({ makeEvent, container, createRoot }) => {
      const root = createRoot(container as unknown as HTMLElement);
      const map = buildCryptMap(
        REPLAY_STAGE_MULTI_TASK_EVENTS,
        REPLAY_STAGE_MULTI_TASK_EVENTS.length
      );
      try {
        await React.act(async () => {
          root.render(<CryptMap map={map} onPinSkeleton={() => {}} />);
        });
        const pinBtn = container.findByTestId("crypt-altar-pin-btn")!;
        assert.ok(pinBtn, "the altar pin button is reachable");
        pinBtn.focus();

        // A held Enter emits a keydown on every repeat; each must be swallowed on
        // the button path itself (not only by the outer slot div) so the browser
        // cannot synthesize extra clicks after the first.
        let repeatEnterPrevented = false;
        await React.act(async () => {
          const ev = makeEvent("keydown", pinBtn, { key: "Enter", repeat: true });
          pinBtn.dispatchEvent(ev);
          repeatEnterPrevented = ev.defaultPrevented;
        });
        assert.equal(repeatEnterPrevented, true, "repeat Enter on the button is preventDefault()ed");

        let repeatSpacePrevented = false;
        await React.act(async () => {
          const ev = makeEvent("keydown", pinBtn, { key: " ", repeat: true });
          pinBtn.dispatchEvent(ev);
          repeatSpacePrevented = ev.defaultPrevented;
        });
        assert.equal(repeatSpacePrevented, true, "repeat Space on the button is preventDefault()ed");

        // The first, non-repeat keydown is left alone so its lone click can fire.
        let firstEnterPrevented = true;
        await React.act(async () => {
          const ev = makeEvent("keydown", pinBtn, { key: "Enter", repeat: false });
          pinBtn.dispatchEvent(ev);
          firstEnterPrevented = ev.defaultPrevented;
        });
        assert.equal(firstEnterPrevented, false, "a non-repeat keydown is not swallowed");
      } finally {
        await React.act(async () => {
          root.unmount();
        });
      }
    });
  });

  it("moves focus to the stage container when Escape clears a pin held by the Clear-pin button", async () => {
    await withMountedEnv(async ({ doc, win, makeEvent, container, createRoot }) => {
      const root = createRoot(container as unknown as HTMLElement);
      try {
        await React.act(async () => {
          root.render(
            <ReplayStage
              events={REPLAY_STAGE_MULTI_TASK_EVENTS}
              defaultPinnedSkeletonId="skel-T1-01"
            />
          );
        });
        const clearBtn = container.findByTestId("replay-stage-clear-pin")!;
        const stage = container.findByTestId("replay-stage")!;
        assert.ok(clearBtn && stage, "the pin indicator and stage are mounted");
        clearBtn.focus();
        assert.equal(doc.activeElement, clearBtn, "the Clear-pin button holds focus");

        await React.act(async () => {
          win.dispatchEvent(makeEvent("keydown", doc.body, { key: "Escape" }));
        });

        assert.equal(
          container.findByTestId("replay-stage-clear-pin"),
          null,
          "Escape clears the pin and unmounts the Clear-pin button"
        );
        assert.equal(
          doc.activeElement,
          stage,
          "focus falls back to the stage container instead of dropping to <body>"
        );
      } finally {
        await React.act(async () => {
          root.unmount();
        });
      }
    });
  });

  it("leaves focus untouched when Escape clears a pin while focus is outside the Clear-pin button", async () => {
    await withMountedEnv(async ({ doc, win, makeEvent, container, createRoot }) => {
      const root = createRoot(container as unknown as HTMLElement);
      try {
        await React.act(async () => {
          root.render(
            <ReplayStage
              events={REPLAY_STAGE_MULTI_TASK_EVENTS}
              defaultPinnedSkeletonId="skel-T1-01"
            />
          );
        });
        const resident = container.findByTestId("crypt-resident-skel-T1-01")!;
        assert.ok(resident, "the pinned resident button is mounted");
        resident.focus();
        assert.equal(doc.activeElement, resident);

        await React.act(async () => {
          win.dispatchEvent(makeEvent("keydown", doc.body, { key: "Escape" }));
        });

        assert.equal(container.findByTestId("replay-stage-clear-pin"), null);
        assert.equal(
          doc.activeElement,
          resident,
          "focus is left exactly where it was"
        );
      } finally {
        await React.act(async () => {
          root.unmount();
        });
      }
    });
  });


  it("LayToRestModal flushes a pending Keep when unmounted mid-animation", async () => {
    await withMountedEnv(async ({ makeEvent, container, createRoot }) => {
      const root = createRoot(container as unknown as HTMLElement);
      const keepCalls: number[] = [];
      await React.act(async () => {
        root.render(
          <LayToRestModal
            skeletonId="sk-flush"
            onKeep={() => keepCalls.push(1)}
            onDiscard={() => {}}
            onCancel={() => {}}
          />
        );
      });
      const keepBtn = container.findByTestId("lay-to-rest-keep")!;
      await React.act(async () => {
        keepBtn.dispatchEvent(makeEvent("click", keepBtn));
      });
      assert.ok(container.findByTestId("lay-to-rest-scrim")?.className.includes("is-closing"));
      assert.equal(keepCalls.length, 0, "onKeep waits for the animation");
      // Unmount (e.g. navigation) before the 240ms exit finishes: the chosen
      // outcome must still fire rather than being dropped silently.
      await React.act(async () => {
        root.unmount();
      });
      assert.equal(keepCalls.length, 1, "pending Keep is flushed on unmount");
    });
  });

  it("EventPanel keeps keyboard focus on the event-panel-body across cursor changes", async () => {
    await withMountedEnv(async ({ doc, container, createRoot }) => {
      const root = createRoot(container as unknown as HTMLElement);
      const curA: CurrentEventDetail = {
        seq: 1,
        ts: 1000,
        actor: "necromancer",
        kind: "run.phase",
        target: null,
        title: "Phase",
        bodyMarkdown: "phase legion",
      };
      const curB: CurrentEventDetail = {
        seq: 2,
        ts: 2000,
        actor: "bonesetter",
        kind: "skeleton.raised",
        target: "warden",
        title: "Raised",
        bodyMarkdown: "raised",
      };
      try {
        await React.act(async () => {
          root.render(<EventPanel current={curA} />);
        });
        const body = container.findByTestId("event-panel-body")!;
        body.focus();
        assert.equal(doc.activeElement, body);

        await React.act(async () => {
          root.render(<EventPanel current={curB} />);
        });
        const bodyAfter = container.findByTestId("event-panel-body")!;
        assert.equal(bodyAfter, body, "the focusable body node is preserved");
        assert.equal(doc.activeElement, body, "focus is not lost when the header key changes");
      } finally {
        await React.act(async () => {
          root.unmount();
        });
      }
    });
  });

  it("LegionApprovalCard keeps approval-expiry-live outside the aria-busy action container", async () => {
    await withMountedEnv(async ({ container, createRoot }) => {
      const root = createRoot(container as unknown as HTMLElement);
      try {
        await React.act(async () => {
          root.render(
            <LegionApprovalCard
              approval={{
                approvalId: "ap-busy",
                command: "npm test",
                expiresAt: 1_700_000_012_000,
                status: "pending",
              }}
              referenceTimeMs={1_700_000_000_000}
              submitting
            />
          );
        });
        const live = container.findByTestId("approval-expiry-live")!;
        assert.ok(live);
        let insideBusy = false;
        let node: {
          parentNode: unknown;
          getAttribute?: (name: string) => string | null;
        } | null = live as unknown as typeof node;
        while (node) {
          if (node.getAttribute && node.getAttribute("aria-busy") === "true") {
            insideBusy = true;
            break;
          }
          node = (node.parentNode as typeof node) ?? null;
        }
        assert.equal(insideBusy, false, "live region must not sit inside aria-busy");
        assert.ok(container.findByAttribute("aria-busy", "true"), "busy wrapper exists");
      } finally {
        await React.act(async () => {
          root.unmount();
        });
      }
    });
  });


  it("CryptMap Altar ignores auto-repeat Enter/Space so holding the key cannot flicker the pin", async () => {
    await withMountedEnv(async ({ makeEvent, container, createRoot }) => {
      const root = createRoot(container as unknown as HTMLElement);
      const pins: Array<string | null> = [];
      try {
        await React.act(async () => {
          root.render(
            <CryptMap
              map={buildCryptMap(
                REPLAY_STAGE_MULTI_TASK_EVENTS,
                REPLAY_STAGE_MULTI_TASK_EVENTS.length
              )}
              onPinSkeleton={(id) => pins.push(id)}
            />
          );
        });
        const altar = container.findByTestId("crypt-altar-slot")!;
        await React.act(async () => {
          altar.dispatchEvent(makeEvent("keydown", altar, { key: "Enter", repeat: true }));
        });
        assert.equal(pins.length, 0, "auto-repeat Enter is ignored");
        await React.act(async () => {
          altar.dispatchEvent(makeEvent("keydown", altar, { key: "Enter", repeat: false }));
        });
        assert.deepEqual(pins, ["necromancer"]);
      } finally {
        await React.act(async () => {
          root.unmount();
        });
      }
    });
  });

  it("LegionSkeletonCard closes the composer on Escape and labels collapsed log announcements as paused", async () => {
    await withMountedEnv(async ({ doc, makeEvent, container, createRoot, flushRafs }) => {
      const root = createRoot(container as unknown as HTMLElement);
      const skel = {
        skeletonId: "sk-esc",
        role: "soul-stitcher",
        state: "running",
        taskIds: ["T1"],
        attempt: 1,
        currentToolCall: { tool: "sandbox_exec", toolCallId: "tc-1", startedAt: 1000 },
        toolCallsCount: 1,
        logs: [],
        elapsedSeconds: 5,
        credits: null,
        worktree: "wt-1",
        lastEvent: null,
      };
      try {
        await React.act(async () => {
          root.render(<LegionSkeletonCard skeleton={skel} />);
        });
        const sendBtn = container.findByAttribute(
          "aria-controls",
          "skeleton-composer-collapse-sk-esc"
        )!;
        await React.act(async () => {
          sendBtn.dispatchEvent(makeEvent("click", sendBtn));
        });
        await flushRafs();
        const form = container.findByTestId("skeleton-composer-sk-esc")!;
        assert.equal(sendBtn.getAttribute("aria-expanded"), "true");
        await React.act(async () => {
          form.dispatchEvent(makeEvent("keydown", form, { key: "Escape" }));
        });
        assert.equal(sendBtn.getAttribute("aria-expanded"), "false");
        assert.equal(doc.activeElement, sendBtn, "Escape restores focus to the composer trigger");

        const announce = container.findByTestId("skeleton-log-announce-toggle-sk-esc")!;
        await React.act(async () => {
          announce.dispatchEvent(makeEvent("click", announce));
        });
        const logToggle = container.findByTestId("skeleton-log-toggle-sk-esc")!;
        await React.act(async () => {
          logToggle.dispatchEvent(makeEvent("click", logToggle));
        });
        assert.ok(
          container
            .findByTestId("skeleton-log-announce-toggle-sk-esc")!
            .textContent.includes("Paused (collapsed)")
        );
      } finally {
        await React.act(async () => {
          root.unmount();
        });
      }
    });
  });

  it("LegionSkeletonCard reclaims focus to the card title when an interrupt confirmation auto-closes on a disabled trigger", async () => {
    await withMountedEnv(async ({ doc, makeEvent, container, createRoot }) => {
      const root = createRoot(container as unknown as HTMLElement);
      const running = {
        skeletonId: "sk-int",
        role: "soul-stitcher",
        state: "running",
        taskIds: ["T1"],
        attempt: 1,
        currentToolCall: { tool: "sandbox_exec", toolCallId: "tc-1", startedAt: 1000 },
        toolCallsCount: 1,
        logs: [],
        elapsedSeconds: 5,
        credits: null,
        worktree: "wt-1",
        lastEvent: null,
      };
      try {
        await React.act(async () => {
          root.render(<LegionSkeletonCard skeleton={running} />);
        });
        const interruptBtn = container.findByAttribute(
          "aria-controls",
          "skeleton-interrupt-collapse-sk-int"
        )!;
        interruptBtn.focus();
        assert.ok(doc.activeElement === interruptBtn, "Interrupt button holds focus");
        await React.act(async () => {
          interruptBtn.dispatchEvent(makeEvent("click", interruptBtn));
        });
        assert.equal(interruptBtn.getAttribute("aria-expanded"), "true");

        // The tool call finishes: the confirmation auto-closes and Interrupt disables.
        await React.act(async () => {
          root.render(
            <LegionSkeletonCard skeleton={{ ...running, currentToolCall: null }} />
          );
        });
        const title = doc.getElementById("skeleton-card-title-sk-int")!;
        assert.ok(title, "card title exists");
        assert.ok(
          doc.activeElement === title,
          "focus falls back to the card title rather than document.body"
        );
      } finally {
        await React.act(async () => {
          root.unmount();
        });
      }
    });
  });

  it("LegionSkeletonCard is a collapsed compact row by default and expands on click", async () => {
    await withMountedEnv(async ({ doc, makeEvent, container, createRoot }) => {
      const root = createRoot(container as unknown as HTMLElement);
      const skel = {
        skeletonId: "sk-compact",
        role: "bonesetter",
        state: "running",
        taskIds: ["T1"],
        attempt: 1,
        currentToolCall: { tool: "sandbox_exec", toolCallId: "tc-1", startedAt: 1000 },
        toolCallsCount: 1,
        logs: [],
        elapsedSeconds: 5,
        credits: null,
        worktree: "wt-1",
        lastEvent: { seq: 3, kind: "skeleton.tool_call", ts: 1000 },
      };
      try {
        await React.act(async () => {
          root.render(<LegionSkeletonCard skeleton={skel} />);
        });
        const toggle = container.findByTestId("skeleton-card-toggle-sk-compact")!;
        assert.ok(toggle, "the disclosure toggle exists");
        assert.equal(toggle.getAttribute("aria-expanded"), "false");
        // The detail (composition/live panels) stays in the DOM but collapsed, so
        // every data-testid used by the recorder and E2E suite is still present.
        const detail = doc.getElementById("skeleton-detail-collapse-sk-compact")!;
        assert.ok(detail, "the detail region exists in the DOM");
        assert.equal(detail.getAttribute("data-open"), "false");
        assert.equal(detail.getAttribute("aria-hidden"), "true");
        // The collapsed row already names the role, task id and elapsed time.
        assert.ok(container.textContent.includes("bonesetter"));
        assert.ok(container.textContent.includes("T1"));
        assert.ok(container.textContent.includes("00:05"));

        await React.act(async () => {
          toggle.dispatchEvent(makeEvent("click", toggle));
        });
        assert.equal(toggle.getAttribute("aria-expanded"), "true");
        assert.equal(detail.getAttribute("data-open"), "true");
        assert.ok(toggle.textContent.includes("Hide details"));
      } finally {
        await React.act(async () => {
          root.unmount();
        });
      }
    });
  });

  it("LegionSkeletonCard auto-expands only while waiting on the Owner", async () => {
    await withMountedEnv(async ({ doc, container, createRoot }) => {
      const root = createRoot(container as unknown as HTMLElement);
      const skel = {
        skeletonId: "sk-compact",
        role: "bonesetter",
        state: "running",
        taskIds: ["T1"],
        attempt: 1,
        currentToolCall: null,
        toolCallsCount: 0,
        logs: [],
        elapsedSeconds: 5,
        credits: null,
        worktree: "wt-1",
        lastEvent: null,
      };
      try {
        await React.act(async () => {
          root.render(<LegionSkeletonCard skeleton={skel} />);
        });
        const collapsedToggle = container.findByTestId("skeleton-card-toggle-sk-compact")!;
        assert.equal(collapsedToggle.getAttribute("aria-expanded"), "false");

        await React.act(async () => {
          root.render(
            <LegionSkeletonCard skeleton={{ ...skel, state: "awaiting_approval" }} />
          );
        });
        const toggle = container.findByTestId("skeleton-card-toggle-sk-compact")!;
        assert.equal(toggle.getAttribute("aria-expanded"), "true");
        const detail = doc.getElementById("skeleton-detail-collapse-sk-compact")!;
        assert.equal(detail.getAttribute("data-open"), "true");
      } finally {
        await React.act(async () => {
          root.unmount();
        });
      }
    });
  });

  it("CryptMap clears a marker-born owner hover when the Needs-you marker unmounts", async () => {
    await withMountedEnv(async ({ makeEvent, container, createRoot }) => {
      const root = createRoot(container as unknown as HTMLElement);
      const hoverCalls: Array<string | null> = [];
      const onHoverSkeleton = (id: string | null) => {
        hoverCalls.push(id);
      };
      const withOwner = buildCryptMap(
        REPLAY_STAGE_MULTI_TASK_EVENTS,
        REPLAY_STAGE_MULTI_TASK_EVENTS.length
      );
      const withoutOwner = {
        ...withOwner,
        edges: withOwner.edges.filter(
          (e) => e.kind !== "waiting" && e.from !== "owner" && e.to !== "owner"
        ),
      };
      try {
        await React.act(async () => {
          root.render(
            <CryptMap
              map={withOwner}
              hoveredSkeletonId="owner"
              onHoverSkeleton={onHoverSkeleton}
            />
          );
        });
        const marker = container.findByTestId("crypt-needs-you-marker");
        assert.ok(marker, "the marker renders while owner edges exist");
        // Attribute the hover to the marker itself (pointer, then focus entered
        // it), matching a real CryptMap-only hover.
        await React.act(async () => {
          marker!.dispatchEvent(makeEvent("mouseover", marker));
          marker!.dispatchEvent(makeEvent("focusin", marker));
        });
        hoverCalls.length = 0;

        await React.act(async () => {
          root.render(
            <CryptMap
              map={withoutOwner}
              hoveredSkeletonId="owner"
              onHoverSkeleton={onHoverSkeleton}
            />
          );
        });
        assert.equal(
          container.findByTestId("crypt-needs-you-marker"),
          null,
          "the marker unmounts once no owner/waiting edges remain"
        );
        assert.ok(
          hoverCalls.includes(null),
          "CryptMap clears a marker-born owner hover when the marker unmounts"
        );
      } finally {
        await React.act(async () => {
          root.unmount();
        });
      }
    });
  });

  it("CryptMap keeps a ChannelGraph-born owner hover when the Needs-you marker unmounts", async () => {
    await withMountedEnv(async ({ container, createRoot }) => {
      const root = createRoot(container as unknown as HTMLElement);
      const hoverCalls: Array<string | null> = [];
      const onHoverSkeleton = (id: string | null) => {
        hoverCalls.push(id);
      };
      const withOwner = buildCryptMap(
        REPLAY_STAGE_MULTI_TASK_EVENTS,
        REPLAY_STAGE_MULTI_TASK_EVENTS.length
      );
      const withoutOwner = {
        ...withOwner,
        edges: withOwner.edges.filter(
          (e) => e.kind !== "waiting" && e.from !== "owner" && e.to !== "owner"
        ),
      };
      try {
        await React.act(async () => {
          root.render(
            <CryptMap
              map={withOwner}
              hoveredSkeletonId="owner"
              onHoverSkeleton={onHoverSkeleton}
            />
          );
        });
        assert.ok(
          container.findByTestId("crypt-needs-you-marker"),
          "the marker renders while owner edges exist"
        );
        // The "owner" hover arrived from the ChannelGraph's always-visible "You"
        // node (never the marker), so the marker unmount must leave it intact.
        hoverCalls.length = 0;

        await React.act(async () => {
          root.render(
            <CryptMap
              map={withoutOwner}
              hoveredSkeletonId="owner"
              onHoverSkeleton={onHoverSkeleton}
            />
          );
        });
        assert.equal(
          container.findByTestId("crypt-needs-you-marker"),
          null,
          "the marker unmounts once no owner/waiting edges remain"
        );
        assert.ok(
          !hoverCalls.includes(null),
          "a ChannelGraph-born owner hover must survive the marker unmount"
        );
      } finally {
        await React.act(async () => {
          root.unmount();
        });
      }
    });
  });

  it("ReplayStage clears a stale owner pin once no waiting/owner edges remain", async () => {
    await withMountedEnv(async ({ container, createRoot }) => {
      const root = createRoot(container as unknown as HTMLElement);
      const events = REPLAY_STAGE_MULTI_TASK_EVENTS;
      const firstWaitingSeq =
        events.find((e) => e.kind === "approval.requested")?.seq ?? events.length;
      const withOwnerCursor = events.length;
      const withoutOwnerCursor = Math.max(0, firstWaitingSeq - 1);
      try {
        await React.act(async () => {
          root.render(
            <ReplayStage
              events={events}
              cursor={withOwnerCursor}
              onCursorChange={() => {}}
              defaultPinnedSkeletonId="owner"
            />
          );
        });
        assert.ok(
          container.findByTestId("replay-stage-pin-indicator"),
          "the owner pin is held while a waiting edge anchors the marker"
        );

        await React.act(async () => {
          root.render(
            <ReplayStage
              events={events}
              cursor={withoutOwnerCursor}
              onCursorChange={() => {}}
              defaultPinnedSkeletonId="owner"
            />
          );
        });
        assert.equal(
          container.findByTestId("replay-stage-pin-indicator"),
          null,
          "the stale owner pin clears once no waiting/owner edges remain"
        );
        assert.equal(
          container
            .findByTestId("replay-stage")!
            .getAttribute("data-pinned-skeleton"),
          "",
          "the stage reports no pinned skeleton after clearing"
        );
      } finally {
        await React.act(async () => {
          root.unmount();
        });
      }
    });
  });

  it("clears a default owner pin on mount when the run has no owner edges yet", async () => {
    await withMountedEnv(async ({ container, createRoot }) => {
      const root = createRoot(container as unknown as HTMLElement);
      const events = REPLAY_STAGE_MULTI_TASK_EVENTS;
      const firstWaitingSeq =
        events.find((e) => e.kind === "approval.requested")?.seq ?? events.length;
      const withoutOwnerCursor = Math.max(0, firstWaitingSeq - 1);
      try {
        await React.act(async () => {
          root.render(
            <ReplayStage
              events={events}
              cursor={withoutOwnerCursor}
              onCursorChange={() => {}}
              defaultPinnedSkeletonId="owner"
            />
          );
        });
        assert.equal(
          container.findByTestId("replay-stage-pin-indicator"),
          null,
          "an unanchored default owner pin is validated and cleared on mount"
        );
        assert.equal(
          container.findByTestId("replay-stage")!.getAttribute("data-pinned-skeleton"),
          "",
          "the stage reports no pinned skeleton after clearing"
        );
      } finally {
        await React.act(async () => {
          root.unmount();
        });
      }
    });
  });

  it("keeps a ChannelGraph-born owner pin when the CryptMap loses its owner edges", async () => {
    await withMountedEnv(async ({ makeEvent, container, createRoot }) => {
      const root = createRoot(container as unknown as HTMLElement);
      const events = REPLAY_STAGE_MULTI_TASK_EVENTS;
      const firstWaitingSeq =
        events.find((e) => e.kind === "approval.requested")?.seq ?? events.length;
      const withOwnerCursor = events.length;
      const withoutOwnerCursor = Math.max(0, firstWaitingSeq - 1);
      try {
        await React.act(async () => {
          root.render(
            <ReplayStage
              events={events}
              cursor={withOwnerCursor}
              onCursorChange={() => {}}
            />
          );
        });
        const youNode = container.findByTestId("channel-node-owner");
        assert.ok(youNode, "the ChannelGraph You node is always visible");
        await React.act(async () => {
          youNode!.dispatchEvent(makeEvent("click", youNode));
        });
        assert.ok(
          container.findByTestId("replay-stage-pin-indicator"),
          "clicking the ChannelGraph You node pins owner"
        );
        assert.equal(
          container.findByTestId("replay-stage")!.getAttribute("data-pinned-skeleton"),
          "owner"
        );

        // Move the cursor where no owner/waiting edges remain: the CryptMap
        // marker vanishes, but the ChannelGraph You node does not, so the pin
        // must hold rather than dangling-clear.
        await React.act(async () => {
          root.render(
            <ReplayStage
              events={events}
              cursor={withoutOwnerCursor}
              onCursorChange={() => {}}
            />
          );
        });
        assert.ok(
          container.findByTestId("replay-stage-pin-indicator"),
          "the ChannelGraph-born owner pin survives losing the CryptMap marker"
        );
        assert.equal(
          container.findByTestId("replay-stage")!.getAttribute("data-pinned-skeleton"),
          "owner"
        );
      } finally {
        await React.act(async () => {
          root.unmount();
        });
      }
    });
  });

  it("surfaces replay-ended-state above Event log with banner next-step CTA and snappy stage transitions", () => {
    const html = render(
      <ReplayPlayer
        runId="run-next-step"
        initialEvents={REPLAY_STAGE_MULTI_TASK_EVENTS.map((ev) => ({
          seq: ev.seq,
          ts: ev.ts ?? 1700000000000 + ev.seq * 1000,
          runId: "run-next-step",
          kind: ev.kind,
          actor: ev.actor ?? "necromancer",
          data: { refs: [], ...(ev.data ?? {}) },
        }))}
      />
    );
    const endedIdx = html.indexOf('data-testid="replay-ended-state"');
    const logIdx = html.indexOf("Event log");
    assert.ok(
      endedIdx !== -1 && logIdx !== -1 && endedIdx < logIdx,
      "replay-ended-state appears above Event log"
    );
    assert.ok(html.includes('data-testid="replay-banner-next-relic"'));
    assert.ok(html.includes("/runs/run-next-step/relic"));

    const motionCss = readSource("styles/motion.css");
    const vtStart = motionCss.indexOf("/* View transitions between stages");
    const vtEnd = motionCss.indexOf("/* Scroll reveal", vtStart);
    assert.ok(
      vtStart !== -1 && vtEnd > vtStart,
      "the view-transition block is present in styles/motion.css"
    );
    const vtSection = motionCss.slice(vtStart, vtEnd);
    assert.ok(vtSection.includes("vt-out 90ms"), "vt-out plays at 90ms");
    assert.ok(
      vtSection.includes("vt-in 130ms var(--ease-out) both"),
      "vt-in plays at 130ms with ease-out"
    );
    assert.ok(
      !vtSection.includes("120ms"),
      "ViewTransition stage cross-fade must enforce zero delay (no 120ms)"
    );
  });
  it("keeps a controlled cursor put when isFollowingLive is false and the event list grows", async () => {
    await withMountedEnv(async ({ container, createRoot }) => {
      const root = createRoot(container as unknown as HTMLElement);
      const baseEvents = REPLAY_STAGE_MULTI_TASK_EVENTS.slice(0, 3);
      const grownEvents = REPLAY_STAGE_MULTI_TASK_EVENTS.slice(0, 5);
      try {
        await React.act(async () => {
          root.render(
            <ReplayStage
              events={baseEvents}
              cursor={0}
              onCursorChange={() => {}}
              isFollowingLive={false}
            />
          );
        });
        const readout = container.findByTestId("timeline-readout");
        assert.ok(readout, "the timeline readout renders");
        assert.ok(
          readout!.textContent.includes(`0 of ${baseEvents.length}`),
          "the controlled cursor starts at 0"
        );

        // New events stream in; a controlled cursor must never be yanked to the
        // live tail by the stage's own auto-follow.
        await React.act(async () => {
          root.render(
            <ReplayStage
              events={grownEvents}
              cursor={0}
              onCursorChange={() => {}}
              isFollowingLive={false}
            />
          );
        });
        const readoutAfter = container.findByTestId("timeline-readout");
        assert.ok(
          readoutAfter!.textContent.includes(`0 of ${grownEvents.length}`),
          "a controlled cursor with isFollowingLive={false} must not jump to the newest event"
        );
      } finally {
        await React.act(async () => {
          root.unmount();
        });
      }
    });
  });

});
