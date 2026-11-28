"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import type {
  ChannelEdge,
  ChannelEdgeKind,
  ChannelGraph as ChannelGraphModel,
  ChannelNode,
  CryptPulse,
} from "@/lib/ui/crypt-map-model";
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

const SVG_WIDTH = 720;
const SVG_HEIGHT = 500;
const PILL_WIDTH = 152;
const PILL_HEIGHT = 40;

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

interface PositionedNode {
  node: ChannelNode;
  x: number;
  y: number;
}

function layoutEllipseNodes(nodes: readonly ChannelNode[]): PositionedNode[] {
  const cx = SVG_WIDTH / 2;
  const cy = SVG_HEIGHT / 2;
  const rx = 250;
  const ry = 185;

  const necromancer = nodes.find((n) => n.id === "necromancer");
  const owner = nodes.find((n) => n.id === "owner");
  const others = nodes.filter((n) => n.id !== "necromancer" && n.id !== "owner");

  const placed: PositionedNode[] = [];
  if (necromancer) {
    placed.push({ node: necromancer, x: cx, y: cy - ry });
  }
  if (owner) {
    placed.push({ node: owner, x: cx, y: cy + ry });
  }

  if (others.length > 0) {
    const leftSide: ChannelNode[] = [];
    const rightSide: ChannelNode[] = [];
    others.forEach((n, idx) => {
      if (idx % 2 === 0) rightSide.push(n);
      else leftSide.push(n);
    });

    rightSide.forEach((n, idx) => {
      const t = (idx + 1) / (rightSide.length + 1);
      const angle = -Math.PI / 2 + t * Math.PI;
      placed.push({
        node: n,
        x: cx + Math.cos(angle) * rx,
        y: cy + Math.sin(angle) * ry,
      });
    });

    leftSide.forEach((n, idx) => {
      const t = (idx + 1) / (leftSide.length + 1);
      const angle = Math.PI / 2 + t * Math.PI;
      placed.push({
        node: n,
        x: cx + Math.cos(angle) * rx,
        y: cy + Math.sin(angle) * ry,
      });
    });
  }

  return placed;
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

function trimToPillEdge(
  from: { x: number; y: number },
  to: { x: number; y: number }
): { x: number; y: number } {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const hw = PILL_WIDTH / 2 + 4;
  const hh = PILL_HEIGHT / 2 + 4;
  if (dx === 0 && dy === 0) return from;
  const tx = dx !== 0 ? hw / Math.abs(dx) : Number.POSITIVE_INFINITY;
  const ty = dy !== 0 ? hh / Math.abs(dy) : Number.POSITIVE_INFINITY;
  const t = Math.min(1, Math.min(tx, ty));
  return {
    x: from.x + dx * t,
    y: from.y + dy * t,
  };
}

function buildEdgeGeometry(
  fromCenter: { x: number; y: number },
  toCenter: { x: number; y: number },
  laneOffset: number
) {
  const dx = toCenter.x - fromCenter.x;
  const dy = toCenter.y - fromCenter.y;
  const len = Math.hypot(dx, dy) || 1;
  const nx = -dy / len;
  const ny = dx / len;
  const bend = 26 + laneOffset * 20;
  const ctrl = {
    x: (fromCenter.x + toCenter.x) / 2 + nx * bend,
    y: (fromCenter.y + toCenter.y) / 2 + ny * bend,
  };
  const start = trimToPillEdge(fromCenter, ctrl);
  const end = trimToPillEdge(toCenter, ctrl);
  const mid = {
    x: 0.25 * start.x + 0.5 * ctrl.x + 0.25 * end.x,
    y: 0.25 * start.y + 0.5 * ctrl.y + 0.25 * end.y,
  };
  const d = `M ${start.x.toFixed(1)} ${start.y.toFixed(1)} Q ${ctrl.x.toFixed(1)} ${ctrl.y.toFixed(1)} ${end.x.toFixed(1)} ${end.y.toFixed(1)}`;
  return { start, end, ctrl, mid, d };
}

function quadPoint(
  p0: { x: number; y: number },
  p1: { x: number; y: number },
  p2: { x: number; y: number },
  t: number
) {
  const mt = 1 - t;
  return {
    x: mt * mt * p0.x + 2 * mt * t * p1.x + t * t * p2.x,
    y: mt * mt * p0.y + 2 * mt * t * p1.y + t * t * p2.y,
  };
}

function serializeSvgForExport(svgEl: SVGSVGElement): string {
  const clone = svgEl.cloneNode(true) as SVGSVGElement;
  clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  clone.setAttribute("width", String(SVG_WIDTH));
  clone.setAttribute("height", String(SVG_HEIGHT));

  const bg = document.createElementNS("http://www.w3.org/2000/svg", "rect");
  bg.setAttribute("x", "0");
  bg.setAttribute("y", "0");
  bg.setAttribute("width", String(SVG_WIDTH));
  bg.setAttribute("height", String(SVG_HEIGHT));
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
  const svgRef = useRef<SVGSVGElement | null>(null);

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

  const placedNodes = useMemo(
    () => layoutEllipseNodes(filtered.nodes),
    [filtered.nodes]
  );

  const nodePositions = useMemo(() => {
    const map = new Map<string, { x: number; y: number }>();
    for (const p of placedNodes) {
      map.set(p.node.id, { x: p.x, y: p.y });
    }
    return map;
  }, [placedNodes]);

  const renderedEdges = useMemo(() => {
    const pairCounts = new Map<string, number>();
    return filtered.edges
      .map((edge) => {
        const fromPos = nodePositions.get(edge.from);
        const toPos = nodePositions.get(edge.to);
        if (!fromPos || !toPos) return null;

        const pairKey = `${edge.from}->${edge.to}`;
        const laneIdx = pairCounts.get(pairKey) ?? 0;
        pairCounts.set(pairKey, laneIdx + 1);

        const geom = buildEdgeGeometry(fromPos, toPos, laneIdx);
        const isCurrent =
          graph.current !== null &&
          graph.current.from === edge.from &&
          graph.current.to === edge.to &&
          graph.current.kind === edge.kind;

        return { edge, geom, isCurrent };
      })
      .filter((item): item is NonNullable<typeof item> => item !== null);
  }, [filtered.edges, nodePositions, graph.current]);

  const pulseGeom = useMemo(() => {
    if (!pulse) return null;
    const match = renderedEdges.find(
      (re) =>
        re.edge.from === pulse.channel.from &&
        re.edge.to === pulse.channel.to &&
        re.edge.kind === pulse.channel.kind
    );
    if (match) return match.geom;
    const fromPos = nodePositions.get(pulse.channel.from);
    const toPos = nodePositions.get(pulse.channel.to);
    if (!fromPos || !toPos) return null;
    return buildEdgeGeometry(fromPos, toPos, 0);
  }, [pulse, renderedEdges, nodePositions]);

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
    const source = serializeSvgForExport(svgRef.current);
    const blob = new Blob([source], { type: "image/svg+xml;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    triggerDownload(url, "channel-graph.svg");
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function handleExportPng() {
    if (!svgRef.current) return;
    const source = serializeSvgForExport(svgRef.current);
    const svgBlob = new Blob([source], { type: "image/svg+xml;charset=utf-8" });
    const svgUrl = URL.createObjectURL(svgBlob);
    const img = new Image();
    img.onload = () => {
      const scale = 2;
      const canvas = document.createElement("canvas");
      canvas.width = SVG_WIDTH * scale;
      canvas.height = SVG_HEIGHT * scale;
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
      className="crypt-panel p-4 flex flex-col gap-3"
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

      <div className="crypt-well w-full overflow-x-auto p-2">
        <svg
          ref={svgRef}
          viewBox={`0 0 ${SVG_WIDTH} ${SVG_HEIGHT}`}
          role="group"
          aria-label="Channel graph between Necromancer, skeletons, Warden, and You"
          className="w-full min-w-[540px] h-auto block"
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
                refX="8"
                refY="5"
                markerWidth="5.5"
                markerHeight="5.5"
                orient="auto-start-reverse"
              >
                <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill={m.fill} />
              </marker>
            ))}
          </defs>

          {/* Subtle ellipse guide */}
          <ellipse
            cx={SVG_WIDTH / 2}
            cy={SVG_HEIGHT / 2}
            rx={250}
            ry={185}
            fill="none"
            stroke="rgba(241, 236, 226, 0.06)"
            strokeDasharray="4 6"
          />

          {/* Directed curved edges */}
          {renderedEdges.map(({ edge, geom, isCurrent }) => {
            const width = edgeStrokeWidth(edge.count, edge.kind);
            const stroke = isCurrent ? "#f1ece2" : edgeColor(edge.kind);
            const markerId = isCurrent
              ? "url(#ch-arrow-current)"
              : edge.kind === "dispatch" || edge.kind === "merged"
              ? "url(#ch-arrow-purple)"
              : edge.kind === "verdict" || edge.kind === "approved"
              ? "url(#ch-arrow-emerald)"
              : edge.kind === "ask" ||
                edge.kind === "approval" ||
                edge.kind === "answer"
              ? "url(#ch-arrow-amber)"
              : edge.kind === "denied"
              ? "url(#ch-arrow-crimson)"
              : edge.kind === "cc"
              ? "url(#ch-arrow-slate)"
              : "url(#ch-arrow-light)";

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

                <g transform={`translate(${geom.mid.x}, ${geom.mid.y})`}>
                  <rect
                    x={-13}
                    y={-10}
                    width={26}
                    height={20}
                    rx={6}
                    fill="#0a0a0c"
                    stroke={isCurrent ? "#f1ece2" : "rgba(241,236,226,0.22)"}
                    strokeWidth={1}
                  />
                  <text
                    x={0}
                    y={4}
                    textAnchor="middle"
                    fontSize={12}
                    fontWeight={700}
                    fontFamily="var(--font-mono-stack)"
                    fill="#f1ece2"
                  >
                    {edge.count}
                  </text>
                </g>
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

          {/* Pill nodes */}
          {placedNodes.map(({ node, x, y }) => {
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
            const displayLabel =
              node.taskId && node.id !== "necromancer" && node.id !== "owner"
                ? `${node.label} (${node.taskId})`
                : node.label;
            const truncatedLabel =
              displayLabel.length > 16
                ? `${displayLabel.slice(0, 14)}..`
                : displayLabel;

            return (
              <g
                key={node.id}
                transform={`translate(${x - PILL_WIDTH / 2}, ${y - PILL_HEIGHT / 2})`}
                data-testid={`channel-node-${node.id}`}
                data-node-id={node.id}
                data-retired={node.retired ? "true" : "false"}
                data-interacted={node.interacted ? "true" : "false"}
                data-highlighted={isHighlighted ? "true" : "false"}
                opacity={node.retired ? 0.6 : 1}
                tabIndex={0}
                role="button"
                aria-label={`${displayLabel}${node.retired ? " (retired)" : ""}${!node.interacted ? " (no edges yet)" : ""}`}
                onMouseEnter={() => onHoverSkeleton?.(node.id)}
                onMouseLeave={() => onHoverSkeleton?.(null)}
                onFocus={() => onHoverSkeleton?.(node.id)}
                onBlur={() => onHoverSkeleton?.(null)}
                style={{ cursor: "pointer" }}
              >
                <title>{displayLabel}</title>
                <rect
                  x={0}
                  y={0}
                  width={PILL_WIDTH}
                  height={PILL_HEIGHT}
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
                  {truncatedLabel}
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
