"use client";

import React from "react";
import { CryptOrnament } from "./ui/CryptOrnament";
import { StateGlyph } from "./ui/StateGlyph";
import { StatusPill } from "./ui/StatusPill";

export interface LegionWaitingRoomCardProps {
  position?: number | null;
  ahead?: number | null;
  runId?: string;
  estimatedWait?: string | null;
  status?: "queued" | "starting";
  onCancel?: () => void;
  cancelling?: boolean;
  cancelError?: string | null;
}

export function LegionWaitingRoomCard({
  position,
  ahead,
  runId,
  estimatedWait,
  status = "queued",
  onCancel,
  cancelling = false,
  cancelError,
}: LegionWaitingRoomCardProps) {
  const displayPosition =
    typeof position === "number" && position >= 0
      ? `#${position}`
      : "in queue";

  const displayAhead =
    typeof ahead === "number" && ahead >= 0
      ? `${ahead} run${ahead === 1 ? "" : "s"} ahead`
      : "calculating queue position";

  return (
    <section
      data-ui-element="legion-waiting-room"
      data-ui-state={status}
      data-run-id={runId}
      className="crypt-panel-engraved rounded-2xl p-6 sm:p-8 space-y-6 text-[var(--fg-bone)] border-[var(--arcane-amber-border)]"
    >
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between border-b border-[var(--border-hairline)] pb-4 gap-4">
        <div className="flex items-center gap-4">
          <div className="p-3 rounded-xl border border-[var(--arcane-amber-border)] bg-[var(--arcane-amber-dim)] shrink-0">
            <CryptOrnament kind="candle" size="md" flicker />
          </div>
          <div>
            <div className="flex items-center gap-2.5 flex-wrap">
              <h2 className="t-h2 text-xl sm:text-2xl font-bold text-[var(--fg-bone)]">
                Waiting Room
              </h2>
              <StatusPill
                tone="amber"
                pulse
                label={status === "starting" ? "Starting" : "Queued"}
                icon={
                  <StateGlyph
                    family="wait"
                    variant={status === "starting" ? "flame" : "queue"}
                  />
                }
                uiState={status}
              />
            </div>
            <p className="text-sm text-[var(--fg-ash)] mt-1">Your place is kept</p>
          </div>
        </div>
        <div className="text-left sm:text-right">
          <span className="text-xs uppercase tracking-wider text-[var(--fg-dust)] block">
            Queue Status
          </span>
          <span className="font-mono text-lg font-bold text-[var(--state-wait-fg)] tabular-nums">
            {displayPosition}
          </span>
        </div>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <div className="crypt-well rounded-xl p-4 sm:p-5 space-y-1.5">
          <div className="text-xs uppercase tracking-wider text-[var(--fg-dust)]">
            Catacomb Slot Position
          </div>
          <div className="font-mono text-2xl font-bold text-[var(--fg-bone)] tabular-nums">
            {displayPosition}
          </div>
          <div className="text-xs text-[var(--fg-ash)]">{displayAhead}</div>
          {estimatedWait && (
            <div className="text-xs text-[var(--state-wait-fg)] pt-1">
              Est. wait: {estimatedWait}
            </div>
          )}
        </div>

        <div className="crypt-well rounded-xl p-4 sm:p-5 flex flex-col justify-between gap-3">
          <div>
            <div className="text-xs uppercase tracking-wider text-[var(--fg-dust)]">
              Notice
            </div>
            <div className="text-sm text-[var(--fg-parchment)] mt-1 leading-relaxed">
              Your place is kept while sandboxes are provisioned and execution slots become available.
            </div>
          </div>
          <div>
            <a
              href="/history"
              className="text-xs text-[var(--state-risen-fg)] hover:underline underline-offset-4"
            >
              Watch the Replay of a recorded run while waiting →
            </a>
          </div>
        </div>
      </div>

      {cancelError && (
        <div className="crypt-notice crypt-notice--fail rounded-xl text-xs text-[var(--state-fail-fg)]">
          <StateGlyph family="fail" variant="cross" />
          <span>Error cancelling run: {cancelError}</span>
        </div>
      )}

      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-3 border-t border-[var(--border-hairline)]">
        <span className="text-xs text-[var(--fg-ash)]">
          You can leave this page. The run keeps going.
        </span>
        <button
          type="button"
          onClick={onCancel}
          disabled={cancelling}
          className="crypt-btn-danger"
        >
          {cancelling ? "Cancelling..." : "Cancel"}
        </button>
      </div>
    </section>
  );
}

export default LegionWaitingRoomCard;
