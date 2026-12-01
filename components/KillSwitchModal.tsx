"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";

import { StateGlyph } from "@/components/ui/StateGlyph";
import { killSwitchConfirmationPhrase } from "@/lib/admin/kill-switch";

// Re-exported so existing callers keep importing the phrase builder from the modal module.
export { killSwitchConfirmationPhrase };

/** Selector matching every control that can receive keyboard focus inside a dialog. */
export const KILL_SWITCH_FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "summary",
  "[tabindex]:not([tabindex='-1'])",
].join(",");

/** Duration of the modal exit animation in `styles/motion.css` (ms). */
export const KILL_SWITCH_CLOSE_MS = 240;

function prefersKillSwitchReducedMotion(): boolean {
  if (typeof document !== "undefined") {
    if (document.documentElement?.getAttribute("data-ui-reduced-motion") === "true") {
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

/** Discrete live-region message so per-keystroke character progress does not flood screen readers. */
export function killSwitchPhraseLiveAnnouncement(
  status: KillSwitchPhraseProgress["status"],
  selectedTitle: string
): string {
  switch (status) {
    case "armed":
      return `Confirmation phrase matched. Execute ${selectedTitle} is enabled.`;
    case "mismatch":
      return "Confirmation phrase mismatch.";
    default:
      return "";
  }
}

/** True when a backdrop click (target === currentTarget) should close the modal. */
export function killSwitchBackdropCloses(
  target: EventTarget | null,
  currentTarget: EventTarget | null
): boolean {
  return Boolean(target) && target === currentTarget;
}

export interface KillSwitchPhraseProgress {
  matchedChars: number;
  totalChars: number;
  status: "empty" | "matching" | "mismatch" | "armed";
  message: string;
}

/** Computes live confirmation-phrase match progress when counts are loaded. */
export function computeKillSwitchPhraseProgress(
  typed: string,
  phrase: string
): KillSwitchPhraseProgress {
  const totalChars = phrase.length;
  if (totalChars > 0 && typed.trim() === phrase) {
    return {
      matchedChars: totalChars,
      totalChars,
      status: "armed",
      message: `Phrase matched (${totalChars}/${totalChars}) — ready to execute.`,
    };
  }
  if (typed.length === 0) {
    return {
      matchedChars: 0,
      totalChars,
      status: "empty",
      message: `0/${totalChars} characters matched.`,
    };
  }
  let matchedChars = 0;
  while (
    matchedChars < typed.length &&
    matchedChars < totalChars &&
    typed[matchedChars] === phrase[matchedChars]
  ) {
    matchedChars += 1;
  }
  if (matchedChars === typed.length) {
    return {
      matchedChars,
      totalChars,
      status: "matching",
      message: `${matchedChars}/${totalChars} characters matched.`,
    };
  }
  return {
    matchedChars,
    totalChars,
    status: "mismatch",
    message: `Mismatch at character ${matchedChars + 1} (${matchedChars}/${totalChars} matched).`,
  };
}

/** Returns the focusable controls inside a container, in DOM order. */
export function getKillSwitchFocusableElements(
  container: HTMLElement | null
): HTMLElement[] {
  if (!container) return [];
  return Array.from(
    container.querySelectorAll<HTMLElement>(KILL_SWITCH_FOCUSABLE_SELECTOR)
  ).filter(
    (el) => !el.hasAttribute("disabled") && el.getAttribute("aria-hidden") !== "true"
  );
}

/** The three kill-switch levels, named exactly as the Admin API expects them. */
export type KillSwitchModalLevel = "pause_new_runs" | "stop_gracefully" | "hard_kill";

export const KILL_SWITCH_LEVELS: readonly KillSwitchModalLevel[] = [
  "pause_new_runs",
  "stop_gracefully",
  "hard_kill",
];

export interface KillSwitchLevelCopy {
  title: string;
  detail: string;
}

export const KILL_SWITCH_LEVEL_COPY: Record<KillSwitchModalLevel, KillSwitchLevelCopy> = {
  pause_new_runs: {
    title: "Pause new runs",
    detail: "New runs are not admitted. Queued runs stay queued and keep their place.",
  },
  stop_gracefully: {
    title: "Stop gracefully",
    detail:
      "Running Skeletons end at their next tool boundary. Their worktrees are kept.",
  },
  hard_kill: {
    title: "Hard kill",
    detail: "Active and queued runs are terminated immediately with outcome killed.",
  },
};

function safeCount(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return 0;
  return Math.floor(value);
}

/** Plain-English summary of exactly how many runs a level affects. */
export function killSwitchAffectedSummary(
  level: KillSwitchModalLevel,
  activeRunCount: number | undefined,
  queuedRunCount: number | undefined
): string {
  const active = safeCount(activeRunCount);
  const queued = safeCount(queuedRunCount);
  switch (level) {
    case "pause_new_runs":
      return `Affects ${queued} queued run${queued === 1 ? "" : "s"}; no running run is stopped.`;
    case "stop_gracefully":
      return `Affects ${active} running run${active === 1 ? "" : "s"}; ${queued} queued run${
        queued === 1 ? "" : "s"
      } stay queued.`;
    case "hard_kill":
      return `Affects ${active} active and ${queued} queued run${queued === 1 ? "" : "s"}.`;
    default:
      return "Affects no runs.";
  }
}

export interface KillSwitchModalProps {
  open?: boolean;
  activeRunCount?: number;
  queuedRunCount?: number;
  onClose?: () => void;
  /**
   * Executes the kill switch. Resolve with `false` (or throw) to signal a
   * failure that must keep the modal open; resolve with any other value (or
   * nothing) to signal success and let the modal play its exit animation.
   */
  onConfirm?: (
    level: KillSwitchModalLevel,
    phrase: string
  ) => void | boolean | Promise<void | boolean>;
  error?: string | null;
}

export function KillSwitchModal({
  open = true,
  activeRunCount,
  queuedRunCount,
  onClose,
  onConfirm,
  error,
}: KillSwitchModalProps) {
  const [selected, setSelected] = useState<KillSwitchModalLevel>("pause_new_runs");
  const [typed, setTyped] = useState<string>("");
  const [closing, setClosing] = useState<boolean>(false);
  const [confirming, setConfirming] = useState<boolean>(false);
  const [confirmingLevel, setConfirmingLevel] = useState<KillSwitchModalLevel | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const restoreFocusRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef(false);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const closingRef = useRef(false);
  const mountedRef = useRef(true);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  // Bumped every time `open` transitions. An in-flight confirm captures the
  // generation it started in, so a result that lands after the dialog was
  // closed/reopened can be discarded instead of closing a newer dialog.
  const openGenerationRef = useRef(0);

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

  // Reset the selected level and typed phrase every time the modal opens so a
  // previously armed confirmation never survives a close and reopen.
  useEffect(() => {
    if (open && !wasOpenRef.current) {
      openGenerationRef.current += 1;
      if (closeTimerRef.current) {
        clearTimeout(closeTimerRef.current);
        closeTimerRef.current = null;
      }
      closingRef.current = false;
      setClosing(false);
      setConfirming(false);
      setConfirmingLevel(null);
      setSelected("pause_new_runs");
      setTyped("");
    } else if (!open && wasOpenRef.current) {
      openGenerationRef.current += 1;
      if (closeTimerRef.current) {
        clearTimeout(closeTimerRef.current);
        closeTimerRef.current = null;
      }
      closingRef.current = false;
      setClosing(false);
      setConfirming(false);
      setConfirmingLevel(null);
    }
    wasOpenRef.current = open;
  }, [open]);

  const requestClose = useCallback(() => {
    if (!onCloseRef.current) return;
    if (closingRef.current || closeTimerRef.current) return;
    if (prefersKillSwitchReducedMotion()) {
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
    }, KILL_SWITCH_CLOSE_MS);
  }, []);

  // W3C dialog pattern: move focus into the dialog on open, trap Tab/Shift+Tab,
  // and return focus to the previously focused element when it closes.
  useEffect(() => {
    if (!open) return;
    restoreFocusRef.current =
      typeof document !== "undefined" && document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    const first = getKillSwitchFocusableElements(dialogRef.current)[0];
    if (first) first.focus();
    return () => {
      const previous = restoreFocusRef.current;
      if (previous && typeof previous.focus === "function") previous.focus();
    };
  }, [open]);

  const handleKeyDown = useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.stopPropagation();
      requestClose();
      return;
    }
    if (event.key !== "Tab") return;
    const focusable = getKillSwitchFocusableElements(dialogRef.current);
    if (focusable.length === 0) {
      event.preventDefault();
      return;
    }
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    const active = document.activeElement as HTMLElement | null;
    const insideFocus = active ? focusable.includes(active) : false;
    if (!insideFocus) {
      event.preventDefault();
      (event.shiftKey ? last : first).focus();
      return;
    }
    if (event.shiftKey && active === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && active === last) {
      event.preventDefault();
      first.focus();
    }
  }, [requestClose]);

  if (!open) {
    return null;
  }

  // The affected counts are only known once the dashboard has loaded fresh previews. Until
  // then there is no phrase to type and Execute stays disabled, so a stale count can never be
  // armed.
  const countsLoaded = activeRunCount !== undefined && queuedRunCount !== undefined;
  const phrase = countsLoaded
    ? killSwitchConfirmationPhrase(selected, activeRunCount, queuedRunCount)
    : "";
  const armed = countsLoaded && typed.trim() === phrase;
  const canExecute = armed && !confirming && !closing;
  const phraseProgress = countsLoaded
    ? computeKillSwitchPhraseProgress(typed, phrase)
    : null;
  const liveAnnouncement = confirming
    ? `Executing ${KILL_SWITCH_LEVEL_COPY[confirmingLevel ?? selected].title}...`
    : closing
    ? ""
    : phraseProgress
    ? killSwitchPhraseLiveAnnouncement(
        phraseProgress.status,
        KILL_SWITCH_LEVEL_COPY[selected].title
      )
    : "";

  const handleConfirm = async () => {
    if (!canExecute || closingRef.current) return;
    if (!onConfirm) return;
    const submittedLevel = selected;
    setConfirmingLevel(submittedLevel);
    setConfirming(true);
    const generation = openGenerationRef.current;
    // `onConfirm` may resolve to void (legacy callers), a boolean, or throw.
    // Only a literal `false` or a thrown error means failure; everything else
    // is a clean execution that should play the exit animation and close.
    let succeeded = false;
    try {
      const result = await Promise.resolve(onConfirm(submittedLevel, phrase));
      succeeded = result !== false;
    } catch {
      succeeded = false;
    }
    if (!mountedRef.current || generation !== openGenerationRef.current) {
      // The modal was unmounted, closed, or reopened while the request was in
      // flight, so discard this stale completion completely.
      return;
    }
    setConfirming(false);
    setConfirmingLevel(null);
    if (succeeded) {
      // Disarm the confirmation before closing so a parent that retains `open`
      // cannot let a repeat submit re-fire without re-reading the phrase.
      setSelected("pause_new_runs");
      setTyped("");
      requestClose();
    }
  };

  return (
    <div
      ref={dialogRef}
      onKeyDown={handleKeyDown}
      onMouseDown={(event) => {
        if (killSwitchBackdropCloses(event.target, event.currentTarget)) {
          requestClose();
        }
      }}
      data-testid="kill-switch-modal"
      data-ui-element="kill-switch-modal"
      data-ui-state="open"
      role="dialog"
      aria-modal="true"
      aria-labelledby="kill-switch-title"
      className={`crypt-modal-scrim modal-scrim${closing ? " is-closing" : ""} fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-sm p-4 font-mono`}
    >
      <div
        className={`crypt-modal-panel${closing ? " is-closing" : ""} crypt-panel-engraved rounded-2xl border-[var(--crimson-seal-border)] w-full max-w-2xl p-6 space-y-5 max-h-[90vh] overflow-auto`}
      >
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-start gap-3">
            <div className="crypt-well rounded-xl p-2.5 border-[var(--crimson-seal-border)] shrink-0">
              <StateGlyph family="fail" variant="seal-broken" className="w-5 h-5" />
            </div>
            <div>
              <h2 id="kill-switch-title" className="text-lg font-bold text-bone">Kill switch</h2>
              <p className="text-xs text-ash mt-1">
                Every level halts new admission. Each level states how many active and
                queued runs it affects before it acts.
              </p>
            </div>
          </div>
          {onClose ? (
            <button
              type="button"
              data-testid="kill-switch-close"
              onClick={requestClose}
              className="crypt-btn-ghost crypt-btn-sm rounded-xl shrink-0"
            >
              Close
            </button>
          ) : null}
        </div>

        <div className="space-y-3">
          {KILL_SWITCH_LEVELS.map((level) => {
            const copy = KILL_SWITCH_LEVEL_COPY[level];
            const levelPhrase = countsLoaded
              ? killSwitchConfirmationPhrase(level, activeRunCount, queuedRunCount)
              : "";
            const isSelected = selected === level;
            return (
              <div
                key={level}
                data-testid={`kill-switch-level-${level}`}
                data-ui-state={isSelected ? "selected" : "idle"}
                className={`crypt-well rounded-xl p-4 space-y-2 border transition-colors duration-150 motion-reduce:transition-none ${
                  isSelected ? "border-[var(--crimson-seal-border)] bg-rose-950/20" : "border-[var(--border-hairline)]"
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-sm font-semibold text-bone">{copy.title}</span>
                  <button
                    type="button"
                    data-testid={`kill-switch-select-${level}`}
                    aria-pressed={isSelected}
                    aria-label={`Select ${copy.title}`}
                    onClick={() => {
                      setSelected(level);
                      setTyped("");
                    }}
                    className="crypt-btn-ghost crypt-btn-sm rounded-xl"
                  >
                    Select
                  </button>
                </div>
                <p className="text-xs text-ash">{copy.detail}</p>
                <p
                  data-testid={`kill-switch-affected-${level}`}
                  className="text-xs text-parchment"
                >
                  {countsLoaded
                    ? killSwitchAffectedSummary(level, activeRunCount, queuedRunCount)
                    : "Loading affected run count…"}
                </p>
                <p className="text-xs text-dust">
                  {countsLoaded ? (
                    <>
                      Type <span className="text-[var(--state-wait-fg)]">{levelPhrase}</span> to confirm.
                    </>
                  ) : (
                    "Waiting for the current affected run count."
                  )}
                </p>
              </div>
            );
          })}
        </div>

        <form
          onSubmit={(event) => {
            event.preventDefault();
            void handleConfirm();
          }}
          className="space-y-3 border-t border-[var(--border-hairline)] pt-4"
        >
          <label htmlFor="kill-switch-confirmation" className="text-xs text-ash block font-semibold">
            Confirmation phrase for {KILL_SWITCH_LEVEL_COPY[selected].title}
          </label>
          <input
            id="kill-switch-confirmation"
            data-testid="kill-switch-confirmation-input"
            type="text"
            value={typed}
            onChange={(event) => setTyped(event.target.value)}
            aria-invalid={phraseProgress?.status === "mismatch" || Boolean(error) || undefined}
            aria-describedby={countsLoaded ? "kill-switch-phrase-status" : undefined}
            placeholder={phrase}
            className="crypt-input rounded-xl text-xs"
          />
          {countsLoaded && phraseProgress ? (
            <>
              <p
                id="kill-switch-phrase-status"
                data-testid="kill-switch-phrase-status"
                data-match-status={phraseProgress.status}
                className={`text-xs ${
                  phraseProgress.status === "armed"
                    ? "text-[var(--state-risen-fg)]"
                    : phraseProgress.status === "mismatch"
                    ? "text-[var(--state-fail-fg)]"
                    : "text-ash"
                }`}
              >
                {phraseProgress.message}
              </p>
              <span
                data-testid="kill-switch-phrase-live"
                role="status"
                aria-live="polite"
                className="sr-only"
              >
                {liveAnnouncement}
              </span>
            </>
          ) : null}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span data-testid="kill-switch-required-phrase" className="text-xs text-dust">
              {countsLoaded ? (
                <>
                  Required phrase: <span className="text-[var(--state-wait-fg)]">{phrase}</span>
                </>
              ) : (
                "Required phrase: waiting for the current affected run count."
              )}
            </span>
            <button
              type="submit"
              data-testid="kill-switch-confirm"
              disabled={!canExecute}
              aria-busy={confirming}
              className="crypt-btn-danger crypt-btn-sm rounded-xl disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {confirming
                ? "Executing..."
                : `Execute ${KILL_SWITCH_LEVEL_COPY[selected].title}`}
            </button>
          </div>
          {error ? (
            <p
              role="alert"
              data-testid="kill-switch-error"
              className="text-xs text-[var(--state-fail-fg)]"
            >
              {error}
            </p>
          ) : null}
        </form>
      </div>
    </div>
  );
}

export default KillSwitchModal;