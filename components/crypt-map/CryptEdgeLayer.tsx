"use client";

import React, { useEffect, useMemo, useState } from "react";
import type { CryptEdge, CryptEdgeKind, CryptPulse } from "@/lib/ui/crypt-map-model";
import { routeEdge, type Point2D, type Rect } from "@/lib/ui/replay-layout";

export type { Point2D };

export interface CryptEdgeLayerProps {
  width: number;
  height: number;
  edges: readonly CryptEdge[];
  rects: ReadonlyMap<string, Rect>;
  pulse?: CryptPulse | null;
  pulseKey?: number;
  reducedMotion?: boolean;
}

function sameRect(a: Rect, b: Rect): boolean {
  return (
    a.x === b.x &&
    a.y === b.y &&
    a.width === b.width &&
    a.height === b.height
  );
}

function rectKey(r: Rect): string {
  return `${r.x},${r.y},${r.width},${r.height}`;
}

function edgeStrokeProps(kind: CryptEdgeKind, reducedMotion: boolean) {
  switch (kind) {
    case "done":
      return {
        stroke: "var(--kiro-purple)",
        strokeWidth: 2.5,
        strokeDasharray: undefined,
        markerEnd: "url(#crypt-arrow-done)",
        className: undefined,
      };
    case "message":
      return {
        stroke: "#94a3b8",
        strokeWidth: 1.5,
        strokeDasharray: undefined,
        markerEnd: "url(#crypt-arrow-message)",
        className: undefined,
      };
    case "waiting":
      return {
        stroke: "var(--arcane-amber)",
        strokeWidth: 2,
        strokeDasharray: "6 5",
        markerEnd: "url(#crypt-arrow-waiting)",
        className: reducedMotion ? undefined : "crypt-edge-waiting--animated",
      };
    case "rejected":
      return {
        stroke: "var(--crimson-seal)",
        strokeWidth: 1.5,
        strokeDasharray: "4 4",
        markerEnd: "url(#crypt-arrow-rejected)",
        className: undefined,
      };
  }
}

function quadPoint(p0: Point2D, p1: Point2D, p2: Point2D, t: number): Point2D {
  const mt = 1 - t;
  return {
    x: mt * mt * p0.x + 2 * mt * t * p1.x + t * t * p2.x,
    y: mt * mt * p0.y + 2 * mt * t * p1.y + t * t * p2.y,
  };
}

export function CryptEdgeLayer({
  width,
  height,
  edges,
  rects,
  pulse = null,
  pulseKey = 0,
  reducedMotion = false,
}: CryptEdgeLayerProps) {
  const [pulseProgress, setPulseProgress] = useState<number | null>(null);

  const routedEdges = useMemo(() => {
    const resolved: Array<{
      edge: CryptEdge;
      fromRect: Rect;
      toRect: Rect;
      pairKey: string;
    }> = [];

    for (const edge of edges) {
      const fromRect = rects.get(edge.from);
      const toRect = rects.get(edge.to);
      if (!fromRect || !toRect || sameRect(fromRect, toRect)) continue;
      const pairKey = [rectKey(fromRect), rectKey(toRect)].sort().join("|");
      resolved.push({ edge, fromRect, toRect, pairKey });
    }

    const pairTotals = new Map<string, number>();
    for (const item of resolved) {
      pairTotals.set(item.pairKey, (pairTotals.get(item.pairKey) ?? 0) + 1);
    }

    const pairIndices = new Map<string, number>();
    return resolved.map((item) => {
      const parallelIndex = pairIndices.get(item.pairKey) ?? 0;
      pairIndices.set(item.pairKey, parallelIndex + 1);
      const parallelCount = pairTotals.get(item.pairKey) ?? 1;
      const route = routeEdge(item.fromRect, item.toRect, {
        parallelIndex,
        parallelCount,
      });
      return { edge: item.edge, route };
    });
  }, [edges, rects]);

  const pulseFrom = pulse
    ? rects.get(pulse.crypt.from) ??
      (pulse.crypt.plotId ? rects.get(pulse.crypt.plotId) : undefined)
    : undefined;
  const pulseTo = pulse
    ? rects.get(pulse.crypt.to) ??
      (pulse.crypt.plotId ? rects.get(pulse.crypt.plotId) : undefined)
    : undefined;
  const pulseRoute = useMemo(() => {
    if (!pulseFrom || !pulseTo || sameRect(pulseFrom, pulseTo)) return null;
    return routeEdge(pulseFrom, pulseTo, { parallelIndex: 0, parallelCount: 1 });
  }, [pulseFrom, pulseTo]);

  useEffect(() => {
    if (reducedMotion || !pulse || !pulseRoute || pulseKey <= 0) {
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
  }, [reducedMotion, pulse?.seq, pulseKey, pulseRoute]);

  const pulseDotPos =
    pulseProgress !== null && pulseRoute
      ? quadPoint(pulseRoute.start, pulseRoute.ctrl, pulseRoute.end, pulseProgress)
      : null;

  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      width={width}
      height={height}
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 z-0 w-full h-full overflow-visible"
    >
      <defs>
        <marker
          id="crypt-arrow-done"
          viewBox="0 0 10 10"
          refX="9"
          refY="5"
          markerWidth="6"
          markerHeight="6"
          orient="auto-start-reverse"
        >
          <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="var(--kiro-purple)" />
        </marker>
        <marker
          id="crypt-arrow-message"
          viewBox="0 0 10 10"
          refX="9"
          refY="5"
          markerWidth="5"
          markerHeight="5"
          orient="auto-start-reverse"
        >
          <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="#94a3b8" />
        </marker>
        <marker
          id="crypt-arrow-waiting"
          viewBox="0 0 10 10"
          refX="9"
          refY="5"
          markerWidth="6"
          markerHeight="6"
          orient="auto-start-reverse"
        >
          <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="var(--arcane-amber)" />
        </marker>
        <marker
          id="crypt-arrow-rejected"
          viewBox="0 0 10 10"
          refX="9"
          refY="5"
          markerWidth="5"
          markerHeight="5"
          orient="auto-start-reverse"
        >
          <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="var(--crimson-seal)" />
        </marker>
      </defs>

      {routedEdges.map(({ edge, route }, index) => {
        const style = edgeStrokeProps(edge.kind, reducedMotion);

        return (
          <path
            key={`${edge.kind}-${edge.from}-${edge.to}-${edge.seq}-${index}`}
            d={route.d}
            fill="none"
            stroke={style.stroke}
            strokeWidth={style.strokeWidth}
            strokeDasharray={style.strokeDasharray}
            strokeLinecap="round"
            markerEnd={style.markerEnd}
            data-crypt-edge-kind={edge.kind}
            data-crypt-edge-seq={edge.seq}
            data-crypt-edge-from={edge.from}
            data-crypt-edge-to={edge.to}
            className={style.className}
          >
            <title>{`#${edge.seq} ${edge.kind}: ${edge.from} -> ${edge.to}`}</title>
          </path>
        );
      })}

      {pulseDotPos && !reducedMotion && (
        <g data-testid="crypt-pulse-dot" className="crypt-pulse-dot">
          <circle
            cx={pulseDotPos.x}
            cy={pulseDotPos.y}
            r={7}
            fill="var(--kiro-purple)"
            opacity={0.45}
          />
          <circle
            cx={pulseDotPos.x}
            cy={pulseDotPos.y}
            r={4}
            fill="#ffffff"
            stroke="var(--kiro-purple)"
            strokeWidth={1.5}
          />
        </g>
      )}
    </svg>
  );
}
