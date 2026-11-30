"use client";

import React from "react";
import type {
  CryptRoster,
  NecromancerRow,
  RosterGroups,
  RosterRow,
} from "@/lib/ui/crypt-map-model";
import { Mascot, type MascotState } from "@/components/ui/Mascot";
import { StateGlyph, type StateFamily } from "@/components/ui/StateGlyph";

export interface RosterProps {
  roster: CryptRoster;
  hoveredSkeletonId?: string | null;
  onHoverSkeleton?: (skeletonId: string | null) => void;
  className?: string;
}

type GroupKey = keyof RosterGroups;

const ROSTER_GROUP_CONFIG: ReadonlyArray<{
  key: GroupKey;
  label: string;
}> = [
  { key: "active", label: "Active" },
  { key: "needsYou", label: "Needs you" },
  { key: "stalled", label: "Stalled" },
  { key: "standingBy", label: "Standing by" },
  { key: "retired", label: "Retired" },
];

function stateBadgeMeta(
  mascotState: MascotState,
  groupKey?: GroupKey
): { label: string; family: StateFamily; tagClass: string } {
  if (groupKey === "needsYou") {
    return {
      label: "Needs you",
      family: "wait",
      tagClass: "crypt-tag crypt-tag--wait",
    };
  }
  if (groupKey === "stalled") {
    return {
      label: "Stalled",
      family: "fail",
      tagClass: "crypt-tag crypt-tag--fail",
    };
  }
  if (mascotState === "working") {
    return {
      label: "Working",
      family: "kiro",
      tagClass: "crypt-kiro",
    };
  }
  if (mascotState === "done") {
    return {
      label: "Done",
      family: "risen",
      tagClass: "crypt-tag crypt-tag--risen",
    };
  }
  if (mascotState === "failed") {
    return {
      label: "Failed",
      family: "fail",
      tagClass: "crypt-tag crypt-tag--fail",
    };
  }
  return {
    label: groupKey === "retired" ? "Retired" : "Standing by",
    family: "idle",
    tagClass: "crypt-tag crypt-tag--idle",
  };
}

interface SharedRowProps {
  id: string;
  role: NecromancerRow["role"] | RosterRow["role"];
  taskId: string | null;
  mascotState: MascotState;
  modelId: string | null;
  lastEventSeq: number | null;
  lastSummary: string | null;
  retired?: boolean;
  isPinned?: boolean;
  groupKey?: GroupKey;
  highlighted?: boolean;
  onHover?: (id: string | null) => void;
}

function RosterItemRow({
  id,
  role,
  taskId,
  mascotState,
  modelId,
  lastEventSeq,
  lastSummary,
  retired = false,
  isPinned = false,
  groupKey,
  highlighted = false,
  onHover,
}: SharedRowProps) {
  const badge = stateBadgeMeta(mascotState, groupKey);
  const roleLabel = isPinned ? "Necromancer" : role ?? "Not reported";
  const taskLabel = isPinned ? "Orchestrator" : taskId ?? "Staff";
  // The Necromancer is the orchestrator and calls no model, so it has no model
  // by design. A field that does not apply is omitted, never "Not reported".
  const modelLabel = isPinned
    ? "No model (orchestrator)"
    : modelId ?? "Not reported";
  const seqLabel = lastEventSeq !== null ? `#${lastEventSeq}` : "Not reported";
  const summaryLabel = lastSummary ?? "Not reported";

  return (
    <div
      data-testid={`roster-row-${id}`}
      data-highlighted={highlighted ? "true" : "false"}
      tabIndex={0}
      onMouseEnter={() => onHover?.(id)}
      onMouseLeave={() => onHover?.(null)}
      onFocus={() => onHover?.(id)}
      onBlur={() => onHover?.(null)}
      className={`rounded-lg border px-2.5 py-2 space-y-1.5 transition-colors focus-visible:outline-2 focus-visible:outline-[var(--focus-ring)] ${
        retired ? "opacity-70" : ""
      } ${
        highlighted
          ? "border-[var(--candle-flame)] bg-[var(--bg-slab-hover)]"
          : "border-white/10 bg-[var(--bg-recessed)]/75 hover:border-white/25"
      }`.trim()}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <span className={retired ? "grayscale opacity-60 shrink-0" : "shrink-0"}>
            <Mascot
              role={role ?? "bonesetter"}
              size={28}
              state={mascotState}
            />
          </span>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="font-mono text-xs font-bold text-bone truncate">
                {roleLabel}
              </span>
              <span className="font-mono text-xs text-ash truncate">
                · {taskLabel}
              </span>
            </div>
            <div className="mt-0.5">
              <span className={badge.tagClass}>
                <StateGlyph family={badge.family} />
                <span>{badge.label}</span>
              </span>
            </div>
          </div>
        </div>

        <div className="text-right shrink-0 space-y-0.5">
          <div
            data-testid={`roster-model-${id}`}
            className={
              isPinned
                ? "font-mono text-xs text-parchment max-w-[160px] whitespace-normal break-words"
                : "font-mono text-xs text-parchment max-w-[140px] truncate"
            }
            title={modelLabel}
          >
            {modelLabel}
          </div>
          <div className="font-mono text-xs text-ash t-num">{seqLabel}</div>
        </div>
      </div>

      <p
        data-testid={`roster-summary-${id}`}
        title={summaryLabel}
        className="text-xs text-ash truncate m-0"
      >
        {summaryLabel}
      </p>
    </div>
  );
}

export function Roster({
  roster,
  hoveredSkeletonId = null,
  onHoverSkeleton,
  className = "",
}: RosterProps) {
  const totalMembers =
    roster.groups.active.length +
    roster.groups.needsYou.length +
    roster.groups.stalled.length +
    roster.groups.standingBy.length +
    roster.groups.retired.length;

  return (
    <aside
      data-testid="roster-panel"
      aria-label="Skeleton roster"
      className={`crypt-panel p-4 flex flex-col gap-3 ${className}`.trim()}
    >
      <div className="flex items-center justify-between gap-2 border-b border-white/10 pb-2.5">
        <h3 className="font-mono text-sm font-bold text-bone">Roster</h3>
        <span className="font-mono text-xs text-ash t-num">
          {totalMembers} skeletons
        </span>
      </div>

      {/* Pinned Necromancer row */}
      <div data-testid="roster-pinned" className="space-y-1.5">
        <div className="font-mono text-xs font-bold uppercase tracking-wider text-ash">
          Pinned
        </div>
        <RosterItemRow
          id={roster.pinned.id}
          role={roster.pinned.role}
          taskId={roster.pinned.taskId}
          mascotState={roster.pinned.mascotState}
          modelId={roster.pinned.modelId}
          lastEventSeq={roster.pinned.lastEventSeq}
          lastSummary={roster.pinned.lastSummary}
          isPinned
          highlighted={hoveredSkeletonId === roster.pinned.id}
          onHover={onHoverSkeleton}
        />
      </div>

      {/* Groups */}
      <div className="space-y-3">
        {ROSTER_GROUP_CONFIG.map((group) => {
          const rows = roster.groups[group.key];
          return (
            <div
              key={group.key}
              data-testid={`roster-group-${group.key}`}
              data-roster-group={group.key}
              className="space-y-1.5"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="font-mono text-xs font-bold uppercase tracking-wider text-ash">
                  {group.label}
                </span>
                <span
                  data-testid={`roster-group-count-${group.key}`}
                  className="font-mono text-xs text-parchment t-num"
                >
                  {rows.length}
                </span>
              </div>

              {rows.length === 0 ? (
                <div className="text-xs text-dust px-2 py-1 rounded border border-white/5 bg-[var(--bg-recessed)]/40">
                  None
                </div>
              ) : (
                <div className="space-y-1.5">
                  {rows.map((row) => (
                    <RosterItemRow
                      key={row.id}
                      id={row.id}
                      role={row.role}
                      taskId={row.taskId}
                      mascotState={row.mascotState}
                      modelId={row.modelId}
                      lastEventSeq={row.lastEventSeq}
                      lastSummary={row.lastSummary}
                      retired={row.retired}
                      groupKey={group.key}
                      highlighted={
                        hoveredSkeletonId !== null &&
                        (hoveredSkeletonId === row.id ||
                          hoveredSkeletonId === row.skeletonId)
                      }
                      onHover={onHoverSkeleton}
                    />
                  ))}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </aside>
  );
}
