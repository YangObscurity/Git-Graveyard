"use client";

import React, { useState } from "react";
import {
  buildKiroHandoff,
  formatKiroHandoffText,
  type KiroHandoffInput,
} from "@/lib/artifacts/kiro-handoff";
import { StateGlyph } from "@/components/ui/StateGlyph";

export interface OpenInKiroHandoffProps extends KiroHandoffInput {
  /** Optional override for the run outcome label (unused in commands). */
  outcome?: string;
}

/**
 * SSR-safe, copy-friendly handoff panel. Renders the clone/apply/copy/verify
 * steps for resuming a run bundle locally in Kiro.
 */
export function OpenInKiroHandoff({
  owner,
  repo,
  baseSha,
  runId,
  targetSpecName,
  certificate,
  verificationCommands,
}: OpenInKiroHandoffProps): React.ReactElement {
  const [copied, setCopied] = useState<boolean>(false);
  const plan = buildKiroHandoff({
    owner,
    repo,
    baseSha,
    runId,
    targetSpecName,
    certificate,
    verificationCommands,
  });
  const plainText = formatKiroHandoffText(plan);

  const handleCopy = (): void => {
    if (typeof navigator !== "undefined" && navigator.clipboard) {
      void navigator.clipboard.writeText(plainText).then(() => {
        setCopied(true);
      });
    }
  };

  return (
    <section
      className="kiro-panel rounded-2xl p-6 font-mono text-xs space-y-5"
      data-testid="open-in-kiro-handoff"
      data-ui-element="open-in-kiro-handoff"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2.5">
          <h3 className="text-base font-semibold text-bone">Open in Kiro Handoff Instructions</h3>
          <span className="crypt-kiro">
            <StateGlyph family="kiro" variant="session" />
            <span>Kiro CLI</span>
          </span>
        </div>
        <button
          type="button"
          onClick={handleCopy}
          className="crypt-btn-primary crypt-btn-sm rounded-xl"
          data-testid="open-in-kiro-copy"
        >
          {copied ? "Copied" : "Copy commands"}
        </button>
      </div>

      <p className="text-ash">
        Resume this run locally: <span className="text-parchment font-semibold">{plan.owner}/{plan.repo}</span>{" "}
        at base <span className="text-[var(--state-risen-fg)]">{plan.baseSha}</span>.
      </p>

      <ol className="handoff-steps list-decimal list-inside space-y-4 text-ash">
        {plan.steps.map((step, i) => (
          <li key={step.title} data-testid="open-in-kiro-step">
            <div className="font-semibold text-bone inline">{step.title}</div>
            <div className="text-xs text-ash mt-1">{step.detail}</div>
            <pre className="crypt-well rounded-xl mt-2 p-3 overflow-x-auto text-xs text-[var(--state-risen-fg)]">
              {step.commands.join("\n")}
            </pre>
            {i === 1 && (
              <div className="text-xs text-[var(--state-wait-fg)] mt-2">
                Fallback copy target if Kiro does not list nested spec folders:{" "}
                <code className="crypt-well rounded px-1.5 py-0.5 text-bone">{plan.specCopyFallback}</code>
              </div>
            )}
          </li>
        ))}
      </ol>
    </section>
  );
}

export default OpenInKiroHandoff;