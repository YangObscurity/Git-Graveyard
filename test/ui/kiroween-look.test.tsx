import { describe, it } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { Mascot, MASCOT_ROLES, type MascotState } from "@/components/ui/Mascot";
import { CryptNav } from "@/components/ui/CryptNav";
import { GateView } from "@/components/GateView";
import { BuiltWithKiroView } from "@/components/BuiltWithKiroView";

function render(el: React.ReactElement): string {
  return renderToStaticMarkup(el);
}

const MASCOT_STATES: readonly MascotState[] = [
  "idle",
  "working",
  "done",
  "failed",
];

describe("Mascot", () => {
  it("renders an SVG for every role in MASCOT_ROLES and every state", () => {
    assert.deepEqual(
      [...MASCOT_ROLES],
      [
        "necromancer",
        "planner",
        "exhumer",
        "bonesetter",
        "soul-stitcher",
        "warden",
        "scribe",
      ]
    );

    for (const role of MASCOT_ROLES) {
      for (const state of MASCOT_STATES) {
        const html = render(<Mascot role={role} size={48} state={state} />);
        assert.ok(html.includes("<svg"), `Expected SVG for ${role} (${state})`);
        assert.ok(
          html.includes(`data-mascot-role="${role}"`),
          `Expected data-mascot-role="${role}"`
        );
        assert.ok(
          html.includes(`data-mascot-state="${state}"`),
          `Expected data-mascot-state="${state}"`
        );
      }
    }
  });

  it("sets aria-hidden when untitled and exposes accessible name when titled", () => {
    const untitled = render(<Mascot role="necromancer" size={64} />);
    assert.ok(untitled.includes('aria-hidden="true"'));
    assert.ok(!untitled.includes('role="img"'));
    assert.ok(!untitled.includes("<title>"));

    const titled = render(
      <Mascot role="warden" size={48} title="Warden reviewer mascot" />
    );
    assert.ok(!titled.includes('aria-hidden="true"'));
    assert.ok(titled.includes('role="img"'));
    assert.ok(titled.includes('aria-label="Warden reviewer mascot"'));
    assert.ok(titled.includes("<title>Warden reviewer mascot</title>"));
  });

  it("renders a non-colour badge for done and failed states", () => {
    const doneHtml = render(<Mascot role="planner" size={48} state="done" />);
    assert.ok(doneHtml.includes('data-mascot-badge="done"'));
    assert.ok(doneHtml.includes("<path"));

    const failedHtml = render(
      <Mascot role="exhumer" size={48} state="failed" />
    );
    assert.ok(failedHtml.includes('data-mascot-badge="failed"'));
    assert.ok(failedHtml.includes("<path"));
  });
});

describe("Kiroween look integration in CryptNav, GateView, and BuiltWithKiroView", () => {
  it("preserves every existing data-testid and navigation data attribute in CryptNav", () => {
    const html = render(<CryptNav currentPath="/" />);
    const expectedTestIds: readonly string[] = [];
    for (const testId of expectedTestIds) {
      assert.ok(
        html.includes(`data-testid="${testId}"`),
        `Expected CryptNav data-testid="${testId}"`
      );
    }

    assert.ok(html.includes('data-ui-element="crypt-nav"'));
    for (const stage of ["gate", "tomb", "pact", "legion", "relic"]) {
      assert.ok(
        html.includes(`data-nav-stage="${stage}"`),
        `Expected data-nav-stage="${stage}"`
      );
    }
    for (const link of ["built-with-kiro", "admin", "history"]) {
      assert.ok(
        html.includes(`data-nav-link="${link}"`),
        `Expected data-nav-link="${link}"`
      );
    }
    assert.ok(html.includes("--kiro-purple"));
  });

  it("preserves every existing data-testid in GateView and includes mascots and kiro-panel", () => {
    const html = render(<GateView />);
    const expectedGateTestIds = [
      "gate-view",
      "health-badge",
      "health-badge-text",
      "repo-url-input",
      "invite-code-input",
      "commit-sha-input",
      "submit-start-run",
      "submit-diagnose-autopsy",
      "gate-footer",
    ];
    for (const testId of expectedGateTestIds) {
      assert.ok(
        html.includes(`data-testid="${testId}"`),
        `Expected GateView data-testid="${testId}"`
      );
    }

    assert.ok(html.includes("kiro-panel"));
    for (const role of [
      "necromancer",
      "planner",
      "bonesetter",
      "soul-stitcher",
      "warden",
      "scribe",
    ]) {
      assert.ok(
        html.includes(`data-mascot-role="${role}"`),
        `Expected GateView to render mascot "${role}"`
      );
    }
  });

  it("renders BuiltWithKiroView header as kiro-panel with the scribe mascot", () => {
    const html = render(<BuiltWithKiroView />);
    assert.ok(html.includes('data-testid="built-with-kiro-view"'));
    assert.ok(html.includes("kiro-panel"));
    assert.ok(html.includes('data-mascot-role="scribe"'));
  });
});
