/**
 * Planner grammar retry: when the first Pact fails grammar validation,
 * the live session is asked once to correct it using buildGrammarRetryPrompt.
 * Coverage retry still runs on whichever Pact parsed (at most two retries total).
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  buildGrammarRetryPrompt,
  generatePactWithPlanner,
  PactPlannerGrammarError,
} from "../../lib/pact/pact-planner";

function createDeathCertificate() {
  return {
    schemaVersion: "v1" as const,
    baseSha: "abc1234",
    runId: "run-grammar-retry-01",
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
        file: "cmd:exhume-run-grammar-01",
      },
    ],
    rows: [],
    runtimes: [],
    install: { step: "install" as const, command: "npm install", status: "passed" as const },
    build: { step: "build" as const, command: "npm run build", status: "passed" as const },
    test: { step: "test" as const, command: "npm test", status: "failed" as const },
  };
}

const MISSING_DEP_PACT = `# Tasks
- [ ] T1. Fix failing test
  - role: soul-stitcher
  - depends: T0
  - files: test/index.js
  - accept: npm test
  - hard: no
  - rules: M2
`;

const VALID_COVERED_PACT = `# Tasks
- [ ] T1. Fix failing test
  - role: soul-stitcher
  - depends:
  - files: test/index.js
  - accept: npm test
  - hard: no
  - rules: M2
`;

const VALID_UNCOVERED_PACT = `# Tasks
- [ ] T1. Refresh lockfile
  - role: bonesetter
  - depends:
  - files: package-lock.json
  - accept: npm install
  - hard: no
  - rules: M2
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

describe("buildGrammarRetryPrompt", () => {
  it("quotes the parser error and restates task ID, depends, and role rules", () => {
    const parserErr = "[line 3] Task T1 depends on missing task ID: 'T0'";
    const prompt = buildGrammarRetryPrompt(parserErr);

    assert.ok(prompt.includes(parserErr));
    assert.match(prompt, /T<n>/);
    assert.match(prompt, /depends/i);
    assert.match(prompt, /defined in this same Pact/i);
    assert.match(prompt, /bonesetter/);
    assert.match(prompt, /soul-stitcher/);
  });
});

describe("generatePactWithPlanner: grammar retry", () => {
  it("retries once when the first reply depends on missing T0 and succeeds when the second reply is valid", async () => {
    const { client, prompts } = createRecordingClient([
      MISSING_DEP_PACT,
      VALID_COVERED_PACT,
    ]);

    const result = await generatePactWithPlanner({
      runId: "run-grammar-retry-01",
      deathCertificate: createDeathCertificate(),
      sessionClient: client,
    });

    assert.equal(result.ok, true);
    assert.equal(result.tasks.length, 1);
    assert.equal(result.tasks[0].id, "T1");
    assert.equal(prompts.length, 2);
    assert.ok(
      prompts[1].includes("Task T1 depends on missing task ID: 'T0'"),
      "second prompt must quote the parser error message"
    );
  });

  it("throws PactPlannerGrammarError after two prompts when both replies fail grammar validation", async () => {
    const { client, prompts } = createRecordingClient([
      MISSING_DEP_PACT,
      MISSING_DEP_PACT,
    ]);

    await assert.rejects(
      generatePactWithPlanner({
        runId: "run-grammar-retry-01",
        deathCertificate: createDeathCertificate(),
        sessionClient: client,
      }),
      (err: unknown) => err instanceof PactPlannerGrammarError
    );

    assert.equal(prompts.length, 2);
  });

  it("sends only one prompt when the first reply parses and covers the Death Certificate", async () => {
    const { client, prompts } = createRecordingClient([VALID_COVERED_PACT]);

    const result = await generatePactWithPlanner({
      runId: "run-grammar-retry-01",
      deathCertificate: createDeathCertificate(),
      sessionClient: client,
    });

    assert.equal(result.ok, true);
    assert.equal(prompts.length, 1);
  });

  it("allows one grammar retry followed by one coverage retry (at most two retries total)", async () => {
    const { client, prompts } = createRecordingClient([
      MISSING_DEP_PACT,
      VALID_UNCOVERED_PACT,
      VALID_COVERED_PACT,
    ]);

    const result = await generatePactWithPlanner({
      runId: "run-grammar-retry-01",
      deathCertificate: createDeathCertificate(),
      sessionClient: client,
    });

    assert.equal(result.ok, true);
    assert.equal(prompts.length, 3);
    assert.ok(prompts[1].includes("Task T1 depends on missing task ID: 'T0'"));
    assert.ok(prompts[2].includes("cmd:exhume-run-grammar-01"));
  });

  it("leaves the plannerRunner path unchanged without retrying grammar errors", async () => {
    let calls = 0;

    await assert.rejects(
      generatePactWithPlanner({
        runId: "run-grammar-retry-01",
        deathCertificate: createDeathCertificate(),
        plannerRunner: async () => {
          calls += 1;
          return MISSING_DEP_PACT;
        },
      }),
      (err: unknown) => err instanceof PactPlannerGrammarError
    );

    assert.equal(calls, 1);
  });
});
