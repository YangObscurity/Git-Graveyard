import { describe, it } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { GateView } from "@/components/GateView";
import { ExhumeView } from "@/components/ExhumeView";
import { PactEditor } from "@/components/PactEditor";
import type { PactTask } from "@/lib/pact/pact-parser";

function sampleTasks(): PactTask[] {
  return [
    {
      id: "T1",
      title: "Pin dependencies",
      role: "bonesetter",
      dependencies: [],
      depends: [],
      dependsOn: [],
      files: ["setup.py"],
      filesInScope: ["setup.py"],
      acceptanceCommand: "python -m unittest",
      accept: "python -m unittest",
      hard: false,
      hardFlag: false,
      hardRaw: "no",
      rules: ["M1"],
      ruleIds: ["M1"],
      line: 1,
    },
  ];
}

describe("WP-WEBLIVE UI: masked invite codes and Pact auto-follow/re-plan copy", () => {
  it("Item 5: GateView renders invite code as masked password field with accessible Show toggle", () => {
    const html = renderToStaticMarkup(<GateView />);

    assert.ok(html.includes('id="invite-code-input"'));
    assert.ok(html.includes('data-testid="invite-code-input"'));
    assert.ok(html.includes('for="invite-code-input"'));
    assert.match(
      html,
      /<input[^>]*id="invite-code-input"[^>]*type="password"[^>]*autoComplete="off"|<input[^>]*id="invite-code-input"[^>]*type="password"[^>]*autocomplete="off"/i
    );
    assert.ok(html.includes('data-testid="invite-code-toggle"'));
    assert.ok(html.includes('aria-label="Show invite code"'));
    assert.ok(html.includes('aria-pressed="false"'));
    assert.ok(html.includes(">Show</button>"));
  });

  it("Item 5: ExhumeView renders invite code as masked password field with accessible Show toggle", () => {
    const html = renderToStaticMarkup(
      <ExhumeView
        repoUrl="https://github.com/opendoor-labs/pyfin"
        sha="abcdef1234567890"
        queueState="Live runs: open"
      />
    );

    assert.ok(html.includes('id="tomb-invite-code"'));
    assert.ok(html.includes('data-testid="tomb-invite-code-input"'));
    assert.ok(html.includes('for="tomb-invite-code"'));
    assert.match(
      html,
      /<input[^>]*id="tomb-invite-code"[^>]*type="password"[^>]*autocomplete="off"/i
    );
    assert.ok(html.includes('data-testid="tomb-invite-code-toggle"'));
    assert.ok(html.includes('aria-label="Show invite code"'));
    assert.ok(html.includes('aria-pressed="false"'));
    assert.ok(html.includes(">Show</button>"));
  });

  it("Item 2 & 4: PactEditor documents auto-approved re-plans and renders Continue to Legion link when past Pact review", () => {
    const htmlReady = renderToStaticMarkup(
      <PactEditor
        runId="run-weblive-ui-1"
        initialData={{
          pactVersion: 1,
          phase: "pact_review",
          status: "ready",
          tasks: sampleTasks(),
        }}
      />
    );
    assert.ok(htmlReady.includes('data-testid="pact-replan-auto-note"'));
    assert.ok(
      htmlReady.includes(
        "Re-plan tasks are approved automatically within the run&#x27;s caps."
      ) ||
        htmlReady.includes(
          "Re-plan tasks are approved automatically within the run's caps."
        )
    );

    const htmlLegion = renderToStaticMarkup(
      <PactEditor
        runId="run-weblive-ui-1"
        initialData={{
          pactVersion: 1,
          phase: "legion",
          status: "approved",
          tasks: sampleTasks(),
        }}
      />
    );
    assert.ok(htmlLegion.includes('data-testid="pact-moved-on-notice"'));
    assert.ok(htmlLegion.includes('data-testid="pact-continue-to-legion"'));
    assert.ok(htmlLegion.includes("The Pact was approved. Continue to Legion"));
    assert.ok(htmlLegion.includes('href="/runs/run-weblive-ui-1/legion"'));

    const htmlDrafting = renderToStaticMarkup(
      <PactEditor
        runId="run-weblive-ui-1"
        initialData={{
          phase: "plan",
          status: "drafting",
          tasks: [],
        }}
      />
    );
    assert.ok(htmlDrafting.includes('data-testid="pact-drafting-screen"'));
    assert.ok(htmlDrafting.includes('data-testid="pact-btn-refresh"'));
    assert.ok(htmlDrafting.includes("Check status"));
  });
});
