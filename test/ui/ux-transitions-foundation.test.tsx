import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { CryptNav, stageTransitionTypes, brandTransitionTypes } from "@/components/ui/CryptNav";
import { RitualRibbon, linkTransitionTypes } from "@/components/ui/RitualRibbon";
import { RitualStageTransition } from "@/components/ui/RitualStageTransition";
import { SealBadge } from "@/components/ui/SealBadge";
import {
  GlossProvider,
  GlossedTerm,
  resolveGlossActivation,
  prefersReducedMotion,
} from "@/components/GlossedTerm";

const ROOT = process.cwd();

function read(rel: string): string {
  return fs.readFileSync(path.join(ROOT, rel), "utf8");
}

function render(el: React.ReactElement): string {
  return renderToStaticMarkup(el);
}

// The ten routed pages that must opt into the stage transition wrapper.
const STAGE_PAGES = [
  "app/page.tsx",
  "app/tomb/[owner]/[repo]/page.tsx",
  "app/runs/[runId]/page.tsx",
  "app/runs/[runId]/pact/page.tsx",
  "app/runs/[runId]/legion/page.tsx",
  "app/runs/[runId]/relic/page.tsx",
  "app/history/page.tsx",
  "app/replay/[runId]/page.tsx",
  "app/built-with-kiro/page.tsx",
  "app/admin/page.tsx",
] as const;

describe("RitualStageTransition stage wrapper", () => {
  it("is referenced by all ten routed page.tsx files", () => {
    for (const rel of STAGE_PAGES) {
      const src = read(rel);
      assert.ok(
        src.includes("RitualStageTransition"),
        `${rel} must reference RitualStageTransition`
      );
      assert.ok(
        /<RitualStageTransition>/.test(src),
        `${rel} must wrap its <main> in <RitualStageTransition>`
      );
      assert.ok(
        /<\/RitualStageTransition>/.test(src),
        `${rel} must close </RitualStageTransition>`
      );
    }
  });

  it("resolves React.ViewTransition directly and configures directional classes with a none default", () => {
    const src = read("components/ui/RitualStageTransition.tsx");
    assert.ok(src.includes("ViewTransition"), "must use the React ViewTransition");
    assert.ok(src.includes("ritual-forward"), "must declare ritual-forward class");
    assert.ok(src.includes("ritual-back"), "must declare ritual-back class");
    assert.ok(/default:\s*"none"/.test(src), "must default to the none class");
    assert.ok(/enter=\{/.test(src), "must pass an enter class map");
    assert.ok(/exit=\{/.test(src), "must pass an exit class map");
    assert.ok(
      /React as[\s\S]*?\)\.ViewTransition/.test(src),
      "must resolve ViewTransition directly from the React namespace"
    );
    assert.ok(
      !/if\s*\(\s*!ViewTransition/.test(src),
      "must not carry an unreachable ViewTransition fallback branch"
    );
  });

  it("never wraps the root layout", () => {
    const layout = read("app/layout.tsx");
    assert.ok(
      !layout.includes("RitualStageTransition"),
      "app/layout.tsx must not use RitualStageTransition"
    );
  });

  it("actually renders its children with no extra DOM wrapper", () => {
    const html = render(
      <RitualStageTransition>
        <main>
          <h1>Hi</h1>
        </main>
      </RitualStageTransition>
    );
    // Whether the ViewTransition symbol is present or the fragment fallback is
    // used, the rendered markup must be exactly the children — proving the
    // wrapper renders (not a string match) and never injects a wrapper element.
    assert.equal(html, "<main><h1>Hi</h1></main>");
  });
});

describe("CryptNav anchored sticky header + directional links", () => {
  it("renders a stable view-transition-name:crypt-nav anchor", () => {
    const html = render(<CryptNav currentPath="/runs/run-1/pact" runId="run-1" />);
    assert.ok(
      html.includes("view-transition-name:crypt-nav"),
      "header must pin view-transition-name:crypt-nav"
    );
    assert.ok(html.includes('data-ui-element="crypt-nav"'));
  });

  it("computes directional transitionTypes for pipeline and utility links", () => {
    const src = read("components/ui/CryptNav.tsx");
    assert.ok(src.includes("transitionTypes"), "must pass transitionTypes to links");
    assert.ok(src.includes("ritual-back"), "must use ritual-back direction");
    assert.ok(src.includes("ritual-forward"), "must use ritual-forward direction");
    assert.ok(
      /idx\s*<\s*activeIndex/.test(src),
      "must derive back direction from idx < activeIndex"
    );
    assert.ok(src.includes("data-nav-stage"));
    assert.ok(src.includes("data-nav-link"));
  });
});

describe("RitualRibbon directional links preserve contract", () => {
  it("keeps aria-current / aria-disabled and station data with transitionTypes", () => {
    const html = render(
      <RitualRibbon
        currentStation="pact"
        reachableStations={["gate", "tomb", "pact"]}
        hrefs={{
          gate: "/",
          tomb: "/tomb/acme/repo?run=run-1",
          pact: "/runs/run-1/pact",
        }}
        lockedReasons={{
          legion: "Approve the Pact first.",
          relic: "Opens at final check.",
        }}
      />
    );

    for (const key of ["gate", "tomb", "pact", "legion", "relic"]) {
      assert.ok(html.includes(`data-station="${key}"`), `expected station ${key}`);
    }
    assert.ok(html.includes('aria-current="step"'), "current station is a step");
    assert.ok(html.includes('aria-disabled="true"'), "locked stations stay disabled");

    const src = read("components/ui/RitualRibbon.tsx");
    assert.ok(src.includes("transitionTypes"), "reachable links carry transitionTypes");
    assert.ok(src.includes("ritual-back") && src.includes("ritual-forward"));
  });
});
describe("SealBadge seal lifecycle + stamp", () => {
  it("keeps data-seal-badge, halves and the soft fill on the default badge", () => {
    const html = render(<SealBadge variant="check" size={32} />);
    assert.ok(html.includes('data-seal-badge="check"'));
    assert.ok(html.includes("var(--kiro-purple-soft)"));
    assert.ok(html.includes('aria-hidden="true"'));
    assert.ok(html.includes("half-l"));
    assert.ok(html.includes("half-r"));
  });

  it("applies is-unsealing / is-sealing from sealState", () => {
    const unsealing = render(<SealBadge sealState="unsealing" />);
    assert.ok(unsealing.includes("is-unsealing"));
    assert.ok(unsealing.includes("crypt-seal"));
    assert.ok(unsealing.includes('data-seal-badge="check"'));

    const sealing = render(<SealBadge sealState="sealing" />);
    assert.ok(sealing.includes("is-sealing"));
  });

  it("applies the is-pressing stamp when stamp is true", () => {
    const html = render(<SealBadge stamp />);
    assert.ok(html.includes("is-pressing"));
    assert.ok(html.includes("crypt-stamp"));
    assert.ok(html.includes('data-seal-badge="check"'));
  });

  it("keeps the accessible title contract", () => {
    const titled = render(<SealBadge variant="shield" title="Seal verified" />);
    assert.ok(!titled.includes('aria-hidden="true"'));
    assert.ok(titled.includes('role="img"'));
    assert.ok(titled.includes('aria-label="Seal verified"'));
  });
});

describe("GlossedTerm SSR popover contract", () => {
  it("renders exactly one abbr and one span for a repeated term", () => {
    const html = render(
      <GlossProvider>
        <GlossedTerm term="Grimoire" />
        <GlossedTerm term="Grimoire" />
      </GlossProvider>
    );
    const abbrCount = (html.match(/<abbr/g) ?? []).length;
    const spanCount = (html.match(/<span/g) ?? []).length;
    assert.equal(abbrCount, 1, "exactly one <abbr> during SSR");
    assert.equal(spanCount, 1, "exactly one <span> during SSR (no popover)");
    assert.ok(html.includes('data-glossed-term="Grimoire"'));
    assert.ok(!html.includes('role="tooltip"'), "popover must not render during SSR");
  });

  it("keeps data-glossed-term, title and tabIndex on first appearance", () => {
    const html = render(<GlossedTerm term="Necromancer" />);
    assert.ok(html.includes("<abbr"));
    assert.ok(html.includes('data-glossed-term="Necromancer"'));
    assert.ok(html.includes("title="));
    assert.ok(html.includes('tabindex="0"'));
  });

  it("renders the open popover as an inline span tooltip (never a div)", () => {
    const html = render(<GlossedTerm term="Grimoire" defaultOpen />);
    assert.ok(html.includes("<abbr"), "first appearance keeps the abbr");
    assert.ok(html.includes('data-glossed-term="Grimoire"'));
    assert.ok(html.includes('role="tooltip"'), "the open state renders the tooltip");
    assert.ok(html.includes("<span"), "the tooltip is a <span>");
    assert.ok(!html.includes("<div"), "the popover must never render a <div>");
    // The tooltip span is the only <span> in the open first-appearance render.
    const spanCount = (html.match(/<span/g) ?? []).length;
    assert.equal(spanCount, 1, "exactly one tooltip <span> when open");

    // Rendered ARIA wiring (asserted on markup, not a source grep): the term is an
    // expanded disclosure whose aria-describedby points at the tooltip's own id.
    assert.ok(
      html.includes('aria-expanded="true"'),
      "open term reports aria-expanded=true"
    );
    const idMatch = html.match(/id="(gloss-tooltip-[^"]+)"/);
    assert.ok(idMatch, "the tooltip carries a gloss-tooltip id");
    assert.ok(
      html.includes(`aria-describedby="${idMatch![1]}"`),
      "abbr aria-describedby references the rendered tooltip id"
    );
  });

  it("gives each showOnce={false} term a unique tooltip id", () => {
    const html = render(
      <GlossProvider>
        <GlossedTerm term="Grimoire" showOnce={false} defaultOpen />
        <GlossedTerm term="Grimoire" showOnce={false} defaultOpen />
      </GlossProvider>
    );
    const ids = Array.from(html.matchAll(/id="(gloss-tooltip-[^"]+)"/g)).map(
      (m) => m[1]
    );
    assert.equal(ids.length, 2, "both open terms render a tooltip id");
    assert.notEqual(ids[0], ids[1], "tooltip ids must be unique per instance");
  });

  it("defaults to closed so SSR renders no tooltip span", () => {
    const html = render(<GlossedTerm term="Grimoire" />);
    assert.ok(!html.includes('role="tooltip"'), "no tooltip during SSR by default");
    const spanCount = (html.match(/<span/g) ?? []).length;
    assert.equal(spanCount, 0, "no extra <span> for a single closed term");
  });
});

describe("directional transitionTypes (behavioral, not source-grep)", () => {
  it("CryptNav: back when the target stage precedes the active one, forward otherwise", () => {
    // Pipeline indices: gate 0, tomb 1, pact 2, legion 3, relic 4. Active = pact (2).
    assert.deepEqual(stageTransitionTypes(0, 2, "gate"), ["ritual-back"]);
    assert.deepEqual(stageTransitionTypes(1, 2, "tomb"), ["ritual-back"]);
    assert.deepEqual(stageTransitionTypes(3, 2, "legion"), ["ritual-forward"]);
    assert.deepEqual(stageTransitionTypes(4, 2, "relic"), ["ritual-forward"]);
    // No active pipeline stage (utility page): Gate is a back move, the rest forward.
    assert.deepEqual(stageTransitionTypes(0, -1, "gate"), ["ritual-back"]);
    assert.deepEqual(stageTransitionTypes(2, -1, "pact"), ["ritual-forward"]);
  });

  it("CryptNav: the brand link is a back move unless we are already on the Gate", () => {
    assert.equal(brandTransitionTypes("gate"), undefined);
    assert.deepEqual(brandTransitionTypes("pact"), ["ritual-back"]);
    assert.deepEqual(brandTransitionTypes("history"), ["ritual-back"]);
    assert.deepEqual(brandTransitionTypes("relic"), ["ritual-back"]);
  });

  it("RitualRibbon: back when the station precedes the current one, forward otherwise", () => {
    // Current = pact (index 2).
    assert.deepEqual(linkTransitionTypes(0, 2), ["ritual-back"]);
    assert.deepEqual(linkTransitionTypes(1, 2), ["ritual-back"]);
    assert.deepEqual(linkTransitionTypes(2, 2), ["ritual-forward"]);
    assert.deepEqual(linkTransitionTypes(3, 2), ["ritual-forward"]);
    // No known current station: every link moves forward.
    assert.deepEqual(linkTransitionTypes(0, -1), ["ritual-forward"]);
  });
});

describe("GlossedTerm interaction logic (behavioral)", () => {
  it("Enter/Space toggle the disclosure, Escape closes, other keys are inert", () => {
    assert.equal(resolveGlossActivation("Enter"), "toggle");
    assert.equal(resolveGlossActivation(" "), "toggle");
    assert.equal(resolveGlossActivation("Escape"), "close");
    assert.equal(resolveGlossActivation("a"), "none");
    assert.equal(resolveGlossActivation("Tab"), "none");
  });

  it("reduced motion is honoured from the OS or the app toggle (immediate close)", () => {
    assert.equal(prefersReducedMotion(true, false), true);
    assert.equal(prefersReducedMotion(false, true), true);
    assert.equal(prefersReducedMotion(true, true), true);
    assert.equal(prefersReducedMotion(false, false), false);
  });

  it("the open term is a disclosure: aria-expanded + aria-controls + aria-describedby all target the tooltip", () => {
    const html = render(<GlossedTerm term="Grimoire" defaultOpen />);
    assert.ok(html.includes('role="button"'), "the trigger keeps the disclosure button role");
    assert.ok(html.includes('aria-expanded="true"'), "open term reports aria-expanded=true");
    const idMatch = html.match(/id="(gloss-tooltip-[^"]+)"/);
    assert.ok(idMatch, "the tooltip carries a gloss-tooltip id");
    const id = idMatch![1];
    assert.ok(html.includes(`aria-controls="${id}"`), "aria-controls references the tooltip id");
    assert.ok(
      html.includes(`aria-describedby="${id}"`),
      "aria-describedby references the tooltip id"
    );
  });

  it("the closed term keeps a native title for SSR a11y and omits aria-controls", () => {
    const html = render(<GlossedTerm term="Necromancer" />);
    assert.ok(html.includes("title="), "closed term keeps a native title for SSR a11y");
    assert.ok(!html.includes("aria-controls="), "no aria-controls while the popover is closed");
    assert.ok(!html.includes('role="tooltip"'), "no tooltip while closed");
  });
});
