/**
 * UX stage-flow guidance: the unified StageActionBar plus the per-stage wiring
 * of its step label, status sentence and Next Step CTA.
 *
 * Rendered with renderToStaticMarkup (no DOM, no network). The ready/adopted
 * states are reached through the initial props each screen exposes, and phase
 * transitions are driven by the run's own event log.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import {
  StageActionBar,
  type StageActionBarTone,
  type StageActionBarProps,
} from "@/components/ui/StageActionBar";
import { TombstoneView } from "@/components/TombstoneView";
import { ExhumeView } from "@/components/ExhumeView";
import { PactEditor } from "@/components/PactEditor";
import { LegionDashboard } from "@/components/LegionDashboard";
import { LegionRunHeader } from "@/components/LegionRunHeader";
import { ReliquaryView } from "@/components/ReliquaryView";
import type { AutopsyResult } from "@/lib/grimoire/autopsy";
import type { PactTask } from "@/lib/pact/pact-parser";
import { routes } from "@/lib/ui/run-routes";
import type { RunEvent } from "@/lib/ui/run-model";

function render(el: React.ReactElement): string {
  return renderToStaticMarkup(el);
}

function makeAutopsy(overrides: Partial<AutopsyResult> = {}): AutopsyResult {
  const base = {
    status: "dead",
    reasons: ["archived"],
    deadReasons: ["archived"],
    cause: "Repository is archived.",
    lastWords: "final commit",
    lastWordsRaw: "final commit",
    lastWordsEscaped: "final commit",
    escapedLastWords: "final commit",
    lifespanYears: 3,
    yearsDead: 1,
    asOf: "2024-11-15T12:00:00.000Z",
    receipts: [],
    signalChips: { M1: [], M2: [], M3: [], M4: [], M5: [], M6: [] },
    chipsByRule: { M1: [], M2: [], M3: [], M4: [], M5: [], M6: [] },
    chips: [],
    groupedChips: [],
    fullName: "octocat/legacy",
    full_name: "octocat/legacy",
    defaultBranch: "main",
    default_branch: "main",
    sha: "abcdef1234567",
    stars: 10,
    forks: 2,
    languages: ["JavaScript"],
    disclaimer: "Instant verdict is rule-based and has not run your code.",
    verdict: {
      status: "dead",
      deadReasons: ["archived"],
      reasons: ["archived"],
      lifespanYears: 3,
      yearsDead: 1,
      asOf: "2024-11-15T12:00:00.000Z",
    },
  } as unknown as AutopsyResult;
  return { ...base, ...overrides };
}

function makeTasks(): PactTask[] {
  return [
    {
      id: "T1",
      title: "Fix npm test crash",
      role: "soul-stitcher",
      dependencies: [],
      depends: [],
      dependsOn: [],
      files: ["lib/index.js"],
      filesInScope: ["lib/index.js"],
      acceptanceCommand: "npm test",
      accept: "npm test",
      hard: false,
      hardFlag: false,
      hardRaw: "no",
      rules: ["M1"],
      ruleIds: ["M1"],
      line: 1,
    },
  ];
}

function legionEvent(
  partial: Partial<RunEvent> & { kind: string; seq: number }
): RunEvent {
  return {
    ts: 1_000 + partial.seq * 1000,
    actor: "system",
    data: {},
    ...partial,
  } as RunEvent;
}

// ---------------------------------------------------------------------------
// 1. StageActionBar: unit rendering + tones
// ---------------------------------------------------------------------------

describe("StageActionBar rendering", () => {
  const tones: StageActionBarTone[] = ["purple", "emerald", "amber", "neutral"];
  const accents: Record<StageActionBarTone, string> = {
    emerald: "--state-risen-border",
    amber: "--arcane-amber-border",
    purple: "--spectral-violet-border",
    neutral: "--border-engraved",
  };

  it("renders the step badge, the one-sentence status and both clusters", () => {
    const html = render(
      <StageActionBar
        testId="stage-bar"
        stepLabel="Step 2 of 5 · Tombstone"
        statusText="Autopsy complete. Inspect signals below."
        tone="emerald"
        primaryAction={
          <a href="#exhume-section" className="crypt-btn-primary">
            Next
          </a>
        }
        secondaryAction={
          <a href="/replay" className="crypt-btn-ghost">
            Watch
          </a>
        }
      />
    );
    assert.ok(html.includes('data-testid="stage-bar"'));
    assert.ok(html.includes('data-ui-element="stage-action-bar"'));
    assert.ok(html.includes('data-ui-variant="emerald"'));
    assert.ok(html.includes("Tombstone"));
    assert.ok(!html.includes("Step 2 of 5"));
    assert.ok(html.includes("Autopsy complete. Inspect signals below."));
    assert.ok(html.includes('href="#exhume-section"'));
    assert.ok(html.includes('href="/replay"'));
    assert.ok(html.includes("crypt-panel-engraved"));
    assert.ok(html.includes("crypt-btn-primary"));
    assert.ok(html.includes("crypt-btn-ghost"));
  });

  it("matches each tone to its left accent rail and badge colours", () => {
    for (const tone of tones) {
      const html = render(
        <StageActionBar stepLabel="Step 4 of 5" statusText="Working." tone={tone} />
      );
      assert.ok(html.includes(`data-ui-variant="${tone}"`), `variant ${tone}`);
      assert.ok(
        html.includes(accents[tone]),
        `${tone} must use its tone-matched accent`
      );
    }
  });

  it("defaults to the neutral tone and renders without any action", () => {
    const props: StageActionBarProps = {
      stepLabel: "Step 1 of 5 · Gate",
      statusText: "Nothing to do here.",
    };
    const html = render(<StageActionBar {...props} />);
    assert.ok(html.includes('data-ui-variant="neutral"'));
    assert.ok(html.includes("Nothing to do here."));
    assert.ok(html.includes("crypt-panel-engraved"));
    // A bar with no action must not invent a CTA.
    assert.ok(!html.includes("crypt-btn-primary"));
    assert.ok(!html.includes("crypt-btn-ghost"));
  });
});

// ---------------------------------------------------------------------------
// 2. TombstoneView & ExhumeView: the Step 2 hand-off
// ---------------------------------------------------------------------------

describe("TombstoneView -> Exhume Step 2 guidance", () => {
  it("anchors the tombstone Next Step to the Exhume section", () => {
    const html = render(
      <TombstoneView
        owner="octocat"
        repo="legacy"
        initialAutopsy={makeAutopsy()}
      />
    );
    assert.ok(html.includes('data-testid="tombstone-next-step"'));
    assert.ok(html.includes('href="#exhume-section"'));
    assert.ok(html.includes("Next: Exhume repo"));
    assert.ok(html.includes("Watch Replay"));
    assert.ok(html.includes("Tombstone"));
    assert.ok(!html.includes("Step 2 of 5"));
    // The anchor must resolve to a real target on the page.
    assert.ok(html.includes('id="exhume-section"'));
  });

  it("switches to the amber follow-progress copy once a run is attached", () => {
    const html = render(
      <TombstoneView
        owner="octocat"
        repo="legacy"
        initialAutopsy={makeAutopsy()}
        searchParams={{ run: "run-attached" }}
      />
    );
    assert.ok(html.includes('data-testid="tombstone-next-step"'));
    assert.ok(
      html.includes("Autopsy complete. Follow live Exhume progress below.")
    );
    assert.ok(html.includes("Jump to Exhume progress"));
  });

  it("gives ExhumeView its own #exhume-section anchor", () => {
    const html = render(
      <ExhumeView repoUrl="https://github.com/octocat/legacy" sha="abcdef1" />
    );
    assert.ok(html.includes('data-testid="exhume-section"'));
    assert.ok(html.includes('id="exhume-section"'));
  });

  it("offsets the #exhume-section anchor so a jump clears the sticky header", () => {
    const html = render(
      <ExhumeView repoUrl="https://github.com/octocat/legacy" sha="abcdef1" />
    );
    const tag = /<section[^>]*id="exhume-section"[^>]*>/.exec(html);
    assert.ok(tag, "the exhume section renders");
    assert.ok(
      tag![0].includes("scroll-mt-24"),
      "#exhume-section must carry scroll-mt-24 so the anchor never lands beneath the sticky header"
    );
  });
});

// ---------------------------------------------------------------------------
// 3. PactEditor: Step 3 review + approved states
// ---------------------------------------------------------------------------

describe("PactEditor Step 3 guidance", () => {
  it("wires the editable review bar to the approve action", () => {
    const html = render(
      <PactEditor
        runId="run-pact-review"
        initialData={{
          pactVersion: 1,
          phase: "pact_review",
          status: "ready",
          tasks: makeTasks(),
          markdown: "# Tasks",
        }}
      />
    );
    assert.ok(html.includes('data-testid="pact-next-step"'));
    assert.ok(html.includes("Review Pact"));
    assert.ok(!html.includes("Step 3 of 5"));
    assert.ok(
      html.includes(
        "Review or edit planned tasks below, then seal the Pact to launch the Legion."
      )
    );
    assert.ok(html.includes('data-testid="pact-topbar-approve"'));
    assert.ok(html.includes("Next: Seal &amp; Approve Pact"));
    // The original approve control stays intact below.
    assert.ok(html.includes('data-testid="pact-btn-approve"'));
  });

  it("shows the approved emerald bar once the Pact is sealed", () => {
    const html = render(
      <PactEditor
        runId="run-pact-approved"
        initialData={{
          pactVersion: 2,
          phase: "legion",
          status: "approved",
          tasks: makeTasks(),
          markdown: "# Tasks",
        }}
      />
    );
    assert.ok(html.includes('data-testid="pact-next-step"'));
    assert.ok(html.includes("Pact Approved"));
    assert.ok(!html.includes("Step 3 of 5"));
    assert.ok(
      html.includes(
        "The repair Pact is sealed. Continue to the Legion to watch Skeletons execute it."
      )
    );
    assert.ok(html.includes("Continue to Legion"));
    assert.ok(html.includes(`href="${routes.legion("run-pact-approved")}"`));
    // The pre-existing continue link remains below, untouched.
    assert.ok(html.includes('data-testid="pact-continue-to-legion"'));
  });

  it("never offers Continue to Legion once the run is done", () => {
    const html = render(
      <PactEditor
        runId="run-pact-done"
        initialData={{
          pactVersion: 3,
          phase: "done",
          status: "approved",
          tasks: makeTasks(),
          markdown: "# Tasks",
        }}
      />
    );
    assert.ok(html.includes('data-testid="pact-run-done-notice"'));
    assert.ok(html.includes("Open the Reliquary"));
    assert.ok(
      !html.includes("Continue to Legion"),
      "the done phase must not contradict the pact-run-done-notice"
    );
    assert.ok(
      !html.includes('data-testid="pact-next-step"'),
      "no StageActionBar step bar should render for a finished run"
    );
  });
});

// ---------------------------------------------------------------------------
// 4. LegionDashboard: Step 4 running + done ordering
// ---------------------------------------------------------------------------

describe("LegionDashboard Step 4 guidance", () => {
  it("renders the Legion Active bar while running with nothing to decide", () => {
    const html = render(
      <LegionDashboard
        runId="run-legion-live"
        initialEvents={[
          legionEvent({ kind: "run.phase", seq: 1, data: { phase: "legion" } }),
        ]}
      />
    );
    assert.ok(html.includes('data-testid="legion-next-step"'));
    assert.ok(html.includes("Legion Active"));
    assert.ok(!html.includes("Step 4 of 5"));
    assert.ok(
      html.includes(
        "Skeletons are repairing the repository in an isolated sandbox. No action needed right now."
      )
    );
  });

  it("escalates to the amber Action Needed bar with a jump CTA", () => {
    const html = render(
      <LegionDashboard
        runId="run-legion-attn"
        initialEvents={[
          legionEvent({ kind: "run.phase", seq: 1, data: { phase: "legion" } }),
          legionEvent({
            kind: "approval.requested",
            seq: 2,
            skeletonId: "sk-1",
            data: { approvalId: "ap-1", argv: ["npm", "test"] },
          }),
        ]}
      />
    );
    assert.ok(html.includes('data-testid="legion-next-step"'));
    assert.ok(html.includes("Action Needed"));
    assert.ok(!html.includes("Step 4 of 5"));
    assert.ok(html.includes("1 pending item"));
    assert.ok(html.includes("Jump to Needs you"));
    // The existing inbox badge is preserved.
    assert.ok(html.includes('data-testid="legion-inbox-badge"'));
  });

  it("pins the done banner above the replay stage once the run finishes", () => {
    const html = render(
      <LegionDashboard
        runId="run-legion-done"
        initialEvents={[
          legionEvent({ kind: "run.phase", seq: 1, data: { phase: "legion" } }),
          legionEvent({
            kind: "task.state",
            seq: 2,
            data: { taskId: "T1", state: "done", dependencies: [] },
          }),
          legionEvent({
            kind: "run.done",
            seq: 3,
            data: { outcome: "resurrected" },
          }),
        ]}
      />
    );
    const bannerIndex = html.indexOf('data-testid="legion-done-banner"');
    const stageIndex = html.indexOf('data-testid="legion-stage"');
    assert.ok(bannerIndex > -1, "done banner must render");
    assert.ok(stageIndex > -1, "replay stage must render");
    assert.ok(
      bannerIndex < stageIndex,
      "the Reliquary CTA banner must come before the replay stage"
    );
    assert.ok(html.includes("Open the Reliquary"));
    // Once done, the running guidance bar is gone.
    assert.ok(!html.includes('data-testid="legion-next-step"'));
  });

  it("routes pact_review to the Pact instead of claiming Legion is active", () => {
    const html = render(
      <LegionDashboard
        runId="run-legion-pact"
        initialEvents={[
          legionEvent({ kind: "run.phase", seq: 1, data: { phase: "pact_review" } }),
        ]}
      />
    );
    assert.ok(html.includes('data-testid="legion-next-step"'));
    assert.ok(html.includes("Review Pact"));
    assert.ok(!html.includes("Step 3 of 5"));
    assert.ok(html.includes("Open the Pact →"));
    assert.ok(html.includes(`href="${routes.pact("run-legion-pact")}"`));
    assert.ok(
      !html.includes("Legion Active"),
      "pact_review must not advertise a running Legion"
    );
  });
});

// ---------------------------------------------------------------------------
// 5. ReliquaryView: Step 5 finish states
// ---------------------------------------------------------------------------

describe("ReliquaryView Step 5 guidance", () => {
  it("links the Step 5 bar to the replay and back to the Gate", () => {
    const html = render(
      <ReliquaryView runId="run-reliquary" outcome="resurrected" />
    );
    assert.ok(html.includes('data-testid="reliquary-next-step"'));
    assert.ok(html.includes("Reliquary"));
    assert.ok(!html.includes("Step 5 of 5"));
    assert.ok(
      html.includes(
        "Resurrection artifacts are ready. Review the diff, download patches, or watch the full replay."
      )
    );
    assert.ok(html.includes(`href="${routes.replay("run-reliquary")}"`));
    assert.ok(html.includes(`href="${routes.gate()}"`));
    assert.ok(html.includes("Watch Replay"));
    assert.ok(html.includes("Resurrect Another Repo"));
  });

  it("hands back to Legion while packing or with no outcome, then advertises the replay once settled", () => {
    const packingHtml = render(
      <ReliquaryView
        runId="run-reliquary-packing"
        owner="octocat"
        repo="legacy"
        packing={true}
      />
    );
    assert.ok(packingHtml.includes('data-testid="reliquary-next-step"'));
    assert.ok(packingHtml.includes("Packing Reliquary"));
    assert.ok(!packingHtml.includes("Step 5 of 5"));
    assert.ok(packingHtml.includes("Return to Legion"));
    assert.ok(
      packingHtml.includes(`href="${routes.legion("run-reliquary-packing")}"`)
    );
    assert.ok(
      !packingHtml.includes("Watch Replay"),
      "a still-packing Reliquary must not claim the replay is ready"
    );

    const emptyHtml = render(
      <ReliquaryView runId="run-reliquary-empty" owner="octocat" repo="legacy" />
    );
    assert.ok(emptyHtml.includes("Packing Reliquary"));
    assert.ok(!emptyHtml.includes("Step 5 of 5"));
    assert.ok(emptyHtml.includes("Return to Legion"));
    assert.ok(!emptyHtml.includes("Watch Replay"));

    const racedHtml = render(
      <ReliquaryView
        runId="run-reliquary-racing"
        owner="octocat"
        repo="legacy"
        outcome="resurrected"
        packing={true}
      />
    );
    assert.ok(racedHtml.includes("Packing Reliquary"));
    assert.ok(!racedHtml.includes("Step 5 of 5"));
    assert.ok(racedHtml.includes("Return to Legion"));
    assert.ok(
      !racedHtml.includes("Watch Replay"),
      "an outcome with packing still true must not advertise the replay"
    );
  });
});

// ---------------------------------------------------------------------------
// 6. WP-UI-POLISH-B: live collapsible header timeline + workspace below the maps
// ---------------------------------------------------------------------------

describe("LegionDashboard: workspace lifted below CryptMap & ChannelGraph", () => {
  it("places the interactive workspace inside the stage, after the maps and ahead of the roster", () => {
    const html = render(
      <LegionDashboard
        runId="run-guidance-layout"
        initialEvents={[
          legionEvent({ kind: "run.phase", seq: 1, data: { phase: "legion" } }),
          legionEvent({
            kind: "task.state",
            seq: 2,
            data: { taskId: "T1", state: "running", dependencies: [] },
          }),
          legionEvent({
            kind: "skeleton.raised",
            seq: 3,
            skeletonId: "sk-1",
            data: { role: "bonesetter", taskIds: ["T1"] },
          }),
        ]}
      />
    );

    const stageIdx = html.indexOf('data-testid="legion-stage"');
    const cryptIdx = html.indexOf('data-testid="crypt-map"');
    const channelIdx = html.indexOf('data-testid="channel-graph"');
    const controlsIdx = html.indexOf('data-ui-element="legion-controls"');
    const rosterIdx = html.indexOf('data-testid="roster-panel"');

    assert.ok(stageIdx > -1 && cryptIdx > -1 && channelIdx > -1 && controlsIdx > -1 && rosterIdx > -1);
    assert.ok(stageIdx < cryptIdx, "the maps stay inside the stage");
    assert.ok(cryptIdx < channelIdx, "CryptMap precedes ChannelGraph");
    assert.ok(channelIdx < controlsIdx, "Command Controls sit immediately below the maps");
    assert.ok(controlsIdx < rosterIdx, "Command Controls render ahead of the Roster");
  });

  it("keeps the collapsible header timeline collapsed by default", () => {
    const html = render(
      <LegionRunHeader
        runId="run-guidance-hdr"
        phase="legion"
        timelineToggle={{ open: false, onToggle: () => {} }}
        timelineSlot={<span data-testid="timeline-slot-body">TIMELINE-BODY</span>}
      />
    );
    assert.ok(
      /data-testid="legion-header-timeline-toggle"[^>]*aria-expanded="false"/.test(html)
    );
    assert.ok(!html.includes("timeline-slot-body"));
  });
});
