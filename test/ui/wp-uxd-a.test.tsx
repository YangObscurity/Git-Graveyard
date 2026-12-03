/**
 * WP-UXD-A focused behavioral tests:
 *  - S01: Shared PageShell 1280px grid across CryptNav, AriaAnnouncer, and owned pages
 *  - E03/E04/E05: Compact LegionRunHeader + StageActionBar without redundant "Step N of 5"
 *  - A01/A02: GateView hierarchy, CTA placement, suggestion clamping, RecentRuns cleanup
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { PageShell } from "@/components/ui/PageShell";
import { CryptNav } from "@/components/ui/CryptNav";
import { StageActionBar } from "@/components/ui/StageActionBar";
import { AccessibilityControls } from "@/components/a11y/AriaAnnouncer";
import { LegionRunHeader } from "@/components/LegionRunHeader";
import { GateView } from "@/components/GateView";
import { RecentRuns } from "@/components/RecentRuns";
import Home from "@/app/page";
import AppLoading from "@/app/loading";
import AdminPage from "@/app/admin/page";
import HistoryPage from "@/app/history/page";
import RunEntryPage from "@/app/runs/[runId]/page";
import PactPage from "@/app/runs/[runId]/pact/page";
import LegionPage from "@/app/runs/[runId]/legion/page";
import RelicPage from "@/app/runs/[runId]/relic/page";
import TombPage from "@/app/tomb/[owner]/[repo]/page";

const REPO_ROOT = path.resolve(__dirname, "../..");
const SHARED_SHELL_CLASS = "mx-auto w-full max-w-7xl px-4 sm:px-6 lg:px-8";

function render(el: React.ReactElement): string {
  return renderToStaticMarkup(el);
}

describe("S01: Shared PageShell container across nav and owned pages", () => {
  it("PageShell applies the exact 1280px shared grid classes and passthrough className", () => {
    const html = render(
      <PageShell className="space-y-6" data-testid="shell-probe">
        <span>content</span>
      </PageShell>
    );
    assert.ok(html.includes(SHARED_SHELL_CLASS));
    assert.ok(html.includes("space-y-6"));
    assert.ok(html.includes('data-testid="shell-probe"'));
  });

  it("CryptNav and AccessibilityControls share the exact PageShell width and padding", () => {
    const navHtml = render(<CryptNav currentPath="/" />);
    const a11yHtml = render(<AccessibilityControls />);
    assert.ok(navHtml.includes(SHARED_SHELL_CLASS));
    assert.ok(a11yHtml.includes(SHARED_SHELL_CLASS));
  });

  it("every owned page mounts inside the shared 1280px PageShell and TombPage left-aligns its reading column", async () => {
    const syncPages: Array<[string, React.ReactElement]> = [
      ["Home", <Home key="home" />],
      ["AppLoading", <AppLoading key="loading" />],
      ["AdminPage", <AdminPage key="admin" />],
      ["HistoryPage", <HistoryPage key="history" />],
    ];
    for (const [name, el] of syncPages) {
      const html = render(el);
      assert.ok(html.includes(SHARED_SHELL_CLASS), `${name} must use PageShell`);
    }

    const runEntryHtml = render(
      await RunEntryPage({ params: Promise.resolve({ runId: "run-s01" }) })
    );
    assert.ok(runEntryHtml.includes(SHARED_SHELL_CLASS));
    assert.ok(!runEntryHtml.includes("max-w-2xl mx-auto"));

    const pactHtml = render(
      await PactPage({
        params: Promise.resolve({ runId: "run-s01" }),
        searchParams: Promise.resolve({}),
      })
    );
    assert.ok(pactHtml.includes(SHARED_SHELL_CLASS));

    const legionHtml = render(
      await LegionPage({ params: Promise.resolve({ runId: "run-s01" }) })
    );
    assert.ok(legionHtml.includes(SHARED_SHELL_CLASS));

    const relicHtml = render(
      await RelicPage({ params: Promise.resolve({ runId: "run-s01" }) })
    );
    assert.ok(relicHtml.includes(SHARED_SHELL_CLASS));

    const tombHtml = render(
      await TombPage({
        params: Promise.resolve({ owner: "octocat", repo: "legacy" }),
      })
    );
    assert.ok(tombHtml.includes(SHARED_SHELL_CLASS));
    assert.ok(tombHtml.includes("max-w-4xl"));
    assert.ok(!tombHtml.includes("max-w-4xl mx-auto"));

    const builtWithKiroSrc = fs.readFileSync(
      path.join(REPO_ROOT, "app/built-with-kiro/page.tsx"),
      "utf8"
    );
    assert.ok(builtWithKiroSrc.includes("<PageShell"));
  });
});

describe("E05: StageActionBar removes redundant Step N of 5 text", () => {
  it("strips Step N of 5 prefix while keeping stage badge and action buttons", () => {
    const html = render(
      <StageActionBar
        stepLabel="Step 3 of 5 · Review Pact"
        statusText="Review tasks below."
        primaryAction={<button type="button">Approve</button>}
      />
    );
    assert.ok(!html.includes("Step 3 of 5"));
    assert.ok(html.includes("Review Pact"));
    assert.ok(html.includes("Review tasks below."));
    assert.ok(html.includes(">Approve</button>"));
  });

  it("omits the badge pill when nothing remains after stripping Step N of 5", () => {
    const html = render(
      <StageActionBar stepLabel="Step 4 of 5" statusText="Working." />
    );
    assert.ok(!html.includes("Step 4 of 5"));
    assert.ok(!html.includes("rounded-full border text-xs font-bold"));
    assert.ok(html.includes("Working."));
  });
});

describe("E03/E04/E05: Compact LegionRunHeader consistency", () => {
  it("renders the 8-stage strip as a thin segmented bar and keeps identical row structure across Pact, Legion, Reliquary, and queued..done states", () => {
    const phases = [
      "queued",
      "exhume",
      "plan",
      "pact_review",
      "legion",
      "final_check",
      "report",
      "done",
    ];
    for (const phase of phases) {
      const followHtml = render(
        <LegionRunHeader runId="run-struct" phase={phase} followRun />
      );
      const legionHtml = render(
        <LegionRunHeader runId="run-struct" phase={phase} tasksTotal={3} tasksMerged={1} />
      );
      for (const html of [followHtml, legionHtml]) {
        assert.ok(html.includes("md:sticky md:top-16"));
        assert.ok(html.includes('data-testid="legion-stage-segments"'));
        assert.ok(html.includes('data-testid="legion-header-meters"'));
        assert.ok(html.includes("min-h-[32px]"));
        assert.ok(html.includes("min-h-[34px] lg:h-[34px]"));
        assert.ok(!html.includes("h-[92px]"));
        assert.equal((html.match(/<li[^>]*>/g) ?? []).length, 8);
      }
    }
  });
});

describe("A01/A02: GateView hierarchy & RecentRuns cleanup", () => {
  it("drops the Repository Inscription Altar eyebrow, uses 24px/700 card title, enlarges Start Live Run next to Invite Code, clamps suggestion reasons, and uses icon headers", () => {
    const html = render(<GateView />);
    assert.ok(!html.includes("Repository Inscription Altar"));
    assert.ok(html.includes("text-2xl font-bold text-[var(--fg-bone)]"));
    assert.ok(html.includes("h-12 px-6"));
    assert.ok(!html.includes("1. Instant Autopsy"));
    assert.ok(!html.includes("2. Live Resurrection"));
    assert.ok(html.includes("Instant Autopsy"));
    assert.ok(html.includes("Live Resurrection"));
    assert.ok(html.includes("line-clamp-1"));
    assert.ok(
      html.includes('title="npm test crashes on Node 22"'),
      "full suggestion reason stays in title attribute"
    );
    // Invite code input precedes Start Live Run directly in the same row container.
    const inviteIdx = html.indexOf('data-testid="invite-code-input"');
    const submitIdx = html.indexOf('data-testid="submit-start-run"');
    const shaIdx = html.indexOf('data-testid="commit-sha-input"');
    assert.ok(inviteIdx > -1 && submitIdx > inviteIdx && shaIdx > submitIdx);
  });

  it("RecentRuns omits the redundant per-row Recorded run pill and shows date once", () => {
    const html = render(
      <RecentRuns
        initialRuns={[
          {
            runId: "run-a02",
            repository: "floatdrop/gulp-plumber",
            date: "2026-11-17T16:45:20.614Z",
            outcome: "resurrected",
          },
        ]}
      />
    );
    assert.ok(!html.includes("Recorded run"));
    assert.ok(!html.includes('data-testid="recorded-run-label"'));
    assert.equal((html.match(/data-testid="recent-run-date"/g) ?? []).length, 1);
  });
});
