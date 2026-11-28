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

      assert.equal(
        nodes.length,
        graph.nodes.length,
        `${label}: expected all ${graph.nodes.length} nodes parsed`
      );
      assert.equal(
        labels.length,
        graph.edges.length,
        `${label}: expected all ${graph.edges.length} edge labels parsed`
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
});
