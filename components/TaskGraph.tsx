"use client";

import React, { useState } from "react";
import { useRovingTabIndex } from "@/lib/a11y/roving-tabindex";
import { StateGlyph } from "./ui/StateGlyph";

/** One task in the synchronized graph/table views. */
export interface TaskNode {
  taskId: string;
  state: string;
  attempt?: number;
  /** Warden verdict: "approve" | "reject" | a pending marker, or null. */
  verdict?: string | null;
  /** Task IDs this task depends on. */
  dependencies: string[];
}

export interface TaskGraphProps {
  tasks: TaskNode[];
  selectedTaskId?: string | null;
  onSelectTask?: (taskId: string) => void;
}

const NODE_WIDTH = 208;
const NODE_HEIGHT = 92;
const COL_GAP = 52;
const ROW_GAP = 22;
const PADDING = 16;

interface Positioned {
  node: TaskNode;
  depth: number;
  row: number;
  x: number;
  y: number;
}

/** Assign each task a depth (longest dependency chain) without looping on cycles. */
function computeDepths(tasks: TaskNode[]): Map<string, number> {
  const byId = new Map(tasks.map((t) => [t.taskId, t]));
  const depths = new Map<string, number>();
  const visiting = new Set<string>();

  function depthOf(id: string): number {
    const cached = depths.get(id);
    if (cached !== undefined) return cached;
    if (visiting.has(id)) return 0; // cycle guard
    visiting.add(id);
    const node = byId.get(id);
    let depth = 0;
    if (node) {
      for (const dep of node.dependencies) {
        if (!byId.has(dep)) continue;
        depth = Math.max(depth, depthOf(dep) + 1);
      }
    }
    visiting.delete(id);
    depths.set(id, depth);
    return depth;
  }

  for (const t of tasks) depthOf(t.taskId);
  return depths;
}

function layout(tasks: TaskNode[]): { positioned: Positioned[]; width: number; height: number } {
  const depths = computeDepths(tasks);
  const perColumn = new Map<number, TaskNode[]>();
  for (const t of tasks) {
    const d = depths.get(t.taskId) ?? 0;
    const col = perColumn.get(d) ?? [];
    col.push(t);
    perColumn.set(d, col);
  }

  const positioned: Positioned[] = [];
  let maxRows = 0;
  let maxDepth = 0;
  for (const [depth, col] of perColumn) {
    maxDepth = Math.max(maxDepth, depth);
    maxRows = Math.max(maxRows, col.length);
    col.forEach((node, row) => {
      positioned.push({
        node,
        depth,
        row,
        x: PADDING + depth * (NODE_WIDTH + COL_GAP),
        y: PADDING + row * (NODE_HEIGHT + ROW_GAP),
      });
    });
  }

  return {
    positioned,
    width: PADDING * 2 + (maxDepth + 1) * NODE_WIDTH + maxDepth * COL_GAP,
    height: PADDING * 2 + Math.max(1, maxRows) * NODE_HEIGHT + Math.max(0, maxRows - 1) * ROW_GAP,
  };
}

function verdictToneClass(verdict?: string | null): string {
  const v = (verdict ?? "").toLowerCase();
  if (v === "approve" || v === "approved" || v === "pass")
    return "border-[var(--state-risen-border)] bg-[var(--state-risen-bg)] text-[var(--state-risen-fg)]";
  if (v === "reject" || v === "rejected" || v === "fail" || v === "failed")
    return "border-[var(--crimson-seal-border)] bg-[var(--crimson-seal-dim)] text-[var(--state-fail-fg)]";
  return "border-[var(--arcane-amber-border)] bg-[var(--arcane-amber-dim)] text-[var(--state-wait-fg)]";
}

function normalizeGraphNodeState(state: string): string {
  const s = state.toLowerCase();
  if (s === "running" || s === "in_progress") return "running";
  if (s === "in_review") return "in_review";
  if (s === "merged" || s === "completed" || s === "done") return "merged";
  if (s === "failed" || s === "error" || s === "abandoned") return "failed";
  if (s === "rejected") return "rejected";
  if (s === "skipped") return "skipped";
  return "pending";
}

function stateToneClass(state: string): string {
  const normalized = normalizeGraphNodeState(state);
  if (normalized === "merged")
    return "border-[var(--state-risen-border)] border-t-[var(--state-risen)]";
  if (normalized === "failed" || normalized === "rejected")
    return "border-[var(--crimson-seal-border)] border-t-[var(--crimson-seal)]";
  if (normalized === "running")
    return "border-[var(--spectral-violet-border)] border-t-[var(--kiro-purple)]";
  if (normalized === "in_review")
    return "border-[var(--arcane-amber-border)] border-t-[var(--arcane-amber)]";
  return "border-[var(--border-engraved)] border-dashed";
}

export function taskStateIndicator(state: string): string {
  const s = state.toLowerCase();
  if (s === "merged" || s === "completed" || s === "done") return "[✓]";
  if (s === "failed" || s === "error" || s === "abandoned") return "[✕]";
  if (s === "running" || s === "in_progress" || s === "in_review") return "[▶]";
  return "[·]";
}

export function taskVerdictIndicator(verdict?: string | null): string {
  const v = (verdict ?? "").toLowerCase();
  if (v === "approve" || v === "approved" || v === "pass") return "✓";
  if (v === "reject" || v === "rejected" || v === "fail" || v === "failed") return "✕";
  return "…";
}

/**
 * The Warden badge for a task. A merged task was approved (the merge only
 * happens after an approve verdict), so it never shows "pending".
 */
export function taskVerdictLabel(
  verdict: string | null | undefined,
  state: string
): string {
  const v = (verdict ?? "").toLowerCase();
  if (v === "approve" || v === "approved" || v === "pass") return "approved";
  if (v === "reject" || v === "rejected" || v === "fail" || v === "failed") return "rejected";
  if (normalizeGraphNodeState(state) === "merged") return "approved";
  return "pending";
}

export interface TaskRelationSets {
  activeId: string | null;
  upstreamIds: Set<string>;
  downstreamIds: Set<string>;
  connectedIds: Set<string>;
}

/**
 * Computes direct upstream dependencies and downstream dependents for a
 * hovered or selected task so TaskGraph can highlight connected edges/nodes.
 */
export function computeTaskRelations(
  tasks: readonly TaskNode[],
  activeTaskId: string | null
): TaskRelationSets {
  const upstreamIds = new Set<string>();
  const downstreamIds = new Set<string>();
  const connectedIds = new Set<string>();
  if (!activeTaskId) {
    return { activeId: null, upstreamIds, downstreamIds, connectedIds };
  }

  const byId = new Map(tasks.map((t) => [t.taskId, t]));
  const active = byId.get(activeTaskId);
  if (!active) {
    return { activeId: null, upstreamIds, downstreamIds, connectedIds };
  }

  connectedIds.add(activeTaskId);
  for (const dep of active.dependencies) {
    if (byId.has(dep)) {
      upstreamIds.add(dep);
      connectedIds.add(dep);
    }
  }
  for (const task of tasks) {
    if (task.dependencies.includes(activeTaskId)) {
      downstreamIds.add(task.taskId);
      connectedIds.add(task.taskId);
    }
  }
  return { activeId: activeTaskId, upstreamIds, downstreamIds, connectedIds };
}

/**
 * Interactive directed acyclic task graph. Nodes are real buttons managed as a
 * roving-tabindex group (Tab enters/exits cleanly; Arrow keys, Home, and End
 * traverse nodes) and edges are drawn from each dependency to the task that
 * depends on it. The same TaskNode[] feeds TaskTable, so the two views stay in
 * lockstep.
 */
export function TaskGraph({ tasks, selectedTaskId, onSelectTask }: TaskGraphProps) {
  const [hoveredTaskId, setHoveredTaskId] = useState<string | null>(null);
  const { positioned, width, height } = layout(tasks);
  const posById = new Map(positioned.map((p) => [p.node.taskId, p]));
  const orderedIds = positioned.map((p) => p.node.taskId);
  // A stale hover (its node vanished from the current task list) must fall back
  // to the selected task instead of dimming the whole graph to nothing.
  const activeTaskId =
    hoveredTaskId && tasks.some((t) => t.taskId === hoveredTaskId)
      ? hoveredTaskId
      : selectedTaskId ?? null;
  const relations = computeTaskRelations(tasks, activeTaskId);
  const { registerItemRef, getItemProps } = useRovingTabIndex<HTMLButtonElement>(
    orderedIds,
    {
      selectedId: selectedTaskId ?? null,
      orientation: "both",
      wrap: true,
    }
  );

  if (tasks.length === 0) {
    return (
      <div
        data-testid="task-graph"
        className="crypt-panel rounded-2xl text-xs text-[var(--fg-ash)] p-8 text-center"
      >
        No tasks have been recorded for this run yet.
      </div>
    );
  }

  return (
    <div
      data-testid="task-graph"
      data-ui-element="task-graph"
      role="group"
      aria-label="Task dependency graph"
      className="crypt-panel rounded-2xl overflow-auto p-4 sm:p-5"
    >
      <div className="relative" style={{ width: `${width}px`, height: `${height}px` }}>
        <svg
          className="absolute inset-0 pointer-events-none"
          width={width}
          height={height}
          aria-hidden="true"
        >
          {positioned.flatMap((p) =>
            p.node.dependencies.map((dep) => {
              const from = posById.get(dep);
              if (!from) return null;
              const x1 = from.x + NODE_WIDTH;
              const y1 = from.y + NODE_HEIGHT / 2;
              const x2 = p.x;
              const y2 = p.y + NODE_HEIGHT / 2;
              const isUpstreamEdge =
                relations.activeId !== null && p.node.taskId === relations.activeId;
              const isDownstreamEdge =
                relations.activeId !== null && dep === relations.activeId;
              const isHighlighted = isUpstreamEdge || isDownstreamEdge;
              const isDimmed = relations.activeId !== null && !isHighlighted;
              const edgeState = isHighlighted
                ? "highlighted"
                : isDimmed
                ? "dimmed"
                : "default";

              return (
                <line
                  key={`edge-${dep}-${p.node.taskId}`}
                  data-testid={`task-graph-edge-${dep}-${p.node.taskId}`}
                  data-edge-state={edgeState}
                  data-edge-direction={
                    isUpstreamEdge
                      ? "upstream"
                      : isDownstreamEdge
                      ? "downstream"
                      : undefined
                  }
                  x1={x1}
                  y1={y1}
                  x2={x2}
                  y2={y2}
                  stroke={
                    isHighlighted
                      ? "var(--spectral-violet)"
                      : "var(--border-control)"
                  }
                  strokeWidth={isHighlighted ? 2.5 : isDimmed ? 1.25 : 1.5}
                  strokeOpacity={isDimmed ? 0.32 : 1}
                  style={{
                    transition:
                      "stroke 150ms ease, stroke-opacity 150ms ease, stroke-width 150ms ease",
                  }}
                />
              );
            })
          )}
        </svg>

        {positioned.map((p, index) => {
          const t = p.node;
          const selected = selectedTaskId === t.taskId;
          const relation =
            relations.activeId === null
              ? "none"
              : t.taskId === relations.activeId
              ? "active"
              : relations.upstreamIds.has(t.taskId)
              ? "upstream"
              : relations.downstreamIds.has(t.taskId)
              ? "downstream"
              : "unrelated";
          const isConnected = relation === "upstream" || relation === "downstream";
          const rovingProps = getItemProps(t.taskId, index);
          const stateIcon = taskStateIndicator(t.state);
          const verdictLabel = taskVerdictLabel(t.verdict, t.state);
          const verdictIcon = taskVerdictIndicator(
            verdictLabel === "approved"
              ? "approve"
              : verdictLabel === "rejected"
              ? "reject"
              : t.verdict
          );
          const normalizedState = normalizeGraphNodeState(t.state);
          const stateColor =
            normalizedState === "merged" || normalizedState === "running"
              ? "text-[var(--state-risen-fg)]"
              : normalizedState === "failed" || normalizedState === "rejected"
              ? "text-[var(--state-fail-fg)]"
              : normalizedState === "in_review"
              ? "text-[var(--state-wait-fg)]"
              : "text-[var(--fg-ash)]";
          const stateFamily =
            normalizedState === "merged" || normalizedState === "running"
              ? "risen"
              : normalizedState === "failed" || normalizedState === "rejected"
              ? "fail"
              : normalizedState === "in_review"
              ? "wait"
              : "idle";
          const stateVariant =
            normalizedState === "running"
              ? "play"
              : normalizedState === "merged"
              ? "check"
              : normalizedState === "in_review"
              ? "eye"
              : normalizedState === "failed" || normalizedState === "rejected"
              ? "cross"
              : "dash";

          return (
            <button
              key={t.taskId}
              ref={registerItemRef(t.taskId)}
              type="button"
              tabIndex={rovingProps.tabIndex}
              onFocus={rovingProps.onFocus}
              onKeyDown={rovingProps.onKeyDown}
              onMouseEnter={() => setHoveredTaskId(t.taskId)}
              onMouseLeave={() =>
                setHoveredTaskId((cur) => (cur === t.taskId ? null : cur))
              }
              data-testid={`task-graph-node-${t.taskId}`}
              data-task-id={t.taskId}
              data-state={normalizedState}
              data-relation={relation}
              aria-pressed={selected}
              onClick={() => onSelectTask?.(t.taskId)}
              className={`crypt-node crypt-card-interactive absolute flex flex-col items-start justify-center gap-1 px-3.5 py-2 text-left text-xs border border-t-2 rounded-xl transition-[transform,border-color,background-color,box-shadow] duration-150 ${
                relation === "unrelated"
                  ? "bg-[var(--bg-crypt)] hover:bg-[var(--bg-slab-hover)]"
                  : "bg-[var(--bg-slab)] hover:bg-[var(--bg-slab-hover)]"
              } ${stateToneClass(t.state)} ${
                isConnected
                  ? "border-[var(--spectral-violet-border)] shadow-[0_0_16px_-6px_rgba(167,139,250,0.45)]"
                  : ""
              } ${
                selected
                  ? "ring-2 ring-[var(--focus-ring)] ring-offset-2 ring-offset-[var(--bg-abyss)]"
                  : ""
              }`.trim()}
              style={{
                position: "absolute",
                left: `${p.x}px`,
                top: `${p.y}px`,
                width: `${NODE_WIDTH}px`,
                height: `${NODE_HEIGHT}px`,
              }}
            >
              <span className="font-mono font-bold text-sm text-[var(--fg-bone)] truncate w-full">
                {t.taskId}
              </span>
              <span className={`inline-flex items-center gap-1.5 text-xs truncate w-full ${stateColor}`}>
                <StateGlyph family={stateFamily} variant={stateVariant} />
                <span aria-hidden="true" className="sr-only">
                  {stateIcon}
                </span>
                <span className="truncate">
                  {t.state}
                  {typeof t.attempt === "number" ? ` · attempt ${t.attempt}` : ""}
                </span>
              </span>
              <span
                className={`text-xs px-2 py-0.5 rounded-md border inline-flex items-center gap-1 ${verdictToneClass(
                  verdictLabel === "approved"
                    ? "approve"
                    : verdictLabel === "rejected"
                    ? "reject"
                    : t.verdict
                )}`}
              >
                <span aria-hidden="true">{verdictIcon}</span>
                <span>Warden: {verdictLabel}</span>
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

export default TaskGraph;
