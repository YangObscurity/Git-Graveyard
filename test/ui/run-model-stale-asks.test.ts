/**
 * Stale-ask defence: an unanswered question (or approval) raised by a Skeleton
 * that later failed, was laid to rest, retired, or whose task went terminal must
 * not linger as a "Needs you" prompt while the run is still active.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { EventEnvelope } from "@/lib/events/types";
import { summarizeEvent } from "@/lib/ui/event-summary";
import {
  buildRunView,
  needsUserCount,
  openAsks,
  pendingApprovals,
  type RunEvent,
} from "@/lib/ui/run-model";

let seq = 0;
function ev(
  kind: string,
  data: Record<string, unknown> = {},
  extra: Partial<RunEvent> = {}
): RunEvent {
  seq += 1;
  return { seq, ts: 1_000_000 + seq * 1000, kind, actor: "test", data, ...extra };
}

/** A still-active Legion run with one Skeleton (sk-b, task T1) holding an ask + approval. */
function liveBase(): RunEvent[] {
  seq = 0;
  return [
    ev("run.queued", { url: "https://github.com/o/r", sha: "HEAD" }),
    ev("run.phase", { phase: "legion" }),
    ev("skeleton.raised", { role: "bonesetter" }, { skeletonId: "sk-b", taskId: "T1" }),
    ev(
      "approval.requested",
      { approvalId: "ap-1", argv: ["cat", "x"], cwd: "/w", expiresAt: 5_000_000 },
      { skeletonId: "sk-b" }
    ),
    ev("ask.raised", { askId: "ask-1", question: "Proceed?" }, { skeletonId: "sk-b", taskId: "T1" }),
  ];
}

describe("run-model hides stale asks from exited Skeletons", () => {
  it("sanity: the live base keeps the ask and the approval open", () => {
    const view = buildRunView(liveBase());
    assert.notEqual(view.phase, "done");
    assert.equal(openAsks(view).length, 1);
    assert.equal(pendingApprovals(view).length, 1);
    assert.equal(needsUserCount(view), 2);
  });

  it("drops the ask and approval once the Skeleton is laid to rest, while the run stays active", () => {
    const view = buildRunView([
      ...liveBase(),
      ev("skeleton.laid_to_rest", {}, { skeletonId: "sk-b" }),
    ]);

    assert.notEqual(view.phase, "done");
    assert.equal(view.skeletons[0].state, "laid_to_rest");
    assert.equal(openAsks(view).length, 0);
    assert.equal(pendingApprovals(view).length, 0);
    assert.equal(needsUserCount(view), 0);
    // Hidden from selectors only: the stored ask remains for the channel log.
    assert.equal(view.asks[0].status, "open");
  });

  it("drops the ask once the Skeleton reports state retired", () => {
    const view = buildRunView([
      ...liveBase(),
      ev("skeleton.state", { state: "retired" }, { skeletonId: "sk-b" }),
    ]);

    assert.notEqual(view.phase, "done");
    assert.equal(openAsks(view).length, 0);
    assert.equal(needsUserCount(view), 0);
  });

  it("drops the ask and approval once the Skeleton fails", () => {
    const view = buildRunView([
      ...liveBase(),
      ev("skeleton.failed", { reason: "boom" }, { skeletonId: "sk-b" }),
    ]);

    assert.notEqual(view.phase, "done");
    assert.equal(openAsks(view).length, 0);
    assert.equal(pendingApprovals(view).length, 0);
  });

  it("drops the ask when its linked task reaches superseded, even while its Skeleton still reads running", () => {
    const view = buildRunView([
      ...liveBase(),
      ev("task.state", { taskId: "T1", state: "superseded" }, { taskId: "T1" }),
    ]);

    assert.notEqual(view.phase, "done");
    assert.equal(view.skeletons[0].state, "running");
    assert.equal(openAsks(view).length, 0);
    assert.equal(needsUserCount(view), 0);
  });

  it("drops the ask when its linked task failed", () => {
    const view = buildRunView([
      ...liveBase(),
      ev("task.state", { taskId: "T1", state: "failed" }, { taskId: "T1" }),
    ]);

    assert.notEqual(view.phase, "done");
    assert.equal(openAsks(view).length, 0);
  });

  it("keeps an ask from an active running Skeleton with no tasks (sk-planner)", () => {
    seq = 0;
    const view = buildRunView([
      ev("run.queued", { url: "https://github.com/o/r", sha: "HEAD" }),
      ev("run.phase", { phase: "plan" }),
      ev("skeleton.raised", { role: "planner" }, { skeletonId: "sk-planner" }),
      ev("ask.raised", { askId: "ask-p", question: "Scope?" }, { skeletonId: "sk-planner" }),
    ]);

    assert.notEqual(view.phase, "done");
    assert.equal(view.skeletons[0].state, "running");
    assert.equal(openAsks(view).length, 1);
    assert.equal(openAsks(view)[0].askId, "ask-p");
  });

  it("keeps a retrying (rejected) task's ask open", () => {
    const view = buildRunView([
      ...liveBase(),
      ev("task.state", { taskId: "T1", state: "rejected" }, { taskId: "T1" }),
    ]);

    assert.notEqual(view.phase, "done");
    assert.equal(openAsks(view).length, 1);
  });

  it("keeps an orchestrator-level push_confirm ask that names no Skeleton or task", () => {
    seq = 0;
    const view = buildRunView([
      ev("run.queued", { url: "https://github.com/o/r", sha: "HEAD" }),
      ev("run.phase", { phase: "final_check" }),
      ev("ask.raised", { askId: "ask-push", question: "Push now?" }),
    ]);

    assert.notEqual(view.phase, "done");
    assert.equal(openAsks(view).length, 1);
    assert.equal(openAsks(view)[0].askId, "ask-push");
  });

  it("keeps a push_confirm ask open even when its Skeleton is terminal", () => {
    // The run-owned push_confirm names the Skeleton it was raised under, but its
    // Skeleton is laid to rest before the Owner answers. It must not be hidden
    // (only the ordinary ask from the same Skeleton is dropped).
    const view = buildRunView([
      ...liveBase(),
      ev(
        "ask.raised",
        { askId: "ask-push", question: "Push now?", kind: "push_confirm" },
        { skeletonId: "sk-b", taskId: "T1" }
      ),
      ev("skeleton.laid_to_rest", {}, { skeletonId: "sk-b" }),
    ]);

    assert.notEqual(view.phase, "done");
    assert.equal(view.skeletons[0].state, "laid_to_rest");
    assert.deepEqual(
      openAsks(view).map((a) => a.askId),
      ["ask-push"]
    );
  });

  it("keeps an ask whose task failed on the HITL continuation cap, while the run stays live", () => {
    seq = 0;
    const view = buildRunView([
      ev("run.queued", { url: "https://github.com/o/r", sha: "HEAD" }),
      ev("run.phase", { phase: "legion" }),
      ev("skeleton.raised", { role: "bonesetter" }, { skeletonId: "sk-b", taskId: "T1" }),
      ev(
        "ask.raised",
        { askId: "ask-hitl", question: "Which path should the migration take?" },
        { skeletonId: "sk-b", taskId: "T1" }
      ),
      ev(
        "task.state",
        {
          taskId: "T1",
          state: "failed",
          reason:
            "Exceeded maximum HITL continuation turns (4) with 1 ask(s) unresolved for task T1",
        },
        { skeletonId: "sk-b", taskId: "T1" }
      ),
    ]);

    assert.notEqual(view.phase, "done");
    assert.equal(view.tasks[0].hitlExhausted, true);
    assert.equal(openAsks(view).length, 1);
    assert.equal(openAsks(view)[0].askId, "ask-hitl");
  });

  it("still hides an ordinary failed task's ask (no HITL cap reason)", () => {
    const view = buildRunView([
      ...liveBase(),
      ev(
        "task.state",
        { taskId: "T1", state: "failed", reason: "container exited unexpectedly" },
        { taskId: "T1" }
      ),
    ]);

    assert.notEqual(view.phase, "done");
    assert.equal(view.tasks[0].hitlExhausted, undefined);
    assert.equal(openAsks(view).length, 0);
  });
});

describe("event-summary distinguishes a store-closed ask from an Owner answer", () => {
  function env(data: Record<string, unknown>): EventEnvelope {
    return {
      runId: "run-ask-closed",
      seq: 1,
      ts: 1_000,
      kind: "ask.answered",
      actor: "necromancer",
      data: data as EventEnvelope["data"],
    };
  }

  it("renders closed: true with the 'Ask closed' label", () => {
    assert.equal(
      summarizeEvent(env({ askId: "a1", answer: "skeleton exited", closed: true })),
      "Ask closed: skeleton exited"
    );
  });

  it("renders a real Owner answer with the 'Answer' label", () => {
    assert.equal(
      summarizeEvent(env({ askId: "a1", answer: "yes" })),
      "Answer: yes"
    );
    assert.equal(
      summarizeEvent(env({ askId: "a1", answer: "yes", closed: false })),
      "Answer: yes"
    );
  });
});
