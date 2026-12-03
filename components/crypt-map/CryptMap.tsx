"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import type {
  CryptMap as CryptMapModel,
  CryptPlot,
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
  pinnedSkeletonId?: string | null;
  onHoverSkeleton?: (skeletonId: string | null) => void;
  onPinSkeleton?: (skeletonId: string | null) => void;
  reducedMotion?: boolean;
  brieflyWorkingId?: string | null;
  recentlyMergedPlotIds?: ReadonlySet<string>;
  altarBumpKey?: number;
  /** Optional pin badge + clear button rendered inside the Crypt map header. */
  headerPinSlot?: React.ReactNode;
  /** Shows the compact pin-focus tooltip cue in the Crypt map header. */
  showPinHint?: boolean;
  /** Optional intro preview status badge shown only during the 10s intro. */
  introNotice?: string | null;
}

/** Resolves which skeleton id a click inside a CryptPlot slot should pin/unpin. */
export function resolvePlotClickTargetId(
  plot: Pick<CryptPlot, "residents">,
  clickedResidentId: string | null
): string | null {
  if (clickedResidentId) return clickedResidentId;
  if (plot.residents.length === 0) return null;
  const active = plot.residents.find((r) => !r.retired);
  return (active ?? plot.residents[0])?.id ?? null;
}

const DEFAULT_CRYPT_WIDTH = 720;
const MIN_CRYPT_HEIGHT = 380;

export function CryptMap({
  map,
  pulse = null,
  pulseKey = 0,
  hoveredSkeletonId = null,
  pinnedSkeletonId = null,
  onHoverSkeleton,
  onPinSkeleton,
  reducedMotion = false,
  brieflyWorkingId = null,
  recentlyMergedPlotIds,
  altarBumpKey = 0,
  headerPinSlot,
  showPinHint = false,
  introNotice = null,
}: CryptMapProps) {
  const wellRef = useRef<HTMLDivElement | null>(null);
  const sectionRef = useRef<HTMLElement | null>(null);
  const needsYouFocusedRef = useRef(false);
  const [measuredWidth, setMeasuredWidth] = useState<number>(DEFAULT_CRYPT_WIDTH);
  const [wellSize, setWellSize] = useState<{ width: number; height: number }>({
    width: 0,
    height: 0,
  });
  const [fitToView, setFitToView] = useState<boolean>(false);
  const [canScrollDown, setCanScrollDown] = useState<boolean>(false);

  useEffect(() => {
    const el = wellRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const update = () => {
      const w = Math.floor(el.clientWidth);
      const h = Math.floor(el.clientHeight);
      if (w > 0) {
        setMeasuredWidth(Math.max(540, w));
      }
      if (w > 0 || h > 0) {
        setWellSize({ width: w, height: h });
      }
      setCanScrollDown(el.scrollHeight - el.scrollTop - el.clientHeight > 8);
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
  const showNeedsYouMarker = useMemo(
    () =>
      waitingCount > 0 ||
      map.edges.some((e) => e.from === "owner" || e.to === "owner"),
    [waitingCount, map.edges]
  );

  // Tracks whether the current "owner" hover originated from this marker (as
  // opposed to the ChannelGraph's always-visible "You" node). Only a marker-born
  // hover may be cleared when the marker unmounts, so a hover from the channel
  // graph's "You" node is never wiped out from under it.
  const hoveredFromMarkerRef = useRef(false);
  const prevShowNeedsYouRef = useRef(showNeedsYouMarker);

  // When the Needs-you marker unmounts (no waiting/owner edges remain) the
  // button is removed without firing onMouseLeave/onBlur. Clear only a hover
  // that this marker itself raised, so the ChannelGraph "You" node keeps its
  // highlight/edge focus alive.
  useEffect(() => {
    const wasShown = prevShowNeedsYouRef.current;
    prevShowNeedsYouRef.current = showNeedsYouMarker;
    if (wasShown && !showNeedsYouMarker) {
      if (hoveredSkeletonId === "owner" && hoveredFromMarkerRef.current) {
        hoveredFromMarkerRef.current = false;
        onHoverSkeleton?.(null);
      }
      // If the unmounting marker button held keyboard focus, focus is dropped to
      // document.body. Restore it to the map section so keyboard users are not
      // stranded, but never steal focus from another focused control.
      if (needsYouFocusedRef.current) {
        needsYouFocusedRef.current = false;
        if (
          typeof document !== "undefined" &&
          (!document.activeElement || document.activeElement === document.body)
        ) {
          sectionRef.current?.focus({ preventScroll: true });
        }
      }
    }
  }, [showNeedsYouMarker, hoveredSkeletonId, onHoverSkeleton]);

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

  const effectiveFocusedId = hoveredSkeletonId ?? pinnedSkeletonId ?? null;
  const necromancerHighlighted = effectiveFocusedId === "necromancer";

  const overflowsWell =
    wellSize.width > 0 &&
    wellSize.height > 0 &&
    (layout.height > wellSize.height || layout.width > wellSize.width);
  const rawScale =
    layout.width > 0 && layout.height > 0
      ? Math.min(
          (wellSize.width - 16) / layout.width,
          (wellSize.height - 16) / layout.height
        )
      : 1;
  const fitScale =
    fitToView && wellSize.width > 0 && wellSize.height > 0
      ? Math.min(1, Math.max(0.05, rawScale))
      : 1;
  const fitOverflows =
    fitToView &&
    wellSize.width > 0 &&
    wellSize.height > 0 &&
    (layout.width * fitScale > wellSize.width - 16 ||
      layout.height * fitScale > wellSize.height - 16);

  useEffect(() => {
    const el = wellRef.current;
    if (!el) return;
    setCanScrollDown(!fitToView && el.scrollHeight - el.scrollTop - el.clientHeight > 8);
  }, [layout.width, layout.height, wellSize.width, wellSize.height, fitToView]);

  const handleWellScroll = () => {
    const el = wellRef.current;
    if (!el) return;
    setCanScrollDown(!fitToView && el.scrollHeight - el.scrollTop - el.clientHeight > 8);
  };

  const canvasElement = (
    <div
      data-testid="crypt-map-canvas"
      data-canvas-width={layout.width}
      data-canvas-height={layout.height}
      className="relative shrink-0"
      style={{
        width: `${layout.width}px`,
        height: `${layout.height}px`,
        ...(fitToView && fitScale < 1
          ? {
              transform: `scale(${fitScale})`,
              transformOrigin: "top left",
            }
          : {}),
      }}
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

          {/* "Needs you" marker anchor — only rendered when waiting items or owner edges exist */}
          {showNeedsYouMarker && (
            <button
              type="button"
              data-testid="crypt-needs-you-marker"
              style={{
                left: `${layout.needsYouRect.x}px`,
                top: `${layout.needsYouRect.y}px`,
                width: `${layout.needsYouRect.width}px`,
                height: `${layout.needsYouRect.height}px`,
              }}
              data-highlighted={effectiveFocusedId === "owner" ? "true" : "false"}
              data-pinned={pinnedSkeletonId === "owner" ? "true" : "false"}
              aria-pressed={pinnedSkeletonId === "owner"}
              onMouseEnter={() => {
                hoveredFromMarkerRef.current = true;
                onHoverSkeleton?.("owner");
              }}
              onMouseLeave={() => {
                hoveredFromMarkerRef.current = false;
                onHoverSkeleton?.(null);
              }}
              onFocus={() => {
                needsYouFocusedRef.current = true;
                hoveredFromMarkerRef.current = true;
                onHoverSkeleton?.("owner");
              }}
              onBlur={() => {
                needsYouFocusedRef.current = false;
                hoveredFromMarkerRef.current = false;
                onHoverSkeleton?.(null);
              }}
              onClick={() => onPinSkeleton?.("owner")}
              className={`absolute z-10 inline-flex items-center justify-center gap-1.5 rounded-full px-3 py-1 text-xs font-bold border whitespace-nowrap cursor-pointer focus-visible:outline-2 focus-visible:outline-[var(--focus-ring)] ${
                reducedMotion ? "" : "transition-colors crypt-card-interactive"
              } ${
                waitingCount > 0
                  ? "border-[var(--arcane-amber-border)] bg-[var(--arcane-amber-dim)] text-[var(--state-wait-fg)]"
                  : "border-white/15 bg-[var(--bg-slab)] text-ash"
              } ${effectiveFocusedId === "owner" ? "ring-2 ring-[var(--candle-flame)]" : ""}`.trim()}
            >
              <span>Needs you</span>
              {waitingCount > 0 && (
                <span className="font-mono t-num">({waitingCount})</span>
              )}
            </button>
          )}

          {/* Centre Altar */}
          <div
            data-testid="crypt-altar-slot"
            style={{
              left: `${layout.altarRect.x}px`,
              top: `${layout.altarRect.y}px`,
              width: `${layout.altarRect.width}px`,
              height: `${layout.altarRect.height}px`,
            }}
            data-pinned={pinnedSkeletonId === "necromancer" ? "true" : "false"}
            onClick={() => onPinSkeleton?.("necromancer")}
            onKeyDown={(e) => {
              if (e.target !== e.currentTarget && (e.target as HTMLElement | null)?.tagName === "BUTTON") {
                return;
              }
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                // Ignore auto-repeat: holding Enter/Space must not flicker the pin.
                if (e.repeat) return;
                onPinSkeleton?.("necromancer");
              }
            }}
            className={`absolute z-10 flex items-center justify-center cursor-pointer rounded-full ${
              pinnedSkeletonId === "necromancer"
                ? "ring-2 ring-[var(--candle-flame)]/60"
                : ""
            }`.trim()}
          >
            <Altar
              altar={map.altar}
              necromancerState={map.roster.pinned.mascotState}
              bump={altarBumpKey > 0}
              bumpKey={altarBumpKey}
              reducedMotion={reducedMotion}
              highlighted={necromancerHighlighted}
              className="w-full h-full"
              onHover={onHoverSkeleton}
            />
            <button
              type="button"
              data-testid="crypt-altar-pin-btn"
              aria-pressed={pinnedSkeletonId === "necromancer"}
              aria-label={
                pinnedSkeletonId === "necromancer"
                  ? "Unpin Altar (Necromancer)"
                  : "Pin Altar (Necromancer)"
              }
              onFocus={() => onHoverSkeleton?.("necromancer")}
              onBlur={() => onHoverSkeleton?.(null)}
              onKeyDown={(e) => {
                // Enter synthesizes a click on every keydown, so holding the key
                // on this focused button would flicker the pin. Swallow the
                // auto-repeat keydowns before they can emit those clicks.
                if ((e.key === "Enter" || e.key === " ") && e.repeat) {
                  e.preventDefault();
                }
              }}
              onClick={(e) => {
                e.stopPropagation();
                onPinSkeleton?.("necromancer");
              }}
              className="sr-only focus:not-sr-only focus:absolute focus:-bottom-7 focus:left-1/2 focus:-translate-x-1/2 focus:z-20 crypt-btn-ghost crypt-btn-sm whitespace-nowrap"
            >
              {pinnedSkeletonId === "necromancer" ? "Unpin Altar" : "Pin Altar"}
            </button>
          </div>

          {/* Task & Staff plots */}
          {layout.plots.map((placed) => {
            const hasResidents = placed.plot.residents.length > 0;
            const isPlotPinned =
              pinnedSkeletonId !== null &&
              placed.plot.residents.some(
                (r) =>
                  r.id === pinnedSkeletonId ||
                  r.skeletonId === pinnedSkeletonId
              );
            return (
              <div
                key={placed.plot.id}
                data-testid={`crypt-plot-slot-${placed.plot.id}`}
                style={{
                  left: `${placed.rect.x}px`,
                  top: `${placed.rect.y}px`,
                  width: `${placed.rect.width}px`,
                  height: `${placed.rect.height}px`,
                }}
                data-pinned={isPlotPinned ? "true" : "false"}
                onClick={
                  hasResidents
                    ? (e) => {
                        const target = e.target as HTMLElement | null;
                        const residentEl =
                          target && typeof target.closest === "function"
                            ? target.closest("[data-resident-id]")
                            : null;
                        const residentId =
                          residentEl?.getAttribute("data-resident-id") ?? null;
                        const pinTarget = resolvePlotClickTargetId(
                          placed.plot,
                          residentId
                        );
                        if (pinTarget) {
                          onPinSkeleton?.(pinTarget);
                        }
                      }
                    : undefined
                }
                className={`absolute z-10 ${
                  hasResidents ? "cursor-pointer" : ""
                } ${
                  hasResidents && !reducedMotion ? "crypt-card-interactive" : ""
                } ${
                  isPlotPinned
                    ? "rounded-2xl ring-2 ring-[var(--candle-flame)]/50"
                    : ""
                }`.trim()}
              >
                <CryptPlotCard
                  plot={placed.plot}
                  large={placed.large}
                  compact={placed.compact}
                  width={placed.rect.width}
                  height={placed.rect.height}
                  hoveredSkeletonId={effectiveFocusedId}
                  pinnedSkeletonId={pinnedSkeletonId}
                  brieflyWorkingId={brieflyWorkingId}
                  mergeDraw={recentlyMergedPlotIds?.has(placed.plot.id) ?? false}
                  reducedMotion={reducedMotion}
                  onHoverSkeleton={onHoverSkeleton}
                />
              </div>
            );
          })}
    </div>
  );

  return (
    <section
      ref={sectionRef}
      data-testid="crypt-map"
      aria-label="Crypt task and resident map"
      tabIndex={-1}
      className="crypt-panel p-4 flex flex-col gap-3 h-[480px] sm:h-[520px] lg:h-full min-h-0 overflow-hidden focus:outline-none"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 min-h-[34px]">
        <div className="min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <h3 className="font-mono text-sm font-bold text-bone">
              Crypt map
            </h3>
            {showPinHint && (
              <span
                data-testid="replay-stage-pin-hint"
                tabIndex={0}
                role="note"
                title="Click a resident, plot, node, or roster row to pin focus"
                aria-label="Click a resident, plot, node, or roster row to pin focus"
                className="inline-flex items-center justify-center w-5 h-5 rounded-full border border-white/15 bg-[var(--bg-recessed)] text-xs font-mono text-ash hover:text-bone hover:border-white/30 cursor-help focus-visible:outline-2 focus-visible:outline-[var(--focus-ring)]"
              >
                ?
              </span>
            )}
            {introNotice && (
              <span className="text-xs font-mono text-[var(--state-wait-fg)]">
                {introNotice}
              </span>
            )}
          </div>
          <p className="text-xs text-ash truncate">
            Task plots, active residents, and live handoffs around the Altar.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 min-w-0 max-w-full">
          {headerPinSlot}
          {(overflowsWell || fitToView) && (
            <button
              type="button"
              data-testid="crypt-map-fit-toggle"
              aria-pressed={fitToView}
              onClick={() => setFitToView((prev) => !prev)}
              className="crypt-btn-ghost crypt-btn-sm rounded-md py-0.5 leading-tight whitespace-nowrap"
            >
              {fitToView ? "100%" : "Fit map"}
            </button>
          )}
          <span className="font-mono text-xs text-parchment t-num whitespace-nowrap">
            {(() => {
              const n = map.plots.filter((p) => p.kind === "task").length;
              return `${n} ${n === 1 ? "task" : "tasks"}`;
            })()}
          </span>
        </div>
      </div>

      <div className="crypt-well relative w-full flex-1 min-h-0 overflow-hidden flex flex-col">
        <div
          ref={wellRef}
          onScroll={handleWellScroll}
          className={`w-full flex-1 min-h-0 ${
            fitToView
              ? fitOverflows
                ? "overflow-auto flex items-start justify-start p-2"
                : "overflow-hidden flex items-center justify-center p-2"
              : "overflow-auto"
          }`}
        >
          {fitToView && fitScale < 1 ? (
            <div
              className="relative shrink-0"
              style={{
                width: `${Math.round(layout.width * fitScale)}px`,
                height: `${Math.round(layout.height * fitScale)}px`,
              }}
            >
              {canvasElement}
            </div>
          ) : (
            <div className="min-h-full min-w-full w-max flex items-center justify-center p-2">
              {canvasElement}
            </div>
          )}
        </div>

        {canScrollDown && (
          <div
            data-testid="crypt-map-scroll-cue"
            className="pointer-events-none absolute inset-x-0 bottom-0 h-11 bg-gradient-to-t from-[var(--bg-recessed)] via-[var(--bg-recessed)]/85 to-transparent flex items-end justify-center pb-1.5 z-20"
          >
            <span className="px-2.5 py-0.5 rounded-full border border-[var(--border-engraved)] bg-[var(--bg-slab)] text-xs font-mono text-parchment">
              Scroll map for more ↓
            </span>
          </div>
        )}
      </div>

      <CryptLegend />
    </section>
  );
}
