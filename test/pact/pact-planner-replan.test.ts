/**
 * Re-plan grammar: `supersedes` is accepted only in re-plan output, rejected in
 * an initial Pact, and a re-plan reply whose id collides with an existing task
 * triggers the grammar retry.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  generatePactWithPlanner,
  revisePactWithPlanner,
  PactPlannerGrammarError,
} from "../../lib/pact/pact-planner";
import { parsePact } from "../../lib/pact/pact-parser";

function createDeathCertificate() {
  return {
    schemaVersion: "v1" as const,
    baseSha: "abc1234",
    runId: "run-replan-01",
    primaryLanguage: "javascript" as const,
    packageManager: "npm" as const,
    createdAt: "2026-11-28T00:00:00.000Z",
    healthy: false,
    failureClasses: ["test_failure"],
    summary: "Tests fail on the baseline.",
    failures: [
      {
        class: "test_failure",
        step: "test" as const,
        message: "npm test exited with code 1",
        file: "cmd:exhume-run-replan-01",
      },
    ],
    rows: [],
    runtimes: [],
    install: { step: "install" as const, command: "npm install", status: "passed" as const },
    build: { step: "build" as const, command: "npm run build", status: "passed" as const },
    test: { step: "test" as const, command: "npm test", status: "failed" as const },
  };
}

// Existing merged task T1 that covers the DeathCertificate failure (its title
// contains the "test" stage the failure names).
const EXISTING_T1 = {
  id: "T1",
  title: "Fix failing test",
  role: "soul-stitcher" as const,
  dependencies: [],
  depends: [],
  dependsOn: [],
  files: ["test/index.js"],
  filesInScope: ["test/index.js"],
  acceptanceCommand: "npm test",
  accept: "npm test",
  hard: false,
  hardFlag: false,
  hardRaw: "no" as const,
  ruleIds: ["M2" as const],
  rules: ["M2" as const],
  line: 1,
};

const REPLAN_VALID = `# Tasks
- [ ] T2. Fix deprecated assertions
  - role: soul-stitcher
  - depends: T1
  - files: tests/test_pyfin.py
  - accept: python -m unittest discover -s tests
  - hard: no
  - rules: M2
  - supersedes: T1
`;

const REPLAN_COLLISION = `# Tasks
- [ ] T1. Duplicate id
  - role: soul-stitcher
  - depends:
  - files: tests/test_pyfin.py
  - accept: python -m unittest discover -s tests
  - hard: no
  - rules: M2
  - supersedes: T1
`;

const REPLAN_ECHO_THEN_NEW = `# Tasks
- [ ] T1. Original task echoed back
  - role: bonesetter
  - depends:
  - files: setup.py
  - accept: python -m pip install -e .
  - hard: no
  - rules: M1
- [ ] T2. Fix deprecated assertions
  - role: soul-stitcher
  - depends: T1
  - files: tests/test_pyfin.py
  - accept: python -m unittest discover -s tests
  - hard: no
  - rules: M2
  - supersedes: T1
`;

const INITIAL_WITH_SUPERSEDES = `# Tasks
- [ ] T1. Fix
  - role: soul-stitcher
  - depends:
  - files: test/index.js
  - accept: npm test
  - hard: no
  - rules: M2
  - supersedes: T0
`;

function createRecordingClient(replies: string[]) {
  const prompts: string[] = [];
  return {
    prompts,
    client: {
      async prompt(text: string): Promise<string> {
        prompts.push(text);
        return replies[Math.min(prompts.length - 1, replies.length - 1)];
      },
    },
  };
}

describe("Pact parser: supersedes key", () => {
  it("rejects supersedes in an initial Pact (unknown metadata)", () => {
    const result = parsePact(INITIAL_WITH_SUPERSEDES);
    assert.equal(result.ok, false);
    assert.ok(
      result.errors.some((e) => e.code === "UNKNOWN_METADATA"),
      "supersedes must be rejected without allowSupersedes"
    );
  });

  it("accepts supersedes when allowSupersedes is set", () => {
    const result = parsePact(INITIAL_WITH_SUPERSEDES, { allowSupersedes: true });
    assert.equal(result.ok, true);
    assert.equal(result.tasks[0].supersedes, "T0");
  });
});

describe("revisePactWithPlanner: re-plan mode", () => {
  it("accepts supersedes in re-plan output and records it on the task", async () => {
    const { client, prompts } = createRecordingClient([REPLAN_VALID]);

    const result = await revisePactWithPlanner({
      runId: "run-replan-01",
      deathCertificate: createDeathCertificate(),
      previousPact: "T1",
      previousVersion: 1,
      allowSupersedes: true,
      coverageTasks: [EXISTING_T1],
      sessionClient: client,
    });

    assert.equal(result.ok, true);
    assert.equal(result.tasks.length, 1);
    assert.equal(result.tasks[0].id, "T2");
    assert.equal(result.tasks[0].supersedes, "T1");
    assert.equal(result.version, 2);
    assert.equal(prompts.length, 1);
  });

  it("rejects supersedes in an initial Pact via generatePactWithPlanner", async () => {
    const { client } = createRecordingClient([INITIAL_WITH_SUPERSEDES]);
    await assert.rejects(
      generatePactWithPlanner({
        runId: "run-replan-01",
        deathCertificate: createDeathCertificate(),
        sessionClient: client,
      }),
      (err: unknown) =>
        err instanceof PactPlannerGrammarError &&
        /unparseable Pact/.test(err.message)
    );
  });

  it("retries the grammar once when a re-plan reply id collides with an existing task", async () => {
    const { client, prompts } = createRecordingClient([
      REPLAN_COLLISION,
      REPLAN_VALID,
    ]);

    const result = await revisePactWithPlanner({
      runId: "run-replan-01",
      deathCertificate: createDeathCertificate(),
      previousPact: "T1",
      previousVersion: 1,
      allowSupersedes: true,
      coverageTasks: [EXISTING_T1],
      sessionClient: client,
    });

    assert.equal(result.ok, true);
    assert.equal(result.tasks[0].id, "T2");
    assert.equal(prompts.length, 2);
    assert.match(prompts[1], /continue after the highest existing id/i);
  });

  it("renumbers an unmerged task echoed with changes into a new task that supersedes it", async () => {
    const { client, prompts } = createRecordingClient([REPLAN_COLLISION]);

    const result = await revisePactWithPlanner({
      runId: "run-replan-01",
      deathCertificate: createDeathCertificate(),
      previousPact: "T1",
      previousVersion: 1,
      allowSupersedes: true,
      coverageTasks: [EXISTING_T1],
      replaceableTaskIds: ["T1"],
      sessionClient: client,
    });

    assert.equal(result.ok, true);
    assert.equal(result.tasks.length, 1);
    assert.equal(result.tasks[0].id, "T2");
    assert.equal(result.tasks[0].supersedes, "T1");
    assert.deepEqual(result.tasks[0].files, ["tests/test_pyfin.py"]);
    assert.equal(prompts.length, 1);
  });

  it("drops echoed existing tasks and keeps only the new ones, without a retry", async () => {
    const { client, prompts } = createRecordingClient([REPLAN_ECHO_THEN_NEW]);

    const result = await revisePactWithPlanner({
      runId: "run-replan-01",
      deathCertificate: createDeathCertificate(),
      previousPact: "T1",
      previousVersion: 1,
      allowSupersedes: true,
      coverageTasks: [EXISTING_T1],
      sessionClient: client,
    });

    assert.equal(result.ok, true);
    assert.deepEqual(
      result.tasks.map((t) => t.id),
      ["T2"]
    );
    assert.equal(prompts.length, 1);
  });
});