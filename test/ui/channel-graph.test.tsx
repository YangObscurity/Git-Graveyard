import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import {
  ChannelGraph,
  edgeStrokeWidth,
} from "@/components/channels/ChannelGraph";
import { buildChannelGraph } from "@/lib/ui/crypt-map-model";
import { rectsOverlap, type Rect } from "@/lib/ui/replay-layout";
import {
  REPLAY_STAGE_MULTI_TASK_EVENTS,
  REPLAY_STAGE_T40_LIKE_EVENTS,
} from "@/lib/debug/ui-fixtures";
import type { RunEvent } from "@/lib/ui/run-model";

function render(el: React.ReactElement): string {
  return renderToStaticMarkup(el);
}

function parseNodeRects(html: string): Array<{ id: string; rect: Rect }> {
  const results: Array<{ id: string; rect: Rect }> = [];
  const regex =
    /data-testid="(channel-node-[^"]+)"[^>]*data-node-x="(\d+)"[^>]*data-node-y="(\d+)"[^>]*data-node-width="(\d+)"[^>]*data-node-height="(\d+)"/g;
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

function parseLabelRects(html: string): Array<{ id: string; rect: Rect }> {
  const results: Array<{ id: string; rect: Rect }> = [];
  const regex =
    /data-testid="(channel-edge-label-[^"]+)"[^>]*data-label-x="(\d+)"[^>]*data-label-y="(\d+)"[^>]*data-label-width="(\d+)"[^>]*data-label-height="(\d+)"/g;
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

function parseAggregatedEdges(
  html: string
): Array<{ from: string; to: string; total: number; testid: string }> {
  const results: Array<{ from: string; to: string; total: number; testid: string }> = [];
  const regex =
    /data-testid="(channel-edge-agg-[^"]+)"[^>]*data-edge-total="(\d+)"[^>]*data-edge-from="([^"]+)"[^>]*data-edge-to="([^"]+)"/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(html)) !== null) {
    results.push({
      testid: match[1],
      total: Number(match[2]),
      from: match[3],
      to: match[4],
    });
  }
  return results;
}

function parseUnderlyingCounts(html: string): Map<string, number> {
  const counts = new Map<string, number>();
  const groupRegex =
    /<g data-testid="channel-edge-agg-[^"]+"[\s\S]*?(?=<g data-testid="channel-edge-agg-|<\/svg>)/g;
  let group: RegExpExecArray | null;
  while ((group = groupRegex.exec(html)) !== null) {
    const block = group[0];
    const edgeRegex =
      /data-testid="channel-edge-((?!agg-)[^"]+)"[^>]*data-edge-kind="([^"]+)"[^>]*data-edge-count="(\d+)"/g;
    let match: RegExpExecArray | null;
    while ((match = edgeRegex.exec(block)) !== null) {
      const fromTo = match[1].slice(0, match[1].length - (match[2].length + 1));
      counts.set(`${fromTo}|${match[2]}`, Number(match[3]));
    }
  }
  return counts;
}

function makeChannelEvents(): RunEvent[] {
  let seq = 0;
  const ev = (
    kind: string,
    data: Record<string, unknown> = {},
    extra: Partial<RunEvent> = {}
  ): RunEvent => {
    seq += 1;
    return {
      seq,
      ts: 1_731_672_000_000 + seq * 1000,
      kind,
      actor: "test",
      data,
      ...extra,
    };
  };

  return [
    ev("pact.drafted", {
      tasks: [
        { id: "T1", title: "Task 1", role: "bonesetter" },
        { id: "T2", title: "Task 2", role: "soul-stitcher" },
      ],
    }),
    ev("task.state", { taskId: "T1", state: "running" }),
    ev("skeleton.raised", { role: "bonesetter" }, { skeletonId: "sk-1", taskId: "T1" }),
    ev("task.state", { taskId: "T2", state: "running" }),
    ev("skeleton.raised", { role: "soul-stitcher" }, { skeletonId: "sk-2", taskId: "T2" }),
    ev("skeleton.raised", { role: "planner" }, { skeletonId: "sk-unengaged" }),
    ev("approval.requested", { approvalId: "ap-1", argv: ["ls"] }, { skeletonId: "sk-1" }),
    ev("approval.resolved", { approvalId: "ap-1", decision: "approved" }, { skeletonId: "sk-1" }),
    ev("approval.requested", { approvalId: "ap-2", argv: ["pwd"] }, { skeletonId: "sk-1" }),
    ev("approval.resolved", { approvalId: "ap-2", decision: "approved" }, { skeletonId: "sk-1" }),
    ev("approval.requested", { approvalId: "ap-3", argv: ["id"] }, { skeletonId: "sk-1" }),
    ev("approval.resolved", { approvalId: "ap-3", decision: "approved" }, { skeletonId: "sk-1" }),
    ev("task.merged", { taskId: "T1" }),
    ev("message.sent", {
      from: "sk-2",
      to: "necromancer",
      cc: "warden",
      text: "Working on T2",
    }),
  ];
}

describe("ChannelGraph component", () => {
  it("computes edge stroke widths monotonically in count between 1 and 6px", () => {
    const w1 = edgeStrokeWidth(1);
    const w2 = edgeStrokeWidth(2);
    const w4 = edgeStrokeWidth(4);
    const w8 = edgeStrokeWidth(8);
    const w32 = edgeStrokeWidth(32);

    assert.ok(w1 >= 1 && w1 < w2);
    assert.ok(w2 < w4);
    assert.ok(w4 < w8);
    assert.ok(w8 <= w32 && w32 <= 6);
  });

  it("renders nodes, monotonic edge widths, hides retired when toggled, and marks the current edge", () => {
    const events = makeChannelEvents();
    const graph = buildChannelGraph(events, events.length);

    const html = render(<ChannelGraph graph={graph} />);

    // Nodes present (including Necromancer, You, sk-1 retired, sk-2 active, sk-unengaged interacted=false)
    assert.ok(html.includes('data-testid="channel-node-necromancer"'));
    assert.ok(html.includes('data-testid="channel-node-owner"'));
    assert.ok(html.includes('data-testid="channel-node-sk-1"'));
    assert.ok(html.includes('data-testid="channel-node-sk-2"'));
    assert.ok(html.includes('data-testid="channel-node-sk-unengaged"'));
    assert.ok(html.includes('data-interacted="false"'));
    assert.ok(html.includes('data-retired="true"'));

    // Current edge (sk-2 -> necromancer message) is marked
    assert.ok(html.includes('data-testid="channel-edge-sk-2-necromancer-message"'));
    assert.ok(html.includes('data-current-edge="true"'));

    // Edge widths: approved count=3 > dispatch count=1
    const dispatchMatch = html.match(
      /data-testid="channel-edge-necromancer-sk-1-dispatch"[^>]*data-edge-width="([^"]+)"/
    );
    const approvedMatch = html.match(
      /data-testid="channel-edge-owner-sk-1-approved"[^>]*data-edge-width="([^"]+)"/
    );
    assert.ok(dispatchMatch && approvedMatch);
    assert.ok(Number(approvedMatch[1]) > Number(dispatchMatch[1]));

    // One aggregated curve per directed (from, to) pair whose endpoints exist;
    // totals equal the sum of underlying per-kind counts and every underlying
    // test id still exists.
    const aggregated = parseAggregatedEdges(html);
    const nodeIdSet = new Set(graph.nodes.map((n) => n.id));
    const expectedPairs = new Set(
      graph.edges
        .filter((e) => nodeIdSet.has(e.from) && nodeIdSet.has(e.to))
        .map((e) => `${e.from}\u0000${e.to}`)
    );
    const actualPairs = new Set(aggregated.map((a) => `${a.from}\u0000${a.to}`));
    assert.deepEqual(
      actualPairs,
      expectedPairs,
      `expected exact directed pairs ${[...expectedPairs].join(", ")}, got ${[...actualPairs].join(", ")}`
    );
    const underlying = parseUnderlyingCounts(html);
    for (const agg of aggregated) {
      let sum = 0;
      for (const edge of graph.edges) {
        if (edge.from === agg.from && edge.to === agg.to) {
          sum += edge.count;
          assert.ok(
            underlying.has(`${edge.from}-${edge.to}|${edge.kind}`),
            `missing underlying test id channel-edge-${edge.from}-${edge.to}-${edge.kind}`
          );
        }
      }
      assert.equal(agg.total, sum, `chip total for ${agg.from}->${agg.to}`);
    }

    // Hide retired hides sk-1 and its incident edges
    const hiddenRetiredHtml = render(
      <ChannelGraph graph={graph} hideRetired={true} />
    );
    assert.ok(!hiddenRetiredHtml.includes('data-testid="channel-node-sk-1"'));
    assert.ok(hiddenRetiredHtml.includes('data-testid="channel-node-sk-2"'));

    // Hiding cc removes cc edge
    const hiddenCcHtml = render(<ChannelGraph graph={graph} showCc={false} />);
    assert.ok(!hiddenCcHtml.includes('data-edge-kind="cc"'));
  });

  it("drops edges with a missing endpoint and renders no <path> for them", () => {
    const events = makeChannelEvents();
    const graph = buildChannelGraph(events, events.length);
    const graphWithMissing = {
      ...graph,
      edges: [
        ...graph.edges,
        {
          from: "necromancer",
          to: "ghost-missing-node",
          kind: "message" as const,
          count: 1,
          firstSeq: 90,
          lastSeq: 90,
        },
      ],
    };

    const html = render(<ChannelGraph graph={graphWithMissing} />);
    assert.ok(!html.includes("channel-edge-necromancer-ghost-missing-node-message"));
  });

  it("renders T40-like and 3-task fixtures with pairwise disjoint node rects and non-overlapping count labels", () => {
    for (const [label, events] of [
      ["T40-like", REPLAY_STAGE_T40_LIKE_EVENTS],
      ["3-task", REPLAY_STAGE_MULTI_TASK_EVENTS],
    ] as const) {
      const graph = buildChannelGraph(events, events.length);
      const html = render(<ChannelGraph graph={graph} />);
      const nodes = parseNodeRects(html);
      const labels = parseLabelRects(html);
      const aggregated = parseAggregatedEdges(html);

      assert.equal(
        nodes.length,
        graph.nodes.length,
        `${label}: expected all ${graph.nodes.length} nodes parsed`
      );
      const nodeIdSet = new Set(graph.nodes.map((n) => n.id));
      const expectedPairs = new Set(
        graph.edges
          .filter((e) => nodeIdSet.has(e.from) && nodeIdSet.has(e.to))
          .map((e) => `${e.from}\u0000${e.to}`)
      );
      const actualPairs = new Set(
        aggregated.map((a) => `${a.from}\u0000${a.to}`)
      );
      assert.equal(
        labels.length,
        aggregated.length,
        `${label}: expected one chip per aggregated curve`
      );
      assert.deepEqual(
        actualPairs,
        expectedPairs,
        `${label}: rendered directed pairs must match valid graph edge pairs`
      );

      for (let i = 0; i < nodes.length; i++) {
        for (let j = i + 1; j < nodes.length; j++) {
          assert.equal(
            rectsOverlap(nodes[i].rect, nodes[j].rect, 0),
            false,
            `${label}: ${nodes[i].id} and ${nodes[j].id} overlap`
          );
        }
      }

      for (let i = 0; i < labels.length; i++) {
        for (const node of nodes) {
          assert.equal(
            rectsOverlap(labels[i].rect, node.rect, 0),
            false,
            `${label}: ${labels[i].id} overlaps node ${node.id}`
          );
        }
        for (let j = i + 1; j < labels.length; j++) {
          assert.equal(
            rectsOverlap(labels[i].rect, labels[j].rect, 0),
            false,
            `${label}: ${labels[i].id} overlaps ${labels[j].id}`
          );
        }
      }
    }
  });

  it("dims non-incident edges on hover and hides count-1 chips until Show all counts", () => {
    const events = makeChannelEvents();
    const graph = buildChannelGraph(events, events.length);

    // No focus: every aggregated edge is full strength.
    const noCurrentGraph = { ...graph, current: null };
    const baseHtml = render(<ChannelGraph graph={noCurrentGraph} />);
    const baseAgg = parseAggregatedEdges(baseHtml);
    assert.ok(baseAgg.length > 0);
    for (const agg of baseAgg) {
      const re = new RegExp(
        `data-testid="${agg.testid}"[^>]*data-focused="true"`
      );
      assert.ok(re.test(baseHtml), `${agg.testid} should be focused with no focus`);
    }

    // Hovering sk-2 dims edges that do not touch sk-2.
    const hoverHtml = render(<ChannelGraph graph={graph} hoveredSkeletonId="sk-2" />);
    assert.ok(
      /data-testid="channel-edge-agg-sk-2-necromancer"[^>]*data-focused="true"/.test(
        hoverHtml
      ),
      "edge touching hovered node stays focused"
    );
    assert.ok(
      /data-testid="channel-edge-agg-necromancer-sk-1"[^>]*data-focused="false"/.test(
        hoverHtml
      ),
      "edge not touching hovered node is dimmed"
    );
    assert.ok(
      /data-testid="channel-edge-agg-necromancer-sk-1"[^>]*opacity="0.25"/.test(
        hoverHtml
      ),
      "dimmed edge drops to 25% opacity"
    );

    // Count-1 chips are hidden with no focus, shown when Show all counts is on.
    const chip1 = hoverHtml.match(
      /data-testid="(channel-edge-label-[^"]+)"[^>]*data-label-total="1"[^>]*data-label-shown="([^"]+)"/
    );
    assert.ok(chip1, "expected at least one count-1 chip");
    assert.equal(chip1[2], "false", "count-1 chip hidden by default");
    const showAllHtml = render(
      <ChannelGraph graph={noCurrentGraph} showAllCounts={true} />
    );
    const total1 = showAllHtml.match(
      /data-testid="(channel-edge-label-[^"]+)"[^>]*data-label-total="1"[^>]*data-label-shown="([^"]+)"/
    );
    assert.ok(total1, "expected a count-1 chip with Show all counts");
    assert.equal(total1[2], "true", "count-1 chip shown when Show all counts is on");
  });

  it("uses an overflow-hidden well and a responsive SVG with preserveAspectRatio so no horizontal scrollbar appears", () => {
    const events = makeChannelEvents();
    const graph = buildChannelGraph(events, events.length);
    const html = render(<ChannelGraph graph={graph} />);

    assert.ok(
      /class="crypt-well[^"]*flex-1 min-h-0[^"]*overflow-hidden/.test(html),
      "the well hides overflow and stays bounded vertically"
    );
    assert.ok(
      !html.includes("overflow-x-auto"),
      "the well must not enable a horizontal scrollbar at default fit zoom"
    );
    assert.ok(
      /<svg[^>]*preserveAspectRatio="xMidYMid meet"/.test(html) &&
        /<svg[^>]*class="block w-full h-full max-w-full max-h-full"/.test(html),
      "the SVG scales cleanly inside the bounded well via viewBox and preserveAspectRatio"
    );
    // Exact viewBox coordinates are preserved for SVG/PNG export.
    assert.ok(
      /<svg[^>]*viewBox="0 0 \d+ \d+"/.test(html),
      "the SVG keeps a fixed viewBox"
    );
  });
});
