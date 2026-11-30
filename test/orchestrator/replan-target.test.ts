/**
 * Which failed task a re-plan replaces, and which ids it supersedes. From the
 * pyfin recording: T3 (supersedes T1, T2) failed, and the second re-plan went
 * back to T1 with T1's stale evidence instead of T3's own failure.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  nextTaskNumber,
  pickReplanTarget,
  supersededChain,
} from "../../lib/orchestrator/run-orchestrator";

describe("re-plan target", () => {
  const tasks = [
    { id: "T1", supersedes: undefined },
    { id: "T2", supersedes: undefined },
    { id: "T3", supersedes: "T1, T2" },
  ];

  it("picks the latest failure no other task supersedes", () => {
    const failed = [tasks[0], tasks[2]];
    assert.equal(pickReplanTarget(tasks, failed).id, "T3");
  });

  it("falls back to the latest failure when every failure is superseded", () => {
    const all = [...tasks, { id: "T4", supersedes: "T3" }];
    const failed = [tasks[0], tasks[2]];
    assert.equal(pickReplanTarget(all, failed).id, "T3");
  });

  it("follows the supersede chain through earlier re-plan tasks", () => {
    const all = [...tasks, { id: "T4", supersedes: "T3" }];
    assert.deepEqual(supersededChain(all, "T4").sort(), ["T1", "T2", "T3"]);
    assert.deepEqual(supersededChain(all, "T1"), []);
  });

  it("does not loop on a self or cyclic supersede", () => {
    const all = [
      { id: "T1", supersedes: "T2" },
      { id: "T2", supersedes: "T1, T2" },
    ];
    assert.deepEqual(supersededChain(all, "T2"), ["T1"]);
  });

  it("numbers the next task after the highest id", () => {
    assert.equal(nextTaskNumber([{ id: "T1" }, { id: "T10" }, { id: "T3" }]), 11);
    assert.equal(nextTaskNumber([]), 1);
  });
});
