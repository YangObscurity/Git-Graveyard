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
  pinnedSkeletonId?: string | null;
  onHoverSkeleton?: (skeletonId: string | null) => void;
  onPinSkeleton?: (skeletonId: string | null) => void;
  reducedMotion?: boolean;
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
  pinnedFocus?: boolean;
  dimmed?: boolean;
  reducedMotion?: boolean;
  groupKey?: GroupKey;
  highlighted?: boolean;
  onHover?: (id: string | null) => void;
  onPin?: (id: string | null) => void;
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
  pinnedFocus = false,
  dimmed = false,
  reducedMotion = false,
  groupKey,
  highlighted = false,
  onHover,
  onPin,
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
      data-pinned={pinnedFocus ? "true" : "false"}
      role="button"
      aria-pressed={pinnedFocus}
      tabIndex={0}
      onMouseEnter={() => onHover?.(id)}
      onMouseLeave={() => onHover?.(null)}
      onFocus={() => onHover?.(id)}
      onBlur={() => onHover?.(null)}
      onClick={() => onPin?.(id)}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onPin?.(id);
        }
      }}
      className={`rounded-lg border px-2.5 py-2 space-y-1.5 cursor-pointer focus-visible:outline-2 focus-visible:outline-[var(--focus-ring)] ${
        reducedMotion ? "" : "crypt-card-interactive transition-colors"
      } ${
        highlighted
          ? "border-[var(--candle-flame)] bg-[var(--bg-slab-hover)]"
          : dimmed
          ? "border-white/5 bg-[var(--bg-recessed)]/55 hover:border-white/20"
          : retired
          ? "border-white/10 bg-[var(--bg-recessed)]/65 hover:border-white/25"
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
            <div className="flex flex-wrap items-center gap-1.5 min-h-[22px]">
              <span className="font-mono text-xs font-bold text-bone truncate">
                {roleLabel}
              </span>
              <span className="font-mono text-xs text-ash truncate">
                · {taskLabel}
              </span>
              {pinnedFocus && (
                <span
                  data-testid={`roster-pinned-badge-${id}`}
                  className="font-mono text-xs px-1.5 py-0.5 leading-none rounded border border-[var(--arcane-amber-border)] bg-[var(--arcane-amber-dim)] text-[var(--state-wait-fg)]"
                >
                  Pinned
                </span>
              )}
            </div>
            <div className="mt-1 min-h-[24px] flex items-center">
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
  pinnedSkeletonId = null,
  onHoverSkeleton,
  onPinSkeleton,
  reducedMotion = false,
  className = "",
}: RosterProps) {
  const effectiveFocusedId = hoveredSkeletonId ?? pinnedSkeletonId ?? null;
  const totalMembers =
    roster.groups.active.length +
    roster.groups.needsYou.length +
    roster.groups.stalled.length +
    roster.groups.standingBy.length +
    roster.groups.retired.length;

  // F01: empty groups are hidden and summarized in one muted line; retired rows
  // collapse behind a single disclosure row so a finished run does not print
  // every retired Skeleton at full height.
  const [retiredOpen, setRetiredOpen] = React.useState(false);
  const retiredCollapseId = "roster-retired-collapse";
  const emptyGroups = ROSTER_GROUP_CONFIG.filter(
    (group) => roster.groups[group.key].length === 0
  );
  const nonEmptyGroups = ROSTER_GROUP_CONFIG.map((group) => ({
    group,
    rows: roster.groups[group.key],
  })).filter(({ rows }) => rows.length > 0);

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
          pinnedFocus={pinnedSkeletonId === roster.pinned.id}
          dimmed={
            effectiveFocusedId !== null &&
            effectiveFocusedId !== roster.pinned.id
          }
          reducedMotion={reducedMotion}
          highlighted={effectiveFocusedId === roster.pinned.id}
          onHover={onHoverSkeleton}
          onPin={onPinSkeleton}
        />
      </div>

      {/* Empty groups are hidden and summarized in one muted line (F01). */}
      {emptyGroups.length > 0 && (
        <p data-testid="roster-empty-groups" className="text-xs text-dust m-0">
          None in {emptyGroups.map((group) => group.label).join(", ")}.
        </p>
      )}

      {/* Groups */}
      <div className="space-y-3">
        {nonEmptyGroups.map(({ group, rows }) => {
          const isRetired = group.key === "retired";
          return (
            <div
              key={group.key}
              data-testid={`roster-group-${group.key}`}
              data-roster-group={group.key}
              className="space-y-1.5"
            >
              <div className="flex items-center justify-between gap-2">
                {isRetired ? (
                  <button
                    type="button"
                    data-testid="roster-group-toggle-retired"
                    aria-expanded={retiredOpen}
                    aria-controls={retiredCollapseId}
                    onClick={() => setRetiredOpen((prev) => !prev)}
                    className="crypt-btn-ghost crypt-btn-sm inline-flex items-center gap-1.5"
                  >
                    <span aria-hidden="true" className="crypt-chevron inline-block">
                      ▸
                    </span>
                    <span>{rows.length} retired</span>
                  </button>
                ) : (
                  <span className="font-mono text-xs font-bold uppercase tracking-wider text-ash">
                    {group.label}
                  </span>
                )}
                <span
                  data-testid={`roster-group-count-${group.key}`}
                  className="font-mono text-xs text-parchment t-num"
                >
                  {rows.length}
                </span>
              </div>

              {/* Retired rows stay in the DOM but collapse behind the single
                  "N retired" disclosure row (F01). */}
              <div
                id={isRetired ? retiredCollapseId : undefined}
                data-open={isRetired ? (retiredOpen ? "true" : "false") : "true"}
                aria-hidden={isRetired ? !retiredOpen : undefined}
                inert={isRetired ? !retiredOpen : undefined}
                className={isRetired ? "crypt-collapse !mt-0 data-[open=true]:!mt-1.5" : undefined}
              >
                <div className={isRetired ? "crypt-collapse__inner" : undefined}>
                  <div className="space-y-1.5">
                    {rows.map((row) => {
                      const rowHighlighted =
                        effectiveFocusedId !== null &&
                        (effectiveFocusedId === row.id ||
                          effectiveFocusedId === row.skeletonId);
                      const rowPinned =
                        pinnedSkeletonId !== null &&
                        (pinnedSkeletonId === row.id ||
                          pinnedSkeletonId === row.skeletonId);
                      return (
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
                          pinnedFocus={rowPinned}
                          dimmed={effectiveFocusedId !== null && !rowHighlighted}
                          reducedMotion={reducedMotion}
                          groupKey={group.key}
                          highlighted={rowHighlighted}
                          onHover={onHoverSkeleton}
                          onPin={onPinSkeleton}
                        />
                      );
                    })}
                  </div>
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </aside>
  );
}
