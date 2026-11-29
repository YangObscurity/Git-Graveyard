import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { Roster } from "@/components/roster/Roster";
import { buildCryptMap } from "@/lib/ui/crypt-map-model";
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
});
