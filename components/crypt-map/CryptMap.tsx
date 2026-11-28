"use client";

import React, { useMemo } from "react";
import type {
  CryptMap as CryptMapModel,
  CryptPlot,
  CryptPulse,
} from "@/lib/ui/crypt-map-model";
import { Altar } from "./Altar";
import { CryptPlotCard } from "./CryptPlotCard";
import { CryptEdgeLayer, type Point2D } from "./CryptEdgeLayer";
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

const CANVAS_WIDTH = 820;
const CANVAS_HEIGHT = 540;

interface PlacedPlot {
  plot: CryptPlot;
  x: number;
  y: number;
  large: boolean;
  compact: boolean;
}

function computePlotLayout(plots: readonly CryptPlot[]): {
  altarPos: Point2D;
  needsYouPos: Point2D;
  wardenPos: Point2D;
  placedPlots: PlacedPlot[];
} {
  const taskPlots = plots.filter((p) => p.kind === "task");
  const staffPlot = plots.find((p) => p.kind === "staff") ?? null;

  const needsYouPos: Point2D = { x: CANVAS_WIDTH - 96, y: 46 };
  const wardenPos: Point2D = { x: 96, y: 46 };
  const placedPlots: PlacedPlot[] = [];

  if (taskPlots.length === 0) {
    const altarPos: Point2D = { x: CANVAS_WIDTH / 2, y: 210 };
    if (staffPlot) {
      placedPlots.push({
        plot: staffPlot,
        x: CANVAS_WIDTH / 2,
        y: 385,
        large: false,
        compact: false,
      });
    }
    return { altarPos, needsYouPos, wardenPos, placedPlots };
  }

  if (taskPlots.length === 1) {
    const altarPos: Point2D = { x: CANVAS_WIDTH / 2, y: 122 };
    placedPlots.push({
      plot: taskPlots[0],
      x: CANVAS_WIDTH / 2,
      y: 328,
      large: true,
      compact: false,
    });
    if (staffPlot) {
      placedPlots.push({
        plot: staffPlot,
        x: 122,
        y: 446,
        large: false,
        compact: false,
      });
    }
    return { altarPos, needsYouPos, wardenPos, placedPlots };
  }

  const altarPos: Point2D = { x: CANVAS_WIDTH / 2, y: CANVAS_HEIGHT / 2 };

  if (taskPlots.length <= 8) {
    const rx = 278;
    const ry = 176;
    taskPlots.forEach((plot, i) => {
      const angle = -Math.PI / 2 + (i * 2 * Math.PI) / taskPlots.length;
      placedPlots.push({
        plot,
        x: altarPos.x + Math.cos(angle) * rx,
        y: altarPos.y + Math.sin(angle) * ry,
        large: false,
        compact: taskPlots.length > 5,
      });
    });
  } else {
    const innerCount = Math.min(6, Math.ceil(taskPlots.length / 2));
    const outerCount = taskPlots.length - innerCount;
    const innerRx = 200;
    const innerRy = 128;
    const outerRx = 328;
    const outerRy = 210;

    taskPlots.forEach((plot, i) => {
      if (i < innerCount) {
        const angle = -Math.PI / 2 + (i * 2 * Math.PI) / innerCount;
        placedPlots.push({
          plot,
          x: altarPos.x + Math.cos(angle) * innerRx,
          y: altarPos.y + Math.sin(angle) * innerRy,
          large: false,
          compact: true,
        });
      } else {
        const idx = i - innerCount;
        const angle = -Math.PI / 2 + ((idx + 0.5) * 2 * Math.PI) / outerCount;
        placedPlots.push({
          plot,
          x: altarPos.x + Math.cos(angle) * outerRx,
          y: altarPos.y + Math.sin(angle) * outerRy,
          large: false,
          compact: true,
        });
      }
    });
  }

  if (staffPlot) {
    placedPlots.push({
      plot: staffPlot,
      x: 110,
      y: CANVAS_HEIGHT - 68,
      large: false,
      compact: true,
    });
  }

  return { altarPos, needsYouPos, wardenPos, placedPlots };
}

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
  const layout = useMemo(() => computePlotLayout(map.plots), [map.plots]);

  const positions = useMemo(() => {
    const pos = new Map<string, Point2D>();
    pos.set("altar", layout.altarPos);
    pos.set("necromancer", layout.altarPos);
    pos.set("owner", layout.needsYouPos);
    pos.set("warden", layout.wardenPos);

    for (const placed of layout.placedPlots) {
      const point = { x: placed.x, y: placed.y };
      pos.set(placed.plot.id, point);
      if (placed.plot.taskId) {
        pos.set(placed.plot.taskId, point);
      }
      for (const resident of placed.plot.residents) {
        pos.set(resident.id, point);
        if (resident.skeletonId) {
          pos.set(resident.skeletonId, point);
        }
      }
    }
    return pos;
  }, [layout]);

  const waitingCount = useMemo(
    () => map.edges.filter((e) => e.kind === "waiting").length,
    [map.edges]
  );

  const necromancerHighlighted = hoveredSkeletonId === "necromancer";

  return (
    <section
      data-testid="crypt-map"
      aria-label="Crypt task and resident map"
      className="crypt-panel p-4 flex flex-col gap-3"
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
          {map.plots.filter((p) => p.kind === "task").length} tasks
        </span>
      </div>

      <div className="crypt-well relative w-full overflow-x-auto">
        <div
          className="relative w-full min-w-[640px]"
          style={{ aspectRatio: `${CANVAS_WIDTH} / ${CANVAS_HEIGHT}` }}
        >
          <CryptEdgeLayer
            width={CANVAS_WIDTH}
            height={CANVAS_HEIGHT}
            edges={map.edges}
            positions={positions}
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
              left: `${(layout.needsYouPos.x / CANVAS_WIDTH) * 100}%`,
              top: `${(layout.needsYouPos.y / CANVAS_HEIGHT) * 100}%`,
              transform: "translate(-50%, -50%)",
            }}
            className={`absolute z-10 inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-bold border cursor-pointer focus-visible:outline-2 focus-visible:outline-[var(--focus-ring)] ${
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
            style={{
              left: `${(layout.altarPos.x / CANVAS_WIDTH) * 100}%`,
              top: `${(layout.altarPos.y / CANVAS_HEIGHT) * 100}%`,
              transform: "translate(-50%, -50%)",
            }}
            className="absolute z-10"
          >
            <Altar
              key={`altar-${altarBumpKey}`}
              altar={map.altar}
              necromancerState={map.roster.pinned.mascotState}
              bump={altarBumpKey > 0}
              reducedMotion={reducedMotion}
              highlighted={necromancerHighlighted}
              onHover={onHoverSkeleton}
            />
          </div>

          {/* Task & Staff plots */}
          {layout.placedPlots.map((placed) => (
            <div
              key={placed.plot.id}
              style={{
                left: `${(placed.x / CANVAS_WIDTH) * 100}%`,
                top: `${(placed.y / CANVAS_HEIGHT) * 100}%`,
                transform: "translate(-50%, -50%)",
              }}
              className="absolute z-10"
            >
              <CryptPlotCard
                plot={placed.plot}
                large={placed.large}
                compact={placed.compact}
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
