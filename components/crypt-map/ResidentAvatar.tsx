"use client";

import React from "react";
import type { Resident } from "@/lib/ui/crypt-map-model";
import { Mascot, type MascotRole, type MascotState } from "@/components/ui/Mascot";

export interface ResidentAvatarProps {
  resident: Resident;
  size?: number;
  highlighted?: boolean;
  pinned?: boolean;
  brieflyWorking?: boolean;
  onHover?: (skeletonId: string | null) => void;
}

export function resolveResidentMascotRole(role: MascotRole | null): MascotRole {
  return role ?? "bonesetter";
}

export function ResidentAvatar({
  resident,
  size = 34,
  highlighted = false,
  pinned = false,
  brieflyWorking = false,
  onHover,
}: ResidentAvatarProps) {
  const mascotRole = resolveResidentMascotRole(resident.role);
  const displayState: MascotState = brieflyWorking
    ? "working"
    : resident.mascotState;
  const roleLabel = resident.role ?? "skeleton";
  const stateLabel = resident.retired ? "retired" : displayState;
  const tooltip = `${roleLabel} (${resident.id}) · ${stateLabel}`;
  // The control both displays and toggles the pin, but its accessible name stays
  // state-invariant (always the tooltip) so a screen reader never re-announces a
  // changing label; `aria-pressed` alone expresses the toggle state.

  return (
    <button
      type="button"
      data-testid={`crypt-resident-${resident.id}`}
      data-resident-id={resident.id}
      data-skeleton-id={resident.skeletonId ?? resident.id}
      data-retired={resident.retired ? "true" : "false"}
      data-highlighted={highlighted ? "true" : "false"}
      data-pinned={pinned ? "true" : "false"}
      aria-pressed={pinned}
      aria-label={tooltip}
      title={tooltip}
      onMouseEnter={() => onHover?.(resident.id)}
      onMouseLeave={() => onHover?.(null)}
      onFocus={() => onHover?.(resident.id)}
      onBlur={() => onHover?.(null)}
      className={`inline-flex flex-col items-center gap-0.5 rounded-lg px-1.5 py-1 border bg-[var(--bg-recessed)]/80 cursor-pointer focus-visible:outline-2 focus-visible:outline-[var(--focus-ring)] focus-visible:outline-offset-1 ${
        resident.retired ? "grayscale opacity-60" : ""
      } ${
        highlighted
          ? "border-[var(--candle-flame)] ring-2 ring-[var(--candle-flame)]/70"
          : "border-white/10 hover:border-white/25"
      }`.trim()}
    >
      <Mascot role={mascotRole} size={size} state={displayState} />
      <span className="font-mono text-xs leading-tight text-parchment max-w-[112px] truncate">
        {roleLabel}
      </span>
    </button>
  );
}
