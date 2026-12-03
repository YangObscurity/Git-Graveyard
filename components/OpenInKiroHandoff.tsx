"use client";

import React, { useEffect, useId, useRef, useState } from "react";
import {
  buildKiroHandoff,
  formatKiroHandoffText,
  type KiroHandoffInput,
} from "@/lib/artifacts/kiro-handoff";
import { StateGlyph } from "@/components/ui/StateGlyph";

const HANDOFF_COPY_RESET_MS = 2500;

async function copyHandoffText(value: string): Promise<"copied" | "failed"> {
  if (typeof navigator === "undefined" || !navigator.clipboard) {
    return "failed";
  }
  try {
    await navigator.clipboard.writeText(value);
    return "copied";
  } catch {
    return "failed";
  }
}

export interface OpenInKiroHandoffProps extends KiroHandoffInput {
  /** Optional override for the run outcome label (unused in commands). */
  outcome?: string;
}

/**
 * SSR-safe, copy-friendly handoff accordion. Starts collapsed and exposes a
 * single Copy commands action alongside expandable clone/apply/copy/verify steps.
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
  const [expanded, setExpanded] = useState(false);
  const [copyStatus, setCopyStatus] = useState<"idle" | "copied" | "failed">("idle");
  const [statusMessage, setStatusMessage] = useState<string>("");
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const announceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isMountedRef = useRef<boolean>(true);
  const bodyId = useId();

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      if (announceTimerRef.current) clearTimeout(announceTimerRef.current);
    };
  }, []);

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

  const announceStatus = (msg: string) => {
    if (announceTimerRef.current) clearTimeout(announceTimerRef.current);
    setStatusMessage("");
    announceTimerRef.current = setTimeout(() => {
      announceTimerRef.current = null;
      if (isMountedRef.current) setStatusMessage(msg);
    }, 10);
  };

  const handleCopy = async (): Promise<void> => {
    const result = await copyHandoffText(plainText);
    if (!isMountedRef.current) return;
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    setCopyStatus(result);
    announceStatus(
      result === "copied"
        ? "Copied all handoff commands to clipboard."
        : "Could not copy handoff commands to the clipboard. The browser did not allow clipboard access."
    );
    copyTimerRef.current = setTimeout(() => {
      copyTimerRef.current = null;
      if (!isMountedRef.current) return;
      setCopyStatus("idle");
    }, HANDOFF_COPY_RESET_MS);
  };

  const copyAllLabel =
    copyStatus === "copied"
      ? "Copied"
      : copyStatus === "failed"
      ? "Copy failed"
      : "Copy commands";

  return (
    <section
      className="crypt-panel rounded-2xl p-4 sm:px-5 font-mono text-xs"
      data-testid="open-in-kiro-handoff"
      data-ui-element="open-in-kiro-handoff"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 className="m-0 min-w-0 flex-1">
          <button
            type="button"
            data-testid="open-in-kiro-toggle"
            aria-expanded={expanded}
            aria-controls={bodyId}
            onClick={() => setExpanded((prev) => !prev)}
            className="flex flex-wrap items-center gap-2.5 text-left cursor-pointer rounded focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--focus-ring)] w-full"
          >
            <span aria-hidden="true" className="crypt-chevron inline-block text-ash">
              ▸
            </span>
            <span className="text-sm font-semibold text-bone">
              Open in Kiro Handoff Instructions
            </span>
            <span className="crypt-kiro">
              <StateGlyph family="kiro" variant="session" />
              <span>Kiro CLI</span>
            </span>
            <span className="text-xs text-dust truncate hidden sm:inline">
              {plan.owner}/{plan.repo} @ {plan.baseSha.slice(0, 7)}
            </span>
          </button>
        </h3>

        <button
          type="button"
          onClick={() => void handleCopy()}
          className={`crypt-btn-ghost crypt-btn-sm rounded-xl shrink-0 ${
            copyStatus === "copied" ? "crypt-stamp is-pressing" : ""
          }`}
          data-testid="open-in-kiro-copy"
          data-copy-status={copyStatus}
          aria-label={`${copyAllLabel} (all handoff commands)`}
        >
          {copyAllLabel}
        </button>
      </div>

      <span role="status" aria-live="polite" className="sr-only">
        {statusMessage}
      </span>

      <div
        id={bodyId}
        data-testid="open-in-kiro-body"
        data-open={expanded ? "true" : "false"}
        aria-hidden={!expanded}
        inert={!expanded}
        className="crypt-collapse"
      >
        <div className="crypt-collapse__inner">
          <div className="mt-4 pt-4 border-t border-[var(--border-hairline)] space-y-4">
            <p className="text-ash">
              Resume this run locally:{" "}
              <span className="text-parchment font-semibold">
                {plan.owner}/{plan.repo}
              </span>{" "}
              at base <span className="text-[var(--state-risen-fg)]">{plan.baseSha}</span>.
            </p>

            <ol className="handoff-steps list-decimal list-inside space-y-3 text-ash">
              {plan.steps.map((step, i) => (
                <li key={step.title} data-testid="open-in-kiro-step">
                  <div className="font-semibold text-bone inline">{step.title}</div>
                  <div className="text-xs text-ash mt-1">{step.detail}</div>
                  <pre className="crypt-well rounded-xl p-3 mt-2 overflow-x-auto text-xs text-[var(--state-risen-fg)]">
                    {step.commands.join("\n")}
                  </pre>
                  {i === 1 && (
                    <div className="text-xs text-[var(--state-wait-fg)] mt-2">
                      Fallback copy target if Kiro does not list nested spec folders:{" "}
                      <code className="crypt-well rounded px-1.5 py-0.5 text-bone">
                        {plan.specCopyFallback}
                      </code>
                    </div>
                  )}
                </li>
              ))}
            </ol>
          </div>
        </div>
      </div>
    </section>
  );
}

export default OpenInKiroHandoff;