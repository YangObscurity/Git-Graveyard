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
  RECEIPT_VIEWER_CLOSE_MS,
} from "@/components/ReceiptViewer";
import { GateView, computeGateSealState } from "@/components/GateView";
import { ExhumeView } from "@/components/ExhumeView";
import { SignalRuleGroups } from "@/components/SignalRuleGroups";
import { SignalChip } from "@/components/SignalChip";
import { CommandRow, type CommandRowItem } from "@/components/CommandRow";
import { PactDiff } from "@/components/PactDiff";
import { PactBudgetSettings } from "@/components/PactBudgetSettings";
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

  it("labels the copy control \"Copy location\" and names the file:line when there is no snippet", () => {
    const html = render(
      <ReceiptViewer
        chip={{
          ruleId: "M2",
          file: "app.py",
          line: 42,
          target: "app.py:42",
        }}
        onClose={() => {}}
      />
    );
    assert.ok(
      html.includes('data-testid="receipt-viewer-copy"'),
      "the copy control still renders without a snippet"
    );
    assert.ok(
      html.includes("Copy location"),
      "the visible label names the location that is copied"
    );
    assert.ok(
      !html.includes("Copy snippet"),
      "with no snippet the label must not claim to copy a snippet"
    );
    assert.ok(
      html.includes('aria-label="Copy location — app.py:42"'),
      "the aria-label must also say Copy location and name the copied value"
    );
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
  it("renders each suggestion button individually with aria-pressed=\"false\"", () => {
    const html = render(<GateView />);
    // Inspect each suggestion button's own opening tag so the assertion is not
    // sensitive to attribute order or to another button's neighbouring markup.
    const buttons =
      html.match(/<button[^>]*data-testid="gate-suggestion-[^"]*"[^>]*>/g) ?? [];
    assert.equal(buttons.length, 4, "all four suggestion cards render as buttons");
    for (const button of buttons) {
      assert.ok(
        button.includes('aria-pressed="false"'),
        `each suggestion button must start unpressed: ${button}`
      );
      assert.ok(
        !button.includes('aria-pressed="true"'),
        `no suggestion button may start pressed: ${button}`
      );
    }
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

  it("keeps empty rule groups without a collapse toggle, summarised once", () => {
    const html = render(
      <SignalRuleGroups chipsByRule={{ M1: [] }} ruleIds={["M1"]} />
    );
    assert.ok(html.includes('data-testid="rule-groups-empty"'));
    assert.ok(html.includes("M1: no signals detected"));
    assert.ok(!html.includes('data-testid="rule-group-toggle-M1"'));
    assert.ok(html.includes('data-testid="rule-group-M1"'));
    assert.ok(html.includes('data-signal-count="0"'));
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
    // Every tab controls the panel and has a stable id, checked on the exact tab
    // button element so each slug is verified individually.
    for (const slug of ["requirements", "design", "tasks"]) {
      const tab = html.match(
        new RegExp(`<button[^>]*data-testid="pact-spec-tab-${slug}"[^>]*>`)
      );
      assert.ok(tab, `tab ${slug} must render`);
      assert.ok(
        tab[0].includes('aria-controls="pact-spec-panel"'),
        `tab ${slug} must control the labelled panel`
      );
      assert.ok(
        tab[0].includes(`id="pact-spec-tab-${slug}"`),
        `tab ${slug} must carry its own id`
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

// ---------------------------------------------------------------------------
// 8. Gate & Pact regression guards (focus id, collapse leak, chevron, colors,
//    ExhumeView & PactEditor done banner, and mounted ReceiptViewer behaviour)
// ---------------------------------------------------------------------------

describe("PactEditor new-task-id focus + done banner", () => {
  it("renders id=\"new-task-id\" matching label htmlFor and cleans up rAF in useEffect", () => {
    const html = render(
      <PactEditor
        runId="run-ux-focus"
        initialData={{
          pactVersion: 1,
          phase: "pact_review",
          status: "ready",
          tasks: makeTasks(),
          markdown: "# Tasks",
        }}
      />
    );
    const inputTag = html.match(/<input[^>]*data-testid="new-task-id"[^>]*>/);
    assert.ok(inputTag, "new-task-id input must render");
    assert.ok(
      /\sid="new-task-id"/.test(inputTag[0]),
      "new-task-id input must declare HTML id=\"new-task-id\" so getElementById resolves"
    );
    assert.ok(
      html.includes('for="new-task-id"'),
      "Task ID label must be associated with id=\"new-task-id\""
    );

    const src = readComponent("PactEditor");
    assert.match(
      src,
      /useEffect\(\(\)\s*=>\s*\{[\s\S]*?if\s*\(newTaskOpen\)\s*\{[\s\S]*?requestAnimationFrame\([\s\S]*?getElementById\("new-task-id"\)\?\.focus\(\)[\s\S]*?return\s*\(\)\s*=>\s*cancelAnimationFrame\(/,
      "new-task focus transfer must live in useEffect with cancelAnimationFrame cleanup"
    );
    assert.doesNotMatch(
      src,
      /data-testid="pact-btn-add-task-open"[\s\S]*?onClick=\{[^}]*requestAnimationFrame/,
      "add-task button onClick must not fire an uncancelled requestAnimationFrame"
    );
  });

  it("renders crypt-enter on pact-run-done-notice when phase is done", () => {
    const html = render(
      <PactEditor
        runId="run-ux-done"
        initialData={{
          pactVersion: 1,
          phase: "done",
          status: "ready",
          tasks: makeTasks(),
          markdown: "# Tasks",
        }}
      />
    );
    const doneBanner = html.match(
      /<div[^>]*data-testid="pact-run-done-notice"[^>]*>/
    );
    assert.ok(doneBanner, "pact-run-done-notice must render when phase is done");
    assert.ok(
      doneBanner[0].includes("crypt-enter"),
      "pact-run-done-notice must carry crypt-enter"
    );
  });

  it("places Planned Tasks before uncovered failures, collapses mandatory wards into chips, uses crypt-panel surface, and quiets Delete/Stop", () => {
    const html = render(
      <PactEditor
        runId="run-ux-d01-d03"
        initialData={{
          pactVersion: 1,
          phase: "pact_review",
          status: "ready",
          tasks: makeTasks(),
          markdown: "# Tasks",
          spec: { requirements: "", design: "", path: "spec/tasks.md" },
          deathCertificate: {
            schemaVersion: "v1",
            baseSha: "1234567890abcdef1234567890abcdef12345678",
            primaryLanguage: "node",
            packageManager: "npm",
            createdAt: "2026-01-01T00:00:00.000Z",
            healthy: false,
            rows: [],
            runtimes: [],
            install: { step: "install", command: "npm install", status: "passed", exitCode: 0 },
            build: { step: "build", command: "npm run build", status: "passed", exitCode: 0 },
            test: { step: "test", command: "npm test", status: "failed", exitCode: 1 },
            failureClasses: ["uncovered_issue"],
            failures: [
              {
                class: "uncovered_issue",
                step: "build",
                message: "Uncovered failure",
                ruleId: "M5",
              },
            ],
            sha256: "deadbeef",
          },
        }}
      />
    );

    // D01: Planned tasks appear first inside pact-sheet, above uncovered-failures
    const sheetIdx = html.indexOf('data-testid="pact-sheet"');
    assert.ok(sheetIdx !== -1, "pact-sheet renders");
    const sheetStart = html.lastIndexOf("<section", sheetIdx);
    let sheetDepth = 0;
    let sheetEnd = -1;
    const sectionRe = /<\/?section\b/g;
    sectionRe.lastIndex = sheetStart;
    let secMatch: RegExpExecArray | null;
    while ((secMatch = sectionRe.exec(html)) !== null) {
      if (secMatch[0] === "<section") sheetDepth += 1;
      else sheetDepth -= 1;
      if (sheetDepth === 0) {
        sheetEnd = secMatch.index;
        break;
      }
    }
    assert.ok(sheetEnd > sheetIdx, "found matching closing </section> for pact-sheet");
    const sheetHtml = html.slice(sheetStart, sheetEnd);
    const taskListIdx = sheetHtml.indexOf('data-testid="pact-task-list"');
    const uncoveredIdx = sheetHtml.indexOf('data-testid="uncovered-failures"');
    assert.ok(taskListIdx !== -1 && uncoveredIdx !== -1);
    assert.ok(taskListIdx < uncoveredIdx, "pact-task-list must appear before uncovered-failures inside pact-sheet");

    // D01: Locked requirements are collapsed into the header Mandatory Wards chips (not duplicated inside pact-sheet)
    assert.ok(html.includes('data-testid="pact-locked-requirements-panel"'));
    assert.ok(html.includes('data-testid="locked-req-warden_final_check"'));
    assert.ok(html.includes('data-testid="locked-req-scribe_report"'));
    assert.ok(html.includes('data-testid="locked-req-grimoire_gate"'));
    assert.ok(!html.includes("Non-Removable Verification Requirements"));

    // D01: Destructive buttons use ghost/outline styles, never solid crypt-btn-danger
    assert.ok(!html.includes("crypt-btn-danger"));

    // D03: pact-sheet uses neutral crypt-panel surface (not olive crypt-sheet or purple kiro-panel tablist)
    const sheetMatch = html.match(/<section[^>]*data-testid="pact-sheet"[^>]*>/);
    assert.ok(sheetMatch);
    assert.ok(sheetMatch[0].includes("crypt-panel"));
    assert.ok(!sheetMatch[0].includes("crypt-sheet"));
    assert.ok(html.includes("Kiro spec file"));
    assert.ok(!html.includes("kiro-panel p-1.5"));
  });

  it("PactBudgetSettings renders a single column of rows, merged footnote, and violet cap bar at 100%", () => {
    const html = render(
      <PactBudgetSettings
        ceiling={{ maxMinutes: 60, maxParallel: 2, maxToolCalls: 100 }}
        budget={{ maxMinutes: 60, maxParallel: 2, maxToolCalls: 100 }}
        creditsReported={false}
      />
    );
    assert.ok(!html.includes("md:grid-cols-2"));
    assert.ok(html.includes('data-testid="budget-credits-note"'));
    assert.ok(html.includes('data-testid="budget-terms-note"'));
    assert.ok(html.includes("bg-[var(--kiro-purple)]"));
    assert.ok(!html.includes("bg-rose-400"));
  });
});

describe("ExhumeView entrance and restartKey contract", () => {
  it("renders the idle panel with crypt-enter and wires restartKey on Run Exhume again", () => {
    const html = render(
      <ExhumeView repoUrl="https://github.com/octocat/legacy" sha="abcdef1" />
    );
    assert.ok(html.includes('data-testid="exhume-section"'));
    const idlePanel = html.match(
      /<div[^>]*data-testid="exhume-idle-panel"[^>]*>/
    );
    assert.ok(idlePanel, "exhume-idle-panel must render in idle stage");
    assert.ok(
      idlePanel[0].includes("crypt-enter"),
      "exhume-idle-panel must carry crypt-enter"
    );

    const src = readComponent("ExhumeView");
    assert.match(
      src,
      /key=\{`exhume-idle-\$\{restartKey\}`\}/,
      "idle panel must be keyed by restartKey so Run Exhume again replays entrance"
    );
    assert.match(
      src,
      /onClick=\{handleStartOver\}[\s\S]*?Run Exhume again/,
      "Run Exhume again must invoke handleStartOver"
    );
  });
});

describe("PactDiff color redline", () => {
  it("never renders purple text classes and styles @@ hunks with spectral-violet left border + text-bone", () => {
    const html = render(
      <PactDiff
        currentVersion={2}
        previousVersion={1}
        diffText={"@@ -1,2 +1,2 @@\n-old line\n+new line"}
      />
    );
    assert.ok(
      !html.includes("text-[var(--spectral-violet)]") &&
        !/text-(?:violet|purple)-/.test(html),
      "PactDiff must not render purple text on dark surfaces"
    );
    const hunkSpan = html.match(/<span[^>]*>@@ -1,2 \+1,2 @@<\/span>/);
    assert.ok(hunkSpan, "diff hunk line must render");
    assert.ok(hunkSpan[0].includes("border-l-2"));
    assert.ok(hunkSpan[0].includes("border-l-[var(--spectral-violet)]"));
    assert.ok(hunkSpan[0].includes("text-bone"));
  });
});

describe("Collapsed .crypt-collapse layout leak and .crypt-chevron rotation", () => {
  it("keeps outer .crypt-collapse free of padding, margin, border and panel classes when collapsed", () => {
    const pactHtml = render(
      <PactEditor
        runId="run-ux-collapse"
        initialData={{
          pactVersion: 1,
          phase: "pact_review",
          status: "ready",
          tasks: makeTasks(),
          markdown: "# Tasks",
        }}
      />
    );
    const cmdHtml = render(
      <CommandRow
        row={{
          step: "test",
          command: "npm test",
          status: "failed",
          exitCode: 1,
          output: "boom",
        }}
      />
    );

    const collapsedTags = [
      pactHtml.match(/<div[^>]*id="pact-new-task-form"[^>]*>/)?.[0],
      pactHtml.match(/<div[^>]*id="task-edit-form-T1"[^>]*>/)?.[0],
      cmdHtml.match(/<div[^>]*data-testid="command-row-output-box"[^>]*>/)?.[0],
    ];

    for (const tag of collapsedTags) {
      assert.ok(tag, "collapsed wrapper tag must exist");
      assert.ok(tag.includes('data-open="false"'));
      const clsMatch = tag.match(/\sclass="([^"]*)"/);
      assert.ok(clsMatch, "collapsed wrapper must declare class");
      const classes = clsMatch[1].split(/\s+/).filter(Boolean);
      assert.deepEqual(
        classes,
        ["crypt-collapse"],
        `collapsed wrapper should only carry crypt-collapse (got: ${clsMatch[1]})`
      );
    }

    // Direct parents of .crypt-collapse must not apply space-y-* margin to the collapsed wrapper.
    const taskList = pactHtml.match(/<div[^>]*data-testid="pact-task-list"[^>]*>/);
    assert.ok(taskList && !/space-y-/.test(taskList[0]), "pact-task-list must not apply space-y-* over collapsed new-task form");
    const cmdRoot = cmdHtml.match(/<div[^>]*data-testid="command-row"[^>]*>/);
    assert.ok(cmdRoot && !/space-y-/.test(cmdRoot[0]), "command-row must not apply space-y-* over collapsed output box");
    const ruleGroupSrc = readComponent("SignalRuleGroups");
    assert.doesNotMatch(
      ruleGroupSrc,
      /className="crypt-panel p-4 space-y-/,
      "SignalRuleGroups section must not apply space-y-* over collapsed body"
    );
  });

  it("rotates .crypt-chevron 90deg clockwise from right-pointing chevron when aria-expanded=\"true\"", () => {
    assert.match(
      GLOBALS_CSS,
      /\[aria-expanded="true"\]\s*\.crypt-chevron\s*\{[^}]*transform:\s*rotate\(90deg\)/,
      "expanded chevron must rotate 90deg to point down"
    );
    assert.doesNotMatch(
      GLOBALS_CSS,
      /\[aria-expanded="true"\]\s*\.crypt-chevron\s*\{[^}]*rotate\(180deg\)/,
      "expanded chevron must not rotate 180deg"
    );
  });
});

// ---------------------------------------------------------------------------
// 9. Mounted ReceiptViewer behavioural test (Escape, backdrop, Tab trap, copy)
// ---------------------------------------------------------------------------

interface FakeEvent {
  type: string;
  key?: string;
  shiftKey?: boolean;
  target: unknown;
  currentTarget: unknown;
  defaultPrevented: boolean;
  propagationStopped: boolean;
  preventDefault(): void;
  stopPropagation(): void;
}

function createMinimalDomEnv() {
  type Listener = (ev: FakeEvent) => void;

  class FakeNode {
    nodeType: number;
    parentNode: FakeElement | null = null;
    childNodes: FakeNode[] = [];
    ownerDocument: FakeDocument;
    constructor(nodeType: number, ownerDocument: FakeDocument) {
      this.nodeType = nodeType;
      this.ownerDocument = ownerDocument;
    }
    get firstChild(): FakeNode | null {
      return this.childNodes[0] ?? null;
    }
    get lastChild(): FakeNode | null {
      return this.childNodes[this.childNodes.length - 1] ?? null;
    }
    get nextSibling(): FakeNode | null {
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx >= 0 ? this.parentNode.childNodes[idx + 1] ?? null : null;
    }
    get previousSibling(): FakeNode | null {
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx > 0 ? this.parentNode.childNodes[idx - 1] ?? null : null;
    }
  }

  class FakeText extends FakeNode {
    nodeValue: string;
    constructor(text: string, doc: FakeDocument) {
      super(3, doc);
      this.nodeValue = text;
    }
    set data(val: string) {
      this.nodeValue = String(val);
    }
    get data(): string {
      return this.nodeValue;
    }
    get textContent(): string {
      return this.nodeValue;
    }
    set textContent(val: string) {
      this.nodeValue = String(val);
    }
  }

  class FakeElement extends FakeNode {
    tagName: string;
    localName: string;
    style: Record<string, string> = {};
    attributes = new Map<string, string>();
    listeners = new Map<string, Set<Listener>>();
    disabled = false;
    tabIndex = 0;
    multiple = false;
    selected = false;
    defaultSelected = false;

    constructor(tag: string, doc: FakeDocument) {
      super(1, doc);
      this.localName = tag.toLowerCase();
      this.tagName = tag.toUpperCase();
    }

    get id(): string {
      return this.attributes.get("id") ?? "";
    }
    set id(val: string) {
      this.setAttribute("id", val);
    }
    get nodeName(): string {
      return this.tagName;
    }
    get type(): string {
      return (
        this.attributes.get("type") ??
        (this.localName === "input"
          ? "text"
          : this.localName === "select"
          ? "select-one"
          : "")
      );
    }
    set type(val: string) {
      this.attributes.set("type", String(val));
    }
    get className(): string {
      return this.attributes.get("class") ?? "";
    }
    set className(val: string) {
      this.setAttribute("class", val);
    }
    set textContent(val: string) {
      this.childNodes = val ? [new FakeText(String(val), this.ownerDocument)] : [];
      if (this.childNodes[0]) this.childNodes[0].parentNode = this;
    }
    get textContent(): string {
      return this.childNodes
        .map((c) => ("textContent" in c ? (c as { textContent: string }).textContent : ""))
        .join("");
    }
    appendChild<T extends FakeNode>(child: T): T {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    }
    insertBefore<T extends FakeNode>(child: T, ref: FakeNode | null): T {
      if (!ref) return this.appendChild(child);
      if (child.parentNode) child.parentNode.removeChild(child);
      const idx = this.childNodes.indexOf(ref);
      if (idx < 0) return this.appendChild(child);
      child.parentNode = this;
      this.childNodes.splice(idx, 0, child);
      return child;
    }
    removeChild<T extends FakeNode>(child: T): T {
      const idx = this.childNodes.indexOf(child);
      if (idx >= 0) {
        const active = this.ownerDocument.activeElement;
        if (
          active &&
          ((child as FakeNode) === active ||
            (child instanceof FakeElement && child.contains(active)))
        ) {
          this.ownerDocument.activeElement = this.ownerDocument.body;
        }
        this.childNodes.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    }
    setAttribute(name: string, value: string): void {
      const str = String(value);
      this.attributes.set(name, str);
      if (name === "disabled") this.disabled = true;
      if (name === "tabindex") this.tabIndex = Number(str);
    }
    getAttribute(name: string): string | null {
      return this.attributes.get(name) ?? null;
    }
    removeAttribute(name: string): void {
      this.attributes.delete(name);
      if (name === "disabled") this.disabled = false;
    }
    hasAttribute(name: string): boolean {
      return this.attributes.has(name);
    }
    addEventListener(type: string, fn: Listener): void {
      let set = this.listeners.get(type);
      if (!set) {
        set = new Set();
        this.listeners.set(type, set);
      }
      set.add(fn);
    }
    removeEventListener(type: string, fn: Listener): void {
      this.listeners.get(type)?.delete(fn);
    }
    dispatchEvent(ev: FakeEvent): boolean {
      let cur: FakeElement | null = this;
      while (cur) {
        ev.currentTarget = cur;
        const set = cur.listeners.get(ev.type);
        if (set) {
          for (const fn of [...set]) {
            fn(ev);
          }
        }
        if (ev.propagationStopped) break;
        cur = cur.parentNode;
      }
      return !ev.defaultPrevented;
    }
    focus(): void {
      this.ownerDocument.activeElement = this;
    }
    contains(other: unknown): boolean {
      let cur: FakeNode | null = other instanceof FakeNode ? other : null;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    }
    get options(): FakeElement[] {
      const opts: FakeElement[] = [];
      const walk = (node: FakeElement) => {
        for (const child of node.childNodes) {
          if (child instanceof FakeElement) {
            if (child.localName === "option") opts.push(child);
            else walk(child);
          }
        }
      };
      walk(this);
      return opts;
    }
    get value(): string {
      if (this.localName === "select") {
        const sel = this.options.find((o) => o.selected) ?? this.options[0];
        return sel ? sel.value : "";
      }
      return this.attributes.get("value") ?? "";
    }
    set value(val: string) {
      this.attributes.set("value", String(val));
      if (this.localName === "select") {
        for (const o of this.options) {
          o.selected = o.value === String(val);
        }
      }
    }
    get defaultValue(): string {
      return this.attributes.get("value") ?? "";
    }
    set defaultValue(val: string) {
      if (!this.attributes.has("value")) {
        this.attributes.set("value", String(val));
      }
    }
    get checked(): boolean {
      return this.attributes.has("checked");
    }
    set checked(val: boolean) {
      if (val) this.attributes.set("checked", "");
      else this.attributes.delete("checked");
    }
    getElementById(id: string): FakeElement | null {
      for (const child of this.childNodes) {
        if (child instanceof FakeElement) {
          if (child.id === id) return child;
          const found = child.getElementById(id);
          if (found) return found;
        }
      }
      return null;
    }
    querySelectorAll(selector: string): FakeElement[] {
      const results: FakeElement[] = [];
      const matchFocusable = selector === RECEIPT_VIEWER_FOCUSABLE_SELECTOR;
      const walk = (node: FakeElement) => {
        for (const child of node.childNodes) {
          if (child instanceof FakeElement) {
            if (matchFocusable) {
              const tag = child.localName;
              const isControl =
                ((tag === "button" || tag === "input" || tag === "select" || tag === "textarea") &&
                  !child.disabled) ||
                (tag === "a" && child.hasAttribute("href")) ||
                (child.hasAttribute("tabindex") && child.getAttribute("tabindex") !== "-1");
              if (isControl) results.push(child);
            }
            walk(child);
          }
        }
      };
      walk(this);
      return results;
    }
    findByTestId(testId: string): FakeElement | null {
      for (const child of this.childNodes) {
        if (child instanceof FakeElement) {
          if (child.getAttribute("data-testid") === testId) return child;
          const found = child.findByTestId(testId);
          if (found) return found;
        }
      }
      return null;
    }
  }

  class FakeDocument {
    nodeType = 9;
    activeElement: FakeElement | null = null;
    body: FakeElement;
    documentElement: FakeElement;
    defaultView: unknown = null;
    oninput = null;
    onchange = null;
    listeners = new Map<string, Set<Listener>>();
    constructor() {
      this.documentElement = new FakeElement("html", this);
      this.body = new FakeElement("body", this);
      this.documentElement.appendChild(this.body);
      this.activeElement = this.body;
    }
    createElement(tag: string): FakeElement {
      return new FakeElement(tag, this);
    }
    createElementNS(_ns: string, tag: string): FakeElement {
      return new FakeElement(tag, this);
    }
    createTextNode(text: string): FakeText {
      return new FakeText(text, this);
    }
    createComment(text: string): FakeNode {
      const n = new FakeNode(8, this);
      void text;
      return n;
    }
    addEventListener(type: string, fn: Listener): void {
      let set = this.listeners.get(type);
      if (!set) {
        set = new Set();
        this.listeners.set(type, set);
      }
      set.add(fn);
    }
    removeEventListener(type: string, fn: Listener): void {
      this.listeners.get(type)?.delete(fn);
    }
    getElementById(id: string): FakeElement | null {
      return this.documentElement.getElementById(id);
    }
  }

  const doc = new FakeDocument();
  const winListeners = new Map<string, Set<Listener>>();
  const win: Record<string, unknown> & {
    document: FakeDocument;
    addEventListener(type: string, fn: Listener): void;
    removeEventListener(type: string, fn: Listener): void;
    dispatchEvent(ev: FakeEvent): boolean;
  } = {
    document: doc,
    HTMLIFrameElement: class {},
    HTMLElement: FakeElement,
    location: { protocol: "https:" },
    getSelection: () => null,
    addEventListener(type: string, fn: Listener) {
      let set = winListeners.get(type);
      if (!set) {
        set = new Set();
        winListeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type: string, fn: Listener) {
      winListeners.get(type)?.delete(fn);
    },
    dispatchEvent(ev: FakeEvent) {
      ev.currentTarget = win;
      for (const fn of [...(winListeners.get(ev.type) ?? [])]) {
        fn(ev);
      }
      return !ev.defaultPrevented;
    },
  };
  win.top = win;
  win.self = win;
  doc.defaultView = win;

  function makeEvent(
    type: string,
    target: unknown,
    opts: { key?: string; shiftKey?: boolean } = {}
  ): FakeEvent {
    return {
      type,
      key: opts.key,
      shiftKey: opts.shiftKey ?? false,
      target,
      currentTarget: target,
      defaultPrevented: false,
      propagationStopped: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {
        this.propagationStopped = true;
      },
    };
  }

  return { doc, win, winListeners, makeEvent };
}

describe("ReceiptViewer mounted DOM behaviour (React 19 createRoot)", () => {
  it("moves focus in, traps Tab/Shift+Tab, closes via Escape/backdrop with the .is-closing animation (immediate under reduced motion), copies with timer reset, and cleans up on unmount", async () => {
    const { doc, win, winListeners, makeEvent } = createMinimalDomEnv();
    const prevWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
    const prevDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
    const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    const prevActEnv = Object.getOwnPropertyDescriptor(
      globalThis,
      "IS_REACT_ACT_ENVIRONMENT"
    );

    const copiedTexts: string[] = [];
    Object.defineProperty(globalThis, "window", { configurable: true, value: win });
    Object.defineProperty(globalThis, "document", { configurable: true, value: doc });
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: {
        userAgent: "node",
        clipboard: { writeText: async (v: string) => void copiedTexts.push(v) },
      },
    });
    Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", {
      configurable: true,
      value: true,
    });

    let root: ReturnType<typeof import("react-dom/client").createRoot> | null = null;
    let mounted = false;

    try {
      const { createRoot } = await import("react-dom/client");
      const triggerBtn = doc.createElement("button");
      doc.body.appendChild(triggerBtn);
      triggerBtn.focus();
      assert.equal(doc.activeElement, triggerBtn);

      const container = doc.createElement("div");
      doc.body.appendChild(container);

      let closeCalls = 0;
      root = createRoot(container as unknown as HTMLElement);

      await React.act(async () => {
        root!.render(
          <ReceiptViewer
            chip={{
              ruleId: "M3",
              file: "index.js",
              line: 12,
              target: "index.js:12",
              snippet: "const req = require('requests');",
            }}
            sha="abcdef1234567"
            onClose={() => {
              closeCalls += 1;
            }}
          />
        );
      });
      mounted = true;

      // ReceiptViewer renders its fixed overlay through a portal into <body>, so
      // the mounted dialog is a sibling of `container`, not a descendant.
      const overlay = doc.body.findByTestId("receipt-viewer-overlay");
      const panel = doc.body.findByTestId("receipt-viewer");
      const closeBtn = doc.body.findByTestId("receipt-viewer-close");
      const copyBtn = doc.body.findByTestId("receipt-viewer-copy");
      assert.ok(overlay && panel && closeBtn && copyBtn, "mounted modal elements exist");

      // 1. Focus moves into the dialog's Close button on open.
      assert.equal(doc.activeElement, closeBtn, "initial focus moves to close button");

      // 2. Tab cycles forward and wraps from last back to first; Shift+Tab wraps backward.
      const focusables = panel.querySelectorAll(RECEIPT_VIEWER_FOCUSABLE_SELECTOR);
      assert.equal(focusables.length, 3, "header Close, Copy snippet, footer Close");
      assert.equal(focusables[0], closeBtn);
      assert.equal(focusables[1], copyBtn);

      const tab1 = makeEvent("keydown", closeBtn, { key: "Tab" });
      win.dispatchEvent(tab1);
      assert.equal(tab1.defaultPrevented, true);
      assert.equal(doc.activeElement, copyBtn);

      // Wrap backward from first back to last.
      closeBtn.focus();
      const shiftTab = makeEvent("keydown", closeBtn, { key: "Tab", shiftKey: true });
      win.dispatchEvent(shiftTab);
      assert.equal(shiftTab.defaultPrevented, true);
      assert.equal(doc.activeElement, focusables[2]);

      // 3. Backdrop mousedown plays the `.is-closing` exit animation on both the
      //    scrim and the panel, then closes after RECEIPT_VIEWER_CLOSE_MS.
      //    A mousedown inside the panel must never close.
      panel.dispatchEvent(makeEvent("mousedown", panel));
      assert.equal(closeCalls, 0, "clicking inside panel must not close");
      await React.act(async () => {
        overlay.dispatchEvent(makeEvent("mousedown", overlay));
      });
      assert.equal(closeCalls, 0, "backdrop close waits for the exit animation");
      assert.ok(
        overlay.className.includes("is-closing"),
        "scrim enters .is-closing before unmount"
      );
      assert.ok(
        panel.className.includes("is-closing"),
        "panel enters .is-closing before unmount"
      );
      await React.act(async () => {
        await new Promise((r) => setTimeout(r, RECEIPT_VIEWER_CLOSE_MS + 40));
      });
      assert.equal(closeCalls, 1, "backdrop mousedown must close after the animation");
      assert.ok(
        !overlay.className.includes("is-closing"),
        "is-closing is cleared once the close resolves"
      );

      // 4. Escape stops propagation and closes through the same animated path.
      const esc = makeEvent("keydown", panel, { key: "Escape" });
      await React.act(async () => {
        win.dispatchEvent(esc);
      });
      assert.equal(esc.propagationStopped, true);
      assert.ok(panel.className.includes("is-closing"), "Escape enters .is-closing");
      assert.equal(closeCalls, 1, "Escape close waits for the exit animation");
      await React.act(async () => {
        await new Promise((r) => setTimeout(r, RECEIPT_VIEWER_CLOSE_MS + 40));
      });
      assert.equal(closeCalls, 2, "Escape must invoke onClose after the animation");

      // 5. Clicking Copy snippet writes to clipboard, updates status, and resets after RECEIPT_COPY_RESET_MS.
      await React.act(async () => {
        copyBtn.dispatchEvent(makeEvent("click", copyBtn));
      });
      assert.deepEqual(copiedTexts, ["const req = require('requests');"]);
      assert.equal(copyBtn.getAttribute("data-copy-status"), "copied");

      await React.act(async () => {
        await new Promise((r) => setTimeout(r, RECEIPT_COPY_RESET_MS + 60));
      });
      assert.equal(copyBtn.getAttribute("data-copy-status"), "idle");

      // 6. Under data-ui-reduced-motion="true" every close path resolves
      //    immediately and never applies `.is-closing`.
      doc.documentElement.setAttribute("data-ui-reduced-motion", "true");
      await React.act(async () => {
        win.dispatchEvent(makeEvent("keydown", panel, { key: "Escape" }));
      });
      assert.equal(closeCalls, 3, "reduced motion closes immediately");
      assert.ok(
        !panel.className.includes("is-closing"),
        "no exit animation under reduced motion"
      );
      doc.documentElement.removeAttribute("data-ui-reduced-motion");

      // 7. Unmounting mid-animation clears the pending close timer, so no late
      //    onClose fires, the keydown listener is removed, and focus restores.
      await React.act(async () => {
        win.dispatchEvent(makeEvent("keydown", panel, { key: "Escape" }));
      });
      assert.equal(closeCalls, 3, "animated close is pending, not yet resolved");
      assert.ok(panel.className.includes("is-closing"));
      await React.act(async () => {
        root!.unmount();
      });
      mounted = false;
      await React.act(async () => {
        await new Promise((r) => setTimeout(r, RECEIPT_VIEWER_CLOSE_MS + 40));
      });
      assert.equal(
        closeCalls,
        3,
        "pending close timer must be cleared on unmount (no late onClose)"
      );
      assert.equal(
        winListeners.get("keydown")?.size ?? 0,
        0,
        "keydown listener must be removed on unmount"
      );
      assert.equal(
        doc.activeElement,
        triggerBtn,
        "unmounting ReceiptViewer must restore focus to previous activeElement"
      );
    } finally {
      if (mounted && root) {
        await React.act(async () => {
          root!.unmount();
        });
      }
      if (prevWindow) Object.defineProperty(globalThis, "window", prevWindow);
      else Reflect.deleteProperty(globalThis, "window");
      if (prevDocument) Object.defineProperty(globalThis, "document", prevDocument);
      else Reflect.deleteProperty(globalThis, "document");
      if (prevNavigator) Object.defineProperty(globalThis, "navigator", prevNavigator);
      else Reflect.deleteProperty(globalThis, "navigator");
      if (prevActEnv) {
        Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", prevActEnv);
      } else {
        Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
      }
    }
  });
});

// ---------------------------------------------------------------------------
// 10. Mounted PactEditor focus transfer + inner-form collapse restore test
// ---------------------------------------------------------------------------

describe("PactEditor mounted DOM focus transfer & restoration (React 19 createRoot)", () => {
  it("moves focus into new-task and inline-edit forms and restores focus to the trigger when closed from inside", async () => {
    const { doc, win, makeEvent } = createMinimalDomEnv();
    const prevWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
    const prevDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
    const prevFetch = Object.getOwnPropertyDescriptor(globalThis, "fetch");
    const prevRaf = Object.getOwnPropertyDescriptor(globalThis, "requestAnimationFrame");
    const prevCancelRaf = Object.getOwnPropertyDescriptor(globalThis, "cancelAnimationFrame");
    const prevActEnv = Object.getOwnPropertyDescriptor(
      globalThis,
      "IS_REACT_ACT_ENVIRONMENT"
    );

    let nextRafId = 1;
    const rafQueue = new Map<number, (ts: number) => void>();
    const flushRafs = async () => {
      await React.act(async () => {
        const pending = [...rafQueue.entries()];
        rafQueue.clear();
        for (const [, cb] of pending) {
          cb(16);
        }
      });
    };

    const mockFetch = async (_url: string, init?: { body?: string }) => {
      const parsed = init?.body ? (JSON.parse(init.body) as { tasks?: PactTask[] }) : {};
      return {
        ok: true,
        status: 200,
        json: async () => ({
          pactVersion: 2,
          tasks: parsed.tasks ?? makeTasks(),
          markdown: "# Tasks",
        }),
      };
    };

    Object.defineProperty(globalThis, "window", { configurable: true, value: win });
    Object.defineProperty(globalThis, "document", { configurable: true, value: doc });
    Object.defineProperty(globalThis, "fetch", { configurable: true, value: mockFetch });
    Object.defineProperty(globalThis, "requestAnimationFrame", {
      configurable: true,
      value: (cb: (ts: number) => void) => {
        const id = nextRafId++;
        rafQueue.set(id, cb);
        return id;
      },
    });
    Object.defineProperty(globalThis, "cancelAnimationFrame", {
      configurable: true,
      value: (id: number) => {
        rafQueue.delete(id);
      },
    });
    Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", {
      configurable: true,
      value: true,
    });

    let root: ReturnType<typeof import("react-dom/client").createRoot> | null = null;
    let mounted = false;

    try {
      const { createRoot } = await import("react-dom/client");
      const container = doc.createElement("div");
      doc.body.appendChild(container);
      root = createRoot(container as unknown as HTMLElement);

      await React.act(async () => {
        root!.render(
          <PactEditor
            runId="run-ux-mounted-focus"
            initialData={{
              pactVersion: 1,
              phase: "pact_review",
              status: "ready",
              tasks: makeTasks(),
              markdown: "# Tasks",
            }}
          />
        );
      });
      mounted = true;

      const addOpenBtn = container.findByTestId("pact-btn-add-task-open");
      const newTaskForm = container.findByTestId("pact-new-task-form");
      const newTaskIdInput = container.findByTestId("new-task-id");
      const newTaskTitleInput = container.findByTestId("new-task-title");
      const saveNewTaskBtn = container.findByTestId("pact-btn-save-new-task");
      assert.ok(
        addOpenBtn && newTaskForm && newTaskIdInput && newTaskTitleInput && saveNewTaskBtn,
        "new-task form controls must exist"
      );
      assert.equal(addOpenBtn.id, "pact-btn-add-task-open");

      // 1. Opening + Add Task opens collapse and moves focus to #new-task-id on rAF.
      await React.act(async () => {
        addOpenBtn.focus();
        addOpenBtn.dispatchEvent(makeEvent("click", addOpenBtn));
      });
      assert.equal(newTaskForm.getAttribute("data-open"), "true");
      await flushRafs();
      assert.equal(
        doc.activeElement,
        newTaskIdInput,
        "opening new-task form must move focus to #new-task-id"
      );

      // 2. Submitting Add Task from inside closes the form and restores focus to #pact-btn-add-task-open.
      await React.act(async () => {
        const protoSet = Object.getOwnPropertyDescriptor(
          Object.getPrototypeOf(newTaskIdInput),
          "value"
        )?.set;
        newTaskIdInput.focus();
        protoSet?.call(newTaskIdInput, "T2");
        newTaskIdInput.dispatchEvent(makeEvent("input", newTaskIdInput));

        newTaskTitleInput.focus();
        protoSet?.call(newTaskTitleInput, "Verify focus restore");
        newTaskTitleInput.dispatchEvent(makeEvent("input", newTaskTitleInput));
      });
      await React.act(async () => {
        saveNewTaskBtn.focus();
        saveNewTaskBtn.dispatchEvent(makeEvent("click", saveNewTaskBtn));
      });
      assert.equal(newTaskForm.getAttribute("data-open"), "false");
      await flushRafs();
      assert.equal(
        doc.activeElement,
        addOpenBtn,
        "closing new-task form via Add Task must restore focus to #pact-btn-add-task-open"
      );

      // 3. Opening inline Edit moves focus to #edit-title-T1; inner Cancel restores focus to #task-btn-edit-T1.
      const editBtn = container.findByTestId("task-btn-edit-T1");
      const editForm = container.findByTestId("task-edit-form-T1");
      assert.ok(editBtn && editForm, "inline edit toggle and form must exist");
      assert.equal(editBtn.id, "task-btn-edit-T1");

      await React.act(async () => {
        editBtn.focus();
        editBtn.dispatchEvent(makeEvent("click", editBtn));
      });
      assert.equal(editForm.getAttribute("data-open"), "true");
      await flushRafs();
      const editTitleInput = doc.getElementById("edit-title-T1");
      assert.ok(editTitleInput, "edit-title-T1 must exist");
      assert.equal(
        doc.activeElement,
        editTitleInput,
        "opening inline edit must move focus to #edit-title-T1"
      );

      const inlineCancelBtn = editForm
        .querySelectorAll(RECEIPT_VIEWER_FOCUSABLE_SELECTOR)
        .find((el) => el.localName === "button" && el.textContent.trim() === "Cancel");
      assert.ok(inlineCancelBtn, "inline edit Cancel button must exist");
      await React.act(async () => {
        inlineCancelBtn.focus();
        inlineCancelBtn.dispatchEvent(makeEvent("click", inlineCancelBtn));
      });
      assert.equal(editForm.getAttribute("data-open"), "false");
      await flushRafs();
      assert.equal(
        doc.activeElement,
        editBtn,
        "closing inline edit via inner Cancel must restore focus to #task-btn-edit-T1"
      );

      // 4. Saving inline Edit via Save Task also closes the form and restores focus to #task-btn-edit-T1.
      await React.act(async () => {
        editBtn.focus();
        editBtn.dispatchEvent(makeEvent("click", editBtn));
      });
      await flushRafs();
      const inlineSaveBtn = container.findByTestId("task-btn-save-inline-T1");
      assert.ok(inlineSaveBtn, "inline Save Task button must exist");
      await React.act(async () => {
        inlineSaveBtn.focus();
        inlineSaveBtn.dispatchEvent(makeEvent("click", inlineSaveBtn));
      });
      assert.equal(editForm.getAttribute("data-open"), "false");
      await flushRafs();
      assert.equal(
        doc.activeElement,
        editBtn,
        "closing inline edit via Save Task must restore focus to #task-btn-edit-T1"
      );
    } finally {
      if (mounted && root) {
        await React.act(async () => {
          root!.unmount();
        });
      }
      assert.equal(rafQueue.size, 0, "all scheduled rAF callbacks must be flushed or cancelled on unmount");
      if (prevWindow) Object.defineProperty(globalThis, "window", prevWindow);
      else Reflect.deleteProperty(globalThis, "window");
      if (prevDocument) Object.defineProperty(globalThis, "document", prevDocument);
      else Reflect.deleteProperty(globalThis, "document");
      if (prevFetch) Object.defineProperty(globalThis, "fetch", prevFetch);
      else Reflect.deleteProperty(globalThis, "fetch");
      if (prevRaf) Object.defineProperty(globalThis, "requestAnimationFrame", prevRaf);
      else Reflect.deleteProperty(globalThis, "requestAnimationFrame");
      if (prevCancelRaf) {
        Object.defineProperty(globalThis, "cancelAnimationFrame", prevCancelRaf);
      } else {
        Reflect.deleteProperty(globalThis, "cancelAnimationFrame");
      }
      if (prevActEnv) {
        Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", prevActEnv);
      } else {
        Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
      }
    }
  });

  it("dismisses new-task and inline-edit forms on Escape and ignores defaultPrevented Escape", async () => {
    const { doc, win, makeEvent } = createMinimalDomEnv();
    const prevWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
    const prevDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
    const prevRaf = Object.getOwnPropertyDescriptor(globalThis, "requestAnimationFrame");
    const prevCancelRaf = Object.getOwnPropertyDescriptor(globalThis, "cancelAnimationFrame");
    const prevActEnv = Object.getOwnPropertyDescriptor(
      globalThis,
      "IS_REACT_ACT_ENVIRONMENT"
    );

    let nextRafId = 1;
    const rafQueue = new Map<number, (ts: number) => void>();
    const flushRafs = async () => {
      await React.act(async () => {
        const pending = [...rafQueue.entries()];
        rafQueue.clear();
        for (const [, cb] of pending) {
          cb(16);
        }
      });
    };

    Object.defineProperty(globalThis, "window", { configurable: true, value: win });
    Object.defineProperty(globalThis, "document", { configurable: true, value: doc });
    Object.defineProperty(globalThis, "requestAnimationFrame", {
      configurable: true,
      value: (cb: (ts: number) => void) => {
        const id = nextRafId++;
        rafQueue.set(id, cb);
        return id;
      },
    });
    Object.defineProperty(globalThis, "cancelAnimationFrame", {
      configurable: true,
      value: (id: number) => {
        rafQueue.delete(id);
      },
    });
    Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", {
      configurable: true,
      value: true,
    });

    let root: ReturnType<typeof import("react-dom/client").createRoot> | null = null;
    let mounted = false;
    let ancestorEscapeCount = 0;

    try {
      const { createRoot } = await import("react-dom/client");
      const container = doc.createElement("div");
      doc.body.appendChild(container);
      root = createRoot(container as unknown as HTMLElement);

      await React.act(async () => {
        root!.render(
          <div
            onKeyDown={(e) => {
              if (e.key === "Escape") ancestorEscapeCount += 1;
            }}
          >
            <PactEditor
              runId="run-ux-escape"
              initialData={{
                pactVersion: 1,
                phase: "pact_review",
                status: "ready",
                tasks: makeTasks(),
                markdown: "# Tasks",
              }}
            />
          </div>
        );
      });
      mounted = true;

      const addOpenBtn = container.findByTestId("pact-btn-add-task-open");
      const newTaskForm = container.findByTestId("pact-new-task-form");
      const newTaskIdInput = container.findByTestId("new-task-id");
      const editBtn = container.findByTestId("task-btn-edit-T1");
      const editForm = container.findByTestId("task-edit-form-T1");
      assert.ok(
        addOpenBtn && newTaskForm && newTaskIdInput && editBtn && editForm,
        "new-task and inline-edit controls must exist"
      );

      // 1. Open new-task form and verify focus lands on #new-task-id.
      await React.act(async () => {
        addOpenBtn.focus();
        addOpenBtn.dispatchEvent(makeEvent("click", addOpenBtn));
      });
      assert.equal(newTaskForm.getAttribute("data-open"), "true");
      await flushRafs();
      assert.equal(doc.activeElement, newTaskIdInput);

      // 2. A defaultPrevented Escape event must NOT close pact-new-task-form.
      const preventedNewEsc = makeEvent("keydown", newTaskIdInput, { key: "Escape" });
      preventedNewEsc.preventDefault();
      await React.act(async () => {
        newTaskIdInput.dispatchEvent(preventedNewEsc);
      });
      assert.equal(
        newTaskForm.getAttribute("data-open"),
        "true",
        "defaultPrevented Escape must not close pact-new-task-form"
      );
      assert.equal(doc.activeElement, newTaskIdInput);
      const ancestorCountBeforeNewEsc = ancestorEscapeCount;

      // 3. Pressing Escape from #new-task-id closes pact-new-task-form, stops propagation, and restores focus to #pact-btn-add-task-open.
      const escNew = makeEvent("keydown", newTaskIdInput, { key: "Escape" });
      await React.act(async () => {
        newTaskIdInput.dispatchEvent(escNew);
      });
      assert.equal(escNew.defaultPrevented, true, "Escape handler calls preventDefault()");
      assert.equal(
        ancestorEscapeCount,
        ancestorCountBeforeNewEsc,
        "Escape dismissal must stop propagation to React ancestors"
      );
      assert.equal(newTaskForm.getAttribute("data-open"), "false");
      await flushRafs();
      assert.equal(
        doc.activeElement,
        addOpenBtn,
        "Escape on pact-new-task-form must restore focus to #pact-btn-add-task-open"
      );

      // 4. Open inline edit for T1 and verify focus lands on #edit-title-T1.
      await React.act(async () => {
        editBtn.focus();
        editBtn.dispatchEvent(makeEvent("click", editBtn));
      });
      assert.equal(editForm.getAttribute("data-open"), "true");
      await flushRafs();
      const editTitleInput = doc.getElementById("edit-title-T1");
      assert.ok(editTitleInput, "edit-title-T1 must exist");
      assert.equal(doc.activeElement, editTitleInput);

      // 5. A defaultPrevented Escape event must NOT close task-edit-form-T1.
      const preventedEditEsc = makeEvent("keydown", editTitleInput, { key: "Escape" });
      preventedEditEsc.preventDefault();
      await React.act(async () => {
        editTitleInput.dispatchEvent(preventedEditEsc);
      });
      assert.equal(
        editForm.getAttribute("data-open"),
        "true",
        "defaultPrevented Escape must not close task-edit-form-T1"
      );
      assert.equal(doc.activeElement, editTitleInput);
      const ancestorCountBeforeEditEsc = ancestorEscapeCount;

      // 6. Pressing Escape from #edit-title-T1 closes task-edit-form-T1, stops propagation, and restores focus to #task-btn-edit-T1.
      const escEdit = makeEvent("keydown", editTitleInput, { key: "Escape" });
      await React.act(async () => {
        editTitleInput.dispatchEvent(escEdit);
      });
      assert.equal(escEdit.defaultPrevented, true, "Escape handler calls preventDefault()");
      assert.equal(
        ancestorEscapeCount,
        ancestorCountBeforeEditEsc,
        "Escape dismissal must stop propagation to React ancestors"
      );
      assert.equal(editForm.getAttribute("data-open"), "false");
      await flushRafs();
      assert.equal(
        doc.activeElement,
        editBtn,
        "Escape on task-edit-form-T1 must restore focus to #task-btn-edit-T1"
      );
    } finally {
      if (mounted && root) {
        await React.act(async () => {
          root!.unmount();
        });
      }
      assert.equal(rafQueue.size, 0, "all scheduled rAF callbacks must be flushed or cancelled on unmount");
      if (prevWindow) Object.defineProperty(globalThis, "window", prevWindow);
      else Reflect.deleteProperty(globalThis, "window");
      if (prevDocument) Object.defineProperty(globalThis, "document", prevDocument);
      else Reflect.deleteProperty(globalThis, "document");
      if (prevRaf) Object.defineProperty(globalThis, "requestAnimationFrame", prevRaf);
      else Reflect.deleteProperty(globalThis, "requestAnimationFrame");
      if (prevCancelRaf) {
        Object.defineProperty(globalThis, "cancelAnimationFrame", prevCancelRaf);
      } else {
        Reflect.deleteProperty(globalThis, "cancelAnimationFrame");
      }
      if (prevActEnv) {
        Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", prevActEnv);
      } else {
        Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
      }
    }
  });
});

// ---------------------------------------------------------------------------
// 11. WCAG 2.5.3 Label-in-Name consistency across Gate & Pact components
// ---------------------------------------------------------------------------

function normalizeVisibleLabel(htmlInner: string): string {
  return htmlInner
    .replace(/<[^>]*aria-hidden="true"[^>]*>[\s\S]*?<\/[^>]+>/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function assertInteractiveAriaLabelsContainVisibleText(
  componentName: string,
  html: string
) {
  const interactiveRe = /<(button|a)\b([^>]*)>([\s\S]*?)<\/\1>/gi;
  let match: RegExpExecArray | null;
  while ((match = interactiveRe.exec(html)) !== null) {
    const [, tag, attrs, inner] = match;
    const ariaMatch = attrs.match(/\saria-label="([^"]*)"/i);
    if (!ariaMatch) continue;
    const ariaLabel = ariaMatch[1].replace(/\s+/g, " ").trim();
    const visibleText = normalizeVisibleLabel(inner);
    if (!visibleText) continue;
    assert.ok(
      ariaLabel.toLowerCase().includes(visibleText.toLowerCase()),
      `${componentName} <${tag}> violates WCAG 2.5.3: aria-label="${ariaLabel}" does not contain visible text "${visibleText}"`
    );
  }
}

describe("WCAG 2.5.3 aria-label consistency across Gate & Pact components", () => {
  it("ensures every button/link aria-label contains its visible label in static renders", () => {
    assertInteractiveAriaLabelsContainVisibleText(
      "PactEditor",
      render(
        <PactEditor
          runId="run-wcag-pact"
          initialData={{
            pactVersion: 1,
            phase: "pact_review",
            status: "ready",
            tasks: makeTasks(),
            markdown: "# Tasks",
            spec: { requirements: "", design: "", path: "spec/tasks.md" },
          }}
        />
      )
    );
    assertInteractiveAriaLabelsContainVisibleText(
      "CommandRow",
      render(
        <CommandRow
          row={{
            step: "test",
            command: "npm test",
            status: "failed",
            exitCode: 1,
            output: "boom",
          }}
        />
      )
    );
    assertInteractiveAriaLabelsContainVisibleText(
      "SignalRuleGroups",
      render(
        <SignalRuleGroups
          chipsByRule={{ M1: [chip()] }}
          ruleIds={["M1"]}
        />
      )
    );
    assertInteractiveAriaLabelsContainVisibleText("GateView", render(<GateView />));
    assertInteractiveAriaLabelsContainVisibleText(
      "ExhumeView",
      render(
        <ExhumeView
          repoUrl="https://github.com/octocat/legacy"
          sha="abcdef1"
          queueState="idle"
        />
      )
    );
    assertInteractiveAriaLabelsContainVisibleText(
      "ReceiptViewer",
      render(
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
      )
    );
    assertInteractiveAriaLabelsContainVisibleText(
      "SignalChip(full)",
      render(<SignalChip chip={chip()} variant="full" />)
    );
    assertInteractiveAriaLabelsContainVisibleText(
      "SignalChip(line)",
      render(<SignalChip chip={chip()} variant="line" />)
    );
  });

  it("keeps GateView and ExhumeView invite-code toggle aria-labels aligned with both Show and Hide states", async () => {
    const { doc, win, makeEvent } = createMinimalDomEnv();
    const prevWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
    const prevSelf = Object.getOwnPropertyDescriptor(globalThis, "self");
    const prevDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
    const prevFetch = Object.getOwnPropertyDescriptor(globalThis, "fetch");
    const prevActEnv = Object.getOwnPropertyDescriptor(
      globalThis,
      "IS_REACT_ACT_ENVIRONMENT"
    );

    Object.defineProperty(globalThis, "window", { configurable: true, value: win });
    Object.defineProperty(globalThis, "self", {
      configurable: true,
      value: {
        ...win,
        setTimeout: globalThis.setTimeout.bind(globalThis),
        clearTimeout: globalThis.clearTimeout.bind(globalThis),
      },
    });
    Object.defineProperty(globalThis, "document", { configurable: true, value: doc });
    Object.defineProperty(globalThis, "fetch", {
      configurable: true,
      value: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ status: "open", queueLength: 0, runs: [] }),
      }),
    });
    Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", {
      configurable: true,
      value: true,
    });

    let root: ReturnType<typeof import("react-dom/client").createRoot> | null = null;
    let mounted = false;

    try {
      const { createRoot } = await import("react-dom/client");
      const container = doc.createElement("div");
      doc.body.appendChild(container);
      root = createRoot(container as unknown as HTMLElement);

      await React.act(async () => {
        root!.render(
          <div>
            <GateView />
            <ExhumeView
              repoUrl="https://github.com/octocat/legacy"
              sha="abcdef1"
              queueState="idle"
            />
          </div>
        );
      });
      mounted = true;

      for (const testId of ["invite-code-toggle", "tomb-invite-code-toggle"]) {
        const toggle = container.findByTestId(testId);
        assert.ok(toggle, `${testId} must exist`);
        assert.equal(toggle.textContent.trim(), "Show");
        assert.equal(toggle.getAttribute("aria-label"), "Show invite code");
        assert.ok(
          toggle
            .getAttribute("aria-label")!
            .toLowerCase()
            .includes(toggle.textContent.trim().toLowerCase())
        );

        await React.act(async () => {
          toggle.dispatchEvent(makeEvent("click", toggle));
        });
        assert.equal(toggle.textContent.trim(), "Hide");
        assert.equal(toggle.getAttribute("aria-label"), "Hide invite code");
        assert.ok(
          toggle
            .getAttribute("aria-label")!
            .toLowerCase()
            .includes(toggle.textContent.trim().toLowerCase())
        );
      }
    } finally {
      if (mounted && root) {
        await React.act(async () => {
          root!.unmount();
        });
      }
      if (prevWindow) Object.defineProperty(globalThis, "window", prevWindow);
      else Reflect.deleteProperty(globalThis, "window");
      if (prevSelf) Object.defineProperty(globalThis, "self", prevSelf);
      else Reflect.deleteProperty(globalThis, "self");
      if (prevDocument) Object.defineProperty(globalThis, "document", prevDocument);
      else Reflect.deleteProperty(globalThis, "document");
      if (prevFetch) Object.defineProperty(globalThis, "fetch", prevFetch);
      else Reflect.deleteProperty(globalThis, "fetch");
      if (prevActEnv) {
        Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", prevActEnv);
      } else {
        Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
      }
    }
  });

  it("keeps ReceiptViewer and SignalChip (full & line) copy aria-labels aligned across idle, copied, failed, and reset states", async () => {
    const { doc, win, makeEvent } = createMinimalDomEnv();
    const prevWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
    const prevDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
    const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    const prevActEnv = Object.getOwnPropertyDescriptor(
      globalThis,
      "IS_REACT_ACT_ENVIRONMENT"
    );

    let shouldRejectClipboard = false;
    Object.defineProperty(globalThis, "window", { configurable: true, value: win });
    Object.defineProperty(globalThis, "document", { configurable: true, value: doc });
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: {
        userAgent: "node",
        clipboard: {
          writeText: async () => {
            if (shouldRejectClipboard) throw new Error("clipboard denied");
          },
        },
      },
    });
    Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", {
      configurable: true,
      value: true,
    });

    let root: ReturnType<typeof import("react-dom/client").createRoot> | null = null;
    let mounted = false;

    try {
      const { createRoot } = await import("react-dom/client");
      const container = doc.createElement("div");
      doc.body.appendChild(container);
      root = createRoot(container as unknown as HTMLElement);

      await React.act(async () => {
        root!.render(
          <div>
            <ReceiptViewer
              chip={{
                ruleId: "M3",
                file: "index.js",
                line: 12,
                target: "index.js:12",
                snippet: "const req = require('requests');",
              }}
              sha="abcdef1234567"
              onClose={() => {}}
            />
            <div data-testid="chip-full-host">
              <SignalChip chip={chip()} variant="full" />
            </div>
            <div data-testid="chip-line-host">
              <SignalChip chip={chip({ line: 7 })} variant="line" />
            </div>
          </div>
        );
      });
      mounted = true;

      const receiptCopyBtn = doc.body.findByTestId("receipt-viewer-copy");
      const fullChipHost = container.findByTestId("chip-full-host");
      const lineChipHost = container.findByTestId("chip-line-host");
      const fullCopyBtn = fullChipHost?.findByTestId("signal-chip-copy") ?? null;
      const lineCopyBtn = lineChipHost?.findByTestId("signal-chip-copy") ?? null;
      assert.ok(
        receiptCopyBtn && fullCopyBtn && lineCopyBtn,
        "all three copy buttons must exist"
      );

      // 1. Idle state
      assert.equal(receiptCopyBtn.getAttribute("data-copy-status"), "idle");
      assert.equal(receiptCopyBtn.textContent.trim(), "Copy snippet");
      assert.ok(
        receiptCopyBtn.getAttribute("aria-label")?.startsWith("Copy snippet"),
        "ReceiptViewer idle aria-label must start with Copy snippet"
      );

      assert.equal(fullCopyBtn.getAttribute("data-copy-status"), "idle");
      assert.equal(fullCopyBtn.textContent.trim(), "Copy");
      assert.equal(
        fullCopyBtn.getAttribute("aria-label"),
        "Copy index.js:3 to clipboard"
      );

      assert.equal(lineCopyBtn.getAttribute("data-copy-status"), "idle");
      assert.equal(lineCopyBtn.textContent.trim(), "");
      assert.equal(
        lineCopyBtn.getAttribute("aria-label"),
        "Copy index.js:7 to clipboard"
      );

      // 2. Copied state
      shouldRejectClipboard = false;
      for (const btn of [receiptCopyBtn, fullCopyBtn, lineCopyBtn]) {
        await React.act(async () => {
          btn.dispatchEvent(makeEvent("click", btn));
        });
        assert.equal(btn.getAttribute("data-copy-status"), "copied");
        assert.equal(btn.textContent.trim(), "Copied");
        assert.ok(
          btn.getAttribute("aria-label")?.startsWith("Copied"),
          `copied aria-label must start with Copied (got ${btn.getAttribute("aria-label")})`
        );
      }

      // 3. Reset back to idle after RECEIPT_COPY_RESET_MS (2000ms)
      await React.act(async () => {
        await new Promise((r) => setTimeout(r, RECEIPT_COPY_RESET_MS + 80));
      });
      assert.equal(receiptCopyBtn.getAttribute("data-copy-status"), "idle");
      assert.equal(receiptCopyBtn.textContent.trim(), "Copy snippet");
      assert.ok(receiptCopyBtn.getAttribute("aria-label")?.startsWith("Copy snippet"));
      assert.equal(fullCopyBtn.getAttribute("data-copy-status"), "idle");
      assert.equal(fullCopyBtn.textContent.trim(), "Copy");
      assert.equal(
        fullCopyBtn.getAttribute("aria-label"),
        "Copy index.js:3 to clipboard"
      );
      assert.equal(lineCopyBtn.getAttribute("data-copy-status"), "idle");
      assert.equal(lineCopyBtn.textContent.trim(), "");
      assert.equal(
        lineCopyBtn.getAttribute("aria-label"),
        "Copy index.js:7 to clipboard"
      );

      // 4. Failed state (clipboard rejection)
      shouldRejectClipboard = true;
      for (const btn of [receiptCopyBtn, fullCopyBtn, lineCopyBtn]) {
        await React.act(async () => {
          btn.dispatchEvent(makeEvent("click", btn));
        });
        assert.equal(btn.getAttribute("data-copy-status"), "failed");
        assert.equal(btn.textContent.trim(), "Copy failed");
        assert.ok(
          btn.getAttribute("aria-label")?.startsWith("Copy failed"),
          `failed aria-label must start with Copy failed (got ${btn.getAttribute("aria-label")})`
        );
      }

      // 5. Reset back to idle after failed state so no pending timer leaks
      await React.act(async () => {
        await new Promise((r) => setTimeout(r, RECEIPT_COPY_RESET_MS + 80));
      });
      assert.equal(receiptCopyBtn.getAttribute("data-copy-status"), "idle");
      assert.equal(fullCopyBtn.getAttribute("data-copy-status"), "idle");
      assert.equal(lineCopyBtn.getAttribute("data-copy-status"), "idle");
    } finally {
      if (mounted && root) {
        await React.act(async () => {
          root!.unmount();
        });
      }
      if (prevWindow) Object.defineProperty(globalThis, "window", prevWindow);
      else Reflect.deleteProperty(globalThis, "window");
      if (prevDocument) Object.defineProperty(globalThis, "document", prevDocument);
      else Reflect.deleteProperty(globalThis, "document");
      if (prevNavigator) Object.defineProperty(globalThis, "navigator", prevNavigator);
      else Reflect.deleteProperty(globalThis, "navigator");
      if (prevActEnv) {
        Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", prevActEnv);
      } else {
        Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
      }
    }
  });
});