import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { EventEnvelope } from "@/lib/events/types";
import { ReplayPlayer,
  computeNearestContainerScrollTop,
  scrollRowIntoLogContainer,
} from "@/components/ReplayPlayer";
import { ReplayStage } from "@/components/replay/ReplayStage";
import { CryptMap } from "@/components/crypt-map/CryptMap";
import { buildCryptMap } from "@/lib/ui/crypt-map-model";
import { REPLAY_STAGE_MULTI_TASK_EVENTS } from "@/lib/debug/ui-fixtures";
import { HistoryList, type HistoryRunItem } from "@/components/HistoryList";
import { formatRecentRunDate } from "@/components/RecentRuns";
import { AdminDashboard } from "@/components/AdminDashboard";
import { BuiltWithKiroView } from "@/components/BuiltWithKiroView";
import { BuiltWithKiroEvidence } from "@/components/BuiltWithKiroEvidence";
import type { EvidenceBundle } from "@/lib/evidence/evidence-service";

function render(el: React.ReactElement): string {
  return renderToStaticMarkup(el);
}

function makeEvent(seq: number, ts: number, kind = "skeleton.tool_call"): EventEnvelope {
  return {
    runId: "run-uxd-f",
    seq,
    ts,
    kind: kind as EventEnvelope["kind"],
    actor: "bonesetter",
    data: { refs: [] },
  };
}

describe("WP-UXD-F: ReplayPlayer shared grid, sticky transport bar, ended banner, and log scroll", () => {
  const events = [
    makeEvent(1, 1_700_000_001_000, "run.phase"),
    makeEvent(2, 1_700_000_002_000, "skeleton.raised"),
    makeEvent(3, 1_700_000_003_000, "run.done"),
  ];

  it("uses max-w-7xl container everywhere and merges Play 10s intro into the sticky transport bar", () => {
    const html = render(<ReplayPlayer runId="run-uxd-f" initialEvents={events} />);

    assert.ok(html.includes("mx-auto w-full max-w-7xl px-4 sm:px-6 lg:px-8"));
    assert.ok(!html.includes("max-w-[1600px]"));
    assert.ok(!html.includes("max-w-6xl"));

    const stagePanelIdx = html.indexOf('data-testid="replay-stage-panel"');
    const stageIdx = html.indexOf('data-testid="replay-stage"');
    const barIdx = html.indexOf('data-testid="replay-transport-bar"');
    const introIdx = html.indexOf('data-testid="replay-play-intro"');
    assert.ok(stagePanelIdx > -1 && stageIdx > stagePanelIdx);
    assert.ok(barIdx > -1 && introIdx > barIdx, "Play 10s intro sits inside sticky transport bar");
    assert.ok(
      !html.slice(stagePanelIdx, stageIdx).includes("replay-play-intro"),
      "no separate Play 10s intro chrome row above the stage"
    );

    const barHtml = html.slice(barIdx);
    assert.ok(barHtml.includes("sticky bottom-0"));
    assert.ok(barHtml.includes("min-h-14"));
    assert.ok(barHtml.includes('data-testid="replay-toggle-play"'));
    assert.ok(barHtml.includes('data-testid="replay-step-forward"'));
    assert.ok(barHtml.includes('data-testid="replay-speed-2x"'));
    assert.ok(barHtml.includes('aria-label="Replay timeline scrubber"'));
  });

  it("renders Run ended banner full container width and left-aligned", () => {
    const html = render(<ReplayPlayer runId="run-uxd-f" initialEvents={events} />);
    const endedMatch = html.match(/<div[^>]*data-testid="replay-ended-state"[^>]*>/);
    assert.ok(endedMatch);
    assert.ok(endedMatch[0].includes("w-full"));
    assert.ok(endedMatch[0].includes("text-left"));
  });

  it("scrolls active event row inside its own container without scrolling the page and adds bottom fade", () => {
    assert.equal(computeNearestContainerScrollTop(100, 300, 150, 80, 32), null);
    assert.equal(computeNearestContainerScrollTop(100, 300, 40, 80, 32), 32);
    assert.equal(computeNearestContainerScrollTop(100, 300, 380, 80, 32), 192);

    const calls: Array<{ top: number; behavior: ScrollBehavior }> = [];
    const fakeContainer = {
      scrollTop: 0,
      clientHeight: 360,
      getBoundingClientRect: () => ({ top: 100, height: 360 }),
      scrollTo: (opts: { top: number; behavior: ScrollBehavior }) => {
        calls.push(opts);
        fakeContainer.scrollTop = opts.top;
      },
    } as unknown as HTMLElement;
    const fakeRow = {
      getBoundingClientRect: () => ({ top: 620, height: 90 }),
    } as unknown as HTMLElement;

    const scrolled = scrollRowIntoLogContainer(fakeContainer, fakeRow, "smooth", 32);
    assert.equal(scrolled, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].behavior, "smooth");
    // Row top relative to container is 520, bottom is 610 -> 610 - 360 + 32 = 282
    assert.equal(calls[0].top, 282);

    const html = render(<ReplayPlayer runId="run-uxd-f" initialEvents={events} />);
    assert.ok(html.includes('data-testid="replay-log-fade"'));
  });

  it("wraps CryptMap header controls and ReplayStage pin indicator safely without clipping", () => {
    const map = buildCryptMap(
      REPLAY_STAGE_MULTI_TASK_EVENTS,
      REPLAY_STAGE_MULTI_TASK_EVENTS.length
    );
    const mapHtml = render(
      <CryptMap
        map={map}
        headerPinSlot={
          <div
            data-testid="replay-stage-pin-indicator"
            className="flex flex-wrap items-center gap-2 text-xs font-mono min-w-0 max-w-full"
          >
            <span className="min-w-0 max-w-full sm:max-w-[180px] truncate">
              Pinned: very-long-skeleton-id
            </span>
          </div>
        }
      />
    );
    assert.ok(mapHtml.includes("flex flex-wrap items-center gap-2 min-w-0 max-w-full"));

    const stageHtml = render(
      <ReplayStage
        events={REPLAY_STAGE_MULTI_TASK_EVENTS}
        reducedMotion
        defaultPinnedSkeletonId="skel-very-long-id"
      />
    );
    const pinIndicatorTag = stageHtml.match(
      /<div[^>]*data-testid="replay-stage-pin-indicator"[^>]*>/
    );
    assert.ok(pinIndicatorTag, "ReplayStage renders its own pin indicator");
    assert.ok(pinIndicatorTag[0].includes("flex-wrap"));
    assert.ok(pinIndicatorTag[0].includes("min-w-0"));
    assert.ok(pinIndicatorTag[0].includes("max-w-full"));
  });
});

describe("WP-UXD-F: HistoryList shared date, no Recorded run pill, and Details disclosure", () => {
  const run: HistoryRunItem = {
    runId: "live-pyfin-replan5-haiku55",
    repository: "owner/pyfin",
    sha: "1234567890",
    isPublished: true,
    outcome: "resurrected",
    date: "2026-11-29T07:07:25.253Z",
    engineVersion: "7f5f8996aad6",
  };

  it("formats date with shared formatRecentRunDate, drops Recorded run pill, and tucks id/engine inside collapsed Details", () => {
    const html = render(<HistoryList initialRuns={[run]} />);
    const expectedDate = formatRecentRunDate({ date: run.date }).label;

    assert.ok(html.includes(expectedDate));
    assert.ok(!html.includes("2026-11-29T07:07:25.253Z<"));
    assert.ok(!html.includes('data-testid="recorded-run-label"'));

    const detailsMatch = html.match(
      /<details[^>]*data-testid="history-run-details-live-pyfin-replan5-haiku55"[^>]*>/
    );
    assert.ok(detailsMatch, "Details disclosure renders");
    assert.ok(!/\bopen\b/.test(detailsMatch[0]), "Details disclosure is collapsed by default");

    const detailsStart = html.indexOf('data-testid="history-run-details-live-pyfin-replan5-haiku55"');
    const idIdx = html.indexOf('data-testid="history-run-id"');
    const engineIdx = html.indexOf('data-testid="history-run-engine"');
    assert.ok(idIdx > detailsStart, "run id sits inside Details disclosure");
    assert.ok(engineIdx > detailsStart, "engine version sits inside Details disclosure");
  });
});

describe("WP-UXD-F: AdminDashboard login card", () => {
  it("removes redundant ADMIN eyebrow and keeps single-line footnote", () => {
    const html = render(<AdminDashboard authenticated={false} />);
    assert.ok(html.includes("Admin sign-in"));
    assert.ok(!html.includes(">ADMIN<"));
    assert.ok(html.includes("Verified on the server; never stored in the page."));
  });
});

describe("WP-UXD-F: BuiltWithKiroView and BuiltWithKiroEvidence polish", () => {
  const bundle: EvidenceBundle = {
    build: {
      schemaVersion: "v1",
      generatedFromSha: "abc1234",
      specs: [{ name: "resurrection", path: ".kiro/specs/resurrection/design.md" }],
      steering: [{ name: "style", path: ".kiro/steering/style.md", inclusion: "always" }],
      hooks: [{ name: "lint", trigger: "pre-commit" }],
      agents: [
        {
          path: "lib/agents/templates/bonesetter.md",
          name: "bonesetter",
          description: "Fixes failing builds",
          tools: ["fs_read"],
          excludedTools: ["web_search"],
          permissions: [
            { capability: "fs_read", effect: "allow" },
            { capability: "shell", effect: "deny" },
          ],
        },
      ],
      commitLinks: [],
    },
    recentRuns: [],
  };

  it("renders allow chips emerald and deny chips neutral grey (not crimson)", () => {
    const html = render(<BuiltWithKiroEvidence bundle={bundle} />);
    const allowMatch = html.match(/<span[^>]*data-ui-element="status-pill"[^>]*>[\s\S]*?fs_read:allow[\s\S]*?<\/span><\/span>/);
    const denyMatch = html.match(/<span[^>]*data-ui-element="status-pill"[^>]*>[\s\S]*?shell:deny[\s\S]*?<\/span><\/span>/);
    assert.ok(allowMatch && allowMatch[0].includes('data-ui-variant="emerald"'));
    assert.ok(denyMatch && denyMatch[0].includes('data-ui-variant="neutral"'));
    assert.ok(!html.includes('data-ui-variant="crimson"'));
  });

  it("removes duplicate h2, drops numbered uppercase section headings, and uses 13px sans body", () => {
    const html = render(<BuiltWithKiroView bundle={bundle} />);
    assert.ok(html.includes("How Kiro built and runs this"));
    assert.ok(!html.includes("How Kiro built and ran Git-Graveyard"));
    assert.ok(!html.includes("01 ·"));
    assert.ok(!html.includes("04 ·"));
    assert.ok(!html.includes("uppercase tracking-[0.16em]"));
    assert.ok(html.includes("text-[13px]"));
  });
});
