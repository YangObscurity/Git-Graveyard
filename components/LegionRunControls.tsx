"use client";

import React, { useEffect, useRef, useState } from "react";
import { StateGlyph } from "./ui/StateGlyph";
import { StatusPill } from "./ui/StatusPill";

export type PendingControlAction = "pause" | "resume" | "stop" | "kill";

export interface LegionRunControlsProps {
  runId: string;
  isPaused: boolean;
  isAdmin?: boolean;
  phase?: string;
  onPause?: () => void | Promise<unknown>;
  onResume?: () => void | Promise<unknown>;
  onStop?: () => void | Promise<unknown>;
  onKill?: () => void | Promise<unknown>;
  disabled?: boolean;
}

/** Human-readable in-flight status label for pending control actions. */
export function pendingControlActionLabel(
  action: PendingControlAction | null
): string | null {
  switch (action) {
    case "pause":
      return "Pausing...";
    case "resume":
      return "Resuming...";
    case "stop":
      return "Stopping...";
    case "kill":
      return "Killing...";
    default:
      return null;
  }
}

/**
 * Resolves the pending control action once a request settles. Only the most
 * recent request may clear the pending indicator: an older Stop that settles
 * after a Kill+Stop sequence keeps the newer Stop's pending state intact, and a
 * forced Kill settling over a pending Stop must not wipe that Stop either.
 */
export function resolvePendingActionAfterSettle(
  settled: { requestId: number; action: PendingControlAction },
  latestRequestId: number,
  currentPending: PendingControlAction | null
): PendingControlAction | null {
  if (settled.requestId !== latestRequestId) return currentPending;
  return currentPending === settled.action ? null : currentPending;
}

export function LegionRunControls({
  runId,
  isPaused,
  isAdmin = false,
  phase,
  onPause,
  onResume,
  onStop,
  onKill,
  disabled = false,
}: LegionRunControlsProps) {
  const [showStopConfirm, setShowStopConfirm] = useState(false);
  const [showKillConfirm, setShowKillConfirm] = useState(false);
  const [pendingAction, setPendingAction] = useState<PendingControlAction | null>(
    null
  );
  const controlsRef = useRef<HTMLDivElement>(null);
  const stopBtnRef = useRef<HTMLButtonElement>(null);
  const killBtnRef = useRef<HTMLButtonElement>(null);
  const stopCancelBtnRef = useRef<HTMLButtonElement>(null);
  const killCancelBtnRef = useRef<HTMLButtonElement>(null);
  const restoreStopFocusRef = useRef(false);
  const restoreKillFocusRef = useRef(false);
  // Per-request sequence id. It lets a settle handler tell whether it is still
  // the latest request, so an older Stop resolving after a Kill+Stop cannot
  // clear the newer Stop's pending state.
  const controlRequestIdRef = useRef(0);

  // True only while focus is still inside the controls (or has not been placed
  // anywhere yet). If the operator moved focus elsewhere we must not yank it
  // back to a trigger button when an async action finally settles.
  function focusRestoreStillCurrent(): boolean {
    const controls = controlsRef.current;
    if (!controls || typeof controls.contains !== "function") return true;
    const active =
      typeof document !== "undefined"
        ? (document.activeElement as HTMLElement | null)
        : null;
    if (!active || active === document.body) return true;
    return controls.contains(active);
  }

  useEffect(() => {
    if (showStopConfirm) {
      const frame = requestAnimationFrame(() => {
        stopCancelBtnRef.current?.focus();
      });
      return () => cancelAnimationFrame(frame);
    }
    if (restoreStopFocusRef.current) {
      // Keep the restore intent armed while a Stop action is still in flight:
      // the Stop button is disabled (`controlsDisabled = isBusy`) until the
      // async onStop resolves, so focusing it mid-flight is not possible.
      if (pendingAction !== null) {
        return;
      }
      restoreStopFocusRef.current = false;
      if (!focusRestoreStillCurrent()) return;
      const frame = requestAnimationFrame(() => {
        const btn = stopBtnRef.current;
        if (btn && !btn.disabled) {
          btn.focus();
        } else {
          // Fall back to the controls container (tabIndex={-1}) so focus never
          // drops to document.body when the Stop button stays disabled.
          controlsRef.current?.focus();
        }
      });
      return () => cancelAnimationFrame(frame);
    }
  }, [showStopConfirm, pendingAction, disabled]);

  useEffect(() => {
    if (showKillConfirm) {
      const frame = requestAnimationFrame(() => {
        killCancelBtnRef.current?.focus();
      });
      return () => cancelAnimationFrame(frame);
    }
    if (restoreKillFocusRef.current) {
      // Mirror the Stop path: hold the Kill restore until any pending action
      // settles so the re-enabled Kill button regains focus afterwards.
      if (pendingAction !== null) {
        return;
      }
      restoreKillFocusRef.current = false;
      if (!focusRestoreStillCurrent()) return;
      const frame = requestAnimationFrame(() => {
        const btn = killBtnRef.current;
        if (btn && !btn.disabled) {
          btn.focus();
        } else {
          controlsRef.current?.focus();
        }
      });
      return () => cancelAnimationFrame(frame);
    }
  }, [showKillConfirm, pendingAction, disabled]);

  const normalizedPhase = (phase || "").toLowerCase();
  const uiState =
    normalizedPhase === "done"
      ? "terminal"
      : isPaused
      ? "paused"
      : normalizedPhase === "queued"
      ? "queued"
      : "running";
  const isBusy = pendingAction !== null;
  const controlsDisabled = disabled || uiState === "terminal" || isBusy;
  // Force-Kill must stay usable while another action (e.g. a hung Stop) is in
  // flight: it is disabled only when it is itself pending or the run is over.
  const killDisabled = disabled || uiState === "terminal" || pendingAction === "kill";
  // Pause/Resume stay focusable while an action is pending so focus is not lost;
  // the handler guard below turns a second click into a no-op instead.
  const pauseResumeDisabled = disabled || uiState === "terminal";
  const pendingLabel = pendingControlActionLabel(pendingAction);

  async function triggerControl(
    action: PendingControlAction,
    handler?: () => void | Promise<unknown>
  ) {
    if (!handler) return;
    // A pending Pause/Resume/Stop never blocks a force-Kill.
    if (isBusy && !(action === "kill" && pendingAction !== "kill")) return;
    const requestId = controlRequestIdRef.current + 1;
    controlRequestIdRef.current = requestId;
    setPendingAction(action);
    try {
      await handler();
    } finally {
      // Only the latest request may clear the pending indicator: an older Stop
      // that settles after a Kill+Stop must not wipe the newer Stop's state.
      setPendingAction((cur) =>
        resolvePendingActionAfterSettle(
          { requestId, action },
          controlRequestIdRef.current,
          cur
        )
      );
    }
  }

  return (
    <div
      ref={controlsRef}
      tabIndex={-1}
      data-ui-element="legion-controls"
      data-ui-state={uiState}
      data-ui-variant={isAdmin ? "admin" : "standard"}
      data-run-id={runId}
      data-pending-action={pendingAction ?? undefined}
      aria-busy={isBusy || undefined}
      className="crypt-panel rounded-2xl p-4 sm:p-5 text-[var(--fg-bone)] transition-[border-color,box-shadow] duration-200"
    >
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3.5">
        <div className="flex items-center gap-3 flex-wrap">
          <div>
            <span className="text-xs uppercase tracking-wider text-[var(--fg-ash)] block">
              Command Controls
            </span>
            <span className="text-sm font-semibold text-[var(--fg-bone)]">
              Run State: {isPaused ? "Paused" : uiState === "terminal" ? "Terminal" : "Active"}
            </span>
          </div>
          <StatusPill
            tone={isBusy ? "amber" : isPaused ? "amber" : uiState === "terminal" ? "neutral" : "emerald"}
            pulse={isBusy || (!isPaused && uiState !== "terminal")}
            label={pendingLabel ?? (isPaused ? "Paused" : uiState === "terminal" ? "Concluded" : "Active")}
            icon={
              <StateGlyph
                family={isBusy || isPaused ? "wait" : uiState === "terminal" ? "idle" : "risen"}
                variant={isBusy || isPaused ? "hourglass" : uiState === "terminal" ? "dash" : "play"}
              />
            }
            uiState={uiState}
          />
          {pendingLabel && (
            <span
              data-testid="legion-controls-pending"
              className="crypt-enter text-xs font-mono text-[var(--state-wait-fg)]"
            >
              {pendingLabel}
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          {/* Pause / Resume */}
          {isPaused ? (
            <button
              type="button"
              onClick={() => triggerControl("resume", onResume)}
              disabled={pauseResumeDisabled}
              aria-disabled={isBusy ? true : undefined}
              className="crypt-btn-primary crypt-btn-sm"
            >
              {pendingAction === "resume" ? "Resuming..." : "Resume"}
            </button>
          ) : (
            <button
              type="button"
              onClick={() => triggerControl("pause", onPause)}
              disabled={pauseResumeDisabled}
              aria-disabled={isBusy ? true : undefined}
              className="crypt-btn-ghost crypt-btn-sm"
            >
              {pendingAction === "pause" ? "Pausing..." : "Pause run"}
            </button>
          )}

          {/* Stop run behind confirmation */}
          {showStopConfirm ? (
            <div
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  restoreStopFocusRef.current = true;
                  setShowStopConfirm(false);
                }
              }}
              className="crypt-enter crypt-well rounded-xl flex items-center gap-2 border-[var(--crimson-seal-border)] px-3 py-1.5"
            >
              <span className="text-xs text-[var(--state-fail-fg)] font-semibold">
                Stop run?
              </span>
              <button
                type="button"
                onClick={() => {
                  restoreStopFocusRef.current = true;
                  setShowStopConfirm(false);
                  void triggerControl("stop", onStop);
                }}
                disabled={controlsDisabled}
                className="crypt-btn-danger crypt-btn-sm"
              >
                {pendingAction === "stop" ? "Stopping..." : "Confirm stop"}
              </button>
              <button
                ref={stopCancelBtnRef}
                type="button"
                onClick={() => {
                  restoreStopFocusRef.current = true;
                  setShowStopConfirm(false);
                }}
                disabled={isBusy}
                className="crypt-btn-ghost crypt-btn-sm"
              >
                Cancel
              </button>
            </div>
          ) : (
            <button
              ref={stopBtnRef}
              type="button"
              onClick={() => {
                setShowKillConfirm(false);
                setShowStopConfirm(true);
              }}
              disabled={controlsDisabled}
              className="crypt-btn-danger crypt-btn-sm"
            >
              {pendingAction === "stop" ? "Stopping..." : "Stop run"}
            </button>
          )}

          {/* Kill shown ONLY to Admin */}
          {isAdmin &&
            (showKillConfirm ? (
              <div
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    e.preventDefault();
                    e.stopPropagation();
                    restoreKillFocusRef.current = true;
                    setShowKillConfirm(false);
                  }
                }}
                className="crypt-enter crypt-well rounded-xl flex items-center gap-2 border-[var(--crimson-seal-border)] bg-[var(--crimson-seal-dim)] px-3 py-1.5"
              >
                <span className="text-xs text-[var(--state-fail-fg)] font-semibold">
                  Force kill run?
                </span>
                <button
                  type="button"
                  onClick={() => {
                    restoreKillFocusRef.current = true;
                    setShowKillConfirm(false);
                    void triggerControl("kill", onKill);
                  }}
                  disabled={killDisabled}
                  className="crypt-btn-danger crypt-btn-sm"
                >
                  {pendingAction === "kill" ? "Killing..." : "Confirm kill"}
                </button>
                <button
                  ref={killCancelBtnRef}
                  type="button"
                  onClick={() => {
                    restoreKillFocusRef.current = true;
                    setShowKillConfirm(false);
                  }}
                  disabled={isBusy}
                  className="crypt-btn-ghost crypt-btn-sm"
                >
                  Cancel
                </button>
              </div>
            ) : (
              <button
                ref={killBtnRef}
                type="button"
                onClick={() => {
                  setShowStopConfirm(false);
                  setShowKillConfirm(true);
                }}
                disabled={killDisabled}
                className="crypt-btn-danger crypt-btn-sm"
                title="Admin only command"
              >
                {pendingAction === "kill" ? "Killing..." : "Kill"}
              </button>
            ))}
        </div>
      </div>
    </div>
  );
}

export default LegionRunControls;
