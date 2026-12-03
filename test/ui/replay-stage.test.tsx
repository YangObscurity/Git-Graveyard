import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import {
  Timeline,
  handleTimelineKeyDown,
} from "@/components/replay/Timeline";
import { EventPanel } from "@/components/replay/EventPanel";
import { ReplayStage } from "@/components/replay/ReplayStage";
import { buildCryptMap } from "@/lib/ui/crypt-map-model";
import { formatReplayReadout } from "@/lib/ui/replay-clock";
import { REPLAY_STAGE_MULTI_TASK_EVENTS } from "@/lib/debug/ui-fixtures";

function render(el: React.ReactElement): string {
  return renderToStaticMarkup(el);
}

describe("Timeline component & keyboard controls", () => {
  it("renders readout matching formatReplayReadout outside aria-live and announces discrete step in aria-live='polite'", () => {
    const events = REPLAY_STAGE_MULTI_TASK_EVENTS;
    const cursor = 5;
    const html = render(
      <Timeline
        events={events}
        cursor={cursor}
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

    const expectedReadout = formatReplayReadout(events, cursor);
    assert.ok(html.includes('data-testid="timeline-readout"'));
    assert.ok(html.includes(expectedReadout));
    assert.ok(html.includes('data-testid="timeline-status-announcement"'));
    assert.ok(html.includes('aria-live="polite"'));
    assert.ok(html.includes('data-testid="timeline-live"'));

    // Readout element containing elapsed time must NOT carry aria-live (Req 46.8).
    const readoutMatch = html.match(/<div[^>]*data-testid="timeline-readout"[^>]*>/);
    assert.ok(readoutMatch);
    assert.ok(!readoutMatch[0].includes("aria-live"));
  });

  it("handles ArrowRight, ArrowLeft, Home, End, and Space keyboard controls", () => {
    let cursor = 2;
    let playing = false;

    const ctx = {
      get cursor() {
        return cursor;
      },
      total: 10,
      onCursorChange: (next: number) => {
        cursor = next;
      },
      onTogglePlay: () => {
        playing = !playing;
      },
    };

    assert.equal(handleTimelineKeyDown({ key: "ArrowRight" }, ctx), true);
    assert.equal(cursor, 3);

    assert.equal(handleTimelineKeyDown({ key: "ArrowLeft" }, ctx), true);
    assert.equal(cursor, 2);

    assert.equal(handleTimelineKeyDown({ key: "End" }, ctx), true);
    assert.equal(cursor, 10);

    assert.equal(handleTimelineKeyDown({ key: "Home" }, ctx), true);
    assert.equal(cursor, 0);

    assert.equal(handleTimelineKeyDown({ key: " ", code: "Space" }, ctx), true);
    assert.equal(playing, true);

    // Does not hijack Space when focused on a native button
    assert.equal(
      handleTimelineKeyDown(
        { key: " ", code: "Space", target: { tagName: "BUTTON" } },
        ctx
      ),
      false
    );
    assert.equal(playing, true);
  });
});

describe("EventPanel component", () => {
  it("renders actor -> target header, UTC timestamp, and safe preformatted bodyMarkdown", () => {
    const map = buildCryptMap(REPLAY_STAGE_MULTI_TASK_EVENTS, 11);
    const html = render(<EventPanel current={map.current} />);

    assert.ok(html.includes('data-testid="event-panel-header"'));
    assert.ok(html.includes("bonesetter"));
    assert.ok(html.includes("UTC"));
    assert.ok(html.includes("<pre"));
    assert.ok(html.includes("Lockfile regenerated"));
  });
});

describe("ReplayStage component", () => {
  it("renders no animation classes when reducedMotion is true", () => {
    const html = render(
      <ReplayStage
        events={REPLAY_STAGE_MULTI_TASK_EVENTS}
        reducedMotion={true}
        autoplayIntro={false}
      />
    );

    assert.ok(html.includes('data-reduced-motion="true"'));
    assert.ok(!html.includes("crypt-altar--bump"));
    assert.ok(!html.includes("crypt-plot--running-glow"));
    assert.ok(!html.includes("crypt-plot--merge-draw"));
    assert.ok(!html.includes("crypt-edge-waiting--animated"));
    assert.ok(!html.includes("crypt-pulse-dot"));
  });

  it("highlights the same skeleton across CryptMap, ChannelGraph, and Roster", () => {
    const html = render(
      <ReplayStage
        events={REPLAY_STAGE_MULTI_TASK_EVENTS}
        reducedMotion={true}
        defaultHoveredSkeletonId="skel-T2-02"
      />
    );

    // CryptMap resident highlighted
    assert.match(
      html,
      /data-testid="crypt-resident-skel-T2-02"[^>]*data-highlighted="true"/
    );
    // ChannelGraph node highlighted
    assert.match(
      html,
      /data-testid="channel-node-skel-T2-02"[^>]*data-highlighted="true"/
    );
    // Roster row highlighted
    assert.match(
      html,
      /data-testid="roster-row-skel-T2-02"[^>]*data-highlighted="true"/
    );
  });
});

describe("ReplayStage layout slots & pin bar height stability (WP-UI-POLISH-B)", () => {
  it("omits the Timeline deck when hideTimeline is set and the EventPanel when hideEventPanel is set", () => {
    const hidden = render(
      <ReplayStage
        events={REPLAY_STAGE_MULTI_TASK_EVENTS}
        reducedMotion={true}
        hideTimeline
        hideEventPanel
      />
    );
    assert.ok(!hidden.includes('data-testid="replay-timeline"'), "hideTimeline drops the Timeline");
    assert.ok(!hidden.includes('data-testid="event-panel-header"'), "hideEventPanel drops the EventPanel");

    const defaults = render(
      <ReplayStage events={REPLAY_STAGE_MULTI_TASK_EVENTS} reducedMotion={true} />
    );
    assert.ok(defaults.includes('data-testid="replay-timeline"'));
    assert.ok(defaults.includes('data-testid="event-panel-header"'));
  });

  it("renders afterPanesSlot after CryptMap/ChannelGraph and before Timeline, EventPanel and Roster", () => {
    const html = render(
      <ReplayStage
        events={REPLAY_STAGE_MULTI_TASK_EVENTS}
        reducedMotion={true}
        afterPanesSlot={<div data-testid="after-panes-slot">workspace</div>}
      />
    );

    const panesIdx = html.indexOf("replay-stage-panes");
    const cryptIdx = html.indexOf('data-testid="crypt-map"');
    const channelIdx = html.indexOf('data-testid="channel-graph"');
    const slotIdx = html.indexOf('data-testid="after-panes-slot"');
    const timelineIdx = html.indexOf('data-testid="replay-timeline"');
    const eventPanelIdx = html.indexOf('data-testid="event-panel"');
    const rosterIdx = html.indexOf('data-testid="roster-panel"');

    for (const [name, idx] of [
      ["replay-stage-panes", panesIdx],
      ["crypt-map", cryptIdx],
      ["channel-graph", channelIdx],
      ["after-panes-slot", slotIdx],
      ["replay-timeline", timelineIdx],
      ["event-panel", eventPanelIdx],
      ["roster-panel", rosterIdx],
    ] as const) {
      assert.ok(idx > -1, `${name} must render`);
    }

    assert.ok(panesIdx < cryptIdx && cryptIdx < channelIdx, "CryptMap precedes ChannelGraph inside the panes");
    assert.ok(channelIdx < slotIdx, "afterPanesSlot follows the maps");
    assert.ok(slotIdx < timelineIdx, "afterPanesSlot precedes the Timeline");
    assert.ok(slotIdx < eventPanelIdx, "afterPanesSlot precedes the EventPanel");
    assert.ok(slotIdx < rosterIdx, "afterPanesSlot precedes the Roster");
  });

  it("keeps the pin strip height-locked with min-h-[34px] and a compact Clear pin button", () => {
    const pinned = render(
      <ReplayStage
        events={REPLAY_STAGE_MULTI_TASK_EVENTS}
        reducedMotion={true}
        defaultPinnedSkeletonId="skel-T1-01"
      />
    );
    const idle = render(
      <ReplayStage events={REPLAY_STAGE_MULTI_TASK_EVENTS} reducedMotion={true} />
    );

    for (const html of [pinned, idle]) {
      assert.ok(html.includes("min-h-[34px]"), "the pin strip reserves a stable row height");
    }

    // Pinned state adds the Clear pin control without changing the row height.
    assert.ok(pinned.includes('data-testid="replay-stage-clear-pin"'));
    assert.ok(pinned.includes("py-0.5 leading-tight"), "the Clear pin button uses compact vertical sizing");
    assert.ok(idle.includes('data-testid="replay-stage-pin-hint"'));
  });
});
