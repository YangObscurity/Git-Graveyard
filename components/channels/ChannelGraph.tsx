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
  onHoverSkeleton?: (skeletonId: string | null) => void;
  reducedMotion?: boolean;
  hideRetired?: boolean;
  defaultHideRetired?: boolean;
  onHideRetiredChange?: (hide: boolean) => void;
  showCc?: boolean;
  defaultShowCc?: boolean;
  onShowCcChange?: (show: boolean) => void;
}

const DEFAULT_CHANNEL_WIDTH = 620;
const MIN_CHANNEL_HEIGHT = 460;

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
  onHoverSkeleton,
  reducedMotion = false,
  hideRetired: controlledHideRetired,
  defaultHideRetired = false,
  onHideRetiredChange,
  showCc: controlledShowCc,
  defaultShowCc = true,
  onShowCcChange,
}: ChannelGraphProps) {
  const [internalHideRetired, setInternalHideRetired] =
    useState(defaultHideRetired);
  const [internalShowCc, setInternalShowCc] = useState(defaultShowCc);
  const [pulseProgress, setPulseProgress] = useState<number | null>(null);
  const [measuredWidth, setMeasuredWidth] = useState<number>(DEFAULT_CHANNEL_WIDTH);
  const wellRef = useRef<HTMLDivElement | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);

  useEffect(() => {
    const el = wellRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const update = () => {
      const w = Math.floor(el.clientWidth - 16);
      if (w > 0) {
        setMeasuredWidth(Math.max(460, w));
      }
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const hideRetired = controlledHideRetired ?? internalHideRetired;
  const showCc = controlledShowCc ?? internalShowCc;

  const setHideRetired = (next: boolean) => {
    setInternalHideRetired(next);
    onHideRetiredChange?.(next);
  };

  const setShowCc = (next: boolean) => {
    setInternalShowCc(next);
    onShowCcChange?.(next);
  };

  const filtered = useMemo(
    () => filterChannelGraph(graph, { hideRetired, showCc }),
    [graph, hideRetired, showCc]
  );

  const layout = useMemo(
    () =>
      layoutChannelNodes(filtered.nodes, {
        width: measuredWidth,
        height: MIN_CHANNEL_HEIGHT,
      }),
    [filtered.nodes, measuredWidth]
  );

  const nodeRects = useMemo(() => {
    const map = new Map<string, Rect>();
    for (const placed of layout.nodes) {
      map.set(placed.node.id, placed.rect);
    }
    return map;
  }, [layout.nodes]);

  const renderedEdges = useMemo(() => {
    const resolved: Array<{
      edge: ChannelEdge;
      fromRect: Rect;
      toRect: Rect;
      pairKey: string;
    }> = [];

    for (const edge of filtered.edges) {
      const fromRect = nodeRects.get(edge.from);
      const toRect = nodeRects.get(edge.to);
      if (!fromRect || !toRect) continue;
      const pairKey = [edge.from, edge.to].sort().join("\u0000");
      resolved.push({ edge, fromRect, toRect, pairKey });
    }

    const pairTotals = new Map<string, number>();
    for (const item of resolved) {
      pairTotals.set(item.pairKey, (pairTotals.get(item.pairKey) ?? 0) + 1);
    }

    const pairIndices = new Map<string, number>();
    const routed = resolved.map((item) => {
      const parallelIndex = pairIndices.get(item.pairKey) ?? 0;
      pairIndices.set(item.pairKey, parallelIndex + 1);
      const parallelCount = pairTotals.get(item.pairKey) ?? 1;
      const geom = routeEdge(item.fromRect, item.toRect, {
        parallelIndex,
        parallelCount,
      });
      const isCurrent =
        graph.current !== null &&
        graph.current.from === item.edge.from &&
        graph.current.to === item.edge.to &&
        graph.current.kind === item.edge.kind;

      return { edge: item.edge, geom, isCurrent };
    });

    const anchors = routed.map((r) => r.geom.labelAnchor);
    const sizes = routed.map((r) => {
      const digits = String(r.edge.count).length;
      return { width: Math.max(24, digits * 8 + 12), height: 20 };
    });
    const obstacleRects = layout.nodes.map((n) => n.rect);
    const labelRects = placeLabels(anchors, sizes, obstacleRects, {
      width: layout.width,
      height: layout.height,
    });

    return routed.map((item, idx) => ({
      ...item,
      labelRect: labelRects[idx],
    }));
  }, [filtered.edges, nodeRects, layout, graph.current]);

  const pulseGeom = useMemo(() => {
    if (!pulse) return null;
    const match = renderedEdges.find(
      (re) =>
        re.edge.from === pulse.channel.from &&
        re.edge.to === pulse.channel.to &&
        re.edge.kind === pulse.channel.kind
    );
    if (match) return match.geom;
    const fromRect = nodeRects.get(pulse.channel.from);
    const toRect = nodeRects.get(pulse.channel.to);
    if (!fromRect || !toRect) return null;
    return routeEdge(fromRect, toRect, { parallelIndex: 0, parallelCount: 1 });
  }, [pulse, renderedEdges, nodeRects]);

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
      className="crypt-panel p-4 flex flex-col gap-3 h-full"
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

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            data-testid="channel-toggle-hide-retired"
            aria-pressed={hideRetired}
            onClick={() => setHideRetired(!hideRetired)}
            className={`px-2.5 py-1 rounded-md text-xs font-semibold border cursor-pointer focus-visible:outline-2 focus-visible:outline-[var(--focus-ring)] ${
              hideRetired
                ? "bg-[var(--kiro-purple-soft)] border-[var(--kiro-purple)] text-bone"
                : "bg-[var(--bg-recessed)] border-white/15 text-ash hover:text-bone"
            }`}
          >
            Hide retired
          </button>

          <button
            type="button"
            data-testid="channel-toggle-show-cc"
            aria-pressed={showCc}
            onClick={() => setShowCc(!showCc)}
            className={`px-2.5 py-1 rounded-md text-xs font-semibold border cursor-pointer focus-visible:outline-2 focus-visible:outline-[var(--focus-ring)] ${
              showCc
                ? "bg-[var(--kiro-purple-soft)] border-[var(--kiro-purple)] text-bone"
                : "bg-[var(--bg-recessed)] border-white/15 text-ash hover:text-bone"
            }`}
          >
            Show cc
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
        className="crypt-well w-full flex-1 flex items-center justify-center overflow-x-auto p-2"
      >
        <svg
          ref={svgRef}
          width={layout.width}
          height={layout.height}
          viewBox={`0 0 ${layout.width} ${layout.height}`}
          role="group"
          aria-label="Channel graph between Necromancer, skeletons, Warden, and You"
          className="block shrink-0"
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

          {/* Directed curved edges (drawn below labels and pill nodes) */}
          {renderedEdges.map(({ edge, geom, isCurrent }) => {
            const width = edgeStrokeWidth(edge.count, edge.kind);
            const stroke = isCurrent ? "#f1ece2" : edgeColor(edge.kind);
            const markerId = edgeMarkerUrl(edge.kind, isCurrent);

            return (
              <g
                key={`${edge.from}-${edge.to}-${edge.kind}`}
                data-testid={`channel-edge-${edge.from}-${edge.to}-${edge.kind}`}
                data-edge-kind={edge.kind}
                data-edge-count={edge.count}
                data-edge-width={width}
                data-current-edge={isCurrent ? "true" : "false"}
              >
                <title>
                  {`${edge.from} -> ${edge.to} (${edge.kind}, count ${edge.count}, #${edge.firstSeq}..#${edge.lastSeq})`}
                </title>

                {isCurrent && (
                  <path
                    d={geom.d}
                    fill="none"
                    stroke="#060608"
                    strokeWidth={Math.max(width + 4, 6)}
                    strokeLinecap="round"
                  />
                )}

                <path
                  d={geom.d}
                  fill="none"
                  stroke={stroke}
                  strokeWidth={isCurrent ? Math.max(width + 1.5, 3.2) : width}
                  strokeDasharray={edge.kind === "cc" ? "5 4" : undefined}
                  strokeLinecap="round"
                  markerEnd={markerId}
                />

                {isCurrent && (
                  <>
                    <circle
                      cx={geom.start.x}
                      cy={geom.start.y}
                      r={4}
                      fill="#060608"
                      stroke="#f1ece2"
                      strokeWidth={2}
                    />
                    <circle
                      cx={geom.end.x}
                      cy={geom.end.y}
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

          {/* Count labels (rendered above all edge paths so curves stay behind labels) */}
          {renderedEdges.map(({ edge, isCurrent, labelRect }) => (
            <g
              key={`label-${edge.from}-${edge.to}-${edge.kind}`}
              data-testid={`channel-edge-label-${edge.from}-${edge.to}-${edge.kind}`}
              data-label-x={labelRect.x}
              data-label-y={labelRect.y}
              data-label-width={labelRect.width}
              data-label-height={labelRect.height}
              transform={`translate(${labelRect.x}, ${labelRect.y})`}
            >
              <rect
                x={0}
                y={0}
                width={labelRect.width}
                height={labelRect.height}
                rx={6}
                fill="var(--bg-slab)"
                stroke={isCurrent ? "#f1ece2" : "rgba(241,236,226,0.28)"}
                strokeWidth={1}
              />
              <text
                x={labelRect.width / 2}
                y={14}
                textAnchor="middle"
                fontSize={12}
                fontWeight={700}
                fontFamily="var(--font-mono-stack)"
                fill="#f1ece2"
              >
                {edge.count}
              </text>
            </g>
          ))}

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
              hoveredSkeletonId !== null && hoveredSkeletonId === node.id;
            const dash = !node.interacted
              ? "2 3"
              : node.retired
              ? "4 3"
              : undefined;
            const stroke = isHighlighted
              ? "#ffb347"
              : node.retired
              ? "#6b7280"
              : node.id === "necromancer"
              ? "#9046ff"
              : node.id === "owner"
              ? "#f59e0b"
              : "rgba(241, 236, 226, 0.35)";

            const textFill = node.retired ? "#9a948a" : "#f1ece2";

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
                opacity={node.retired ? 0.6 : 1}
                tabIndex={0}
                role="button"
                aria-label={`${fullLabel}${node.retired ? " (retired)" : ""}${!node.interacted ? " (no edges yet)" : ""}`}
                onMouseEnter={() => onHoverSkeleton?.(node.id)}
                onMouseLeave={() => onHoverSkeleton?.(null)}
                onFocus={() => onHoverSkeleton?.(node.id)}
                onBlur={() => onHoverSkeleton?.(null)}
                style={{ cursor: "pointer" }}
              >
                <title>{fullLabel}</title>
                <rect
                  x={0}
                  y={0}
                  width={rect.width}
                  height={rect.height}
                  rx={20}
                  fill="#13141a"
                  stroke={stroke}
                  strokeWidth={isHighlighted ? 2.5 : 1.75}
                  strokeDasharray={dash}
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
                  textDecoration={node.retired ? "line-through" : undefined}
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
