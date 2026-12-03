"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import type {
  ChannelEdge,
  ChannelEdgeKind,
  ChannelGraph as ChannelGraphModel,
  ChannelNode,
  CryptPulse,
} from "@/lib/ui/crypt-map-model";
import {
  layoutChannelNodes,
  placeLabels,
  routeEdge,
  type Point2D,
  type Rect,
} from "@/lib/ui/replay-layout";
import { Mascot } from "@/components/ui/Mascot";
import { ChannelLegend } from "./ChannelLegend";

export interface ChannelGraphProps {
  graph: ChannelGraphModel;
  pulse?: CryptPulse | null;
  pulseKey?: number;
  hoveredSkeletonId?: string | null;
  pinnedSkeletonId?: string | null;
  onHoverSkeleton?: (skeletonId: string | null) => void;
  onPinSkeleton?: (skeletonId: string | null) => void;
  reducedMotion?: boolean;
  hideRetired?: boolean;
  defaultHideRetired?: boolean;
  onHideRetiredChange?: (hide: boolean) => void;
  showCc?: boolean;
  defaultShowCc?: boolean;
  onShowCcChange?: (show: boolean) => void;
  showAllCounts?: boolean;
  defaultShowAllCounts?: boolean;
  onShowAllCountsChange?: (show: boolean) => void;
}

const DEFAULT_CHANNEL_WIDTH = 620;
const MIN_CHANNEL_HEIGHT = 400;

export function edgeStrokeWidth(count: number, kind?: ChannelEdgeKind): number {
  const safeCount = Math.max(1, Number.isFinite(count) ? count : 1);
  const scaled = Math.min(6, 1 + Math.log2(safeCount) * 1.25);
  const rounded = Number(scaled.toFixed(2));
  if (kind === "denied") {
    return Math.min(2, rounded);
  }
  return rounded;
}

export function filterChannelGraph(
  graph: ChannelGraphModel,
  options: { hideRetired: boolean; showCc: boolean }
): { nodes: ChannelNode[]; edges: ChannelEdge[] } {
  const nodes = options.hideRetired
    ? graph.nodes.filter((n) => !n.retired)
    : graph.nodes;
  const visibleIds = new Set(nodes.map((n) => n.id));
  const edges = graph.edges.filter((e) => {
    if (!visibleIds.has(e.from) || !visibleIds.has(e.to)) return false;
    if (!options.showCc && e.kind === "cc") return false;
    return true;
  });
  return { nodes, edges };
}

function edgeColor(kind: ChannelEdgeKind): string {
  switch (kind) {
    case "dispatch":
    case "merged":
      return "#9046ff";
    case "verdict":
    case "approved":
      return "#10b981";
    case "ask":
    case "approval":
    case "answer":
      return "#f59e0b";
    case "denied":
      return "#f43f5e";
    case "cc":
      return "#94a3b8";
    case "message":
    default:
      return "#cbd5e1";
  }
}

function edgeMarkerUrl(kind: ChannelEdgeKind, isCurrent: boolean): string {
  if (isCurrent) return "url(#ch-arrow-current)";
  switch (kind) {
    case "dispatch":
    case "merged":
      return "url(#ch-arrow-purple)";
    case "verdict":
    case "approved":
      return "url(#ch-arrow-emerald)";
    case "ask":
    case "approval":
    case "answer":
      return "url(#ch-arrow-amber)";
    case "denied":
      return "url(#ch-arrow-crimson)";
    case "cc":
      return "url(#ch-arrow-slate)";
    case "message":
    default:
      return "url(#ch-arrow-light)";
  }
}

function quadPoint(p0: Point2D, p1: Point2D, p2: Point2D, t: number): Point2D {
  const mt = 1 - t;
  return {
    x: mt * mt * p0.x + 2 * mt * t * p1.x + t * t * p2.x,
    y: mt * mt * p0.y + 2 * mt * t * p1.y + t * t * p2.y,
  };
}

function serializeSvgForExport(
  svgEl: SVGSVGElement,
  width: number,
  height: number
): string {
  const clone = svgEl.cloneNode(true) as SVGSVGElement;
  clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  clone.setAttribute("width", String(width));
  clone.setAttribute("height", String(height));

  const bg = document.createElementNS("http://www.w3.org/2000/svg", "rect");
  bg.setAttribute("x", "0");
  bg.setAttribute("y", "0");
  bg.setAttribute("width", String(width));
  bg.setAttribute("height", String(height));
  bg.setAttribute("fill", "#060608");
  clone.insertBefore(bg, clone.firstChild);

  const serializer = new XMLSerializer();
  let source = serializer.serializeToString(clone);
  const replacements: Record<string, string> = {
    "var(--bg-recessed)": "#060608",
    "var(--bg-slab)": "#13141a",
    "var(--fg-bone)": "#f1ece2",
    "var(--fg-parchment)": "#d9d2c5",
    "var(--fg-ash)": "#aea89e",
    "var(--kiro-purple)": "#9046ff",
    "var(--kiro-purple-soft)": "rgba(144, 70, 255, 0.14)",
    "var(--arcane-amber)": "#f59e0b",
    "var(--crimson-seal)": "#f43f5e",
    "var(--candle-flame)": "#ffb347",
    "var(--state-risen)": "#10b981",
  };
  for (const [token, val] of Object.entries(replacements)) {
    source = source.split(token).join(val);
  }
  return source;
}

function triggerDownload(url: string, filename: string) {
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
}

export function ChannelGraph({
  graph,
  pulse = null,
  pulseKey = 0,
  hoveredSkeletonId = null,
  pinnedSkeletonId = null,
  onHoverSkeleton,
  onPinSkeleton,
  reducedMotion = false,
  hideRetired: controlledHideRetired,
  defaultHideRetired = false,
  onHideRetiredChange,
  showCc: controlledShowCc,
  defaultShowCc = true,
  onShowCcChange,
  showAllCounts: controlledShowAllCounts,
  defaultShowAllCounts = false,
  onShowAllCountsChange,
}: ChannelGraphProps) {
  const [internalHideRetired, setInternalHideRetired] =
    useState(defaultHideRetired);
  const [internalShowCc, setInternalShowCc] = useState(defaultShowCc);
  const [internalShowAllCounts, setInternalShowAllCounts] =
    useState(defaultShowAllCounts);
  const [pulseProgress, setPulseProgress] = useState<number | null>(null);
  const [measuredWidth, setMeasuredWidth] = useState<number>(DEFAULT_CHANNEL_WIDTH);
  const [measuredHeight, setMeasuredHeight] = useState<number>(MIN_CHANNEL_HEIGHT);
  const [zoom, setZoom] = useState<number>(1);
  const wellRef = useRef<HTMLDivElement | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);

  useEffect(() => {
    const el = wellRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const update = () => {
      const w = Math.floor(el.clientWidth - 16);
      const h = Math.floor(el.clientHeight - 16);
      if (w > 0) {
        setMeasuredWidth(Math.max(460, w));
      }
      if (h > 0) {
        setMeasuredHeight(Math.max(320, h));
      }
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const hideRetired = controlledHideRetired ?? internalHideRetired;
  const showCc = controlledShowCc ?? internalShowCc;
  const showAllCounts = controlledShowAllCounts ?? internalShowAllCounts;

  const setHideRetired = (next: boolean) => {
    setInternalHideRetired(next);
    onHideRetiredChange?.(next);
  };

  const setShowCc = (next: boolean) => {
    setInternalShowCc(next);
    onShowCcChange?.(next);
  };

  const setShowAllCounts = (next: boolean) => {
    setInternalShowAllCounts(next);
    onShowAllCountsChange?.(next);
  };

  const filtered = useMemo(
    () => filterChannelGraph(graph, { hideRetired, showCc }),
    [graph, hideRetired, showCc]
  );

  const layout = useMemo(
    () =>
      layoutChannelNodes(filtered.nodes, {
        width: measuredWidth,
        height: measuredHeight,
      }),
    [filtered.nodes, measuredWidth, measuredHeight]
  );

  const nodeRects = useMemo(() => {
    const map = new Map<string, Rect>();
    for (const placed of layout.nodes) {
      map.set(placed.node.id, placed.rect);
    }
    return map;
  }, [layout.nodes]);

  const renderedEdges = useMemo(() => {
    interface UnderlyingEdge {
      edge: ChannelEdge;
      geom: ReturnType<typeof routeEdge>;
      isCurrent: boolean;
      labelRect: Rect;
    }
    interface AggregatedEdge {
      from: string;
      to: string;
      total: number;
      kinds: ChannelEdgeKind[];
      firstSeq: number;
      lastSeq: number;
      isCurrent: boolean;
      geom: ReturnType<typeof routeEdge>;
      labelRect: Rect;
      underlying: UnderlyingEdge[];
    }

    const ellipse = {
      cx: layout.cx,
      cy: layout.cy,
      rx: layout.rx,
      ry: layout.ry,
    };

    const isHubNode = (id: string): boolean =>
      id === "necromancer" || id === "owner";

    const hubFor = (from: string, to: string): "from" | "to" | null => {
      if (isHubNode(from) && from !== to) return "from";
      if (isHubNode(to) && from !== to) return "to";
      return null;
    };

    const groups = new Map<string, ChannelEdge[]>();
    for (const edge of filtered.edges) {
      if (!nodeRects.has(edge.from) || !nodeRects.has(edge.to)) continue;
      const key = `${edge.from}\u0000${edge.to}`;
      const list = groups.get(key);
      if (list) list.push(edge);
      else groups.set(key, [edge]);
    }

    const undirectedTotals = new Map<string, number>();
    for (const [key, list] of groups) {
      const [from, to] = key.split("\u0000");
      const pairKey = [from, to].sort().join("\u0000");
      undirectedTotals.set(pairKey, (undirectedTotals.get(pairKey) ?? 0) + 1);
    }

    const pairIndices = new Map<string, number>();
    const aggregated: AggregatedEdge[] = [];

    for (const [key, list] of groups) {
      const [from, to] = key.split("\u0000");
      const fromRect = nodeRects.get(from)!;
      const toRect = nodeRects.get(to)!;

      const pairKey = [from, to].sort().join("\u0000");
      const parallelIndex = pairIndices.get(pairKey) ?? 0;
      pairIndices.set(pairKey, parallelIndex + 1);
      const parallelCount = undirectedTotals.get(pairKey) ?? 1;

      const hub = hubFor(from, to);
      const geom = routeEdge(fromRect, toRect, {
        parallelIndex,
        parallelCount,
        ellipse,
        hub,
      });

      const underlying: UnderlyingEdge[] = list.map((edge) => {
        const isCurrent =
          graph.current !== null &&
          graph.current.from === edge.from &&
          graph.current.to === edge.to &&
          graph.current.kind === edge.kind;
        const digits = String(edge.count).length;
        const size = { width: Math.max(24, digits * 8 + 12), height: 20 };
        return {
          edge,
          geom,
          isCurrent,
          labelRect: { x: 0, y: 0, ...size },
        };
      });

      const total = list.reduce((sum, edge) => sum + edge.count, 0);
      const firstSeq = Math.min(...list.map((edge) => edge.firstSeq));
      const lastSeq = Math.max(...list.map((edge) => edge.lastSeq));
      const isCurrent = underlying.some((u) => u.isCurrent);
      const digits = String(total).length;
      const chipWidth = Math.max(28, digits * 8 + 20 + list.length * 8);

      aggregated.push({
        from,
        to,
        total,
        kinds: list.map((edge) => edge.kind),
        firstSeq,
        lastSeq,
        isCurrent,
        geom,
        labelRect: { x: 0, y: 0, width: chipWidth, height: 20 },
        underlying,
      });
    }

    const obstacleRects = layout.nodes.map((n) => n.rect);
    const labelRects = placeLabels(
      aggregated.map((edge) => edge.geom.labelAnchor),
      aggregated.map((edge) => ({
        width: edge.labelRect.width,
        height: edge.labelRect.height,
      })),
      obstacleRects,
      { width: layout.width, height: layout.height }
    );

    return aggregated.map((edge, idx) => ({
      ...edge,
      labelRect: labelRects[idx],
      underlying: edge.underlying.map((u) => ({
        ...u,
        labelRect: labelRects[idx],
      })),
    }));
  }, [filtered.edges, nodeRects, layout, graph.current]);

  const currentHop = graph.current;
  const focusCandidate =
    hoveredSkeletonId !== null && hoveredSkeletonId !== undefined
      ? hoveredSkeletonId
      : pinnedSkeletonId !== null && pinnedSkeletonId !== undefined
      ? pinnedSkeletonId
      : null;
  // Only dim by focus when the focused node is actually rendered: a pin on a
  // node hidden by "Hide retired" must not dim every visible edge to black.
  const renderedNodeIds = new Set(filtered.nodes.map((n) => n.id));
  const focusedNodeId =
    focusCandidate !== null && renderedNodeIds.has(focusCandidate)
      ? focusCandidate
      : null;

  function isEdgeFocused(from: string, to: string): boolean {
    if (focusedNodeId !== null) {
      return from === focusedNodeId || to === focusedNodeId;
    }
    if (currentHop !== null) {
      return from === currentHop.from && to === currentHop.to;
    }
    return true;
  }

  const pulseGeom = useMemo(() => {
    if (!pulse) return null;
    if (!showCc && pulse.channel.kind === "cc") return null;
    for (const re of renderedEdges) {
      const match = re.underlying.find(
        (u) =>
          u.edge.from === pulse.channel.from &&
          u.edge.to === pulse.channel.to &&
          u.edge.kind === pulse.channel.kind
      );
      if (match) return match.geom;
    }
    const fromRect = nodeRects.get(pulse.channel.from);
    const toRect = nodeRects.get(pulse.channel.to);
    if (!fromRect || !toRect) return null;
    return routeEdge(fromRect, toRect, { parallelIndex: 0, parallelCount: 1 });
  }, [pulse, showCc, renderedEdges, nodeRects]);

  useEffect(() => {
    if (reducedMotion || !pulse || !pulseGeom || pulseKey <= 0) {
      setPulseProgress(null);
      return;
    }
    let rafId = 0;
    let start: number | null = null;
    const duration = 450;
    setPulseProgress(0);

    const step = (ts: number) => {
      if (start === null) start = ts;
      const t = Math.min(1, (ts - start) / duration);
      setPulseProgress(t);
      if (t < 1) {
        rafId = requestAnimationFrame(step);
      } else {
        setPulseProgress(null);
      }
    };
    rafId = requestAnimationFrame(step);
    return () => cancelAnimationFrame(rafId);
  }, [reducedMotion, pulse?.seq, pulseKey, pulseGeom]);

  const pulsePoint =
    pulseProgress !== null && pulseGeom
      ? quadPoint(pulseGeom.start, pulseGeom.ctrl, pulseGeom.end, pulseProgress)
      : null;

  function handleExportSvg() {
    if (!svgRef.current) return;
    const source = serializeSvgForExport(svgRef.current, layout.width, layout.height);
    const blob = new Blob([source], { type: "image/svg+xml;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    triggerDownload(url, "channel-graph.svg");
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function handleExportPng() {
    if (!svgRef.current) return;
    const source = serializeSvgForExport(svgRef.current, layout.width, layout.height);
    const svgBlob = new Blob([source], { type: "image/svg+xml;charset=utf-8" });
    const svgUrl = URL.createObjectURL(svgBlob);
    const img = new Image();
    img.onload = () => {
      const scale = 2;
      const canvas = document.createElement("canvas");
      canvas.width = layout.width * scale;
      canvas.height = layout.height * scale;
      const ctx = canvas.getContext("2d");
      if (ctx) {
        ctx.fillStyle = "#060608";
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        canvas.toBlob((pngBlob) => {
          if (pngBlob) {
            const pngUrl = URL.createObjectURL(pngBlob);
            triggerDownload(pngUrl, "channel-graph.png");
            setTimeout(() => URL.revokeObjectURL(pngUrl), 1000);
          }
        }, "image/png");
      }
      URL.revokeObjectURL(svgUrl);
    };
    img.onerror = () => {
      URL.revokeObjectURL(svgUrl);
    };
    img.src = svgUrl;
  }

  return (
    <section
      data-testid="channel-graph"
      aria-label="Communication channel graph"
      className="crypt-panel p-4 flex flex-col gap-3 h-[480px] sm:h-[520px] lg:h-full min-h-0 overflow-hidden"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="font-mono text-sm font-bold text-bone">
            Channels
          </h3>
          <p className="text-xs text-ash">
            Directed message, ask, approval, and verdict counts.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <div
            role="group"
            aria-label="Channel graph zoom"
            className="inline-flex items-center rounded-md border border-white/15 bg-[var(--bg-recessed)] overflow-hidden"
          >
            <button
              type="button"
              data-testid="channel-zoom-out"
              aria-label="Zoom out channel graph"
              disabled={zoom <= 1}
              onClick={() => setZoom((z) => Math.max(1, Number((z - 0.5).toFixed(1))))}
              className="px-2 py-1 text-xs font-mono text-ash hover:text-bone disabled:opacity-45 cursor-pointer disabled:cursor-not-allowed"
            >
              -
            </button>
            <button
              type="button"
              data-testid="channel-zoom-fit"
              aria-label="Fit channel graph to panel"
              onClick={() => setZoom(1)}
              className="px-2 py-1 text-xs font-mono text-parchment hover:text-bone border-x border-white/10 cursor-pointer whitespace-nowrap"
            >
              {zoom === 1 ? "Fit" : `${Math.round(zoom * 100)}%`}
            </button>
            <button
              type="button"
              data-testid="channel-zoom-in"
              aria-label="Zoom in channel graph"
              disabled={zoom >= 2.5}
              onClick={() => setZoom((z) => Math.min(2.5, Number((z + 0.5).toFixed(1))))}
              className="px-2 py-1 text-xs font-mono text-ash hover:text-bone disabled:opacity-45 cursor-pointer disabled:cursor-not-allowed"
            >
              +
            </button>
          </div>

          <button
            type="button"
            data-testid="channel-toggle-hide-retired"
            aria-pressed={hideRetired}
            onClick={() => setHideRetired(!hideRetired)}
            className={`crypt-btn-ghost crypt-btn-sm rounded-md text-xs font-semibold ${
              reducedMotion ? "transition-none" : "transition-colors"
            } ${
              hideRetired
                ? "bg-[var(--kiro-purple-soft)] border-[var(--kiro-purple)] text-bone"
                : "bg-[var(--bg-recessed)] border-white/15 text-ash hover:text-bone"
            }`.trim()}
          >
            Hide retired
          </button>

          <button
            type="button"
            data-testid="channel-toggle-show-cc"
            aria-pressed={showCc}
            onClick={() => setShowCc(!showCc)}
            className={`crypt-btn-ghost crypt-btn-sm rounded-md text-xs font-semibold ${
              reducedMotion ? "transition-none" : "transition-colors"
            } ${
              showCc
                ? "bg-[var(--kiro-purple-soft)] border-[var(--kiro-purple)] text-bone"
                : "bg-[var(--bg-recessed)] border-white/15 text-ash hover:text-bone"
            }`.trim()}
          >
            Show cc
          </button>

          <button
            type="button"
            data-testid="channel-toggle-show-all-counts"
            aria-pressed={showAllCounts}
            onClick={() => setShowAllCounts(!showAllCounts)}
            className={`crypt-btn-ghost crypt-btn-sm rounded-md text-xs font-semibold ${
              reducedMotion ? "transition-none" : "transition-colors"
            } ${
              showAllCounts
                ? "bg-[var(--kiro-purple-soft)] border-[var(--kiro-purple)] text-bone"
                : "bg-[var(--bg-recessed)] border-white/15 text-ash hover:text-bone"
            }`.trim()}
          >
            Show all counts
          </button>

          <button
            type="button"
            data-testid="channel-export-svg"
            onClick={handleExportSvg}
            className="crypt-btn-ghost crypt-btn-sm"
          >
            Export SVG
          </button>

          <button
            type="button"
            data-testid="channel-export-png"
            onClick={handleExportPng}
            className="crypt-btn-ghost crypt-btn-sm"
          >
            Export PNG
          </button>
        </div>
      </div>

      <div
        ref={wellRef}
        className={`crypt-well relative w-full flex-1 min-h-0 flex p-2 ${
          zoom > 1
            ? "items-start justify-start overflow-auto"
            : "items-center justify-center overflow-hidden"
        }`}
      >
        <svg
          ref={svgRef}
          width={layout.width}
          height={layout.height}
          viewBox={`0 0 ${layout.width} ${layout.height}`}
          preserveAspectRatio="xMidYMid meet"
          role="group"
          aria-label="Channel graph between Necromancer, skeletons, Warden, and You"
          className={
            zoom > 1
              ? "block shrink-0"
              : "block w-full h-full max-w-full max-h-full"
          }
          style={
            zoom > 1
              ? {
                  width: `${Math.round(layout.width * zoom)}px`,
                  height: `${Math.round(layout.height * zoom)}px`,
                }
              : undefined
          }
        >
          <defs>
            {[
              { id: "ch-arrow-purple", fill: "#9046ff" },
              { id: "ch-arrow-emerald", fill: "#10b981" },
              { id: "ch-arrow-amber", fill: "#f59e0b" },
              { id: "ch-arrow-crimson", fill: "#f43f5e" },
              { id: "ch-arrow-slate", fill: "#94a3b8" },
              { id: "ch-arrow-light", fill: "#cbd5e1" },
              { id: "ch-arrow-current", fill: "#f1ece2" },
            ].map((m) => (
              <marker
                key={m.id}
                id={m.id}
                viewBox="0 0 10 10"
                refX="9"
                refY="5"
                markerWidth="5.5"
                markerHeight="5.5"
                orient="auto-start-reverse"
              >
                <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill={m.fill} />
              </marker>
            ))}
          </defs>

          {/* Subtle ellipse guides */}
          <ellipse
            cx={layout.cx}
            cy={layout.cy}
            rx={layout.rx}
            ry={layout.ry}
            fill="none"
            stroke="rgba(241, 236, 226, 0.06)"
            strokeDasharray="4 6"
          />
          {layout.innerRx && layout.innerRy && (
            <ellipse
              cx={layout.cx}
              cy={layout.cy}
              rx={layout.innerRx}
              ry={layout.innerRy}
              fill="none"
              stroke="rgba(241, 236, 226, 0.05)"
              strokeDasharray="3 6"
            />
          )}

          {/* Aggregated directed curves: one per (from, to) with per-kind markers */}
          {renderedEdges.map((agg) => {
            const focused = isEdgeFocused(agg.from, agg.to);
            const opacity = focused ? 1 : 0.25;
            const width = edgeStrokeWidth(agg.total);
            const primaryKind = agg.underlying.find((u) => u.isCurrent)?.edge.kind ??
              agg.underlying[0]?.edge.kind ??
              "message";
            const stroke = agg.isCurrent ? "#f1ece2" : edgeColor(primaryKind);
            const markerId = edgeMarkerUrl(primaryKind, agg.isCurrent);
            const titleText = `${agg.from} -> ${agg.to}: ${agg.underlying
              .map(
                (u) =>
                  `${u.edge.kind} x${u.edge.count} (#${u.edge.firstSeq}..#${u.edge.lastSeq})`
              )
              .join(", ")}`;

            return (
              <g
                key={`agg-${agg.from}-${agg.to}`}
                data-testid={`channel-edge-agg-${agg.from}-${agg.to}`}
                data-edge-total={agg.total}
                data-edge-from={agg.from}
                data-edge-to={agg.to}
                data-focused={focused ? "true" : "false"}
                opacity={opacity}
                style={reducedMotion ? undefined : { transition: "opacity 150ms ease" }}
              >
                <title>{titleText}</title>

                {agg.isCurrent && (
                  <path
                    d={agg.geom.d}
                    fill="none"
                    stroke="#060608"
                    strokeWidth={Math.max(width + 4, 6)}
                    strokeLinecap="round"
                  />
                )}

                <path
                  d={agg.geom.d}
                  fill="none"
                  stroke={stroke}
                  strokeWidth={agg.isCurrent ? Math.max(width + 1.5, 3.2) : width}
                  strokeLinecap="round"
                  markerEnd={markerId}
                />

                {agg.underlying.map((u) => (
                  <g
                    key={`under-${u.edge.from}-${u.edge.to}-${u.edge.kind}`}
                    data-testid={`channel-edge-${u.edge.from}-${u.edge.to}-${u.edge.kind}`}
                    data-edge-kind={u.edge.kind}
                    data-edge-count={u.edge.count}
                    data-edge-width={edgeStrokeWidth(u.edge.count, u.edge.kind)}
                    data-current-edge={u.isCurrent ? "true" : "false"}
                  />
                ))}

                {agg.isCurrent && (
                  <>
                    <circle
                      cx={agg.geom.start.x}
                      cy={agg.geom.start.y}
                      r={4}
                      fill="#060608"
                      stroke="#f1ece2"
                      strokeWidth={2}
                    />
                    <circle
                      cx={agg.geom.end.x}
                      cy={agg.geom.end.y}
                      r={4}
                      fill="#060608"
                      stroke="#f1ece2"
                      strokeWidth={2}
                    />
                  </>
                )}
              </g>
            );
          })}

          {/* Count chips (one per aggregated edge, drawn above the curves) */}
          {renderedEdges.map((agg) => {
            const focused = isEdgeFocused(agg.from, agg.to);
            const showChip = focused && (showAllCounts || agg.total > 1);
            const labelRect = agg.labelRect;
            const dots = agg.kinds.slice(0, 4);
            const extra = agg.kinds.length - dots.length;

            return (
              <g
                key={`label-${agg.from}-${agg.to}`}
                data-testid={`channel-edge-label-${agg.from}-${agg.to}`}
                data-label-x={labelRect.x}
                data-label-y={labelRect.y}
                data-label-width={labelRect.width}
                data-label-height={labelRect.height}
                data-label-total={agg.total}
                data-label-shown={showChip ? "true" : "false"}
                transform={`translate(${labelRect.x}, ${labelRect.y})`}
                opacity={showChip ? 1 : 0}
                style={{ pointerEvents: "none" }}
                aria-hidden={showChip ? undefined : "true"}
              >
                <rect
                  x={0}
                  y={0}
                  width={labelRect.width}
                  height={labelRect.height}
                  rx={6}
                  fill="var(--bg-slab)"
                  stroke={agg.isCurrent ? "#f1ece2" : "rgba(241,236,226,0.28)"}
                  strokeWidth={1}
                />
                <text
                  x={10}
                  y={14}
                  textAnchor="start"
                  fontSize={12}
                  fontWeight={700}
                  fontFamily="var(--font-mono-stack)"
                  fill="#f1ece2"
                >
                  {agg.total}
                </text>
                {dots.map((kind, dotIdx) => (
                  <circle
                    key={`dot-${kind}-${dotIdx}`}
                    cx={labelRect.width - 10 - (dots.length - 1 - dotIdx) * 8}
                    cy={labelRect.height / 2}
                    r={3}
                    fill={edgeColor(kind)}
                  />
                ))}
                {extra > 0 && (
                  <text
                    x={labelRect.width - 4}
                    y={14}
                    textAnchor="end"
                    fontSize={12}
                    fontWeight={700}
                    fontFamily="var(--font-mono-stack)"
                    fill="#aea89e"
                  >
                    {`+${extra}`}
                  </text>
                )}
              </g>
            );
          })}

          {/* Pulse dot along current channel hop */}
          {pulsePoint && !reducedMotion && (
            <g data-testid="channel-pulse-dot" className="crypt-pulse-dot">
              <circle
                cx={pulsePoint.x}
                cy={pulsePoint.y}
                r={7}
                fill="#9046ff"
                opacity={0.45}
              />
              <circle
                cx={pulsePoint.x}
                cy={pulsePoint.y}
                r={4}
                fill="#ffffff"
                stroke="#9046ff"
                strokeWidth={1.5}
              />
            </g>
          )}

          {/* Pill nodes (rendered last so they sit above edges and labels) */}
          {layout.nodes.map(({ node, rect, fullLabel, displayLabel }) => {
            const isHighlighted =
              focusedNodeId !== null && focusedNodeId === node.id;
            const isPinned =
              pinnedSkeletonId !== null && pinnedSkeletonId === node.id;
            const isDimmed = focusedNodeId !== null && !isHighlighted;
            const dash = !node.interacted
              ? "2 3"
              : node.retired
              ? "4 3"
              : undefined;
            const stroke = isHighlighted
              ? "#ffb347"
              : isDimmed
              ? "rgba(241, 236, 226, 0.16)"
              : node.retired
              ? "#4b5563"
              : node.id === "necromancer"
              ? "#9046ff"
              : node.id === "owner"
              ? "#f59e0b"
              : "rgba(241, 236, 226, 0.35)";

            // Keep dimmed node text at WCAG AA >= 4.5:1 against #13141a/#0e0f13
            // (never lower <g> opacity); retired nodes stay readable without strike-through.
            const textFill = node.retired
              ? "#b8b2a8"
              : isDimmed
              ? "#d9d2c5"
              : "#f1ece2";

            return (
              <g
                key={node.id}
                transform={`translate(${rect.x}, ${rect.y})`}
                data-testid={`channel-node-${node.id}`}
                data-node-id={node.id}
                data-node-x={rect.x}
                data-node-y={rect.y}
                data-node-width={rect.width}
                data-node-height={rect.height}
                data-retired={node.retired ? "true" : "false"}
                data-interacted={node.interacted ? "true" : "false"}
                data-highlighted={isHighlighted ? "true" : "false"}
                data-pinned={isPinned ? "true" : "false"}
                opacity={1}
                tabIndex={0}
                role="button"
                aria-pressed={isPinned}
                aria-label={`${
                  displayLabel !== fullLabel
                    ? `${displayLabel} — ${fullLabel}`
                    : fullLabel
                }${node.retired ? " (retired)" : ""}${
                  !node.interacted ? " (no edges yet)" : ""
                }${isPinned ? " (pinned)" : ""}`}
                onMouseEnter={() => onHoverSkeleton?.(node.id)}
                onMouseLeave={() => onHoverSkeleton?.(null)}
                onFocus={() => onHoverSkeleton?.(node.id)}
                onBlur={() => onHoverSkeleton?.(null)}
                onClick={() => onPinSkeleton?.(node.id)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    onPinSkeleton?.(node.id);
                  }
                }}
                style={{ cursor: "pointer" }}
              >
                <title>{fullLabel}</title>
                <rect
                  x={0}
                  y={0}
                  width={rect.width}
                  height={rect.height}
                  rx={20}
                  fill={isDimmed ? "#0e0f13" : "#13141a"}
                  stroke={stroke}
                  strokeWidth={isPinned ? 3 : isHighlighted ? 2.5 : 1.75}
                  strokeDasharray={dash}
                  style={
                    reducedMotion
                      ? undefined
                      : { transition: "stroke 150ms ease, fill 150ms ease" }
                  }
                />

                {node.role === "owner" ? (
                  <g transform="translate(10, 8)">
                    <circle
                      cx={12}
                      cy={12}
                      r={10}
                      fill="rgba(245, 158, 11, 0.16)"
                      stroke="#f59e0b"
                      strokeWidth={1.6}
                    />
                    <circle cx={12} cy={9.5} r={3.2} fill="#f1ece2" />
                    <path
                      d="M6.5 18C7.5 15 9.5 14 12 14C14.5 14 16.5 15 17.5 18"
                      fill="none"
                      stroke="#f1ece2"
                      strokeWidth={1.8}
                      strokeLinecap="round"
                    />
                  </g>
                ) : (
                  <svg x={8} y={6} width={28} height={28} viewBox="0 0 64 64">
                    <Mascot
                      role={node.role ?? "bonesetter"}
                      size={64}
                      state={node.retired ? "idle" : "working"}
                    />
                  </svg>
                )}

                <text
                  x={42}
                  y={24}
                  fontSize={12}
                  fontWeight={700}
                  fontFamily="var(--font-mono-stack)"
                  fill={textFill}
                >
                  {displayLabel}
                </text>
              </g>
            );
          })}
        </svg>
      </div>

      <ChannelLegend />
    </section>
  );
}
