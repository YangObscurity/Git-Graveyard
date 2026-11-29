import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fc from "fast-check";

import {
  layoutChannelNodes,
  layoutCryptPlots,
  placeLabels,
  rectInsideBounds,
  rectsOverlap,
  routeEdge,
  type ChannelLayoutNodeInput,
  type CryptLayoutPlotInput,
  type Point2D,
  type Rect,
} from "@/lib/ui/replay-layout";

function isPointOnRectBorder(pt: Point2D, rect: Rect, tolerance = 1): boolean {
  const onLeft =
    Math.abs(pt.x - rect.x) <= tolerance &&
    pt.y >= rect.y - tolerance &&
    pt.y <= rect.y + rect.height + tolerance;
  const onRight =
    Math.abs(pt.x - (rect.x + rect.width)) <= tolerance &&
    pt.y >= rect.y - tolerance &&
    pt.y <= rect.y + rect.height + tolerance;
  const onTop =
    Math.abs(pt.y - rect.y) <= tolerance &&
    pt.x >= rect.x - tolerance &&
    pt.x <= rect.x + rect.width + tolerance;
  const onBottom =
    Math.abs(pt.y - (rect.y + rect.height)) <= tolerance &&
    pt.x >= rect.x - tolerance &&
    pt.x <= rect.x + rect.width + tolerance;
  return onLeft || onRight || onTop || onBottom;
}

function parseQuadraticPathEndpoints(d: string): {
  start: Point2D;
  ctrl: Point2D;
  end: Point2D;
} {
  const m = d.match(
    /^M\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+Q\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)$/
  );
  assert.ok(m, `Expected M ... Q ... path, got: ${d}`);
  return {
    start: { x: Number(m[1]), y: Number(m[2]) },
    ctrl: { x: Number(m[3]), y: Number(m[4]) },
    end: { x: Number(m[5]), y: Number(m[6]) },
  };
}

describe("property: replay-layout pure geometry invariants", () => {
  it("layoutCryptPlots produces non-overlapping rects (>=8px gap) inside canvas for 0..12 tasks with or without staff", () => {
    const plotArb = fc.record({
      taskCount: fc.integer({ min: 0, max: 12 }),
      hasStaff: fc.boolean(),
      staffResidents: fc.integer({ min: 1, max: 5 }),
      taskResidents: fc.array(fc.integer({ min: 0, max: 3 }), {
        minLength: 12,
        maxLength: 12,
      }),
      width: fc.integer({ min: 540, max: 1100 }),
      minHeight: fc.integer({ min: 360, max: 600 }),
      waitingCount: fc.integer({ min: 0, max: 12 }),
    });

    fc.assert(
      fc.property(plotArb, (spec) => {
        const plots: CryptLayoutPlotInput[] = [];
        for (let i = 0; i < spec.taskCount; i++) {
          const rCount = spec.taskResidents[i] ?? 0;
          plots.push({
            id: `T${i + 1}`,
            kind: "task",
            residents: Array.from({ length: rCount }, (_, r) => ({ id: `r-${i}-${r}` })),
          });
        }
        if (spec.hasStaff) {
          plots.push({
            id: "staff",
            kind: "staff",
            residents: Array.from({ length: spec.staffResidents }, (_, r) => ({
              id: `staff-${r}`,
            })),
          });
        }

        const layout = layoutCryptPlots(plots, {
          width: spec.width,
          minHeight: spec.minHeight,
          waitingCount: spec.waitingCount,
        });

        assert.equal(layout.width, spec.width);
        assert.ok(layout.height >= spec.minHeight);

        const allRects: Rect[] = [
          layout.altarRect,
          layout.needsYouRect,
          ...layout.plots.map((p) => p.rect),
        ];

        for (const r of allRects) {
          assert.ok(
            rectInsideBounds(r, layout.width, layout.height, 0),
            `Rect ${JSON.stringify(r)} escaped ${layout.width}x${layout.height}`
          );
        }

        for (let i = 0; i < allRects.length; i++) {
          for (let j = i + 1; j < allRects.length; j++) {
            assert.equal(
              rectsOverlap(allRects[i], allRects[j], 8),
              false,
              `Rects ${JSON.stringify(allRects[i])} and ${JSON.stringify(allRects[j])} overlapped (<8px gap)`
            );
          }
        }

        if (spec.taskCount === 1) {
          const taskRect = layout.plots.find((p) => p.plot.kind === "task")!.rect;
          assert.ok(
            taskRect.y + taskRect.height <= layout.altarRect.y,
            "1-task plot must be above Altar"
          );
          if (spec.hasStaff) {
            const staffRect = layout.plots.find((p) => p.plot.kind === "staff")!.rect;
            assert.ok(
              staffRect.y >= layout.altarRect.y + layout.altarRect.height,
              "staff plot must be below Altar"
            );
          }
        }
      }),
      { numRuns: 150 }
    );
  });

  it("layoutChannelNodes places 2..16 nodes with labels 1..40 without overlaps and inside canvas", () => {
    const labelCharArb = fc.constantFrom(
      "a",
      "b",
      "c",
      "e",
      "l",
      "n",
      "o",
      "r",
      "s",
      "t",
      "-",
      " "
    );
    const labelArb = fc
      .array(labelCharArb, { minLength: 1, maxLength: 40 })
      .map((chars) => chars.join("").trim() || "x");

    const graphArb = fc.record({
      totalNodes: fc.integer({ min: 2, max: 16 }),
      labels: fc.array(labelArb, { minLength: 16, maxLength: 16 }),
      width: fc.integer({ min: 480, max: 960 }),
      height: fc.integer({ min: 420, max: 560 }),
    });

    fc.assert(
      fc.property(graphArb, (spec) => {
        const nodes: ChannelLayoutNodeInput[] = [
          { id: "necromancer", label: "Necromancer", taskId: null },
          { id: "owner", label: "You", taskId: null },
        ];
        for (let i = 2; i < spec.totalNodes; i++) {
          nodes.push({
            id: `node-${i}`,
            label: spec.labels[i] ?? `worker-${i}`,
            taskId: i % 2 === 0 ? `T${i}` : null,
          });
        }

        const layout = layoutChannelNodes(nodes, {
          width: spec.width,
          height: spec.height,
        });

        assert.equal(layout.nodes.length, nodes.length);
        assert.equal(layout.width, spec.width);
        assert.ok(layout.height >= spec.height);

        for (const placed of layout.nodes) {
          assert.ok(placed.displayLabel.length <= 22);
          assert.ok(
            rectInsideBounds(placed.rect, layout.width, layout.height, 0),
            `Channel rect ${JSON.stringify(placed.rect)} escaped ${layout.width}x${layout.height}`
          );
        }

        for (let i = 0; i < layout.nodes.length; i++) {
          for (let j = i + 1; j < layout.nodes.length; j++) {
            assert.equal(
              rectsOverlap(layout.nodes[i].rect, layout.nodes[j].rect, 0),
              false,
              `Channel nodes overlapped: ${JSON.stringify(layout.nodes[i].rect)} vs ${JSON.stringify(layout.nodes[j].rect)}`
            );
          }
        }

        const necro = layout.nodes.find((n) => n.node.id === "necromancer")!;
        const owner = layout.nodes.find((n) => n.node.id === "owner")!;
        assert.ok(necro.rect.y < owner.rect.y, "Necromancer must sit above You");
      }),
      { numRuns: 150 }
    );
  });

  it("routeEdge paths start and end on rect borders within 1px and alternate sides for parallel edges", () => {
    const rectArb = fc.record({
      x: fc.integer({ min: 10, max: 500 }),
      y: fc.integer({ min: 10, max: 500 }),
      width: fc.integer({ min: 60, max: 240 }),
      height: fc.integer({ min: 30, max: 180 }),
    });

    fc.assert(
      fc.property(
        rectArb,
        rectArb,
        fc.integer({ min: 1, max: 5 }),
        (a, b, parallelCount) => {
          // Ensure disjoint rects with gap >= 20
          const fromRect: Rect = a;
          const toRect: Rect = {
            x: b.x + (rectsOverlap(a, b, 20) ? a.x + a.width + 40 : 0),
            y: b.y,
            width: b.width,
            height: b.height,
          };

          const ctrls: Point2D[] = [];
          for (let i = 0; i < parallelCount; i++) {
            const route = routeEdge(fromRect, toRect, {
              parallelIndex: i,
              parallelCount,
            });
            const parsed = parseQuadraticPathEndpoints(route.d);
            assert.ok(
              isPointOnRectBorder(parsed.start, fromRect, 1),
              `Start ${JSON.stringify(parsed.start)} not on border of ${JSON.stringify(fromRect)}`
            );
            assert.ok(
              isPointOnRectBorder(parsed.end, toRect, 1),
              `End ${JSON.stringify(parsed.end)} not on border of ${JSON.stringify(toRect)}`
            );
            ctrls.push(parsed.ctrl);
          }

          if (parallelCount >= 2) {
            const c1 = {
              x: fromRect.x + fromRect.width / 2,
              y: fromRect.y + fromRect.height / 2,
            };
            const c2 = {
              x: toRect.x + toRect.width / 2,
              y: toRect.y + toRect.height / 2,
            };
            const cross = (p: Point2D) =>
              (c2.x - c1.x) * (p.y - c1.y) - (c2.y - c1.y) * (p.x - c1.x);
            assert.ok(
              cross(ctrls[0]) * cross(ctrls[1]) < 0,
              "First two parallel edges must bend to opposite sides"
            );
          }
        }
      ),
      { numRuns: 150 }
    );
  });

  it("routeEdge bends hub edges outside the node ellipse while leaving other edges unchanged", () => {
    const ellipse = { cx: 300, cy: 240, rx: 150, ry: 120 };

    // Necromancer (top hub) -> a worker on the right flank.
    const necromancer: Rect = { x: 240, y: 80, width: 120, height: 40 };
    const worker: Rect = { x: 430, y: 220, width: 120, height: 40 };
    const plain = routeEdge(necromancer, worker, {
      parallelIndex: 0,
      parallelCount: 1,
    });
    const plainWithEllipseOnly = routeEdge(necromancer, worker, {
      parallelIndex: 0,
      parallelCount: 1,
      ellipse,
    });
    const hubRoute = routeEdge(necromancer, worker, {
      parallelIndex: 0,
      parallelCount: 1,
      ellipse,
      hub: "from",
    });

    assert.equal(
      plainWithEllipseOnly.d,
      plain.d,
      "passing ellipse without hub must leave path identical to plain routing"
    );

    const outside = (p: Point2D): boolean =>
      ((p.x - ellipse.cx) / ellipse.rx) ** 2 +
        ((p.y - ellipse.cy) / ellipse.ry) ** 2 >
      1;

    assert.ok(
      outside(hubRoute.ctrl),
      `hub control point ${JSON.stringify(hubRoute.ctrl)} must lie outside the ellipse`
    );
    assert.ok(
      !outside(plain.ctrl),
      `non-hub control point ${JSON.stringify(plain.ctrl)} should stay inside the ellipse`
    );

    // Hub "to" (You at the bottom) also bends outward.
    const owner: Rect = { x: 240, y: 360, width: 120, height: 40 };
    const workerLeft: Rect = { x: 40, y: 220, width: 120, height: 40 };
    const toHub = routeEdge(workerLeft, owner, {
      parallelIndex: 0,
      parallelCount: 1,
      ellipse,
      hub: "to",
    });
    assert.ok(
      outside(toHub.ctrl),
      `bottom-hub control point ${JSON.stringify(toHub.ctrl)} must lie outside the ellipse`
    );
  });

  it("placeLabels separates overlapping anchors and avoids node obstacles", () => {
    const obstacles: Rect[] = [
      { x: 240, y: 180, width: 140, height: 40 },
      { x: 100, y: 260, width: 120, height: 40 },
    ];
    const anchors: Point2D[] = [
      { x: 300, y: 200 },
      { x: 300, y: 200 },
      { x: 302, y: 201 },
      { x: 150, y: 280 },
    ];
    const sizes = anchors.map(() => ({ width: 28, height: 20 }));

    const placed = placeLabels(anchors, sizes, obstacles, {
      width: 600,
      height: 500,
    });
    assert.equal(placed.length, anchors.length);

    for (let i = 0; i < placed.length; i++) {
      for (const obs of obstacles) {
        assert.equal(rectsOverlap(placed[i], obs, 0), false);
      }
      for (let j = i + 1; j < placed.length; j++) {
        assert.equal(rectsOverlap(placed[i], placed[j], 0), false);
      }
    }
  });
});
