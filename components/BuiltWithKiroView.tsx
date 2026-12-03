"use client";

import React from "react";
import Link from "next/link";
import { BuiltWithKiroEvidence } from "@/components/BuiltWithKiroEvidence";
import { Mascot } from "@/components/ui/Mascot";
import { StateGlyph } from "@/components/ui/StateGlyph";
import { GATE_FOOTER, KIRO_ROLE_SENTENCE } from "@/lib/copy/glossary";
import type { EvidenceBundle } from "@/lib/evidence/evidence-service";
import { routes } from "@/lib/ui/run-routes";

export interface BuiltWithKiroViewProps {
  bundle?: EvidenceBundle;
}

/**
 * The `/built-with-kiro` screen. It wraps the evidence renderer and guarantees
 * that any section whose source file is missing says "None found" instead of
 * inventing content: the build document and the runtime run list are both
 * reduced to empty arrays when their source is absent, and the evidence
 * component renders "None found" for every empty section.
 */
export function BuiltWithKiroView({ bundle }: BuiltWithKiroViewProps) {
  const build = bundle?.build;
  const runs = bundle?.recentRuns ?? [];

  const missingSections: string[] = [];
  if (!build || build.specs.length === 0) missingSections.push("specs");
  if (!build || build.steering.length === 0) missingSections.push("steering");
  if (!build || build.hooks.length === 0) missingSections.push("hooks");
  if (!build || build.agents.length === 0) missingSections.push("agents");
  if (runs.length === 0) missingSections.push("runtime runs");

  const sessionCount = runs.reduce((total, r) => total + r.skeletons.length, 0);

  return (
    <div
      className="space-y-8"
      data-testid="built-with-kiro-view"
      data-ui-element="built-with-kiro-view"
      data-ui-state="populated"
    >
      <header className="kiro-panel rounded-2xl p-6 md:p-7 space-y-5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="flex items-start gap-4">
            <div className="mt-0.5 p-2 rounded-2xl border border-[var(--spectral-violet-border)] bg-[var(--bg-slab)]">
              <Mascot role="scribe" size={80} />
            </div>
            <div className="space-y-1.5">
              <h1 className="font-serif-ritual text-3xl md:text-4xl font-bold tracking-tight text-bone">
                Built with Kiro
              </h1>
              <p className="text-[13px] md:text-sm text-parchment max-w-2xl">
                Real build and runtime evidence, generated from files and recorded
                runs. A section with no source file says None found.
              </p>
              <p className="text-[13px] text-ash">{KIRO_ROLE_SENTENCE}</p>
            </div>
          </div>
          <nav className="flex flex-wrap items-center gap-2 text-xs">
            <Link
              href={routes.history()}
              transitionTypes={["ritual-back"]}
              data-testid="built-with-kiro-history-link"
              className="crypt-btn-ghost px-3.5 py-2 rounded-xl"
            >
              History
            </Link>
            <Link
              href={routes.admin()}
              transitionTypes={["ritual-forward"]}
              data-testid="built-with-kiro-admin-link"
              className="crypt-btn-ghost px-3.5 py-2 rounded-xl"
            >
              Admin
            </Link>
          </nav>
        </div>
      </header>

      <section
        className="kiro-panel crypt-reveal rounded-2xl p-6 space-y-4"
        data-testid="built-with-kiro-summary"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-base font-bold text-bone">
            How Kiro built and runs this
          </h2>
          <span className="crypt-kiro font-mono">
            <StateGlyph family="kiro" variant="session" />
            <span>
              {build?.generatedFromSha
                ? `commit ${build.generatedFromSha}`
                : "public/kiro-evidence.json"}
            </span>
          </span>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3.5 text-[13px]">
          <div className="crypt-well rounded-xl p-4 space-y-1">
            <div className="flex items-center gap-1.5 text-ash font-semibold">
              <StateGlyph family="kiro" variant="spec" />
              <span>Specs</span>
            </div>
            <div className="text-xl font-bold text-bone tabular-nums">
              {build?.specs.length ?? 0}
            </div>
            <div className="text-xs font-mono text-dust">.kiro/specs</div>
          </div>

          <div className="crypt-well rounded-xl p-4 space-y-1">
            <div className="flex items-center gap-1.5 text-ash font-semibold">
              <StateGlyph family="kiro" variant="folder" />
              <span>Steering</span>
            </div>
            <div className="text-xl font-bold text-bone tabular-nums">
              {build?.steering.length ?? 0}
            </div>
            <div className="text-xs font-mono text-dust">.kiro/steering</div>
          </div>

          <div className="crypt-well rounded-xl p-4 space-y-1">
            <div className="flex items-center gap-1.5 text-ash font-semibold">
              <StateGlyph family="kiro" variant="spec" />
              <span>Hooks</span>
            </div>
            <div className="text-xl font-bold text-bone tabular-nums">
              {build?.hooks.length ?? 0}
            </div>
            <div className="text-xs font-mono text-dust">.kiro/hooks</div>
          </div>

          <div className="crypt-well rounded-xl p-4 space-y-1">
            <div className="flex items-center gap-1.5 text-ash font-semibold">
              <StateGlyph family="kiro" variant="session" />
              <span>kiro-cli sessions</span>
            </div>
            <div className="text-xl font-bold text-bone tabular-nums">
              {sessionCount}
            </div>
            <div className="text-xs text-dust">
              recorded runs &amp; <span className="font-mono">public/kiro-evidence.json</span>
            </div>
          </div>
        </div>
      </section>

      {missingSections.length > 0 && (
        <p
          data-testid="built-with-kiro-missing-sources"
          className="crypt-notice crypt-notice--wait rounded-2xl p-4 text-[13px] text-[var(--state-wait-fg)]"
        >
          None found: {missingSections.join(", ")}.
        </p>
      )}

      <BuiltWithKiroEvidence bundle={bundle} />

      <footer className="space-y-4 pt-2">
        <hr aria-hidden="true" className="border-0 border-t border-[var(--border-hairline)] my-0" />
        <p className="text-xs text-dust text-center">{GATE_FOOTER}</p>
      </footer>
    </div>
  );
}

export default BuiltWithKiroView;