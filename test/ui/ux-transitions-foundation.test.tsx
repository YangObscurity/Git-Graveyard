import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { CryptNav } from "@/components/ui/CryptNav";
import { RitualRibbon } from "@/components/ui/RitualRibbon";
import { SealBadge } from "@/components/ui/SealBadge";
import { GlossProvider, GlossedTerm } from "@/components/GlossedTerm";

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

  it("configures directional classes and a none default with a safe fallback", () => {
    const src = read("components/ui/RitualStageTransition.tsx");
    assert.ok(src.includes("ViewTransition"), "must use the React ViewTransition");
    assert.ok(src.includes("ritual-forward"), "must declare ritual-forward class");
    assert.ok(src.includes("ritual-back"), "must declare ritual-back class");
    assert.ok(/default:\s*"none"/.test(src), "must default to the none class");
    assert.ok(/enter=\{/.test(src), "must pass an enter class map");
    assert.ok(/exit=\{/.test(src), "must pass an exit class map");
    assert.ok(
      src.includes("return <>{children}</>"),
      "must fall back to a fragment when ViewTransition is unavailable"
    );
  });

  it("never wraps the root layout", () => {
    const layout = read("app/layout.tsx");
    assert.ok(
      !layout.includes("RitualStageTransition"),
      "app/layout.tsx must not use RitualStageTransition"
    );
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
});