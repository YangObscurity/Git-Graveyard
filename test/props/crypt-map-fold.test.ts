import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fc from "fast-check";

import {
  buildChannelGraph,
  buildChannelGraphAt,
  buildCryptMap,
  buildCryptMapAt,
  createCryptMapIndex,
  pulseFor,
  pulseForAt,
  type ChannelEdgeKind,
  type RosterRow,
} from "@/lib/ui/crypt-map-model";
import type { RunEvent } from "@/lib/ui/run-model";

type EventSpec =
  | { tag: "phase"; phase: string; outcome?: string }
  | { tag: "pact_draft"; taskIds: string[] }
  | { tag: "pact_approve"; taskIds: string[] }
  | { tag: "raise_skel"; id: string; role: string; taskId?: string; modelId?: string }
  | { tag: "task_state"; taskId: string; state: string }
  | { tag: "task_merged"; taskId: string }
  | { tag: "approval_req"; id: string; skeletonId: string; expiresOffset: number }
  | { tag: "approval_res"; id: string; skeletonId: string; decision: string }
  | { tag: "ask_raise"; id: string; skeletonId: string }
  | { tag: "ask_answer"; id: string; skeletonId: string }
  | { tag: "msg"; from: string; to: string; cc?: string }
  | { tag: "gate"; taskId: string; ok: boolean }
  | { tag: "verdict"; taskId: string; verdict: "approve" | "reject" }
  | { tag: "stalled"; skeletonId: string }
  | { tag: "skel_state"; skeletonId: string; state: string }
  | { tag: "tool_call"; skeletonId: string };

const TASK_IDS = ["T1", "T2", "T3"] as const;
const SKEL_IDS = ["sk-1", "sk-2", "sk-3", "sk-staff"] as const;
const ROLES = ["planner", "bonesetter", "soul-stitcher", "warden", "scribe"] as const;

const eventSpecArb: fc.Arbitrary<EventSpec> = fc.oneof(
  fc.record({
    tag: fc.constant("phase" as const),
    phase: fc.constantFrom("exhume", "plan", "pact_review", "legion", "final_check", "done"),
    outcome: fc.constantFrom(undefined, "resurrected", "failed", "partial"),
  }),
  fc.record({
    tag: fc.constant("pact_draft" as const),
    taskIds: fc.uniqueArray(fc.constantFrom(...TASK_IDS), { minLength: 1, maxLength: 3 }),
  }),
  fc.record({
    tag: fc.constant("pact_approve" as const),
    taskIds: fc.uniqueArray(fc.constantFrom(...TASK_IDS), { minLength: 1, maxLength: 3 }),
  }),
  fc.record({
    tag: fc.constant("raise_skel" as const),
    id: fc.constantFrom(...SKEL_IDS),
    role: fc.constantFrom(...ROLES),
    taskId: fc.option(fc.constantFrom(...TASK_IDS), { nil: undefined }),
    modelId: fc.option(fc.constantFrom("model-alpha", "model-beta"), { nil: undefined }),
  }),
  fc.record({
    tag: fc.constant("task_state" as const),
    taskId: fc.constantFrom(...TASK_IDS),
    state: fc.constantFrom("ready", "running", "in_review", "rejected", "failed"),
  }),
  fc.record({
    tag: fc.constant("task_merged" as const),
    taskId: fc.constantFrom(...TASK_IDS),
  }),
  fc.record({
    tag: fc.constant("approval_req" as const),
    id: fc.constantFrom("ap-1", "ap-2", "ap-3", "ap-4"),
    skeletonId: fc.constantFrom(...SKEL_IDS),
    expiresOffset: fc.constantFrom(-500, 50_000),
  }),
  fc.record({
    tag: fc.constant("approval_res" as const),
    id: fc.constantFrom("ap-1", "ap-2", "ap-3", "ap-4"),
    skeletonId: fc.constantFrom(...SKEL_IDS),
    decision: fc.constantFrom("approved", "denied", "expired"),
  }),
  fc.record({
    tag: fc.constant("ask_raise" as const),
    id: fc.constantFrom("ask-1", "ask-2"),
    skeletonId: fc.constantFrom(...SKEL_IDS),
  }),
  fc.record({
    tag: fc.constant("ask_answer" as const),
    id: fc.constantFrom("ask-1", "ask-2"),
    skeletonId: fc.constantFrom(...SKEL_IDS),
  }),
  fc.record({
    tag: fc.constant("msg" as const),
    from: fc.constantFrom("owner", "necromancer", ...SKEL_IDS),
    to: fc.constantFrom("owner", "necromancer", ...SKEL_IDS),
    cc: fc.option(fc.constant("necromancer"), { nil: undefined }),
  }),
  fc.record({
    tag: fc.constant("gate" as const),
    taskId: fc.constantFrom(...TASK_IDS),
    ok: fc.boolean(),
  }),
  fc.record({
    tag: fc.constant("verdict" as const),
    taskId: fc.constantFrom(...TASK_IDS),
    verdict: fc.constantFrom("approve" as const, "reject" as const),
  }),
  fc.record({
    tag: fc.constant("stalled" as const),
    skeletonId: fc.constantFrom(...SKEL_IDS),
  }),
  fc.record({
    tag: fc.constant("skel_state" as const),
    skeletonId: fc.constantFrom(...SKEL_IDS),
    state: fc.constantFrom("running", "idle", "failed", "completed"),
  }),
  fc.record({
    tag: fc.constant("tool_call" as const),
    skeletonId: fc.constantFrom(...SKEL_IDS),
  })
);

function materializeEvents(specs: readonly EventSpec[]): RunEvent[] {
  const baseTs = 1_795_000_000_000;
  return specs.map((spec, idx) => {
    const seq = idx + 1;
    const ts = baseTs + seq * 1000;
    switch (spec.tag) {
      case "phase":
        return {
          seq,
          ts,
          kind: "run.phase",
          actor: "necromancer",
          data: {
            phase: spec.phase,
            ...(spec.outcome ? { outcome: spec.outcome } : {}),
          },
        };
      case "pact_draft":
        return {
          seq,
          ts,
          kind: "pact.drafted",
          actor: "planner",
          data: {
            pactVersion: 1,
            tasks: spec.taskIds.map((id) => ({ id, title: `Task ${id}`, role: "bonesetter" })),
          },
        };
      case "pact_approve":
        return {
          seq,
          ts,
          kind: "pact.approved",
          actor: "owner",
          data: { pactVersion: 1, approvedTaskIds: spec.taskIds },
        };
      case "raise_skel":
        return {
          seq,
          ts,
          kind: "skeleton.raised",
          actor: "SkeletonSupervisor",
          skeletonId: spec.id,
          ...(spec.taskId ? { taskId: spec.taskId } : {}),
          data: {
            role: spec.role,
            ...(spec.modelId ? { modelId: spec.modelId } : {}),
          },
        };
      case "task_state":
        return {
          seq,
          ts,
          kind: "task.state",
          actor: "scheduler",
          taskId: spec.taskId,
          data: { taskId: spec.taskId, state: spec.state },
        };
      case "task_merged":
        return {
          seq,
          ts,
          kind: "task.merged",
          actor: "dispatcher",
          taskId: spec.taskId,
          data: { taskId: spec.taskId },
        };
      case "approval_req":
        return {
          seq,
          ts,
          kind: "approval.requested",
          actor: "mcp_gateway",
          skeletonId: spec.skeletonId,
          data: {
            approvalId: spec.id,
            argv: ["npm", "test"],
            expiresAt: ts + spec.expiresOffset,
          },
        };
      case "approval_res":
        return {
          seq,
          ts,
          kind: "approval.resolved",
          actor: "owner",
          skeletonId: spec.skeletonId,
          data: { approvalId: spec.id, decision: spec.decision },
        };
      case "ask_raise":
        return {
          seq,
          ts,
          kind: "ask.raised",
          actor: "bonesetter",
          skeletonId: spec.skeletonId,
          data: { askId: spec.id, question: "Continue?" },
        };
      case "ask_answer":
        return {
          seq,
          ts,
          kind: "ask.answered",
          actor: "owner",
          skeletonId: spec.skeletonId,
          data: { askId: spec.id, answer: "Yes" },
        };
      case "msg":
        return {
          seq,
          ts,
          kind: "message.sent",
          actor: spec.from,
          data: {
            from: spec.from,
            to: spec.to,
            ...(spec.cc ? { cc: spec.cc } : {}),
            text: "hello",
          },
        };
      case "gate":
        return {
          seq,
          ts,
          kind: "gate.result",
          actor: "gate",
          taskId: spec.taskId,
          data: { taskId: spec.taskId, ok: spec.ok },
        };
      case "verdict":
        return {
          seq,
          ts,
          kind: "verdict",
          actor: "warden",
          taskId: spec.taskId,
          data: { taskId: spec.taskId, verdict: spec.verdict },
        };
      case "stalled":
        return {
          seq,
          ts,
          kind: "skeleton.stalled",
          actor: "SkeletonSupervisor",
          skeletonId: spec.skeletonId,
          data: { count: 3 },
        };
      case "skel_state":
        return {
          seq,
          ts,
          kind: "skeleton.state",
          actor: "SkeletonSupervisor",
          skeletonId: spec.skeletonId,
          data: { state: spec.state },
        };
      case "tool_call":
        return {
          seq,
          ts,
          kind: "skeleton.tool_call",
          actor: "bonesetter",
          skeletonId: spec.skeletonId,
          data: { tool: "read" },
        };
    }
  });
}

describe("property: crypt-map fold invariants", () => {
  it("checkpoint index matches full replay, edge seqs exist, and roster groups partition residents", () => {
    fc.assert(
      fc.property(
        fc.array(eventSpecArb, { minLength: 0, maxLength: 80 }),
        fc.integer({ min: 1, max: 15 }),
        fc.array(fc.integer({ min: 0, max: 90 }), { minLength: 1, maxLength: 6 }),
        (specs, checkpointEvery, cursors) => {
          const events = materializeEvents(specs);
          const index = createCryptMapIndex(events, checkpointEvery);

          for (const rawCursor of cursors) {
            const c = Math.max(0, Math.min(events.length, rawCursor));
            const direct = buildCryptMap(events, c);
            const indexed = buildCryptMapAt(index, c);
            assert.deepEqual(indexed, direct);

            const directGraph = buildChannelGraph(events, c);
            const indexedGraph = buildChannelGraphAt(index, c);
            assert.deepEqual(indexedGraph, directGraph);

            assert.deepEqual(pulseForAt(index, c), pulseFor(events, c));

            // Every edge seq exists among applied events
            const appliedSeqs = new Set(events.slice(0, c).map((e) => e.seq));
            for (const edge of direct.edges) {
              assert.ok(appliedSeqs.has(edge.seq), `edge seq ${edge.seq} not in applied events`);
            }

            // Roster groups are disjoint and cover every resident
            const residentIds = direct.plots.flatMap((p) => p.residents.map((r) => r.id));
            const allGroups: RosterRow[][] = [
              direct.roster.groups.active,
              direct.roster.groups.needsYou,
              direct.roster.groups.stalled,
              direct.roster.groups.standingBy,
              direct.roster.groups.retired,
            ];
            const seenInRoster = new Set<string>();
            for (const group of allGroups) {
              for (const row of group) {
                assert.equal(seenInRoster.has(row.id), false, `duplicate resident ${row.id} in roster`);
                seenInRoster.add(row.id);
              }
            }
            assert.equal(seenInRoster.size, residentIds.length);
            for (const id of residentIds) {
              assert.ok(seenInRoster.has(id), `resident ${id} missing from roster`);
            }

            // Channel graph interacted invariant
            const edgeEndpoints = new Set<string>();
            for (const e of directGraph.edges) {
              edgeEndpoints.add(e.from);
              edgeEndpoints.add(e.to);
            }
            for (const node of directGraph.nodes) {
              assert.equal(node.interacted, edgeEndpoints.has(node.id));
            }
          }
        }
      ),
      {
        numRuns: 75,
        examples: [
          // A later Pact draft dropped T3 while a skeleton still names it: that
          // skeleton must live on the staff plot, not vanish from the map.
          [
            [
              { tag: "pact_approve", taskIds: ["T3", "T1"] },
              { tag: "pact_draft", taskIds: ["T1"] },
              { tag: "raise_skel", id: "sk-1", role: "planner", taskId: "T3", modelId: undefined },
            ] as any,
            1,
            [3],
          ],
        ],
      }
    );
    // Direct assertion for the dropped-task example: sk-1 moves to Staff and
    // is absent from task plots.
    const droppedTaskEvents = materializeEvents([
      { tag: "pact_approve", taskIds: ["T3", "T1"] },
      { tag: "pact_draft", taskIds: ["T1"] },
      { tag: "raise_skel", id: "sk-1", role: "planner", taskId: "T3", modelId: undefined },
    ] as any);
    const droppedMap = buildCryptMap(droppedTaskEvents, droppedTaskEvents.length);
    const staffPlot = droppedMap.plots.find((p) => p.kind === "staff");
    assert.ok(
      staffPlot?.residents.some((r) => r.id === "sk-1"),
      "sk-1 must be placed on the Staff plot after T3 is dropped"
    );
    for (const taskPlot of droppedMap.plots.filter((p) => p.kind === "task")) {
      assert.equal(
        taskPlot.residents.some((r) => r.id === "sk-1"),
        false,
        `sk-1 must not appear on task plot ${taskPlot.id}`
      );
    }
  });

  it("channel edge counts equal the number of matching events in the prefix", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.oneof(
            fc.record({
              tag: fc.constant("ask_raise" as const),
              id: fc.constantFrom("a1", "a2"),
              skeletonId: fc.constant("sk-1" as const),
            }),
            fc.record({
              tag: fc.constant("ask_answer" as const),
              id: fc.constantFrom("a1", "a2"),
              skeletonId: fc.constant("sk-1" as const),
            }),
            fc.record({
              tag: fc.constant("approval_req" as const),
              id: fc.constantFrom("p1", "p2"),
              skeletonId: fc.constant("sk-1" as const),
              expiresOffset: fc.constant(50_000),
            }),
            fc.record({
              tag: fc.constant("approval_res" as const),
              id: fc.constantFrom("p1", "p2"),
              skeletonId: fc.constant("sk-1" as const),
              decision: fc.constantFrom("approved", "expired"),
            }),
            fc.record({
              tag: fc.constant("msg" as const),
              from: fc.constant("owner" as const),
              to: fc.constant("sk-1" as const),
              cc: fc.constant("necromancer" as const),
            })
          ),
          { minLength: 0, maxLength: 30 }
        ),
        (tailSpecs) => {
          const setupSpecs: EventSpec[] = [
            { tag: "pact_draft", taskIds: ["T1"] },
            { tag: "raise_skel", id: "sk-1", role: "bonesetter", taskId: "T1" },
            { tag: "task_state", taskId: "T1", state: "running" },
          ];
          const events = materializeEvents([...setupSpecs, ...tailSpecs]);
          const cursor = events.length;
          const graph = buildChannelGraph(events, cursor);

          const expectedCounts = new Map<string, number>();
          const add = (from: string, to: string, kind: ChannelEdgeKind) => {
            const k = `${from}\0${to}\0${kind}`;
            expectedCounts.set(k, (expectedCounts.get(k) ?? 0) + 1);
          };

          for (const ev of events.slice(0, cursor)) {
            const d = (ev.data ?? {}) as Record<string, unknown>;
            if (ev.kind === "task.state" && d.state === "running") {
              add("necromancer", "sk-1", "dispatch");
            } else if (ev.kind === "ask.raised") {
              add("sk-1", "owner", "ask");
            } else if (ev.kind === "ask.answered") {
              add("owner", "sk-1", "answer");
            } else if (ev.kind === "approval.requested") {
              add("sk-1", "owner", "approval");
            } else if (ev.kind === "approval.resolved") {
              add("owner", "sk-1", d.decision === "approved" ? "approved" : "denied");
            } else if (ev.kind === "message.sent") {
              add("owner", "sk-1", "message");
              if (d.cc === "necromancer") {
                add("owner", "necromancer", "cc");
              }
            }
          }

          assert.equal(graph.edges.length, expectedCounts.size);
          for (const edge of graph.edges) {
            const k = `${edge.from}\0${edge.to}\0${edge.kind}`;
            assert.equal(edge.count, expectedCounts.get(k));
          }
        }
      ),
      { numRuns: 50 }
    );
  });
});
