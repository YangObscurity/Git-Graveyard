import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  buildChannelGraph,
  buildChannelGraphAt,
  buildCryptMap,
  buildCryptMapAt,
  createCryptMapIndex,
  pulseFor,
  pulseForAt,
  RECENT_EDGE_WINDOW,
} from "@/lib/ui/crypt-map-model";
import type { RunEvent } from "@/lib/ui/run-model";

const T40_PATH = join(
  process.cwd(),
  "output/recorded-runs/live-gulp-plumber-t40/events.ndjson"
);

function loadT40(): RunEvent[] {
  return readFileSync(T40_PATH, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as RunEvent);
}

function makeMaker() {
  let seq = 0;
  return function ev(
    kind: string,
    data: Record<string, unknown> = {},
    extra: Partial<RunEvent> = {}
  ): RunEvent {
    seq += 1;
    return {
      seq,
      ts: 1_795_000_000_000 + seq * 1000,
      kind,
      actor: "test",
      data,
      ...extra,
    };
  };
}

describe("crypt-map-model: recorded run live-gulp-plumber-t40", () => {
  const events = loadT40();

  it("folds to one plot T1 merged, staff plot with planner, done edge, and altar 1 of 1", () => {
    const map = buildCryptMap(events, events.length);

    assert.equal(map.altar.phase, "done");
    assert.equal(map.altar.mergedTasks, 1);
    assert.equal(map.altar.totalTasks, 1);
    assert.equal(map.altar.lastEventSeq, 66);

    assert.equal(map.plots.length, 2);

    const t1 = map.plots.find((p) => p.taskId === "T1");
    assert.ok(t1, "T1 plot must exist");
    assert.equal(t1.kind, "task");
    assert.equal(t1.status, "merged");
    assert.equal(t1.state, "merged");
    assert.equal(t1.merged, 1);
    assert.equal(t1.total, 1);
    assert.equal(t1.role, "soul-stitcher");
    assert.deepEqual(t1.wardenBadge, { ok: true, seq: 53 });
    assert.equal(t1.residents.length, 1);
    assert.equal(t1.residents[0].role, "soul-stitcher");
    assert.equal(t1.residents[0].modelId, "claude-opus-5.5");
    assert.equal(t1.residents[0].retired, true);
    assert.equal(t1.residents[0].mascotState, "done");

    const staff = map.plots.find((p) => p.kind === "staff");
    assert.ok(staff, "staff plot must exist");
    assert.equal(staff.taskId, null);
    assert.equal(staff.residents.length, 1);
    assert.equal(staff.residents[0].role, "planner");
    assert.equal(staff.residents[0].modelId, "claude-opus-5.5");
    assert.equal(staff.residents[0].retired, true);
    assert.equal(staff.residents[0].mascotState, "done");

    const doneEdge = map.edges.find((e) => e.kind === "done");
    assert.deepEqual(doneEdge, {
      kind: "done",
      from: "T1",
      to: "altar",
      seq: 55,
    });
    assert.equal(map.edges.filter((e) => e.kind === "waiting").length, 0);

    assert.equal(map.roster.pinned.role, "necromancer");
    assert.equal(map.roster.pinned.mascotState, "done");
    assert.equal(map.roster.pinned.modelId, null);
    assert.equal(map.roster.groups.retired.length, 2);
    assert.equal(map.roster.groups.active.length, 0);
    assert.equal(map.roster.groups.needsYou.length, 0);
    assert.equal(map.roster.groups.stalled.length, 0);
    assert.equal(map.roster.groups.standingBy.length, 0);
  });

  it("produces matching channel graph for T40 with dispatch, approvals, verdict, and merged", () => {
    const graph = buildChannelGraph(events, events.length);

    assert.equal(graph.nodes[0].id, "necromancer");
    assert.equal(graph.nodes[1].id, "owner");
    assert.equal(graph.nodes[1].label, "You");

    const stitcherId = "skel-T1-1-1794933983586";
    const plannerId = "planner-live-gulp-plumber-t40";

    const plannerNode = graph.nodes.find((n) => n.id === plannerId);
    assert.ok(plannerNode);
    assert.equal(plannerNode.interacted, false);

    const stitcherNode = graph.nodes.find((n) => n.id === stitcherId);
    assert.ok(stitcherNode);
    assert.equal(stitcherNode.interacted, true);
    assert.equal(stitcherNode.taskId, "T1");

    const dispatchEdge = graph.edges.find(
      (e) => e.from === "necromancer" && e.to === stitcherId && e.kind === "dispatch"
    );
    assert.ok(dispatchEdge);
    assert.equal(dispatchEdge.count, 1);

    const approvalEdge = graph.edges.find(
      (e) => e.from === stitcherId && e.to === "owner" && e.kind === "approval"
    );
    assert.ok(approvalEdge);
    assert.equal(approvalEdge.count, 8);

    const verdictEdge = graph.edges.find(
      (e) => e.from === "warden" && e.to === stitcherId && e.kind === "verdict"
    );
    assert.ok(verdictEdge);
    assert.equal(verdictEdge.count, 1);

    const mergedEdge = graph.edges.find(
      (e) => e.from === stitcherId && e.to === "necromancer" && e.kind === "merged"
    );
    assert.ok(mergedEdge);
    assert.equal(mergedEdge.count, 1);

    assert.equal(graph.current, null);

    const atMerged = buildChannelGraph(events, 55);
    assert.deepEqual(atMerged.current, {
      from: stitcherId,
      to: "necromancer",
      kind: "merged",
    });

    const pulse = pulseFor(events, 55);
    assert.ok(pulse);
    assert.equal(pulse.seq, 55);
    assert.deepEqual(pulse.channel, {
      from: stitcherId,
      to: "necromancer",
      kind: "merged",
    });
    assert.deepEqual(pulse.crypt, {
      from: "T1",
      to: "altar",
      kind: "done",
      plotId: "T1",
      residentId: stitcherId,
    });
  });

  it("checkpoint index matches full replay at every cursor", () => {
    const index = createCryptMapIndex(events, 10);
    for (const c of [0, 1, 13, 21, 22, 50, 53, 55, 66]) {
      assert.deepEqual(buildCryptMapAt(index, c), buildCryptMap(events, c));
      assert.deepEqual(buildChannelGraphAt(index, c), buildChannelGraph(events, c));
      assert.deepEqual(pulseForAt(index, c), pulseFor(events, c));
    }
  });
});

describe("crypt-map-model: synthetic roster groups, edges, and missing fields", () => {
  it("lands skeletons in active, needsYou, stalled, standingBy, and retired", () => {
    const ev = makeMaker();
    const events: RunEvent[] = [
      ev("run.phase", { phase: "legion" }, { actor: "necromancer" }),
      ev("pact.drafted", {
        pactVersion: 1,
        tasks: [
          { id: "T1", title: "Active task", role: "bonesetter" },
          { id: "T2", title: "Approval task", role: "soul-stitcher" },
          { id: "T3", title: "Rejected task", role: "bonesetter" },
        ],
      }),
      ev("pact.approved", { pactVersion: 1, approvedTaskIds: ["T1", "T2", "T3"] }),
      // Active resident on T1
      ev("task.state", { taskId: "T1", state: "running" }),
      ev("skeleton.raised", { role: "bonesetter", modelId: "model-a" }, { skeletonId: "sk-active", taskId: "T1" }),
      // Resident on T2 with pending approval
      ev("task.state", { taskId: "T2", state: "running" }),
      ev("skeleton.raised", { role: "soul-stitcher", modelId: "model-b" }, { skeletonId: "sk-appr", taskId: "T2" }),
      ev("approval.requested", { approvalId: "ap-1", argv: ["npm", "test"], expiresAt: 2_000_000_000_000 }, { skeletonId: "sk-appr" }),
      // Resident on T3 rejected
      ev("task.state", { taskId: "T3", state: "running" }),
      ev("skeleton.raised", { role: "bonesetter" }, { skeletonId: "sk-rej", taskId: "T3" }),
      ev("task.state", { taskId: "T3", state: "rejected" }, { taskId: "T3" }),
      // Staff skeleton with open ask -> needsYou
      ev("skeleton.raised", { role: "planner" }, { skeletonId: "sk-ask" }),
      ev("ask.raised", { askId: "ask-1", question: "Keep legacy config?" }, { skeletonId: "sk-ask" }),
      // Staff skeleton explicitly stalled -> stalled
      ev("skeleton.raised", { role: "scribe" }, { skeletonId: "sk-stalled" }),
      ev("skeleton.stalled", { role: "scribe", count: 3 }, { skeletonId: "sk-stalled" }),
      // Staff skeleton standing by -> standingBy
      ev("skeleton.raised", { role: "exhumer" }, { skeletonId: "sk-idle" }),
      ev("skeleton.state", { state: "idle" }, { skeletonId: "sk-idle" }),
    ];

    const map = buildCryptMap(events, events.length);

    assert.deepEqual(
      map.roster.groups.active.map((r) => r.id),
      ["sk-active"]
    );
    assert.deepEqual(
      map.roster.groups.needsYou.map((r) => r.id),
      ["sk-appr", "sk-ask"]
    );
    assert.deepEqual(
      map.roster.groups.stalled.map((r) => r.id),
      ["sk-stalled"]
    );
    assert.deepEqual(
      map.roster.groups.standingBy.map((r) => r.id),
      ["sk-idle"]
    );
    assert.deepEqual(
      map.roster.groups.retired.map((r) => r.id),
      ["sk-rej"]
    );

    const t3 = map.plots.find((p) => p.taskId === "T3");
    assert.ok(t3);
    assert.equal(t3.status, "rejected");
    assert.ok(
      map.edges.some((e) => e.kind === "rejected" && e.from === "T3" && e.to === "altar")
    );
    assert.equal(
      map.edges.filter((e) => e.kind === "waiting").length,
      2
    );
  });

  it("marks skeleton stalled after 3 consecutive expired approvals", () => {
    const ev = makeMaker();
    const events: RunEvent[] = [
      ev("run.phase", { phase: "legion" }, { actor: "necromancer" }),
      ev("skeleton.raised", { role: "bonesetter" }, { skeletonId: "sk-1" }),
      ev("approval.requested", { approvalId: "ap-1", argv: ["ls"], expiresAt: 1000 }, { skeletonId: "sk-1", ts: 500 }),
      ev("approval.resolved", { approvalId: "ap-1", decision: "expired" }, { skeletonId: "sk-1", ts: 1100 }),
      ev("approval.requested", { approvalId: "ap-2", argv: ["pwd"], expiresAt: 2000 }, { skeletonId: "sk-1", ts: 1200 }),
      ev("approval.resolved", { approvalId: "ap-2", decision: "expired" }, { skeletonId: "sk-1", ts: 2100 }),
      ev("approval.requested", { approvalId: "ap-3", argv: ["id"], expiresAt: 3000 }, { skeletonId: "sk-1", ts: 2200 }),
      ev("approval.resolved", { approvalId: "ap-3", decision: "denied (expired)" }, { skeletonId: "sk-1", ts: 3100 }),
    ];

    const map = buildCryptMap(events, events.length);
    assert.deepEqual(
      map.roster.groups.stalled.map((r) => r.id),
      ["sk-1"]
    );
  });

  it("keeps missing fields as null and drops recent message edges past RECENT_EDGE_WINDOW", () => {
    const ev = makeMaker();
    const events: RunEvent[] = [
      ev("pact.drafted", { tasks: [{ id: "T1" }] }),
      ev("skeleton.raised", {}, { skeletonId: "sk-1", taskId: "T1" }),
      ev("message.sent", { from: "sk-1", to: "necromancer", text: "Ping" }),
    ];
    for (let i = 0; i < RECENT_EDGE_WINDOW; i++) {
      events.push(ev("skeleton.log", { text: `step ${i}` }, { skeletonId: "sk-1" }));
    }

    const beforeWindowOut = buildCryptMap(events, 3);
    assert.equal(beforeWindowOut.edges.filter((e) => e.kind === "message").length, 1);

    const atEnd = buildCryptMap(events, events.length);
    assert.equal(atEnd.edges.filter((e) => e.kind === "message").length, 0);

    // Missing fields remain null (never invented)
    assert.equal(atEnd.altar.phase, null);
    const t1 = atEnd.plots.find((p) => p.taskId === "T1");
    assert.ok(t1);
    assert.equal(t1.title, null);
    assert.equal(t1.role, null);
    assert.equal(t1.state, null);
    assert.equal(t1.residents[0].role, null);
    assert.equal(t1.residents[0].modelId, null);

    // Cursor 0 has null current
    const zero = buildCryptMap(events, 0);
    assert.equal(zero.current, null);
    assert.equal(zero.altar.lastEventSeq, null);
  });

  it("builds current bodyMarkdown from real fields and redacts secrets", () => {
    const ev = makeMaker();
    const events: RunEvent[] = [
      ev("skeleton.raised", { role: "bonesetter" }, { skeletonId: "sk-1" }),
      ev("message.sent", {
        from: "sk-1",
        to: "necromancer",
        text: "Token ghp_aaaaaaaaaaaaaaaaaaaa123456 leaked",
      }),
      ev("command.result", {
        argv: ["npm", "test"],
        exitCode: 1,
        status: "failed",
      }, { skeletonId: "sk-1" }),
      ev("approval.requested", {
        approvalId: "ap-9",
        argv: ["rm", "-rf", "dist"],
        expiresAt: 1_795_000_060_000,
      }, { skeletonId: "sk-1" }),
    ];

    const atMsg = buildCryptMap(events, 2);
    assert.ok(atMsg.current);
    assert.equal(atMsg.current.target, "necromancer");
    assert.ok(!atMsg.current.bodyMarkdown.includes("ghp_aaaaaaaaaaaaaaaaaaaa123456"));
    assert.ok(atMsg.current.bodyMarkdown.includes("[REDACTED]"));

    const atCmd = buildCryptMap(events, 3);
    assert.ok(atCmd.current);
    assert.match(atCmd.current.bodyMarkdown, /npm test/);
    assert.match(atCmd.current.bodyMarkdown, /Exit code: 1/);

    const atAppr = buildCryptMap(events, 4);
    assert.ok(atAppr.current);
    assert.match(atAppr.current.bodyMarkdown, /rm -rf dist/);
    assert.match(atAppr.current.bodyMarkdown, /Expires at:/);
  });
});

describe("crypt-map-model: channel graph all edge kinds and endpoint dropping", () => {
  it("covers every channel edge kind, cc, denied-by-expiry, and current", () => {
    const ev = makeMaker();
    const events: RunEvent[] = [
      ev("pact.drafted", { tasks: [{ id: "T1", role: "bonesetter" }] }),
      ev("skeleton.raised", { role: "bonesetter" }, { skeletonId: "sk-1", taskId: "T1" }),
      ev("task.state", { taskId: "T1", state: "running" }),
      ev("message.sent", { from: "owner", to: "sk-1", cc: "necromancer", text: "Check logs" }),
      ev("ask.raised", { askId: "ask-1", question: "Proceed?" }, { skeletonId: "sk-1" }),
      ev("ask.answered", { askId: "ask-1", answer: "Yes" }, { skeletonId: "sk-1" }),
      ev("approval.requested", { approvalId: "ap-1", argv: ["npm", "ci"] }, { skeletonId: "sk-1" }),
      ev("approval.resolved", { approvalId: "ap-1", decision: "approved" }, { skeletonId: "sk-1" }),
      ev("approval.requested", { approvalId: "ap-2", argv: ["rm", "a"] }, { skeletonId: "sk-1" }),
      ev("approval.resolved", { approvalId: "ap-2", decision: "expired" }, { skeletonId: "sk-1" }),
      ev("verdict", { taskId: "T1", verdict: "approve" }, { actor: "warden" }),
      ev("task.merged", { taskId: "T1" }),
      // Missing endpoint must be dropped
      ev("message.sent", { from: "owner", to: "nonexistent-skel", text: "Ghost" }),
    ];

    const graph = buildChannelGraph(events, events.length);
    const edgeKinds = new Set(graph.edges.map((e) => e.kind));
    for (const expected of [
      "dispatch",
      "message",
      "cc",
      "ask",
      "answer",
      "approval",
      "approved",
      "denied",
      "verdict",
      "merged",
    ] as const) {
      assert.ok(edgeKinds.has(expected), `missing channel edge kind ${expected}`);
    }

    assert.equal(
      graph.edges.some((e) => e.to === "nonexistent-skel"),
      false
    );
    assert.equal(graph.current, null);

    const atCc = buildChannelGraph(events, 4);
    assert.deepEqual(atCc.current, { from: "owner", to: "sk-1", kind: "message" });

    const atDenied = buildChannelGraph(events, 10);
    assert.deepEqual(atDenied.current, { from: "owner", to: "sk-1", kind: "denied" });
  });
});

describe("crypt-map-model: staff plot and necromancer model", () => {
  it("staff plot is done (not pending) once the run is done", () => {
    const events = loadT40();
    const map = buildCryptMap(events, events.length);
    const staff = map.plots.find((p) => p.kind === "staff");
    assert.ok(staff, "expected a staff plot");
    // The t40 run is done; the planner retired, so the staff plot must not be
    // stuck on "pending" after the run finished.
    assert.notEqual(staff!.status, "pending");
    assert.equal(staff!.status, "merged");
  });

  it("necromancer roster row carries no model (orchestrator), never a reported model", () => {
    const events = loadT40();
    const map = buildCryptMap(events, events.length);
    assert.equal(map.roster.pinned.id, "necromancer");
    assert.equal(map.roster.pinned.modelId, null);
  });
});

describe("crypt-map-model: superseded tasks (pydot run-1796395037903-23c03346)", () => {
  it("shows a task skipped as superseded as finished, not Pending", () => {
    const ev = makeMaker();
    const events: RunEvent[] = [
      ev("task.state", { taskId: "T1", state: "ready" }, { taskId: "T1" }),
      ev("task.state", { taskId: "T1", state: "running" }, { taskId: "T1" }),
      ev(
        "task.state",
        { taskId: "T1", state: "failed", reason: "Blocker reported (scope): needs pydot/_dotparser.py" },
        { taskId: "T1" }
      ),
      ev("task.state", { taskId: "T4", state: "running" }, { taskId: "T4" }),
      ev("task.merged", { taskId: "T4" }, { taskId: "T4" }),
      ev("task.state", { taskId: "T1", state: "skipped", reason: "Superseded by T4" }, { taskId: "T1" }),
      ev("task.state", { taskId: "T5", state: "skipped", reason: "Not in approvedTaskIds" }, { taskId: "T5" }),
    ];
    const map = buildCryptMap(events, events.length);
    const t1 = map.plots.find((p) => p.taskId === "T1");
    const t4 = map.plots.find((p) => p.taskId === "T4");
    const t5 = map.plots.find((p) => p.taskId === "T5");
    assert.equal(t1?.status, "skipped");
    assert.equal(t1?.superseded, true);
    assert.equal(t4?.status, "merged");
    // Skipped for another reason: still finished, but not "Superseded".
    assert.equal(t5?.status, "skipped");
    assert.equal(t5?.superseded, undefined);
    assert.equal(map.altar.mergedTasks, 1);
  });

  it("retires a Skeleton whose task was skipped, instead of leaving it active", () => {
    const ev = makeMaker();
    const events: RunEvent[] = [
      ev("run.phase", { phase: "legion" }, { actor: "necromancer" }),
      ev("pact.drafted", {
        pactVersion: 1,
        tasks: [{ id: "T1", title: "First try", role: "soul-stitcher" }],
      }),
      ev("task.state", { taskId: "T1", state: "running" }),
      ev("skeleton.raised", { role: "soul-stitcher" }, { skeletonId: "sk-t1", taskId: "T1" }),
      ev("task.state", { taskId: "T1", state: "skipped", reason: "Superseded by T4" }, { taskId: "T1" }),
    ];
    const map = buildCryptMap(events, events.length);
    const t1 = map.plots.find((p) => p.taskId === "T1");
    assert.equal(t1?.residents[0]?.retired, true);
    assert.ok(map.roster.groups.retired.some((r) => r.id === "sk-t1"));
    assert.ok(!map.roster.groups.active.some((r) => r.id === "sk-t1"));
  });

  it("retires a stalled Skeleton once its task is skipped", () => {
    const ev = makeMaker();
    const events: RunEvent[] = [
      ev("run.phase", { phase: "legion" }, { actor: "necromancer" }),
      ev("pact.drafted", {
        pactVersion: 1,
        tasks: [{ id: "T1", title: "First try", role: "soul-stitcher" }],
      }),
      ev("task.state", { taskId: "T1", state: "running" }),
      ev("skeleton.raised", { role: "soul-stitcher" }, { skeletonId: "sk-t1", taskId: "T1" }),
      ev("skeleton.stalled", { role: "soul-stitcher", count: 3 }, { skeletonId: "sk-t1", taskId: "T1" }),
      ev("task.state", { taskId: "T1", state: "skipped", reason: "Superseded by T4" }, { taskId: "T1" }),
    ];
    const map = buildCryptMap(events, events.length);
    assert.ok(map.roster.groups.retired.some((r) => r.id === "sk-t1"));
    assert.ok(!map.roster.groups.stalled.some((r) => r.id === "sk-t1"));
  });

  it("does not carry an older Superseded reason onto a later state without one", () => {
    const ev = makeMaker();
    const events: RunEvent[] = [
      ev("task.state", { taskId: "T1", state: "failed", reason: "Superseded by T4" }, { taskId: "T1" }),
      ev("task.state", { taskId: "T1", state: "skipped" }, { taskId: "T1" }),
    ];
    const t1 = buildCryptMap(events, events.length).plots.find((p) => p.taskId === "T1");
    assert.equal(t1?.status, "skipped");
    assert.equal(t1?.superseded, undefined);
  });

  it("shows a skipped task as its prior state only before its skip is replayed", () => {
    const ev = makeMaker();
    const events: RunEvent[] = [
      ev("task.state", { taskId: "T1", state: "failed", reason: "x" }, { taskId: "T1" }),
      ev("task.state", { taskId: "T1", state: "skipped", reason: "Superseded by T2" }, { taskId: "T1" }),
    ];
    assert.equal(buildCryptMap(events, 1).plots.find((p) => p.taskId === "T1")?.status, "rejected");
    assert.equal(buildCryptMap(events, 2).plots.find((p) => p.taskId === "T1")?.status, "skipped");
  });
});
