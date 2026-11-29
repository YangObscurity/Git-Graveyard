"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import type {
  CryptMap as CryptMapModel,
  CryptPulse,
} from "@/lib/ui/crypt-map-model";
import { layoutCryptPlots, type Rect } from "@/lib/ui/replay-layout";
import { Altar } from "./Altar";
import { CryptPlotCard } from "./CryptPlotCard";
import { CryptEdgeLayer } from "./CryptEdgeLayer";
import { CryptLegend } from "./CryptLegend";

export interface CryptMapProps {
  map: CryptMapModel;
  pulse?: CryptPulse | null;
  pulseKey?: number;
  hoveredSkeletonId?: string | null;
  onHoverSkeleton?: (skeletonId: string | null) => void;
  reducedMotion?: boolean;
  brieflyWorkingId?: string | null;
  recentlyMergedPlotIds?: ReadonlySet<string>;
  altarBumpKey?: number;
}

const DEFAULT_CRYPT_WIDTH = 720;
const MIN_CRYPT_HEIGHT = 420;

export function CryptMap({
  map,
  pulse = null,
  pulseKey = 0,
  hoveredSkeletonId = null,
  onHoverSkeleton,
  reducedMotion = false,
  brieflyWorkingId = null,
  recentlyMergedPlotIds,
  altarBumpKey = 0,
}: CryptMapProps) {
  const wellRef = useRef<HTMLDivElement | null>(null);
  const [measuredWidth, setMeasuredWidth] = useState<number>(DEFAULT_CRYPT_WIDTH);

  useEffect(() => {
    const el = wellRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const update = () => {
      const w = Math.floor(el.clientWidth);
      if (w > 0) {
        setMeasuredWidth(Math.max(540, w));
      }
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const waitingCount = useMemo(
    () => map.edges.filter((e) => e.kind === "waiting").length,
    [map.edges]
  );

  const layout = useMemo(
    () =>
      layoutCryptPlots(map.plots, {
        width: measuredWidth,
        minHeight: MIN_CRYPT_HEIGHT,
        waitingCount,
      }),
    [map.plots, measuredWidth, waitingCount]
  );

  const rects = useMemo(() => {
    const mapRects = new Map<string, Rect>();
    mapRects.set("altar", layout.altarRect);
    mapRects.set("necromancer", layout.altarRect);
    mapRects.set("owner", layout.needsYouRect);

    for (const placed of layout.plots) {
      mapRects.set(placed.plot.id, placed.rect);
      if (placed.plot.taskId) {
        mapRects.set(placed.plot.taskId, placed.rect);
      }
      for (const resident of placed.plot.residents) {
        mapRects.set(resident.id, placed.rect);
        if (resident.skeletonId) {
          mapRects.set(resident.skeletonId, placed.rect);
        }
      }
    }
    return mapRects;
  }, [layout]);

  const necromancerHighlighted = hoveredSkeletonId === "necromancer";

  return (
    <section
      data-testid="crypt-map"
      aria-label="Crypt task and resident map"
      className="crypt-panel p-4 flex flex-col gap-3 h-full"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="font-mono text-sm font-bold text-bone">
            Crypt map
          </h3>
          <p className="text-xs text-ash">
            Task plots, active residents, and live handoffs around the Altar.
          </p>
        </div>
        <span className="font-mono text-xs text-parchment t-num">
          {(() => {
            const n = map.plots.filter((p) => p.kind === "task").length;
            return `${n} ${n === 1 ? "task" : "tasks"}`;
          })()}
        </span>
      </div>

      <div
        ref={wellRef}
        className="crypt-well relative w-full flex-1 flex items-center justify-center overflow-x-auto"
      >
        <div
          data-testid="crypt-map-canvas"
          data-canvas-width={layout.width}
          data-canvas-height={layout.height}
          className="relative shrink-0"
          style={{ width: `${layout.width}px`, height: `${layout.height}px` }}
        >
          <CryptEdgeLayer
            width={layout.width}
            height={layout.height}
            edges={map.edges}
            rects={rects}
            pulse={pulse}
            pulseKey={pulseKey}
            reducedMotion={reducedMotion}
          />

          {/* "Needs you" marker anchor */}
          <button
            type="button"
            data-testid="crypt-needs-you-marker"
            data-highlighted={hoveredSkeletonId === "owner" ? "true" : "false"}
            onMouseEnter={() => onHoverSkeleton?.("owner")}
            onMouseLeave={() => onHoverSkeleton?.(null)}
            onFocus={() => onHoverSkeleton?.("owner")}
            onBlur={() => onHoverSkeleton?.(null)}
            style={{
              left: `${layout.needsYouRect.x}px`,
              top: `${layout.needsYouRect.y}px`,
              width: `${layout.needsYouRect.width}px`,
              height: `${layout.needsYouRect.height}px`,
            }}
            className={`absolute z-10 inline-flex items-center justify-center gap-1.5 rounded-full px-3 py-1 text-xs font-bold border whitespace-nowrap cursor-pointer focus-visible:outline-2 focus-visible:outline-[var(--focus-ring)] ${
              waitingCount > 0
                ? "border-[var(--arcane-amber-border)] bg-[var(--arcane-amber-dim)] text-[var(--state-wait-fg)]"
                : "border-white/15 bg-[var(--bg-slab)] text-ash"
            } ${hoveredSkeletonId === "owner" ? "ring-2 ring-[var(--candle-flame)]" : ""}`.trim()}
          >
            <span>Needs you</span>
            {waitingCount > 0 && (
              <span className="font-mono t-num">({waitingCount})</span>
            )}
          </button>

          {/* Centre Altar */}
          <div
            data-testid="crypt-altar-slot"
            style={{
              left: `${layout.altarRect.x}px`,
              top: `${layout.altarRect.y}px`,
              width: `${layout.altarRect.width}px`,
              height: `${layout.altarRect.height}px`,
            }}
            className="absolute z-10 flex items-center justify-center"
          >
            <Altar
              key={`altar-${altarBumpKey}`}
              altar={map.altar}
              necromancerState={map.roster.pinned.mascotState}
              bump={altarBumpKey > 0}
              reducedMotion={reducedMotion}
              highlighted={necromancerHighlighted}
              className="w-full h-full"
              onHover={onHoverSkeleton}
            />
          </div>

          {/* Task & Staff plots */}
          {layout.plots.map((placed) => (
            <div
              key={placed.plot.id}
              data-testid={`crypt-plot-slot-${placed.plot.id}`}
              style={{
                left: `${placed.rect.x}px`,
                top: `${placed.rect.y}px`,
                width: `${placed.rect.width}px`,
                height: `${placed.rect.height}px`,
              }}
              className="absolute z-10"
            >
              <CryptPlotCard
                plot={placed.plot}
                large={placed.large}
                compact={placed.compact}
                width={placed.rect.width}
                height={placed.rect.height}
                hoveredSkeletonId={hoveredSkeletonId}
                brieflyWorkingId={brieflyWorkingId}
                mergeDraw={recentlyMergedPlotIds?.has(placed.plot.id) ?? false}
                reducedMotion={reducedMotion}
                onHoverSkeleton={onHoverSkeleton}
              />
            </div>
          ))}
        </div>
      </div>

      <CryptLegend />
    </section>
  );
}
