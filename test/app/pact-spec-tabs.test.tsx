import test, { describe, it } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import {
  PactEditor,
  KIRO_SPEC_FILES,
  KIRO_SPEC_EMPTY_NOTICE,
} from "@/components/PactEditor";
import type { PactTask } from "@/lib/pact/pact-parser";

function makeTasks(): PactTask[] {
  return [
    {
      id: "T1",
      title: "Fix npm test crash",
      role: "soul-stitcher",
      dependencies: [],
      depends: [],
      dependsOn: [],
      files: ["lib/index.js"],
      filesInScope: ["lib/index.js"],
      acceptanceCommand: "npm test",
      accept: "npm test",
      hard: true,
      hardFlag: true,
      hardRaw: "yes",
      rules: ["M1"],
      ruleIds: ["M1"],
      line: 1,
    },
    {
      id: "T2",
      title: "Warden final check verification",
      role: "bonesetter",
      dependencies: ["T1"],
      depends: ["T1"],
      dependsOn: ["T1"],
      files: ["audit/**"],
      filesInScope: ["audit/**"],
      acceptanceCommand: "npm test",
      accept: "npm test",
      hard: false,
      hardFlag: false,
      hardRaw: "no",
      rules: ["M1"],
      ruleIds: ["M1"],
      line: 8,
    },
  ];
}

describe("Pact Kiro spec tabs", () => {
  it("renders the three Kiro spec file tabs", () => {
    const html = renderToStaticMarkup(
      <PactEditor
        runId="run-spec-1"
        initialData={{
          pactVersion: 1,
          phase: "pact_review",
          status: "ready",
          tasks: makeTasks(),
          markdown: "# Tasks\n\n- T1 Fix npm test crash",
          spec: {
            requirements: "",
            design: "",
            path: "spec/tasks.md",
          },
        }}
      />
    );

    for (const file of KIRO_SPEC_FILES) {
      const slug = file.replace(/\.md$/, "");
      assert.ok(
        html.includes(`data-testid="pact-spec-tab-${slug}"`),
        `Expected a tab for ${file}`
      );
      assert.ok(html.includes(file), `Expected the tab label ${file}`);
    }
    assert.ok(html.includes("Kiro spec file"));
    assert.ok(html.includes("spec/tasks.md"));
  });

  it('shows "Empty in this run" for an empty requirements.md', () => {
    const html = renderToStaticMarkup(
      <PactEditor
        runId="run-spec-2"
        initialData={{
          pactVersion: 1,
          phase: "pact_review",
          status: "ready",
          tasks: makeTasks(),
          markdown: "# Tasks\n\n- T1 Fix npm test crash",
          spec: {
            requirements: "",
            design: "",
            activeFile: "requirements.md",
          },
        }}
      />
    );

    assert.ok(html.includes("data-testid=\"pact-spec-empty\""));
    assert.ok(html.includes(KIRO_SPEC_EMPTY_NOTICE));
    assert.ok(html.includes("data-testid=\"pact-spec-tab-requirements\""));
  });

  it("keeps the task list unchanged and existing Pact test ids", () => {
    const html = renderToStaticMarkup(
      <PactEditor
        runId="run-spec-3"
        initialData={{
          pactVersion: 1,
          phase: "pact_review",
          status: "ready",
          tasks: makeTasks(),
          markdown: "# Tasks",
        }}
      />
    );

    assert.ok(html.includes('data-testid="pact-editor"'));
    assert.ok(html.includes('data-testid="pact-task-list"'));
    assert.ok(html.includes('data-testid="pact-task-item-T1"'));
    assert.ok(html.includes("Fix npm test crash"));
    assert.ok(html.includes("one kiro-cli session"));
    assert.ok(html.includes('data-testid="pact-btn-approve"'));
    assert.ok(html.includes("Approve Pact"));
  });
});