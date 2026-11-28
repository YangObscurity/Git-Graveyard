"use client";

import React, { useCallback, useEffect, useRef } from "react";
import { StateGlyph } from "./ui/StateGlyph";
import { glossary } from "@/lib/copy/glossary";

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

  // Move focus into the dialog on open and return it to the previous element on close.
  useEffect(() => {
    restoreFocusRef.current =
      typeof document !== "undefined" && document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    focusFirstElement(dialogRef.current);
    return () => {
      const previous = restoreFocusRef.current;
      if (previous && typeof previous.focus === "function") previous.focus();
    };
  }, []);

  const handleKeyDown = useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.stopPropagation();
      cancelRef.current();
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
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }, []);

  return (
    <div
      ref={dialogRef}
      onKeyDown={handleKeyDown}
      data-testid="lay-to-rest-modal"
      data-ui-element="lay-to-rest-modal"
      role="dialog"
      aria-modal="true"
      aria-labelledby="lay-to-rest-title"
      className="crypt-panel rounded-2xl border-[var(--crimson-seal-border)] bg-[var(--crimson-seal-dim)] p-5 space-y-4"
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
          onClick={onKeep}
          className="crypt-btn-ghost crypt-btn-sm"
        >
          Keep its commits
        </button>
        <button
          type="button"
          data-testid="lay-to-rest-discard"
          onClick={onDiscard}
          className="crypt-btn-danger crypt-btn-sm"
        >
          Discard its work
        </button>
        <button
          type="button"
          data-testid="lay-to-rest-cancel"
          onClick={onCancel}
          className="crypt-btn-ghost crypt-btn-sm"
        >
          Cancel
        </button>
      </div>
    </div>
  );
}

export default LayToRestModal;