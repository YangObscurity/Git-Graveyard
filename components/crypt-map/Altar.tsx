"use client";

import React from "react";
import type { CryptAltar } from "@/lib/ui/crypt-map-model";
import { Mascot, type MascotState } from "@/components/ui/Mascot";

export interface AltarProps {
  altar: CryptAltar;
  necromancerState?: MascotState;
  bump?: boolean;
  bumpKey?: number;
  reducedMotion?: boolean;
  highlighted?: boolean;
  className?: string;
  onHover?: (skeletonId: string | null) => void;
}

const PHASE_LABELS: Record<string, string> = {
  queued: "Queued",
  exhume: "Exhume",
  plan: "Plan",
  pact_review: "Pact review",
  legion: "Legion",
  final_check: "Final check",
  report: "Report",
  done: "Done",
};

function formatPhaseLabel(phase: string | null): string {
  if (!phase) return "Awaiting phase";
  return PHASE_LABELS[phase] ?? phase.replace(/_/g, " ");
}

export function Altar({
  altar,
  necromancerState = "idle",
  bump = false,
  bumpKey = 0,
  reducedMotion = false,
  highlighted = false,
  className = "",
  onHover,
}: AltarProps) {
  const phaseLabel = formatPhaseLabel(altar.phase);
  const bumpClass = bump && !reducedMotion ? "crypt-altar--bump" : "";

  return (
    <div
      data-testid="crypt-altar"
      data-highlighted={highlighted ? "true" : "false"}
      onMouseEnter={() => onHover?.("necromancer")}
      onMouseLeave={() => onHover?.(null)}
      onFocus={() => onHover?.("necromancer")}
      onBlur={() => onHover?.(null)}
      tabIndex={0}
      aria-label={`Altar: ${phaseLabel}, ${altar.mergedTasks} of ${altar.totalTasks} merged`}
      className={`crypt-altar-core px-5 py-3 flex flex-col items-center justify-center text-center gap-1 min-w-[164px] select-none focus-visible:outline-2 focus-visible:outline-[var(--focus-ring)] focus-visible:outline-offset-2 ${
        highlighted ? "ring-2 ring-[var(--candle-flame)]" : ""
      } ${className}`.trim()}
    >
      <div
        key={`altar-inner-${bumpKey}`}
        className={`flex flex-col items-center justify-center gap-1 ${bumpClass}`.trim()}
      >
        <div className="flex items-center gap-2">
          <Mascot
            role="necromancer"
            size={30}
            state={necromancerState}
            title="Necromancer at the Altar"
          />
          <span className="font-mono text-xs font-bold uppercase tracking-wider text-bone">
            {phaseLabel}
          </span>
        </div>
        <div
          data-testid="crypt-altar-counter"
          className="font-mono text-xs font-semibold text-parchment t-num"
        >
          {altar.mergedTasks} of {altar.totalTasks} merged
        </div>
      </div>
    </div>
  );
}
