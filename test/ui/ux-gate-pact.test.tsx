/**
 * UX gate / tombstone / pact interaction coverage.
 *
 * The harness renders with renderToStaticMarkup (no DOM, no network), so live
 * focus behaviour is covered through the exported pure helpers plus static
 * markup assertions for the dialog semantics, seal lifecycle, collapse state
 * and transition hooks.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import {
  ReceiptViewer,
  getReceiptViewerFocusableElements,
  receiptViewerBackdropCloses,
  receiptViewerClosesOnEscape,
  receiptViewerNextFocusIndex,
  copyReceiptValue,
  RECEIPT_VIEWER_FOCUSABLE_SELECTOR,
  RECEIPT_COPY_RESET_MS,
} from "@/components/ReceiptViewer";
import { GateView, computeGateSealState } from "@/components/GateView";
import { SignalRuleGroups } from "@/components/SignalRuleGroups";
import { CommandRow, type CommandRowItem } from "@/components/CommandRow";
import { PactEditor } from "@/components/PactEditor";
import type { SignalChip as SignalChipType } from "@/lib/grimoire/autopsy";
import type { PactTask } from "@/lib/pact/pact-parser";

function render(el: React.ReactElement): string {
  return renderToStaticMarkup(el);
}

// Repository root, resolved from this test file (test/ui -> repo root), so the
// collapse- visibility contract can read the real stylesheet and components.
const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../.."
);
const GLOBALS_CSS = fs.readFileSync(
  path.join(REPO_ROOT, "app/globals.css"),
  "utf8"
);
function readComponent(name: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, "components", `${name}.tsx`), "utf8");
}

// ---------------------------------------------------------------------------
// 1. ReceiptViewer: Escape / backdrop / copy / focus-restore
// ---------------------------------------------------------------------------

describe("ReceiptViewer modal: scrim, panel and dialog semantics", () => {
  it("renders the scrim overlay and the animated dialog panel", () => {
    const html = render(
      <ReceiptViewer
        chip={{
          ruleId: "M3",
          file: "index.js",
          line: 3,
          target: "index.js:3",
          snippet: "const x = require('requests');",
        }}
        sha="abcdef1234567"
        onClose={() => {}}
      />
    );
    assert.ok(html.includes("crypt-modal-scrim"), "overlay uses the scrim class");
    assert.ok(
      html.includes("crypt-modal-panel"),
      "dialog panel uses the modal panel class"
    );
    assert.ok(html.includes('role="dialog"'));
    assert.ok(html.includes('aria-modal="true"'));
    assert.ok(html.includes('data-testid="receipt-viewer"'));
  });

  it("exposes a Copy snippet control and a polite live status region", () => {
    const html = render(
      <ReceiptViewer
        chip={{
          ruleId: "M1",
          file: "setup.py",
          line: 1,
          target: "setup.py:1",
          snippet: "import numpy",
        }}
        onClose={() => {}}
      />
    );
    assert.ok(html.includes('data-testid="receipt-viewer-copy"'));
    assert.ok(html.includes("Copy snippet"));
    assert.ok(html.includes('aria-live="polite"'));
    assert.ok(html.includes('role="status"'));
    assert.ok(html.includes('data-copy-status="idle"'));
  });

  it("renders nothing when there is no chip and no receipt", () => {
    assert.equal(render(<ReceiptViewer />), "");
  });
});

describe("ReceiptViewer focus + backdrop helpers", () => {
  it("exposes a focusable-element selector covering the standard controls", () => {
    assert.ok(RECEIPT_VIEWER_FOCUSABLE_SELECTOR.includes("button:not([disabled])"));
    assert.ok(RECEIPT_VIEWER_FOCUSABLE_SELECTOR.includes("input:not([disabled])"));
    assert.ok(RECEIPT_VIEWER_FOCUSABLE_SELECTOR.includes("a[href]"));
  });

  it("collects the focusable elements from a container in DOM order", () => {
    const first = { id: "first" } as unknown as HTMLElement;
    const second = { id: "second" } as unknown as HTMLElement;
    const container = {
      querySelectorAll: () => [first, second],
    } as unknown as HTMLElement;
    assert.deepEqual(getReceiptViewerFocusableElements(container), [first, second]);
    assert.deepEqual(getReceiptViewerFocusableElements(null), []);
  });

  it("closes on a backdrop click but not on a panel click", () => {
    const backdrop = { name: "backdrop" } as unknown as EventTarget;
    const panel = { name: "panel" } as unknown as EventTarget;
    assert.equal(receiptViewerBackdropCloses(backdrop, backdrop), true);
    assert.equal(receiptViewerBackdropCloses(panel, backdrop), false);
    assert.equal(receiptViewerBackdropCloses(null, backdrop), false);
  });

  it("only treats Escape as the dialog-dismiss key", () => {
    assert.equal(receiptViewerClosesOnEscape("Escape"), true);
    assert.equal(receiptViewerClosesOnEscape("Enter"), false);
    assert.equal(receiptViewerClosesOnEscape("Tab"), false);
  });

  it("cycles Tab focus forward and backward, wrapping at both ends", () => {
    // Three focusable controls: indices 0, 1, 2.
    assert.equal(receiptViewerNextFocusIndex(0, 3, false), 1);
    assert.equal(receiptViewerNextFocusIndex(2, 3, false), 0, "forward wraps to first");
    assert.equal(receiptViewerNextFocusIndex(1, 3, true), 0);
    assert.equal(receiptViewerNextFocusIndex(0, 3, true), 2, "backward wraps to last");
    // When focus is outside the panel, land on the first/last control.
    assert.equal(receiptViewerNextFocusIndex(-1, 3, false), 0);
    assert.equal(receiptViewerNextFocusIndex(-1, 3, true), 2);
    // Nothing to focus.
    assert.equal(receiptViewerNextFocusIndex(0, 0, false), -1);
  });

  it("copies the value to the clipboard and reports success", async () => {
    const written: string[] = [];
    const original = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: { clipboard: { writeText: async (v: string) => void written.push(v) } },
    });
    try {
      assert.equal(await copyReceiptValue("M1 index.js:3"), "copied");
      assert.deepEqual(written, ["M1 index.js:3"]);
    } finally {
      if (original) Object.defineProperty(globalThis, "navigator", original);
      else Reflect.deleteProperty(globalThis, "navigator");
    }
  });

  it("reports failure when the clipboard rejects or is unavailable", async () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: { clipboard: { writeText: async () => { throw new Error("denied"); } } },
    });
    try {
      assert.equal(await copyReceiptValue("x"), "failed");
    } finally {
      if (original) Object.defineProperty(globalThis, "navigator", original);
      else Reflect.deleteProperty(globalThis, "navigator");
    }
    // No clipboard at all also fails cleanly.
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: {},
    });
    try {
      assert.equal(await copyReceiptValue("x"), "failed");
    } finally {
      if (original) Object.defineProperty(globalThis, "navigator", original);
      else Reflect.deleteProperty(globalThis, "navigator");
    }
  });

  it("keeps a non-trivial copy-confirmation reset window", () => {
    assert.ok(
      Number.isFinite(RECEIPT_COPY_RESET_MS) && RECEIPT_COPY_RESET_MS >= 1000,
      "the copy confirmation stays up long enough to read"
    );
  });
});

// ---------------------------------------------------------------------------
// 2. GateView: seal state + suggestion state
// ---------------------------------------------------------------------------

describe("GateView seal lifecycle", () => {
  it("stays sealed on an untouched form", () => {
    assert.equal(computeGateSealState("", ""), "sealed");
  });

  it("breaks the seal open only with a clean URL, an invite code and open runs", () => {
    assert.equal(
      computeGateSealState("https://github.com/owner/repo", "CODE"),
      "unsealing"
    );
  });

  it("seals when live runs are paused or unavailable", () => {
    assert.equal(
      computeGateSealState("https://github.com/owner/repo", "CODE", {
        paused: true,
      }),
      "sealing"
    );
    assert.equal(
      computeGateSealState("https://github.com/owner/repo", "CODE", {
        unavailable: true,
      }),
      "sealing"
    );
  });

  it("seals on a partially filled or cleared form", () => {
    assert.equal(
      computeGateSealState("https://github.com/owner/repo", ""),
      "sealing"
    );
    assert.equal(computeGateSealState("", "CODE"), "sealing");
  });

  it("renders the Start Live Run seal in its initial sealed state", () => {
    const html = render(<GateView />);
    const button = html.match(
      /<button[^>]*data-testid="submit-start-run"[^>]*>[\s\S]*?<\/button>/
    );
    assert.ok(button, "submit button must render");
    assert.ok(button[0].includes("data-seal-badge="), "button carries a seal badge");
    assert.ok(!button[0].includes("is-unsealing"), "seal is not unsealing initially");
    assert.ok(!button[0].includes("is-sealing"), "seal is not sealing initially");
  });
});

describe("GateView suggested repository state", () => {
  it("renders each suggestion card with an aria-pressed attribute", () => {
    const html = render(<GateView />);
    const cards =
      html.match(
        /data-testid="gate-suggestion-[^"]+"[^>]*aria-pressed="(true|false)"/g
      ) ?? [];
    assert.equal(cards.length, 4, "all four suggestion cards carry aria-pressed");
    assert.ok(
      !html.includes('aria-pressed="true" data-testid="gate-suggestion'),
      "no suggestion is pre-selected"
    );
  });
});
// ---------------------------------------------------------------------------
// 3. SignalRuleGroups: aria-expanded defaults to open
// ---------------------------------------------------------------------------

function chip(overrides: Partial<SignalChipType> = {}): SignalChipType {
  return {
    ruleId: "M1",
    file: "index.js",
    line: 3,
    ...overrides,
  } as SignalChipType;
}

describe("SignalRuleGroups collapse state", () => {
  it("defaults every non-empty rule group to expanded", () => {
    const html = render(
      <SignalRuleGroups
        chipsByRule={{ M1: [chip()], M2: [chip({ ruleId: "M2", line: 9 })] }}
        ruleIds={["M1", "M2", "M3"]}
      />
    );
    assert.ok(
      html.includes('data-testid="rule-group-toggle-M1" aria-expanded="true"'),
      "M1 group is expanded on load"
    );
    assert.ok(
      html.includes('data-testid="rule-group-toggle-M2" aria-expanded="true"'),
      "M2 group is expanded on load"
    );
    assert.ok(html.includes('data-testid="signal-file-row"'));
    assert.ok(html.includes('data-testid="signal-chip"'));
    assert.ok(html.includes("crypt-chevron"));
  });

  it("keeps empty rule rows without a collapse toggle", () => {
    const html = render(
      <SignalRuleGroups chipsByRule={{ M1: [] }} ruleIds={["M1"]} />
    );
    assert.ok(html.includes('data-testid="rule-group-M1"'));
    assert.ok(!html.includes('data-testid="rule-group-toggle-M1"'));
  });
});

// ---------------------------------------------------------------------------
// 4. CommandRow: collapse state
// ---------------------------------------------------------------------------

describe("CommandRow collapse state", () => {
  const row: CommandRowItem = {
    step: "build",
    command: "npm run build",
    status: "failed",
    exitCode: 2,
    output: "Error: module missing",
  };

  it("exposes an aria-expanded toggle and a collapsed (but mounted) output box", () => {
    const html = render(<CommandRow row={row} />);
    const toggle = html.match(
      /<button[^>]*data-testid="command-row-view-output"[^>]*>/
    );
    assert.ok(toggle, "view output button must render");
    assert.ok(/aria-expanded="false"/.test(toggle[0]), "output starts collapsed");
    // The toggle points at a per-row unique output-box id (never a shared,
    // duplicate DOM id) so aria-controls always resolves to the right region.
    const controls = toggle[0].match(/aria-controls="([^"]+)"/);
    assert.ok(controls, "toggle declares aria-controls");
    const boxId = controls![1];
    assert.ok(
      boxId.startsWith("command-row-output-box"),
      "output box id keeps the command-row-output-box prefix"
    );
    assert.ok(html.includes("crypt-chevron"), "chevron affordance is present");
    // The collapse region stays mounted so the height transition can play and
    // aria-controls always resolves to a real element; it is hidden via
    // data-open / aria-hidden / inert while collapsed.
    const escaped = boxId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    assert.match(
      html,
      new RegExp(`\\sid="${escaped}"[^>]*data-open="false"`),
      "output box is mounted but collapsed via data-open"
    );
    assert.match(
      html,
      new RegExp(`\\sid="${escaped}"[^>]*aria-hidden="true"`),
      "collapsed output box is hidden from assistive tech"
    );
    assert.ok(
      html.includes('data-testid="command-row-output-text"'),
      "the output text node stays mounted for the transition"
    );
  });

  it("gives every row a unique output-box id so aria-controls stays unambiguous", () => {
    // Regression guard: rendering several rows must never emit duplicate DOM
    // ids, otherwise aria-controls on rows 2..N resolves to the first box only.
    const html = render(
      <div>
        <CommandRow row={row} />
        <CommandRow row={{ ...row, step: "test", command: "npm test" }} />
        <CommandRow row={{ ...row, step: "lint", command: "npm run lint" }} />
      </div>
    );
    const ids = [...html.matchAll(/\sid="(command-row-output-box[^"]*)"/g)].map(
      (m) => m[1]
    );
    assert.equal(ids.length, 3, "each row renders exactly one output box id");
    assert.equal(
      new Set(ids).size,
      ids.length,
      "no two rows share the same output-box DOM id"
    );
    const controls = [
      ...html.matchAll(/\saria-controls="(command-row-output-box[^"]*)"/g),
    ].map((m) => m[1]);
    assert.equal(controls.length, 3, "each toggle declares aria-controls");
    assert.deepEqual(
      [...controls].sort(),
      [...ids].sort(),
      "every aria-controls value matches a real per-row output box id"
    );
  });
});

// ---------------------------------------------------------------------------
// 5. PactEditor: spec tab + collapse transitions
// ---------------------------------------------------------------------------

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
      hard: false,
      hardFlag: false,
      hardRaw: "no",
      rules: ["M1"],
      ruleIds: ["M1"],
      line: 1,
    },
  ];
}

describe("PactEditor spec tabs + collapse transitions", () => {
  it("renders the spec tab panel container and all three spec tabs", () => {
    const html = render(
      <PactEditor
        runId="run-ux-1"
        initialData={{
          pactVersion: 1,
          phase: "pact_review",
          status: "ready",
          tasks: makeTasks(),
          markdown: "# Tasks\n\n- T1 Fix npm test crash",
          spec: { requirements: "", design: "", path: "spec/tasks.md" },
        }}
      />
    );
    assert.ok(
      html.includes("crypt-tab-panel"),
      "spec body uses the tab panel class"
    );
    for (const slug of ["requirements", "design", "tasks"]) {
      assert.ok(
        html.includes(`data-testid="pact-spec-tab-${slug}"`),
        `expected spec tab ${slug}`
      );
    }
  });

  it("wires aria-expanded collapse toggles for the new-task form and inline editor", () => {
    const html = render(
      <PactEditor
        runId="run-ux-2"
        initialData={{
          pactVersion: 1,
          phase: "pact_review",
          status: "ready",
          tasks: makeTasks(),
          markdown: "# Tasks",
        }}
      />
    );
    const addToggle = html.match(
      /<button[^>]*data-testid="pact-btn-add-task-open"[^>]*>/
    );
    assert.ok(addToggle, "add-task toggle must render");
    assert.ok(/aria-expanded="false"/.test(addToggle[0]), "new-task form starts collapsed");
    assert.ok(/aria-controls="pact-new-task-form"/.test(addToggle[0]));

    const editToggle = html.match(
      /<button[^>]*data-testid="task-btn-edit-T1"[^>]*>/
    );
    assert.ok(editToggle, "inline edit toggle must render");
    assert.ok(/aria-expanded="false"/.test(editToggle[0]), "inline editor starts collapsed");
    assert.ok(/aria-controls="task-edit-form-T1"/.test(editToggle[0]));
  });

  it("shows a stamped seal on the approved Continue to Legion banner", () => {
    const html = render(
      <PactEditor
        runId="run-ux-3"
        initialData={{
          pactVersion: 2,
          phase: "legion",
          status: "approved",
          tasks: makeTasks(),
          markdown: "# Tasks",
        }}
      />
    );
    assert.ok(html.includes('data-testid="pact-moved-on-notice"'));
    assert.ok(html.includes('data-testid="pact-continue-to-legion"'));
    const banner = html.match(
      /<div[^>]*data-testid="pact-moved-on-notice"[^>]*>[\s\S]*?<\/div>/
    );
    assert.ok(banner, "approved banner must render");
    assert.ok(banner[0].includes("crypt-stamp"), "banner seal is stamped");
  });
});

// ---------------------------------------------------------------------------
// 6. Collapse visibility contract (regression guard for the is-open bug)
//    renderToStaticMarkup never applies CSS, so the tests below tie the emitted
//    data-open attribute to the real stylesheet rule that makes a region
//    visible, and assert no component relies on the dead `is-open` modifier.
// ---------------------------------------------------------------------------

describe("crypt-collapse visibility contract", () => {
  it("hides the base collapse and only reveals it via data-open=\"true\"", () => {
    // Base rule: collapsed (0fr / transparent).
    assert.match(
      GLOBALS_CSS,
      /\.crypt-collapse\s*\{[^}]*grid-template-rows:\s*0fr/,
      "base collapse must start at 0fr"
    );
    assert.match(
      GLOBALS_CSS,
      /\.crypt-collapse\s*\{[^}]*opacity:\s*0/,
      "base collapse must be transparent"
    );
    // Open rule: expanded (1fr / opaque).
    assert.match(
      GLOBALS_CSS,
      /\.crypt-collapse\[data-open="true"\]\s*\{[^}]*grid-template-rows:\s*1fr/,
      "data-open=\"true\" must expand to 1fr"
    );
    assert.match(
      GLOBALS_CSS,
      /\.crypt-collapse\[data-open="true"\]\s*\{[^}]*opacity:\s*1/,
      "data-open=\"true\" must be opaque"
    );
    // There must be no `.crypt-collapse.is-open` escape hatch.
    assert.doesNotMatch(
      GLOBALS_CSS,
      /\.crypt-collapse\.is-open/,
      "the dead .is-open modifier must not exist"
    );
  });

  it("no in-scope component uses the dead `crypt-collapse is-open` modifier", () => {
    for (const name of ["CommandRow", "SignalRuleGroups", "PactEditor"]) {
      const src = readComponent(name);
      assert.ok(
        !src.includes("crypt-collapse is-open"),
        `${name}.tsx must not use the non-functional is-open modifier`
      );
      assert.ok(
        src.includes("data-open="),
        `${name}.tsx must open its collapse via a data-open attribute`
      );
    }
  });

  it("expanded rule-group body carries data-open=\"true\" alongside aria-expanded", () => {
    const html = render(
      <SignalRuleGroups chipsByRule={{ M1: [chip()] }} ruleIds={["M1"]} />
    );
    assert.ok(
      html.includes('data-testid="rule-group-toggle-M1" aria-expanded="true"'),
      "toggle is expanded on load"
    );
    assert.match(
      html,
      /id="rule-group-body-M1"[^>]*data-open="true"/,
      "the body is marked open through data-open, not a dead class"
    );
    assert.ok(html.includes('data-testid="signal-chip"'));
  });
});

// ---------------------------------------------------------------------------
// 7. Kiro spec tabs: complete ARIA tabs pattern (role/aria-controls/roving)
// ---------------------------------------------------------------------------

describe("PactEditor ARIA tabs pattern", () => {
  it("links each tab to a labelled tabpanel and uses a roving tabindex", () => {
    const html = render(
      <PactEditor
        runId="run-ux-tabs"
        initialData={{
          pactVersion: 1,
          phase: "pact_review",
          status: "ready",
          tasks: makeTasks(),
          markdown: "# Tasks",
          spec: { requirements: "", design: "", path: "spec/tasks.md" },
        }}
      />
    );
    // Panel is a real tabpanel labelled by the active tab.
    assert.ok(html.includes('id="pact-spec-panel"'));
    assert.ok(html.includes('role="tabpanel"'));
    assert.ok(
      html.includes('aria-labelledby="pact-spec-tab-tasks"'),
      "panel is labelled by the active (tasks) tab"
    );
    // Every tab controls the panel and has a stable id.
    for (const slug of ["requirements", "design", "tasks"]) {
      assert.ok(
        html.includes(`id="pact-spec-tab-${slug}"`),
        `tab ${slug} has an id`
      );
      assert.ok(
        html.includes('aria-controls="pact-spec-panel"'),
        `tab ${slug} is wired to the panel`
      );
    }
    // Roving tabindex: only the active tab is in the tab order.
    const activeTab = html.match(
      /<button[^>]*data-testid="pact-spec-tab-tasks"[^>]*>/
    );
    assert.ok(activeTab, "active tab must render");
    assert.ok(/tabindex="0"/.test(activeTab[0]), "active tab is tabbable");
    const inactiveTab = html.match(
      /<button[^>]*data-testid="pact-spec-tab-requirements"[^>]*>/
    );
    assert.ok(inactiveTab, "inactive tab must render");
    assert.ok(/tabindex="-1"/.test(inactiveTab[0]), "inactive tab is skipped");
  });

  it("keys the tab panel by the active spec file so the entrance replays", () => {
    const src = readComponent("PactEditor");
    assert.ok(
      src.includes("key={activeSpecFile}"),
      "the tab panel is keyed by activeSpecFile to replay its entrance"
    );
  });
});