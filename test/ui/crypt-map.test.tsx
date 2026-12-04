import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { CryptMap } from "@/components/crypt-map/CryptMap";
import { buildCryptMap } from "@/lib/ui/crypt-map-model";
import { rectsOverlap, type Rect } from "@/lib/ui/replay-layout";
import {
  REPLAY_STAGE_MULTI_TASK_EVENTS,
  REPLAY_STAGE_T40_LIKE_EVENTS,
} from "@/lib/debug/ui-fixtures";
import type { RunEvent } from "@/lib/ui/run-model";

function render(el: React.ReactElement): string {
  return renderToStaticMarkup(el);
}

function parseSlotRects(html: string): Array<{ id: string; rect: Rect }> {
  const results: Array<{ id: string; rect: Rect }> = [];
  const regex =
    /data-testid="(crypt-(?:plot-slot-[^"]+|altar-slot|needs-you-marker))"[^>]*style="left:(\d+)px;top:(\d+)px;width:(\d+)px;height:(\d+)px"/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(html)) !== null) {
    results.push({
      id: match[1],
      rect: {
        x: Number(match[2]),
        y: Number(match[3]),
        width: Number(match[4]),
        height: Number(match[5]),
      },
    });
  }
  return results;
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

  it("drops edges whose endpoint is not in the layout (no <path> rendered)", () => {
    const map = buildCryptMap(
      REPLAY_STAGE_MULTI_TASK_EVENTS,
      REPLAY_STAGE_MULTI_TASK_EVENTS.length
    );
    // The 3-task fixture includes a message edge to "warden", which has no CryptMap slot.
    assert.ok(map.edges.some((e) => e.to === "warden"));

    const mapWithMissing = {
      ...map,
      edges: [
        ...map.edges,
        { kind: "message" as const, from: "altar", to: "nonexistent-node", seq: 999 },
      ],
    };
    const html = render(<CryptMap map={mapWithMissing} />);
    assert.ok(!html.includes('data-crypt-edge-to="warden"'));
    assert.ok(!html.includes('data-crypt-edge-to="nonexistent-node"'));
    assert.ok(!html.includes('data-crypt-edge-seq="999"'));
  });

  it("renders T40-like and 3-task fixtures with all plot, Altar, and Needs-you rects pairwise disjoint", () => {
    for (const [label, events] of [
      ["T40-like", REPLAY_STAGE_T40_LIKE_EVENTS],
      ["3-task", REPLAY_STAGE_MULTI_TASK_EVENTS],
    ] as const) {
      const map = buildCryptMap(events, events.length);
      const html = render(<CryptMap map={map} />);
      const slots = parseSlotRects(html);
      const hasOwnerMarker = map.edges.some(
        (e) => e.kind === "waiting" || e.from === "owner" || e.to === "owner"
      );
      assert.ok(
        slots.length >= map.plots.length + 1 + (hasOwnerMarker ? 1 : 0),
        `${label}: expected all plot + altar + needs-you rects in rendered attributes`
      );
      for (let i = 0; i < slots.length; i++) {
        for (let j = i + 1; j < slots.length; j++) {
          assert.equal(
            rectsOverlap(slots[i].rect, slots[j].rect, 8),
            false,
            `${label}: ${slots[i].id} and ${slots[j].id} overlap`
          );
        }
      }
    }
  });
});

describe("CryptMap: superseded task card", () => {
  it("renders a superseded task as Superseded with the skipped class, never Pending", () => {
    const events: RunEvent[] = [
      {
        seq: 1,
        ts: 1_731_672_000_000,
        kind: "pact.drafted",
        actor: "planner",
        data: {
          tasks: [
            { id: "T1", title: "First try", role: "soul-stitcher" },
            { id: "T2", title: "Replacement", role: "soul-stitcher" },
          ],
        },
      },
      {
        seq: 2,
        ts: 1_731_672_001_000,
        kind: "task.merged",
        actor: "scheduler",
        taskId: "T2",
        data: { taskId: "T2" },
      },
      {
        seq: 3,
        ts: 1_731_672_002_000,
        kind: "task.state",
        actor: "scheduler",
        taskId: "T1",
        data: { taskId: "T1", state: "skipped", reason: "Superseded by T2" },
      },
    ];
    const html = render(<CryptMap map={buildCryptMap(events, events.length)} />);
    const t1 = html.slice(html.indexOf('data-testid="crypt-plot-T1"'));
    const t1Card = t1.slice(0, t1.indexOf('data-testid="crypt-plot-T2"') > 0 ? t1.indexOf('data-testid="crypt-plot-T2"') : 4000);
    assert.ok(t1Card.includes("crypt-plot--skipped"), "T1 has the skipped class");
    assert.ok(t1Card.includes("Superseded"), "T1 says Superseded");
    assert.ok(!t1Card.includes(">Pending<"), "T1 is not Pending");
  });
});
