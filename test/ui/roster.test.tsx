import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { Roster } from "@/components/roster/Roster";
import {
  buildCryptMap,
  type CryptRoster,
  type NecromancerRow,
  type RosterRow,
} from "@/lib/ui/crypt-map-model";
import type { MascotState } from "@/components/ui/Mascot";
import { REPLAY_STAGE_MULTI_TASK_EVENTS } from "@/lib/debug/ui-fixtures";

function render(el: React.ReactElement): string {
  return renderToStaticMarkup(el);
}

describe("Roster component", () => {
  it("renders pinned Necromancer, all five groups matching the model counts, and 'Not reported' for null model ids", () => {
    const map = buildCryptMap(
      REPLAY_STAGE_MULTI_TASK_EVENTS,
      REPLAY_STAGE_MULTI_TASK_EVENTS.length
    );
    const html = render(<Roster roster={map.roster} />);

    // Pinned Necromancer has modelId: null -> "Not reported"
    assert.ok(html.includes('data-testid="roster-pinned"'));
    assert.ok(html.includes('data-testid="roster-row-necromancer"'));
    assert.ok(html.includes('data-testid="roster-model-necromancer"'));

    // Every group matches model count
    for (const key of [
      "active",
      "needsYou",
      "stalled",
      "standingBy",
      "retired",
    ] as const) {
      const count = map.roster.groups[key].length;
      assert.ok(
        count > 0,
        `Expected fixture group ${key} to have at least 1 resident`
      );
      assert.ok(html.includes(`data-testid="roster-group-${key}"`));
      assert.ok(
        html.includes(
          `data-testid="roster-group-count-${key}" class="font-mono text-xs text-parchment t-num">${count}</span>`
        )
      );
      for (const row of map.roster.groups[key]) {
        assert.ok(html.includes(`data-testid="roster-row-${row.id}"`));
      }
    }

    // Null modelId on skel-T3-03 and skel-scribe-01 renders "Not reported"
    assert.match(
      html,
      /data-testid="roster-model-skel-T3-03"[^>]*>Not reported<\/div>/
    );
    assert.match(
      html,
      /data-testid="roster-model-skel-scribe-01"[^>]*>Not reported<\/div>/
    );

    // Non-null modelId renders its value
    assert.match(
      html,
      /data-testid="roster-model-skel-T1-01"[^>]*>claude-opus-5\.5<\/div>/
    );

    // The Necromancer is the orchestrator and calls no model: it shows
    // "No model (orchestrator)", never "Not reported".
    assert.match(
      html,
      /data-testid="roster-model-necromancer"[^>]*>No model \(orchestrator\)<\/div>/
    );
  });

  it("adds min-height classes on title and status rows across Pinned/state toggles", () => {
    const map = buildCryptMap(
      REPLAY_STAGE_MULTI_TASK_EVENTS,
      REPLAY_STAGE_MULTI_TASK_EVENTS.length
    );

    const pinnedId = map.roster.pinned.id;
    const pinnedHtml = render(
      <Roster roster={map.roster} pinnedSkeletonId={pinnedId} />
    );
    const unpinnedHtml = render(<Roster roster={map.roster} />);

    for (const html of [pinnedHtml, unpinnedHtml]) {
      assert.ok(
        html.includes("flex flex-wrap items-center gap-1.5 min-h-[22px]"),
        "the name/role/pin row reserves min-h-[22px]"
      );
      assert.ok(
        html.includes("mt-1 min-h-[24px] flex items-center"),
        "the status badge row reserves min-h-[24px]"
      );
    }

    assert.ok(
      pinnedHtml.includes('data-testid="roster-pinned-badge-necromancer"'),
      "the pinned badge renders when the Necromancer is pinned"
    );
    const badgeClass = pinnedHtml.match(
      /data-testid="roster-pinned-badge-necromancer"[^>]*class="([^"]*)"/
    );
    assert.ok(badgeClass, "the pinned badge carries a class list");
    assert.ok(badgeClass![1].includes("leading-none"), "the badge is leading-none");
    assert.ok(badgeClass![1].includes("py-0.5"), "the badge keeps py-0.5");

    // The reserved heights appear once per rendered row in both states.
    const rowCount =
      Object.values(map.roster.groups).reduce((n, rows) => n + rows.length, 0) + 1;
    assert.equal(
      (unpinnedHtml.match(/min-h-\[22px\]/g) ?? []).length,
      rowCount,
      "every row reserves the same title height"
    );
    assert.equal(
      (unpinnedHtml.match(/min-h-\[24px\]/g) ?? []).length,
      rowCount,
      "every row reserves the same status height"
    );
  });
});

function rosterRow(
  id: string,
  mascotState: MascotState,
  extra: Partial<RosterRow> = {}
): RosterRow {
  return {
    id,
    skeletonId: id,
    sessionId: null,
    role: "bonesetter",
    taskId: null,
    mascotState,
    modelId: null,
    retired: mascotState === "done",
    lastEventSeq: null,
    lastSummary: null,
    ...extra,
  };
}

const PINNED_NECROMANCER: NecromancerRow = {
  id: "necromancer",
  role: "necromancer",
  taskId: null,
  mascotState: "done",
  modelId: null,
  lastEventSeq: 9,
  lastSummary: "Run finished",
};

function makeRoster(overrides: Partial<CryptRoster["groups"]>): CryptRoster {
  return {
    pinned: PINNED_NECROMANCER,
    groups: {
      active: [],
      needsYou: [],
      stalled: [],
      standingBy: [],
      retired: [],
      ...overrides,
    },
  };
}

describe("Roster F01: empty groups hidden and retired rows collapsed", () => {
  it("hides empty groups and summarizes them in one muted line", () => {
    const html = render(
      <Roster
        roster={makeRoster({ active: [rosterRow("sk-active", "working")] })}
      />
    );

    assert.ok(html.includes('data-testid="roster-group-active"'));
    // Empty groups are not printed as headers followed by a "None" row.
    for (const key of ["needsYou", "stalled", "standingBy", "retired"] as const) {
      assert.ok(
        !html.includes(`data-testid="roster-group-${key}"`),
        `empty group ${key} must not render`
      );
    }
    assert.ok(html.includes('data-testid="roster-empty-groups"'));
    assert.ok(!html.includes(">None<"), "the per-group None row is gone");

    const muted = html.match(
      /data-testid="roster-empty-groups"[^>]*>([^<]*)</
    );
    assert.ok(muted, "the muted summary line renders");
    assert.match(muted![1], /Needs you/);
    assert.match(muted![1], /Retired/);
  });

  it("collapses retired rows behind one 'N retired' disclosure row", () => {
    const html = render(
      <Roster
        roster={makeRoster({
          retired: [
            rosterRow("sk-r1", "done"),
            rosterRow("sk-r2", "done"),
            rosterRow("sk-r3", "done"),
          ],
        })}
      />
    );

    assert.ok(html.includes('data-testid="roster-group-toggle-retired"'));
    assert.ok(html.includes("3 retired"));
    assert.ok(
      html.includes(
        'data-testid="roster-group-count-retired" class="font-mono text-xs text-parchment t-num">3</span>'
      )
    );
    // The disclosure row starts collapsed.
    const toggle = html.match(/data-testid="roster-group-toggle-retired"[^>]*aria-expanded="([^"]+)"/);
    assert.ok(toggle, "the retired toggle exposes aria-expanded");
    assert.equal(toggle![1], "false");

    const collapseId = html.indexOf('id="roster-retired-collapse"');
    assert.ok(collapseId >= 0, "the retired collapse region exists");
    assert.ok(
      html.slice(collapseId, collapseId + 120).includes('data-open="false"'),
      "the retired collapse starts closed"
    );

    // Retired rows stay in the DOM (hidden) so existing test ids survive.
    for (const id of ["sk-r1", "sk-r2", "sk-r3"]) {
      assert.ok(html.includes(`data-testid="roster-row-${id}"`));
    }
  });
});
