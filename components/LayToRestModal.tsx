"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { isReducedMotionPreferred } from "@/components/ReplayPlayer";
import { StateGlyph } from "./ui/StateGlyph";
import { glossary } from "@/lib/copy/glossary";

export const LAY_TO_REST_CLOSE_MS = 240;

export interface LayToRestModalProps {
  /** Skeleton being laid to rest, shown in the heading for context. */
  skeletonId: string;
  /** Role of the Skeleton (e.g. "bonesetter"); optional, for the subtitle. */
  role?: string;
  /** Keep the Skeleton's commits and abandon the task. */
  onKeep: () => void;
  /** Discard the Skeleton's work entirely. */
  onDiscard: () => void;
  /** Close the modal without laying the Skeleton to rest. */
  onCancel: () => void;
}

/** Selector matching every control that can receive keyboard focus inside a dialog. */
export const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "summary",
  "[tabindex]:not([tabindex='-1'])",
].join(",");

/** Returns the focusable controls inside a container, in DOM order. */
export function getFocusableElements(container: HTMLElement | null): HTMLElement[] {
  if (!container) return [];
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (el) => !el.hasAttribute("disabled") && el.getAttribute("aria-hidden") !== "true"
  );
}

/** Moves focus to the first focusable control in the container, if any. */
export function focusFirstElement(container: HTMLElement | null): void {
  const first = getFocusableElements(container)[0];
  if (first) first.focus();
}

/** Returns true when a backdrop click landed directly on the modal scrim. */
export function layToRestBackdropCloses(
  target: EventTarget | null,
  currentTarget: EventTarget | null
): boolean {
  return target === currentTarget;
}

/**
 * Confirmation dialog for laying a Skeleton to rest. The user must choose what
 * happens to the Skeleton's work (keep its commits or discard it) or cancel.
 * The choices map straight to the two recorded lay-to-rest outcomes.
 */
export function LayToRestModal({
  skeletonId,
  role,
  onKeep,
  onDiscard,
  onCancel,
}: LayToRestModalProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const restoreFocusRef = useRef<HTMLElement | null>(null);
  const cancelRef = useRef(onCancel);
  cancelRef.current = onCancel;
  const [closing, setClosing] = useState(false);
  const closingRef = useRef(false);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  // The outcome (Keep/Discard/Cancel) chosen for the in-flight close animation.
  // Held so an unmount before the animation finishes cannot silently drop it.
  const pendingActionRef = useRef<(() => void) | null>(null);

  const requestClose = useCallback((afterClose?: () => void) => {
    if (closingRef.current) return;
    // Keep/Discard pass their own outcome; Cancel, Escape, and backdrop fall
    // back to onCancel. Resolving the callback here keeps the exit animation
    // identical no matter which control started it.
    const finalize = afterClose ?? cancelRef.current;
    if (isReducedMotionPreferred()) {
      finalize();
      return;
    }
    closingRef.current = true;
    pendingActionRef.current = finalize;
    setClosing(true);
    closeTimerRef.current = setTimeout(() => {
      closeTimerRef.current = null;
      if (mountedRef.current) {
        pendingActionRef.current = null;
        finalize();
      }
    }, LAY_TO_REST_CLOSE_MS);
  }, []);

  // Move focus into the dialog on open and return it to the previous element on close.
  useEffect(() => {
    mountedRef.current = true;
    restoreFocusRef.current =
      typeof document !== "undefined" && document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    focusFirstElement(dialogRef.current);
    return () => {
      mountedRef.current = false;
      if (closeTimerRef.current !== null) {
        clearTimeout(closeTimerRef.current);
        closeTimerRef.current = null;
      }
      // Flush any outcome still waiting on the exit animation: a navigation or
      // unmount must never swallow a Keep/Discard the operator already chose.
      const pending = pendingActionRef.current;
      pendingActionRef.current = null;
      if (pending) pending();
      const previous = restoreFocusRef.current;
      if (previous && typeof previous.focus === "function") previous.focus();
    };
  }, []);

  // Fallback Escape handler on window if focus moves outside the dialog panel.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const handleWindowKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        requestClose();
      }
    };
    window.addEventListener("keydown", handleWindowKeyDown);
    return () => window.removeEventListener("keydown", handleWindowKeyDown);
  }, [requestClose]);

  const handleKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        requestClose();
        return;
      }
      if (event.key !== "Tab") return;
      const focusable = getFocusableElements(dialogRef.current);
      if (focusable.length === 0) {
        event.preventDefault();
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement as HTMLElement | null;
      if (!active || !focusable.includes(active)) {
        event.preventDefault();
        first.focus();
        return;
      }
      if (event.shiftKey && active === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      }
    },
    [requestClose]
  );

  return (
    <div
      data-testid="lay-to-rest-scrim"
      className={`crypt-modal-scrim${
        closing ? " is-closing" : ""
      } fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-xs`}
      onMouseDown={(event) => {
        if (layToRestBackdropCloses(event.target, event.currentTarget)) {
          requestClose();
        }
      }}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        onKeyDown={handleKeyDown}
        data-testid="lay-to-rest-modal"
        data-ui-element="lay-to-rest-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="lay-to-rest-title"
        className={`crypt-modal-panel${
          closing ? " is-closing" : ""
        } crypt-panel-engraved rounded-2xl border-[var(--crimson-seal-border)] bg-[var(--bg-slab)] p-5 sm:p-6 space-y-4 w-full max-w-md shadow-[var(--shadow-slab),var(--glow-crimson)]`}
      >
        <div className="space-y-1.5">
          <div className="flex items-center gap-2">
            <StateGlyph family="fail" variant="coffin" className="w-4 h-4" />
            <h3
              id="lay-to-rest-title"
              title={glossary.Lay_to_rest}
              className="text-sm font-bold text-[var(--state-fail-fg)] uppercase tracking-wider"
            >
              Lay this Skeleton to rest?
            </h3>
          </div>
          <p className="text-xs text-[var(--fg-parchment)] leading-relaxed">
            {role ? `${role} ` : "Skeleton "}
            {skeletonId} will stop and its task will become abandoned. Choose what
            to do with its work.
          </p>
        </div>
        <div className="flex flex-wrap gap-2.5">
          <button
            type="button"
            data-testid="lay-to-rest-keep"
            onClick={() => requestClose(onKeep)}
            disabled={closing}
            className="crypt-btn-ghost crypt-btn-sm"
          >
            Keep its commits
          </button>
          <button
            type="button"
            data-testid="lay-to-rest-discard"
            onClick={() => requestClose(onDiscard)}
            disabled={closing}
            className="crypt-btn-danger crypt-btn-sm"
          >
            Discard its work
          </button>
          <button
            type="button"
            data-testid="lay-to-rest-cancel"
            onClick={() => requestClose()}
            disabled={closing}
            className="crypt-btn-ghost crypt-btn-sm"
          >
            Cancel
          </button>
        </div>
      </div>
    </div>
  );
}

export default LayToRestModal;