import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { CryptMap } from "@/components/crypt-map/CryptMap";
import { buildCryptMap } from "@/lib/ui/crypt-map-model";
import {
  REPLAY_STAGE_MULTI_TASK_EVENTS,
  REPLAY_STAGE_T40_LIKE_EVENTS,
} from "@/lib/debug/ui-fixtures";
import type { RunEvent } from "@/lib/ui/run-model";

function render(el: React.ReactElement): string {
  return renderToStaticMarkup(el);
}

describe("CryptMap component", () => {
  it("renders one plot per task plus staff, status border classes, retired greyed avatars, and edge <title> with seq", () => {
    const map = buildCryptMap(
      REPLAY_STAGE_MULTI_TASK_EVENTS,
      REPLAY_STAGE_MULTI_TASK_EVENTS.length
    );

    const html = render(<CryptMap map={map} />);

    // 3 task plots + 1 staff plot
    assert.ok(html.includes('data-testid="crypt-plot-T1"'));
    assert.ok(html.includes('data-testid="crypt-plot-T2"'));
    assert.ok(html.includes('data-testid="crypt-plot-T3"'));
    assert.ok(html.includes('data-testid="crypt-plot-staff"'));

    // Plot status classes
    assert.ok(html.includes("crypt-plot--merged"));
    assert.ok(html.includes("crypt-plot--waiting"));
    assert.ok(html.includes("crypt-plot--rejected"));

    // Warden badges: ok check on T1, rejected shield on T3
    assert.ok(html.includes('data-testid="crypt-plot-warden-badge-T1"'));
    assert.ok(html.includes('data-warden-ok="true"'));
    assert.ok(html.includes('data-testid="crypt-plot-warden-badge-T3"'));
    assert.ok(html.includes('data-warden-ok="false"'));

    // Retired residents get greyscale + 60% opacity
    assert.ok(html.includes('data-retired="true"'));
    assert.ok(html.includes("grayscale opacity-60"));

    // Active resident is not retired
    assert.ok(html.includes('data-retired="false"'));

    // Edge <title> contains the event seq (e.g. T1 merged edge seq #14)
    const doneEdgeSeq = map.edges.find((e) => e.kind === "done")?.seq;
    assert.ok(typeof doneEdgeSeq === "number");
    assert.match(html, new RegExp(`<title>[^<]*#${doneEdgeSeq}[^<]*</title>`));
  });

  it("renders running and pending status classes and supports >8 tasks (two-ring layout)", () => {
    const events: RunEvent[] = [
      {
        seq: 1,
        ts: 1_731_672_000_000,
        kind: "run.phase",
        actor: "necromancer",
        data: { phase: "legion" },
      },
      {
        seq: 2,
        ts: 1_731_672_001_000,
        kind: "pact.drafted",
        actor: "planner",
        data: {
          tasks: Array.from({ length: 10 }, (_, idx) => ({
            id: `T${idx + 1}`,
            title: `Task ${idx + 1}`,
            role: "bonesetter",
          })),
        },
      },
      {
        seq: 3,
        ts: 1_731_672_002_000,
        kind: "task.state",
        actor: "scheduler",
        taskId: "T1",
        data: { taskId: "T1", state: "running" },
      },
    ];

    const map = buildCryptMap(events, events.length);
    const html = render(<CryptMap map={map} />);

    for (let i = 1; i <= 10; i++) {
      assert.ok(html.includes(`data-testid="crypt-plot-T${i}"`));
    }
    assert.ok(html.includes("crypt-plot--running"));
    assert.ok(html.includes("crypt-plot--pending"));
  });

  it("renders single-task run with centred large plot and staff dock", () => {
    const map = buildCryptMap(
      REPLAY_STAGE_T40_LIKE_EVENTS,
      REPLAY_STAGE_T40_LIKE_EVENTS.length
    );
    const html = render(<CryptMap map={map} />);
    assert.ok(html.includes('data-testid="crypt-plot-T1"'));
    assert.ok(html.includes('data-testid="crypt-plot-staff"'));
    assert.ok(html.includes("1 of 1 merged"));
  });
});
