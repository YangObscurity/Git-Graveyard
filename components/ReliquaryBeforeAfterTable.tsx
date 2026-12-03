"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { StatusPill, type StatusPillProps } from "@/components/ui/StatusPill";

/** Selector covering the standard focusable controls inside the output dialog. */
export const OUTPUT_MODAL_FOCUSABLE_SELECTOR =
  'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])';

/** How long the "Copied" confirmation stays before resetting (ms). */
export const OUTPUT_COPY_RESET_MS = 2000;

/** Duration (ms) of the modal closing animation before unmounting. */
export const MODAL_CLOSE_ANIMATION_MS = 240;

/**
 * Returns true when reduced motion is active via OS preference or the app
 * toggle (`html[data-ui-reduced-motion="true"]`). SSR-safe.
 */
export function isReducedMotionActive(): boolean {
  if (typeof window === "undefined") return false;
  try {
    if (
      typeof document !== "undefined" &&
      document.documentElement?.getAttribute("data-ui-reduced-motion") === "true"
    ) {
      return true;
    }
    if (typeof window.matchMedia === "function") {
      return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    }
  } catch {
    return false;
  }
  return false;
}

/**
 * Returns the focusable elements inside an output dialog container, in DOM
 * order. Returns an empty list when there is no container (SSR / tests).
 */
export function getOutputModalFocusableElements(
  container: HTMLElement | null
): HTMLElement[] {
  if (!container) return [];
  return Array.from(
    container.querySelectorAll<HTMLElement>(OUTPUT_MODAL_FOCUSABLE_SELECTOR)
  ).filter(
    (el) => !el.hasAttribute("disabled") && el.getAttribute("aria-hidden") !== "true"
  );
}

/** True when a backdrop click (target === currentTarget) should close the modal. */
export function outputModalBackdropCloses(
  target: EventTarget | null,
  currentTarget: EventTarget | null
): boolean {
  return Boolean(target) && target === currentTarget;
}

/** True when a keyboard event key should close the output dialog. */
export function outputModalClosesOnEscape(key: string): boolean {
  return key === "Escape";
}

/**
 * Returns the index of the element that should receive focus next when Tab is
 * pressed inside the dialog, cycling through `total` focusable controls and
 * wrapping at both ends. Returns -1 when there is nothing to focus.
 */
export function outputModalNextFocusIndex(
  currentIndex: number,
  total: number,
  backward: boolean
): number {
  if (total <= 0) return -1;
  if (currentIndex < 0) return backward ? total - 1 : 0;
  const delta = backward ? -1 : 1;
  return (currentIndex + delta + total) % total;
}

/**
 * Writes `value` to the clipboard and reports the outcome. Kept as a pure,
 * exported helper so the copy behaviour can be exercised without a DOM.
 */
export async function copyOutputValue(
  value: string
): Promise<"copied" | "failed"> {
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

export interface BeforeAfterCellData {
  status: string;
  exitCode?: number | null;
  duration?: number | string | null;
  output?: string | null;
  command?: string | null;
}

export interface BeforeAfterRowData {
  label: string;
  key: string;
  before: BeforeAfterCellData;
  after: BeforeAfterCellData;
}

export interface ReliquaryBeforeAfterTableProps {
  rows?: BeforeAfterRowData[];
  installBefore?: Partial<BeforeAfterCellData>;
  installAfter?: Partial<BeforeAfterCellData>;
  buildBefore?: Partial<BeforeAfterCellData>;
  buildAfter?: Partial<BeforeAfterCellData>;
  testsRepoBefore?: Partial<BeforeAfterCellData>;
  testsRepoAfter?: Partial<BeforeAfterCellData>;
  grimoireBefore?: Partial<BeforeAfterCellData>;
  grimoireAfter?: Partial<BeforeAfterCellData>;
  lockfileBefore?: Partial<BeforeAfterCellData>;
  lockfileAfter?: Partial<BeforeAfterCellData>;
  runtimeBefore?: Partial<BeforeAfterCellData>;
  runtimeAfter?: Partial<BeforeAfterCellData>;
  testsAddedBefore?: Partial<BeforeAfterCellData>;
  testsAddedAfter?: Partial<BeforeAfterCellData>;
}

export function formatDuration(val?: number | string | null): string {
  if (val === undefined || val === null || val === "") {
    return "-";
  }
  if (typeof val === "string") {
    return val;
  }
  if (typeof val === "number") {
    if (val < 1000) {
      return `${val}ms`;
    }
    const sec = (val / 1000).toFixed(1);
    return `${sec}s`;
  }
  return "-";
}

export function formatExitCode(code?: number | null): string {
  if (code === undefined || code === null) {
    return "-";
  }
  return String(code);
}

export function ReliquaryBeforeAfterTable({
  rows: customRows,
  installBefore,
  installAfter,
  buildBefore,
  buildAfter,
  testsRepoBefore,
  testsRepoAfter,
  grimoireBefore,
  grimoireAfter,
  lockfileBefore,
  lockfileAfter,
  runtimeBefore,
  runtimeAfter,
  testsAddedBefore,
  testsAddedAfter,
}: ReliquaryBeforeAfterTableProps) {
  const [activeOutput, setActiveOutput] = useState<{
    label: string;
    phase: "Before" | "After";
    cell: BeforeAfterCellData;
  } | null>(null);
  const [closing, setClosing] = useState<boolean>(false);
  const [copyStatus, setCopyStatus] = useState<"idle" | "copied" | "failed">("idle");
  const [statusMessage, setStatusMessage] = useState<string>("");
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const previousActiveRef = useRef<HTMLElement | null>(null);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const closingRef = useRef<boolean>(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const announceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isMountedRef = useRef<boolean>(true);
  // Monotonic request/session token for the async clipboard write. It is bumped
  // when a copy starts and whenever the inspected cell changes or the modal
  // closes, so a late clipboard settlement from a previous cell (or a closed
  // modal) can never overwrite the current status or announce stale output.
  const copyTokenRef = useRef<number>(0);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
      const timer = copyTimerRef.current;
      if (timer) clearTimeout(timer);
      if (announceTimerRef.current) clearTimeout(announceTimerRef.current);
    };
  }, []);

  // Reset copy feedback and timers whenever the inspected cell changes or modal closes.
  useEffect(() => {
    // Invalidate any clipboard write still in flight for the previous cell/modal.
    copyTokenRef.current += 1;
    if (copyTimerRef.current) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    if (announceTimerRef.current) {
      clearTimeout(announceTimerRef.current);
      announceTimerRef.current = null;
    }
    setCopyStatus("idle");
    setStatusMessage("");
  }, [activeOutput]);

  // Focus management: focus the close button on open and restore the trigger
  // element on close/unmount.
  useEffect(() => {
    if (!activeOutput) return;
    try {
      previousActiveRef.current =
        typeof document !== "undefined"
          ? (document.activeElement as HTMLElement | null)
          : null;
    } catch {
      previousActiveRef.current = null;
    }
    closeButtonRef.current?.focus?.();
    return () => {
      try {
        previousActiveRef.current?.focus?.();
      } catch {
        // Ignore focus restore failures in non-DOM environments.
      }
    };
  }, [activeOutput]);

  const openOutputModal = useCallback(
    (entry: { label: string; phase: "Before" | "After"; cell: BeforeAfterCellData }) => {
      if (closeTimerRef.current) {
        clearTimeout(closeTimerRef.current);
        closeTimerRef.current = null;
      }
      closingRef.current = false;
      setClosing(false);
      setActiveOutput(entry);
    },
    []
  );

  const requestClose = useCallback(() => {
    if (!activeOutput || closingRef.current) return;
    if (isReducedMotionActive()) {
      closingRef.current = false;
      setClosing(false);
      setActiveOutput(null);
      return;
    }
    closingRef.current = true;
    setClosing(true);
    if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
    closeTimerRef.current = setTimeout(() => {
      closeTimerRef.current = null;
      if (!isMountedRef.current) return;
      closingRef.current = false;
      setClosing(false);
      setActiveOutput(null);
    }, MODAL_CLOSE_ANIMATION_MS);
  }, [activeOutput]);

  const handleDialogKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (outputModalClosesOnEscape(event.key)) {
        event.stopPropagation();
        requestClose();
        return;
      }
      if (event.key === "Tab") {
        const panel = panelRef.current;
        if (!panel) return;
        const focusable = getOutputModalFocusableElements(panel);
        if (focusable.length === 0) {
          event.preventDefault();
          return;
        }
        const currentIndex = focusable.indexOf(
          document.activeElement as HTMLElement
        );
        const nextIndex = outputModalNextFocusIndex(
          currentIndex,
          focusable.length,
          event.shiftKey
        );
        event.preventDefault();
        focusable[nextIndex]?.focus?.();
      }
    },
    [requestClose]
  );

  async function handleCopyOutput(label: string, phase: "Before" | "After", text: string) {
    // Never copy the placeholder: only real, recorded output is copied.
    if (!text) return;
    const token = copyTokenRef.current + 1;
    copyTokenRef.current = token;
    const result = await copyOutputValue(text);
    if (!isMountedRef.current || token !== copyTokenRef.current) return;
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    if (announceTimerRef.current) clearTimeout(announceTimerRef.current);
    setCopyStatus(result);
    const announcement =
      result === "copied"
        ? `Copied output for ${label} (${phase}).`
        : `Could not copy output for ${label} (${phase}) to the clipboard.`;
    setStatusMessage("");
    announceTimerRef.current = setTimeout(() => {
      announceTimerRef.current = null;
      if (isMountedRef.current) setStatusMessage(announcement);
    }, 10);
    copyTimerRef.current = setTimeout(() => {
      copyTimerRef.current = null;
      if (!isMountedRef.current) return;
      setCopyStatus("idle");
      setStatusMessage("");
    }, OUTPUT_COPY_RESET_MS);
  }

  const defaultRows: BeforeAfterRowData[] = [
    {
      label: "Install",
      key: "install",
      before: {
        status: installBefore?.status ?? "failed",
        exitCode: installBefore?.exitCode !== undefined ? installBefore.exitCode : 1,
        duration: installBefore?.duration ?? null,
        output: installBefore?.output ?? null,
        command: installBefore?.command ?? "npm install --ignore-scripts",
      },
      after: {
        status: installAfter?.status ?? "not run",
        exitCode: installAfter?.exitCode !== undefined ? installAfter.exitCode : null,
        duration: installAfter?.duration ?? null,
        output: installAfter?.output ?? null,
        command: installAfter?.command ?? "npm install --ignore-scripts",
      },
    },
    {
      label: "Build",
      key: "build",
      before: {
        status: buildBefore?.status ?? "not run",
        exitCode: buildBefore?.exitCode !== undefined ? buildBefore.exitCode : null,
        duration: buildBefore?.duration ?? null,
        output: buildBefore?.output ?? null,
        command: buildBefore?.command ?? "npm run build",
      },
      after: {
        status: buildAfter?.status ?? "not run",
        exitCode: buildAfter?.exitCode !== undefined ? buildAfter.exitCode : null,
        duration: buildAfter?.duration ?? null,
        output: buildAfter?.output ?? null,
        command: buildAfter?.command ?? "npm run build",
      },
    },
    {
      label: "Tests (repository's own)",
      key: "tests_repo",
      before: {
        status: testsRepoBefore?.status ?? "not run",
        exitCode: testsRepoBefore?.exitCode !== undefined ? testsRepoBefore.exitCode : null,
        duration: testsRepoBefore?.duration ?? null,
        output: testsRepoBefore?.output ?? null,
        command: testsRepoBefore?.command ?? "npm test",
      },
      after: {
        status: testsRepoAfter?.status ?? "not run",
        exitCode: testsRepoAfter?.exitCode !== undefined ? testsRepoAfter.exitCode : null,
        duration: testsRepoAfter?.duration ?? null,
        output: testsRepoAfter?.output ?? null,
        command: testsRepoAfter?.command ?? "npm test",
      },
    },
    {
      label: "Grimoire signals",
      key: "grimoire_signals",
      before: {
        status: grimoireBefore?.status ?? "signals found",
        exitCode: grimoireBefore?.exitCode !== undefined ? grimoireBefore.exitCode : null,
        duration: grimoireBefore?.duration ?? null,
        output: grimoireBefore?.output ?? null,
        command: grimoireBefore?.command ?? null,
      },
      after: {
        status: grimoireAfter?.status ?? "not run",
        exitCode: grimoireAfter?.exitCode !== undefined ? grimoireAfter.exitCode : null,
        duration: grimoireAfter?.duration ?? null,
        output: grimoireAfter?.output ?? null,
        command: grimoireAfter?.command ?? null,
      },
    },
    {
      label: "Lockfile",
      key: "lockfile",
      before: {
        status: lockfileBefore?.status ?? "missing",
        exitCode: lockfileBefore?.exitCode !== undefined ? lockfileBefore.exitCode : null,
        duration: lockfileBefore?.duration ?? null,
        output: lockfileBefore?.output ?? null,
        command: lockfileBefore?.command ?? null,
      },
      after: {
        status: lockfileAfter?.status ?? "not run",
        exitCode: lockfileAfter?.exitCode !== undefined ? lockfileAfter.exitCode : null,
        duration: lockfileAfter?.duration ?? null,
        output: lockfileAfter?.output ?? null,
        command: lockfileAfter?.command ?? null,
      },
    },
    {
      label: "Runtime used",
      key: "runtime_used",
      before: {
        status: runtimeBefore?.status ?? "legacy",
        exitCode: runtimeBefore?.exitCode !== undefined ? runtimeBefore.exitCode : null,
        duration: runtimeBefore?.duration ?? null,
        output: runtimeBefore?.output ?? null,
        command: runtimeBefore?.command ?? null,
      },
      after: {
        status: runtimeAfter?.status ?? "not run",
        exitCode: runtimeAfter?.exitCode !== undefined ? runtimeAfter.exitCode : null,
        duration: runtimeAfter?.duration ?? null,
        output: runtimeAfter?.output ?? null,
        command: runtimeAfter?.command ?? null,
      },
    },
    {
      label: "Tests added by skeletons",
      key: "tests_added_by_skeletons",
      before: {
        status: testsAddedBefore?.status ?? "none",
        exitCode: testsAddedBefore?.exitCode !== undefined ? testsAddedBefore.exitCode : null,
        duration: testsAddedBefore?.duration ?? null,
        output: testsAddedBefore?.output ?? null,
        command: testsAddedBefore?.command ?? null,
      },
      after: {
        status: testsAddedAfter?.status ?? "not run",
        exitCode: testsAddedAfter?.exitCode !== undefined ? testsAddedAfter.exitCode : null,
        duration: testsAddedAfter?.duration ?? null,
        output: testsAddedAfter?.output ?? null,
        command: testsAddedAfter?.command ?? null,
      },
    },
  ];

  const rows = customRows && customRows.length > 0 ? customRows : defaultRows;

  const hasPopulatedAfter =
    Boolean(customRows && customRows.length > 0) ||
    rows.some((r) => {
      const s = (r.after?.status ?? "").toLowerCase();
      return (
        (s !== "" && s !== "not run") ||
        (r.after?.exitCode !== undefined && r.after?.exitCode !== null)
      );
    });

  function isPositiveStatus(status: string): boolean {
    const s = status.toLowerCase();
    return s.includes("pass") || s === "clean" || s === "present" || s === "modern";
  }

  function isNegativeStatus(status: string): boolean {
    const s = status.toLowerCase();
    return s.includes("fail") || s === "error";
  }

  function resolveTone(status: string): StatusPillProps["tone"] {
    const s = status.toLowerCase();
    if (isPositiveStatus(s)) {
      return "emerald";
    }
    if (isNegativeStatus(s)) {
      return "crimson";
    }
    // "not run (no build script)": nothing exists to run, so it is neutral,
    // not a pending warning.
    if (s === "not run" || s.startsWith("not run (") || s === "none" || s === "missing") {
      return "neutral";
    }
    return "amber";
  }

  function renderStatusBadge(status: string) {
    return (
      <StatusPill
        tone={resolveTone(status)}
        label={status}
        className="text-xs px-2.5 py-0.5 normal-case tracking-wide"
      />
    );
  }

  function renderDeltaTag(before: BeforeAfterCellData, after: BeforeAfterCellData) {
    const afterLower = (after.status ?? "").toLowerCase();
    if (!afterLower || afterLower === "not run") {
      return null;
    }
    const beforeGood = isPositiveStatus(before.status);
    const afterGood = isPositiveStatus(after.status);
    const afterBad = isNegativeStatus(after.status);

    if (!beforeGood && afterGood) {
      return (
        <span className="inline-flex items-center px-2 py-0.5 text-xs font-mono rounded-md bg-[var(--state-risen-bg)] border border-[var(--state-risen-border)] text-[var(--state-risen-fg)]">
          ▲ recovered
        </span>
      );
    }
    if (beforeGood && afterBad) {
      return (
        <span className="inline-flex items-center px-2 py-0.5 text-xs font-mono rounded-md bg-rose-950/50 border border-[var(--crimson-seal-border)] text-[var(--state-fail-fg)]">
          ▼ regressed
        </span>
      );
    }
    return null;
  }

  function renderCell(
    label: string,
    phase: "Before" | "After",
    cell: BeforeAfterCellData,
    beforeCell?: BeforeAfterCellData
  ) {
    const statusLower = (cell.status ?? "").trim().toLowerCase();
    const hasExit = cell.exitCode !== undefined && cell.exitCode !== null;
    const hasDuration =
      cell.duration !== undefined && cell.duration !== null && cell.duration !== "";
    const hasOutput = Boolean(cell.output && String(cell.output).trim().length > 0);
    const isNotRun =
      (statusLower === "not run" || statusLower.startsWith("not run (")) &&
      !hasExit &&
      !hasDuration &&
      !hasOutput;

    if (isNotRun) {
      return (
        <span className="text-dust font-mono text-xs" title={cell.status}>
          —
          <span className="sr-only"> {cell.status}</span>
        </span>
      );
    }

    const deltaTag = phase === "After" && beforeCell ? renderDeltaTag(beforeCell, cell) : null;

    return (
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs">
        {renderStatusBadge(cell.status)}
        {deltaTag}
        {hasExit && (
          <span className="text-ash">
            exit: <span className="font-mono text-neutral-200">{formatExitCode(cell.exitCode)}</span>
          </span>
        )}
        {hasDuration && (
          <span className="text-ash">
            time: <span className="font-mono text-neutral-200">{formatDuration(cell.duration)}</span>
          </span>
        )}
        {hasOutput && (
          <button
            type="button"
            data-testid={`view-output-${label.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${phase.toLowerCase()}`}
            aria-label={`View output — ${label} (${phase})`}
            onClick={() => openOutputModal({ label, phase, cell })}
            className="text-xs text-[var(--state-risen-fg)] hover:text-bone underline underline-offset-2 cursor-pointer font-mono transition-colors"
          >
            View output
          </button>
        )}
      </div>
    );
  }

  const copyOutputLabel =
    copyStatus === "copied"
      ? "Copied"
      : copyStatus === "failed"
      ? "Copy failed"
      : "Copy output";

  return (
    <div
      className="space-y-4"
      data-testid="before-after-table-container"
      data-ui-element="reliquary-before-after"
      data-ui-state={hasPopulatedAfter ? "populated" : "unpopulated"}
    >
      <div className="crypt-panel rounded-2xl overflow-hidden">
        <div className="overflow-x-auto">
          <table className="crypt-table w-full text-left border-collapse text-sm font-mono" data-testid="before-after-table">
            <thead>
              <tr className="border-b border-[var(--border-engraved)] bg-[var(--bg-recessed)] text-xs text-ash uppercase tracking-wider">
                <th className="px-4 py-2.5 w-1/4">Verification Step</th>
                <th className="px-4 py-2.5 w-3/8">Before (Tomb)</th>
                <th className="px-4 py-2.5 w-3/8">After (Relic)</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--border-hairline)]">
              {rows.map((r) => {
                const isAddedRow = r.label === "Tests added by skeletons";
                return (
                  <tr
                    key={r.key}
                    className={`h-11 hover:bg-[var(--bg-slab-hover)] transition-colors ${
                      isAddedRow ? "bg-[var(--bg-slab-hover)]/40 border-t border-[var(--border-engraved)]" : ""
                    }`}
                    data-testid={`row-${r.key}`}
                  >
                    <td className="px-4 py-2.5 align-middle font-semibold text-bone">
                      <div>{r.label}</div>
                      {isAddedRow && (
                        <div className="text-xs font-normal text-dust mt-0.5">
                          Separate verification of skeleton-authored test suite
                        </div>
                      )}
                    </td>
                    <td className="px-4 py-2.5 align-middle" data-testid={`cell-${r.key}-before`}>
                      {renderCell(r.label, "Before", r.before)}
                    </td>
                    <td className="px-4 py-2.5 align-middle" data-testid={`cell-${r.key}-after`}>
                      {renderCell(r.label, "After", r.after, r.before)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      {activeOutput && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="output-modal-title"
          tabIndex={-1}
          onKeyDown={handleDialogKeyDown}
          className={`crypt-modal-scrim${closing ? " is-closing" : ""} fixed inset-0 z-50 flex items-center justify-center bg-black/80 backdrop-blur-sm p-4`}
          data-testid="output-modal"
          onMouseDown={(event) => {
            if (outputModalBackdropCloses(event.target, event.currentTarget)) {
              requestClose();
            }
          }}
        >
          <div
            ref={panelRef}
            className={`crypt-modal-panel${closing ? " is-closing" : ""} w-full max-w-2xl crypt-panel-engraved rounded-2xl p-6 space-y-4 font-mono`}
          >
            <div className="flex justify-between items-center gap-3 border-b border-[var(--border-hairline)] pb-3">
              <h3 id="output-modal-title" className="text-sm font-semibold text-bone">
                Output: {activeOutput.label} ({activeOutput.phase})
              </h3>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => {
                    const text = activeOutput.cell.output;
                    if (!text) return;
                    void handleCopyOutput(activeOutput.label, activeOutput.phase, text);
                  }}
                  disabled={!activeOutput.cell.output}
                  data-testid="copy-output-button"
                  data-copy-status={copyStatus}
                  aria-label={`${copyOutputLabel} — ${activeOutput.label} (${activeOutput.phase})`}
                  className={`crypt-btn-ghost crypt-btn-sm rounded-xl disabled:opacity-50 disabled:cursor-not-allowed ${
                    copyStatus === "copied" ? "crypt-stamp is-pressing" : ""
                  }`}
                >
                  {copyOutputLabel}
                </button>
                <button
                  ref={closeButtonRef}
                  type="button"
                  onClick={requestClose}
                  className="crypt-btn-ghost crypt-btn-sm rounded-xl"
                  data-testid="close-output-modal"
                >
                  Close
                </button>
              </div>
            </div>
            <span role="status" aria-live="polite" className="sr-only">
              {statusMessage}
            </span>

            <div className="text-xs space-y-1.5 text-ash">
              {activeOutput.cell.command && (
                <div>
                  <span className="text-dust">Command: </span>
                  <span className="text-[var(--state-risen-fg)] font-mono">{activeOutput.cell.command}</span>
                </div>
              )}
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <span>
                  <span className="text-dust">Status: </span>
                  <span className="text-bone">{activeOutput.cell.status}</span>
                </span>
                <span>
                  <span className="text-dust">Exit code: </span>
                  <span className="text-bone">{formatExitCode(activeOutput.cell.exitCode)}</span>
                </span>
                <span>
                  <span className="text-dust">Duration: </span>
                  <span className="text-bone">{formatDuration(activeOutput.cell.duration)}</span>
                </span>
              </div>
            </div>

            <div className="crypt-well rounded-xl p-4 max-h-96 overflow-y-auto">
              <pre
                className="text-xs text-parchment font-mono whitespace-pre-wrap break-all"
                data-testid="output-content"
              >
                {activeOutput.cell.output || "No output recorded."}
              </pre>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export const BeforeAfterTable = ReliquaryBeforeAfterTable;
