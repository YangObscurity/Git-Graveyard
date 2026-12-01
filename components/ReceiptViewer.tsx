"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type {
  SignalChip as SignalChipType,
  Receipt,
} from "@/lib/grimoire/autopsy";
import type { RuleId } from "@/lib/grimoire/types";
import type { SignalChipData } from "./SignalChip";
import { StatusPill } from "./ui/StatusPill";

/** Selector covering the standard focusable controls inside the receipt dialog. */
export const RECEIPT_VIEWER_FOCUSABLE_SELECTOR =
  'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])';

/** How long the "Copied" confirmation stays before resetting (ms). */
export const RECEIPT_COPY_RESET_MS = 2000;

/** Duration of the modal exit animation in `styles/motion.css` (ms). */
export const RECEIPT_VIEWER_CLOSE_MS = 240;

/** True when reduced motion is active from the OS or the app toggle. SSR-safe. */
function prefersReceiptReducedMotion(): boolean {
  if (typeof document !== "undefined") {
    if (
      document.documentElement?.getAttribute("data-ui-reduced-motion") === "true"
    ) {
      return true;
    }
  }
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    try {
      return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * Returns the focusable elements inside a receipt dialog container, in DOM
 * order. Returns an empty list when there is no container (SSR / tests).
 */
export function getReceiptViewerFocusableElements(
  container: HTMLElement | null
): HTMLElement[] {
  if (!container) return [];
  return Array.from(
    container.querySelectorAll<HTMLElement>(RECEIPT_VIEWER_FOCUSABLE_SELECTOR)
  );
}

/** True when a backdrop click (target === currentTarget) should close the modal. */
export function receiptViewerBackdropCloses(
  target: EventTarget | null,
  currentTarget: EventTarget | null
): boolean {
  return Boolean(target) && target === currentTarget;
}

/** True when a keyboard event key should close the receipt dialog. */
export function receiptViewerClosesOnEscape(key: string): boolean {
  return key === "Escape";
}

/**
 * Returns the index of the element that should receive focus next when Tab is
 * pressed inside the dialog, cycling through `total` focusable controls and
 * wrapping at both ends. Returns -1 when there is nothing to focus.
 */
export function receiptViewerNextFocusIndex(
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
export async function copyReceiptValue(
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

export interface ReceiptViewerProps {
  chip?: SignalChipType | SignalChipData | null;
  receipt?: Receipt | null;
  sha?: string;
  onClose?: () => void;
}

export function ReceiptViewer({
  chip,
  receipt,
  sha,
  onClose,
}: ReceiptViewerProps) {
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const previousActiveRef = useRef<HTMLElement | null>(null);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const closingRef = useRef<boolean>(false);
  const mountedRef = useRef<boolean>(true);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const [closing, setClosing] = useState<boolean>(false);
  const [copyStatus, setCopyStatus] = useState<"idle" | "copied" | "failed">(
    "idle"
  );

  // Clear any in-flight exit timer when the viewer unmounts so a pending
  // close can never fire against a torn-down tree.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (closeTimerRef.current) {
        clearTimeout(closeTimerRef.current);
        closeTimerRef.current = null;
      }
      closingRef.current = false;
    };
  }, []);

  // Every close path routes through here: play the `.is-closing` exit animation
  // on both the scrim and the panel, then invoke `onClose` after the exit
  // animation — or immediately when reduced motion is preferred. The
  // `closingRef` / timer guard prevents a double-close mid-animation.
  const requestClose = useCallback(() => {
    if (!onCloseRef.current) return;
    if (closingRef.current || closeTimerRef.current) return;
    if (prefersReceiptReducedMotion()) {
      onCloseRef.current();
      return;
    }
    closingRef.current = true;
    setClosing(true);
    closeTimerRef.current = setTimeout(() => {
      closeTimerRef.current = null;
      closingRef.current = false;
      if (mountedRef.current) setClosing(false);
      onCloseRef.current?.();
    }, RECEIPT_VIEWER_CLOSE_MS);
  }, []);

  // Copy confirmation auto-resets after 2s; the timer is cleared on unmount.
  useEffect(() => {
    if (copyStatus === "idle") return;
    const timer = setTimeout(() => setCopyStatus("idle"), RECEIPT_COPY_RESET_MS);
    return () => clearTimeout(timer);
  }, [copyStatus]);

  // Focus management: focus the close button on mount and restore the previously
  // focused element on close/unmount.
  useEffect(() => {
    if (!chip && !receipt) return;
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
  }, [chip, receipt]);

  // Escape closes the dialog; Tab is trapped inside the panel so focus never
  // escapes into the background content behind the aria-modal dialog.
  useEffect(() => {
    if (!chip && !receipt) return;
    if (typeof window === "undefined") return;
    function onKeyDown(event: KeyboardEvent) {
      if (receiptViewerClosesOnEscape(event.key)) {
        if (onClose) {
          event.stopPropagation();
          requestClose();
        }
        return;
      }
      if (event.key === "Tab") {
        const panel = panelRef.current;
        if (!panel) return;
        const focusable = getReceiptViewerFocusableElements(panel);
        if (focusable.length === 0) return;
        const currentIndex = focusable.indexOf(
          document.activeElement as HTMLElement
        );
        const nextIndex = receiptViewerNextFocusIndex(
          currentIndex,
          focusable.length,
          event.shiftKey
        );
        event.preventDefault();
        focusable[nextIndex]?.focus?.();
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose, requestClose, chip, receipt]);

  if (!chip && !receipt) {
    return null;
  }

  const activeRuleId: RuleId | string =
    chip?.ruleId ?? receipt?.ruleId ?? "M1";
  const activeFile = chip?.file ?? receipt?.file ?? "";
  const activeLine = chip?.line ?? receipt?.line ?? 0;
  const activeTarget =
    chip?.target ?? receipt?.target ?? `${activeFile}:${activeLine}`;
  const activeSha = sha || "(default branch head)";
  const snippet = chip?.snippet ?? receipt?.snippet ?? "";
  const uiState = snippet ? "ready" : "empty";
  // When there is no snippet the copy control falls back to copying the location
  // (`file:line`), so the visible label and aria-label must say "Copy location".
  const copyKind: "snippet" | "location" = snippet ? "snippet" : "location";
  const copyValue = snippet || activeTarget;
  const copyLabel =
    copyStatus === "copied"
      ? "Copied"
      : copyStatus === "failed"
      ? "Copy failed"
      : copyKind === "snippet"
      ? "Copy snippet"
      : "Copy location";

  async function handleCopy() {
    setCopyStatus(await copyReceiptValue(copyValue));
  }

  const overlay = (
    <div
      data-testid="receipt-viewer-overlay"
      className={`crypt-modal-scrim${
        closing ? " is-closing" : ""
      } fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-xs`}
      onMouseDown={(event) => {
        if (receiptViewerBackdropCloses(event.target, event.currentTarget)) {
          requestClose();
        }
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="receipt-viewer-title"
        data-testid="receipt-viewer"
        data-ui-element="receipt-viewer"
        data-ui-state={uiState}
        className={`crypt-modal-panel${
          closing ? " is-closing" : ""
        } crypt-panel-engraved w-full max-w-2xl p-6 space-y-4 font-mono text-[var(--fg-parchment)] shadow-2xl`}
      >
        <div className="flex items-center justify-between gap-3 pb-3 border-b border-[var(--border-hairline)]">
          <div className="flex items-center gap-2.5 min-w-0">
            <StatusPill tone="emerald" label={String(activeRuleId)} />
            <h3
              id="receipt-viewer-title"
              className="text-sm font-semibold text-[var(--fg-bone)] truncate"
            >
              Receipt: {activeTarget}
            </h3>
          </div>
          {onClose && (
            <button
              ref={closeButtonRef}
              type="button"
              onClick={requestClose}
              data-testid="receipt-viewer-close"
              className="crypt-btn-ghost crypt-btn-sm text-xs shrink-0"
            >
              Close
            </button>
          )}
        </div>

        {/* Location and Sha details */}
        <div className="crypt-well grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs p-3.5 text-[var(--fg-ash)]">
          <div>
            <span className="text-[var(--fg-ash)] block text-xs font-semibold mb-0.5">
              File &amp; Line:
            </span>
            <span className="text-[var(--fg-bone)] font-semibold break-all">
              {activeTarget}
            </span>
          </div>
          <div>
            <span className="text-[var(--fg-ash)] block text-xs font-semibold mb-0.5">
              Analysed Commit SHA:
            </span>
            <span className="text-[var(--fg-bone)] font-semibold break-all">
              {activeSha}
            </span>
          </div>
        </div>

        {/* Source snippet line at the recorded file:line */}
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--fg-ash)]">
            <span>Source line at recorded position ({activeTarget}):</span>
            <button
              type="button"
              onClick={handleCopy}
              data-testid="receipt-viewer-copy"
              data-copy-status={copyStatus}
              className={`crypt-btn-ghost crypt-btn-sm text-xs transition-transform motion-reduce:transition-none ${
                copyStatus === "copied" ? "crypt-stamp is-pressing" : ""
              }`}
              aria-label={`${copyLabel} — ${copyValue}`}
            >
              {copyLabel}
            </button>
          </div>
          <span role="status" aria-live="polite" className="sr-only">
            {copyStatus === "copied"
              ? `Copied ${copyValue}`
              : copyStatus === "failed"
              ? `Could not copy ${copyValue} to the clipboard. The browser did not allow clipboard access.`
              : ""}
          </span>
          <div
            data-testid="receipt-source-container"
            className="crypt-well p-3 overflow-x-auto"
          >
            {snippet ? (
              <div className="crypt-receipt text-xs leading-relaxed">
                <span className="crypt-receipt__no tabular-nums">
                  {activeLine}
                </span>
                <pre
                  data-testid="receipt-source-line"
                  className="crypt-receipt__line crypt-receipt__line--hit font-mono m-0"
                >
                  {snippet}
                </pre>
              </div>
            ) : (
              <p
                data-testid="receipt-no-snippet"
                className="text-[var(--fg-ash)] text-xs"
              >
                Source line snippet not available in repository snapshot.
              </p>
            )}
          </div>
        </div>

        <div className="flex justify-end pt-2">
          {onClose && (
            <button
              type="button"
              onClick={requestClose}
              className="crypt-btn-ghost crypt-btn-sm text-xs"
            >
              Dismiss
            </button>
          )}
        </div>
      </div>
    </div>
  );

  // The overlay is `position: fixed; inset: 0`, so render it against <body> to
  // escape any animated ancestor's containing block (e.g. a `.crypt-enter`
  // panel). During SSR (`document` undefined) fall back to inline rendering so
  // `renderToStaticMarkup` keeps emitting the full dialog markup.
  if (typeof document !== "undefined" && document.body) {
    return createPortal(overlay, document.body);
  }
  return overlay;
}
