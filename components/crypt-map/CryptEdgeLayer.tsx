"use client";

import React, { useEffect, useState } from "react";
import type { CryptEdge, CryptEdgeKind, CryptPulse } from "@/lib/ui/crypt-map-model";

export interface Point2D {
  x: number;
  y: number;
}

export interface CryptEdgeLayerProps {
  width: number;
  height: number;
  edges: readonly CryptEdge[];
  positions: ReadonlyMap<string, Point2D>;
  pulse?: CryptPulse | null;
  pulseKey?: number;
  reducedMotion?: boolean;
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

function curvedPath(from: Point2D, to: Point2D, curveBias = 22): {
  d: string;
  ctrl: Point2D;
} {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const len = Math.hypot(dx, dy) || 1;
  const nx = -dy / len;
  const ny = dx / len;
  const ctrl = {
    x: (from.x + to.x) / 2 + nx * curveBias,
    y: (from.y + to.y) / 2 + ny * curveBias,
  };
  return {
    d: `M ${from.x.toFixed(1)} ${from.y.toFixed(1)} Q ${ctrl.x.toFixed(1)} ${ctrl.y.toFixed(1)} ${to.x.toFixed(1)} ${to.y.toFixed(1)}`,
    ctrl,
  };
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
  positions,
  pulse = null,
  pulseKey = 0,
  reducedMotion = false,
}: CryptEdgeLayerProps) {
  const [pulseProgress, setPulseProgress] = useState<number | null>(null);

  const pulseFrom = pulse
    ? positions.get(pulse.crypt.from) ??
      (pulse.crypt.plotId ? positions.get(pulse.crypt.plotId) : undefined)
    : undefined;
  const pulseTo = pulse
    ? positions.get(pulse.crypt.to) ??
      (pulse.crypt.plotId ? positions.get(pulse.crypt.plotId) : undefined)
    : undefined;

  useEffect(() => {
    if (reducedMotion || !pulse || !pulseFrom || !pulseTo || pulseKey <= 0) {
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
  }, [reducedMotion, pulse?.seq, pulseKey, pulseFrom?.x, pulseFrom?.y, pulseTo?.x, pulseTo?.y]);

  const pulseDotPos =
    pulseProgress !== null && pulseFrom && pulseTo
      ? quadPoint(pulseFrom, curvedPath(pulseFrom, pulseTo, 18).ctrl, pulseTo, pulseProgress)
      : null;

  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 w-full h-full overflow-visible"
    >
      <defs>
        <marker
          id="crypt-arrow-done"
          viewBox="0 0 10 10"
          refX="8"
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
          refX="8"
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
          refX="8"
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
          refX="8"
          refY="5"
          markerWidth="5"
          markerHeight="5"
          orient="auto-start-reverse"
        >
          <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="var(--crimson-seal)" />
        </marker>
      </defs>

      {edges.map((edge, index) => {
        const from = positions.get(edge.from);
        const to = positions.get(edge.to);
        if (!from || !to) return null;

        const bias = edge.kind === "message" ? 26 : edge.kind === "waiting" ? -20 : 12;
        const { d } = curvedPath(from, to, bias);
        const style = edgeStrokeProps(edge.kind, reducedMotion);

        return (
          <path
            key={`${edge.kind}-${edge.from}-${edge.to}-${edge.seq}-${index}`}
            d={d}
            fill="none"
            stroke={style.stroke}
            strokeWidth={style.strokeWidth}
            strokeDasharray={style.strokeDasharray}
            strokeLinecap="round"
            markerEnd={style.markerEnd}
            data-crypt-edge-kind={edge.kind}
            data-crypt-edge-seq={edge.seq}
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
