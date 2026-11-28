"use client";

import React, { useState } from "react";
import { StateGlyph } from "./ui/StateGlyph";
import { StatusPill } from "./ui/StatusPill";

export interface LegionRunControlsProps {
  runId: string;
  isPaused: boolean;
  isAdmin?: boolean;
  phase?: string;
  onPause?: () => void;
  onResume?: () => void;
  onStop?: () => void;
  onKill?: () => void;
  disabled?: boolean;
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

  const normalizedPhase = (phase || "").toLowerCase();
  const uiState =
    normalizedPhase === "done"
      ? "terminal"
      : isPaused
      ? "paused"
      : normalizedPhase === "queued"
      ? "queued"
      : "running";
  const controlsDisabled = disabled || uiState === "terminal";

  return (
    <div
      data-ui-element="legion-controls"
      data-ui-state={uiState}
      data-ui-variant={isAdmin ? "admin" : "standard"}
      data-run-id={runId}
      className="crypt-panel rounded-2xl p-4 sm:p-5 text-[var(--fg-bone)]"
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
            tone={isPaused ? "amber" : uiState === "terminal" ? "neutral" : "emerald"}
            pulse={!isPaused && uiState !== "terminal"}
            label={isPaused ? "Paused" : uiState === "terminal" ? "Concluded" : "Active"}
            icon={
              <StateGlyph
                family={isPaused ? "wait" : uiState === "terminal" ? "idle" : "risen"}
                variant={isPaused ? "hourglass" : uiState === "terminal" ? "dash" : "play"}
              />
            }
            uiState={uiState}
          />
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          {/* Pause / Resume */}
          {isPaused ? (
            <button
              type="button"
              onClick={onResume}
              disabled={controlsDisabled}
              className="crypt-btn-primary crypt-btn-sm"
            >
              Resume
            </button>
          ) : (
            <button
              type="button"
              onClick={onPause}
              disabled={controlsDisabled}
              className="crypt-btn-ghost crypt-btn-sm"
            >
              Pause run
            </button>
          )}

          {/* Stop run behind confirmation */}
          {showStopConfirm ? (
            <div className="crypt-well rounded-xl flex items-center gap-2 border-[var(--crimson-seal-border)] px-3 py-1.5">
              <span className="text-xs text-[var(--state-fail-fg)] font-semibold">
                Stop run?
              </span>
              <button
                type="button"
                onClick={() => {
                  setShowStopConfirm(false);
                  onStop?.();
                }}
                disabled={controlsDisabled}
                className="crypt-btn-danger crypt-btn-sm"
              >
                Confirm stop
              </button>
              <button
                type="button"
                onClick={() => setShowStopConfirm(false)}
                className="crypt-btn-ghost crypt-btn-sm"
              >
                Cancel
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setShowStopConfirm(true)}
              disabled={controlsDisabled}
              className="crypt-btn-danger crypt-btn-sm"
            >
              Stop run
            </button>
          )}

          {/* Kill shown ONLY to Admin */}
          {isAdmin &&
            (showKillConfirm ? (
              <div className="crypt-well rounded-xl flex items-center gap-2 border-[var(--crimson-seal-border)] bg-[var(--crimson-seal-dim)] px-3 py-1.5">
                <span className="text-xs text-[var(--state-fail-fg)] font-semibold">
                  Force kill run?
                </span>
                <button
                  type="button"
                  onClick={() => {
                    setShowKillConfirm(false);
                    onKill?.();
                  }}
                  disabled={controlsDisabled}
                  className="crypt-btn-danger crypt-btn-sm"
                >
                  Confirm kill
                </button>
                <button
                  type="button"
                  onClick={() => setShowKillConfirm(false)}
                  className="crypt-btn-ghost crypt-btn-sm"
                >
                  Cancel
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setShowKillConfirm(true)}
                disabled={controlsDisabled}
                className="crypt-btn-danger crypt-btn-sm"
                title="Admin only command"
              >
                Kill
              </button>
            ))}
        </div>
      </div>
    </div>
  );
}

export default LegionRunControls;
