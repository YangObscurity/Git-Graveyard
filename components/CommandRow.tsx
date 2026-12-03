"use client";

import React, { useEffect, useRef, useState } from "react";
import { StateGlyph } from "./ui/StateGlyph";
import { StatusPill, type StatusPillProps } from "./ui/StatusPill";

export interface CommandRowItem {
  id?: string;
  step?: string;
  command: string;
  status:
    | "running"
    | "passed"
    | "failed"
    | "not run"
    | "No tests found"
    | string;
  exitCode?: number | null;
  durationMs?: number;
  duration?: number | string;
  output?: string;
  logRef?: string;
  ruleId?: string;
  reason?: string;
  errorExcerpt?: string;
  timedOut?: boolean;
  oomKilled?: boolean;
  errorMessage?: string;
}

export interface CommandRowProps {
  row: CommandRowItem;
  onViewOutput?: (row: CommandRowItem) => void;
}

export function CommandRow({ row, onViewOutput }: CommandRowProps) {
  const [outputOpen, setOutputOpen] = useState(false);
  // Every row owns a unique output-box id so aria-controls always resolves to
  // the region it controls, even when many rows render on one page. useId is
  // SSR-safe and stable across renders, so hydration stays consistent.
  const reactId = React.useId();
  const outputBoxId = `command-row-output-box-${reactId}`;
  // The inline error summary is clamped to its first lines; the full text stays
  // available behind "View output".
  const [errorOpen, setErrorOpen] = useState(false);
  // On narrow viewports a short-looking summary can still overflow its clamp
  // (e.g. a single 150-char CJK line with no newlines). Measure the clamped span
  // so we can surface the expand toggle even when the text isn't "long" by
  // character count.
  const summaryRef = useRef<HTMLSpanElement | null>(null);
  const [summaryOverflows, setSummaryOverflows] = useState(false);

  const statusLower = String(row.status || "").toLowerCase();
  const isRunning = statusLower === "running";
  const isPassed = statusLower === "passed";
  const isFailed = statusLower === "failed";
  const isNoTests =
    statusLower === "no tests found" || row.status === "No tests found";
  const isNotRun =
    statusLower.startsWith("not run") || statusLower === "not run";

  const uiState = isRunning
    ? "running"
    : isPassed
    ? "passed"
    : isFailed || row.timedOut || row.oomKilled
    ? "failed"
    : isNoTests
    ? "no-tests"
    : "not-run";

  function handleToggleOutput() {
    setOutputOpen((prev) => !prev);
    if (onViewOutput) {
      onViewOutput(row);
    }
  }

  // Format duration
  let durationStr = "-";
  if (typeof row.durationMs === "number" && row.durationMs >= 0) {
    if (row.durationMs < 1000) {
      durationStr = `${row.durationMs}ms`;
    } else {
      durationStr = `${(row.durationMs / 1000).toFixed(1)}s`;
    }
  } else if (typeof row.duration === "number") {
    durationStr = `${(row.duration / 1000).toFixed(1)}s`;
  } else if (typeof row.duration === "string") {
    durationStr = row.duration;
  }

  // Format exit code
  const hasExitCode = row.exitCode !== undefined && row.exitCode !== null;
  const exitCodeStr = hasExitCode ? `exit ${row.exitCode}` : "-";
  const exitCodePillStyle = !hasExitCode
    ? "border-[var(--border-hairline)] bg-[var(--bg-slab)] text-[var(--fg-ash)]"
    : row.exitCode === 0
    ? "border-[var(--state-risen-border)] bg-[var(--state-risen-bg)] text-[var(--state-risen-fg)]"
    : "border-[var(--crimson-seal-border)] bg-[var(--crimson-seal-dim)] text-[var(--state-fail-fg)]";

  // A row that never executed because the run hit its time limit is labelled
  // "Not run: time limit" so completed rows above it stay intact.
  const notRunTimeLimit =
    isNotRun && (row.timedOut || /time limit/i.test(row.reason ?? ""));

  // Label text for status badge
  let statusBadgeText = row.status;
  if (isNoTests) {
    statusBadgeText = row.ruleId
      ? `No tests found (${row.ruleId})`
      : "No tests found";
  } else if (notRunTimeLimit) {
    statusBadgeText = "Not run: time limit";
  } else if (row.timedOut) {
    statusBadgeText = "timedOut";
  } else if (row.oomKilled) {
    statusBadgeText = "oomKilled";
  } else if (isNotRun && row.reason) {
    statusBadgeText = `Not run: ${row.reason}`;
  }

  const statusTone: StatusPillProps["tone"] = isRunning
    ? "amber"
    : isPassed
    ? "emerald"
    : isFailed || row.timedOut || row.oomKilled
    ? "crimson"
    : isNoTests
    ? "amber"
    : "neutral";

  const statusIcon = isRunning ? (
    <StateGlyph family="wait" variant="flame" />
  ) : isPassed ? (
    <StateGlyph family="risen" variant="check" />
  ) : isFailed || row.timedOut || row.oomKilled ? (
    <StateGlyph family="fail" variant="cross" />
  ) : isNoTests ? (
    <StateGlyph family="wait" variant="eye" />
  ) : (
    <StateGlyph family="idle" variant="dash" />
  );

  // Error message for plain-English explanation
  const plainErrorMessage =
    row.errorMessage ||
    (isFailed && row.errorExcerpt
      ? row.errorExcerpt
      : isFailed && row.exitCode !== undefined && row.exitCode !== 0
      ? `Command exited with non-zero status code ${row.exitCode}.`
      : null);
  const errorIsLong = Boolean(
    plainErrorMessage && (/\r?\n/.test(plainErrorMessage) || plainErrorMessage.length > 160)
  );

  // Measure the clamped summary span. When the user has already expanded it we
  // skip measuring (the toggle stays visible); otherwise we detect overflow that
  // character-count heuristics miss and reveal the "Show full output" toggle.
  useEffect(() => {
    if (errorOpen || !plainErrorMessage) return;
    const el = summaryRef.current;
    if (!el) return;
    const checkOverflow = () =>
      setSummaryOverflows(el.scrollHeight > el.clientHeight + 1);
    checkOverflow();
    if (typeof ResizeObserver !== "undefined") {
      const ro = new ResizeObserver(checkOverflow);
      ro.observe(el);
      return () => ro.disconnect();
    }
    return;
  }, [plainErrorMessage, errorOpen]);

  return (
    <div
      data-testid="command-row"
      data-ui-element="command-row"
      data-ui-state={uiState}
      data-ui-variant={outputOpen ? "expanded" : "collapsed"}
      data-step={row.step}
      data-status={row.status}
      className="crypt-well p-3 font-mono text-xs border-[var(--border-hairline)]"
    >
      <div className="grid grid-cols-1 sm:grid-cols-[minmax(0,1fr)_auto] items-center gap-2.5">
        {/* Command line and Step label */}
        <div className="flex items-center gap-2 flex-wrap min-w-0">
          {row.step && (
            <span className="px-2 py-0.5 rounded-[var(--radius-tag)] bg-[var(--bg-slab)] text-[var(--fg-ash)] text-xs uppercase font-semibold border border-[var(--border-hairline)] shrink-0">
              {row.step}
            </span>
          )}
          <code
            data-testid="command-row-cmd"
            className="text-[var(--fg-bone)] font-semibold break-words min-w-0"
            title={row.command}
          >
            {row.command}
          </code>
        </div>

        {/* Status, Exit code, Duration & Actions */}
        <div className="flex items-center gap-2.5 shrink-0 flex-wrap">
          <StatusPill
            testId="command-row-status"
            tone={statusTone}
            pulse={isRunning}
            label={statusBadgeText}
            icon={statusIcon}
          />

          {/* Exit Code Pill */}
          <span
            data-testid="command-row-exit-code"
            className={`px-2 py-0.5 rounded-[var(--radius-tag)] border text-xs min-w-12 text-center tabular-nums ${exitCodePillStyle}`}
          >
            {exitCodeStr}
          </span>

          {/* Duration */}
          <span
            data-testid="command-row-duration"
            className="text-[var(--fg-ash)] text-xs min-w-12 text-right tabular-nums"
          >
            {durationStr}
          </span>

          {/* View output button */}
          <button
            type="button"
            onClick={handleToggleOutput}
            data-testid="command-row-view-output"
            aria-expanded={outputOpen}
            aria-controls={outputBoxId}
            className="crypt-btn-ghost crypt-btn-sm text-xs inline-flex items-center gap-1.5"
          >
            <span
              aria-hidden="true"
              className="crypt-chevron inline-block"
            >
              ▸
            </span>
            <span>{outputOpen ? "Hide output" : "View output"}</span>
          </button>
        </div>
      </div>

      {/* Special status tags: oomKilled, timedOut */}
      {(row.oomKilled || row.timedOut) && (
        <div className="mt-2 text-xs text-[var(--state-fail-fg)]">
          {row.timedOut && (
            <span className="mr-2">
              Reason: Command exceeded maximum execution time limit.
            </span>
          )}
          {row.oomKilled && (
            <span>
              Reason: Process was terminated due to memory exhaustion (out of memory).
            </span>
          )}
        </div>
      )}

      {/* Plain English error notice (shown on an Exhume error, alongside View output) */}
      {plainErrorMessage && (isFailed || row.errorMessage) && (
        <div
          data-testid="command-row-plain-error"
          className="mt-2 crypt-notice crypt-notice--fail p-2.5 text-[var(--state-fail-fg)] text-xs"
        >
          <StateGlyph family="fail" />
          <div className="min-w-0">
            <span className="font-semibold block mb-0.5">Execution Finding:</span>
            <span ref={summaryRef} className={errorOpen ? "" : "line-clamp-3"}>
              {plainErrorMessage}
            </span>
            {(errorOpen || errorIsLong || summaryOverflows) && (
              <button
                type="button"
                onClick={() => setErrorOpen((value) => !value)}
                aria-expanded={errorOpen}
                className="crypt-btn-ghost crypt-btn-sm text-xs mt-1.5"
              >
                {errorOpen ? "Hide full output" : "Show full output"}
              </button>
            )}
          </div>
        </div>
      )}

      {/* Collapsible output display. Kept mounted (toggled via data-open) so the
          crypt-collapse height transition actually plays and aria-controls always
          resolves to a real element. */}
      <div
        id={outputBoxId}
        data-testid="command-row-output-box"
        data-open={outputOpen ? "true" : "false"}
        aria-hidden={!outputOpen}
        inert={!outputOpen}
        className="crypt-collapse"
      >
        <div className="crypt-collapse__inner">
          <div className="mt-2 pt-2 border-t border-[var(--border-hairline)] space-y-1.5">
            <div className="text-xs font-semibold text-[var(--fg-ash)]">
              Command Output / Log
            </div>
            <pre
              data-testid="command-row-output-text"
              className="p-3 pb-4 rounded-[var(--radius-well)] bg-[var(--bg-abyss)] border border-[var(--border-hairline)] text-xs text-[var(--fg-parchment)] overflow-x-auto overflow-y-auto whitespace-pre-wrap max-h-[6.5rem] [mask-image:linear-gradient(to_bottom,black_86%,transparent)] [-webkit-mask-image:linear-gradient(to_bottom,black_86%,transparent)]"
            >
              {row.output || row.errorExcerpt || "No output recorded for this command."}
            </pre>
          </div>
        </div>
      </div>
    </div>
  );
}
