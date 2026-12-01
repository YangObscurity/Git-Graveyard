"use client";

import React, { useEffect, useRef, useState } from "react";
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
  const [copyStatus, setCopyStatus] = useState<"idle" | "copied" | "failed">("idle");
  const [stepCopyStatus, setStepCopyStatus] = useState<Record<number, "copied" | "failed">>({});
  const [statusMessage, setStatusMessage] = useState<string>("");
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const announceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const stepTimersRef = useRef<Record<number, ReturnType<typeof setTimeout>>>({});
  const isMountedRef = useRef<boolean>(true);

  useEffect(() => {
    isMountedRef.current = true;
    const timers = stepTimersRef.current;
    return () => {
      isMountedRef.current = false;
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      if (announceTimerRef.current) clearTimeout(announceTimerRef.current);
      for (const timer of Object.values(timers)) {
        clearTimeout(timer);
      }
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
      setStatusMessage("");
    }, HANDOFF_COPY_RESET_MS);
  };

  const handleCopyStep = async (
    index: number,
    title: string,
    commandsText: string
  ): Promise<void> => {
    const result = await copyHandoffText(commandsText);
    if (!isMountedRef.current) return;
    if (stepTimersRef.current[index]) {
      clearTimeout(stepTimersRef.current[index]);
    }
    setStepCopyStatus((prev) => ({ ...prev, [index]: result }));
    announceStatus(
      result === "copied"
        ? `Copied step ${index + 1} (${title}) commands to clipboard.`
        : `Could not copy step ${index + 1} (${title}) commands to the clipboard.`
    );
    stepTimersRef.current[index] = setTimeout(() => {
      delete stepTimersRef.current[index];
      if (!isMountedRef.current) return;
      setStepCopyStatus((prev) => {
        const next = { ...prev };
        delete next[index];
        return next;
      });
      setStatusMessage("");
    }, HANDOFF_COPY_RESET_MS);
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
        {(() => {
          const copyAllLabel =
            copyStatus === "copied"
              ? "Copied"
              : copyStatus === "failed"
              ? "Copy failed"
              : "Copy commands";
          return (
            <button
              type="button"
              onClick={() => void handleCopy()}
              className={`crypt-btn-primary crypt-btn-sm rounded-xl ${
                copyStatus === "copied" ? "crypt-stamp is-pressing" : ""
              }`}
              data-testid="open-in-kiro-copy"
              data-copy-status={copyStatus}
              aria-label={`${copyAllLabel} (all handoff commands)`}
            >
              {copyAllLabel}
            </button>
          );
        })()}
      </div>

      <span role="status" aria-live="polite" className="sr-only">
        {statusMessage}
      </span>

      <p className="text-ash">
        Resume this run locally: <span className="text-parchment font-semibold">{plan.owner}/{plan.repo}</span>{" "}
        at base <span className="text-[var(--state-risen-fg)]">{plan.baseSha}</span>.
      </p>

      <ol className="handoff-steps list-decimal list-inside space-y-4 text-ash">
        {plan.steps.map((step, i) => {
          const stepStatus = stepCopyStatus[i];
          const stepCommands = step.commands.join("\n");
          const stepLabel =
            stepStatus === "copied"
              ? "Copied"
              : stepStatus === "failed"
              ? "Copy failed"
              : "Copy step";
          return (
            <li key={step.title} data-testid="open-in-kiro-step">
              <div className="font-semibold text-bone inline">{step.title}</div>
              <div className="text-xs text-ash mt-1">{step.detail}</div>
              <div className="mt-2 space-y-1.5">
                <div className="flex justify-end">
                  <button
                    type="button"
                    onClick={() => void handleCopyStep(i, step.title, stepCommands)}
                    className={`crypt-btn-ghost crypt-btn-sm rounded-xl ${
                      stepStatus === "copied" ? "crypt-stamp is-pressing" : ""
                    }`}
                    data-testid={`open-in-kiro-copy-step-${i}`}
                    data-copy-status={stepStatus ?? "idle"}
                    aria-label={`${stepLabel} — ${i + 1}: ${step.title}`}
                  >
                    {stepLabel}
                  </button>
                </div>
                <pre className="crypt-well rounded-xl p-3 overflow-x-auto text-xs text-[var(--state-risen-fg)]">
                  {stepCommands}
                </pre>
              </div>
              {i === 1 && (
                <div className="text-xs text-[var(--state-wait-fg)] mt-2">
                  Fallback copy target if Kiro does not list nested spec folders:{" "}
                  <code className="crypt-well rounded px-1.5 py-0.5 text-bone">{plan.specCopyFallback}</code>
                </div>
              )}
            </li>
          );
        })}
      </ol>
    </section>
  );
}

export default OpenInKiroHandoff;