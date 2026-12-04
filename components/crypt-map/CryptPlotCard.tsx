"use client";

import React from "react";
import type { CryptPlot, PlotStatus } from "@/lib/ui/crypt-map-model";
import { SealBadge } from "@/components/ui/SealBadge";
import { StateGlyph, type StateFamily } from "@/components/ui/StateGlyph";
import { ResidentAvatar } from "./ResidentAvatar";

export interface CryptPlotCardProps {
  plot: CryptPlot;
  large?: boolean;
  compact?: boolean;
  width?: number;
  height?: number;
  hoveredSkeletonId?: string | null;
  pinnedSkeletonId?: string | null;
  brieflyWorkingId?: string | null;
  mergeDraw?: boolean;
  reducedMotion?: boolean;
  onHoverSkeleton?: (skeletonId: string | null) => void;
}

const STATUS_META: Record<
  PlotStatus,
  { label: string; family: StateFamily; textClass: string }
> = {
  merged: {
    label: "Merged",
    family: "risen",
    textClass: "text-[var(--state-risen-fg)]",
  },
  running: {
    label: "Running",
    family: "kiro",
    textClass: "text-bone",
  },
  rejected: {
    label: "Rejected",
    family: "fail",
    textClass: "text-[var(--state-fail-fg)]",
  },
  waiting: {
    label: "Waiting",
    family: "wait",
    textClass: "text-[var(--state-wait-fg)]",
  },
  skipped: {
    label: "Skipped",
    family: "idle",
    textClass: "text-ash line-through",
  },
  pending: {
    label: "Pending",
    family: "idle",
    textClass: "text-[var(--state-idle-fg)]",
  },
};

export function CryptPlotCard({
  plot,
  large = false,
  compact = false,
  width,
  height,
  hoveredSkeletonId = null,
  pinnedSkeletonId = null,
  brieflyWorkingId = null,
  mergeDraw = false,
  reducedMotion = false,
  onHoverSkeleton,
}: CryptPlotCardProps) {
  const isStaff = plot.kind === "staff";
  const statusMeta = STATUS_META[plot.status];
  // The Staff plot is not a task: a finished Staff plot reads "Done", not
  // "Merged" (nothing was merged).
  const statusLabel =
    isStaff && plot.status === "merged"
      ? "Done"
      : plot.status === "skipped" && plot.superseded
      ? "Superseded"
      : statusMeta.label;
  const borderClass = `crypt-plot--${plot.status}`;
  const runningGlowClass =
    plot.status === "running" && !reducedMotion
      ? "crypt-plot--running-glow"
      : "";
  const heading = isStaff ? "Staff" : plot.title ?? plot.taskId ?? "Task";

  const paddingClass = large
    ? "px-4 py-3.5"
    : compact
    ? "px-2.5 py-2"
    : "px-3 py-2.5";
  const widthClass = width
    ? paddingClass
    : large
    ? `w-[268px] ${paddingClass}`
    : compact
    ? `w-[156px] ${paddingClass}`
    : `w-[188px] ${paddingClass}`;

  const explicitStyle =
    width !== undefined || height !== undefined
      ? {
          ...(width !== undefined ? { width: `${width}px` } : {}),
          ...(height !== undefined ? { height: `${height}px` } : {}),
        }
      : undefined;

  return (
    <article
      data-testid={`crypt-plot-${plot.id}`}
      data-plot-id={plot.id}
      data-plot-kind={plot.kind}
      data-plot-status={plot.status}
      style={explicitStyle}
      className={`crypt-plot crypt-plot-headstone relative ${borderClass} ${widthClass} flex flex-col gap-2 text-left`.trim()}
    >
      {plot.status === "running" && !reducedMotion && (
        <span
          aria-hidden="true"
          className={`pointer-events-none absolute -inset-0.5 rounded-[inherit] border border-[var(--kiro-purple)]/60 ${runningGlowClass}`}
        />
      )}

      {mergeDraw && !reducedMotion && (
        <svg
          aria-hidden="true"
          viewBox="0 0 100 100"
          preserveAspectRatio="none"
          className="pointer-events-none absolute inset-0 w-full h-full overflow-visible"
        >
          <rect
            x="1"
            y="1"
            width="98"
            height="98"
            rx="16"
            pathLength={1}
            fill="none"
            stroke="var(--kiro-purple)"
            strokeWidth={3}
            className="crypt-plot--merge-draw"
          />
        </svg>
      )}

      {plot.wardenBadge && (
        <div
          data-testid={`crypt-plot-warden-badge-${plot.id}`}
          data-warden-ok={plot.wardenBadge.ok ? "true" : "false"}
          className="absolute -top-2.5 -right-2.5 z-10 inline-flex items-center justify-center"
        >
          {plot.wardenBadge.ok ? (
            <SealBadge
              variant="check"
              size={28}
              title={`Warden approved (#${plot.wardenBadge.seq})`}
            />
          ) : (
            <span className="relative inline-flex items-center justify-center">
              <SealBadge
                variant="shield"
                size={28}
                title={`Warden rejected (#${plot.wardenBadge.seq})`}
                className="rounded-full ring-2 ring-[var(--crimson-seal)] bg-[var(--crimson-seal-dim)]"
              />
              <svg
                viewBox="0 0 14 14"
                width={13}
                height={13}
                aria-hidden="true"
                className="absolute -bottom-0.5 -right-0.5 rounded-full bg-[#1e1b29] border border-[var(--crimson-seal)]"
              >
                <path
                  d="M4 4L10 10M10 4L4 10"
                  stroke="#ff94a3"
                  strokeWidth={2}
                  strokeLinecap="round"
                />
              </svg>
            </span>
          )}
        </div>
      )}

      <div className="flex items-center justify-between gap-2 pt-0.5">
        <span className="font-mono text-xs font-bold text-bone truncate">
          {isStaff ? "Staff" : plot.taskId ?? plot.id}
        </span>
        {!isStaff ? (
          <span
            data-testid={`crypt-plot-count-${plot.id}`}
            className="font-mono text-xs font-semibold text-parchment t-num shrink-0"
          >
            {plot.merged}/{plot.total}
          </span>
        ) : (
          <span className="font-mono text-xs text-ash t-num shrink-0">
            {plot.residents.length}
          </span>
        )}
      </div>

      <div
        className="text-xs font-medium text-parchment truncate"
        title={heading}
      >
        {isStaff ? "Support & planning" : heading}
      </div>

      <div className="flex items-center gap-1.5 text-xs">
        <StateGlyph family={statusMeta.family} />
        <span className={`font-semibold ${statusMeta.textClass}`}>
          {statusLabel}
        </span>
      </div>

      <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
        {plot.residents.length > 0 ? (
          plot.residents.map((resident) => {
            const isHighlighted =
              hoveredSkeletonId !== null &&
              (hoveredSkeletonId === resident.id ||
                hoveredSkeletonId === resident.skeletonId);
            const isBrieflyWorking =
              brieflyWorkingId !== null &&
              (brieflyWorkingId === resident.id ||
                brieflyWorkingId === resident.skeletonId);
            const isPinned =
              pinnedSkeletonId !== null &&
              (pinnedSkeletonId === resident.id ||
                pinnedSkeletonId === resident.skeletonId);
            return (
              <ResidentAvatar
                key={resident.id}
                resident={resident}
                size={large ? 36 : compact ? 28 : 32}
                highlighted={isHighlighted}
                pinned={isPinned}
                brieflyWorking={isBrieflyWorking}
                onHover={onHoverSkeleton}
              />
            );
          })
        ) : (
          <span className="text-xs text-dust">Unassigned</span>
        )}
      </div>
    </article>
  );
}
