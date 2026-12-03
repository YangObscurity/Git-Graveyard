/**
 * Legion header copy must match the run state: a concluded run must not say it
 * "keeps going" or is waiting for a tool call, and "not reported" meters get a
 * one-line explanation.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { LegionRunHeader } from "@/components/LegionRunHeader";

function render(props: Partial<React.ComponentProps<typeof LegionRunHeader>> = {}) {
  return renderToStaticMarkup(
    <LegionRunHeader runId="run-1" phase="legion" {...props} />
  );
}

describe("LegionRunHeader: run state copy", () => {
  it("says the run keeps going while it is live", () => {
    const html = render({ phase: "legion" });

    assert.ok(html.includes("You can leave this page. The run keeps going."));
    assert.ok(html.includes("Now: Waiting for next tool call"));
  });

  it("says the run has ended once it is done", () => {
    const html = render({ phase: "done" });

    assert.ok(!html.includes("The run keeps going."));
    assert.ok(!html.includes("Waiting for next tool call"));
    assert.ok(html.includes("This run has ended."));
  });
});

describe("LegionRunHeader: not reported meters", () => {
  it("explains not reported when a cap or credits were not recorded", () => {
    const html = render({ toolCallsCap: null, wallClockCapMinutes: null, creditsUsed: null });

    assert.ok(html.includes("not reported"));
    assert.ok(html.includes("Credits are not reported by the CLI."));
  });

  it("shows no explanation when every value was recorded", () => {
    const html = render({
      toolCallsUsed: 3,
      toolCallsCap: 100,
      wallClockMinutes: 2,
      wallClockCapMinutes: 60,
      creditsUsed: 1,
      creditsCap: 10,
    });

    assert.ok(!html.includes("Credits are not reported by the CLI."));
  });
});

describe("LegionRunHeader: unified metric cards & collapsible timeline", () => {
  it("renders all five metric cards in the identical stacked min-h-[76px] layout", () => {
    const html = render({
      budgetPercent: 40,
      toolCallsUsed: 3,
      toolCallsCap: 100,
      wallClockMinutes: 2,
      wallClockCapMinutes: 60,
      creditsUsed: 1,
      creditsCap: 10,
    });

    for (const label of [
      "Run Clock",
      "Budget Meter",
      "Tool Calls Meter",
      "Wall Clock Meter",
      "Credits Meter",
    ]) {
      assert.ok(html.includes(label), `expected the ${label} card`);
    }

    // Every metric card shares the exact same unified class contract.
    assert.equal(
      (
        html.match(
          /crypt-well rounded-xl p-3 flex flex-col justify-between gap-2 min-h-\[76px\]/g
        ) ?? []
      ).length,
      5,
      "all five cards share the identical unified class string"
    );
    assert.equal(
      (html.match(/min-h-\[76px\]/g) ?? []).length,
      5,
      "all five metric cards carry min-h-[76px]"
    );

    // Label on top, value on a `block` bottom row (tabular, bold).
    assert.ok(
      (html.match(/text-xs uppercase tracking-wider block/g) ?? []).length >= 5,
      "each card renders a stacked label"
    );
    assert.ok(
      (html.match(/text-sm font-bold tabular-nums block/g) ?? []).length >= 5,
      "each card renders a stacked value row"
    );
  });

  it("keeps Wall Clock / Tool Calls values stacked even without a cap or progress bar", () => {
    const html = render({
      toolCallsUsed: 5,
      toolCallsCap: null,
      wallClockMinutes: 3,
      wallClockCapMinutes: null,
      creditsUsed: null,
      budgetPercents: { creditsPerRun: 25 },
    });

    assert.ok(html.includes(">5<"), "Tool Calls shows the bare usage value");
    assert.ok(html.includes(">3m<"), "Wall Clock shows the bare minutes value");
    assert.ok(
      (html.match(/min-h-\[76px\]/g) ?? []).length >= 3,
      "capless meters still use the unified card height"
    );
    assert.ok(html.includes("Credits Meter"));
  });

  it("locks both status wells to min-h-[54px] so toggling pending count never shifts height", () => {
    const idle = render({ pendingActionsCount: 0 });
    const busy = render({ pendingActionsCount: 2 });

    for (const html of [idle, busy]) {
      assert.equal(
        (html.match(/min-h-\[54px\]/g) ?? []).length,
        2,
        "both the [Now] and [You] wells are height-locked"
      );
      assert.ok(html.includes("[Now]"));
      assert.ok(html.includes("[You]"));
    }
  });

  it("renders the timeline toggle next to the counter and the slot only when open", () => {
    const noToggle = render({});
    assert.ok(
      !noToggle.includes('data-testid="legion-header-timeline-toggle"'),
      "no toggle button without the prop"
    );
    assert.ok(!noToggle.includes('data-testid="legion-header-timeline-slot"'));

    const slotNode = <span data-testid="timeline-slot-body">TIMELINE-BODY</span>;

    const collapsed = render({
      timelineToggle: { open: false, onToggle: () => {} },
      timelineSlot: slotNode,
    });
    assert.ok(
      collapsed.includes('data-testid="legion-header-timeline-toggle"'),
      "the toggle button renders"
    );
    assert.ok(collapsed.includes('aria-expanded="false"'));
    assert.ok(
      collapsed.includes("crypt-btn-ghost crypt-btn-sm rounded-lg text-xs"),
      "the toggle uses the ghost button contract"
    );
    assert.ok(
      !collapsed.includes('data-testid="legion-header-timeline-slot"'),
      "the slot stays collapsed"
    );
    assert.ok(!collapsed.includes("TIMELINE-BODY"));

    const expanded = render({
      timelineToggle: { open: true, onToggle: () => {} },
      timelineSlot: slotNode,
    });
    assert.ok(expanded.includes('aria-expanded="true"'));
    assert.ok(expanded.includes('data-testid="legion-header-timeline-slot"'));
    assert.ok(expanded.includes("TIMELINE-BODY"));
  });
});
